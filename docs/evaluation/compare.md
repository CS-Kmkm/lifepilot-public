# 情報抽出の比較（#231 A08）

日記の情報抽出で、複数のシステム（規則、1回の構造化出力、event → attribute の段階抽出、検証と再試行つきの段階抽出）を同じ入力・同じ分割で動かし、誤りの種類ごとに比べる。1回の実行で、各システムの再現に必要な条件（manifest）を固定し、1変数の実験としての判定（採用・不採用・停止）を記録する。採点の仕組みそのものは [情報抽出の評価](ie.md)、モデルの接続は [モデルの adapter](adapters.md)。

## コマンド

```powershell
pnpm eval:compare                                         # 既定の4系を dev と validation で比べる
pnpm eval:compare --system rule,c02-staged-rule --baseline rule --candidate c02-staged-rule `
  --hypothesis "段階に分けると属性が増える" --changed-variable "抽出の段階" --trial 1 --max-trials 5
pnpm eval:compare --system c02-staged-verify-replay-store --replay-store store.jsonl   # 記録の再生（何も送らない）
pnpm eval:compare --final-test --system rule,c02-staged-rule                          # test（集計だけ。選択には使わない）
```

DB・アプリ・Python は使わない。流れ：日記の生成（A03 と challenge、`--seed`）→ 分割で絞った同じ文書の集合を全システムに渡す → 予測 → 照合と誤りの分類 → 報告。点数が低くても失敗にはしない。終了コード2は引数の誤り（実行ディレクトリを作る前に止まる）、1は仕組みの側の失敗。

| 引数 | 内容 |
| --- | --- |
| `--system` | 比べるシステム（カンマ区切り）。既定は `rule,c02-rule,c02-staged-rule,c02-staged-verify-rule`。`eval:ie` の日記のシステム（`oracle`・`empty`・`rule`・`c02-*`・`c03-*`・`short-text-rule`）、モデルのシステム（`openai`・`claude-cli`・`codex-cli`・`replay-store` と `c02-`/`c03-` 付き）、段階抽出（下記）が使える |
| `--split` | `dev`、`validation` の一部（既定は両方）。`test`・`challenge` は `--final-test` のときだけ |
| `--final-test` | 保留した分割（既定 `test`）を採点する。値は取らない（`--final-test test` は終了コード2）。選択の分割と混ぜられない。下記「test の隔離」 |
| `--data-kind`、`--seed`、`--data-dir` | `eval:ie` と同じ（日記の種類、生成の seed（既定 229）、ATUS の変換済みデータの場所） |
| `--staged-max-retries` | 検証つき段階抽出の再試行の上限（0〜5、既定 1） |
| `--baseline`、`--candidate` | 反復の判定で比べる2つのシステム（どちらも `--system` に含める）。両方そろえる |
| `--hypothesis`、`--changed-variable` | 判定の記録に残す仮説と、変えた1つの変数 |
| `--metric` | 判定に使う指標：`attributes_f1`（既定）、`events_f1`、`strict_f1`、`exact_rate` |
| `--min-improvement` | 採用に必要な最小の改善（既定 0。差が0より大きく、この値以上で採用） |
| `--trial`、`--max-trials` | 今回の試行番号（既定 1）と上限（既定 5）。`--trial` が上限を超えると実行しない（終了コード2） |
| `--patience`、`--no-improvement-streak` | 改善なしで止めるまでの連続回数（既定 2）と、前回までの連続回数（既定 0。前回の報告の `iteration.no_improvement_streak` を渡す） |
| `--record`、`--replay-store`、`--allow-external` | `eval:ie` と同じ（[モデルの adapter](adapters.md)） |
| `--max-requests`、`--max-cost-usd`、`--time-limit-s` | 実行の上限。全システムで共有する。実モデルを動かすときは `--max-requests` が必須。上限は自動で上げない |

## システム

| 名前 | 種類 | 内容 |
| --- | --- | --- |
| `rule` | mock | Phase 1 の規則（1回で全部を出す） |
| `c02-rule` | mock | 規則の答えを C02 の抽出器と写像に通したもの（[情報抽出の評価](ie.md)） |
| `c02-staged-rule` | mock | 規則の答えを event → attribute の2段に分けたもの。出力は `rule` と同じになる（段階の仕組みの確認） |
| `c02-staged-verify-rule` | mock | `c02-staged-rule` に検証と再試行を加えたもの |
| `openai` など | model / replay | 1回の構造化出力（Phase 1 の日記の prompt） |
| `c02-staged-<モデルのシステム>`、`c02-staged-verify-<モデルのシステム>` | model / replay | 同じ adapter で2段に分けて呼ぶ（下記）。`<モデルのシステム>` は `openai`、`claude-cli`、`codex-cli`、`replay-store` |

## 段階抽出（`scripts/eval/ie/staged.mjs`）

1. `events` 段：書き手本人の出来事の型・状態・言及の位置（`mentions`）と `uses` の関係だけを出させる（prompt `diary-staged-events/v1`）。
2. `attributes` 段：1つの出来事ごとに、属性とその根拠の位置を出させる（prompt `diary-staged-attributes/v1`）。出来事の数だけ呼ぶ。

検証つき（`verify`）では、各段の答えを次の点で検査し、問題があればその段の呼び出しだけ（`events` 段か、問題のあった1つの出来事の `attributes` 段）を、問題の一覧を添えて再試行する。上限まで再試行しても残る問題の部分は捨て、数える（`dropped`）。検証なしでは答えをそのまま使い、問題は数えるだけにする。

| 区分 | 理由のコード |
| --- | --- |
| 形式（`schema:`） | `no_events_array`、`invalid_event`、`invalid_type`、`invalid_status`、`invalid_relation`、`no_event_attributes`、`unknown_attribute`、`invalid_value` |
| 根拠（`grounding:`） | `mention_out_of_range`、`no_mention`、`evidence_out_of_range`、`missing_evidence`、`value_not_in_text`（`title`・`item`・`unit` が本文にない） |

出力は `lifepilot.eval.ie-output/v2` で、そのまま採点する（アプリの C01 契約は通らない）。名前の `c02-` は C02 の一括抽出と比べる系であることを示す。文書ごとの記録 `staged`：`stages.<段>` の呼び出し回数・再試行回数・所要時間・tokens・費用・失敗の理由、全体の `retries`・`failures`・`dropped`。`events` 段の答えが再試行の後も JSON の `events` 配列でなければ、その文書は `schema_error` の失敗になる。モデルの呼び出しは Phase 1 の adapter 契約（`invoke`：時間制限、rate limit の再試行、形の検査）と同じ上限を通り、`--record` で記録、`--replay-store` で再生できる（段ごとに prompt が違うので、一括抽出の記録は再生されない）。

## 照合

各システムの予測を、compare の中の照合器で正解と1対1に対応づける（同じ型で、名前（title・item）が等しいか根拠の位置が重なるもの。重みは Python の採点器と同じ順：名前 > 状態 > 等しい属性 > 重なり）。値の正規化は Python の採点器（`common.py`）に合わせている。ただし対応づけは貪欲法で、最大重みの割り当てではない。この照合はシステムどうしの順位を比べるためのもので、報告する点数は `eval:ie`（Python の採点器）の値を使う。

## 誤りの分類

| 分類 | 数えるもの |
| --- | --- |
| `type` | 対応のつかなかった正解と予測が、同じ語句（名前か位置）で型だけ違う（例：購入を活動として出した）。1組で1件 |
| `attribute` | 対応した出来事の属性（日付以外）の値の誤り・欠落・本文にない値（`kind`：`wrong`/`missing`/`unsupported`）。`planned` と `actual` の取り違え（`attribute: "status"`）もここ |
| `negation` | 状態の取り違えのうち、片方が `negated` のもの（しなかったことを、したと出した、など） |
| `date` | `local_date`・`end_local_date` の誤り・欠落・本文にない値 |
| `duplicate` | 既に対応した正解ともう一度対応しうる予測（同じ出来事の重複） |
| `schema_failure` | 文書全体が読めない（JSON でない、`events` 配列がない、`schema_error`）、または出来事の型・状態が不正、許されない属性名、正規化できない値。値の誤りとしては二重に数えない |
| `missing` | どの予測とも対応しない正解の出来事 |
| `spurious` | どの正解とも対応しない予測（他人の出来事に当たるものは `other_person: true`） |

タイムアウトなど `schema_error` 以外のシステムの失敗は分類に入れず、`failure_count` と `outcomes.system_error` に数える（その文書の正解はすべて取りこぼし扱いで分母に残る）。

修正負担の推定（`estimated_correction_burden`）：`fields_to_fix` は人が直す項目の数（属性・状態の誤り1件につき1、作り直す出来事は1 + 正解の属性数、消す出来事は1、型の誤りは1 + 正解の属性数、失敗した文書は正解の出来事ごとに1 + 属性数）。`review_actions` は手を入れる出来事の数（失敗した文書は1）。推定であって、操作の実測ではない。

## 実行ごとの記録

`.ai/eval-runs/<run-id>/` に書く（`run.json` は [評価基盤](README.md)）。

| ファイル | 内容 |
| --- | --- |
| `compare-results.jsonl` | `lifepilot.eval.compare-result/v1`。選択の実行では文書×システムごとに1行（`level: "doc"`：結果、件数、誤りの一覧、修正負担、所要時間、tokens、費用、段階抽出なら `staged`）。`--final-test` ではシステムごとの集計1行（`level: "system"`）だけ |
| `compare-report.json` | `lifepilot.eval.compare-report/v1`。システムごとの manifest・集計（指標、誤りの分類、修正負担、分割ごと）・段階抽出の集計、未評価のシステム、反復の判定、上限の状態 |
| `compare-report.html` | 同じ内容の表（スクリプトなし、値はすべてエスケープ） |
| `compare-manifest.json` / `compare-manifest.final-test.json` | `lifepilot.eval.compare-manifest/v1`。選択の実行は前者、`--final-test` は後者だけを書く |

### manifest（`lifepilot.eval.compare-manifest/v1`）

全体：`schema`、`version`、`run_id`、`seed`、`splits`、`data_kinds`、`input_hash`、`doc_count`、`access`（`mode`：`selection` / `final-test`、`selection_use`：`allowed` / `forbidden`）、`systems[]`、`unevaluated[]`。

`systems[]` の各項目：

| キー | 内容 |
| --- | --- |
| `name`、`version`、`kind` | システムの名前・版・種類（`mock` / `replay` / `model`） |
| `evaluation_mode` | `mock-or-replay`（`mock`・`replay`）か `real-model`（`model`）。未設定の実モデルは `systems` に入らず、`unevaluated[]` に `evaluation_mode: "unevaluated"` と理由で入る |
| `model`、`temperature` | adapter のモデル名。温度は openai-compatible（とその再生）が送る 0、それ以外は不明（null） |
| `seed`、`splits` | 日記の生成の seed、分割 |
| `prompt_hash` | 送る prompt の SHA-256（段階抽出は2段の prompt の版・全文・ひな形、1回の構造化出力は Phase 1 の日記の prompt、`c02-`/`c03-` のモデルは C02 の prompt と C03 の resolver の版）。prompt のない mock は null |
| `schema` | 出力の形式（`lifepilot.eval.ie-output/v2`） |
| `input_hash` | 全システムに渡した文書（doc id 順の doc id・分割・本文）の SHA-256。正解は含まない |
| `inference_config` | adapter（id、版、送り先、時間制限、再試行、単価）、段階抽出の設定（検証、再試行の上限）、実行の上限 |
| `doc_count`、`failure_count`、`elapsed_ms` | 文書数、失敗した文書数、所要時間 |
| `tokens`、`estimated_cost_usd` | 入力・出力・合計の tokens と費用の推定。mock は 0。モデルで1行でも不明なら null（0 にはしない） |
| `estimated_correction_burden` | `fields_to_fix`、`review_actions`（上記） |

`prompt_hash` と `input_hash` は同じ入力・同じ prompt なら実行が違っても同じ値になる。

## mock・replay と実モデル

- `mock` と `replay` の結果は `evaluation_mode: "mock-or-replay"` で、実モデルの性能として扱わない。
- 設定のない実モデル（`openai` の環境変数がない、CLI に `--allow-external` がない）は動かさず、別のもので代用もしない。`unevaluated[]` に理由と一緒に載る。
- `real-model` は adapter が実際に呼び出した系につく。ループバックの代用の接続先かどうかは runner には分からないので、実モデルの基準値として確定させるのは人が判断する。

## test の隔離

- 選択の実行（prompt・モデル・段階の設定を選ぶ実行）は `dev`・`validation` だけを使う。`--split test`（`challenge` も）は、実行ディレクトリを作る前に終了コード2で止める。
- `--final-test` のときだけ `test`（`--split challenge` も可）を採点する。選択の分割とは混ぜられない。文書ごとの行は書かず（集計だけ）、manifest は `compare-manifest.final-test.json`（`access.selection_use: "forbidden"`）に分けて書く。反復の判定は行わず、`--baseline` などの選択の引数を付けると終了コード2。
- 日記の生成器と文言は改善するエージェントが読める同じリポジトリにあるので、final の独立性は主張しない（[情報抽出の評価](ie.md)と同じ）。

## 反復の判定と停止条件

`--baseline` と `--candidate` を付けた選択の実行で、1変数の実験の判定を `iteration` に記録する：`hypothesis`、`changed_variable`、`baseline_system`、`candidate_system`、`metric`、`baseline_value`、`candidate_value`、`delta`、`quality_gate`、`decision`（`adopt` / `reject` / `stop`）、`reason`、`stop_reason`、`trial`、`max_trials`、`patience`、`no_improvement_streak`。判定は次の順：

1. 実行の上限に達した（呼び出しが止められた）→ `stop`、`budget_exceeded`。上限は自動で上げない。
2. 品質の関門：候補の失敗した文書、`schema_failure`、`negation` のどれかが基準より多い、またはどちらかが未評価 → `stop`、`quality_gate_failed`。
3. 指標の差が0より大きく `--min-improvement` 以上 → `adopt`（連続回数を0に戻す）。
4. それ以外は改善なしの連続回数を1増やし、`--patience` に達したら `stop`、`no_improvement`。
5. `--trial` が `--max-trials` に達していれば `stop`、`trial_limit_reached`。
6. どれでもなければ `reject`（次の試行へ）。

次の試行では、変数を1つだけ変え、`--trial` を1増やし、前回の `no_improvement_streak` を `--no-improvement-streak` に渡す。

## 試験

```powershell
node --test scripts/eval/compare.test.mjs   # pnpm eval:smoke にも含まれる（ネットワーク不要）
```

段階抽出の出力の形と記録、検証と再試行、上限で止まること、記録からの再生、manifest のハッシュの決定性、誤りの分類、test の拒否、停止条件、3つの成果物を確かめる。
