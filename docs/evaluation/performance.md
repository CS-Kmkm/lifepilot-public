# 性能の集計と比較（#231 B11）

`pnpm eval:ui --suite capture` が出力する `ui-report.json` / `results.json` を1回または複数回まとめて読み込み、データ件数バケット別・画面/幅別に **p50 / p95 / max** を集計し、目標値およびベースライン比での退行を検知する。実装は [scripts/eval/perf.mjs](../../scripts/eval/perf.mjs)、試験は [scripts/eval/perf.test.mjs](../../scripts/eval/perf.test.mjs)。

## コマンド

```powershell
node scripts/eval/perf.mjs <run-id...> --out <出力先ディレクトリ>
node scripts/eval/perf.mjs <run-id...> --baseline <基準 run-id または perf-report.json> --out <出力先ディレクトリ>
```

出力ファイル：
- `perf-report.json`（`lifepilot.eval.perf-report/v1`）
- `perf-report.md`（測定条件・バケット別表・目標判定・退行一覧）

既存の run ディレクトリには書き込まず、既存レポートの上書きも拒否する。

## ラボ測定と実利用（フィールド）の区別

- すべての出力に `measurement_kind: "lab_synthetic"` を明記する。
- ここで計測する LCP / CLS / TTFB / DOMContentLoaded / load / `inp_proxy_ms`（最長 Event Timing）/ `command_wait_ms` はローカル合成データ・自動実行 Chromium 上の **ラボ値** であり、実利用（RUM / 実フィールドの INP 等）とは明確に区別する。
- 競合検知や最新性を犠牲にしたキャッシュや、不要な preload は追加しない。

## バケットと目標値

| バケット | 対象状態・シナリオ |
| --- | --- |
| `empty` | 初回利用（記録なし） |
| `normal` | 通常の合成/mixed 状態 |
| `many` (`120-per-day` / `91-day`) | 1日120件（`SC-DENSE-DAY`）、91日範囲（`SC-MONTHS-LEARNING`） |
| `semi-synthetic` | ATUS 半合成（`SC-ATUS-DAYS`） |

`loading`・`error`・`text-200`・`text-200-setting` は性能バケットから除外し、`excluded` に件数を記録する。

- 目標（ラボ参考目標）: `LCP <= 2500ms`、`CLS <= 0.1`。
- ベースライン比較時は、許容幅を超えた悪化（API / Command 応答遅延、LCP、CLS、INP 代理値）を `regressions` として報告し、終了コード 1 を返す。
