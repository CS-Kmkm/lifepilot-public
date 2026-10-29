# Windowsで週1回バックアップする

> **旧版（削除済み）:** この文書が説明する旧版（LP2以前）のコードは、2026-10-29 に #176 で削除しました。判断と検証の経緯として残しています。いまのアプリはLP2です（[README](../README.md)）。

このPCで、毎週日曜20:00（日本時間）にLifePilotのバックアップを `C:\LifePilotBackups` へ暗号化して保存します。Windowsにサインインしている間に動作し、予定時刻に動かなかった分は次のサインイン時に取得します。PC停止中の過去の状態をさかのぼって保存することはできません。

## 初回設定

このPCではPostgreSQL 18.6とage 1.3.2を `.data/backup-tools/pgsql` と `.data/backup-tools/age` に準備済みです。別のPCで準備する場合は、リポジトリ、Node 22.18.0以上、PowerShell 7、pnpmの依存関係を用意して次を実行します。公式EDBとageの配布ZIPを取得し、固定したSHA256を検証します。ageのハッシュは公式リリースの値、PostgreSQLのハッシュは公式HTTPS配布から今回取得したファイルの値です。PostgreSQLサービスはインストールしません。

以下のコマンドは、このPCのリポジトリ配置 `C:\Users\user\lifepilot` を使っています。別PCや別の配置で実行する場合は、すべてのコマンドのこの部分を実際のリポジトリの場所に置き換えてください。

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\install-tools.ps1
```

PowerShell 7で次を実行します。

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\setup.ps1
```

1. ダウンロード済みのSupabase CA証明書のファイルパスを入力します。エクスプローラーの「パスのコピー」で取得できます。再取得は [Supabase Database Settings](https://supabase.com/dashboard/project/<project-ref>/database/settings) のSSL設定から行います。
2. 元のSupabase DBパスワードを入力します。URL用の `%25` へ置き換えず、元の `%` のまま入力します。画面には表示されません。
3. 復元用の秘密鍵がクリップボードに入ります。パスワードマネージャーに、Website `https://your-app.vercel.app`、ユーザー名 `LifePilot Backup Recovery Key`、パスワード欄に秘密鍵を保存します。
4. 保存後、PowerShellへ戻って `SAVED` と入力します。

DBパスワードと復元鍵はWindowsのDPAPIで暗号化して保存し、同じWindowsユーザーだけが利用します。復元鍵のパスワードマネージャーへの保存は、PC故障やWindowsアカウントの喪失時に必要です。秘密値をチャットへ貼りません。

保存確認を中止したり通常の例外で終了した場合も、復元鍵がクリップボードの現在値のままなら消去します。途中で別の内容をコピーした場合は、その内容を残します。プロセスの強制終了や電源断、Windowsのクリップボード履歴からの消去までは保証できません。

初回のバックアップと読み戻し検証が成功した後にタスクを登録します。初回取得に失敗した場合はタスクを登録しません。設定ファイルを作成済みの場合は上書きしないため、原因を直した後に `run.ps1`、次に `schedule.ps1` を実行します。DBパスワードの入力間違いや変更は、次のコマンドで更新します。復元鍵は保持され、以前の保護済み資格情報も残ります。更新後に `run.ps1` で成功を確認し、未登録の場合だけ `schedule.ps1` を実行します。

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\update-password.ps1
```

## 保存内容と確認

毎回、新しい `lifepilot-<日時>-<ID>` フォルダーに次を作ります。

- `database.dump.age`：publicスキーマのDBバックアップ。レシート原本のテーブルも含みます。`--no-acl` でロール権限の付与を除外します。所有者情報とテーブルのRLS設定は含みます。所有者を再現しない指定は復元時に行います。
- `lifepilot.json.age`：アプリのJSON復元形式。レシート原本を含み、Capture資格情報は含みません。
- `manifest.json`：完了時刻、検証結果、暗号化済みファイルのハッシュ。
- `manifest.json.age`：同じマニフェストを暗号化したもの。復元時にはこれを認証付きで復号し、2つの暗号化ファイルのハッシュを照合してから平文を作ります。

JSONとDBは同じPostgreSQLスナップショットで読み取ります。平文のJSONやDBダンプをディスクへ書かず、ストリームをageで暗号化します。成功判定の前に、暗号化JSONを復号してアプリの形式・件数・ハッシュを検証し、DBダンプを復号して `pg_restore --list` でアプリの3テーブルを確認します。これは毎回のアーカイブ読み戻しであり、DBへの完全復元試験とは区別します。取得途中で失敗したフォルダーには `FAILED` が付き、復元には使いません。過去のバックアップは自動削除しません。

`C:\LifePilotBackups\last-run.json` が最新の実行結果、`last-success.json` が最後の成功です。タスク スケジューラの `LifePilot Weekly Encrypted Backup` でも次の実行時刻と結果を確認できます。PC起動・ネット接続・Windowsへのサインインが必要です。失敗時は15分間隔で最大3回再試行します。

`LifePilot Backup Health Check` は毎日22:00とサインインの5分後に確認します。失敗・中断から1時間以上経過した場合、成功履歴がない場合、または最後の成功から8日以上経過した場合はWindowsで警告を表示します。直近1時間は実行・再試行を待ちます。`backup-alert.json` に検知結果と通知実行の成否を残し、通知や記録に失敗した場合は監視タスクもエラー終了します。サインインしていない間は警告を表示できないため、タスク スケジューラの結果も確認してください。

既存の設定に監視タスクを追加する場合は、次を実行します。指定した保存先・ユーザー・スクリプトに属するタスクだけを更新します。

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\schedule.ps1 -Update
```

手動で追加取得する場合：

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\run.ps1
```

排他制御にはWindowsの名前付きパイプを使います。異常終了や電源断でもOSが解放するため、次回は自動で再開できます。旧版の `running.lock` が残っていても新版の実行には影響せず、削除は不要です。

保存先は同じPCのCドライブです。PC故障にも備えるには、完了したフォルダー全体をUSB・外付けディスクへ定期的にコピーし、媒体を外して保管します。`config` のコピーだけでは別のPCで秘密値を復元できないため、復元鍵は独立して保管します。

## 復元ファイルを取り出す

次のコマンドは、新しい保存先へ復号するだけで、DBを書き換えません。復元鍵を手元で入力します。

復号は権限を制限した一時フォルダーで行い、両ファイルが成功してから保存先として確定します。失敗した場合は、その実行で作った平文だけを削除します。強制終了で一時フォルダーが残った場合は、自分の復号処理が動いていないことを確認してから処理してください。

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\recover-files.ps1 -BackupDirectory 'C:\LifePilotBackups\lifepilot-<日時>-<ID>' -Destination 'C:\LifePilotBackups\recovery-<新しい名前>'
```

`lifepilot.json` はアプリの「JSONから復元」で使いますが、その操作は現在のデータを置き換えます。月1回程度の試験は、本番アプリや本番DBではなく、別のローカル環境で行います。DBダンプの試験は新しい隔離DBへ `pg_restore --no-owner --no-acl` で復元し、画像原本とJSONが復元できることを照合します。新規DBにも既存のpublicスキーマがあるため、試験用の新規DBに限り `--clean --if-exists --exit-on-error` を加えます。本番DBを復元先に指定しません。復号した生活データは平文なので、試験後の取り扱いにも注意します。

このPCでは次のコマンドで最新の成功バックアップを、新しく作ったローカル隔離DBへ復元してJSON・画像原本の一致を検証できます。Supabaseへ接続せず、既存のDBやバックアップは変更しません。復元鍵を同じWindowsユーザーのDPAPIから読み取ります。一時DBは毎回生成するランダムなパスワードによるSCRAM認証を要求し、保存ファイルの権限も制限します。終了後に停止・削除します。

```powershell
pwsh -NoProfile -File C:\Users\user\lifepilot\scripts\backup\verify-production.ps1
```

PRとmain更新時のQualityワークフローでは、バックアップ・DB・共有コード・依存・CI設定などの変更時と全検証時に、Windows Runnerで架空DBの完全復元、強制終了からの復帰、PowerShellの障害系を実行します（対象の判定は[CIの検証](ci-quality-gates.md)）。実行が必要と判定された場合、このジョブの成功もQuality gateの必須条件です。CIでは本番データ・秘密値を使いません。

復元にはageと、DB復元時にはPostgreSQLのクライアントが必要です。バックアップフォルダーに加え、この手順書と `scripts/backup` も別媒体へ保存してください。別PCでは上記のツール準備コマンドを使えます。復号コマンドの `-AgeExe '新しい場所\age.exe'` で別の配置も指定できます。このリポジトリや `.data/backup-tools` を移動・削除すると自動実行が失敗するため、移動する際はタスクと設定のパスも更新します。

参照：[PostgreSQL pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)、[Supabase接続方式](https://supabase.com/docs/guides/database/connecting-to-postgres)、[age](https://github.com/FiloSottile/age)、[Windowsタスクの設定](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset)。
