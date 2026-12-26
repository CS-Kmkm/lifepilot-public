# 情報抽出の比較（#231 A08）

日記の情報抽出で、複数のシステム（規則、1回の構造化出力、event → attribute の段階抽出、検証と再試行つきの段階抽出）を同じ入力・同じ分割で動かし、誤りの種類ごとに比べる。1回の実行で、各システムの再現に必要な条件（manifest）を固定し、1変数の実験としての判定（採用・不採用・停止）を記録する。採点の仕組みそのものは [情報抽出の評価](ie.md)、モデルの接続は [モデルの adapter](adapters.md)。

## コマンド

```powershell
pnpm eval:compare                                         # 既定の4系を dev と validation で比べる
pnpm eval:compare --system c02-staged-rule,c02-staged-verify-rule --baseline c02-staged-rule --candidate c02-staged-verify-rule `
  --hypothesis "検証と再試行で属性の誤りが減る" --experiment staged-verify --max-trials 5
pnpm eval:compare --system rule,replay-store --replay-store store.jsonl                  # 記録の再生（何も送らない）
pnpm eval:compare --final-test --data-kind synthetic --system rule,c02-staged-rule      # test（集計だけ。選択には使わない）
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
| `--hypothesis` | 判定の記録に残す仮説（`--baseline` と一緒に必須） |
| `--changed-variable` | 変えた1つの変数。省略すると2つのシステムの設定の差から決まる（下記「1変数の確認」）。差が2つ以上のときだけ必須で、`declared_override` として記録する |
| `--experiment` | 実験の名前（既定 `diary-ie`）。試行の番号と停止は実験ごとに台帳から決まる |
| `--ledger` | 反復の台帳（既定 `.ai/eval-runs/compare-iterations.jsonl`）。試験のためだけに変える |
| `--metric` | 判定に使う指標：`attributes_f1`（既定）、`events_f1`、`strict_f1`、`exact_rate` |
| `--min-improvement` | 採用に必要な最小の改善（既定 0。差が0より大きく、この値以上で採用） |
| `--max-trials`、`--patience` | 試行の上限（既定 5）と、改善なしで止めるまでの連続回数（既定 2）。実験の最初の試行で固定し、後から変えると実行しない（終了コード2）。`--trial`・`--no-improvement-streak` は受け付けない（台帳から決まる） |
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

全体：`schema`、`version`、`run_id`、`seed`、`splits`、`data_kinds`、`input_hash`、`doc_count`、`access`（`mode`：`selection` / `final-test`、`selection_use`：`allowed` / `forbidden`）、`test_pins`（`--final-test` だけ：分割・種類ごとの文書数・ハッシュ・固定値・一致）、`systems[]`、`unevaluated[]`、`iteration`（反復の判定。下記。判定のない実行は null）。

`systems[]` の各項目：

| キー | 内容 |
| --- | --- |
| `name`、`version`、`kind` | システムの名前・版・種類（`mock` / `replay` / `model`） |
| `evaluation_mode` | `mock-or-replay`（`mock`・`replay`）か `real-model`（`model`）。未設定の実モデルは `systems` に入らず、`unevaluated[]` に `evaluation_mode: "unevaluated"` と理由で入る |
| `model`、`temperature` | adapter のモデル名。温度は openai-compatible（とその再生）が送る 0、それ以外は不明（null） |
| `seed`（= `corpus_seed`）、`splits` | 日記の生成の seed、分割 |
| `model_seed`、`model_seed_status` | モデルの標本抽出の seed。どの adapter も送らないので常に null。理由は `not_sent`（openai-compatible とその再生。model・温度0・response_format だけを送る）、`unsupported`（subscription CLI。seed を指定できない）、`not_applicable`（mock）。日記の生成の seed とは別物 |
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
- 保留した分割は版を固定する：[scripts/eval/compare-test-pins.json](../../scripts/eval/compare-test-pins.json) に seed・分割・データの種類ごとの `input_hash` と文書数を置き、`--final-test` は採点する組のどれかが固定値と違う、固定値がない、文書がない（ATUS がなく半合成が作れないなど）とき、システムを1つも動かさずに失敗する。今の固定値は seed 229 の合成（`test` 39件、`challenge` 12件）だけなので、`--data-kind synthetic` を付ける。固定値を変えるのは理由を書いたレビュー済みのコミットだけで、実行は書き換えない。
- `--final-test` のときだけ `test`（`--split challenge` も可）を採点する。選択の分割とは混ぜられない。文書ごとの行は書かず（集計だけ）、manifest は `compare-manifest.final-test.json`（`access.selection_use: "forbidden"`）に分けて書く。反復の判定は行わず、`--baseline` などの選択の引数を付けると終了コード2。
- 日記の生成器と文言は改善するエージェントが読める同じリポジトリにあるので、final の独立性は主張しない（[情報抽出の評価](ie.md)と同じ）。固定値が守るのは「選択の後で test の中身が変わっていない」ことで、読まれていないことではない。

## 反復の判定と停止条件

`--baseline` と `--candidate` を付けた選択の実行で、1変数の実験の判定を `iteration`（報告と manifest の両方）に記録する：`experiment`、`hypothesis`、`changed_variable`、`baseline_system`、`candidate_system`、`metric`、`baseline_value`、`candidate_value`、`delta`、`quality_gate`、`decision`（`adopt` / `reject` / `stop`）、`reason`、`stop_reason`、`trial`、`max_trials`、`patience`、`no_improvement_streak`。判定は次の順：

1. 実行の上限に達した（呼び出しが止められた）→ `stop`、`budget_exceeded`。上限は自動で上げない。
2. 品質の関門：候補の失敗した文書、`schema_failure`、`negation` のどれかが基準より多い、またはどちらかが未評価 → `stop`、`quality_gate_failed`。
3. 指標の差が0より大きく `--min-improvement` 以上 → `adopt`（連続回数を0に戻す）。
4. それ以外は改善なしの連続回数を1増やし、`--patience` に達したら `stop`、`no_improvement`。
5. 台帳から決まった試行の番号が `--max-trials` に達していれば `stop`、`trial_limit_reached`。
6. どれでもなければ `reject`（次の試行へ）。

`variable_check`（下記）と `ledger`（台帳の場所、今回の試行、前回の実行）も入る。

### 台帳（`.ai/eval-runs/compare-iterations.jsonl`）

`lifepilot.eval.compare-iteration/v1` の追記だけの JSONL（実装 [scripts/eval/compare-iterations.mjs](../../scripts/eval/compare-iterations.mjs)）。判定のある実行が成功したときだけ1行足す：実験、run id、時刻、git、固定した設定（指標、最小の改善、試行の上限、patience、分割、データの種類、seed）、試行、仮説、変えた変数とその確認、2つのシステムと値、差、判定、停止の理由、改善なしの連続回数。

- 試行の番号は「同じ実験の行の数 + 1」、改善なしの連続回数は前の行の値（前が `adopt` か行がなければ 0）。コマンドラインからは渡せない（`--trial`・`--no-improvement-streak` は終了コード2）。
- 最後の行が `stop` の実験、行の数が試行の上限に達した実験、最初の行と違う設定の実験は、実行ディレクトリを作る前に終了コード2で止める。続けるには新しい `--experiment` を立てる（前の実験の記録は残る）。
- 台帳は実行の記録と同じく gitignore の下にある。行を消せば制限は外れるので、台帳を消さないことは運用の約束で、仕組みは検出だけを助ける（読めない行があれば止める）。

### 1変数の確認

2つのシステムの設定を変数に分けて比べる：`architecture`（`single`：1回の出力、`c02`、`c03`、`staged`）、`backend`（mock の規則、または adapter とモデル、再生なら `replay:`）、`verify`、`max_retries`（両方が検証つきのときだけ）、`prompt`（同じ architecture で、両方が prompt を送るときだけ。architecture が違えば prompt も必ず違い、mock の規則は prompt を送らないので、規則をモデルに替えるのは `backend` だけの変更になる）、`temperature`。

- 違う変数が1つ：それが `changed_variable`（`status: "single"`）。`--changed-variable` を付けたなら同じ名前でなければ終了コード2。
- 違う変数がない：終了コード2（比べるものがない）。
- 2つ以上：`--changed-variable` がなければ終了コード2。付ければ実行し、`status: "declared_override"` と違う変数の一覧（`differing`）を記録する。例えば `rule` と `c02-staged-verify-rule` は `architecture` と `verify` の2つが違うので、1変数の実験ではない。

## 試験

```powershell
node --test scripts/eval/compare.test.mjs   # pnpm eval:smoke にも含まれる（ネットワーク不要）
```

段階抽出の出力の形と記録、検証と再試行、上限で止まること、記録からの再生、manifest のハッシュの決定性、誤りの分類、test の拒否、停止条件、3つの成果物を確かめる。
