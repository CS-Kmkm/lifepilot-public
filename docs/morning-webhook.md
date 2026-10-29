# 朝の件数をWebhookで送る

> **旧版（削除済み）:** この文書が説明する旧版（LP2以前）のコードは、2026-10-29 に #176 で削除しました。判断と検証の経緯として残しています。いまのアプリはLP2です（[README](../README.md)）。

> 旧版の記録です。起動元の `/api/jobs/morning`、Vercel Cron、`scripts/morning-job.mjs` は、LP2への切替に合わせて削除しました（#173、2026-10-28）。LP2で朝の通知を設けるかは #2 で判断します。

設定画面で通知経路を「Webhookで件数を送る」にし、有効化すると、朝の処理が設定した接続先へJSONをPOSTします。初期値は無効です。接続先はサーバーの `LIFEPILOT_NOTIFICATION_WEBHOOK_URL`、Todayのリンクは `LIFEPILOT_APP_ORIGIN` に設定します。どちらもHTTPSです。Webhook URLは画面・JSONバックアップへ保存しません。

```text
LIFEPILOT_NOTIFICATION_WEBHOOK_URL=https://通知サービスの公開ホスト/接続先
LIFEPILOT_APP_ORIGIN=https://アプリの本番ホスト
LIFEPILOT_NOTIFICATION_TIMEOUT_SECONDS=10
```

通知サービス側には、このJSON形式を受け取って本人の端末へ届ける設定が必要です。特定サービスの通知APIをそのまま呼ぶ形式ではありません。

```json
{"event":"lifepilot.morning","delivery_id":"morning:Asia/Tokyo:2026-10-11","date":"2026-10-11","counts":{"today":1,"overdue":0,"carryover":0,"inbox":2},"url":"https://アプリの本番ホスト","text":"今日 1件・期限超過 0件・持ち越し 0件・未整理 2件"}
```

タスク名・メモ本文・健康値・金額は送りません。`Idempotency-Key` ヘッダーに日次枠のIDを付けます。接続先もこのIDで重複を抑止できると、手動確認時の判断に役立ちます。

朝の処理の起動は既存のVercel Cronまたは `scripts/morning-job.mjs` を使います。認証・配備保護と、設定時刻から60分以内の呼出しは[配備手順](deployment.md)を参照してください。端末の個別の期限通知は追加しません。

送信権をDBへ保存してからPOSTし、並行起動でも同じ日次枠から送信を開始するのは1処理です。2xxは「送信先が受付」であり、端末到達の証明ではありません。設定不備、DNS・接続拒否・TLS証明書など接続前の明確な失敗、408・429以外の4xx拒否は「送信失敗」として残します。タイムアウト・応答喪失・5xx・408・429・リダイレクトは処理結果を断定せず「結果不明」として残します。どちらも同じ日次枠から自動再送しません。制限時間は1〜30秒（既定10秒）。送信開始直前の停止確認後に無効化しても、すでに始まった通信は取り消せません。

無効・対象0件・復元当日は送信しません。復元後は外部経路が無効になり、本人が改めて選択・有効化します。実サービスへの送信とiPhone受信は開発時に行わず、採用した接続先で別途検証します。
