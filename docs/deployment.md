# Vercel・Supabaseへの配備手順

本人がLifePilotをVercel Hobby（関数は東京 `hnd1`）とSupabase Free（東京）へ配備・運用するための手順です（Issue #15・#18）。秘密値はこの資料、Git、チャット、スクリーンショットに残さず、パスワードマネージャーだけに保存します。リポジトリから確かめられない画面名・制限・挙動には「初回デプロイ時に確認」と書いています。確認した結果は、秘密値を除いてIssueへ記録します。

例外として、AI相談に答える本人のPCの常駐プログラム（#182、[11節](#11-ai相談のpcの常駐プログラム)）が使う3つの値（本番のURL、PC用のトークン、PC用のVercelの秘密値）は、そのPCに置きます。WindowsのDPAPI（現在のユーザー）で暗号化した1つのファイル（`%LOCALAPPDATA%\lifepilot-worker\secrets.dat`）だけに置き、リポジトリ・環境変数・ログには置きません。トークンは発行時に1回だけ表示され、なくしたら発行し直すので、パスワードマネージャーには保存しません。常駐プログラム用のCodexのログイン情報も、そのPCに置きます（置き場所は11節）。

## 0. アプリ側で用意済みのこと

- `vercel.json` で関数リージョンを `hnd1` に固定しています。旧版の朝の処理（Vercel Cron の `/api/jobs/morning`）と、iPhoneショートカット用の `/api/capture` は、LP2への切替に合わせて削除しました（#173）。
- `package.json` の `engines` でNode.js 22系を指定しています（CIは22.18.0）。
- 本番（`NODE_ENV=production` で `LIFEPILOT_LOCAL_ONLY` なし）では、`DATABASE_URL` のPostgreSQLへ接続します。接続数は1関数インスタンスあたり既定で2本です（`LIFEPILOT_DB_POOL_MAX` で1〜20に変更可）。
- 外部ホストへの接続では、証明書を検証するTLSを常に使います。URLに `sslmode` や `ssl` などのTLS指定があっても取り除き、検証を無効にする指定は効きません。接続先を変えうる `host`・`hostaddr`・`port` などのクエリーパラメーターを含むURLは、起動時に拒否します。パスワードに記号がある場合はURLエンコードします。
- ログインの試行回数（全体で60秒あたり10回、正しいパスワードも数える）はDBの `lp2.rate_limits` に保存し、複数の関数インスタンスで共有します。保存するのは時刻だけで、パスワードやIPアドレスは保存しません。
- 外部の宛先へのAI相談（#182）は本番の待ち行列に入り、本人のPCの常駐プログラムがPC用のAPI（`POST /api/lp2/ai-worker/claim`・`answer`・`fail`・`heartbeat`）で受け取って答えます。このAPIは本人のCookieでは通らず、設定画面で発行するPC用のトークン（`Authorization: Bearer`）だけで通ります。トークンはこの4つの経路にだけ使え、ほかのAPIには使えません。DBにはトークンのSHA-256のハッシュだけを置きます。資格の検査に失敗した要求は、`lp2.rate_limits` の別のキー（`ai-worker-auth`）で60秒あたり10回までです。上限に達している間は、トークンを確かめずに、正しいトークンの要求も429で断ります（推測を遅くするため。常駐プログラムは送り直します）。
- 相談の回答の文章は、本人が画面で表示して確認するまでDBの `lp2.ai_context_answers` に残ります。相談の期限（作成から30分。許可の期限が先ならそれまで）を過ぎた回答は、`pg_cron` が1分ごとに消します（[2節](#期限を過ぎた回答の削除pg_cron)）。回答はLP2の出力には含まれません。
- アプリの表はすべて `lp2` スキーマにあり、行単位セキュリティ（RLS）は設定していません。SupabaseのData APIに `lp2` スキーマを公開しないことで守ります（[LP2のデータベース](#lp2のデータベース)）。
- Supabaseのトランザクションプーラー（ポート6543）向けに、セッション単位の状態を使っていません。名前付きprepared statement、トランザクション外の `SET`、`LISTEN`、セッション単位のadvisory lockを使わず（起動時の移行はトランザクション単位の `pg_advisory_xact_lock`）、複数文の更新は `BEGIN`〜`COMMIT` の中で実行します。

## 1. アカウントの保護

1. GitHub、Vercel、Supabaseのそれぞれでパスキーを登録します。パスキーが使えない場合は認証アプリによる2要素認証を有効にします。SMSだけの2要素認証は避けます。
2. 各サービスのリカバリーコードをパスワードマネージャーへ保存します。
3. VercelはGitHubアカウントでログインしている場合も、Vercel側のパスキーまたは2要素認証を設定します（初回デプロイ時に確認）。

## 2. Supabaseプロジェクト

1. Supabaseで新しいプロジェクトを作ります。プランはFree、リージョンは「Northeast Asia (Tokyo)」を選びます。
2. DBパスワードは自動生成を使い、パスワードマネージャーへ保存します。英数字だけの値にしておくと、接続URLで文字のエスケープが不要です。
3. 東京リージョンやFreeプランを選べない場合は作成を中止し、代替のPrisma Postgres（東京）を検討します。代替時も接続文字列を `DATABASE_URL` に入れる点は同じですが、TLSとプーラーの条件を改めて確認します。
4. Data APIを無効にします。プロジェクト設定のData API（またはIntegrations）でAPIの公開を止めます（画面名は初回デプロイ時に確認）。無効にできない場合も、アプリの表は `lp2` スキーマにあるので、Data APIの「Exposed schemas」に `lp2` を加えません。
5. Database設定のSSL Configurationで「Enforce SSL on incoming connections」を有効にし、CA証明書（`prod-ca-2021.crt` など）をダウンロードします（初回デプロイ時に確認）。証明書は公開情報ですが、配置場所は控えておきます。

### 接続文字列

プロジェクトの「Connect」から2種類の接続文字列を取得します。ホスト名（`aws-0-ap-northeast-1.pooler.supabase.com` などの形）は画面の表示をそのまま使います。

| 用途 | 種類 | ポート | 形 |
|---|---|---|---|
| アプリ（`DATABASE_URL`） | Transaction pooler | 6543 | `postgresql://postgres.<project-ref>:<password>@<pooler-host>:6543/postgres?sslmode=require` |
| バックアップ（`pg_dump`） | Session pooler | 5432 | `postgresql://postgres.<project-ref>:<password>@<pooler-host>:5432/postgres?sslmode=require` |

- `?sslmode=require` が付いていなければ追記します。アプリのpgドライバーは `require` を証明書とホスト名の検証付きで扱います。
- `pgbouncer=true` などPrisma用のパラメーターは付けません。
- 証明書の検証について：SupabaseのCAがNode.jsの標準ルート証明書で検証できない場合、接続は `self-signed certificate in certificate chain` で失敗します。その場合は検証を外さず、ダウンロードしたCA証明書の中身（`-----BEGIN CERTIFICATE-----` から `-----END CERTIFICATE-----` まで）を `LIFEPILOT_DATABASE_CA` に設定します。設定時はURLの `sslmode` などを無視し、そのCAで検証します。どちらが必要かは初回デプロイ時に確認します。
- 検証を無効にする `sslmode=no-verify` は使いません。

### 接続の事前確認（任意）

本番のエラー応答はDBのエラー内容をログに出さないため、Vercelのログだけでは接続失敗の原因が分かりません。初回は手元のPowerShell 7で、リポジトリのディレクトリから接続を確かめます。入力値は画面と履歴に残りません。

```powershell
$env:DATABASE_URL = Read-Host 'DATABASE_URL' -MaskInput
# CAを使う場合だけ: $env:LIFEPILOT_DATABASE_CA = Get-Content -Raw .\prod-ca-2021.crt
node -e "const pg=require('pg');const u=new URL(process.env.DATABASE_URL);const ca=process.env.LIFEPILOT_DATABASE_CA;if(ca)for(const k of ['ssl','sslmode','sslrootcert'])u.searchParams.delete(k);const p=new pg.Pool({connectionString:u.toString(),ssl:ca?{ca,rejectUnauthorized:true}:true});p.query('select 1').then(()=>console.log('ok'),e=>console.error(e.code??e.message)).finally(()=>p.end())"
Remove-Item Env:DATABASE_URL, Env:LIFEPILOT_DATABASE_CA -ErrorAction SilentlyContinue
```

`ok` なら接続できます。`SELF_SIGNED_CERT_IN_CHAIN` などの証明書エラーなら、`LIFEPILOT_DATABASE_CA` を使います。

### 期限を過ぎた回答の削除（pg_cron）

期限を過ぎたAI相談の回答を、DBの関数 `lp2.purge_expired_ai_answers()` で1分ごとに消します（#182）。PCやVercelが止まっていても、期限から1分ほどで消えます。関数は物理版32への移行で作られますが、`pg_cron` の有効化と予定の登録は移行に入れていないので、本番で一度だけ行います。物理版32のデプロイの後、最初のログインでDBが移行されてから行います（関数がないと予定は毎分失敗します）。

1. Supabaseの Database → Extensions で `pg_cron` を有効にします（2026-10-29に1.6.4が使えることを確認。画面名は初回に確認）。SQL Editorで `CREATE EXTENSION IF NOT EXISTS pg_cron;` を実行しても同じです。
2. SQL Editorで予定を登録します。同じ名前で登録し直すと、前の予定が置き換わります。

   ```sql
   SELECT cron.schedule('lp2-purge-ai-answers', '* * * * *', 'SELECT lp2.purge_expired_ai_answers()');
   ```

3. 2分ほど待ってから、動いていることを確かめます。`status` が `succeeded` で、`return_message` にエラーがないことを見ます。

   ```sql
   SELECT start_time, status, return_message FROM cron.job_run_details
    WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'lp2-purge-ai-answers') ORDER BY start_time DESC LIMIT 5;
   ```

4. 実行の記録 `cron.job_run_details` は1日に1,440行増えるので、古い記録を週1回消す予定も登録します。

   ```sql
   SELECT cron.schedule('cron-history-cleanup', '0 3 * * 0', $$DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days'$$);
   ```

- 8節の週1回のバックアップの時に、3のSQLで直近の実行が `succeeded` であることを確かめます。予定が止まっていても、期限を過ぎた回答は画面に表示されず、次の送信・PCの受け取り・回答や失敗の報告・表示の確認でも消えます。ただし、それまでは行が残ります。
- 予定を外す時は `SELECT cron.unschedule('lp2-purge-ai-answers');` を実行します。

## 3. 秘密値の生成

PowerShellで次を実行すると、64文字のランダムな値がクリップボードに入ります（画面には表示しません）。値ごとに1回ずつ実行し、すぐパスワードマネージャーへ保存します。

```powershell
$bytes = [byte[]]::new(32); [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); -join ($bytes | ForEach-Object { $_.ToString('x2') }) | Set-Clipboard
```

| 変数 | 値 |
|---|---|
| `LIFEPILOT_PASSWORD` | ログイン用。パスワードマネージャーで長いパスフレーズを作るか、上の方法で生成 |
| `LIFEPILOT_SESSION_SECRET` | 上の方法で生成（32文字以上） |

AI相談のPCの常駐プログラム用の値は、この方法では作りません。PC用のトークン（`lpw_` で始まる）は、アプリの設定画面の「PCの常駐プログラムのトークン」で発行します。PC用のVercelの秘密値は、Vercelで作ります（5節）。どちらもVercelの環境変数には登録しません。

## 4. Vercelプロジェクト

> この節で `LIFEPILOT_PASSWORD` などを登録する前に、5節の手順1（Deployment Protectionの有効化）を済ませます。プロジェクトの作成直後から保護しておき、保護のない本番にパスワードを設定しません。

既存のHobbyアカウント（本人のホームページと同じアカウント）にプロジェクトを追加します。Hobbyは非商用利用に限られ、関数の実行時間・通信量などの無料枠はホームページと共有します。Usage画面で両方の合計を時々確認します。

1. 「Add New → Project」でGitHubの `CS-Kmkm/lifepilot-public` をImportします。GitHub Appのアクセス許可は、このリポジトリだけに限定します。
2. Framework PresetはNext.js、Root Directoryはリポジトリ直下のままにします。Install・Buildコマンドは既定（lockfileからpnpmを検出）を使います。ビルドログでpnpm 10とNode.js 22が使われたことを確認します（初回デプロイ時に確認）。
3. 関数リージョンは `vercel.json` の `regions: ["hnd1"]` で指定済みです。デプロイ後、Settings → Functionsで「Tokyo, Japan (hnd1)」になっていることを確認します。
4. Deployment Checksを設定し、環境変数を登録してから再デプロイします（次の2つの節）。最初のImport時のデプロイは環境変数がないため、ログインが503になっても問題ありません。

### 本番への切替条件（Deployment Checks）

環境変数を登録する前に、この節の手順5まで（チェック状態と割り当ての確認・記録）を済ませます。Import時の最初のデプロイはこの設定より前に作られますが、環境変数がないため503で止まり、データには触れません。

mainへのpushでVercelは本番ビルドを作りますが、CIの `Quality gate`（`.github/workflows/quality.yml`）が同じコミットで成功するまで、本番ドメインを新しいデプロイへ切り替えないようにします（Issue #18）。[VercelのDeployment Checks](https://vercel.com/docs/deployment-checks)を使い、トークンなどの秘密値はGitHubへ置きません。

1. Settings → Gitで、`CS-Kmkm/lifepilot-public` に接続していることを確認します。
2. Settings → Environments → Productionで、本番ドメインへの自動割り当て（automatic aliasing）が有効なことを確認します。
3. Settings → Build and Deployment → Deployment Checksで「Add Checks」を選び、Providerに「GitHub」を選びます。「Select checks to add」を開き、一覧が空なら「Show All Checks」をオンにして、`Quality gate` だけを選んで「Add」を押します。それでも見つからない場合は「Enter a GitHub SHA」に、CIが実行されたコミットのSHAを入れて探します。「Send workflow updates to Vercel」のコードは、現在のpushトリガー方式では追加しません。2026-10-10、ユーザーはこの画面から `Quality gate` を追加できたと報告しています。本番URLへの切り替え保留はまだ未確認です。
4. 環境変数はまだ登録せず、無害な変更（文書の修正など）をPRからmainへ入れます。その本番デプロイが `Quality gate` の完了まで `https://<project>.vercel.app` に割り当てられず、成功後に割り当てられることをDeploymentsで確認します。ビルドが完了（Ready）した時点で `Quality gate` がまだ実行中で、その間は割り当てられていなかったことを見ます。`Quality gate` がビルドより先に終わった場合は保留を観察できないため、成否と扱わず、別の無害な変更でやり直します。環境変数がない間のデプロイは503を返すだけなので、この確認に秘密値は要りません。Vercelの説明は保留の対象を独自ドメインとして書いているため、`<project>.vercel.app` でも保留されることをこの方式の採用条件にします。
5. 同じデプロイ・コミットについて、Vercel上の `Quality gate` がPendingからPassedへ変わることと、Pendingの間は本番URLへの割り当てが保留され、Passedの後に割り当てられることを確認します。割り当ての遅れだけでチェックが保留したとは判断しません。確認した結果（日時、コミット、Vercelのチェック状態、割り当てまでの状態）を、秘密値を除いてIssue #18へ記録します。4と5のチェック状態・割り当ての確認が通れば、Issue #18の該当項目を完了にし、`docs/ci-quality-gates.md` の該当段落を確認結果へ更新します。

3で設定できない場合や、4で `<project>.vercel.app` が保留されない場合は、Issue #18へ記録して連携方式を見直します（保留の対象になる独自ドメインを本番に使う、またはGitHub Actionsの `Quality gate` の後からデプロイする）。見直すまで、次の「環境変数」以降へ進まず、本番秘密値を登録しません。

失敗するコミットを意図的にmainへ入れることはしません。mainの保護ルールは `Quality gate` の成功を必須にしていましたが、2026-10-13からActionsの支払い制限により必須チェックを一時的に外しています。外している間も、失敗するコミットは入れません（経緯と復元手順は[CIの検証](ci-quality-gates.md)）。失敗時に割り当てが止まることは、4の保留の確認と、Vercelの説明（全チェックの成功まで割り当てない）を根拠とします。

運用上の注意:

- 2026-11-01から、CIはmainへのpushでは動かず、本番に出す時に手動で実行します（本人の判断、#195）。mainへのpushでVercelが作った本番ビルドは、そのコミットに `Quality gate` が出るまで割り当てられません。本番に出す手順は次のとおりです。
  1. 出す変更をmainへマージし終えます。大きな変更を含む時や前回から1週間以上たった時は、先に手元でブラウザ試験の全件と測定用の試験を流します（[CIの検証](ci-quality-gates.md)）。
  2. `gh workflow run quality.yml --ref main` で、mainの最新コミットに対してCIを実行します。前回の手動実行から変わった分だけを検証します。全部を検証し直す時は `-f full=true` を付けます。
  3. `gh run watch` などで `Quality gate` の成功を確かめ、Vercelのそのコミットの本番ビルドが本番に割り当てられたことをDeploymentsで確かめます。
  手動実行の `Quality gate` は、VercelのDeployment Checksが認めて割り当てます（2026-11-01に確認。#196のマージ `04d35b5` の本番ビルドは06:10 UTCにReadyになった後も割り当てられず、手動実行（run 41282913441）の `Quality gate` が成功した直後の06:59 UTCに本番ドメインへ割り当てられた。記録は#2）。割り当てられない場合は、`npx vercel@65.9.0 promote <dpl> --yes` で割り当て、#2へ記録したうえで方式を見直します。`Quality gate` を出す前のmainのコミットのビルドは、割り当てられないまま残ります。これは想定どおりです。
- `Quality gate` はジョブ名で識別されます。`quality.yml` のジョブ名を変えたり、別のworkflowに同じ名前のジョブを作ったりしません。変える場合は、mainの保護ルールとこの設定も同時に直します。
- デプロイの詳細画面の「Force Promote」は、このチェックを迂回して本番へ割り当てます。通常は使いません。緊急でやむを得ず使った場合は、日時と理由をIssueへ記録します。手動のPromote・Redeployや以前のデプロイへの切り戻しがチェックの対象になるかは、初回デプロイ時に確認します。
- チェックが失敗した本番ビルドは割り当てられないまま残ります。本番ドメインは直前の成功したデプロイのままです。原因を直した変更をPRからmainへ入れ直し、もう一度手動で実行します。ただし、手動実行を続けて起動したために前の実行がキャンセルされて失敗した場合は（`quality.yml` は同じイベントとブランチの実行中の処理を取り消します）、対応は不要です。

### 環境変数

Settings → Environment Variablesで、すべて「Sensitive」を有効にし、Environmentは「Production」だけを選びます。Previewには設定しないため、プレビューのデプロイは本番DBへ接続できず、503で止まります。Sensitiveの値は後から表示できないので、パスワードマネージャーを正とします。

| 変数 | 値 |
|---|---|
| `DATABASE_URL` | Transaction pooler（6543）の接続文字列 |
| `LIFEPILOT_PASSWORD` | 3節で作成 |
| `LIFEPILOT_SESSION_SECRET` | 3節で作成 |
| `LIFEPILOT_APP_ORIGIN` | `https://<project>.vercel.app`（本番ドメイン。末尾の `/` なし） |
| `LIFEPILOT_DATABASE_CA` | 必要な場合だけ。CA証明書の中身（複数行のまま貼り付け。改行を `\n` と書いた1行でも可） |

`LIFEPILOT_LOCAL_ONLY`、`LIFEPILOT_DATA_DIR`、`LIFEPILOT_LP2_DATABASE_URL` は設定しません。`LIFEPILOT_APP_ORIGIN` と異なるURL（デプロイごとのURLなど）からはログインできません。設定後、Deploymentsから最新の本番デプロイを「Redeploy」します。

### LP2のデータベース

LP2（`/home` 以下の画面と `/api/lp2`、ログイン）は、`DATABASE_URL` のDBに `lp2` スキーマを作って使います（#173）。接続の検証は上の0節のとおり（TLS、`LIFEPILOT_DATABASE_CA`、パラメーターの制限、`LIFEPILOT_DB_POOL_MAX`）です。

- 最初の接続で `lp2` スキーマを作ります。以後の起動では、DBの物理版が古ければ、同じトランザクションの中で現在の版まで移行します。複数の関数インスタンスが同時に起動しても、移行は1回だけ行われます。
- 移行のSQLが `COMMIT` より前に失敗した場合、そのトランザクションは取り消され、DBは移行前の版のままです。LP2の画面とAPIはエラーを返します。ただし、`COMMIT` の直後に接続が切れた場合や、別のインスタンスが先に移行を終えていた場合は、アプリがエラーを受け取っていてもDBは新しい版になっています。
- 新しい版のDBは古い版のデプロイから使えません（古い版は新しい版のDBを拒否します）。直前のデプロイへ戻す前に、Supabaseの SQL Editor で `SELECT version FROM lp2.schema_version;` を実行し、戻す先のデプロイの版（`src/lp2/schema.ts` の `physicalSchemaVersion`）と一致することを確かめます。一致しなければ戻さず、原因を直した変更を出します。
- 版を上げる変更を本番に出す前に、ローカルで[移行の試験](../tests/lp2/migrations.test.ts)が通っていることを確かめます。
- 旧版（LP2以前）のアプリとそのデータは使いません。旧版の `public` の表（`lifepilot_state`、`lifepilot_receipt_originals`、`lifepilot_rate_limits`）は2026-10-28に空にし（本人の判断、退避なし）、旧版のコードは #176 で削除しました。表そのものも2026-10-29に削除しました（Issue #2 に記録）。アプリは `public` の表を作らず、読み書きもしません。

## 5. Deployment Protection

1. **必須：** Settings → Deployment Protectionで「Vercel Authentication」を有効にし、範囲を「All Deployments」にします（Hobbyでも追加費用なしで選べます）。プライベートウィンドウで `https://<project>.vercel.app` を開き、Vercelのログイン画面になることを確かめます。この保護なしで本番を公開しません。保護を外すと、アプリのログイン回数制限（全体で60秒あたり10回）を他人が使い切り、本人がログインできなくなる恐れがあるためです。
2. 本人のブラウザーでは、Vercelにログインした状態でアプリを開きます。
3. アプリのログインで「少し待ってからログインしてください」と出た場合は、60秒待ってから再度試します。回数制限は本人1名向けに全体で共有しているためです。続けて出る場合は、保護が外れていないかと、Vercelのログで `/api/auth/login` への見覚えのないアクセスがないかを確認します。

### PCの常駐プログラムの通り方（Protection Bypass for Automation）

PCの常駐プログラムの要求は、そのままでは Vercel Authentication のログイン画面に止められます。Vercelの「Protection Bypass for Automation」（Hobbyでも使える。[公式資料](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation)、2026-10-29確認）の秘密値を、PC用に作ります。常駐プログラムはこれを `x-vercel-protection-bypass` ヘッダーで送ります。

1. Settings → Deployment Protection → Protection Bypass for Automation で、PC専用の秘密値を作ります（画面名は初回に確認）。環境変数 `VERCEL_AUTOMATION_BYPASS_SECRET` に入るものとは別にします。PC用の秘密値を作り直したり取り消したりする時に、再デプロイを要らなくするためです。作った秘密値は再デプロイなしで効きました（2026-10-31、#182に記録）。
2. 値をクリップボードに写し、11節の `setup.ps1` に入力します。この資料、チャット、スクリーンショットには残しません。

注意:

- この秘密値には期限がなく、プロジェクトのすべてのデプロイ・すべての経路で Vercel Authentication を通ります。漏れると、上の手順1で防いでいる状態（ログインの回数制限を他人が使い切れる）に戻ります。漏れた疑いがあれば、すぐ作り直します（10節）。
- 秘密値だけではアプリを操作できません。PC用のAPIはPC用のトークンを、ほかの画面とAPIは本人のログインを別に要求します。
- 秘密値を使うことは、2026-10-29に本人が決めました（[設計](refactoring/ai-async-consultation-design-20261029.md)の確認事項1）。

## 6. WAFのレート制限

アプリの制限に加えて、Firewall → Rulesで `/api/auth/login` へのレート制限ルールを1件追加します（Hobbyで使えるルール数は初回デプロイ時に確認）。例：パスが `/api/auth/login` と一致、IPごとに60秒あたり10リクエスト、超過時は429またはDeny。アプリ側の制限は本人アカウント全体で共有されるため、第三者の連続試行で本人も1分間ログインできなくなることがあります。Vercel AuthenticationとWAFで、アプリに届く前に止めます。

PC用のAPI（`/api/lp2/ai-worker/`）には、WAFのルールを足しません。Hobbyで使えるルールはログインに使っているためで、回数の制限はアプリで行います（0節。資格の検査に失敗した要求を60秒あたり10回まで）。正しい資格の要求は数えません。常駐プログラムは10秒ごとに受け取りを要求するので、ログインのルールの対象を広げる時も、このパスを含めないようにします。

## 7. 初回ログイン

1. `https://<project>.vercel.app` を開き、Vercelのログインを通過した後、`LIFEPILOT_PASSWORD` でログインします。
2. iPhoneからは、Safariで同じURLを開いて入力します（取り込みは `/capture`）。アプリを開かずに送る入口と朝の通知は、#2 の判断まで設けません。
3. このログインでDBが物理版32以降に移行された後、2節の「期限を過ぎた回答の削除（pg_cron）」の手順を行います。手順3で `succeeded` を確かめるまでは、外部の宛先（本人のPCのCodex）への許可を作りません。

## 8. バックアップ（手動、週1回）

1. LP2の出力（`/api/lp2/export`、設定画面から）でJSONを書き出します。旧版の自動バックアップ（Windowsのタスク）は #176 で削除しました。
2. Session pooler（5432）の接続文字列で `pg_dump` を実行します。`pg_dump` はSupabaseのPostgreSQLと同じか新しい版を使います（例：`winget install PostgreSQL.PostgreSQL.17`、版は初回デプロイ時に確認）。CA証明書で検証するため、URLを `sslmode=verify-full&sslrootcert=<証明書のパス>` にします。

   ```powershell
   $env:PGURL = Read-Host 'Session pooler URL' -MaskInput
   pg_dump $env:PGURL --schema=lp2 --no-owner --format=custom `
     --exclude-table-data=lp2.ai_context_answers --exclude-table-data=lp2.ai_worker_status `
     --exclude-table-data=lp2.ai_worker_credentials --exclude-table-data=lp2.ai_worker_reports `
     --file "lifepilot-$(Get-Date -Format yyyyMMdd).dump"
   Remove-Item Env:PGURL
   ```

   AI相談の回答の文章とPC用のトークンのハッシュをオフラインの媒体に残さないため、4つの表（`ai_context_answers`・`ai_worker_status`・`ai_worker_credentials`・`ai_worker_reports`）は定義だけを残し、中身を除きます（#182）。LP2の出力にも、この4つは含まれません。復元した後は、PC用のトークンを設定画面で発行し直します。`pg_cron` の予定は `cron` スキーマにあり、このバックアップに含まれないので、別のSupabaseプロジェクトに復元した時は、2節の `pg_cron` の有効化と予定の登録もやり直します。

   Supabase CLIの `supabase db dump` は、上の4つの表の中身を除く指定を引き継がないため、このバックアップには使いません。
3. 2つのファイルをパスワード付きで暗号化してからオフライン媒体へ移し、平文のファイルを削除します。例：7-Zipで `7z a -t7z -mhe=on -p lifepilot-YYYYMMDD.7z <ファイル>`（パスワードはパスワードマネージャーへ）。クラウド同期フォルダーには置きません。
4. 月に1回程度、合成データ用のPostgreSQLで復元できることを確かめます。本番DBへのテスト実行はしません。

## 9. Supabase Freeの一時停止

Freeプランは一定期間アクセスが少ないとプロジェクトを一時停止し、事前に警告メールが届きます（期間は初回デプロイ時に確認）。警告が来たらアプリを開いて利用します。停止された場合は、Supabaseのダッシュボードでプロジェクトを開き「Restore」で再開します。再開まで数分かかり、その間アプリは503になります。長期間停止したままにすると復元できなくなる場合があるため、警告メールは見落とさないようにします。

## 10. 秘密値のローテーション

漏えいの疑いがある時、または半年ごとに行います。新しい値を3節の方法で作り、Vercelの環境変数を更新して再デプロイします。

| 変数 | 更新後の影響 |
|---|---|
| `LIFEPILOT_PASSWORD` | 次回ログインから新しいパスワード |
| `LIFEPILOT_SESSION_SECRET` | 全セッションがログアウト |
| DBパスワード | Supabaseでリセットし、`DATABASE_URL` を更新 |

AI相談のPCの常駐プログラムの値は、Vercelの環境変数ではないので、次のとおり更新します。漏えいの疑いがある時、PCを手放す・初期化する時、または半年ごとに行います。

| 値 | 更新の仕方 | 更新後の影響 |
|---|---|---|
| PC用のトークン | 下の手順1〜5 | 前のトークンは発行し直した時点で使えなくなる |
| PC用のVercelの秘密値 | 下の手順1〜6（トークンも発行し直す） | 前の秘密値を消すと、それを使う要求は Vercel のログイン画面で止まる（新しい秘密値は再デプロイなしで効く。2026-10-31、作成時に確認。消した時に再デプロイなしで止まるかは未確認） |
| 常駐プログラム用のCodexのログイン | 常駐プログラムを止め、下のコマンドでログアウトし、11節の手順4でログインし直してから起動する | ふだんの `~/.codex` のログインには影響しない |

`setup.ps1` は3つの値をすべて求めて上書きし、トークンは発行時の1回しか表示されないので、トークンとVercelの秘密値はまとめて更新します。常駐プログラムは起動時に一度だけ値を読むため、止めてから更新します。

1. 常駐プログラムをCtrl+Cで止めます。
2. Vercelの秘密値も更新する時は、5節の画面で新しい秘密値を作ります（前の秘密値はまだ消しません）。
3. 設定画面で「トークンを発行し直す」を押し、新しいトークンを写します。
4. 11節の `setup.ps1` で、URL・新しいトークン・使うVercelの秘密値（更新しない時は今の値を5節の画面で写す。画面で再び表示できない時は、手順2で作り直す）を入力し、設定画面で「設定したので閉じる」を押します。
5. 常駐プログラムを起動し、相談を受け取れることを確かめます。
6. Vercelの秘密値を更新した時は、前の秘密値を5節の画面で消します。

常駐プログラム用のCodexからログアウトするコマンド（終わったら `Remove-Item Env:CODEX_HOME`）：`$env:CODEX_HOME = "$env:LOCALAPPDATA\lifepilot-worker\codex-home"; codex logout -c cli_auth_credentials_store="keyring"`

PCを使わなくなった時は、設定画面でトークンを取り消し、PC用のVercelの秘密値を消し、上のコマンドで常駐プログラム用のCodexからログアウトしてから、`%LOCALAPPDATA%\lifepilot-worker` を削除します。

GitHub・Vercel・Supabaseのアカウントが侵害された疑いがある場合は、パスキーとリカバリーコードを再発行してから、上の全項目を更新します。ChatGPTのアカウントが侵害された疑いがある場合は、ChatGPTの側でパスワードと2要素認証を見直し、すべての端末からログアウトしてから、常駐プログラム用のCodexにログインし直します（画面名は初回に確認）。

## 11. AI相談のPCの常駐プログラム

外部の宛先（本人のPCのCodex）へのAI相談は、本人のPCの常駐プログラム（`scripts/ai-worker/`）が答えます（#182、[設計](refactoring/ai-async-consultation-design-20261029.md)）。常駐プログラムが動いていない間、相談は待ち行列で待ち、相談の期限（作成から30分。許可の期限が先ならそれまで）が来ると期限切れになります。

> 実データ（本人の食事・在庫・栄養の記録）を送るのは、合成の材料での試行（#182の手順6）の後、#2で本人が許可してからです。それまでは本番で「本人のPCのCodex」への許可を作りません。

前提:

- Windows 11、PowerShell 7、Node.js 22系。
- `codex-cli` 0.166.0（`npm install -g @openai/codex@0.166.0`）。常駐プログラムは、npmの全体のフォルダー（常駐プログラムを動かすNodeのもの、次に `npm root -g` のもの）にある `@openai/codex-win32-x64` の `codex.exe` を直接起動します。起動の前に版が0.166.0（`scripts/ai-worker/codex.mjs` の `codexVersion`）であることを確かめ、違えば止まります（nvmなどでnpmの全体のフォルダーが2つあると、古い版が見つかることがあるため）。別の場所にある時は `--codex <codex.exe のパス>` で渡します。版を上げる時は、合成の材料で試行し直してから `codexVersion` を直します（app-serverはexperimentalで、版の更新で壊れることがあるため）。ただし0.160.1から0.166.0へは、本人の判断（2026-10-31）による例外として試行し直さずに移しました（起動の引数がすべて受け付けられることだけを確かめました）。試行は `node scripts/ai-worker/trial.mjs` で行い（本番にはつなぎません）、結果を#182と同じ項目で確かめます。
- ChatGPTの「Improve the model for everyone」と、Codexの「Include environments」をオフにしておきます（許可の画面で本人が確認する条件）。

準備（最初に1回）:

0. 2節の「期限を過ぎた回答の削除（pg_cron）」が済み、予定が `succeeded` で動いていることを確かめます。
1. アプリの設定画面の「PCの常駐プログラムのトークン」で「トークンを発行する」を押し、表示されたトークンをクリップボードに写します。
2. 5節の手順で、PC用のVercelの秘密値を作ります。
3. リポジトリのディレクトリで `pwsh -File scripts/ai-worker/setup.ps1` を実行し、本番のURL（`https://<project>.vercel.app`）、トークン、Vercelの秘密値を入力します。トークンと秘密値は画面に表示されません。値は `%LOCALAPPDATA%\lifepilot-worker\secrets.dat` に暗号化して置かれ、そのPCのそのWindowsユーザーでしか読めません。終わったら設定画面で「設定したので閉じる」を押します。
4. `setup.ps1` が最後に表示するコマンドで、常駐プログラム用のCodexに一度ログインします。専用の設定フォルダー（`%LOCALAPPDATA%\lifepilot-worker\codex-home`）を使い、本人のふだんの `~/.codex` は使いません。終わったら、そのPowerShellを閉じるか `Remove-Item Env:CODEX_HOME` を実行します。

   ```powershell
   $env:CODEX_HOME = "$env:LOCALAPPDATA\lifepilot-worker\codex-home"; codex login --device-auth -c cli_auth_credentials_store="keyring"
   ```

   ログイン情報は、資格情報マネージャーを使う設定（`cli_auth_credentials_store="keyring"`。常駐プログラムもこの設定でCodexを起動します）にしています。codex-cli 0.160.1の試行では、ログイン情報は専用の設定フォルダーの `secrets\codex_auth.age` に暗号化して置かれ、その鍵がWindowsの資格情報マネージャー（`LegacyGeneric:target=secrets|<16桁の英数字>.codex`）に置かれます。平文の `auth.json` は作られません（手順6の試行で確認）。

起動と停止:

- リポジトリのディレクトリで `node scripts/ai-worker/worker.mjs` を実行します。最初は本人が手動で起動します（ログオン時のタスクにするかは、使ってから決めます）。
- 10秒ごとに相談を1件受け取り、Codex（`gpt-6.1-sol`）で回答して返します。回答を作っている間は10秒ごとに死活を送ります。相談が待っている間、食事の画面に、PCの常駐プログラムが動いているか（直近1分以内に受け取りか死活があったか）が表示されます。
- ログは1行ごとのJSONで、時刻・相談のID・状態・所要時間・失敗の種類だけを画面に書きます。材料・回答・トークンは書きません。
- Codexは相談ごとに、一時フォルダー（`%TEMP%\lifepilot-worker-run-*`）の中の空の作業フォルダー、Codexのデータベースのフォルダー、その相談のためのモデルの定義で動きます。終わるとこの一時フォルダーを消します。Codexのログのデータベースには入力の全文が残ることがあるため、専用の設定フォルダーには置きません（手順6の試行で確認）。Windowsがファイルを使っていて消せなかった時は、ログに `cleanup_failed` を書き（中身は書きません）、次の相談の前と次の起動時に消し直します。`cleanup_failed` が続く時は、常駐プログラムを止めてから `%TEMP%\lifepilot-worker-run-*` を手で削除します。
- モデルの定義は、相談のたびに専用の設定フォルダーの `models_cache.json` から `gpt-6.1-sol` の項目を取り、子エージェントとファイルの書き換えの道具を外して書きます（機能の設定だけでは子エージェントが外れないため）。`models_cache.json` に項目が無い時は、Codexにモデルの一覧を1回求めます。それでも見つからない時、その相談は失敗（`codex_error`）になり、材料は送られません。
- Ctrl+Cを1回押すと、処理中の相談を止め、何も報告せずに終了します。止めた相談は、受け取りの期限（受け取りから10分。相談の期限が先ならそれまで）の後、1回目の受け取りだったなら待ち行列に戻り、2回目だったなら失敗になります。受け取りの期限が相談の期限と同じだった時（相談の期限で短くなった時）は、どちらでも期限切れになります。1回目で待ち行列に戻った相談も、相談の期限までに受け取られなければ期限切れになります。2回押すとすぐ終了します。
- 終了コード2で止まった時は、トークンかVercelの秘密値が拒まれています。設定画面でトークンの状態を確かめ、必要なら発行し直して `setup.ps1` で入力し直します。
