# CIの検証

Issue #18 の検証は `.github/workflows/quality.yml` で実行する。PRとmainへのpushが対象で、Node 22.18.0、pnpm 10.33.0、lockfileを固定したインストールを使う。

キャッシュを使う場合と使わない場合を独立したrunnerで検証する。型チェック、lint、単体・SQLテスト、production build、Chromiumの主要フローのどれかが失敗すると `Quality gate` は失敗する。失敗・キャンセル・スキップ・結果欠落を成功として扱わないことは、同じゲート実行ファイルを使った負例で検証する。

各runnerは合成データ専用のPostgreSQL 17 serviceを持つ。`LIFEPILOT_TEST_DATABASE_URL` を指定したSQLテストはPGliteに置き換えず、ownerの分離、rollback、独立接続間の同時更新、Command再送、credentialsを含まない復元を実PostgreSQLで確認する。serviceとデータはjob終了時に破棄される。実ユーザーのDBやsecretは使わない。

ブラウザはproduction serverを自動起動し、合成データで既存の主要フローを実行する。cookieやリクエストを収めるtrace・videoは保存しない。失敗時のartifactは合成データのJUnit結果だけで、保持期間は3日。SQL state、バックアップ、認証情報、server logはアップロード対象にしない。

ローカルでは `node --test scripts/ci/require-success.test.mjs` と通常のpnpmチェックを使う。実PostgreSQLテストを実行する場合は、合成データ専用DBのURLを `LIFEPILOT_TEST_DATABASE_URL` に明示する。このテストは自身が生成した `ci-<UUID>` ownerだけを削除する。DB未指定時は実PostgreSQLの3テストをskipするので、ローカル通過を実PostgreSQLの検証済みと扱わない。

2026-10-06にmainの保護ルールを設定し、APIで読み戻した。必須チェックはGitHub Actions（app ID `15368`）が発行する `Quality gate`。`strict: true` で最新mainへの追従を要求し、`enforce_admins: true` で管理者にも適用する。force pushとブランチ削除は許可しない。確認方法は `gh api repos/CS-Kmkm/lifepilot/branches/main/protection`。

失敗確認用の[PR #39](https://github.com/CS-Kmkm/lifepilot/pull/39)（head `a82495e`）には、意図的に失敗するunit testを1件だけ追加した。[CI実行37419710955](https://github.com/CS-Kmkm/lifepilot/actions/runs/37419710955)でキャッシュあり／なしのChecksがそれぞれ237件通過・その1件だけ失敗し、`Quality gate` も失敗した。ゲート負例ジョブは成功している。必須チェック設定と `mergeStateStatus: BLOCKED` を読み戻した後、未マージでcloseした。マージ操作や保護の迂回は行っていない。失敗テストはmainへ取り込まない。確認方法は `gh pr view 39 --json state,mergedAt,headRefOid` と、上記CI実行のログ・完了ジョブ。close後のマージ状態ではなく、close前のBLOCKED読み戻しを証拠としている。

deployment jobは置かない。2026-10-06時点ではデプロイ先が未定で連携を保留したが、2026-10-07にVercel（`vercel.json`、[配備手順](deployment.md)）へ決まった。2026-10-09、ユーザーはVercelのDeployment Checksで `Quality gate` を必須にする方式を選んだ。同じコミットの `Quality gate` が成功するまで本番ドメインへの割り当てを保留する設定を使う。実際の保留動作は別途確認する。設定はVercelのダッシュボードで行い、GitHubにVercelのトークンを置かない。手順は[配備手順の「本番への切替条件」](deployment.md#本番への切替条件deployment-checks)にある。2026-10-10、ユーザー報告ではVercelプロジェクトを作成し、Vercel AuthenticationをAll Deploymentsに設定してプライベートウィンドウでログイン要求を確認した。Deployment Checksでは「Show All Checks」をオンにして `Quality gate` を追加した。`Quality gate` の完了まで `<project>.vercel.app` への割り当てが保留されることは未確認であり、次の文書変更のPRをmainへ反映して確認する。HobbyでDeployment Checksを設定できること、および（Vercelの説明は保留の対象を独自ドメインとしているため）`<project>.vercel.app` でも保留されることを、方式採用の条件とする。この確認は本番秘密値を登録する前に行う。mainは保護ルールで失敗を受け付けないので、失敗するコミットをmainへ入れる確認はしない。それまでIssue #18はopenを維持する。CIの合成データによる検証は、本番配備や実端末の検証を意味しない。

参照: [GitHubのPostgreSQL service手順](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)、[setup-node](https://github.com/actions/setup-node)、[pnpm/action-setup](https://github.com/pnpm/action-setup)。公式Actionのrelease tagを実際に照会し、SHAを固定した。

2026-10-05のローカル検証: 型チェック・lint通過、単体／PGlite 115件通過（実PostgreSQL 3件はDB未指定でskip）、ゲート負例を含む7件通過、通常のproduction build通過、CI用server起動設定でChromium 5件通過。初回の独立監査では指摘なし。ただし最初のGitHub実行はjob-level envの非対応contextで失敗したため修正し、限定再監査で確認した。[監査記録](../.ai/reviews/ci-quality-gates-audit.md)を参照。[GitHub Actions実行37247755813](https://github.com/CS-Kmkm/lifepilot/actions/runs/37247755813)は全4ジョブ成功。キャッシュあり／なしの両方で実PostgreSQL3件とChromium5件が通過し、ゲート負例7件も通過した。mainの保護設定は未設定で、必須チェック・deployment連携の運用条件は残る。
