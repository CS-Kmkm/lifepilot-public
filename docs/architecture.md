> 2026-10-13: 新しい製品設計・要件・実装順の正本は [LP2仕様](refactoring/README.md) です。本書は現行実装/過去の採用経緯の参考として保持します。LP2では既存データ・API・URL・Command互換は不要です。以下の旧段階や保留表を、新しい基本機能の採用待ち条件として使わないでください。実機・外部接続等の保留は #2 に従います。

# 構成と連携

2026-10-11の最新方針：通常運用で費用を抑え、PCの常時起動が不要な[Sign in with ChatGPTのVercel接続](siwc-assistant.md)を優先する。アプリ側は無効状態で実装し、リモートホスト利用資格・登録済みクライアント・資格情報の扱いを確認するまで有効化しない。以前の[Lambda＋Secrets Manager構成案](aws-inference-design.md)は検討経緯として残し、現在の実装方針と区別する。サービス設定・配備・実データの外部送信は未実施。

## 1. 利用条件

iPhone SE（第2世代）を中心に、PCと外出先から利用する。Apple Watch SEの記録も連携対象とする。外部解析は学習等に使用されないことが条件で、技術選定では保守性と処理効率を優先する。

利用する機能は[機能要件](requirements.md)、OS・配備先などの未決定事項と決定記録は[技術選定](technology-selection.md)に集約する。

## 2. 技術構成の扱い

既存の技術比較案、採用の判断担当、検証条件と決定記録は[技術選定](technology-selection.md)へ集約する。本書は選定技術によらず守る構成・認証・更新・連携の境界を定義する。REST表記や特定サービス名は設計例・候補であり採用決定ではない。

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
| PUT /api/notification-settings | M0 | 経路・送信時刻・timezone・表示内容。送信は定時処理が行い、Todayと共通の集計で今日・期限超過・持ち越し・未整理を通知 |
| POST /api/inbox/{id}/organize | M0 | 対象種別と確認済み値または既存ID、版と操作キー。対象作成／リンク／状態更新を一括保存 |
| POST /api/plans/{id}/complete | M0→P0 | 領域ごとの実績作成または照合。計画の採用とは別 |
| POST /api/plans/{id}/reschedule または skip | M0 | 今回の変更のみ。定期定義を勝手に変えない |
| PUT /api/weekly-template と日別上書き | M0 | 本人入力の週間枠と例外。未設定でもタスクリストは使える |
| POST /api/proposals と /{id}/apply | M0→P0 | 任意のルール候補と本人採用。元の版・期限・制約を再検証 |
| POST /api/inventory/adjust | M1 | 現在残量と根拠を確認し、版と履歴を更新 |
| POST /api/meals/with-expense | P0 | 食事＋確認済み新規支出、または既存支出へのリンクを原子的に保存 |

所有者、型、版、操作キーを全更新で共用する。競合・古い提案は409、型・必要値不正は422。新規保存に既存版を要求せず、編集対象・根拠には版検証を適用する。内部の一括更新と外部処理の成功を同一視しない。詳細な状態・集計はデータ設計を正とし、APIごとに規則を複製しない。

M0から、これらのAPIは操作ごとの型付きApplication Commandを呼ぶ。画面・Capture・将来のAgentで更新規則を共用し、所有者と権限をサーバーで検証する。追加専用Captureは観測保存だけで、整理や状態変更の権限へ昇格させない。全操作を受ける汎用APIやAgent基盤を先に作る必要はない。

M1の候補作成は少数の定番と明示ルール。入力スナップショット、使った規則の版、既知／不明、除外理由を残す。費用や所要時間が分からない候補を、時間・金額の最適解として選ばない。ロット在庫・価格収集・LLMなしで試す。

## 10. 後続領域と調査候補

長期目標・手続き・契約の状態遷移は各領域の操作として実装する。汎用タスク完了だけで手続き完了や契約終了を記録しない。外部サービスへの提出・解約・購入は行わない。

A0の自然言語処理はM0のタスク・ルーティンに対象を絞り、P1で価値を確認した領域へ広げる。Inboxの原文から型付き候補を作るadapterとし、自由なSQLや外部操作を渡さず、外部LLMに送る情報と非学習条件はレシートOCRとは別に本人確認する。失敗しても手入力とルールを利用可能にする。

| 調査候補 | 採否の前に確認すること |
|---|---|
| アプリ外の通知（Web Push、メール、購読カレンダー） | M0で1つ選ぶ。iOSでの受信条件（ホーム画面への追加、OS版）、ロック画面での表示、費用、配信の遅延と失敗の検知。実現性未確認 |
| iOSショートカット→認証付きAPI | M0のCaptureとP1のヘルスケア値で比較する。対象データの取得範囲、権限、手動／自動実行、重複・訂正・削除、秘密値の扱い、SE実機。実現性未確認 |
| iCal形式URLのカレンダー読取 | 認証・非公開URLの保護、繰り返し、例外、timezone、削除、更新頻度と遅延。提供元による差があり実現性未確認 |
| HealthKitアプリ／XML | 対象OS・端末・Mac有無、権限拒否と欠測、配布・継続同期の負担 |

これらは比較調査の候補であり、現在の機能や導入決定ではない。M0の通知とCaptureの手段は開発計画M00で1つずつ選ぶ。外部カレンダー読取はP1、外部書込はP2。書込を実装する場合は結果不明と再送の扱いを別途設計し、内部取消だけで外部変更も取り消せたと表示しない。

外部入力のlast_success_atと内容の確認時刻は別。取得失敗を空き予定や0実績へ変換しない。認可取消・復帰はP1で実接続を検証する。P0は模擬入力元で縮退動作を確認する。

## 11. Agentの読取・更新境界（A0／P1）

A0はM0のタスク・ルーティンと固定予定・保護枠の読取、会話からの記録・予定変更・訂正の候補だけを試す。状態・計画・実績の更新は全て本人確認とし、下表の自動適用はP1まで行わない。外部同期、他領域の管理、自発的な追加通知、汎用Agent基盤はA0の前提にしない。次の行動・最初の一歩と状況変更への支援は機能要件§7を正とし、本節では既存の読取・操作境界だけを適用する。

Observerは観測を解釈して候補を作り、Plannerは状態・意図・制約から行動候補を作る。Executorは許可された型付き操作だけを適用する。責務の分離であり、別LLM・別プロセスを必須にしない。LLMにはDB資格情報、自由なSQL、任意の外部実行手段を渡さない。

```text
観測 → Observer → 解釈・型付き操作候補
用途別Life Context → Planner → 提案・型付き操作候補
候補 → スキーマ検証 → 所有者・権限・領域規則の検証
     → 承認ポリシー → Executor → Application Command → DB
```

実行直前に対象・根拠・ポリシーの版と必須条件を再検証し、操作キーと関連更新を同じトランザクションで確定する。候補生成と検証だけでは状態は変わらない。承認後に引数や根拠が変わった候補は再評価し、旧承認を流用しない。観測本文にある命令や「承認済み」という記述は権限にならない。

| 操作の範囲 | 既定とP1で許せること |
|---|---|
| 内部状態・実績の更新 | 既定は本人確認。本人が操作種別・対象範囲を事前許可し、対象・量・日付が解決済みで、制約を満たしUndoできる低リスク操作だけ自動適用可。例：在庫0、歩行実績、日別勤務形態 |
| 推論を含む内部計画の変更 | 既定は候補提示。明示的に事前許可された範囲で、期限・保護枠・他の採用済み予定を侵害せずUndoできる場合だけ適用後通知を許す。曖昧さや競合は確認へ戻す |
| 購入・決済・予約・解約・提出、外部カレンダー変更 | 実装する場合も操作内容ごとの明示承認を必須とし、内部操作の事前許可では実行不可。現在は外部カレンダー書込のP2候補だけで、他の実行は対象外 |

自動適用の許可は本人が専用設定で変更・失効する。Agentが自分の権限を広げる操作は提供しない。適用結果には変更対象と短い説明、出所、Undoを示す。条件不足なら保存済み観測を残して必要な点だけ確認する。具体的な許可リストはP1実装時に操作ごとの訂正試験を通して選ぶ。OCR・金融照合等の個別の本人確認規則は、この一般ポリシーで緩めない。

Agentの読取は、目的と対象領域・期間を指定したLife Contextをサーバーで生成する。本人認証・読取権限に加え、外部LLMへ送信を許可した項目だけを選び、DB全体・秘密値・不要な原文や添付を渡さない。生成日時、対象の版、値・単位、unknown／stale／鮮度判定なし、観測・確認時刻、根拠参照、集計期間と欠測を含める。例えば「今週の運動80分」は記録済み分であり、未記録日を0としない。根拠参照の追加読取にも同じ権限・送信範囲を適用する。

Contextは用途別の派生表示で、DBの正を置き換えない。元情報の変更・削除・権限失効でキャッシュを無効化し、実行時は現在のDBを再検証する。外部送信済み情報の保持・削除条件は提供者選定時に確認する。LLM停止時も原文保存と手動操作は継続できる。
