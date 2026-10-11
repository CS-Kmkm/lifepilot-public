# AWS経由の外部AI設計案

2026-10-11。設計のみで、アプリへの実装、AWSアカウント作成、秘密値登録、サービス設定、公開配備、実データ送信は行っていない。本人の指定は「Vercel＋外部AI API」「Lambda＋Secrets Manager」「AWS全体の請求0円必須」「新しいAWSアカウント」。既存のローカルLLM／Codex経路は残す。

## 1. 0円条件と利用期間

**請求0円を守るため、対象になる新規顧客のFree account planだけで期間限定の試用を行う。有料プランへ移行して継続する設計にはしない。** 新しいアカウントを作るだけではFree planの適格性を証明できない。既存／過去のAWS利用がある場合は対象外になり得るため、作成画面とアカウント状態の確認を開始条件にする。[Free Tier FAQ](https://aws.amazon.com/free/free-tier-faqs/)

Free planは最大6か月、またはクレジットを使い切るまでの早い方で終了する。終了するとアカウントが閉じ、AWS上の資源へアクセスできなくなる。この期間中も、通常料金のあるサービスはクレジットを消費する。請求0円と、利用量・クレジット消費0は別である。[プランの選択](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html)

Secrets Managerは保存数・取得回数に通常料金があり、新規顧客の対象クレジットを利用できる。Lambdaが無料枠内でも、Secrets Managerまで恒久無料になるわけではない。[Secrets Manager料金](https://aws.amazon.com/secrets-manager/pricing/)

したがって、**Lambda＋Secrets ManagerでAWS請求0円を維持しながら、期限なしでAI機能を提供することは、この設計では満たせない。** 期限終了・残高不足で外部AIを止め、Vercelの手入力機能は継続する。期間限定試用を本人が受け入れることが有効化条件。外部AI提供者の料金と既存Vercel／DBの料金はAWS請求とは別で、外部AIの予算未設定時は送信を無効にする。

AWS Organizationsへの参加など、Free planから有料へ自動移行する操作も禁止する。Control Tower、Partner Network参加、Enterprise Agreementなど公式資料に列挙された移行条件も開始前に確認する。アプリ／配備用ロールにはアカウント・契約変更の権限を持たせない。所有者のroot／管理者操作まで技術的に封じるものではない。[移行条件](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html)

## 2. 構成と信頼境界

初期対象はA0のタスク会話だけ。OCRは画像・同意・上限の別設計が必要なため、自動で同じ経路へ切り替えない。

```mermaid
flowchart LR
  U[本人のブラウザー] --> V[Vercel：認証・同意・利用枠予約]
  V --> Q[既存SQL：呼出し前の台帳]
  V -->|OIDC／短期AWS資格情報で同期Invoke| L[Lambda：入力検証・独立した利用枠予約]
  L --> D[DynamoDB：重複・外部AI予算の台帳]
  S[Secrets Manager：提供者APIキー] --> L
  L --> P[固定した外部AI API]
  L -->|型付き候補| V
  V --> C[本人確認後に既存Commandで適用]
```

API Gateway、Function URL、SQS、非同期イベント起動を設けず、AWS SDKの同期Invokeを使う。ブラウザーへAWS資格情報・提供者キーを渡さない。追加するDynamoDBはAWS側の独立した予算／重複台帳であり、会話本文の保存先にはしない。利用可能なサービスとしてIAM・STS・Lambda・Secrets Manager・DynamoDBなどが公式一覧にあるが、実アカウントで必要な機能が使えることも検証する。高度な機能／有料プランが必要と表示された場合は、移行せず中止する。[Free Tier対象サービス](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html)、[同期Invoke](https://docs.aws.amazon.com/lambda/latest/dg/invocation-sync.html)

| 主体 | 許可すること | 許可しないこと |
|---|---|---|
| Vercel本番ロール | 指定したLambdaの本番エイリアスだけのInvoke、アカウントプラン状態の読取り | Secret読取り、DynamoDB変更、関数／IAM／契約の変更、他の関数のInvoke |
| Lambda実行ロール | 指定Secretの取得、指定台帳の条件付き更新、プラン状態の読取り、本文なしの運用ログ | アプリDBへの接続、任意Secret取得、関数設定／IAM／プラン変更 |
| 設定・停止担当 | 人が確認した配備と、対象関数の停止・キー失効 | アプリリクエストからの設定変更、予算の自動引上げ、有料移行 |

VercelのOIDC信頼条件はチーム・プロジェクト・`production`・audienceを完全一致にする。PreviewとDevelopmentは本番ロールを引き受けられず、初期は固定応答試験のみ。AWSリージョンは東京を候補として明示固定し、実アカウントで選択できることを確認する。Vercel側の実行リージョンから自動推定しない。[VercelのAWS OIDC連携](https://vercel.com/docs/oidc/aws)

Lambdaはサーバーで固定した提供者・HTTPSホスト・モデル・スキーマだけを呼ぶ。リクエスト由来のURL、Secret ARN、追加ヘッダー、モデル、システム指示、出力上限を採用しない。リダイレクトを追わず、TLS検証を維持する。秘密値は実行時に取得し、短時間のメモリーキャッシュだけに置く。環境変数にはSecret ARN等の識別子を置き、提供者キー自体は置かない。キャッシュの期限と失効後の停止手順を受入試験で確認する。[LambdaからのSecret取得](https://docs.aws.amazon.com/lambda/latest/dg/with-secrets-manager.html)

## 3. Lambdaの使用量と初期上限案

Lambdaの公開されている無料使用量は月100万リクエスト・40万GB秒。初期化コードの時間も課金対象なので、ハンドラーのタイムアウトだけで総使用量を計算しない。アカウント内の他の用途、全リージョン、試験・失敗・拒否・監視も利用枠の確認対象にする。[Lambda料金](https://aws.amazon.com/lambda/pricing/)

以下はAWSが提供する月次ハード上限ではなく、実装するアプリ側の保守的な初期値案。実測と料金条件の再確認までは外部送信無効である。

| 項目 | 初期値案 | 止める位置 |
|---|---|---|
| 月間Lambda呼出し予約 | 合計1,000回／UTC暦月 | VercelがInvokeする前。試験・保守用も同じ台帳に含める |
| A0の日次上限 | 既存の本人タイムゾーンの20回／日 | 既存制限を維持し、月次上限も併用 |
| 月間GB秒予約 | 50,000 GB秒 | Invoke前に1回50 GB秒を先に消費 |
| メモリー | 256 MiB | Lambda設定。変更は予算計算と再監査が必要 |
| 同時実行 | 予約同時実行1 | AWS設定。設定できない場合は有効化しない |
| Lambdaタイムアウト | 60秒 | AWS設定 |
| 外部HTTP | 全体45秒まで、残り時間不足なら開始しない | Lambda。鍵取得・台帳・出力処理の余裕を残す |
| Vercel／SDKの時間 | 実配備のルート上限180秒以上、要求全体140秒、同期Invoke待ち75秒・接続5秒まで | 現行の`maxDuration=180`だけで判断せず、実際のFluid Compute／プラン／配備設定を確認。不足する場合は無効のまま |
| 自動再試行 | 0 | AWS SDKは`maxAttempts=1`、提供者SDKも再試行無効。フロント・業務処理も自動再送なし |
| 入力／応答 | 文脈64 KiB、HTTP応答128 KiB、候補JSON64 KiBまで | VercelとLambdaの両方。送信前の入力トークン上限も別途設定 |
| 出力 | 初期案は最大3,072トークン | 固定した提供者設定。課金対象の推論トークン等も含めて保証できるモデルだけ有効化 |

ハンドラー部分だけの最大想定は `1,000 × 0.25 GiB × 60秒 = 15,000 GB秒`。初期化等に35,000 GB秒の計画上の余裕を含め、50,000 GB秒を予約する。これは1回の課金時間が200秒を絶対に超えないというAWSの保証ではない。初期化・異常終了を含む実際のBilled Durationとアカウント利用量を照合し、予約の見積りを超えた場合は次のInvokeを停止する。1,000回・50,000 GB秒はいずれも公表無料量より十分小さいが、請求0円の最終境界はFree planの継続であり、台帳だけではない。

予約同時実行は並列数を制限するもので、月間呼出し回数を制限するものではない。予約同時実行0は新しい実行を停止する手段に使える。[同時実行の設定](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)

VercelのHobbyは公式資料ではFluid Compute有効時に最大300秒、無効時に最大60秒で、Lambda60秒に認証・DB・通信を加える現在の案は後者で動かせない。開始条件は、実配備の対象ルートで180秒以上を使えること。SDKの既定待ち時間に依存せず上表の時間を明示し、Invoke前の認証・プラン確認・予約処理と、Invoke後の候補保存にも期限を設ける。SDK待ち切れは結果不明とし、Lambdaが停止したとは判断しない。有料プランへ上げて解消しない。[Vercelの実行時間](https://vercel.com/docs/functions/configuring-functions/duration)

## 4. 呼出し前の予約とAWS側の再検査

1. Vercelで本人認証、CSRF、会話専用の同意、対象版、文脈サイズ、既存日次上限を検証する。接続先がAWS＋外部APIになるため、新しい条件版で同意を取り直す。
2. プランAPIで`accountPlanType=FREE`・`accountPlanStatus=ACTIVE`、期限とクレジット残高を確認する。APIエラー・不明・期限切れ・PAIDならInvokeしない。取得結果の有効期限は最長5分とし、キャッシュ経由の場合も期限までの余裕を引いて検査する。[GetAccountPlanState](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_GetAccountPlanState.html)
3. 既存SQLとは別の利用量台帳を同じ保存基盤に設け、UTC月の回数／GB秒、操作ID、要求ハッシュ、状態を原子的に予約する。予算超過・DB障害・並行競合はInvoke前に拒否。残り1回に100件が並行しても許可は1件。同じIDの再送は新しいInvokeを起こさない。
4. 同期Invokeを1回だけ行う。通信失敗・結果不明でも予約を返さず、同じ操作を自動再実行しない。`processing → completed / failed / uncertain`を残す。新しい操作として本人が再試行する場合も新しい予約を使う。
5. Lambdaは停止フラグ、Free planの状態、入力スキーマ、期限、モデル条件を検査する。DynamoDBのトランザクションで、操作IDの初回取得と日／月の外部AI予算予約をまとめて行う。予算不足、重複、台帳障害なら提供者を呼ばない。月次予算の値は人が設定する管理領域で、実行ロールから増額できない。[DynamoDBトランザクション](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html)
6. 外部AI予算は、許容入力・最大の課金出力・価格表の版から算出した最大額を先に確保する。価格・トークン数を安全に上限化できなければ送信しない。結果不明の予約は返さない。初期は成功時も最大額を消費したままとし、実料金との差額返却は導入しない。
7. Lambdaは返答をスキーマ検証してVercelへ返す。Vercelは既存の候補検証・差分表示・版チェックを行い、本人の確認後だけ既存Commandを適用する。Lambdaはアプリ状態を変更できない。

VercelとAWSの台帳は目的が異なる。前者はLambdaを起動する前の利用抑止、後者はVercel側が誤動作・侵害された場合の外部AI費用と重複抑止。Lambda内で拒否しても起動済みのLambda使用量は発生する。IAMロールの侵害による大量の直接Invokeまで、月1,000回のアプリ台帳で保証できるとは扱わない。AWS側台帳にも本文・APIキーを保存せず、要求ダイジェスト・操作ID・予算・状態だけを保存する。会話削除・復元・全データ削除で利用枠をリセットしない。DBトランザクションの外で外部通信を行う。

許可する合成試験・保守のInvokeも同じ呼出し前の台帳と予約経路を通す。台帳の回数／GB秒はowner別に分割して枠を増やさず、対象AWSアカウントで共通の月次枠とする。ConsoleのTestボタン、直接CLI、別の試験関数、ヘルスチェックによるInvokeはこの設計の運用では使わない。配備／停止担当にも通常の直接Invoke権限を付けない。root等が経路を迂回した場合は、この利用枠制御の保証範囲外として停止・調査する。

要求には`schema_version`、サーバー発行の`request_id`、文脈と設定版の`request_digest`、`issued_at`、最長90秒の`expires_at`、同意条件版、許可された文脈だけを含める。Lambdaは時刻・ハッシュ・構造を検査し、同じIDで内容が異なる要求は拒否する。モデル等の実際の選択は固定したサーバー設定を正とする。要求の新規取得後に時間切れになった場合も取得を戻さない。台帳には本文なしのID／ダイジェスト／状態を少なくとも90日保持する。期限切れ要求は台帳の保持期間後も再取得できないようにし、TTL削除の時刻を判定に使わない。応答には同じID／ダイジェスト、スキーマ版、型付き候補、実測利用量を含めてVercel側でも照合する。外部API応答の生データをそのまま返さない。

## 5. 0円を維持する停止条件

初期の運用停止値案は、Free plan期限まで7日未満、または残高10 USD以下。数値は試用を早めに止める余裕であり、AWSの料金保証ではない。プラン状態・停止フラグ・有効化期限はVercelとAWSの両方で検査する。UTC月境界をまたぐ可能性がある予約は両月へ保守的に計上し、タイムゾーン変更で枠を増やさない。

| 条件 | 挙動 |
|---|---|
| FREE／ACTIVEを確認できない、期限／残高が停止値、利用上限、台帳障害 | 新しい推論を拒否し、手入力へ案内。自動再送しない |
| 送信許可の取消／候補の前提版変更 | 開始前なら送信しない。開始済み通信を取消できるとは表示せず、返答が来ても適用候補にしない |
| 意図しないPAID移行・IAM／関数設定変更・実使用量の想定超過 | 停止を維持し、人が調査。残高や月の更新だけで再有効化しない |
| 緊急停止 | Vercelの新規送信を止め、AWSで予約同時実行0、Invoke権限を取り除く。必要なら提供者側キーを失効 |
| Free plan終了 | 有料へ移行しない。AIは利用不可、Vercel側に保存した原文・候補・手入力は保持 |

停止は既に進んでいる通信／処理の取消ではない。Secrets Managerのキャッシュが残る可能性があるため、漏えい時は提供者側の失効も行う。外部AIの予算上限はAWS請求0円とは独立で、提供者側の制限が単なる通知か強制停止かも確認する。

AWS Budgets・Free Tier通知・CloudWatch監視は補助とする。課金と通知には遅延があり、アラートを月次ハード停止の代わりに使わない。請求0円の条件は、対象のFree planから移行しないこと。監視の遅延中も必ず永続的にAIを提供するという条件とは両立させない。[AWS Budgetsの遅延](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)

## 6. AWS内に置くものとクレジット消費

Lambda1関数、Secret1件、DynamoDBの小さな台帳1表、本文なしの運用ログを初期構成とする。SecretはAWS管理キーを使用し、クロスリージョン複製・顧客管理KMSキー・自動ローテーション関数を追加しない。DynamoDBの容量方式とログの保存日数は、実アカウントの無料量／クレジット消費を見積もって有効化前に固定する。容量自動拡張、PITR、追加バックアップ等を無断で有効化しない。

Secret保存、API取得、DynamoDB、ログ、通信、監視などもAWS全体の使用量として確認する。「Lambda無料だから全体無料」と判断しない。Secrets Managerの公式例では1件0.40 USD／月、取得10,000回0.05 USDだが、選択リージョン・税・適用クレジット等を実アカウントで確認する。これは請求発生の許可ではなく、クレジット消費の見積りである。[Secret料金例](https://aws.amazon.com/secrets-manager/pricing/)

NAT Gateway、VPC接続、Provisioned Concurrency、SnapStart、Lambda拡張、API Gateway、Function URL、X-Ray、常時ポーリング、独立した監視Lambdaは初期構成に入れない。ログへ原文・モデル応答・入力JSON・資格情報・例外の生データを出さず、操作ID・状態・遅延・件数だけを出す。Free plan終了前に外部提供者のキーを失効し、AWS上の台帳・ログを唯一の証跡にしない。通常の記録・バックアップは既存のアプリ側に残す。

## 7. 実装・有効化の受入条件

設計の対象は将来の外部API adapterであり、現行コードのVercel無効化を外すだけでは接続できない。`src/platform/assistant-providers.ts`にAWS経路、`src/platform/assistant.ts`にInvoke前の利用量予約、会話画面に外部送信用の同意・停止理由を追加する。型・保存／復元・削除・既存候補検証の境界を保つ。新しい秘密値や送信許可はJSONへ含めない。AWS資源とロールは後続の別作業で再現可能な構成として用意する。

| 検証 | 合成試験で確認する結果 |
|---|---|
| 予算の境界・競合 | 月次上限の最後の1枠だけを取得、超過時はInvoke0回、全削除／復元でも枠が戻らない |
| 試験・保守の計上 | 合成試験・保守も共通枠を1回消費。別ownerで枠が増えず、配備／停止担当ロールの直接Invokeは拒否。Vercelロール侵害による迂回は保証しない |
| 再送・応答喪失・クラッシュ | 同じIDはInvoke／提供者呼出しを増やさず、不明結果は勝手に再開しない。AWS側でも同一IDは一度だけ取得 |
| 認証・権限 | Preview・別プロジェクト・ブラウザーは本番Invoke不可、VercelはSecret取得不可、Lambdaは設定変更不可 |
| 無料プラン・期限・残高 | FREE／ACTIVE以外、API失敗、古い状態、期限7日前、残高10 USDで送信停止。有料移行・増額・自動再有効化なし |
| 入力・出力・価格 | 任意URL／モデル／Secret変更を拒否、サイズ・トークン上限を検査、価格不明は停止。キー／本文がログに残らない |
| 時間・停止・実使用量 | 外部45秒・Lambda60秒・同時実行1と、Vercel実配備上限180秒以上／要求140秒／SDK待ち75秒を確認。余裕不足では有効化しない。停止後の新規送信なし、開始済みを取消済みとは表示しない。Initを含むBilled Durationを取得・照合 |
| 業務状態 | 相談でタスクを自動変更しない。候補の拒否・失効・版変更・同意取消・重複適用を既存テストと外部adapterで確認 |

有効化前の未決定事項は、Free plan適格性と実状態、期間限定試用の本人確認、必要なIAM／OIDC機能の利用可否、外部提供者・モデル・データ保持／学習条件・入力トークン上限・外部AI予算である。外部AI予算の既定値は0で、決まるまで推論しない。実クラウド試験は別途、合成データと許可された利用枠で行う。今回の設計作業は、その試験や有料契約を実行する許可ではない。

設計の根拠・検証：[作業契約](../.ai/tasks/aws-inference-design.md)、[独立監査記録](../.ai/reviews/aws-inference-design-audit.md)。文書の根拠・技術監査と修正後の再確認は完了したが、実装・実クラウド試験は未実施。既存の操作境界：[タスク会話](task-assistant.md)。恒久的なAWS請求0円が必要な場合は、期限内に別方式を判断する。Free planの延長や、アカウント作り直しによる無料期間の反復を前提にしない。
