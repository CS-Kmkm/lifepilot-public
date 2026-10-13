# LifePilot

> **再設計の仕様:** [LP2 仕様索引](docs/refactoring/README.md)。生活全体の記録・自動取得/照合・専門/横断管理を統合する新設計です。既存互換性は不要とし、下記の現行機能の説明とは区別します。

少ない記録から、本人の目的と現在の制約に合う次の行動を示し、判断と着手の負担を減らす本人専用のウェブアプリです。食事・タスク・支出の記録と管理、在庫・買い物、Todayをローカルで利用できます。#1で議論した生活領域がM0の外へ先送りされていたため、LP2以前の要件見直しで三領域を現在の提供範囲に戻しました。

食事の予定を「予定どおり食べた」で実績にし、指定した食材の在庫を消費できます。買い物を確定すると、入庫と支払済み支出を一緒に記録します。支出は月別・分類別・店別に集計し、任意の支出／食費予算と比較できます。予定・未記録・不明を実績やゼロと混同しません。

食事入力から支出を同時作成したり、既存支出へリンクしたりできます。金額不明なら食事だけ保存し、後からリンクできます。同時作成した支出の取消・削除は食事と連動します。詳しくは[一括記録の実装記録](docs/meal-expense-link.md)を参照してください。

「在庫・買い物」の「調理を記録」で原材料と出来上がり量を保存できます。作り置きを食べる時は食事画面で調理済み品を選び、食べた量だけ在庫を減らします。段階での残量確認、購入分の期限入力、廃棄の訂正もできます。詳しくは[調理在庫の実装記録](docs/cooking-inventory.md)を参照してください。

レシート画像から日付・店名・品目・カテゴリの候補を読み取り、訂正後に支出へまとめて登録できます。解析はこのPC上のOpenAI互換ローカルLLM（llama.cpp `llama-server` など）、または既存ChatGPT利用枠を使うCodex接続を設定します。詳しくは[レシート読取りの手順と費用](docs/receipt-ocr.md)を参照してください。実レシートの精度評価は未実施です。

CSVの取引取込・表示出力、健康と運動の記録、目標と管理状態、朝のWebhook送信、タスクだけのAI会話をローカル実装しました。使い方は[CSV](docs/csv-transactions.md)、[健康・運動](docs/health-exercise.md)、[目標・管理](docs/goals-management.md)、[Webhook](docs/morning-webhook.md)、[次の一歩の相談](docs/task-assistant.md)を参照してください。会話はローカルLLM／Codexを選択でき、専用の接続設定と送信許可が必要です。

外出先への配備、iPhone実機でのCapture・通知到達、実モデルによるA0試用、AIによる献立提案は未検証・未導入です。元要件すべての完成ではありません。提供範囲と検証は[実装状況](docs/implementation-status.md)、受け入れ条件は[機能要件](docs/requirements.md)を参照してください。

## ローカルで起動

確認した環境はWindows 11／PowerShell、Node.js 22.18.0、pnpm 10.33.0です。依存版はpackage.jsonとpnpm-lock.yamlに固定しています。

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

ブラウザーで `http://127.0.0.1:3000` を開き、開発用パスワード `lifepilot-local` でログインします。起動コマンドはローカル接続に限定しています。初回は埋め込みPostgreSQLの起動に時間がかかる場合があります。

すぐメモからInboxへ保存し、「タスクにする」で予定日と期限を確認します。Todayで完了・延期・見送りができます。設定画面にはJSON出力・復元、Undo、ごみ箱、追加専用Capture資格情報があります。時間の設定と配置候補の採用は任意です。

DATABASE_URL未設定時はPGlite（埋め込みPostgreSQL）を使い、`.data/lifepilot` に入力した記録を保存します。これは外部PostgreSQL接続の検証を代替しません。ローカルの秘密値は `.data/session-secret` に保存します。両方をGitの対象外にしています。開発サーバーは一つだけ起動してください。

通常の本番モードにはPostgreSQLの `DATABASE_URL`、`LIFEPILOT_PASSWORD`、32文字以上の `LIFEPILOT_SESSION_SECRET`、公開先の `LIFEPILOT_APP_ORIGIN` が必要です。設定例は [.env.example](.env.example) にあります。費用・配備先・認証運用・バックアップ保持を確認してから採用します。

```powershell
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

ブラウザーテストは起動中のローカル開発版へ合成メモ・タスクを追加します。実データを使うサーバーでは実行せず、通常の開発サーバーを停止してから、別の開発用データディレクトリで起動してください。サーバー用PowerShellで実行します。

```powershell
$env:LIFEPILOT_DATA_DIR = '.data/browser-fixtures'
pnpm dev
```

別のPowerShellでブラウザーを作業ディレクトリへ導入し、テストを実行します。

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path (Get-Location) '.ai/browser-cache'
pnpm exec playwright install chromium
pnpm exec playwright test
```

朝の一覧は `local_preview` または設定済みのWebhook経路を選べます。設定で有効にし、32文字以上の `LIFEPILOT_JOB_SECRET` をサーバーと呼出元に設定すると `node scripts/morning-job.mjs` から保護された処理を呼べます。Vercelでは `vercel.json` のCron（毎日UTC 23時台＝日本時間8時台）が `CRON_SECRET` 付きで呼び出します。Webhookの接続設定・受付と端末到達の違いは[朝のWebhook](docs/morning-webhook.md)を参照してください。当日の朝一覧は、設定時刻から60分以内（当日23:59まで）の最初の呼出しで1件だけ作り、それより遅れた呼出しでの自動追送はしません。既定の08:00から送信時刻を変える場合は、`vercel.json` のスケジュールも対応するUTCの時に変えます。詳細は[実装状況](docs/implementation-status.md)を参照してください。

## 配備

配備先はVercel Hobby（関数は東京 `hnd1`）とSupabase Free（東京）です。`vercel.json` で関数リージョンと朝の処理の定時実行（`GET /api/jobs/morning`、`CRON_SECRET` で保護）を指定しています。アカウント保護、接続文字列とTLS、環境変数、Deployment Protection、バックアップ、秘密値の更新は[配備手順](docs/deployment.md)を参照してください。

## 資料の読み分け

これからの再設計は[LP2仕様索引](docs/refactoring/README.md)を入口に、製品コンセプト、領域・共通契約、画面と受入れ、担当Issueの順に読みます。従来資料は現在の実装や過去の判断の参考です。LP2の目標仕様と実装済みの事実を区別します。

### LP2の設計と実装計画

| 資料 | 役割 |
|---|---|
| [LP2製品コンセプト](docs/refactoring/product-concept-v2.md) | 生活全体の記録、自動取得、専門管理と横断管理 |
| [LP2要件・現行参考・担当の対応](docs/refactoring/feature-map.md) | 要件と実装Issue、旧ADRの継承・置換 |
| [Issue構造・依存関係](docs/refactoring/issue-structure.md) | LP2の担当、直接依存、採用と実装完了の区別 |
| [LP2実装計画](docs/refactoring/implementation-plan.md) | 新基盤から2本の生活フローへ進む順序と検証 |
| [データ・取得・AI基盤の方針](docs/refactoring/data-ai-foundation.md) | 正規化RDB、取得・照合、派生検索とAIの責務 |

次は #82 の要件対応確定から #100 → #101 → #88 の順に進めます。具体的な先行条件は[LP2実装計画](docs/refactoring/implementation-plan.md)を参照してください。

### 現行実装の参考

[実装状況](docs/implementation-status.md)と冒頭の各機能の手順を参照してください。現行コードの利用・検証の記録であり、LP2の完成を示すものではありません。

### 従来設計と監査（履歴）

| 資料 | 当時の役割 |
|---|---|
| [R0ソース・要件監査（履歴）](docs/refactoring/r0-feature-traceability.md) | 旧16画面・133 Commandの静的監査。LP2の実装要件ではない |
| [コンセプト](docs/concept.md) | 目的、AIの位置づけ、M0・A0と拡張先、元要求の採否 |
| [機能要件](docs/requirements.md) | 機能の大枠、守る12条件、段階別の範囲、画面と利用者の受け入れ条件 |
| [実装要件](docs/implementation-requirements.md) | 現行実装の元になったF01〜F40、N01〜N10、共有契約C01〜C08。LP2の実装入口ではない |
| [領域別の生活支援](docs/domain-workflows.md) | Agentの通常・予定変更・記録中断の体験、献立・補充の例 |
| [データ設計](docs/data-model.md) | 原文・計画・実績、商品在庫、金額・日時・欠測・訂正の意味 |
| [構成と連携](docs/architecture.md) | 段階別の構成、認証・API・外部処理・Agentの境界 |
| [技術選定](docs/technology-selection.md) | 既存の比較案、決める人、必要な検証、選定記録と開発開始条件 |
| [開発計画](docs/development-plan.md) | M0→A0→選んだ領域への拡張。複数GPT-6.1 Solの担当・依存・統合ゲート |
| [レビュー対応](docs/review.md) | GPT・Claudeの指摘への判断、変更点、今回の検証結果 |

## 従来の段階計画（履歴・LP2で置換）

以下はLP2以前の段階計画の記録です。LP2で採用済みの7専門領域・横断管理を再び候補へ戻したり、A0試用後へ延期したりする条件には使いません。現在の実装状態は[実装状況](docs/implementation-status.md)で確認してください。

- **M0 / Pilot**：分類なしのQuick Capture、Today、単発タスク・ルーティン、任意の週テンプレート。アプリを開かずにメモを追加でき、朝に今日のタスク・期限・持ち越し・未整理を知らせます。目標や空き時間の設定なしで開始できます。
- **A0 / Agent試用**：M0のタスク・ルーティンだけで、短い会話から次の行動・最初の一歩・予定変更を支援します。更新は全て本人確認。食事・家計・健康・OCRの完成を待たず、判断と着手、入力・確認・訂正の総負担を試します。
- **M1 / 食生活試作**：定番の食事、商品ごとの在庫・期限、買い物、調理・摂取。何を食べるか、何を補充するかをルールで提案します。
- **P0 / v1**：試用後に選んだ領域を継続利用します。金銭、健康、長期目標、手続き、サブスク、OCR等は拡張候補として残し、全機能の完成を一括の条件にしません。
- **P1以降**：実利用で価値を確認してから、Agentの他領域への展開・許可した内部操作の自動適用、Watch・カレンダー同期、価格や特売等を追加します。

M0とA0の通知は朝の一覧に限ります。朝の通知後に保存した当日中の用事は再通知されないため、時刻の通知が必要な用事には既存の端末リマインダーやカレンダーも本人が使います。メモ保存だけで期限通知が設定されたとは扱いません。

計画は実績にせず、不明を0にせず、管理停止を解約と解釈しません。増やす・減らす・維持する・守る対象と許容条件は本人が選びます。AIは候補作成・操作の窓口で、DBの記録を置き換えません。

M0ではLLMを使わず、原文・出所・操作・訂正の境界を先に通します。A0はTodayを開いた時や本人が相談・状況変更を伝えた時に支援し、全ての更新を本人が確認します。P1では短い会話や外部観測から状態を維持する領域を広げ、本人が事前許可した内部操作だけ自動適用して結果とUndoを示す設計です。

## 当時の利用条件と判断予定（履歴）

以下は従来計画での判断経緯です。最新の着手順はLP2実装計画、配備状態は[配備手順](docs/deployment.md)、外部試用の保留は #2 を参照してください。

iPhone SE第2世代・Apple Watch SE、PC、外出先利用を目指し、本人が3案の比較後にTypeScript／Next.js／pnpm／PostgreSQLを選択しました。当時はRustを実測で必要になった部分に検討し、外部OCRは学習不使用を条件に、具体的提供者・保持条件・配備先・費用上限を未決定としていました。

当時の次段階はPostgreSQLの統合・復元試験、配備先と費用、iPhone実機の入口と朝の通知経路の確認、および接続設定・専用同意後のA0実モデル試用でした。英語の担当範囲・作業依頼テンプレートは[計画時の実装エージェント向け手順（履歴）](.ai/implementation-dispatch.md)、作業契約・監査原文は[.aiの案内](.ai/README.md)を参照してください。
