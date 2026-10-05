# CIの検証

Issue #18 の検証は `.github/workflows/quality.yml` で実行する。PRとmainへのpushが対象で、Node 22.18.0、pnpm 10.33.0、lockfileを固定したインストールを使う。

キャッシュを使う場合と使わない場合を独立したrunnerで検証する。型チェック、lint、単体・SQLテスト、production build、Chromiumの主要フローのどれかが失敗すると `Quality gate` は失敗する。失敗・キャンセル・スキップ・結果欠落を成功として扱わないことは、同じゲート実行ファイルを使った負例で検証する。

各runnerは合成データ専用のPostgreSQL 17 serviceを持つ。`LIFEPILOT_TEST_DATABASE_URL` を指定したSQLテストはPGliteに置き換えず、ownerの分離、rollback、独立接続間の同時更新、Command再送、credentialsを含まない復元を実PostgreSQLで確認する。serviceとデータはjob終了時に破棄される。実ユーザーのDBやsecretは使わない。

ブラウザはproduction serverを自動起動し、合成データで既存の主要フローを実行する。cookieやリクエストを収めるtrace・videoは保存しない。失敗時のartifactは合成データのJUnit結果だけで、保持期間は3日。SQL state、バックアップ、認証情報、server logはアップロード対象にしない。

ローカルでは `node --test scripts/ci/require-success.test.mjs` と通常のpnpmチェックを使う。実PostgreSQLテストを実行する場合は、合成データ専用DBのURLを `LIFEPILOT_TEST_DATABASE_URL` に明示する。このテストは自身が生成した `ci-<UUID>` ownerだけを削除する。DB未指定時は実PostgreSQLの3テストをskipするので、ローカル通過を実PostgreSQLの検証済みと扱わない。

このPRにはdeployment jobを含めない。mainの保護ルールで `Quality gate` を必須チェックに指定すること、将来のdeploymentをこのゲートに依存させること、意図的に壊したPRで共有リポジトリ上の拒否を確認することは運用設定として残る。workflowを追加しただけで、それらが設定済みとは扱わない。

参照: [GitHubのPostgreSQL service手順](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)、[setup-node](https://github.com/actions/setup-node)、[pnpm/action-setup](https://github.com/pnpm/action-setup)。公式Actionのrelease tagを実際に照会し、SHAを固定した。

2026-10-05のローカル検証: 型チェック・lint通過、単体／PGlite 115件通過（実PostgreSQL 3件はDB未指定でskip）、ゲート負例を含む7件通過、通常のproduction build通過、CI用server起動設定でChromium 5件通過。初回の独立監査では指摘なし。ただし最初のGitHub実行はjob-level envの非対応contextで失敗したため修正し、限定再監査で確認した。[監査記録](../.ai/reviews/ci-quality-gates-audit.md)を参照。[GitHub Actions実行37247755813](https://github.com/CS-Kmkm/lifepilot/actions/runs/37247755813)は全4ジョブ成功。キャッシュあり／なしの両方で実PostgreSQL3件とChromium5件が通過し、ゲート負例7件も通過した。mainの保護設定は未設定で、必須チェック・deployment連携の運用条件は残る。
