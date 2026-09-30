# 構成・連携・技術選定

## 1. 利用条件

iPhone SE（第2世代）を中心に、PCと外出先から利用する。Apple Watch SEの記録も連携対象とする。外部解析は学習等に使用されないことが条件で、技術選定では保守性と処理効率を優先する。

確認済み事項と、OS・配備先などの未決定事項は[開発計画](development-plan.md)に集約する。

## 2. 推奨する技術構成

**第一案はTypeScript + Next.js + pnpm + PostgreSQL。** 外出先利用のため、認証付きのクラウド配備を基本案にする。認証・DB・ファイル保管の候補にSupabaseを置く。具体的な配備先と契約は未決定。

pnpmはJavaScript／TypeScriptの依存管理ツール、Rustは言語なので、排他的な選択ではない。Rustを採用する場合はCargoで管理する。Cargoの役割は[公式ドキュメント](https://doc.rust-lang.org/cargo/commands/cargo.html)で確認した。

| 案 | 保守性 | 処理効率・制約 | 判断 |
|---|---|---|---|
| A：TypeScript一式、pnpm、Next.js、PostgreSQL | UIとサーバーの型・検証規則を共有しやすい。言語と配備単位を少なくできる | OCRの外部待機とDB処理があるため、言語変更だけで全体が速くなるとは限らない。測定が必要 | 初期版の推奨 |
| B：TypeScript UI＋Rust API／worker、Cargo併用 | 厳密な型と処理境界を作れる一方、言語・ビルド・API契約・運用が増える | 大量XMLの解析などCPU／メモリ負荷が実測で問題になった箇所に検討余地 | 必要箇所から将来追加 |
| C：Rust中心のウェブ構成 | Rustへの習熟が高ければ一貫させられる | UI・認証・OCR連携を含めた開発時間の比較が必要 | 現時点では採用しない提案 |

これは本アプリの規模と保守対象を考慮した設計判断であり、言語間の性能測定結果ではない。最初から別APIやマイクロサービスに分割しない。Rust導入の判断条件は、同じ実データ相当の入力で、ストリーミング処理・SQL・インデックス改善後も要求時間／メモリを満たさないこととする。

Next.jsのTypeScriptを含む導入手順は[公式Getting Started](https://nextjs.org/docs/app/getting-started)を参照。バージョンは実装開始時にサポート状況を確認して固定し、lockfileを管理する。pnpm利用を提案するが、今回の作業では依存インストールを行わない。

## 3. 論理構成

```mermaid
flowchart TB
  UI[iPhone Safari / PC browser] --> APP[認証付きWeb UIとサーバー]
  APP --> DB[(PostgreSQL)]
  APP --> STORE[非公開ファイル保管]
  APP --> JOB[永続ジョブ]
  JOB --> WORKER[取り込みworker]
  WORKER --> OCR[学習不使用条件を満たすOCR API]
  WORKER --> DB
  WORKER --> STORE
  HEALTH[将来: HealthKit連携アプリ] --> APP
```

ドメインロジックはfinance / meals / health / ingestionに加え、planning / routines / inventory / shoppingを分ける。長期目標・手続き・サブスクはgoals / procedures / subscriptionsとして共通の計画・支払機能を使う。単一コードベースを維持し、横断更新はアプリケーション層で同じDBトランザクションにまとめる。UI処理のタイムアウトに依存しないworkerを用意し、ジョブ状態はDBに永続化する。専用キュー基盤は必要になるまで増やさない。配備先が長時間workerを実行できない場合は対応するジョブサービスを選ぶ。

添付のメタデータはDB、実体は非公開ストレージに置く。サーバーで所有者を検証して短時間の閲覧権限を発行する。Supabaseを選ぶ場合、DBのRLSとStorageのポリシーを別々に設定する。[DBのRLS](https://supabase.com/docs/guides/database/postgres/row-level-security)、[Storageのアクセス制御](https://supabase.com/docs/guides/storage/security/access-control)。

## 4. 入力経路と実現性

| 入力元 | 初期の経路 | 制約と次の検証 |
|---|---|---|
| レシート | iPhoneで撮影／画像選択→OCR→本人確定 | SE実機でピント・回転・画像形式・アップロードを確認。JPEG/PNGを基本とし、HEICは変換または明確な案内が必要 |
| 収入・現金支出 | 簡易手入力と定番候補 | 初期は銀行自動連携なし。入出金CSVは本人が入手できる形式を後で調査 |
| 食事 | 定番・複製・名前と量・任意写真 | 栄養は任意。画像だけで摂取量を確定しない |
| 睡眠・活動 | 手入力・共通CSV | 日次値の出所・欠測を保持する |
| Appleヘルスケア | P1：XML書き出しの専用インポーター | 全件書き出しは大容量・高機密。対象項目と期間を絞る前処理を設計し、元ファイルをOCRへ送らない |
| Apple Watch継続同期 | P1：HealthKitを読むiOSアプリ等から認証付きで送信 | 端末権限、開発・配布環境、バックグラウンド更新を調査。ウェブ版とは別の開発範囲 |

Appleはヘルスケア情報のXML書き出しを案内している。[Appleの書き出し手順](https://support.apple.com/en-me/guide/iphone/iph5ede58c3d/ios)。HealthKitの利用にはアプリの機能設定とデータ種別ごとの権限が必要になる。[HealthKitの認可](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data)。この仕組みを踏まえ、ブラウザーだけでWatchデータを直接同期する構成は採らない。

iOS連携の試作では、読取拒否・該当データなし・通信断を0として送らない。利用可能な睡眠段階などは機種・OS・設定によって確認し、必須としない。Windowsでウェブ開発を進め、ネイティブ側のビルド・署名・配布環境は実装前の調査項目とする。

Androidは今回の対象外。将来対応する場合はHealth Connect用の別経路を検討する。複数ソースの歩数重複に関する公式の注意も参照する。[Health Connectの読み取り](https://developer.android.com/health-and-fitness/health-connect/read-data)。

## 5. OCR・外部処理の選定条件

候補はGoogle Cloud Document AI。公式資料には顧客データをDocument AIモデルの学習に使わない旨がある。[Document AIのデータ利用](https://docs.cloud.google.com/document-ai/docs/security)。これは選定根拠であり、「保管されない」「人手アクセスが一切ない」と同義ではない。

具体的なprocessorとversionについて日本語対応を確認し、必要なら日本語OCRの文字認識＋独自ルールで日付・店名・金額を候補化する。Expense Parserの名称だけで日本語レシートへの適合を判断しない。対応言語・抽出項目は[processor一覧](https://docs.cloud.google.com/document-ai/docs/processors-list)を参照する。

導入前に次を記録する。学習不使用の根拠URLと確認日、選択API・モデル、追加のデータ共有設定、保持期間と削除方法、リージョン、再委託や障害調査時の扱い、費用上限。条件に適合しないサービスは有効化しない。評価用画像も本人の同意範囲で扱う。

送信対象はレシート画像と解析に必要な最小情報に限定し、健康記録やアカウント全体を添えない。EXIF位置情報は送信前に除去する。任意のマスキングは提供できるが、抽出精度への影響を本人が確認する。一般向けチャット画面への転送をOCR連携として実装しない。

初期はLLMを必須にしない。将来LLMで構造化する場合も同じ非学習条件を適用し、文書内テキストは命令ではなく未信頼の入力として扱う。スキーマ検証と本人確定を必須にする。

## 6. 取り込み状態とエラー処理

`uploaded → queued → processing → needs_review → committed`。failedから再試行可能。途中からcancelledへ移行可能。CSVは行ごとの候補状態とジョブ全体の進捗を分ける。

1. ファイルの実体形式・サイズ・所有者・SHA-256を検証。暫定上限は画像10MB、CSV5MB／10,000行。超過は明示して拒否。変更は実測後に行う。
2. 原本保存後にジョブを作成。workerはリースと期限を持って取得する。期限切れは再取得可能。
3. 解析結果を候補にし、日付・JPY金額・内訳合計・未知単位・重複候補を検証。
4. 本人が候補を修正して確定。候補versionとidempotency_keyを検証して1トランザクションで保存。
5. 一時的な外部障害は最大3回、間隔を広げて再試行。形式エラー・権限エラーは自動再試行しない。外部APIの課金はDBの一意制約では止められないため、provider側IDも保持し重複呼出しを抑える。

CSVはUTF-8（BOM付き・なしを受理）、ヘッダー必須、引用符によるカンマのエスケープを採用。金銭の共通テンプレートは1行1取引・1分類（内訳は画面で追加入力）。`external_id`は任意。日付はISO日付、時刻はオフセット付きISO日時。以下はexpense/income用の最小例で、配布テンプレートには表の任意列も含める。

```csv
occurred_on,kind,amount_minor,currency,category,merchant,external_id
2026-09-30,expense,1200,JPY,未分類,Sample Shop,example-001
```

共通CSV v1の列契約を以下に示す。表の必須列はヘッダーと値の両方が必要。任意列は省略可、空欄はnullで0ではない。全形式で`external_id`（任意の文字列）を許す。列名が未知の場合は黙って捨てずエラーにする。

| 形式 | 必須列と型 | 任意列と条件付き必須 |
|---|---|---|
| 金銭 | occurred_on: date、kind: income/expense/refund/transfer、amount_minor: 正の整数、currency: JPY | category: 文字列（非transferで省略時は未分類）、merchant: 文字列、account/destination_account: 文字列（transferでは両方必須・別口座）、refund_of: UUID（refundのみ、同一所有者のexpenseを参照）。transferのcategoryは空欄 |
| 食事 | consumed_at: オフセット付き日時、timezone: IANA、meal_type: breakfast/lunch/dinner/snack/other、name: 非空文字列 | quantity: 正の小数、unit: g/ml/serving（量と単位は両方指定または両方省略）。energy_kcal/protein_g/fat_g/carbohydrate_g: 0以上の小数、nutrition_basis: unknown/label/database/estimate（栄養値があればunknown以外を必須）、nutrition_source: 文字列（database時は出典必須）。栄養値なしはunknown |
| 健康計測 | metric: weight/steps/condition、value: 数値、unit: kg/count/score（metricと対応）、granularity: instant/interval/daily_total、timezone: IANA、coverage: partial/complete/unknown | observed_at: 日時（instantで必須）、period_start/period_end: 日時（intervalで両方必須）、local_date: date（daily_totalで必須）。選んだ粒度以外の日時列は空欄。weight/conditionはinstantのみ、stepsはinterval/daily_total。値の範囲はデータ設計§5に従う |
| 睡眠 | started_at/ended_at: オフセット付き日時、timezone: IANA | awake_seconds: 0以上で区間長以下の整数。省略時は実睡眠不明。measurement_basisはcsv_manualとして生成 |
| 運動 | started_at/ended_at: オフセット付き日時、timezone: IANA、activity_type: walking/running/cycling/strength/other | active_seconds: 0以上で区間長以下の整数、distance_m: 0以上の小数。省略時は不明 |

金銭の口座名・分類名は既存マスターと完全一致で解決し、未知名はプレビューで作成または既存値への割当を本人が確定する。前後空白のみ除去する。CSV食事は1行1食事・1品目で取り込み、複数品目の完全復元にはJSONを使う。source_idはアップロード時に本人が選び、CSVに持たせない。source_record_keyやrecord_idはシステムで付与する。

この契約を開発計画L07で機械可読スキーマとダウンロード可能テンプレートへ落とし、上記の必須／条件付き必須／拒否条件で検証する。予定・ルーティン・在庫イベントのCSVは初期版に追加せず、UIと完全復元用JSONから扱う。

## 7. API契約案

全APIは本人認証必須。ownerはセッションから決め、リクエストのuser_idを信用しない。REST表記は責務の境界を示す案であり、使用フレームワーク確定後に実装する。

| 操作 | 入出力と規則 |
|---|---|
| POST /api/records/{domain} | 検証済み手入力＋Idempotency-Key → id, version。201、新規と同じ再送は同じ結果 |
| POST /api/imports | 添付参照＋source → 202 job_id。処理状態をポーリング |
| GET /api/imports/{id} | state, progress, candidates, validation_errors, retry_allowed |
| POST /api/candidates/{id}/commit | expected_version＋修正payload＋Idempotency-Key → record_id。データ設計§6の強い重複候補または入力元キーの内容矛盾が未解決なら422 |
| PATCH /api/records/{id} | expected_version必須。古い版は409、フィールド不正は422 |
| DELETE /api/records/{id} | ごみ箱へ移動。復元・完全削除は別操作とし明確な確認UIを置く |
| GET /api/dashboard | from, to, timezone → 値、既知件数／対象件数、coverage、updated_at |
| POST /api/exports | scope, format → 202 job_id。本人だけが短時間ダウンロード可能 |

エラーは`code, message, field_errors, retryable, request_id`を返す。403相当の他人のIDは存在を漏らさない404に統一する。ページ付き履歴を提供し、無制限の全件取得を既定にしない。

## 8. 保護・運用

本人専用のアカウントを作成し公開登録を無効にする。外出先向けにHTTPS、セッション期限、ログアウト、重要操作の再認証、CSRF対策、リクエスト上限を設ける。サービスキー・外部API鍵はブラウザーへ配布しない。

受け取る画像・CSV・将来のXMLは未信頼。実体と拡張子の不一致、巨大ファイルを拒否。CSV書き出しは表計算ソフトの数式解釈を無害化する表示用エクスポートにし、忠実な元値はJSONに保つ。XML実装時には外部実体を無効化し、ZIP内パストラバーサル・展開サイズを制限する。

ログは処理ID・状態・時間・エラー種別中心にし、レシート本文や健康値を含めない。障害調査用データも別途明示した範囲に限定する。開発・テストには架空データを使う。

バックアップはDBと添付を別々に保護し、同じ時点に整合させる。SupabaseのDBバックアップにはStorageの実体が含まれないため、添付の別バックアップが必要。[公式バックアップ説明](https://supabase.com/docs/guides/platform/backups)。秘密管理と復元手順も検証し、単なるCSV出力をバックアップと呼ばない。削除時の期限は[データ設計](data-model.md)に従う。

月額費用はWeb実行・DB・ストレージ／転送・OCR・バックアップ・必要なら認証メール／ドメインを分けて見積もる。無料枠で運用できるとは約束しない。月額上限が決まり次第、想定件数とプランを確認する。

資料の確認日：2026-09-30。外部仕様・価格・データ利用条件は実装開始時にも再確認する。

## 9. 計画・提案・関連更新の構成

P0の流れは「実績・予定・推定状態 → ルールと制約の検証 → 根拠付き提案 → 本人の採用・実行・変更 → 所有者・版・制約の再検証 → 型付き操作 → DB内の一括更新」とする。提案方式と配置順序は[領域別の生活支援](domain-workflows.md)§3に従う。

proposalに入力集合の版・根拠・期限・操作候補を保存する。採用は計画の作成／変更、実行確認は実績の作成／照合という異なる操作にする。

| 操作案 | 契約 |
|---|---|
| POST /api/proposals | 対象期間・領域→制約検証済み候補。候補0件と生成失敗を区別 |
| POST /api/proposals/{id}/apply | expected_version＋Idempotency-Key。期限切れ／入力状態の変化は409。変更集合を原子的に反映 |
| POST /api/plans/{id}/complete | expected_version＋領域別実績入力または既存record_id。型・所有者・重複を検証し、実績と計画状態を同時更新 |
| POST /api/plans/{id}/reschedule | 新しい時間または未配置。期限・依存・固定枠を再検証し、定期ルールを変更しない |
| POST /api/plans/{id}/skip | 今回の見送り。目標・実績・次回定義は独立して維持 |
| POST /api/action-groups/{id}/reverse | 依存する後続変更があれば409と影響一覧。なければ補償更新を一括適用 |

更新系はすべてownerをセッションから決定し、idempotencyとversionの規則を共用する。庫内品不足、同時編集、睡眠保護枠の競合をLLMの判断で回避させない。詳細はデータ設計§8〜14を正とする。

P1の自然言語入力・LLMは構造化候補と説明の生成に限定し、DBや外部サービスへ自由なSQL・操作を渡せない。「牛丼がなくなった」が消費か廃棄か不明なら、残量訂正として候補化し、摂取実績を推測で作らない。生成に失敗しても手入力・定番・ルール提案を利用できる。

外部LLMへの送信可否と非学習条件は、レシートOCRとは別のデータ範囲として本人に確認する。健康値・予定の題名等を一括で送らない。必要に応じて空き時間や本人が選んだ目標だけを使い、送信範囲と保存条件を設定画面で示す。

カレンダー読取はP1、外部書込はP2。各提供者のAPI・権限・認可取消・差分更新・削除の仕様を選定時に検証する。外部書込はDBとの原子性を約束せず、outbox等の送信台帳と操作キーを使い、成功／失敗／結果不明を照合する。結果不明時の無条件再送や、内部取り消しをもって外部も取り消されたと表示することを禁止する。

P0の通知はアプリ内のみ。P1の通知workerは原因ID・対象回・送信先で重複抑止し、予定変更・取消・一時停止を送信直前にも再検証する。復元処理で通知が再送されないことを検証する。

## 10. 目標・手続き・契約と共通制御

P0は本人入力と確認済み条件を使う。行政案内の法的判断、外部への提出・解約は実行しない。長期目標の節目はplan_itemsへ、手続きの準備はtasksへ、サブスクの次回請求はpayment_plansへ接続し、同じ予定や支出を別領域で複製しない。

| 操作案 | 契約 |
|---|---|
| POST /api/goals/{id}/reviews | 継続・変更・休止・達成等の本人確認。タスク完了は達成確認を代行しない |
| POST /api/procedures/{id}/events | 提出・差戻し・結果確認等の出来事を記録。API成功は外部提出成功を意味しない |
| POST /api/subscriptions/{id}/cycles | 安定したcycle_keyと確認済み条件から次回1請求を予定化。既存回は再利用し実績を作らない |
| POST /api/subscriptions/{id}/events | 契約先で本人が行った申出・確認・終了を記録。外部サービスへの書込は発生しない |
| POST /api/evidence/{type}/{id}/confirm | 確認した値・出所・再確認期限とexpected_version。本人確認の根拠を保存し、候補を再検証 |
| POST /api/lifecycle-changes | 対象・休止期間・操作と影響確認用version。既存期限・請求は保持し、新規任意提案だけを停止 |
| POST /api/capacity-overrides | 対象期間・領域・上限。長期目標や必須条件を変更せず、既存予定への変更は別の承認 |

各更新は認証・所有者・型・expected_version・Idempotency-Keyを検証し、DB内はaction_groupで原子的に更新する。状態遷移不正は422、古い版や根拠不足は409。手続きの完了を汎用タスク完了APIだけで実行できないよう、ドメインの状態遷移を必ず通す。

再確認ジョブは時刻の到来と根拠変更からreview_casesを作る。対象ごとのopen案件を1件にし、再実行で通知を増やさない。候補生成時だけでなく採用直前にも鮮度・管理状態・軽減期間を確認する。無効化済み領域の古い提案は採用不可だが、既存期限の閲覧や実際の支払の記録は継続できる。

入力元の失敗状態はlast_success_at付きで表示する。更新できない外部情報を空配列や0に置き換えない。P0では模擬入力元で障害と手動入力の共存を検証し、P1では再認可・差分同期・重複防止を実接続で検証する。外部LLMに案内書類・契約書を送る場合も、OCRとは別に送信内容・非学習条件を確認する。

外部サービスを選ぶまでメール連携等の取得能力を約束しない。手続きの添付は任意・非公開とし、本文・識別番号・契約情報を通常ログへ出さない。追加入力も既存のエクスポート・削除・復元の経路を使う。
