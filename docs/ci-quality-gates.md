# CIの検証

Issue #18 の検証は `.github/workflows/quality.yml` で実行する。本番に出す時の手動実行（`workflow_dispatch`）と、ラベル `ci` を付けたmain宛てのPRが対象で、Node 22.18.0、pnpm 10.33.0、lockfileを固定したインストールを使う。

通常のコード変更はキャッシュありの `Checks` の1系統で、型チェック、lint、単体・SQLテスト、production build、Chromiumの主要フローのスモークを検証する。依存設定（`package.json`、`pnpm-lock.yaml`、`.npmrc`、`pnpm-workspace.yaml`、`.node-version`、`.nvmrc`）と `.github/`・`scripts/ci/` の変更、全検証（`full`）では、キャッシュなしの独立runner（`Fresh install`）も追加する。`Fresh install` はpnpmのキャッシュなしでlockfileから取り込み、型チェックとproduction buildだけを行う（#195、2026-11-01の本人の判断）。キャッシュに隠れた取り込みの問題（レジストリから消えたパッケージ、チェックサムの不一致など）だけがキャッシュありの系統と結果を分けるため、試験は繰り返さない。週1回の定期実行は2026-11-01にやめた（#195）。そのため、コードが変わらない間は依存レジストリ・runnerイメージ・PostgreSQLイメージの変化を検出しない。必要なら `gh workflow run quality.yml --ref main -f full=true` で全検証する。

最初の `Plan verification` ジョブがゲートの負例・変更判定テストを実行し、必要な検証を決める。PRはbaseとheadのmerge-baseからの累積差分、手動実行は、GitHub APIから取得した直近の成功したmainの手動実行のコミットから、今回のコミットまでの差分を使う。同じコミットなら重い検証を省く。途中の失敗・キャンセルされた変更も次の実行で検証する。`full` を指定した手動実行は差分を見ずに全検証する。ただし、手動実行のコミットがPRのマージコミットで、ツリーが2番目の親（PRのhead）と同じで、そのheadが直前のmainを含み、そのheadのPR実行が `Checks` を実行して成功していれば、同じツリーを検証済みとして重い検証を省き、`Quality gate` を成功にする（#195）。PR実行はheadをその時のbaseへマージした結果を検証するので、headが直前のmainを含むならその結果はheadのツリーと同じになる。文書だけの変更などで `Checks` を省いたPR実行は使わない。成功履歴がない、APIが失敗する、基準コミットが祖先でない場合は全検証する。APIには実行時のGitHubトークンと読み取り専用の `actions: read` 権限を使い、独自の秘密値は登録しない。renameは旧・新パスの両方、削除も対象とする。差分が空、取得不能、または想定外のイベントなら全検証を実行する。

ルート直下・`docs/`・`.ai/` の `.md` と `docs/` 配下の画像（png/jpg/jpeg/svg/webp）だけの変更では、重い検証を省略する。ただし `.github/`・`scripts/ci/` の変更は文書でも全検証する。未知のパスは検証対象にする。旧版のWindowsバックアップ復元検証（`windows-backup` ジョブ）は、旧版のバックアップの仕組みとともに2026-10-29に削除した（#176）。

`Quality gate` は文書変更でも実行する。判定ジョブの成功と明示的な実行計画が必要で、実行が必要なジョブの失敗・キャンセル・スキップ・結果欠落は拒否する。不要と判定したジョブだけ `skipped` を認める。必須チェック名は維持し、ワークフロー全体のpathフィルタは使わない。変更判定とゲートの負例は `node --test scripts/ci/*.test.mjs` で確認できる。旧ゲート `require-success.mjs` は `require-plan.mjs` に置き換えて削除した。

PRと手動実行は別のconcurrencyグループにする。同じイベントとref内の連続実行による旧実行のキャンセルは維持するが、キャンセルまでに使ったrunner時間は戻らない。

リポジトリはprivateで、Actionsの時間は無料枠（Freeプランで月2,000分）から引かれる。2026-11-01、#194のマージ1回でPRとmainの両方、キャッシュあり・なしの2系統の全検証に約50分を使ったため、本人の判断でPRでは既定で実行しないことにした（#195）。PRの関門はローカルでの検証（型チェック、lint、実PostgreSQLを含む関係する単体試験、ブラウザ試験）と独立監査とする。さらに、mainへのpushごとの実行もやめ、本番に出す時に手動で1回実行する（本人の判断、#195）。いくつかのPRをまとめて出しても、CIは1回で済む。手順は[配備手順の「本番への切替条件」](deployment.md#本番への切替条件deployment-checks)にある。

検証は2段に分ける（#195）。CIは速い段で、型チェック、lint、実PostgreSQLを含む単体試験、production build、ブラウザ試験のスモーク（`playwright.ci.config.ts` の `smokeSpecs`）だけを行い、1回15〜20分を見込む。重い段は手元のPCで、ブラウザ試験の全件（2026-11-01時点で271件、約42分）と測定用の試験（取り込みの見本、操作負担、メニューの到達）を、大きな変更を出す前か週1回流す。Actionsの時間は使わない。スモークの試験は1つのserverと実際のログイン制限（全体で1分に10回）を共有するので、ログインの少ないものを選び、測定用の試験と、画面からのログインが多い `lp2-time` などは入れない。全件を1つのserverで続けて流すと、ログイン制限と、前の試験が作った品目の蓄積で失敗する試験がある（2026-11-01の手元の実行で2件。別のissueで直す）。

PRの対象はmain宛てだけで、ラベル `ci` があるPRだけを `opened`・`synchronize`・`reopened`・`ready_for_review`・`converted_to_draft`、およびラベル `ci` を付けた時（`labeled`）に検証する。ラベルのないPRでは、どのジョブも起動しない（skipped。runner時間を使わない）。ラベルの付いたPRに別のラベルを足しても再実行せず、その実行は別のconcurrencyグループに入るので、実行中の検証をキャンセルしない。タイトル・本文の編集（`edited`）では起動しない。そのため、別のブランチ宛てのPRをmainへ付け替えた場合は、close/reopenするか追加のpushで検証を起動する。手動実行はDraft状態に関係なく上記の条件で実行する。

Draft PRでは差分を取得せず（checkoutも浅くする）、変更判定・ゲートの回帰テストだけを実行する。型・lint・単体/SQL・ビルド・ブラウザの重い検証は保留する。`Quality gate` は保留を示す失敗として終了し、マージ可能な成功を出さない。Draft中のpushのたびに失敗した実行が記録されるが、これは許容している。Readyへの変更で通常の累積差分検証を開始し、その後のpushでも再検証する。Draftへ戻すと旧PR実行をキャンセルし、保留のゲートを新しく出す。

GitHubのRe-runは当初のイベントpayloadを使う。Draft/Readyを切り替えた後は過去の実行を再実行せず、最新の状態変更で起動した実行を使う。

`Checks` は合成データ専用のPostgreSQL 17 serviceを持ち、LP2用のDBを3つ作る：試験用（`LIFEPILOT_LP2_TEST_DATABASE_URL`）、独立した復元先（`LIFEPILOT_LP2_RESTORE_DATABASE_URL`）、ブラウザ検証のserver用（`LIFEPILOT_LP2_DATABASE_URL`）。名前はどれも `lifepilot_lp2_` で始まる。実PostgreSQLの試験は埋め込みのPGliteに加えて同じ内容を実PostgreSQLでも確認する。serverは `LIFEPILOT_LOCAL_ONLY=1` の開発用ログインで動く。serviceとデータはjob終了時に破棄される。実ユーザーのDBやsecretは使わない。旧版用の `DATABASE_URL`・`LIFEPILOT_DATA_DIR`・`LIFEPILOT_TEST_DATABASE_URL` は2026-11-01に外した（#195）。

ブラウザはproduction serverを自動起動し、合成データで主要フローのスモークを実行する。cookieやリクエストを収めるtrace・videoは保存しない。失敗時のartifactは合成データのJUnit結果だけで、保持期間は3日。SQL state、バックアップ、認証情報、server logはアップロード対象にしない。PRのUIゲート（下記）の証拠は別のartifact `ui-evidence`（保持7日）で、合成データのスクリーンショットと差分画像、報告、JUnitだけを含む。

ローカルでは `node --test scripts/ci/*.test.mjs` と通常のpnpmチェックを使う。実PostgreSQLテストを実行する場合は、合成データ専用DBのURLを `LIFEPILOT_LP2_TEST_DATABASE_URL`（独立した復元の試験には `LIFEPILOT_LP2_RESTORE_DATABASE_URL` も）に明示する。DB未指定時は実PostgreSQLの試験をskipするので、ローカル通過を実PostgreSQLの検証済みと扱わない。

2026-10-06にmainの保護ルールを設定し、APIで読み戻した。必須チェックはGitHub Actions（app ID `15368`）が発行する `Quality gate`。`strict: true` で最新mainへの追従を要求し、`enforce_admins: true` で管理者にも適用する。force pushとブランチ削除は許可しない。確認方法は `gh api repos/CS-Kmkm/lifepilot/branches/main/protection`。

2026-10-13、GitHub Actionsがアカウントの支払い制限（「recent account payments have failed or your spending limit needs to be increased」）でジョブを起動しなくなり、`Quality gate` が常に失敗してすべてのPRがマージできなくなった。そのため、ユーザーの判断でmainの必須チェック（`Quality gate` と `strict`）を一時的に外し、APIで `required_status_checks: null` を読み戻した。force pushとブランチ削除の禁止、`enforce_admins: true` は維持している。外している間は、失敗するコードもmainへマージできる。マージ前にローカルで `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build` を実行する。VercelのDeployment Checksも `Quality gate` を待つ設定のため、本番割り当ては進まない想定だが、実際の保留動作は未確認。Actionsは2026-11-01に月替わりで再び動いた。ただし、PRでは既定でCIを実行しない運用（#195）では、ラベルのないPRの `Quality gate` はjobの条件でskippedになる。GitHubは必須チェックのskippedを成功と同じに扱うため、必須チェックを戻しても、ラベルのないPRは検証なしでマージできる（戻しても関門にならない）。この運用の間は必須チェックを外したままにし（本人の判断、#195）、本番への割り当てはmainのコミットの `Quality gate`（VercelのDeployment Checks）で止める。運用を変えて必須チェックを戻す時は、次の手順で戻し、APIで読み戻す。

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

## 評価品質ゲートの拡張（#231 A09）

オフラインかつ決定的な評価ゲート（`scripts/ci/eval-gate.mjs`、テストは `scripts/ci/eval-gate.test.mjs` で `node --test scripts/ci/*.test.mjs` に含まれる）を追加した。既存の本番割当ゲート（`Quality gate`）、`ci` ラベル運用、Draft PR 保留は維持している。

- **UI / IE 報告のフェイルクローズ検査**: スキーマ不備・`status !== "passed"`・分母欠落・失敗/欠測の除外を拒否する。モデルや GPU 未接続などによる `skipped` / `unevaluated` は、明示的な理由つき allowlist がない限り合格扱いにしない。
- **axe 回帰の検出**: `serious` / `critical` 違反の新規発生およびベースライン比での退行を失敗とし、allowlist による除外を認めない。
- **ベースライン更新のレビュー要件**: ベースラインの無条件更新を禁止し、変更された各ベースラインについて `baseline_id`・`reason`・`diff_summary`・`reviewed_by` を備えたレビュー記録を要求する。
- **ログ・artifact の漏洩検査**: シークレット（API キー、トークン、秘密鍵、`.env` 形式）、個人情報パターン、未許可の原本画像バイナリを検出して失敗させる。検出結果には該当値そのものを出力せず、マスク済み情報のみを残す。`Checks` の失敗時 artifact アップロード前にも漏洩検査を挟む。
- **公開データ・実モデル評価の独立ジョブ**: `.github/workflows/quality.yml` に手動起動専用（`workflow_dispatch` で `run_public_eval=true` を明示したときのみ実行、既定 `false`）の `public-eval` ジョブを追加した。PR の `Quality gate` とは完全に分離されており、PR 検証の成否には影響しない。

## PRのUIゲート（#231 A09、2026-12-23）

`Checks` は、ブラウザのスモークの中で `tests/browser/lp2-a11y-smoke.spec.ts` を実行し、主要画面のaxeと視覚差分をゲートにかける。それまでaxe・視覚差分はローカルの `pnpm eval:ui` だけで、PRでは実行していなかった（2026-12-22の監査、A09-1）。

- **対象**：`tests/browser/eval/manifest.ts` の画面のうち、ホーム、活動の記録、購入の記録、記録の履歴、確認待ち、予定と記録、食事、1日の締め、在庫、設定の10画面。幅360と1440、状態は「空」（何も書いていないDB）と「通常」（A03のシナリオ `SC-DAY-ALL-AREAS`、seed 229、2105-04-01をCommandから投入）。計40撮影。ブラウザの時計はその日の正午（JST）に固定し、locale・時刻帯・配色・動きの設定も固定する。
- **「通常」に中身を出すもの（#266 A1）**：経過した予定から推定するかどうかはserverの時計で決まるため、UIゲートのserverだけ、時計を2105-04-01の正午（JST）から始める（`scripts/ci/ui-gate-clock.mjs` を `playwright.ci.config.ts` がpreloadする。製品のコードは変えない。DBの `now()` は実時刻のまま）。シナリオに足りない分はspecが加える：前日の夜の経過した予定（締めていない日）、確認待ち3件（明確・入力が必要・不整合）、記録の深さを変えた設定。投入の後に、推定の行・締めていない日・確認待ちの件数をAPIで確かめ、なければ失敗にする。「活動の記録」は、保存した記録を並べない新規入力の画面なので、「空」と「通常」が同じ画像になる。
- **専用のserverとDB**：スモークのserver（3100）とは別に、新しいDB `lifepilot_lp2_ui`（`LIFEPILOT_LP2_UI_DATABASE_URL`）で2つ目のserver（3101）を起動する（`playwright.ci.config.ts`）。ほかのスモークが書いたデータに左右されない。DBが空でなければspecは失敗する。
- **判定**：`scripts/ci/ui-gate.mjs report` がPlaywrightのJSON（runner外に出さない）からこのspecの撮影だけを `ui-report.json`（`lifepilot.eval.ui-report/v1`）と `run.json` にし、`scripts/ci/eval-gate.mjs --ui-run-dir … --visual-threshold 0.001 --axe-rules --allowlist tests/browser/eval/ui-baseline/axe-allowlist.json --ui-baseline tests/browser/eval/ui-baseline/ui-report.json` が判定する。失敗にするもの：axeのserious・critical（allowlistで除外できない）、allowlistにない規則（影響度を問わない。allowlistの各項目は規則と理由を持つ）、基準画像のない撮影（`visual_baseline_missing`）、画素の0.1%を超える差か大きさの変化（`visual_changed`）、基準にあって今回ない撮影（`capture_dropped`）、表示できなかった撮影・失敗・skipしたテスト・JSONがない場合（撮影0件で失敗）。skipや欠測を合格にしない。
- **証拠（X-6）**：漏洩検査（`--scan … --allow-images captures --allow-images diffs`）を通った後、`.ai/test-results/ui-gate/`（`captures/`・`diffs/`（変化した画素を赤にした差分画像）・`ui-report.json`・`ui-report.html`・`run.json`・`browser.xml`）をartifact `ui-evidence`（保持7日）に上げる。ゲートの結果・axeの規則・差分の一覧・artifactのリンクはjobのsummaryに書く。trace・video・cookie・storage state・server log・PlaywrightのJSONは上げない。操作数（操作の流れ）は `pnpm eval:ui --suite capture` の側にあり、PRのゲートでは測らない。各撮影の情報量（`density`）と性能のラボ値は報告に入る。
- **基準画像**：`tests/browser/eval/ui-baseline/`（`captures/<画面>--<状態>--<幅>.png`、元の `ui-report.json`・`run.json`、`axe-allowlist.json`、`review-manifest.json`）。CIのrunner（Linux）で撮ったものだけを使う（Windowsとは描画が違う）。CIは基準を書き換えない。
- **基準の更新（A09-2/3）**：`review-manifest.json` は基準画像の台帳で、画像ごとに `baseline_id`・`sha256`・`reason`・`diff_summary`・`reviewed_by` を持ち、なくした画像は `removed: true` の項目を残す。`Checks` の最初の方の `UI baseline review`（`node scripts/ci/ui-baseline.mjs check`）が毎回、画像・報告・台帳が一致すること（画像のsha256が報告と台帳の両方と同じ、報告にない画像がない）と、gitの履歴にある過去のどの版の報告にもあって今の版にない画像が `removed: true` で確認済みであることを確かめる（checkoutは `fetch-depth: 0`。浅いcloneでは失敗にする）。更新の手順：
  1. PRのCIが `visual_changed`・`visual_baseline_missing` で失敗する。jobのsummaryで差分を確かめる。
  2. `gh run download <run-id> -n ui-evidence -D <dir>` で証拠を取り、`node scripts/ci/ui-baseline.mjs promote --from <dir>` で基準に入れる。新しい・変わった・なくなった画像ごとに、`reason` と `reviewed_by` が空の台帳の項目ができる（`diff_summary` は差の割合と差分画像の名前）。
  3. 画像と `diffs/` を見た人が、`reason` と `reviewed_by` を書く。空のままではゲートが通らない（`review_invalid`）。変更をcommitしてpushすると、次のCIで台帳と基準を確かめ、新しい基準と比べる。
- **最初の基準（ブートストラップ）**：基準がまだない（`tests/browser/eval/ui-baseline/ui-report.json` がない）間、`UI baseline review` はそれを報告して通り、UIゲートは全撮影を `visual_baseline_missing`（手順つき）で失敗にする。最初の1回は上の手順2〜3を行う（台帳はすべて新しい画像）。基準のないまま通ることはない。
- **ゲートの負例**：`scripts/ci/eval-gate.test.mjs`・`scripts/ci/ui-gate.test.mjs`（`node --test scripts/ci/*.test.mjs`、`Plan verification` で実行）が、壊したschema・失敗やskipした撮影・serious/criticalのaxe・allowlistにない規則・変わった画面・基準のない画面・なくなった画面・確認のない基準の更新・sha256の違う台帳・手で差し替えた画像を検出することを確かめる。
- **時間**：2つ目のserverの起動、1日分の投入、40撮影（axe・配置・スクリーンショット）で数分増える（2026-12-23の手元のWindowsで、このspecだけで2.4〜2.7分）。`Checks` の目安（15〜20分）は初回のCIの実測で確かめる。
