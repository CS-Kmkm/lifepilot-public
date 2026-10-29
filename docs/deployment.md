# Vercel・Supabaseへの配備手順

本人がLifePilotをVercel Hobby（関数は東京 `hnd1`）とSupabase Free（東京）へ配備・運用するための手順です（Issue #15・#18）。秘密値はこの資料、Git、チャット、スクリーンショットに残さず、パスワードマネージャーだけに保存します。リポジトリから確かめられない画面名・制限・挙動には「初回デプロイ時に確認」と書いています。確認した結果は、秘密値を除いてIssueへ記録します。

## 0. アプリ側で用意済みのこと

- `vercel.json` で関数リージョンを `hnd1` に固定しています。旧版の朝の処理（Vercel Cron の `/api/jobs/morning`）と、iPhoneショートカット用の `/api/capture` は、LP2への切替に合わせて削除しました（#173）。
- `package.json` の `engines` でNode.js 22系を指定しています（CIは22.18.0）。
- 本番（`NODE_ENV=production` で `LIFEPILOT_LOCAL_ONLY` なし）では、`DATABASE_URL` のPostgreSQLへ接続します。接続数は1関数インスタンスあたり既定で2本です（`LIFEPILOT_DB_POOL_MAX` で1〜20に変更可）。
- 外部ホストへの接続では、証明書を検証するTLSを常に使います。URLに `sslmode` や `ssl` などのTLS指定があっても取り除き、検証を無効にする指定は効きません。接続先を変えうる `host`・`hostaddr`・`port` などのクエリーパラメーターを含むURLは、起動時に拒否します。パスワードに記号がある場合はURLエンコードします。
- ログインの試行回数（全体で60秒あたり10回、正しいパスワードも数える）はDBの `lp2.rate_limits` に保存し、複数の関数インスタンスで共有します。保存するのは時刻だけで、パスワードやIPアドレスは保存しません。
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

## 3. 秘密値の生成

PowerShellで次を実行すると、64文字のランダムな値がクリップボードに入ります（画面には表示しません）。値ごとに1回ずつ実行し、すぐパスワードマネージャーへ保存します。

```powershell
$bytes = [byte[]]::new(32); [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); -join ($bytes | ForEach-Object { $_.ToString('x2') }) | Set-Clipboard
```

| 変数 | 値 |
|---|---|
| `LIFEPILOT_PASSWORD` | ログイン用。パスワードマネージャーで長いパスフレーズを作るか、上の方法で生成 |
| `LIFEPILOT_SESSION_SECRET` | 上の方法で生成（32文字以上） |

## 4. Vercelプロジェクト

> この節で `LIFEPILOT_PASSWORD` などを登録する前に、5節の手順1（Deployment Protectionの有効化）を済ませます。プロジェクトの作成直後から保護しておき、保護のない本番にパスワードを設定しません。

既存のHobbyアカウント（本人のホームページと同じアカウント）にプロジェクトを追加します。Hobbyは非商用利用に限られ、関数の実行時間・通信量などの無料枠はホームページと共有します。Usage画面で両方の合計を時々確認します。

1. 「Add New → Project」でGitHubの `CS-Kmkm/lifepilot` をImportします。GitHub Appのアクセス許可は、このリポジトリだけに限定します。
2. Framework PresetはNext.js、Root Directoryはリポジトリ直下のままにします。Install・Buildコマンドは既定（lockfileからpnpmを検出）を使います。ビルドログでpnpm 10とNode.js 22が使われたことを確認します（初回デプロイ時に確認）。
3. 関数リージョンは `vercel.json` の `regions: ["hnd1"]` で指定済みです。デプロイ後、Settings → Functionsで「Tokyo, Japan (hnd1)」になっていることを確認します。
4. Deployment Checksを設定し、環境変数を登録してから再デプロイします（次の2つの節）。最初のImport時のデプロイは環境変数がないため、ログインが503になっても問題ありません。

### 本番への切替条件（Deployment Checks）

環境変数を登録する前に、この節の手順5まで（チェック状態と割り当ての確認・記録）を済ませます。Import時の最初のデプロイはこの設定より前に作られますが、環境変数がないため503で止まり、データには触れません。

mainへのpushでVercelは本番ビルドを作りますが、CIの `Quality gate`（`.github/workflows/quality.yml`）が同じコミットで成功するまで、本番ドメインを新しいデプロイへ切り替えないようにします（Issue #18）。[VercelのDeployment Checks](https://vercel.com/docs/deployment-checks)を使い、トークンなどの秘密値はGitHubへ置きません。

1. Settings → Gitで、`CS-Kmkm/lifepilot` に接続していることを確認します。
2. Settings → Environments → Productionで、本番ドメインへの自動割り当て（automatic aliasing）が有効なことを確認します。
3. Settings → Build and Deployment → Deployment Checksで「Add Checks」を選び、Providerに「GitHub」を選びます。「Select checks to add」を開き、一覧が空なら「Show All Checks」をオンにして、`Quality gate` だけを選んで「Add」を押します。それでも見つからない場合は「Enter a GitHub SHA」に、CIが実行されたコミットのSHAを入れて探します。「Send workflow updates to Vercel」のコードは、現在のpushトリガー方式では追加しません。2026-10-10、ユーザーはこの画面から `Quality gate` を追加できたと報告しています。本番URLへの切り替え保留はまだ未確認です。
4. 環境変数はまだ登録せず、無害な変更（文書の修正など）をPRからmainへ入れます。その本番デプロイが `Quality gate` の完了まで `https://<project>.vercel.app` に割り当てられず、成功後に割り当てられることをDeploymentsで確認します。ビルドが完了（Ready）した時点で `Quality gate` がまだ実行中で、その間は割り当てられていなかったことを見ます。`Quality gate` がビルドより先に終わった場合は保留を観察できないため、成否と扱わず、別の無害な変更でやり直します。環境変数がない間のデプロイは503を返すだけなので、この確認に秘密値は要りません。Vercelの説明は保留の対象を独自ドメインとして書いているため、`<project>.vercel.app` でも保留されることをこの方式の採用条件にします。
5. 同じデプロイ・コミットについて、Vercel上の `Quality gate` がPendingからPassedへ変わることと、Pendingの間は本番URLへの割り当てが保留され、Passedの後に割り当てられることを確認します。割り当ての遅れだけでチェックが保留したとは判断しません。確認した結果（日時、コミット、Vercelのチェック状態、割り当てまでの状態）を、秘密値を除いてIssue #18へ記録します。4と5のチェック状態・割り当ての確認が通れば、Issue #18の該当項目を完了にし、`docs/ci-quality-gates.md` の該当段落を確認結果へ更新します。

3で設定できない場合や、4で `<project>.vercel.app` が保留されない場合は、Issue #18へ記録して連携方式を見直します（保留の対象になる独自ドメインを本番に使う、またはGitHub Actionsの `Quality gate` の後からデプロイする）。見直すまで、次の「環境変数」以降へ進まず、本番秘密値を登録しません。

失敗するコミットを意図的にmainへ入れることはしません。mainの保護ルールは `Quality gate` の成功を必須にしていましたが、2026-10-13からActionsの支払い制限により必須チェックを一時的に外しています。外している間も、失敗するコミットは入れません（経緯と復元手順は[CIの検証](ci-quality-gates.md)）。失敗時に割り当てが止まることは、4の保留の確認と、Vercelの説明（全チェックの成功まで割り当てない）を根拠とします。

運用上の注意:

- この方式は、`quality.yml` がmainへのpushごとに `Quality gate` を実行することに依存します（`repository_dispatch` は使わないため、workflowと `vercel.json` の変更は不要です）。mainへのpushトリガーを外したり、`paths` などで絞ったりしません。絞ると本番が切り替わらなくなります。
- `Quality gate` はジョブ名で識別されます。`quality.yml` のジョブ名を変えたり、別のworkflowに同じ名前のジョブを作ったりしません。変える場合は、mainの保護ルールとこの設定も同時に直します。
- デプロイの詳細画面の「Force Promote」は、このチェックを迂回して本番へ割り当てます。通常は使いません。緊急でやむを得ず使った場合は、日時と理由をIssueへ記録します。手動のPromote・Redeployや以前のデプロイへの切り戻しがチェックの対象になるかは、初回デプロイ時に確認します。
- チェックが失敗した本番ビルドは割り当てられないまま残ります。本番ドメインは直前の成功したデプロイのままです。原因を直した変更をPRからmainへ入れ直します。ただし、mainへ続けてpushしたために前の実行がキャンセルされて失敗した場合は（`quality.yml` は同じブランチの実行中の処理を取り消します）、対応は不要です。新しいコミットのデプロイが、その `Quality gate` の成功後に割り当てられます。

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

## 6. WAFのレート制限

アプリの制限に加えて、Firewall → Rulesで `/api/auth/login` へのレート制限ルールを1件追加します（Hobbyで使えるルール数は初回デプロイ時に確認）。例：パスが `/api/auth/login` と一致、IPごとに60秒あたり10リクエスト、超過時は429またはDeny。アプリ側の制限は本人アカウント全体で共有されるため、第三者の連続試行で本人も1分間ログインできなくなることがあります。Vercel AuthenticationとWAFで、アプリに届く前に止めます。

## 7. 初回ログイン

1. `https://<project>.vercel.app` を開き、Vercelのログインを通過した後、`LIFEPILOT_PASSWORD` でログインします。
2. iPhoneからは、Safariで同じURLを開いて入力します（取り込みは `/capture`）。アプリを開かずに送る入口と朝の通知は、#2 の判断まで設けません。

## 8. バックアップ（手動、週1回）

1. LP2の出力（`/api/lp2/export`、設定画面から）でJSONを書き出します。旧版の自動バックアップ（Windowsのタスク）は #176 で削除しました。
2. Session pooler（5432）の接続文字列で `pg_dump` を実行します。`pg_dump` はSupabaseのPostgreSQLと同じか新しい版を使います（例：`winget install PostgreSQL.PostgreSQL.17`、版は初回デプロイ時に確認）。CA証明書で検証するため、URLを `sslmode=verify-full&sslrootcert=<証明書のパス>` にします。

   ```powershell
   $env:PGURL = Read-Host 'Session pooler URL' -MaskInput
   pg_dump $env:PGURL --schema=lp2 --no-owner --format=custom --file "lifepilot-$(Get-Date -Format yyyyMMdd).dump"
   Remove-Item Env:PGURL
   ```

   Supabase CLIの `supabase db dump --db-url <同じURL>` も使えます（Dockerが必要な場合があります。初回デプロイ時に確認）。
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

GitHub・Vercel・Supabaseのアカウントが侵害された疑いがある場合は、パスキーとリカバリーコードを再発行してから、上の全項目を更新します。
