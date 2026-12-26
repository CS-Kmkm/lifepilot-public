# 性能の集計と比較（#231 B11）

`pnpm eval:ui --suite capture` が出力する `ui-report.json` / `results.json` を1回または複数回まとめて読み込み、データ件数バケット別・画面/幅別に **p50 / p95 / max** を集計し、目標値およびベースライン比での退行を検知する。実装は [scripts/eval/perf.mjs](../../scripts/eval/perf.mjs)、試験は [scripts/eval/perf.test.mjs](../../scripts/eval/perf.test.mjs)。

## コマンド

```powershell
node scripts/eval/perf.mjs <run-id...> --out <出力先ディレクトリ>
node scripts/eval/perf.mjs <run-id...> --baseline <基準 run-id または perf-report.json> --out <出力先ディレクトリ>
```

終了コード（#231 B11-4）：

| 場合 | 終了コード |
| --- | --- |
| `--baseline` での比較で、退行がある、または測れなかったもの（下記）が1件以上ある | 1（`--report-only` なら0） |
| `--baseline` なし | 0。`--fail-on-regression` を付けると、測れなかったものが1件以上で1 |
| 環境・commit の違う run を混ぜた、環境の分からない run（run.json がない）を含む | 2（`--allow-mixed-runs` で集計し、報告に太字で示す） |
| 基準と環境（OS・arch・Node）が違う | 2（`--allow-other-baseline-environment` で比べ、報告に太字で示す） |
| 引数の誤り、出力先に既存のレポート | 2 |

出力ファイル：
- `perf-report.json`（`lifepilot.eval.perf-report/v1`）
- `perf-report.md`（測定条件・バケット別表・目標判定・退行一覧）

既存の run ディレクトリには書き込まず、既存レポートの上書きも拒否する。

## ラボ測定と実利用（フィールド）の区別

- すべての出力に `measurement_kind: "lab_synthetic"` を明記する。
- ここで計測する LCP / CLS / TTFB / DOMContentLoaded / load / `inp_proxy_ms`（最長 Event Timing）/ `command_wait_ms` / 長タスク / DOM 要素数 / API の読み取り時間はローカル合成データ・自動実行 Chromium 上の **ラボ値** であり、実利用（RUM / 実フィールドの INP 等）とは明確に区別する。

## 指標（#231 B11-3 で追加）

`tests/browser/eval/inspect.ts` の `observePerformance()`・`performance()` が撮影ごとに記録する（2026-12-23 より前の run にはない。基準にない指標は比べない）。

| 指標 | 内容 | 退行の種類 |
| --- | --- | --- |
| `long_tasks` | 50 ms を超える長タスク（`longtask`）の数 | `main_thread` |
| `total_blocking_ms` | 長タスクの 50 ms を超えた部分の合計（ラボの TBT。読み込みから測定までの間） | `main_thread` |
| `max_frame_blocking_ms` | Long Animation Frame（LoAF）の最長の blocking duration | `main_thread` |
| `dom_nodes` | 文書の要素数（巨大 DOM） | `dom_size` |
| `api_read_max_ms` / `api_read_total_ms` | 画面の `GET /api/lp2/*`（Resource Timing の fetch）の最も遅いものと合計。件数は `api_reads` | `api_latency` |

ブラウザーがその種類の記録に対応しないときは `null`（0 ではない）。操作の流れは、空の日（`normal`）に加えて、`F-PLAN-TO-ACTUAL` を 1日120件の日（`SC-DENSE-DAY`、`data_volume: many`）でも測り、データ量ごとに別のグループにする（キーは `流れ|幅|many`。`normal` のキーはこれまでと同じ `流れ|幅`）。シナリオがなければ理由つきの未評価として報告する。

## 測れなかったものは合格にしない（#231 B11-2）

失敗・未評価の撮影（`ui-report.json` の `unevaluated_captures`、`results.json` の `status` が captured でないもの）、完了しなかった流れ（`completed: false`）、未評価の流れ、基準にあって今回の run にないグループ、基準では測れて今回測れていない指標は、`unevaluated` に数と例を残す。基準との比較では、退行が0件でも `unevaluated.total` が1以上なら「退行なし」とせず、終了コード1を返す。

## 同じ環境で測る（#231 B11-5）

各 run の `run.json` から OS・arch・Node・commit・作業ツリーの変更の有無を読み、`conditions.environment` に、混ざった項目（`mixed`）、commit（`commits`）、変更のある run（`dirty`）、環境の分からない run（`unknown`）、基準との違い（`baseline_mismatch`）を記録する。違う環境・commit の run はまとめず、違う環境の基準とは比べない（上の終了コード2）。明示の指定でまとめたとき、比べたときは、`perf-report.md` の「同じ環境の確認」に太字で示す。
- 競合検知や最新性を犠牲にしたキャッシュや、不要な preload は追加しない。
- 撮影のrunは、シナリオを投入した後に `ANALYZE` を実行してから測る（#266 A3）。大量に書いた直後は、自動のANALYZE（約1分おき）が走るまでPostgreSQLの統計がなく、実行計画が大きく外れる。使い続けているDBにはない状態で、測るたびに当たり外れが出る。これより前のrun（基準 `20261125T125723Z-5d7772c-2f12` を含む）は統計の有無がそろっていないので、通常のHomeの `lcp_ms`・`api_read_max_ms` は比べない。

## バケットと目標値

| バケット | 対象状態・シナリオ |
| --- | --- |
| `empty` | 初回利用（記録なし） |
| `normal` | 通常の合成/mixed 状態 |
| `many` (`120-per-day` / `91-day`) | 1日120件（`SC-DENSE-DAY`）、91日範囲（`SC-MONTHS-LEARNING`） |
| `semi-synthetic` | ATUS 半合成（`SC-ATUS-DAYS`） |

`loading`・`error`・`text-200`・`text-200-setting` は性能バケットから除外し、`excluded` に件数を記録する。

- 目標（ラボ参考目標、各グループの p95）: `LCP <= 2500ms`、`CLS <= 0.1`、`total_blocking_ms <= 200`（Lighthouse のラボの TBT の「良い」）、`dom_nodes <= 1400`（Lighthouse の過大な DOM の目安）。
- ベースライン比較時は、許容幅（相対20%、かつ指標ごとの絶対値）を超えた悪化（API / Command 応答遅延、LCP、CLS、INP 代理値、長タスク、DOM の大きさ）と、基準で達していて今回達していない目標を `regressions` として報告し、終了コード 1 を返す（`--fail-on-regression` は不要。上の表）。
