# ChatGPTの利用枠で「次の一歩」を相談する

> **旧版（削除済み）:** この文書が説明する旧版（LP2以前）のコードは、2026-10-29 に #176 で削除しました。判断と検証の経緯として残しています。いまのアプリはLP2です（[README](../README.md)）。

PCの常時起動を必要としないVercel版を優先する。LifePilot専用のSign in with ChatGPTで本人が許可した利用枠を使い、公式のResponses APIへ接続する。AWSのAPIキー中継はこの経路では使用しない。実装は初期状態で無効であり、実際のOAuth・契約枠・スマートフォンでの動作はまだ検証していない。

## 利用可能になる条件

Web版での本人認証と、ChatGPTの契約枠で推論する権限は別である。[Web認証の公式仕様](https://developers.openai.com/siwc/website)は選定されたパートナー向けで、[契約枠の公開案内](https://developers.openai.com/siwc/token-sharing-open-source)はオープンソース／ローカル実行を中心としている。リモートホスト版はアクセス確認が必要であり、環境変数を設定するだけで資格を取得できるわけではない。

公開仕様だけでは、Vercel向けクライアントの登録、HTTPSコールバック、要求する契約枠スコープ、機密クライアントの認証方式、下記のCookieによる短期トークン運搬の許可までは確認できない。**それらをOpenAIに確認するまで、有効化しない。** ローカル用の `dynamic_agent_client` をWeb版へ流用しない。ChatGPTのCookieやCodexの認証ファイルを取り出さない。

## 実装した接続と操作

```mermaid
sequenceDiagram
  participant U as 本人のブラウザー
  participant V as LifePilot / Vercel
  participant O as OpenAI
  U->>V: 本人ログイン後「ChatGPTで続ける」
  V->>U: PKCE・state・nonceを含む認可URL
  U->>O: LifePilot専用の認証と利用許可
  O->>U: 登録済みコールバックへ認可コード
  U->>V: 同一オリジンPOSTでコード交換
  V->>O: コード交換・署名と権限の検証
  V->>U: 暗号化HttpOnlyセッションCookie
  U->>V: 送信同意・相談
  V->>O: メモリ内の短期トークンで推論
  O->>V: 完了イベントと候補JSON
  V->>U: 候補と差分（まだ適用しない）
  U->>V: 差分を確認して適用
```

暫定方式として、アクセストークンだけを暗号化した `Secure` / `HttpOnly` / `SameSite=Lax` / `__Host-` セッションCookieで運ぶ。Max-Ageを指定せず、Cookie内部の有効期限・モデル・クライアント・オリジン・LifePilotの本人セッションを毎回検証する。ブラウザーのセッション復元でCookieが残っても内部期限は延長されない。これは「認証情報を一切保持しない」構成ではなく、**暗号化された短期資格情報をブラウザーが保持する暫定構成**であり、公式に承認された保管方式とはまだ主張しない。

トークンはJavaScriptへ返さず、localStorage／sessionStorage、DB、アプリ記録、JSON出力、環境変数、ログへ保存しない。Vercelはリクエスト処理中だけ復号する。更新用トークンは保持せず、最長1時間で再接続が必要になる。4KB近いCookieサイズ制限を考慮し、暗号文が3,800文字を超える場合は接続を拒否する。実際の発行トークンがこの範囲に収まるかも有効化前の確認事項である。[公開トークン仕様](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)と[資格情報の保護・更新仕様](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)を参照する。

本人用ログインCookieの `SameSite=Strict` は維持する。外部サイトからのコールバックGETではコード交換せず、最小のHTMLが同一オリジンPOSTを行う。POSTで本人認証・Origin・PKCE・state・署名・issuer・audience・nonce・subject・実際の付与スコープを検証する。外部サイトへのリファラーを抑え、コールバックURLは表示履歴から除く。配備先のアクセスログ等に認可コードのクエリを残さない設定は、配備前に別途確認する。

接続の開始・成功・解除で既存のChatGPT送信同意と未適用候補を無効化する。新しい接続IDで再同意が必要で、別端末の再接続でもこの本人用アプリの同意は更新される。解除はLifePilot側の短期接続を除く処理であり、OpenAI側の許可を取り消したとは扱わない。本人はChatGPT設定でもアプリの許可を解除できる。

会話は既存のタスク限定文脈（64KiB以下）、DBトランザクションによる1日20回、操作キーの重複防止、型付き候補、版・期限・明示的適用の検証を使う。接続有効期限に2分以上の余裕がなければ送信しない。HTTPは120秒、応答ストリームは2MiB、候補JSONは64KiBまで。SSEイベントの包絡情報・繰り返し分と候補本文の上限を分ける。自動再試行・APIキーへの切替・ツール実行はしない。

推論は固定の `https://api.openai.com/v1/responses` に `store:false` / `stream:true` で送る。中間テキストだけでは成功にせず、`response.completed` と型検証が必要である。利用上限・拒否・未完了・切断・不正候補は失敗として扱い、元の相談を残す。[推論仕様](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)・[プレビュー制限](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)を参照する。

ChatGPTの契約枠や許可済みクレジットは他の利用と共有され得る。この実装から追加クレジットの利用を確実に禁止する公式手段は未確認である。追加利用を避ける場合は、ChatGPT側のアプリ利用上限・クレジット設定を確認する。利用上限のエラーは当該リクエストを失敗とし、画面で使用量の確認を案内する。以後の手動送信まで一律に停止する仕組みではなく、日次上限は引き続き適用する。Lambda無料枠や外部APIの金額予約で契約枠の消費を管理するものではない。Vercel等の費用も別で、総費用0円を保証しない。

## 無効状態の設定例

`.env.example` の以下の値は、すべて初期値0である。

```text
LIFEPILOT_SIWC_ENABLED=0
LIFEPILOT_SIWC_HOSTED_APPROVED=0
LIFEPILOT_SIWC_COOKIE_APPROVED=0
LIFEPILOT_SIWC_USAGE_CONFIRMED=0
# LIFEPILOT_SIWC_CLIENT_ID=oaiapp_登録済みクライアント
# LIFEPILOT_SIWC_CLIENT_SECRET=機密クライアントで必要な場合のみ
# LIFEPILOT_SIWC_MODEL=利用可能なモデル
```

有効化条件は、登録済みクライアント・正確なHTTPSオリジンと `/api/assistant/chatgpt/callback` の登録、契約枠スコープの許可、Cookie方式の承認、保持・学習条件の適合、クレジット設定の確認、実際のVercel実行時間の確認である。固定の認可／トークンエンドポイント・resource値と、公開仕様にあるアクセストークンのJWT形式・RS256／JWKS・audience／client_id／scopeが、承認されたホスト型クライアントでも適用されるかを確認する。機密クライアントの場合は `client_secret_post` への対応も確認する。フラグは運用者の確認記録で、OpenAIの許可を代替しない。Vercel Previewではフラグを設定しても無効にする。実際のログイン・モデル選択・スマートフォン利用の受け入れ確認は、有効化判断と実データ送信の許可後に行う。

既存のPC用ローカルLLM・Codex経路は維持する。[従来の会話仕様](task-assistant.md)、[以前のAWS構成案](aws-inference-design.md)、[作業契約](../.ai/tasks/siwc-assistant.md)も参照する。

## 検証

模擬認証、Cookie改ざん・期限・セッション／設定変更、付与スコープ不足、PKCE・state・nonce、分割SSE、失敗・未完了・切断・過大応答、不正な操作候補を検査する。実アカウントの資格や本番OAuth成功の証拠にはならない。検証結果と独立レビューは[レビュー記録](../.ai/reviews/siwc-assistant-audit.md)に記載する。
