# E2E ベンチマーク（#231 A07）

同じ正解（A03 の日記の gold）と同じ開始状態（記録のない正本）から、入力の入口と修正の方針ごとに、記録の流れ全体を動かして比べる。

```
raw input → extraction → candidate → correction → apply → canonical query / undo
```

抽出の良し悪し（抽出の P/R/F1）と、最後に正本に残った記録の良し悪し（正本の P/R/F1）を分けて測り、その間で必要になった修正の負担、未承認の書き込み、重複、取りこぼし、失敗・保留を数える。抽出だけの比較は [情報抽出の比較](compare.md)、採点の仕組みは [情報抽出の評価](ie.md)。実装は [scripts/eval/e2e-benchmark.mjs](../../scripts/eval/e2e-benchmark.mjs)。

**修正する主体はすべて自動であり、人ではない。** `oracle_correction` は正解を見て直す自動の oracle（`actor: "automated_oracle"`）で、ほかの方針は台本どおりに動く模擬の利用者（`actor: "simulated_user_script"`）。人の行動・人の所要時間は測っていない（`human_measurement.measured: false`、`human_elapsed_ms: null`）。`elapsed_ms` は機械の上での合成の時間（`time_basis: "synthetic_machine_ms"`）で、人の所要時間として扱わない。

## コマンド

```powershell
pnpm eval:e2e                                                   # 既定：3つの入口 × 4つの方針、dev と validation
pnpm eval:e2e --baseline rule --improved c02-staged-verify-rule --policy oracle_correction,neglect
pnpm eval:e2e --path natural_input --split dev --data-kind synthetic
```

DB・アプリ・Python・ネットワークは使わない。点数が低くても失敗にはしない。終了コード2は引数の誤り（実行ディレクトリを作る前に止まる）、1は仕組みの側の失敗か、下の「関門」のどれかが通らなかったとき。

| 引数 | 内容 |
| --- | --- |
| `--baseline`、`--improved` | `natural_input` で比べる2つの抽出システム（既定 `rule` と `c02-staged-verify-rule`）。決まった答えを返すシステム（`eval:compare` の mock と段階抽出の mock：`oracle`・`empty`・`rule`・`c02-*`・`c03-*`・`short-text-rule`・`c02-staged-rule`・`c02-staged-verify-rule`）だけ。モデルのシステムは使えない（何も送らない）。同じものは指定できない |
| `--path` | 入口（カンマ区切り）：`manual`、`rerecord`、`natural_input`。既定はすべて |
| `--policy` | 修正の方針（カンマ区切り）：`oracle_correction`、`accept_as_is`、`misoperation`、`neglect`。既定はすべて |
| `--split` | `dev`、`validation` の一部（既定は両方）。`test`・`challenge` は使えない（終了コード2） |
| `--data-kind`、`--seed`、`--data-dir` | `eval:compare` と同じ（日記の種類、生成の seed（既定 229）、ATUS の変換済みデータの場所） |

## 入口

どの入口も、同じ文書の同じ正解の記録を目標にし、文書ごとに同じ空の正本から始める（`start_state_hash` は全構成で同じ）。

| 入口 | 候補の作り方 |
| --- | --- |
| `manual` | 候補はない。記録をすべて手で入力する（入力した項目を `manual_inputs` に数える） |
| `rerecord` | 正解の記録ごとに、履歴の「前回の記録」をひな形として候補にする。ひな形は合成で、文書と記録の id のハッシュから、予定なら日付を1日前に、金額（+50）・長さ（+15分）・数量（+1）をずらし、時刻のない活動に時刻（07:00〜08:00）を足す。状態は常に `actual` |
| `natural_input` | 日記の本文を抽出システムに通し、出来事（`actual`・`planned`）ごとに候補を作る。`negated` は記録の候補にしない。正規化できない値はそのまま候補に残し、適用のときに正本が拒否する |

## 修正の方針

| 方針 | actor | 内容 |
| --- | --- | --- |
| `oracle_correction` | `automated_oracle` | 正解と照らして、対応した候補の違う項目を直し、対応しない候補を却下し、足りない記録を手で入力してから、承認して適用する。修正の上限の目安で、人の修正ではない |
| `accept_as_is` | `simulated_user_script` | 候補を直さずにすべて承認して適用する。抽出だけで正本に何が残るかを見る。`manual` にはない |
| `misoperation` | `simulated_user_script` | `oracle_correction` の確認に、文書ごとに1つの誤操作（下の表）を加え、そこから回復する |
| `neglect` | `simulated_user_script` | 候補を確認しない（1つおきの文書では、1項目を直したところで放置する。`manual` では1件目を入力したまま保存しない）。最後にその日を締める（B10）。何も書き込まれず、確認待ちがそのまま残ることを確かめる |

時間の基準はどの方針も `synthetic_machine_ms`、`human_behavior` はどれも `false`。報告の JSON・JSONL・Markdown のすべての行に actor と時間の基準を書く。

### 誤操作

文書の順番で次の5つを繰り返す（確認の後に適用する記録がない文書には入れない）。

| 種類 | 内容 | 確かめること |
| --- | --- | --- |
| `wrong_edit_undo` | 1項目を間違った値に直して適用し、読み返して気づき、元に戻して直し、もう一度適用する | 元に戻すと記録が消え、候補は確認待ちに戻る |
| `accidental_resend` | 適用を同じ operation_key でもう一度送り、さらに新しい key でもう一度保存する | 前者は前の結果の再生、後者は `already_applied` で拒否。重複しない |
| `stale_revision` | 承認の後で、古い revision の画面から編集を送る | `stale_revision` で拒否される |
| `apply_unapproved` | 承認する前に適用を送る | `not_approved` で拒否される |
| `failed_apply_rollback` | 1項目を不正な値（負の金額、存在しない日付、`25:00`、空の名前など）にして適用する | 束ごと `validation_failed` になり、正本も書き込みの記録も変わらない（ロールバック）。直して適用し直す |

回復の判定：その文書の正本が正解と一致し、重複も、確認待ち・承認済みのまま残った候補もない。

## 正本（メモリ内のモデル）

正本はアプリの DB ではなく、LP2 の Command の契約を真似たメモリ内のモデル（`CanonicalStore`）。

- 候補は `pending` → `approved` → `applied`（または `rejected`）。編集は `pending` か `approved` のときだけで、承認済みを編集すると `pending` に戻る。revision が合わない編集・承認・却下は `stale_revision`。
- 適用は束（文書ごと）で原子的：1件でも未承認・不正な値・却下済み・適用済みがあれば何も書かない。
- operation_key：成功した key をもう一度送ると前の結果を返す（`replayed`）。同じ key で中身が違えば `operation_conflict`。失敗した key は残らない。
- 元に戻す（undo）は束ごと。記録は無効になり、候補は `pending` に戻る（もう一度承認が要る）。
- 日の締め（B10）は、候補を承認・適用・削除しない。
- 書き込みの記録（監査）：記録ごとに、お金（購入の金額）・在庫（購入）・時間・予定の書き込みと、そのとき候補が承認済みだったかを残す。後で元に戻した書き込みも数える。

## 指標

| 指標 | 内容 |
| --- | --- |
| `extraction` | 抽出の P/R/F1（`events`・`strict`・`attributes`）、失敗した文書、誤りの分類。`eval:compare` の照合器（`scoreDoc`）の値。`manual`・`rerecord` は null |
| `canonical` | 正本に残った記録の P/R/F1。正解の記録（`actual`・`planned` の出来事）と、型・状態・属性がすべて等しいものだけを一致とする。`persisted`、`wrong_records`（正解の記録を指すが値が違う） |
| `critical_misapplies` | `unapproved_money_writes`・`unapproved_inventory_writes`（未承認の候補から書いたお金・在庫）とその合計。**0 でなければならない** |
| `duplicate_records` | 既に一致・対応した正解の記録をもう一度指す、正本の記録の数 |
| `missing_records` | どの正本の記録にも指されない正解の記録の数 |
| `failed_or_held` | `extraction_failed_docs`（抽出に失敗した文書）+ `apply_failures`（`validation_failed` の適用。回復したものも含む）+ `held_candidates`（最後に確認待ち・承認済みのまま残った候補）。単位が混ざる合計なので内訳も見る |
| `burden.confirmations` | 状態を変える Command を送った回数（承認・却下・適用・元に戻す。再送・拒否されたものも含む）。#210 の confirmations（保存 Command の送信数）と同じ考え方 |
| `burden.edited_fields`、`burden.edited_chars` | 候補で変えた項目の数（値の設定・消去・状態の変更）と、設定した値の文字数。#210 と同じく、1項目に何文字打っても項目は1 |
| `burden.manual_inputs` | 手で入力した記録の項目の数（#210 の input_fields に当たる）。文字数は `manual_input_chars` に別に数える |
| `burden.operations` | `manual_inputs` + `edited_fields` + `confirmations` |
| `burden.elapsed_ms` | 抽出（そのシステムで1回、方針の間で共有）と流れ全体の機械の時間。`elapsed_basis: "synthetic_machine_ms"`、`human_time: false`。人の所要時間ではない |
| `burden.inference_cost_usd` | 推論の費用。mock と、抽出のない入口は 0 |

構成ごとに、`undo`（適用した束をすべて逆順に元に戻すと開始状態に戻るか。写しで確かめる）、`end_state_hash` と `end_state_matches_gold`、`misoperation`（入れた数、回復した数、正本の拒否、再生、確かめたロールバック、種類ごとの数）、`neglect`（確認待ちの数、残ったか、書き込み）も記録する。

## 関門

次のどれかが通らなければ、その実行は失敗（終了コード1）。点数の高低ではなく、契約か仕組みの欠陥を示す。

| 関門 | 内容 |
| --- | --- |
| `critical_misapplies_zero` | すべての構成で未承認のお金・在庫の書き込みが0 |
| `misoperation_recovered` | 入れた誤操作がすべて回復した |
| `neglect_preserves_pending` | `neglect` で何も書き込まれず、日の締めの後も確認待ちが変わらない |
| `undo_restores_start_state` | すべての構成で、元に戻すと開始状態に戻る |

正本のモデルは承認のない適用を拒否するので、未承認の書き込みが0なのは当たり前に見える。試験では承認の確認を外したモデル（`enforceApproval: false`）で、未承認の購入1件がお金1・在庫1と数えられることも確かめ、監査が空回りしていないことを示す。

## 実行ごとの記録

`.ai/eval-runs/<run-id>/` に書く（`run.json` は [評価基盤](README.md)）。

| ファイル | 内容 |
| --- | --- |
| `e2e-benchmark.json` | `lifepilot.eval.e2e-benchmark/v1`。seed、分割、`input_hash`、`start_state_hash`、`gold_end_state_hash`、流れ、正本のモデルの説明、`human_measurement`、方針（actor・時間の基準・`human_behavior`）、構成ごとの集計（上の指標）、比較の表（`comparison`）、関門 |
| `e2e-benchmark.jsonl` | `lifepilot.eval.e2e-result/v1`。構成×文書ごとに1行（`level: "doc"`）：actor、時間の基準、抽出の結果と件数、候補の数、正本の採点、未承認の書き込み、失敗・保留、負担、誤操作・放置の結果、手順の記録（`steps`：段階、Command、成否、拒否の理由、再生） |
| `e2e-comparison.md` | 方針ごとに `manual`・`rerecord`・`natural_input` の baseline と improved を横に並べ、improved − baseline の差を付けた表と、全構成の表、回復・放置・元に戻すの表、関門。冒頭に「人のデータではない」ことと actor を書く |

`e2e-comparison.md` は `e2e-benchmark.json` だけから作る（`renderE2eMarkdown`）。同じ seed・分割・システム・時計なら、3つのファイルはバイト単位で同じになる。実際の実行では `elapsed_ms` が機械の時間なので実行ごとに変わり、試験は固定の時計を渡して同じになることを確かめる。

## 限界

- 正本はメモリ内のモデルで、アプリの DB と Command そのものではない。アプリの契約が変わってもこのモデルは自動では変わらない。画面と実際の Command を通した確認は UI 評価（[UI 評価](ui.md)）と seed（[合成生活シナリオ](scenarios.md)）の役目。
- `oracle_correction` は正解を知っている自動の修正で、人の修正の速さや誤りは含まない。負担の数は操作の数え方に沿った推定で、人で測った値ではない。
- `rerecord` のひな形は合成のずらし方で作った「前回の記録」で、実際の履歴の分布ではない。
- 日記の生成器と文言は改善するエージェントが読める同じリポジトリにあるので、独立性は主張しない（[情報抽出の評価](ie.md)と同じ）。

## 試験

```powershell
node --test scripts/eval/e2e-benchmark.test.mjs   # pnpm eval:smoke にも含まれる（ネットワーク不要）
```

正しい抽出と誤った抽出の区別（抽出と正本の両方）、oracle の修正、重複登録の試み（再生・拒否・数え方）、失敗とロールバック、元に戻すと取り消し、`neglect` と `misoperation` で未承認のお金・在庫の書き込みが0であること、oracle・模擬の利用者と人の区別（JSON・JSONL・Markdown）、baseline と improved の比較の表がバイト単位で同じに作り直せること、引数の誤りの拒否を確かめる。
