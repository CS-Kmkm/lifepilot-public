# CIの検証

Issue #18 の検証は `.github/workflows/quality.yml` で実行する。main宛てのPRとmainへのpush、手動実行、週1回（月曜06:00 JST、GitHub側で遅延する場合あり）が対象で、Node 22.18.0、pnpm 10.33.0、lockfileを固定したインストールを使う。

通常のコード変更はキャッシュありの1系統で、型チェック、lint、単体・SQLテスト、production build、Chromiumの主要フローを検証する。依存設定（`package.json`、`pnpm-lock.yaml`、`.npmrc`、`pnpm-workspace.yaml`、`.node-version`、`.nvmrc`）と `.github/`・`scripts/ci/` の変更、週次・手動実行では、キャッシュなしの独立runnerも追加する。週次実行は、直近で成功した週次実行と同じmainコミットなら重い検証を省略する。そのため、コードが変わらない週は依存レジストリ・runnerイメージ・PostgreSQLイメージの変化を検出しない。必要なら手動実行で全検証する。

最初の `Plan verification` ジョブがゲートの負例・変更判定テストを実行し、必要な検証を決める。PRはbaseとheadのmerge-baseからの累積差分、mainへのpushは、GitHub APIから取得した直近の成功したmain pushのQuality実行のコミットからafterまでの差分を使う。途中の失敗・キャンセルされた変更も次の実行で検証する。成功履歴がない、APIが失敗する、基準コミットが祖先でない場合は全検証する。APIには実行時のGitHubトークンと読み取り専用の `actions: read` 権限を使い、独自の秘密値は登録しない。renameは旧・新パスの両方、削除も対象とする。差分が空、取得不能、または想定外のイベントなら全検証を実行する。

ルート直下・`docs/`・`.ai/` の `.md` と `docs/` 配下の画像（png/jpg/jpeg/svg/webp）だけの変更では、重い検証を省略する。ただし `.github/`・`scripts/ci/` の変更は文書でも全検証する。未知のパスは検証対象にする。旧版のWindowsバックアップ復元検証（`windows-backup` ジョブ）は、旧版のバックアップの仕組みとともに2026-10-29に削除した（#176）。

`Quality gate` は文書変更でも実行する。判定ジョブの成功と明示的な実行計画が必要で、実行が必要なジョブの失敗・キャンセル・スキップ・結果欠落は拒否する。不要と判定したジョブだけ `skipped` を認める。必須チェック名とmainのpush検証は維持し、ワークフロー全体のpathフィルタは使わない。変更判定とゲートの負例は `node --test scripts/ci/*.test.mjs` で確認できる。旧ゲート `require-success.mjs` は `require-plan.mjs` に置き換えて削除した。

PR・push・週次・手動実行は別のconcurrencyグループにする。同じイベントとref内の連続実行による旧実行のキャンセルは維持するが、キャンセルまでに使ったrunner時間は戻らない。ローカル検証後にpushをまとめると消費を減らせる。

PRの対象はmain宛てだけで、`opened`・`synchronize`・`reopened`・`ready_for_review`・`converted_to_draft` で起動する。タイトル・本文の編集（`edited`）では起動しない。そのため、別のブランチ宛てのPRをmainへ付け替えた場合は、close/reopenするか追加のpushで検証を起動する。mainへのpushと週次・手動検証はDraft状態に関係なく上記の条件で実行する。

Draft PRでは差分を取得せず（checkoutも浅くする）、変更判定・ゲートの回帰テストだけを実行する。型・lint・単体/SQL・ビルド・ブラウザの重い検証は保留する。`Quality gate` は保留を示す失敗として終了し、マージ可能な成功を出さない。Draft中のpushのたびに失敗した実行が記録されるが、これは許容している。Readyへの変更で通常の累積差分検証を開始し、その後のpushでも再検証する。Draftへ戻すと旧PR実行をキャンセルし、保留のゲートを新しく出す。

GitHubのRe-runは当初のイベントpayloadを使う。Draft/Readyを切り替えた後は過去の実行を再実行せず、最新の状態変更で起動した実行を使う。

`Checks` の各runnerは合成データ専用のPostgreSQL 17 serviceを持ち、LP2用のDBを3つ作る：試験用（`LIFEPILOT_LP2_TEST_DATABASE_URL`）、独立した復元先（`LIFEPILOT_LP2_RESTORE_DATABASE_URL`）、ブラウザ検証のserver用（`LIFEPILOT_LP2_DATABASE_URL`）。名前はどれも `lifepilot_lp2_` で始まる。実PostgreSQLの試験は埋め込みのPGliteに加えて同じ内容を実PostgreSQLでも確認する。serverは `LIFEPILOT_LOCAL_ONLY=1` の開発用ログインで動く。serviceとデータはjob終了時に破棄される。実ユーザーのDBやsecretは使わない。旧版用の `DATABASE_URL`・`LIFEPILOT_DATA_DIR`・`LIFEPILOT_TEST_DATABASE_URL` は2026-11-01に外した（#195）。

ブラウザはproduction serverを自動起動し、合成データで既存の主要フローを実行する。cookieやリクエストを収めるtrace・videoは保存しない。失敗時のartifactは合成データのJUnit結果だけで、保持期間は3日。SQL state、バックアップ、認証情報、server logはアップロード対象にしない。

ローカルでは `node --test scripts/ci/*.test.mjs` と通常のpnpmチェックを使う。実PostgreSQLテストを実行する場合は、合成データ専用DBのURLを `LIFEPILOT_LP2_TEST_DATABASE_URL`（独立した復元の試験には `LIFEPILOT_LP2_RESTORE_DATABASE_URL` も）に明示する。DB未指定時は実PostgreSQLの試験をskipするので、ローカル通過を実PostgreSQLの検証済みと扱わない。

2026-10-06にmainの保護ルールを設定し、APIで読み戻した。必須チェックはGitHub Actions（app ID `15368`）が発行する `Quality gate`。`strict: true` で最新mainへの追従を要求し、`enforce_admins: true` で管理者にも適用する。force pushとブランチ削除は許可しない。確認方法は `gh api repos/CS-Kmkm/lifepilot/branches/main/protection`。

2026-10-13、GitHub Actionsがアカウントの支払い制限（「recent account payments have failed or your spending limit needs to be increased」）でジョブを起動しなくなり、`Quality gate` が常に失敗してすべてのPRがマージできなくなった。そのため、ユーザーの判断でmainの必須チェック（`Quality gate` と `strict`）を一時的に外し、APIで `required_status_checks: null` を読み戻した。force pushとブランチ削除の禁止、`enforce_admins: true` は維持している。外している間は、失敗するコードもmainへマージできる。マージ前にローカルで `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build` を実行する。VercelのDeployment Checksも `Quality gate` を待つ設定のため、本番割り当ては進まない想定だが、実際の保留動作は未確認。Actionsが復旧したら、次の手順で必須チェックを元に戻し、APIで読み戻す。

```bash
gh api -X PATCH repos/CS-Kmkm/lifepilot/branches/main/protection/required_status_checks --input - <<'EOF'
{"strict": true, "checks": [{"context": "Quality gate", "app_id": 15368}]}
EOF
```

CIの停止中にLP2へ切り替えたため、2026-10-29時点の `quality.yml` はLP2に合っていなかった。2026-11-01の実行（#194のPRとmainのpush）では、LP2用のDBがなくログインが503になり、ブラウザ検証が全件失敗した。#195でLP2用のDBをjobに用意し、旧版用の設定を外した。

失敗確認用の[PR #39](https://github.com/CS-Kmkm/lifepilot/pull/39)（head `a82495e`）には、意図的に失敗するunit testを1件だけ追加した。[CI実行37419710955](https://github.com/CS-Kmkm/lifepilot/actions/runs/37419710955)でキャッシュあり／なしのChecksがそれぞれ237件通過・その1件だけ失敗し、`Quality gate` も失敗した。ゲート負例ジョブは成功している。必須チェック設定と `mergeStateStatus: BLOCKED` を読み戻した後、未マージでcloseした。マージ操作や保護の迂回は行っていない。失敗テストはmainへ取り込まない。確認方法は `gh pr view 39 --json state,mergedAt,headRefOid` と、上記CI実行のログ・完了ジョブ。close後のマージ状態ではなく、close前のBLOCKED読み戻しを証拠としている。

deployment jobは置かない。2026-10-06時点ではデプロイ先が未定で連携を保留したが、2026-10-07にVercel（`vercel.json`、[配備手順](deployment.md)）へ決まった。2026-10-09、ユーザーはVercelのDeployment Checksで `Quality gate` を必須にする方式を選んだ。同じコミットの `Quality gate` が成功するまで本番ドメインへの割り当てを保留する設定を使う。実際の保留動作は別途確認する。設定はVercelのダッシュボードで行い、GitHubにVercelのトークンを置かない。手順は[配備手順の「本番への切替条件」](deployment.md#本番への切替条件deployment-checks)にある。2026-10-10、ユーザー報告ではVercelプロジェクトを作成し、Vercel AuthenticationをAll Deploymentsに設定してプライベートウィンドウでログイン要求を確認した。Deployment Checksでは「Show All Checks」をオンにして `Quality gate` を追加した。`Quality gate` の完了まで `<project>.vercel.app` への割り当てが保留されることは未確認であり、CIがビルド後までPendingになるコード変更のPRをmainへ反映して確認する。文書変更ではCIが先に完了する場合があるため、保留状態の確認には使わない。HobbyでDeployment Checksを設定できること、および（Vercelの説明は保留の対象を独自ドメインとしているため）`<project>.vercel.app` でも保留されることを、方式採用の条件とする。この確認は本番秘密値を登録する前に行う。失敗するコミットをmainへ入れる確認はしない（mainの保護ルールは失敗を受け付けない設定だったが、2026-10-13から必須チェックを一時的に外している。外している間も意図的に失敗するコミットは入れない）。それまでIssue #18はopenを維持する。CIの合成データによる検証は、本番配備や実端末の検証を意味しない。

参照: [GitHubのPostgreSQL service手順](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)、[setup-node](https://github.com/actions/setup-node)、[pnpm/action-setup](https://github.com/pnpm/action-setup)。公式Actionのrelease tagを実際に照会し、SHAを固定した。

2026-10-05のローカル検証: 型チェック・lint通過、単体／PGlite 115件通過（実PostgreSQL 3件はDB未指定でskip）、ゲート負例を含む7件通過、通常のproduction build通過、CI用server起動設定でChromium 5件通過。初回の独立監査では指摘なし。ただし最初のGitHub実行はjob-level envの非対応contextで失敗したため修正し、限定再監査で確認した。[監査記録](../.ai/reviews/ci-quality-gates-audit.md)を参照。[GitHub Actions実行37247755813](https://github.com/CS-Kmkm/lifepilot/actions/runs/37247755813)は全4ジョブ成功。キャッシュあり／なしの両方で実PostgreSQL3件とChromium5件が通過し、ゲート負例7件も通過した。mainの保護設定は未設定で、必須チェック・deployment連携の運用条件は残る。
