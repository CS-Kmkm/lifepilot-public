# E2E ベンチマーク（#231 A07）

同じ正解（#229 のシナリオの集合の日記の gold）と同じ開始状態から、入力の入口と修正の方針ごとに、記録の流れ全体を実際のアプリ（LP2 の HTTP API）で動かして比べる。

```
raw input → extraction → candidate → correction → apply → canonical query / undo
```

抽出の良し悪し（抽出の P/R/F1）と、最後に正本に残った記録の良し悪し（正本の P/R/F1）を分けて測り、その間で必要になった修正の負担、重大誤反映、未承認の書き込み、重複、取りこぼし、失敗・保留を数える。抽出だけの比較は [情報抽出の比較](compare.md)、採点の仕組みは [情報抽出の評価](ie.md)。実装は [scripts/eval/e2e-benchmark.mjs](../../scripts/eval/e2e-benchmark.mjs)（流れ・採点・報告）、[scripts/eval/e2e-app-driver.mjs](../../scripts/eval/e2e-app-driver.mjs)（アプリの driver）、[scripts/eval/e2e-scenarios.mjs](../../scripts/eval/e2e-scenarios.mjs)（シナリオの集合と開始状態）。

**修正する主体はすべて自動であり、人ではない。** `oracle_correction` は正解を見て直す自動の oracle（`actor: "automated_oracle"`）で、ほかの方針は台本どおりに動く模擬の利用者（`actor: "simulated_user_script"`）。人の行動・人の所要時間は測っていない（`human_measurement.measured: false`、`human_elapsed_ms: null`）。`elapsed_ms` は機械の上での時間（`time_basis: "synthetic_machine_ms"`）で、人の所要時間として扱わない。

## コマンド

```powershell
pnpm eval:e2e                                                   # 既定：アプリの driver、3つの入口 × 4つの方針、dev と validation
pnpm eval:e2e --reuse-build --baseline rule --improved c02-staged-verify-rule --policy oracle_correction,neglect
pnpm eval:e2e --improved c02-replay-store --replay-store store.jsonl   # 記録した実モデルの出力を再生して比べる（何も送らない）
pnpm eval:e2e --driver in-memory                                # 試験用のメモリ内のモデル（DB もアプリも使わない）
```

既定（`--driver app`）の流れ：事前検査 → production build（`--reuse-build` で再利用）→ 使い捨ての PostgreSQL（`lifepilot_lp2_*`）→ `next start`（Asia/Tokyo、seed 固定。ポートは空いているものを選ぶ）→ #229 のシナリオの集合を生成して実行ディレクトリに書き、開始状態のシナリオを Command で投入 → 構成ごとに API で流れを動かす → 片付け。外部への送信はしない。点数が低くても失敗にはしない。終了コード2は引数の誤り（実行ディレクトリを作る前に止まる）、1は仕組みの側の失敗か、下の「関門」のどれかが通らなかったとき。

| 引数 | 内容 |
| --- | --- |
| `--driver` | `app`（既定）か `in-memory`。報告の `driver` と `store.kind`（`lp2-app` / `in-memory-model`）にどちらで作ったかを書く |
| `--baseline`、`--improved` | `natural_input` で比べる2つの抽出システム（既定 `rule` と `c02-staged-verify-rule`）。決まった答えを返すシステム（`oracle`・`empty`・`rule`・`c02-*`・`c03-*`・`short-text-rule`・`c02-staged-rule`・`c02-staged-verify-rule`）と、記録の再生（`replay-store`、`c02-replay-store`、`c03-replay-store`、`c02-staged-[verify-]replay-store`。`--replay-store` で記録を指定）だけ。実モデルを直接呼ぶシステムは使えない。同じものは指定できない |
| `--replay-store` | 再生する記録（`eval:compare` と同じ。1回の実行で1つ） |
| `--path` | 入口（カンマ区切り）：`manual`、`rerecord`、`natural_input`。既定はすべて |
| `--policy` | 修正の方針（カンマ区切り）：`oracle_correction`、`accept_as_is`、`misoperation`、`neglect`。既定はすべて |
| `--split` | `dev`、`validation` の一部（既定は両方）。`test`・`challenge` は使えない（終了コード2） |
| `--data-kind`、`--seed`、`--data-dir` | `eval:compare` と同じ（日記の種類、生成の seed（既定 229）、ATUS の変換済みデータの場所） |
| `--reuse-build`、`--keep` | `eval:ui` と同じ |

## シナリオの集合と開始・終了の状態（#229）

- 1回の生成（`--seed`）で #229 のシナリオの集合（`scenarios/manifest.json`、fixture、`ie/docs.jsonl`）を実行ディレクトリに書く。ベンチマークの文書はその集合の日記の文書と同じでなければならない（`input_hash` を比べ、違えば失敗）。報告の `scenario_manifest` に、manifest の場所・sha256・生成器の版・`ie/docs.jsonl` の sha256・一致の結果・開始状態のシナリオ・投入の結果を書く。
- 開始状態：構成を動かす前に `SC-DAY-ALL-AREAS`（1日に7領域と横断管理）と `SC-PLAN-VS-ACTUAL`（予定と実績の差）を Command で投入し、その読み取りの確認を通す（`seed-report.json`）。どの構成も、この状態から始まる（`start_state_hash`。関門 `same_start_state`）。
- 終了状態：構成ごとに、読み返した記録が「アプリに入る形にした gold」と一致するか（`end_state_matches_gold`）、取り消したあと開始状態に戻るか（`undo.restored_start_state`）を確かめる。
- 埋まらない差：シナリオの集合は日記の入力をシナリオごとには持たない（fixture は Command の手順、日記は `ie/docs.jsonl`）。そのため手入力・再記録・自然入力は、集合の日記の文書で比べ、その gold を開始状態に足される差分（終了状態の期待値）とする。開始状態のシナリオは3つの入口で共通で、入口ごとに別の開始状態は作らない。

## アプリの driver（既定）

| 段階 | アプリでの操作 |
| --- | --- |
| raw input + candidate | `ingestion.receive`：文書の本文を原文に、候補をアプリの取り込み候補（活動・睡眠・購入）にして、抽出用（`synthetic`）または履歴用（`manual`）の取得元に入れる。自動反映はしない（`auto_apply: false`）。アプリが受け付けない値の候補は、原文だけの候補（内容なし）として入る（構造化できない入力と同じ扱い） |
| extraction | ハーネスの中でシステムを動かす。アプリの抽出ジョブに評価用のシステムを差し込む口はないため（下記「限界」） |
| correction | `ingestion.retry`（候補の版を指定した訂正）、`ingestion.reject` |
| 承認と反映 | 本人の確認＝反映の差分（`POST /api/lp2/ingestion` の preview）を見て、その digest 付きで `ingestion.apply`。digest のない反映はアプリが拒否する。似た記録があれば「別の出来事」と確認して反映する（`acknowledge_similar`）。誤操作の確かめで `ingestion.apply_batch` |
| 手入力 | `activity.create`、`purchase.create`、`sleep.create`、`schedule.create`（本人の保存の Command） |
| canonical query | 取り込みの項目の反映先（`GET /api/lp2/ingestion?id=`）と、`GET /api/lp2/{activities,purchases,sleep,schedules}?id=` で記録を読み返す |
| undo | 取消の差分（`/api/lp2/ingestion-cancel-preview`）を見て `ingestion.cancel`。手入力の記録は `activity`・`purchase`・`sleep`・`schedule` の `.cancel` |

正本の採点・重複・欠測は読み返した記録から、未承認の書き込みの監査・説明のつかない書き込み・正本の状態のハッシュは実行の DB から（読み取りだけの SQL）数える。

### アプリに入る形（gold の写像）

アプリは gold の形をそのままは持てないところがある。同じ写像を正解と候補の両方に当てる（`gold_projection` に件数と理由）。

| 理由 | 内容 |
| --- | --- |
| `date_defaulted` | 日付のない記録（日付のない日記）は、その文書の記入日（最初の gold の日付、なければ文書ごとの固定の日付）に入れる。アプリの活動・購入・睡眠は日付が必須 |
| `plan_single_time_dropped`、`single_time_dropped` | 開始だけ（または終了だけ）の時刻は持てない（予定は日付か区間、活動は区間・長さ・日付だけ）。時刻を落とす |
| `duration_dropped`、`end_date_dropped` | 区間と長さの両方は持てない、区間のない終了日 |

- 予定（`planned`）は予定（schedule）になる。取り込みの候補には予定がないので、`natural_input`・`rerecord` で予定の候補は原文だけの候補として入り、oracle はそれを却下して予定を手で入力する。
- 購入の候補は C05 の写像と同じく在庫を受け入れない（`stock_effect: "none"`）。手入力の購入は購入の画面と同じ既定（消耗品は受け入れ）で、在庫の動きを作る。
- 正本の採点（`canonical`）はこの写像の gold と比べる。写像で値が変わった gold の件数は `gold_projection.changed`。

## 入口

| 入口 | 候補の作り方 |
| --- | --- |
| `manual` | 候補はない。記録をすべて手で入力する（入力した項目を `manual_inputs` に数える）。アプリでは本人の保存の Command |
| `rerecord` | 正解の記録ごとに、履歴の「前回の記録」をひな形として候補にする。ひな形は合成で、文書と記録の id のハッシュから、予定なら日付を1日前に、金額（+50）・長さ（+15分）・数量（+1）をずらし、時刻のない活動に時刻（07:00〜08:00）を足す。状態は常に `actual` |
| `natural_input` | 日記の本文を抽出システムに通し、出来事（`actual`・`planned`）ごとに候補を作る。`negated` は記録の候補にしない。正規化できない値はそのまま候補に残し、アプリが受け付けるかを決める |

## 修正の方針

| 方針 | actor | 内容 |
| --- | --- | --- |
| `oracle_correction` | `automated_oracle` | 正解と照らして、対応した候補の違う項目を直し、対応しない候補を却下し、足りない記録を手で入力してから、確認して反映する。修正の上限の目安で、人の修正ではない |
| `accept_as_is` | `simulated_user_script` | 候補を直さずにすべて確認して反映する（内容のない候補は反映できず残る）。抽出だけで正本に何が残るかを見る。`manual` にはない |
| `misoperation` | `simulated_user_script` | `oracle_correction` の確認に、文書ごとに1つの誤操作（下の表）を加え、そこから回復する |
| `neglect` | `simulated_user_script` | 候補を確認しない（1つおきの文書では、1項目を直したところで放置する。`manual` では1件目を入力したまま保存しない）。最後にその日の締めの画面（B10）を読む。何も書き込まれず、確認待ちがそのまま残り、締めの画面の確認待ちに数えられることを確かめる |

### 誤操作

文書の順番で次の5つを繰り返す（確認の後に反映する候補がない文書には入れない）。

| 種類 | 取り込みの候補（`rerecord`・`natural_input`） | 手入力（`manual`） |
| --- | --- | --- |
| `wrong_edit_undo` | 1項目を間違った値に直して反映し、読み返して気づき、取消して正しい候補を入れ直し、反映する | 間違った値で保存し、読み返して気づき、取消して保存し直す |
| `accidental_resend` | 同じ反映の Command（同じ operation_key と内容）をもう一度送る：前の結果の再生。新しい key でもう一度反映する：拒否。重複しない | 同じ保存の Command をもう一度送る：前の結果の再生、重複しない |
| `stale_revision` | 新しい画面で保存した後、古い版の画面から訂正を送る：`revision_conflict` で拒否 | 入れない（候補がない） |
| `apply_unapproved` | 差分を確認する前（digest なし）に反映を送る：`source_preview_changed` で拒否 | 入れない（確認する候補がない） |
| `failed_apply_rollback` | すべての候補を1つの束で反映し、最後の候補だけ差分を確認した後に版が変わっている：束ごと拒否され、先に書かれたものも残らない（DB の正本の状態が変わらない）。確認し直して反映する | 不正な値（負の金額、存在しない日付、`25:00`、空の名前など）で保存する：拒否され、何も書かれない。直して保存する |

手入力で新しい key のまま保存し直すと、アプリは別の記録として保存する（同じ内容かを本人の確認なしに決めない）。これは誤操作として入れていない。回復の判定：その文書の読み返しが写像の gold と一致し、重複も、確認待ちのまま残った候補もない。

## メモリ内のモデル（`--driver in-memory`）

試験のための速いモード。`CanonicalStore` が LP2 の Command の契約を真似る：候補は `pending` → `approved` → `applied`（または `rejected`）、revision の合わない操作は `stale_revision`、束ごとの原子的な適用、operation_key の再生と衝突、束ごとの元に戻す、日の締めは候補を変えない、書き込みの記録（監査）。アプリの DB と Command そのものではないので、報告の数字には使わず、`eval:e2e` の既定はアプリの driver。試験では承認の確認を外したモデル（`enforceApproval: false`）で、未承認の購入1件がお金1・在庫1と数えられることも確かめ、監査が空回りしていないことを示す。

## 指標

| 指標 | 内容 |
| --- | --- |
| `extraction` | 抽出の P/R/F1（`events`・`strict`・`attributes`）、失敗した文書、誤りの分類。`eval:compare` の照合器（`scoreDoc`）の値。`manual`・`rerecord` は null |
| `canonical` | 正本に残った記録の P/R/F1。正解の記録（`actual`・`planned` の出来事。アプリの driver では写像の gold）と、型・状態・属性がすべて等しいものだけを一致とする。`persisted`、`wrong_records`（正解の記録を指すが値が違う） |
| `critical_misapplies` | 重大誤反映：正本に残ったお金・在庫の記録（購入）のうち、承認の有無にかかわらず、正解の購入と金額・数量・品名・日付のどれかが違うもの、既に対応した購入の重複（二重の支出）、どの購入にも当たらないもの。`money`（金額・日付・重複・該当なし）、`inventory`（品名・数量・重複・該当なし）、`by_field` |
| `unapproved_writes` | `unapproved_money_writes`・`unapproved_inventory_writes`：本人が確認していない候補から書かれたお金（取引・口座の記帳）・在庫（在庫の動き・観測）の記録。アプリの driver では、構成の間に DB に増えたその種類の記録（後で取り消したものも含む）を、反映元の候補が本人の確認（digest 付きの反映）を経たか、本人の保存の Command が作ったものかで判定する。**0 でなければならない**（関門） |
| `unattributed_writes` | アプリの driver だけ。構成の間に増えた有効な正本の記録（活動・購入・睡眠・予定）のうち、流れが作ったと読み返せないもの。0 でなければならない |
| `duplicate_records` | 既に一致・対応した正解の記録をもう一度指す、正本の記録の数 |
| `missing_records` | どの正本の記録にも指されない正解の記録の数 |
| `failed_or_held` | `extraction_failed_docs`（抽出に失敗した文書）+ `apply_failures`（アプリが不正な値として拒否した反映。回復したものも含む）+ `held_candidates`（最後に確認待ちのまま残った候補）。単位が混ざる合計なので内訳も見る |
| `burden.confirmations` | 状態を変える Command を送った回数（反映・却下・取消・保存。再送・拒否されたものも含む）。#210 の confirmations（保存 Command の送信数）と同じ考え方。アプリでは差分の確認と反映が1回の確認 |
| `burden.edited_fields`、`burden.edited_chars` | 候補で変えた項目の数（値の設定・消去・状態の変更）と、設定した値の文字数。#210 と同じく、1項目に何文字打っても項目は1 |
| `burden.manual_inputs` | 手で入力した記録の項目の数（#210 の input_fields に当たる）。文字数は `manual_input_chars` に別に数える |
| `burden.operations` | `manual_inputs` + `edited_fields` + `confirmations` |
| `burden.elapsed_ms` | 抽出（そのシステムで1回、方針の間で共有）と流れ全体の機械の時間（アプリの driver では HTTP の往復を含む）。`elapsed_basis: "synthetic_machine_ms"`、`human_time: false`。人の所要時間ではない |
| `burden.inference_cost_usd` | 推論の費用。mock と、抽出のない入口は 0。費用の分からない再生・モデルは null（0 にしない） |

構成ごとに、`undo`（反映・保存したものをすべて新しい順に取り消し、開始状態に戻るか。アプリの driver では実際に取り消して DB の正本の状態を比べる）、`end_state_hash` と `end_state_matches_gold`、`misoperation`（入れた数、回復した数、アプリの拒否、再生、確かめたロールバック、種類ごとの数）、`neglect`（確認待ちの数、残ったか、書き込み）、アプリの driver では `write_audit`（書き込みの数と未承認の数）、`rule_applications`（確認なしの自動反映。0）、`database_state`（開始・終了・取消後の DB の状態のハッシュ）も記録する。

DB の正本の状態のハッシュは、有効な記録の（種類、id、版）から作る。保存した原文（`source_item`）、取得元、購入が作り取消でも残る品目と在庫の状態（`product`・`inventory_state`）は含めない。

## 関門

次のどれかが通らなければ、その実行は失敗（終了コード1）。点数の高低ではなく、契約か仕組みの欠陥を示す。重大誤反映は点数で、関門ではない。

| 関門 | 内容 |
| --- | --- |
| `unapproved_writes_zero` | すべての構成で未承認のお金・在庫の書き込みが0 |
| `misoperation_recovered` | 入れた誤操作がすべて回復した |
| `neglect_preserves_pending` | `neglect` で何も書き込まれず、締めの画面を読んだ後も確認待ちが変わらない |
| `undo_restores_start_state` | すべての構成で、取り消すと開始状態に戻る |
| `no_unattributed_writes` | アプリの driver で、説明のつかない正本の書き込みが0 |
| `same_start_state` | すべての構成が同じ開始状態から始まる |

## 実行ごとの記録

`.ai/eval-runs/<run-id>/` に書く（`run.json` は [評価基盤](README.md)）。

| ファイル | 内容 |
| --- | --- |
| `e2e-benchmark.json` | `lifepilot.eval.e2e-benchmark/v1`。driver と store、seed、分割、`input_hash`、`start_state_hash`、`gold_end_state_hash`、`scenario_manifest`、`gold_projection`、流れ、`human_measurement`、方針（actor・時間の基準・`human_behavior`）、構成ごとの集計（上の指標）、比較の表（`comparison`）、関門 |
| `e2e-benchmark.jsonl` | `lifepilot.eval.e2e-result/v1`。構成×文書ごとに1行（`level: "doc"`）：actor、時間の基準、抽出の結果と件数、候補の数、正本の採点、重大誤反映、失敗・保留、負担、誤操作・放置の結果、手順の記録（`steps`：段階、Command、成否、拒否のコードと HTTP の状態） |
| `e2e-comparison.md` | 方針ごとに `manual`・`rerecord`・`natural_input` の baseline と improved を横に並べ、improved − baseline の差を付けた表と、全構成の表、回復・放置・元に戻すの表、関門。冒頭に「人のデータではない」ことと actor、driver を書く |
| `scenarios/`、`seed-report.json` | アプリの driver だけ。シナリオの集合と、開始状態の投入の結果 |

`e2e-comparison.md` は `e2e-benchmark.json` だけから作る（`renderE2eMarkdown`）。メモリ内のモデルでは、同じ seed・分割・システム・時計なら3つのファイルはバイト単位で同じになる（試験は固定の時計で確かめる）。アプリの driver では `elapsed_ms` と DB の id が実行ごとに変わる。

## 限界

- 抽出はハーネスの中で動かし、候補をアプリの取り込みの Command で入れる。アプリの日記の抽出ジョブ（`diary.extract.enqueue`）は、アプリの中のモデル（ローカルの決定的なモデルか未設定の外部モデル）しか使えず、評価用のシステムを差し込めないため。日記の原文は取り込みの項目の原文として保存する。
- 日の締め（B10）は、締めの画面（`GET /api/lp2/day-close`）を読むだけ。締めの Command は推定の行だけを確定するもので候補を扱わず、gold の日付は未来の日で締められない。確認待ちが締めの画面に数えられ、何も変わらないことを確かめる。
- 手入力では `stale_revision`・`apply_unapproved` を入れない（候補がない）。新しい key での保存し直しは別の記録になる（上記）。
- `oracle_correction` は正解を知っている自動の修正で、人の修正の速さや誤りは含まない。負担の数は操作の数え方に沿った推定で、人で測った値ではない。
- `rerecord` のひな形は合成のずらし方で作った「前回の記録」で、実際の履歴の分布ではない。
- 実モデルは、記録の再生でだけ比べられる（実モデルを直接呼ぶシステムは使えない）。実モデルの新しい実行は未評価。
- 日記の生成器と文言は改善するエージェントが読める同じリポジトリにあるので、独立性は主張しない（[情報抽出の評価](ie.md)と同じ）。

## 試験

```powershell
node --test scripts/eval/e2e-benchmark.test.mjs   # pnpm eval:smoke にも含まれる（ネットワーク・DB 不要）
```

メモリ内のモデルで、正しい抽出と誤った抽出の区別（抽出と正本の両方）、oracle の修正、重大誤反映（承認済みの誤った金額・数量、重複、該当なし）、費用の不明を 0 にしないこと、重複登録の試み（再生・拒否・数え方）、失敗とロールバック、元に戻すと取り消し、`neglect` と `misoperation` で未承認のお金・在庫の書き込みが0であること、oracle・模擬の利用者と人の区別（JSON・JSONL・Markdown）、baseline と improved の比較の表がバイト単位で同じに作り直せること、アプリの driver の写像（記録 → アプリの入力 → 読み返し、写像の理由）、引数の誤りの拒否を確かめる。アプリの driver の全体は `pnpm eval:e2e` そのもので確かめる（使い捨ての DB とサーバーが要る）。
