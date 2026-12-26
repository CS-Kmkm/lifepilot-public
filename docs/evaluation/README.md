# 評価基盤（#229 Phase 1）

UI/UXと情報抽出（IE）の実装・評価・比較を、Coding Agentが非対話で繰り返すためのローカル基盤である。#210（[操作基準値](../refactoring/operation-baseline-20261113.md)）・#209・#211・#214 の資産は置き換えず、そのまま使う。

この文書は実行契約（コマンド、実行記録の形式、安全条件）を定める。Phase 2/3 はここに書いた形式を前提にしてよい。形式を変えるときは `schema` の版を上げる。

## コマンド

clean checkout から次の順で動く。どれも対話しない。失敗したら終了コードは0以外になる。

```powershell
pnpm install --frozen-lockfile
pnpm eval:setup      # Playwright の Chromium を取得（初回だけ）
pnpm eval:doctor     # 実行に必要なものを検査（不足があれば exit 1）
pnpm eval:ui         # build → 使い捨てDBで起動 → UI評価 → 片付け
pnpm eval:test       # 使い捨ての実PostgreSQLで vitest（引数でファイルを絞れる）
pnpm eval:ie         # 情報抽出の評価（日記の正解・公開データ、mock/replay、Python の採点器）
pnpm eval:smoke      # 評価ツール自身の試験（ネットワーク不要。CIでも実行）
```

| コマンド | 内容 | 主な引数 |
| --- | --- | --- |
| `eval:doctor` | Node・pnpm の版、依存の導入、PostgreSQL のバイナリ、Chromium の起動、ループバックのポート、build の有無、ローカルの `.env*`、uv、モデル用の環境変数（名前と有無だけ。値は出さない。接続先の疎通は検査しない。設定がなければ `eval:ie --system openai` が未評価と記録する）を検査する | `--needs app,browser,postgres,python`（必須にする項目）、`--json` |
| `eval:setup` | 固定版の Playwright に合う Chromium を入れる | |
| `eval:env` | 使い捨ての PostgreSQL（`--server` でアプリも）を起動し、Ctrl+C / SIGTERM まで保持する。接続先は実行ディレクトリの `manifest.json` | `--server`、`--keep` |
| `eval:test` | 新しい使い捨てDBを `LIFEPILOT_LP2_TEST_DATABASE_URL` / `LIFEPILOT_LP2_RESTORE_DATABASE_URL` に入れて vitest を実行する。実PostgreSQLの試験が skip されない | vitest のファイル |
| `eval:ui` | production build、使い捨てDBでの `next start`、UI評価の suite、結果の要約、片付け | `--suite baseline`/`capture`、`--compare`、`--reuse-build`、`--keep` |
| `eval:datasets` | 公開データの取得・変換・検証（[公開データ](datasets.md)） | `all`/`fetch`/`convert`/`verify`/`list`、`--dataset`、`--offline`、`--full` |
| `eval:scenarios` | 合成生活シナリオの生成（`generate`）、または生成 → build → 使い捨てDBで起動 → Command で投入 → 読み取りで確認（`seed`）。[合成生活シナリオ](scenarios.md) | `generate`/`seed`、`--seed`、`--scenario`、`--data-dir`、`--reuse-build`、`--keep` |
| `eval:ie` | 日記（A03 と challenge）と公開データの正解に対して、システム（mock・replay・モデルの adapter）の予測を Python の採点器で採点する。DB は使わない。[情報抽出の評価](ie.md)、[モデルの adapter](adapters.md) | `--final`、`--split`、`--task`、`--system`、`--predictions`、`--record`、`--replay-store`、`--allow-external`、`--max-requests`、`--max-cost-usd`、`--time-limit-s`、`--seed`、`--data-dir` |
| `eval:compare` | 日記の抽出システム（規則・1回の構造化出力・段階抽出・検証つき段階抽出、mock・再生・モデル）を同じ dev/validation で比べ、manifest（モデルの seed を含む）と1変数の実験の判定を記録する。試行の番号と停止は台帳 `.ai/eval-runs/compare-iterations.jsonl` から決まる。`--final-test` は固定した test の版だけを集計で採点する。DB は使わない。[情報抽出の比較](compare.md) | `--system`、`--baseline`、`--candidate`、`--hypothesis`、`--experiment`、`--changed-variable`、`--final-test`、`--replay-store`、`--max-requests` |
| `eval:e2e` | 入力 → 抽出 → 候補 → 訂正 → 反映 → 読み返し・取消を、production build・使い捨てDB・`next start` の上の LP2 の API で動かし、#229 のシナリオの集合の日記の gold と開始状態で、手入力・再記録・自然入力（baseline と improved）を比べる。`--driver in-memory` は試験用のモデル。[E2E ベンチマーク](e2e.md) | `--driver`、`--baseline`、`--improved`、`--replay-store`、`--path`、`--policy`、`--split`、`--reuse-build`、`--keep` |
| `eval:vision` | 撮影の実行のスクリーンショットを、承認されたモデル（契約枠の CLI）でレビューする（補助、合否に使わない）。[UI の評価](ui.md) | `--from`、`--system`、`--allow-external`、`--route`、`--width`、`--max-requests`、`--time-limit-s` |
| `eval:smoke` | `scripts/eval/*.test.mjs` を `node --test` で実行する。`--python` で `evaluation/tests` の pytest も | `--python` |

`eval:ui` の suite：

| suite | 内容 | 設定 | データの種類 |
| --- | --- | --- | --- |
| `baseline` | #210 の6場面と5画面（`tests/browser/lp2-operation-baseline.spec.ts`） | 変更しない `playwright.config.ts`（#210 と同条件） | synthetic |
| `capture` | 全画面の状態・幅ごとの撮影と測定、新しい操作の流れ（[UI の評価](ui.md)）。空の DB と、A03 のシナリオを投入した DB の2つのサーバーで動く | `playwright.eval.config.ts`（Asia/Tokyo、ja-JP、seed 229） | 撮影ごと（synthetic / semi-synthetic / mixed） |

`eval:ie` の内容と報告（`ie-report.json`）は [情報抽出の評価](ie.md)。`--compare <run-id>`（`capture` のみ）で前の実行のスクリーンショットと比べる。

## 実行ごとの記録

各実行は `.ai/eval-runs/<run-id>/`（Git 対象外）に書く。同じディレクトリを再利用しない。run id は `YYYYMMDDTHHMMSSZ-<commit7>-<4hex>`。

| ファイル | 内容 |
| --- | --- |
| `run.json` | 実行記録（下記）。各段階の開始時と終了時に書き直す |
| `results.json` | `eval:ui` の要約（`lifepilot.eval.ui-results/v1`） |
| `ui-report.json`、`ui-report.html`、`captures/`、`scenarios/`、`seed-report.json`、`server-empty.log` | `eval:ui --suite capture` だけ。報告（`lifepilot.eval.ui-report/v1`）、スクリーンショット、投入したシナリオとその結果、空の DB のサーバーの出力（[UI の評価](ui.md)） |
| `playwright-report.json`、`playwright/` | Playwright の JSON 報告と失敗時の出力 |
| `vitest-report.json` | `eval:test` の JSON 報告 |
| `*.log` | build・server・playwright・vitest・postgres の出力。接続文字列の資格情報と `*SECRET*`・`*PASSWORD*`・`*TOKEN*`・`*API_KEY*` の値は伏せる |
| `manifest.json` | `eval:env` だけ。使い捨てDBの接続先（使い捨ての資格情報を含む） |

### `run.json`（`lifepilot.eval.run/v1`）

| キー | 内容 |
| --- | --- |
| `run_id`、`command`、`options` | 実行の識別と引数 |
| `status`、`exit_code` | `running` / `passed` / `failed` / `interrupted`（Ctrl+C・SIGTERM。終了コード130）と終了コード。`running` のまま残った記録は runner 自体が強制終了されたことを示す |
| `started_at`、`finished_at` | ISO 8601（UTC） |
| `git` | `commit`、`branch`、`dirty`（追跡ファイルに未コミットの変更があるか） |
| `environment` | `os`、`arch`、`node`、`pnpm`、`postgres`（サーバー版）、`chromium`、`host_timezone`、`stripped_env`（引き継がなかった変数の名前）、`local_env_files`（空にした `.env*` の名前） |
| `fixed` | suite が固定する条件（`timezone`、`seed`、`viewports`、`note`）。`null` の項目は runner が固定していない。`eval:test`・`eval:env` は `null` |
| `steps[]` | `name`、`status`（passed / failed / skipped）、`started_at`、`duration_ms`、失敗時の `error` |
| `doctor[]` | 検査結果（値を含まない） |
| `databases` | 作ったDBの名前（資格情報は含まない） |
| `seed` | シナリオを投入する suite（`capture`）だけ：投入の成否と合計（`seed-report.json` の要約） |
| `results` | コマンドごとの要約。`eval:test` は件数、`eval:ui` は `results.json` と同じ内容 |
| `errors[]` | 失敗・中断・片付けの失敗 |

### `results.json`（`lifepilot.eval.ui-results/v1`）

`data_kind`（public / semi-synthetic / synthetic / mock。系列を混ぜない）、`reference`（基準値の文書）、`totals`（tests・expected・unexpected・flaky・skipped）、`tests[]`（title、status、outcome、attempts、duration_ms、error の1行目、`measurements[]`）。`measurements` は試験が付けた JSON（`measure()`・`density()` の値など）で、失敗・skip した試験も除かない。

## 安全条件

- DB は実行ごとに `embedded-postgres`（固定版、PostgreSQL 17）で新しく作る。`127.0.0.1` だけで待ち受け、名前は `lifepilot_lp2_<用途>_<20桁>`。終了時（失敗・Ctrl+C を含む）にサーバーとアプリを止め、DB のファイルを消す（`--keep` のときだけ残す）。
- 子プロセスには `DATABASE_URL`、`LIFEPILOT_*`、`LP2_*`、`PG*`、`POSTGRES*`、`SUPABASE*`、`VERCEL*`、`NODE_OPTIONS` を引き継がない（名前を `stripped_env` に記録）。runner が使い捨ての値だけを渡す。評価用のモデルの資格情報（`LIFEPILOT_EVAL_*`）はアプリのサーバーに渡さない。#210 の旧規則（`LP2_BASELINE_RULE=literal`）は runner からは使えない。
- Next.js は `.env*` を build と server に読み込むため、`.env.example` と手元の `.env*` に現れるキーのうち上の対象（アプリ・本番用）は空文字にして渡す（値は読まない）。`TZ`・`NODE_ENV`・`PATH` などは空にしない。`LIFEPILOT_APP_ORIGIN` は評価用の origin にする。
- アプリは `LIFEPILOT_LOCAL_ONLY=1` の開発用ログインで、ループバックだけで動く。本番DB・実データ・外部送信は使わない。
- `TZ` と seed は suite が固定するときだけ子プロセスに渡す。#210 の baseline は固定しない（ブラウザーの時刻帯は端末の設定、日付は試験内で Asia/Tokyo として計算。識別子は乱数）。端末の時刻帯は `host_timezone` に残る。新しい suite は自分の設定で timezone・locale・viewport・seed を固定する（A04）。
- ポートは実行ごとにOSが空きを選ぶ。選んでから使うまでに他のプロセスが取った場合は、その段階が失敗として記録される（再試行はしない）。
- DB の停止は、PostgreSQL がすでに終了していれば待たず、停止要求に15秒応じなければ強制終了する。停止の登録は起動前に行い、initdb・起動の途中の中断ではその段階が終わるのを待ってから止めて消す。2回目の Ctrl+C は片付けを待たずに終了する（その場合は `run.json` が `running` のまま残り、DB のファイルが残ることがある）。

## 現在の基準値（Phase 1 の終わり、2026-11-25、main 5d7772c）

Phase 2 以降の改善はこの実行と比べる（UI は `pnpm eval:ui --suite capture --compare 20261125T125723Z-5d7772c-2f12`）。どの実行も作業ツリーに変更なし（`git.dirty` false）、外部送信なし。

| コマンド | run | 結果 |
| --- | --- | --- |
| `pnpm eval:ui --suite capture` | `20261125T125723Z-5d7772c-2f12` | 試験43件すべて passed、撮影217（未評価・失敗0）、指摘62。シナリオ14件すべて投入・確認 passed（`SC-ATUS-DAYS` は睡眠を睡眠の記録として投入、#252） |
| `pnpm eval:ui`（#210） | `20261125T131459Z-5d7772c-b6b1` | 13件すべて passed。場面ごとの数（入力・選択・確定・画面移動・操作）24組と密度10画面は A04 の run `20261124T045149Z-98f74dc-882b` と同じ（所要時間・乱数の名前と日付を除く） |
| `pnpm eval:ie` | `20261125T131713Z-5d7772c-2fcb` | oracle 1.000・empty 0.000（日記・レシート・MASSIVE）。rule は synthetic/dev 出来事 F1 0.988・関係 1.000、semi-synthetic/dev 1.000（正解は生成器の版3：ATUS の睡眠は `sleep`） |
| `pnpm eval:ie --final` | `20261125T131726Z-5d7772c-7ec3` | test・challenge・MASSIVE test で oracle 1.000・empty 0.000、rule 0.000（dev の文の型しか知らない） |
| `pnpm eval:datasets verify --offline` | `20261125T131734Z-5d7772c-9096` | ATUS・JaWildText・MASSIVE は ok、HappyDB は blocked（対象外） |

実モデル（Claude Sonnet 5.5・GPT-5.6 terra）の基準値は [モデルの adapter](adapters.md)。契約枠での残りは Phase 3（#231）で続ける。

## 対応範囲

| 環境 | 状態 |
| --- | --- |
| Windows 11 x64、PowerShell、Node 22.18.0、pnpm 10.33.0 | 確認済み（2026-11-24） |
| Linux x64 | 対象外（本人の判断、2026-11-25）。CI の `Checks` には `eval:smoke` と評価の pytest が入っているが、当面 CI は流さない（非公開リポジトリで Actions が課金されるため） |
| macOS | 対象外（本人の判断、2026-11-25） |

Windows で Codex の制限付き実行を使うと、インストール済みの Chromium が `eval:doctor` から見えないことがあります。`pnpm eval:doctor '--needs=app,browser,postgres'` を制限のないローカル実行で再確認してください。2026-11-26 の環境では、同じ Chromium 153.0.8010.12 を起動できました。`pnpm lint` の `evaluation/.pytest_cache` の読み取りエラーや、Vitest の設定読み込み時の親ディレクトリへのアクセス拒否も、同じ環境で制限のない実行に切り替えると解消しました。

root 権限では PostgreSQL が起動しない（`embedded-postgres` の制約）。Docker などでは一般ユーザーで実行する。

## 未評価・未実装

Phase 1 の残り（A02〜A06）と、各段階で評価できなかった項目はここに追記する。

- A06 の未評価（GPT-5.6 terra は合成の日記 dev の18件、Claude Sonnet 5.5 の公開データは ATUS 由来の日記 dev の100件までで、残りと MASSIVE は契約枠の上限のため未実行（#248）。画像・音声の IE、アプリの API・画面からの呼び出し）は [モデルの adapter](adapters.md#未評価)。Claude Sonnet 5.5 の基準値は取った（#240）。
- A05 の未評価（実際のモデル、レシートの画像、`uses` 以外の関係と半合成・challenge の関係、店の住所・レシート番号、MASSIVE の intent、最終評価の独立性）は [情報抽出の評価](ie.md#限界)。#240 で dev・validation・test の「別の人」の正解、`uses` の関係の正解と採点（形式は `diary-gold/v2`・`ie-output/v2`、プロンプトは `diary/v2`）、レシートの見出しの LP 写像を足した。関係の根拠の位置は採点しない。
- A04 の未評価（実利用の INP、ページのズームと OS の文字の大きさ、観察した流れ以外の通信断・競合、ブラウザーが描く部品と画像のコントラスト、タップ以外のタッチ操作と実機）は [UI の評価](ui.md#未評価)。通信断・競合・タップ・ブラウザーの文字サイズの設定・UI 部品のコントラスト（3:1）は #240 で測った（[実行結果](ui.md#240-で足した測定2026-11-25)）。 Vision レビューは別のコマンド `eval:vision` で行う（#240）。
- A03 の UI fixture は投入と読み取りの確認まで。画面での評価は A04 で行う。通信断と `SC-CONFLICT` の画面は #240 で観察した。
- 公開データの取得状況と未取得のものは [公開データ](datasets.md#実行結果) に書く。
