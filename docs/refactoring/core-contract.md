# LP2購入基盤の最初の実装

#82の[要件対応](requirements-traceability.md)を入力に、#100/#101/#88の最初の実装単位を作った。購入の確定・訂正・取消・返金、支出Query、新形式export/restoreが対象。Activity・専門画面・取得アダプター・Shellは後続であり、各Issue全体の完了を意味しない。元の仕様・計画資料は変更しない。

## 正本と関係

物理schema versionを検査する新しい`lp2`スキーマを使い、旧JSONBへの書込み・移行・互換は行わない。[DDL](../../src/lp2/schema.ts)を物理契約とする。recordsは型・revision・状態・出所の共通メタデータだけを保存し、実際の事実はProduct/Purchase/PurchaseLine/StockMovement/Account/Transaction/Allocationの型付きテーブルに保存する。SourceConnection/SourceItem/Coverageも独立テーブルを持つ。任意JSONの生活正本を作らない。

各レコードのキーはowner/id。詳細型とregistryの種別を制約で照合し、同ownerの参照を複合FKで保証する。SourceItemの出所、返金元取引、返金元Allocationも同ownerのFK。関連先の物理削除はRESTRICTとし、購入取消はレコード状態に反映する。DomainAssignmentはRecord単位で、food等の領域とProductのmaterial/preparedを分離する。確定分類だけを集計に使い、未分類保存を許す。

金額はJPYの安全な整数範囲に制限する。現DDLではdouble precisionに整数・有限・上限CHECKを併用し、JSで正確に表現できる整数だけを受け付ける。小数通貨/FXは扱わない。配賦総額と累積返金の上限をDB制約で検査し、返金Allocationは元Allocationを参照する。数量・購入日は不明をnullで保持する。数量はNUMERICで小数6桁・絶対値10億以下を明示検証し、JSONを数値として受け取った後の最短往復小数表現を検査し、範囲外/桁超過は丸めず拒否する。JSON解析前の字句の精度保存は契約に含まない。復元の残量検査も固定小数点の整数演算で行い、0.1＋0.7−0.8を正確な0として扱う。物理schemaの初期版は2、export形式は1（Activity増分で物理版3・export形式2、予定の増分で物理版4・export形式3へ更新。[Activity契約](activity-contract.md)と[予定契約](schedule-contract.md)を参照）。旧検証用の物理版1/未版管理DBは再利用せず、新しい空DBで検証し、旧DBは残す。未公開の試作export形式1でも、現在の数量範囲外の値は変換せず422で拒否する。

## 操作・競合・結果照会

[Application](../../src/lp2/service.ts)が同じStoreトランザクションで購入、明細、既知数量の入庫、支出、配賦を保存する。数量不明では架空の入庫数を生成しない。食材800円＋洗剤200円は支出1000円、領域800/200、口座未割当1000円になる。

更新（Command・復元）はowner単位の実更新ロックを取り、PostgreSQLではrepeatable readとserialization再試行で、既存ownerへの同時操作でも新しいsnapshotを得る。operation_keyと正規化入力ハッシュ・結果を同じトランザクションで保存する。同じkey/内容は同じ結果、同じkey/異内容は409。keyはowner内で保持し、この実装では自動失効させない。serialization失敗・deadlockの再試行は合計5回までで、失敗した接続をrollbackして返却してから、上限付きの指数的な待ち（25ms起点・上限400ms）に小さな揺らぎ（25ms未満）を加えて待つ。その他の失敗は再試行せずそのまま返し、lock5秒/statement30秒の上限を持つ。競合が続けば503を返す。

読み取り（詳細・集計・時間集計・操作結果照会・export）は更新と分けた読み取り専用トランザクション（Store.read）で行う。PostgreSQLではread only・repeatable readで、一つのQuery内の複数SQLは同じcommit済みsnapshotを見る。owner行の作成・更新・ロックはしないため、同じownerの並行読み取りは互いに待たず、保持中の更新も待たずにcommit済みの状態を返す。データのないownerは空または404で、読み取りによってowner行を作らない。組込みStoreでも読み取り専用で同じ規則とし、処理は従来どおりプロセス内で直列化する。物理schema・export形式は変えない。認証ownerはHTTP境界から渡し、body owner指定は許さない。trusted Repositoryの生SQLでは呼出し側がowner条件を指定する。現Applicationの全Queryでこれを確認し、RLSによる強制を実装したとは扱わない。

訂正・取消にはQueryで取得した全影響レコードのRecordRefとrevisionが必要。一件でも古い・欠けた版は全体拒否。訂正は旧明細/入庫/配賦を取消状態へ置き、新しい明細を保存して購入/取引の同じIDを更新する。他の購入による既知の入庫は商品再利用として許す。消費/調整や返金がある訂正・取消は、差分解決が未実装のため保守的に拒否する。変更後の既知残量が負にならないことも検査する。棚卸し/消費との明示的な差分解決、一般Undo、調理、Context/Task操作はまだ実装していない。返金は元支出上限以内で、在庫を自動返品しない。返金先の明示的なallocationsを受け付け、元Allocationごとの残り上限と合計を検査する。指定なしでは金額未配賦へ置き、UUID順などで領域を推論しない。

現在のsummaryは全期間の基盤Queryであり、期間/tz/Coverage/除外理由付きの利用者向け集計は後続実装である。支出は確定Allocation＋残差を最終単位とし、明細金額を再加算しない。単一領域、領域未分類、複数領域未配分、金額未配賦の四区分を分け、全体との一致を検査する。購入金額や集計が安全整数範囲を超えれば拒否する。

## API

| API | 入出力・責務 |
| --- | --- |
| POST /api/lp2/commands | strict `{kind,payload}`。kindは登録制で、購入系はpurchase.create/correct/cancel、transaction.refund（共通規則は[Activity契約](activity-contract.md)、予定系のkindは[予定契約](schedule-contract.md)）。結果は購入/取引IDとrefs。入力詳細はserviceのZod契約 |
| GET /api/lp2/purchases?id=UUID | 同ownerの購入・明細・取引・配賦・入庫と状態。取消済みの事実も返し、refsは現在の有効な影響レコードだけ |
| GET /api/lp2/summary | 四区分・領域別支出・口座未割当 |
| GET /api/lp2/operations?key=... | 応答消失後に保存済み結果を照会 |
| GET /api/lp2/export | 新形式（現行はschema_version=3。形式1・2も復元可） |
| POST /api/lp2/restore | strict `{bundle,confirmed_source_owner}`。認証ownerへ明示対応、一括復元 |

既存の署名付きセッションとsame-origin検査を再利用する。認証なし401、外部origin403、入力不正422、版/key/非空復元先の競合409。応答はno-storeで、SQL・原文・認証秘密をエラー本文に返さない。

## 新形式の復元

[復元契約](../../src/lp2/recovery.ts)は型付きテーブル/列の許可リストを厳密検査する。未知の未来version、余分な列、異owner、壊れた関係・型付き詳細欠落・不整合状態を拒否する。空ownerだけへ全体を一括復元し、同owner内のID/関係/revision/出所/原文/Coverage/操作結果を保持する。復元した接続はauthorized/auto_apply/external_sendをfalseにする。既処理appliedは保持し、この基盤に取得ジョブの実行機構はない。

接続秘密を保存する列はなく、認証情報をexportしない。別保管の古いbackupは消去済み情報を戻し得る。復元画面で含有期間とこの限界を表示する責務は後続UIに残る。全消去・派生検索/キャッシュ消去、許可規則や待機ジョブの停止確認は後続実装であり、現段階で全DATA-05/07合格とはしない。

## ローカル利用と検証

HTTP export/restoreは8 MiBを上限とし、復元できないサイズのexportも413で止める。大容量の出力/復元経路は後続課題で、保存済みデータを削除しない。

`LIFEPILOT_LP2_DATABASE_URL`へ専用ローカルDBを設定する。接続先はloopbackかつDB名`lifepilot_lp2_`始まりのみ。URI queryによるhost上書き等を拒否し、開発時のmodule再読込でもpoolを共有する。初期化はこの隔離スキーマだけを作る。本番（`NODE_ENV=production`で`LIFEPILOT_LOCAL_ONLY=1`なし）では、この変数を使わず、旧版と同じ`DATABASE_URL`の`lp2`スキーマへ、同じ検証（証明書を検証するTLS、接続先を変えるパラメーターの拒否、`LIFEPILOT_DATABASE_CA`）で接続する（#173、[配備手順](../deployment.md#lp2のデータベース)）。`DATABASE_URL`がない、または不正なら503を返す。使い捨てPostgreSQLの[起動/停止手順](../../.ai/test-results/provision-lp2-postgres.md)を参照する。

### 物理版の更新（#173）

物理版30を基準版とする。基準版以上で現在の版より古いDBは、起動時に`src/lp2/migrations.ts`の`schemaMigrations`を版ごとに順に当てて現在の版へ進める。移行と初期化は1つのトランザクションで行い、失敗すれば版も構造も元に戻る。PostgreSQLでは`pg_advisory_xact_lock`で複数インスタンスの同時起動を直列にする。基準版より古いDB、未版管理のDB、現在の版より新しいDBは、従来どおり変換せず拒否する。

物理版を上げる変更では、`physicalSchemaVersion`を1つ上げ、前の版からの移行を`schemaMigrations[前の版]`に追加する。移行は既存の行を保ち、新しく作ったDBと同じ構造にする。[移行の試験](../../tests/lp2/migrations.test.ts)は、固定した版30のDDL（`tests/lp2/fixtures/physical-schema-v30.sql`。変更しない）に移行だけを当て（現在の`schemaSql`は流さない）、新しく作ったDBとカタログで比べる。比べるのは`lp2`スキーマの表・ビュー・マテリアライズドビュー・シーケンスとRLSの有無、列と複合型の属性（修飾子を含む型、NOT NULL、既定値、identity、生成列、照合順序）、制約、索引、トリガーと有効状態、関数、型（ドメインの既定値を含む）、ポリシーである。列の順序、権限、所有者は比べない。この範囲でDDLを変えたのに版を上げなかった場合や、移行が足りない場合は、この試験が失敗する。既存の行を変換する移行は、その変換の試験も加える。

試験は[DB/復元](../../tests/lp2/database.test.ts)、[購入](../../tests/lp2/purchase.test.ts)、[API](../../tests/lp2/api.test.ts)。実PostgreSQL用には`LIFEPILOT_LP2_TEST_DATABASE_URL`を明示する。PGliteと実PostgreSQLを区別し、結果・監査は[実装記録](../../.ai/reviews/lp2-core-purchase.md)へ残す。未公開の計画/#82資料を参照するので、将来公開時は必要な資料一式と証拠を含める。
