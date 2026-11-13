# LP2 活動時間の共通契約と最初の実装

[要件対応](requirements-traceability.md)のD1/D3/D4/D6のうち、共通Activityと共通Command/Query境界に必要な部分を確定する#100の契約スライス。実装は#99（Activity）、前提の共通部品は#88、DDL/復元は#101が担当する。[購入基盤の契約](core-contract.md)の上に積む増分であり、#99/#100/#101/#88全体の完了や画面の受入れを意味しない。LP2仕様本文（DATA-03/06、CROSS-TIME、ACC-03/04/07/10）は変更しない。物理版・export形式・Command kind一覧については、この文書が購入基盤の契約の記述を置き換え、その後の[予定契約](schedule-contract.md)が更に置き換える（現行は物理版4・export形式3）。

## この契約で決めること

| 区分 | 決定 | 実装 |
| --- | --- | --- |
| D1 Activity正本・時間の型 | 区間・所要時間のみ・時間不明の3形、分単位、範囲、timezone | 実装 |
| D1 instant/現地時刻の曖昧さ | 現地時刻に明示offsetを付けて送り、timezoneとの一致を検査 | 実装 |
| D3 時間集計Query | 表示timezoneの暦日窓、和集合・領域別関与・所要時間のみ・時間不明・重なり・Coverage・条件と除外 | 実装 |
| D3/D4 共通Command境界 | 登録制のkind、operation_keyとhash、expected_revisions、結果・エラー、領域の置換規則 | 実装（購入と共用） |
| D6 物理版・出力形式 | 物理schema 3、export形式2、形式1の受入れ | 実装 |
| DATA-05の影響差分 | 訂正前後と影響する集計の提示 | 未実装（後続） |
| 予定と実績の関係 | [予定契約](schedule-contract.md)で決定 | 実装（予定の増分） |
| 食事（調理・摂取）とActivityの関係 | [食事とActivityの関係](#食事とactivityの関係92)で決定 | 実装（#92） |
| 観測・専門詳細・Context・照合 | 関係の候補と未決点 | 未実装（後続） |

## Activity正本

`lp2.activities`は型付き詳細表で、registry（`lp2.records`）の`record_type='activity'`と一対一。owner/idの複合キー、revision、状態、certainty、出所を共通メタデータで持つ。active bed_intervalにsleepの確定領域がない状態は、どの書込み経路でもcommit時のDB制約（遅延constraint trigger）で拒否する。Activityの状態はactiveかcancelledだけで、`deleted`はDBのCHECKと復元検査で拒否する（DATA-05の削除は原本の操作であり、事実の取消ではない）。現在のCommandはすべて`certainty=user_confirmed`で登録し、訂正・取消はcertaintyを変えない。領域は既存の`domain_assignments`をレコード単位で使い、確定（`confirmed=true`）だけを集計とGETの`domains`に使う。空集合は未分類。専門種目や予定はActivityの列にしない。

| 項目 | 内容 |
| --- | --- |
| `title` | 内容。genericは必須（前後の空白を除いて1〜500文字、Unicodeのコードポイントで数え、DBの`length()`と一致）。bed_intervalは省略可で、省略時はnullを保存し、表示はactivity_kindから導く（架空の題名を保存しない） |
| `activity_kind` | `generic`または`bed_interval`。作成時の省略はgeneric。bed_intervalは区間型かつsleepの確定領域を必須とし、睡眠量ではなく就床区間を表す |
| `time_kind=interval` | `start_at`/`end_at`（instant、[start,end)）と記録時の`timezone`。end>start、長さはinstantの差（実経過）で44,640分（31×1440分）以下。現地の暦日数ではないため、DSTを跨ぐと31暦日でも上限を超え得る |
| `time_kind=duration` | `local_date`と`duration_minutes`（1〜1440）。時刻・timezoneは持たない |
| `time_kind=unknown` | `local_date`のみ。実時間は不明として件数で扱う |

保存するinstantは分境界（入力形式はD1節）。instantは1980-01-01T00:00Z以上2200-01-01T00:00Z以下、日付は1980-01-01〜2199-12-31。下限は全timezoneの時差が分単位になる期間に限るため（Africa/Monroviaは1972年まで秒を含む時差だった）。instantの範囲はUTCで判定するので、UTCから大きく離れたtimezoneでは範囲端の日の一部しか区間として保存できない（所要時間型・時間不明型のlocal_dateは日付範囲どおり）。これらの上限・下限は技術的な境界で、製品上の意味を持たない。形の整合・範囲・分単位・題名・状態はDBのCHECKでも拒否する。所要時間のみの記録に架空の00:00や区間を作らず、完了時刻から所要時間を作らない。Taskとの関連はこの増分にない（ActivityはTaskなしで保存でき、`task_id`等の未知の項目は422）。

## timezoneとinstant/現地時刻の解決（D1）

- timezoneはIANA名を受け付け、実行環境（Node 22.x、ICU/CLDR）が返す正準表記で保存する（例：`asia/tokyo`→`Asia/Tokyo`、`US/Eastern`→`America/New_York`、`Asia/Kolkata`→`Asia/Calcutta`）。この表記はIANAの主名ではなくCLDRの旧名になる場合があり、実行環境の更新で変わり得る。`+09:00`のようなoffset名と解決できない名前は422 `invalid_timezone`。
- 区間の入力は現地時刻＋明示offset。形式はRFC 3339を狭めた`YYYY-MM-DDTHH:MM[:SS]`に`Z`または`±HH:MM`を続けたもの（例`2026-10-14T20:00:00+09:00`）。秒の省略はRFC 3339にない拡張で、秒は`00`のみ、小数秒は秒の後のすべて0の値だけ受け付ける（`2026-10-14T11:00:00.000Z`可、`.500`は不可）。小文字の`t`/`z`、空白区切りは422 `invalid_time`。`-00:00`は`Z`と同じに扱う。**offsetは指定timezoneのその瞬間の時差と一致しなければならない**。
- 秋の重複時刻（例：America/New_York 2026-11-01 01:30）は`-04:00`と`-05:00`のどちらも有効で、offsetが本人の選択になる。春の存在しない時刻（2026-03-08 02:30）や誤ったoffsetは422 `inconsistent_offset`。`Z`はtimezoneの時差が0の時だけ一致する。
- 保存はinstant（timestamptz）＋timezone。出力は記録timezoneの現地時刻と実際のoffsetで返し、経過分数はinstantの差（DST跨ぎでも実経過）とする。
- 所要時間型と時間不明型の`local_date`は暦日として固定し、表示timezoneを変えても移動しない。

## 時間集計Query（D3）

`GET /api/lp2/time-summary?from=YYYY-MM-DD&to=YYYY-MM-DD&tz=IANA[&domains=a,b]`。期間は暦日・両端含む・最大366日。`from`/`to`は1980-01-01〜2199-12-31で、範囲外は422 `invalid_time_range`、`from`>`to`または367日以上は422 `invalid_period`。`tz`は必須で既定値を推測しない。他の引数と重複引数は422。

1. 暦日窓：表示timezoneで、日Dの開始start(D)を「現地日付がD以上になる最初の整数分」と定め、窓は[start(D), start(D+1))。日の長さは窓から決まり、固定値を仮定しない（例：America/New_Yorkは1380/1500分、Australia/Lord_Howeは1470/1410分、Antarctica/Trollは1320/1560分）。日付変更線の移動で現地日付Dを持つ分が存在しない日（Pacific/Apia 2011-12-30）は空の窓（0分）になり、`days`には行を返し、そのlocal_dateを持つ所要時間のみ・時間不明の記録はその日に数える。区間は窓で分割し、境界ちょうどに終わる区間を翌日に数えない。期間の前後26時間を含む範囲に、時差が減る遷移で現地日付が戻る箇所（America/St_Johns・America/Goose_Bay 1987〜2010年、America/Moncton 1993〜2006年、Antarctica/Casey 2010-03-04など）や分単位でない時差があれば、境界を推測せず422 `unsupported_timezone`とする（30分間隔で時差を調べ、減少箇所を二分探索して現地日付を比較する）。
2. 全体（`interval_union_minutes`）：対象区間の和集合。重なった時間を一度だけ数える。
3. 領域別関与（`interval_domain_minutes`）：領域ごとの区間の和集合。散歩＋学習の30分は運動30・学習30・全体30。確定領域のない区間は`interval_unclassified_minutes`。
4. 就床区間（`bed_interval_minutes`）：bed_intervalの和集合を別系列で返す。睡眠量ではない。区間はsleep領域の関与と全体にも含まれる。D日23:00〜D+1日07:00はD日60/D+1日420。
5. 所要時間のみ：`duration_only_minutes`は記録ごとに一度だけ数えた合計、`duration_only_domain_minutes`は領域別、`duration_only_unclassified_minutes`は確定領域なし。local_dateの日に加算し、区間の和集合と足さない（全体50分とはしない）。
6. 時間不明：`unknown_time_count`は記録ごとに一件、`unknown_time_domain_counts`は領域別件数、`unknown_time_unclassified_count`は確定領域なし。分数は作らない。
7. **領域別の値（3・5・6の領域別系列）は、複数領域の記録を各領域に全量数えるため加算不可**（応答の`domain_minutes_additive:false`）。
8. 記録件数（`recorded_count`）：日ごとは、その日に寄与した記録の数（日を跨ぐ区間は両日に数える）。期間全体は記録ごとに一度。0分は「記録された時間が0」であり実施0ではない。期待枠は未実装なので`completeness:"unknown"`、記録率は出さない。
9. 重なり（`overlaps`）：互いに重なる区間記録の群（連鎖を含む、接するだけの区間は除く）を、統合せず未照合（同一活動の重複の疑いを含む）として返す。照合状態がない現時点では群の全記録を集計に採用し（`records`に含まれる）、重なった時間は和集合で一度だけ数える。群の判定、`start`/`end`（表示timezoneの現地時刻とoffset）、`overlap_minutes`（2件以上の記録が同時に覆う壁時計の分数。3件が同じ30分を覆っても30）は期間窓[start(from), start(to+1))に切り詰めた区間で評価し、期間外の重なりは含めない。記録ごとの採用/除外と集計への反映は照合（#107）が追加する。
10. 条件（`conditions`）と除外（`excluded`）：状態active、確定領域のみ（候補は未分類扱い）、certaintyは`user_confirmed`のみを集計し、適用した条件を`conditions:{status,domains,certainty,domain_filter}`として返す。取消済みは`excluded.cancelled`、user_confirmed以外（推定・観測・不明。現時点では復元でのみ入り得る）は`excluded.not_user_confirmed`の件数で示す。certainty別の集計規則は後続で決める。`domains`指定時は、指定領域のいずれかを確定で持つ記録だけを対象にし、領域別の値も指定領域に限る。
11. 期間（`period`）：評価した`from`、`to`と実際に使った正準timezoneを返す。
12. Coverage：`data_type='activity'`で期間と重なる取得範囲（接続、期間、状態）を列挙する。取得成功を全活動の取得とは扱わない。
13. 根拠：集計に含めたActivityのRecordRef（`records`）を返す。

## 共通Command境界（D3/D4、#88）

- 入口は`POST /api/lp2/commands`、strict `{kind,payload}`。kindは登録制で、この増分では`purchase.create/correct/cancel`、`transaction.refund`、`activity.create/correct/cancel`（予定の増分で追加したkindは[予定契約](schedule-contract.md#commandd3d4)）。ownerは認証済みsessionからだけ決め、body/payloadのownerは422。
- `operation_key`はowner内でkindを横断する一つの名前空間。同じkey・kind・正規化内容は保存済みの結果を返し正本を変えない。同じkeyで異なるkindまたは内容は409 `operation_conflict`。保持はowner消去まで。応答消失後は`GET /api/lp2/operations?key=`で同じ結果を得る。
- request_hashは`SHA-256(canonical({kind:<内部ラベル>, input:<正規化入力>}))`で、保存データの一部として扱う。内部ラベルは購入系が既存の`create_purchase`/`correct_purchase`/`cancel_purchase`/`refund`、Activityが`activity.create`/`activity.correct`/`activity.cancel`で、変えない。canonicalはキーを整列したJSON。正規化は、Zod strictでの検証、文字列のtrim、UUIDの小文字化、expected_revisionsのid順整列、返金配分のallocation_id順整列、領域の重複除去と整列、省略値の既定値（activity_kind=generic、title=null）、timezoneの正準表記、時刻のinstant（UTC分）化。表記の揺れとして同一視するのはこれらだけ。ラベルは`src/lp2/kernel.ts`の`requestLabels`に一か所で定め、全7種のhashを固定値の試験で固定する（購入系は旧build 6cf489dと同一であることを確認済み）。ラベルや正規化を変える場合はexport形式を上げ、復元した操作の再送が保存済み結果を返すことを保つ。timezoneの正準表記は実行環境に依存するため、実行環境の更新を挟んだ同じkeyの再送が409になり得る（制約として記録）。
- 版：訂正・取消は、Queryが返す`refs`（現在の影響集合）と完全に一致する`expected_revisions`を要求する。不足・余分・重複・古い版・種別違いは409 `revision_conflict`で全体を変えない。この増分の`activity.*`では影響集合は当該Activity一件。専門詳細を伴うCommandの影響集合は後続で決める。
- 一つのCommandは一つのowner transactionで、operation結果、正本、分類、revisionを同時にcommitする。途中失敗は全体rollbackし、operationも残さない。Activityの詳細・時間集計・操作結果照会は更新と分けた読み取り専用snapshotで行い、ownerの更新を待たない（[購入基盤の契約](core-contract.md#操作競合結果照会)）。
- 結果：Activityの各Commandは`{activity_id, refs}`。購入系は`{purchase_id, transaction_id, refs}`で、返金の`transaction_id`は新しい返金取引。`purchase.create/correct`、`transaction.refund`、`activity.*`の`refs`はその時点のQueryの`refs`と同じで、次の`expected_revisions`に渡せる。`purchase.cancel`の`refs`は取消で版が上がった記録（購入、明細、入庫、取引、配賦）である。
- revisionが上限（2147483647）の記録の訂正・取消は409 `revision_exhausted`（再試行で成功しないため503にしない）。
- エラー本文は`{code,message,request_id}`のみでSQL・原文・秘密を含めない。他ownerのIDは存在しないIDと同じ404。確認順は、存在（404）→版（409 `revision_conflict`）→状態（409 `activity_conflict`）。
- DATA-05のうち、owner/revision/idempotencyの検証、原子的適用、取消の集計除外は実装済み。訂正の影響差分の提示は未実装で、現段階でDATA-05全体の合格とはしない。

| Command | payload | 規則 |
| --- | --- | --- |
| `activity.create` | `operation_key,title?,activity_kind?,time,domains` | `time`は`{kind:"interval",start,end,timezone}`/`{kind:"duration",local_date,duration_minutes}`/`{kind:"unknown",local_date}` |
| `activity.correct` | `operation_key,title?,activity_kind,time,domains,activity_id,expected_revisions` | 内容・時間・種類を置き換え、同じIDのrevisionを上げる。全置換のため`activity_kind`は省略不可。取消済みは409 `activity_conflict` |
| `activity.cancel` | `operation_key,activity_id,expected_revisions` | 状態cancelledとrevision更新。集計から除外し、事実は照会できる。取消済みは409 |

領域の規則（作成・訂正で共通）：`domains`は記録後の確定領域の全体である。指定した領域は根拠を問わずbasis=user・confirmed=trueの行にする（同じ領域の未確定候補や文脈由来の行はこれに置き換わる）。指定しない確定行は根拠（basis）を問わず削除する。指定しない未確定候補（confirmed=false）は候補のまま残し、集計とGETの`domains`には含めない。本人が外した文脈由来・関係由来の確定がその後どう再提示されるかはContext/型付き関係（#88）と一緒に決める。

`GET /api/lp2/activities?id=UUID`（`id`以外や重複した引数は422）は内容、種類、時間（区間は記録timezoneの現地時刻とoffset、実経過分）、確定領域、状態、revision、certainty、出所、`refs`を返し、owner_idを返さない。関連する予定（`schedules`）は予定の増分で追加した。

## 物理版と新形式の復元（D6、#101）

この節はActivity増分時点の記述。物理版30以降は、版が変わっても起動時の移行で同じDBを使い続ける（[物理版の更新](core-contract.md#物理版の更新173)）。予定の増分で物理版4・export形式3へ更新した（[予定契約](schedule-contract.md#物理版と新形式の復元d6101)）。

物理schemaを3にする。版3以外（版2以前、未版管理、将来の版）のDBは変換せず起動を拒否し、新しい空のDBを使う。版3のbuildは版2のDBでは初期化を拒否し、export APIも使えないため、データの移動は次の順に行う。(1) 物理版2の旧build（このActivity増分より前、例えばcommit 6cf489d）で形式1をexportする。(2) `LIFEPILOT_LP2_DATABASE_URL`を新しい空の`lifepilot_lp2_`DBへ切り替える。(3) 物理版3のbuildでrestoreする。旧DBは変更せず残す。

export形式は2で`activities`表を含む。bundleのJSON項目名は`schema_version`のままで、値はexport形式（2）であり物理版（3）とは別の番号である。restoreは形式1を専用のstrict形式（`activity`種別も`activities`表もない）で検証してから`activities:[]`を加えた形式2として同じ検査・挿入に通し、形式2は`activities`表を必須とする。それ以外の版や形式の取り違えは422。形式1・2から復元した操作は、同じkeyと内容の再送で保存済み結果を返す。

activitiesの行は形・範囲・分単位・題名を検査し、timezoneは実行環境で解決できるIANA名であることを検査したうえで表記を変えずに保持する（正準表記でないだけでは拒否しない）。Activityの状態はactive/cancelledのみ、active bed_intervalにはsleepの確定領域を要求する。certaintyは変えずに復元し、user_confirmed以外は集計から除外して件数で示す。空ownerへの一括復元、ID・revision・領域・時刻の保持、接続の停止は[購入基盤](core-contract.md#新形式の復元)と同じ。

## 食事とActivityの関係（#92）

2026-10-23決定。食事の記録のうち、実際の出来事である調理（`cooking`）と摂取（`intake`）は、その時間を持つActivityを任意に1件参照できる。時間の正本はActivityだけで、食事の記録に時刻・分数を複製しない。献立（`plan`）の日付は既存どおり予定（Schedule）が持ち、レシピ・定番は時間を持たない。

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| 保存 | `food_versions.activity_id`（任意）。食事の版ごとに持ち、同じownerのActivityへのFK。調理・摂取以外の版の値はDBの検査で拒否する | 食事の版は不変なので、関連の変更も訂正の版として履歴に残る |
| 記録時 | `food.record`の任意の`activity`。省略または`{action:"none"}`は関連なし。`{action:"create",value}`は同じCommandで汎用Activityを作り、確定領域に`food`を加える。`{action:"existing",activity}`は記録済みの有効な汎用Activityを参照し、`food`がなければActivityの正規の訂正で加える（タイトル・時間・他の領域は変えない） | 家事の記録（`householdActivityChoice`）と同じ形。先に時間を記録していても、もう一度入力しない |
| 訂正時 | `food.correct`の任意の`activity`。省略すると同じActivityを新しい版へ引き継ぐ。`none`は関連を外す（Activityは残る）。`create`・`existing`は記録時と同じ | Activityの時間・タイトルの訂正はActivityの画面（`activity.correct`）で行い、食事の訂正にActivityの編集を重ねない |
| 取消時 | `food.cancel`の任意の`activity_action`。省略または`keep`はActivityを残す。`cancel`は有効なActivityを同じCommandで取り消す。ほかの有効な食事の記録が同じActivityを参照していれば409 `food_conflict` | 仕事・学習の取消と同じ選択。既定では時間の記録を消さない |
| 影響集合 | 関連するActivityの現在の版を、食事の判断参照（詳細の`decision_refs`、previewの`refs`）に含める。`existing`は参照先のActivityの版も含める | 確認した時間と保存時の時間が違えば409 `revision_conflict` |
| 基数 | 食事の記録の各版はActivityを0〜1件参照する。一つのActivityを複数の食事の記録が参照することは拒否しない | 食事の集計はActivityごとに数えないので、仕事・学習・運動のような一意制約は不要。時間はActivityで一度だけ数える |
| 領域 | 関連付けた時に`food`を確定する。その後に本人がActivityから`food`を外すことはDBで拒否しない | 家事・衣服の関連と同じ |
| 要求のhash | 新しい項目は既定値を持たない任意項目にする。省略した要求の正規化とhashは変わらない | 既存の操作の再送が保存済みの結果を返す |
| Query | 食事の詳細は`activity`（Activityの現在の版・状態・タイトル・時間）を返し、版の履歴は版ごとの`activity_id`を返す。Activityの詳細は、現在の版がそのActivityを参照する有効な食事の記録を`foods`として返す（最大50件。献立の`fulfilled_by`と同じ上限） | 食事と時間を両方向に辿る |
| 画面 | 調理・摂取の入力に「時間の記録」（記録しない／新しく活動として記録する／記録済みの活動に付ける）を置き、既定は「記録しない」。訂正では「そのまま」と「関連を外す」も選べる。食事の詳細から活動へ、活動の詳細から食事へ、戻り先付きのリンクで移る | 予定どおりの食事の操作負担（入力0・確認1）を変えない |
| 版 | 物理版24、出力形式22。形式21の出力は従来どおり受け付けない | 旧形式の変換は非要件（[DATA-07](data-model-v2.md#data-07-新設計への切替)） |

食事の日付（`occurred_on`）とActivityの日付の一致は検査しない（時間の正本はActivity）。

### 献立の予定との関係（#159）

2026-10-26の本人の判断（献立から実施した時間を、献立の予定と自動で結ぶ）を実装した。結び方と揃え方は、入力の手軽さと整合性から次のとおり決めた。

| 事項 | 決定 | 理由 |
| --- | --- | --- |
| 結ぶ条件 | 有効な調理・摂取の現在の版が献立（`plan_id`）とActivity（`activity_id`）を持ち、その献立が有効な時、そのActivityと献立の予定を`schedule_activity_links`で結ぶ。DBの遅延制約（`lp2.check_food`の「plan activity link」）と復元の検査がこの関係の存在を求める | 予定の画面（`GET /api/lp2/schedules?id=`の実績）と予定の系列から、運動の予定と実績と同じく実施済みが見える。新しい入力は増えない |
| 結ぶCommand | `food.record`・`food.correct`・`food.cancel`が、食事の版の保存と同じCommandで結び、外す。`activity`の選択肢と入力は変えない | 一度の確認で食事と時間と予定が揃う |
| 外す条件 | 訂正でActivityや献立が変わった時、取消でActivityを残した時（`keep`）、古い組を、ほかの有効な食事の記録がまだ必要としていなければ外す。Activityが取消済み（取消の`cancel`を含む）か献立が取消済みなら、関係は履歴として残す | 同じ献立と時間を共有する記録の一方を直しても、もう一方の関係を失わない。運動の実績の取消と同じく、取消済みの関係は残す |
| 取消済みの献立 | 献立が取消済みの時は、新しく結ばない（献立を指したままの訂正は許し、時間だけを記録する） | 取消済みの予定には関連付けない（`activity.set_schedules`と同じ） |
| 版 | 既存のActivityの関係が増減した時は、そのActivityの版を上げる。同じCommandで作ったActivityは版1のまま | 関係の集合はActivityの状態で、`activity.set_schedules`と同じ |
| 上限 | 1つのActivityに結べる予定は20件まで（`activity.set_schedules`と復元の検査と同じ）。すでに20件の予定を持つ既存のActivityに、新しく献立の予定を結ぶ記録・訂正は409 `schedule_conflict` | どの出力も復元できるままにする |
| 一般の操作 | `activity.set_schedules`で、有効な献立の実施が必要とする関係を外す変更は409 `schedule_conflict`。直接の削除はDBの遅延制約が拒否する。外すときは食事の記録で時間の記録を変える | 関係の理由は食事の記録にあり、二か所から変えない |
| 版の番号 | 物理版26、出力形式24（[ERD v26](physical-schema-erd-v26.md)）。行の形は形式23と同じで、形式23は従来どおり受け付けない | 復元の検査が厳しくなり、形式23の束はこの関係を持たないことがある。旧形式の変換は付けない（[DATA-07](data-model-v2.md#data-07-新設計への切替)） |

本人が`activity.set_schedules`で同じ組を結んでいた場合も、食事の記録が外す時に一緒に外れる（関係の行は理由を区別しない）。

## 専門の詳細とActivityの関係（#160）

2026-10-26決定。運動の実績を「一般のActivity＋任意の運動の詳細」へ寄せるという本人の判断（[運動の契約](lp2-exercise-contract.md#本人の判断2026-10-26未実装)）の前提として、専門の記録が時間の正本のActivityをどう参照するかを領域をまたいで決めた。本人は、運動を仕事・学習と同じ形にそろえること、領域を下の2つに分けて規則を書くこと、実装を変えるのは運動だけにすることを選んだ。

### 現状（2026-10-26のmain）

| 領域 | 詳細の参照 | 1つのActivityの有効な詳細 | 既存のActivityに付ける | 詳細から外す | 内容と時間を一度に訂正 | 詳細の取消でのActivity |
| --- | --- | --- | --- | --- | --- | --- |
| 運動の実績（`exercise_entries`の`session`） | 必須（`activity_id NOT NULL`、`UNIQUE(owner_id,activity_id)`） | 1件（取消済みを含めて一意） | できない（`exercise.session.create`・`exercise.record_from_plan`で新しく作るだけ） | できない | できる（`exercise.entry.correct`） | 常に一緒に取り消す（DB制約が実績とActivityの状態の一致を求める） |
| 仕事・学習（`work_sessions`・`learning_sessions`） | 必須 | 有効なもの1件（DB制約） | できる（`work.attach`・`learning.attach`。有効な一般のActivity） | できない | できる（`activity`の`replace`） | 残すか取り消すかを選ぶ（`activity_action`） |
| 睡眠（`sleep_observations.bed_activity_id`） | 任意（就床の区間、`bed_interval`） | 1件 | できない（`sleep.create`・`sleep.correct`で作るだけ） | できる（`bed: null`） | できる | — |
| 食事（`food_versions.activity_id`） | 任意 | 複数の記録で共有できる | できる（`existing`） | できる（`none`） | できない（時間は`activity.correct`だけで直す） | 残すか取り消すかを選ぶ |
| 衣服（`wears`・`care_records`） | 任意 | 複数の記録で共有できる | できる（記録済みの活動を参照する。新しい活動は`activity.create`で別に作る） | できる（`null`） | — | — |
| 家事（`household.record`・`household_consumptions`） | 任意 | 複数の記録で共有できる | できる（`existing`。`create`・`none`も選べる） | できる | — | — |

### 2つの分類と規則

| 事項 | 時間が中心の領域（運動の実績・仕事・学習） | 時間が任意の領域（食事・衣服・家事） |
| --- | --- | --- |
| 参照 | Activityは必須。詳細は時間のある出来事の内容である | Activityの参照は任意。時間を記録しなくてもよい |
| 基数 | 有効な詳細は、1つのActivityにつき領域ごとに1件。取消済みの詳細があっても、同じActivityに新しい詳細を付けられる | 複数の記録が同じActivityを共有できる |
| 付け方 | 新しく作るか、有効な一般のActivityに付ける。付ける時、その領域の確定領域がなければActivityの正規の訂正で加える | 記録済みの活動に付けるか、付けない。食事と家事は同じCommandで新しく作ることもでき、衣服は活動を`activity.create`で別に作ってから参照する |
| 外し方 | 詳細だけを外す操作は持たない。外す時は、詳細を取り消してActivityを残す | 参照を外せる（Activityは残る） |
| 数え方 | 時間は常にActivityから数える。詳細の件数（例：運動の`summary.sessions`）と予定の実施（`summary.performed_plans`）は別に数え、足さない。一般のActivityだけでも予定を満たす | 時間は常にActivityから数える。詳細の有無で時間の数え方を変えない |
| 内容と時間の同時訂正 | 詳細の訂正で、内容と時間を同じCommandで直せる。`expected_revisions`は詳細とActivityの両方の現在の版を過不足なく含む | 時間は`activity.correct`だけで直し、詳細の訂正にActivityの編集を重ねない |
| 詳細の取消 | Activityを残すか取り消すかを選ぶ。残したActivityは一般のActivityとして時間と確定領域を保つ | Activityを残すか取り消すかを選ぶ（食事）。ほかの有効な食事の記録が共有していれば、Activityは取り消せない（ほかの領域の記録は検査しない） |
| 参照先のActivityの取消 | 運動は、有効な実績のActivityの一般の取消（`activity.cancel`）を拒否する（今のまま）。仕事・学習は一般の取消を許す（今のまま）。その記録は有効なまま取消済みの時間を参照して読めるが、記録の訂正で`activity`の`replace`はできない（Activityの訂正は有効なActivityだけ）。記録の取消はできる | 取消済みのActivityへの参照は、記録した事実として残る |

睡眠は例外として今のまま残す。就床の区間は`bed_interval`の専用のActivityで、睡眠の記録から作るだけで、既存の区間には付けない。取り込んだ就床の区間を睡眠に付ける需要が出たら、別のIssueで決める。

運動と仕事・学習で、参照先のActivityの一般の取消の扱いが違う点は、今回は変えない（本人の選択は運動の形だけを変えること）。

### 運動への適用（#161で実装）

2026-10-26に実装した（物理版27、[ERD v27](physical-schema-erd-v27.md)）。

| 対象 | 変更 |
| --- | --- |
| Command | `exercise.session.attach`を加える。入力は`operation_key`、有効な一般のActivityの参照、`menu_ref`または種目、任意のメモ、任意の`plan`（予定・Schedule・関連するActivityの参照。`exercise.record_from_plan`と同じ）。そのActivityに有効な運動の実績があれば409。運動の確定領域がなければActivityの正規の訂正で加える（版が上がる）。予定を選んだ時は、`exercise.record_from_plan`と同じ検査（有効で未実施、確認済みの実績がない）の後、予定の種目を写し、Activityを予定と結び（新しく結んだ時は関係の集合が変わるのでActivityの版が上がる。すでに結ばれていれば版は変わらない。予定は20件まで）、実績は`from_plan_id`を持つ。予定と、メニューや種目は同時に指定できない（予定の検査より先に422）。付けるActivityの確かさは変えない。本人の確認がないActivityに付けた実績は、今までどおり未確認として表示し、予定の実施にも数えない。予定を選ばない時は`from_plan_id`を持たない。`work.attach`と同じく`expected_revisions`は持たず、判定に使う版はActivity・メニュー・予定の各参照の版で照合する |
| 取込 | 運動の実績を付けられるのは一般の活動の候補だけ（ほかの種類は確認の時点で422）。取込の確認から運動の実績を一度で反映する経路（#161）は、一つのトランザクションで、一般のActivityを作り、その上に同じ処理で運動の実績を付ける。出所と取込の結果（effects）にはActivityと実績の両方を記録し、返す参照も両方とする。どちらかが拒否されたら、取込の確認全体を戻す |
| Command | `exercise.entry.cancel`の実績に任意の`activity_action`（`keep`／`cancel`）を加える。既定値は持たず、省略した要求は正規化した要求に項目を加えない（既存の要求の内容・ハッシュと、復元した操作の再送を変えない）。省略は今までどおり`cancel`と同じ結果になる。明示した`cancel`は別の要求として扱う（省略した要求と同じキーで送ると、内容の違いとして競合）。`keep`は実績だけを取り消し、Activityは時間・確定領域・予定との関係を保つ。元の予定は、残ったActivityが確認済みなら実施のまま |
| Command | `exercise.session.create`・`exercise.record_from_plan`・`exercise.entry.correct`は変えない |
| DB制約 | 「実績とActivityの状態の一致」を「有効な実績のActivityは有効」に変える（取消済みの実績は有効なActivityを参照してよい）。`UNIQUE(owner_id,activity_id)`をやめ、有効な実績はActivityごとに1件という遅延制約にする（仕事・学習と同じ）。予定との関係・運動の確定領域・一般の種類の検査は変えない |
| Query | 一覧と詳細の形は変えない。取消済みの実績は`summary.sessions`に入らず、実施（`outcome=performed`）の絞り込みにも入らないようにする（今の一覧は`status=all`の時、取消済みの実績の実施を状態で除いていないので、#161で有効な状態の条件を加える）。予定の詳細が実績を読む時は、そのActivityの有効な実績を選ぶ。Activityも取消済みなら、最後に更新された取消済みの実績を履歴として示す（今までどおり）。Activityを残して実績だけを取り消した時は、実績なし（一般の実績）として関連のActivityの一覧に残す |
| Query | Activityの詳細（`GET /api/lp2/activities?id=`）に、有効な運動の実績の参照・題名を返す項目を加える（なければnull）。取消済みの実績は返さない |
| 復元 | 検査を上のDB制約と同じにする。行の形は変わらない |
| 版 | 物理版を上げる（一意制約と遅延制約の変更）。出力形式は、行の形が変わらず検査がゆるむだけなので上げない（形式24の束は新しい規則でも有効）。旧形式の変換は付けない（[DATA-07](data-model-v2.md#data-07-新設計への切替)） |
| 画面 | 活動の詳細に「運動の実績として記録」を置き、メニューか種目を選んで付ける。実績の取消で「活動は残す」を選べる。操作負担を計測して記録する |

## 後続で決める事項（未実装）

| 事項 | 現時点の案と残る決定 | 担当 |
| --- | --- | --- |
| 予定と実績の照合 | [予定契約](schedule-contract.md)で、Scheduleの正本、Activityが持つ多対多の関係、予定どおり／差分だけの記録、予定系列のQueryを決定し実装した。残る事項（期限・繰返し・Task・見送り・照合候補など）は同契約の後続事項 | #100→#99（実装済み部分）、残りは予定契約の担当 |
| 専門詳細とActivityの関係 | [専門の詳細とActivityの関係](#専門の詳細とactivityの関係160)で決定（#160）。運動の実装は#161。#99の完了条件「複数専門画面で同じrevision/時間」はこの関係とともに検証する | #160→#161 |
| Observationとの関係 | Observation正本とActivityの関係。睡眠量とbed_intervalの対応・起床日帰属の傾向Query、ACC-03の別デバイス観測とActivityの照合候補 | #100→#99/#84/#93/#107 |
| 訂正の影響差分（DATA-05、UX-04） | 単一Activityの訂正前後（内容・時間・種類・確定領域）と影響する暦日の集計差分の提示。サーバ側のpreview Queryの要否、多記録訂正の差分提示が未決。現時点では訂正前を`GET /api/lp2/activities`、訂正後をpayloadで表せる | #99（表示は#84/#83）、多記録は#88 |
| Contextと型付き関係 | Context正本とActivityとの関係、文脈での絞り込み、文脈由来の領域の再提示 | #88→#99 |
| 重なりの採用/除外 | Reconciliationでの採用/除外状態と集計への反映 | #107 |
| certainty別の集計 | 推定・観測の記録を集計に含める条件と表示。過ぎた予定から導く「推定の実績」（[製品コンセプト](product-concept-v2.md)の原則3・7）は保存する記録ではなく、確定の集計に入れずに別の系列で示す。対象・導く条件・表示は #216 で決める | #107取込の前に#100、推定の実績は #216 |
| 期待枠と記録率 | Coverageの期待枠と分母の明示 | #107/#87 |
| 汎用入力UI | Shellまたは試験用ホストでの入力・訂正・影響差分・競合表示 | #99（#83と接続） |

## 検証

結果、実行/省略した試験、監査は[実装記録](../../.ai/reviews/lp2-activity-core.md)に残す。合成データと専用のローカルPostgreSQLだけを使う。API/DBの証拠であり、ブラウザでの受入れではない。
