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

## 3. 論理構成（P0全体）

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

M0はcapture / tasks / routines / planning / notificationsと本人認証・保存・復元だけを実装する。M0の通知は朝1回の定時処理で足り、送信記録で重複を抑える。ファイルworkerとOCRはP0の取り込み段階で追加する。M1でmeals / inventory / shopping、以後finance / health / goals / procedures / subscriptionsを必要に応じ分ける。単一コードベースを維持し、横断更新はアプリケーション層で同じDBトランザクションにまとめる。UI処理のタイムアウトに依存しないworkerを用意し、ジョブ状態はDBに永続化する。専用キュー基盤は必要になるまで増やさない。配備先が長時間workerを実行できない場合は対応するジョブサービスを選ぶ。

添付のメタデータはDB、実体は非公開ストレージに置く。サーバーで所有者を検証して短時間の閲覧権限を発行する。Supabaseを選ぶ場合、DBのRLSとStorageのポリシーを別々に設定する。[DBのRLS](https://supabase.com/docs/guides/database/postgres/row-level-security)、[Storageのアクセス制御](https://supabase.com/docs/guides/storage/security/access-control)。

## 4. 入力経路と実現性

| 入力元 | P0以降の経路 | 制約と次の検証 |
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

金銭の口座名・分類名は既存マスターと完全一致で解決し、未知名はプレビューで作成または既存値への割当を本人が確定する。前後空白のみ除去する。CSV食事は1行1食事・1品目で取り込み、調達方法・食べ方・食品群はこのテンプレートでは不明として取り込み後に任意補足する。複数品目の完全復元にはJSONを使う。source_idはアップロード時に本人が選び、CSVに持たせない。source_record_keyやrecord_idはシステムで付与する。

この契約を開発計画V04で機械可読スキーマとダウンロード可能テンプレートへ落とし、上記の必須／条件付き必須／拒否条件で検証する。予定・ルーティン・在庫イベントのCSVは初期版に追加せず、UIと完全復元用JSONから扱う。

## 7. API契約案

全APIは本人認証必須。ownerはセッションから決め、リクエストのuser_idを信用しない。唯一の例外はPOST /api/capture（§9）で、Inboxへの追加だけを許す専用の資格情報で認証し、ownerはその資格情報から決める。REST表記は責務の境界を示す案であり、使用フレームワーク確定後に実装する。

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

アプリ外のCaptureはログイン状態に頼らず、Inboxへの追加だけを許す専用の資格情報を使う。値はハッシュで保存し、本人が一覧・失効できる。漏えいしても読取・整理・削除はできない。通知の内容は既定で件数のみとする。タイトル表示は本人が選び、選んだ経路で第三者（メール事業者等）が読める範囲を設定画面に示す。

受け取る画像・CSV・将来のXMLは未信頼。実体と拡張子の不一致、巨大ファイルを拒否。CSV書き出しは表計算ソフトの数式解釈を無害化する表示用エクスポートにし、忠実な元値はJSONに保つ。XML実装時には外部実体を無効化し、ZIP内パストラバーサル・展開サイズを制限する。

ログは処理ID・状態・時間・エラー種別中心にし、レシート本文や健康値を含めない。障害調査用データも別途明示した範囲に限定する。開発・テストには架空データを使う。

バックアップはDBと添付を別々に保護し、同じ時点に整合させる。SupabaseのDBバックアップにはStorageの実体が含まれないため、添付の別バックアップが必要。[公式バックアップ説明](https://supabase.com/docs/guides/platform/backups)。秘密管理と復元手順も検証し、単なるCSV出力をバックアップと呼ばない。削除時の期限は[データ設計](data-model.md)に従う。

月額費用はWeb実行・DB・ストレージ／転送・OCR・バックアップ・必要なら認証メール／ドメインを分けて見積もる。無料枠で運用できるとは約束しない。月額上限が決まり次第、想定件数とプランを確認する。

本書の上記各節にある外部資料は従来設計から継承した参考で、資料の確認日は2026-09-30。今回の見直しは製品設計であり、各サービスの最新仕様・価格・データ利用条件は導入前に再確認する。

## 9. M0とM1の実行境界

M0のCapture保存はLLM・OCR・分類を通さず、原文を本人のDBへ保存する。整理操作で型付き対象へ変換し、元のメモへ戻れるようにする。全領域の汎用エンジンを先に作らず、1つのタスク化と完了操作を縦に通す。

| 操作案 | 段階 | 契約 |
|---|---|---|
| POST /api/inbox | M0 | raw_text＋操作キー→原文の保存。自動分類なし |
| POST /api/capture | M0 | 追加専用の資格情報＋raw_text＋操作キー→Inboxへの保存だけ。読取・整理はできない |
| PUT /api/notification-settings | M0 | 経路・送信時刻・timezone・表示内容。送信は定時処理が行う |
| POST /api/inbox/{id}/organize | M0 | 対象種別と確認済み値または既存ID、版と操作キー。対象作成／リンク／状態更新を一括保存 |
| POST /api/plans/{id}/complete | M0→P0 | 領域ごとの実績作成または照合。計画の採用とは別 |
| POST /api/plans/{id}/reschedule または skip | M0 | 今回の変更のみ。定期定義を勝手に変えない |
| PUT /api/weekly-template と日別上書き | M0 | 本人入力の週間枠と例外。未設定でもタスクリストは使える |
| POST /api/proposals と /{id}/apply | M0→P0 | 任意のルール候補と本人採用。元の版・期限・制約を再検証 |
| POST /api/inventory/adjust | M1 | 現在残量と根拠を確認し、版と履歴を更新 |
| POST /api/meals/with-expense | P0 | 食事＋確認済み新規支出、または既存支出へのリンクを原子的に保存 |

所有者、型、版、操作キーを全更新で共用する。競合・古い提案は409、型・必要値不正は422。新規保存に既存版を要求せず、編集対象・根拠には版検証を適用する。内部の一括更新と外部処理の成功を同一視しない。詳細な状態・集計はデータ設計を正とし、APIごとに規則を複製しない。

M1の候補作成は少数の定番と明示ルール。入力スナップショット、使った規則の版、既知／不明、除外理由を残す。費用や所要時間が分からない候補を、時間・金額の最適解として選ばない。ロット在庫・価格収集・LLMなしで試す。

## 10. 後続領域と調査候補

長期目標・手続き・契約の状態遷移は各領域の操作として実装する。汎用タスク完了だけで手続き完了や契約終了を記録しない。外部サービスへの提出・解約・購入は行わない。

P1の自然言語処理はInboxの原文から型付き候補を作るadapterとする。自由なSQLや外部操作を渡さず、外部LLMに送る情報と非学習条件はレシートOCRとは別に本人確認する。失敗しても手入力とルールを利用可能にする。

| 調査候補 | 採否の前に確認すること |
|---|---|
| アプリ外の通知（Web Push、メール、購読カレンダー） | M0で1つ選ぶ。iOSでの受信条件（ホーム画面への追加、OS版）、ロック画面での表示、費用、配信の遅延と失敗の検知。実現性未確認 |
| iOSショートカット→認証付きAPI | M0のCaptureとP1のヘルスケア値で比較する。対象データの取得範囲、権限、手動／自動実行、重複・訂正・削除、秘密値の扱い、SE実機。実現性未確認 |
| iCal形式URLのカレンダー読取 | 認証・非公開URLの保護、繰り返し、例外、timezone、削除、更新頻度と遅延。提供元による差があり実現性未確認 |
| HealthKitアプリ／XML | 対象OS・端末・Mac有無、権限拒否と欠測、配布・継続同期の負担 |

これらは比較調査の候補であり、現在の機能や導入決定ではない。M0の通知とCaptureの手段は開発計画M00で1つずつ選ぶ。外部カレンダー読取はP1、外部書込はP2。書込を実装する場合は結果不明と再送の扱いを別途設計し、内部取消だけで外部変更も取り消せたと表示しない。

外部入力のlast_success_atと内容の確認時刻は別。取得失敗を空き予定や0実績へ変換しない。認可取消・復帰はP1で実接続を検証する。P0は模擬入力元で縮退動作を確認する。
