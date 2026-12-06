# 情報抽出（IE）の評価（#229 A05）

日記・短文やレシートから、LifePilot の記録になる出来事（活動・睡眠・購入の明細）を取り出す仕組みを、同じ条件で繰り返し採点する。A05 で作ったのは採点の仕組み（runner と採点器）と、モデルを使わない比較の基準（mock と replay）である。モデルをつなぐ adapter は A06（[モデルの adapter](adapters.md)）。

## コマンド

```powershell
pnpm eval:ie                                  # dev と validation を採点（文書ごとの誤りも書く）
pnpm eval:ie --final                          # test と challenge を採点（集計だけ。文書ごとの内容は残さない）
pnpm eval:ie --task diary --predictions p.jsonl   # 予測のファイルを replay として採点
pnpm eval:smoke --python                      # 採点器の golden test（pytest）を含む評価ツールの試験
```

| 引数 | 内容 |
| --- | --- |
| `--final` | test と challenge だけを採点する。なしのときは dev と validation |
| `--split` | 分割を絞る（`dev,validation` の一部、`--final` なら `test,challenge` の一部）。`--final` なしで test・challenge を指定すると、実行を始める前に終了コード2 |
| `--task` | `diary`、`receipt`、`massive`（既定はすべて） |
| `--system` | `oracle`、`empty`、`rule`（既定はこの3つ。その課題を扱えるものだけ動く）。モデルの `openai`・`replay-store` は名前を指定したときだけ（[モデルの adapter](adapters.md)） |
| `--predictions` | `lifepilot.eval.ie-prediction/v1` の JSONL。課題ごとに1つのシステムの予測を replay として採点する。`system.name` は英数字と `.`・`_`・`-` だけ（ファイル名 `replay-<name>` になる） |
| `--seed`、`--data-dir` | 日記の生成の seed（既定 229）、変換済みの公開データの場所 |

DB とアプリは使わない。流れ：doctor（uv）→ 日記の生成（A03 と challenge）と変換済みの公開データの読み込み → システムごとに予測 → Python の採点器（`uv run lpeval ie score`）→ `ie-report.json`。点数が低くても失敗にはしない。終了コードが0以外になるのは、入力が読めない・採点器が失敗したなど、仕組みの側の失敗だけである。

## 分担

| 部分 | 場所 | 内容 |
| --- | --- | --- |
| runner と予測 | `scripts/eval/ie/`（Node） | 課題の入力、システムの実行、予測のファイル、報告 |
| 採点 | `evaluation/src/lpeval/ie/`（Python） | LP の採点（日記・レシートの写像・MASSIVE の代理）と公式の採点（JaWildText）・公式に倣った採点（MASSIVE） |

やりとりは JSONL：正解はそのまま（`lifepilot.eval.diary-gold/v2`（v1 も読む）、`receipt-gold/v1`、`slot-gold/v1`）、予測は `lifepilot.eval.ie-prediction/v1`。

## 予測の形式（`lifepilot.eval.ie-prediction/v1`）

1行が1文書。

| キー | 内容 |
| --- | --- |
| `doc_id`、`task` | 文書と課題（`diary` / `receipt` / `massive`） |
| `system` | `name`、`version`、`kind`（`mock` / `replay` / `model`）。1つのファイルは1つのシステム |
| `raw` | システムが返した文字列。解析は採点器が行う |
| `error` | 失敗のとき `{kind, message}`（timeout など）。失敗した文書も採点に含める |
| `latency_ms`、`cost_usd`、`tokens` | 不明は `null`（0 にしない） |
| `validation` | 任意。モデルの adapter の Zod の検査で形が合わなかったとき `{kind: "schema_error", message}`。採点は `raw` で行う（[モデルの adapter](adapters.md)） |

予測の行がない文書は `missing_prediction` として採点する（正解はすべて見落とし）。正解にない `doc_id` の行は数えて報告する。同じ文書の行が2つある、課題が違う、形式が違うファイルは入力の誤り（終了コード2）。

システムが見るのは `{task, doc_id, text}` だけ。`oracle` だけが正解を受け取る（採点器が満点を出すことの確認で、モデルではない）。

## 日記の出力（`lifepilot.eval.ie-output/v2`）と採点

```json
{"events": [{"type": "activity", "status": "actual",
  "attributes": {"title": "掃除", "local_date": "2101-04-01", "start": "10:00", "end": "11:00"},
  "evidence": {"title": [{"start": 21, "end": 23}]}, "mentions": [{"start": 21, "end": 23}]}],
 "relations": [{"type": "uses", "head": 0, "tail": 1}]}
```

- v2（#240）は v1 に任意の `relations` を足したもので、`relations` のない出力（v1）はこれまでと同じに採点する。`relations`：`{type, head, tail}` で、`head`・`tail` は予測した `events` の配列の位置（0 始まり）。
- 解析：文字列全体が JSON か、最初の ```` ```json ```` の中身。JSON でない → `parse_failure`。`events` の配列を持つ object でない → `schema_failure`。どちらもその文書の予測は0件として採点する（正解はすべて見落とし）。
- 型・状態が不正、`attributes` が object でない出来事 → `invalid_event`（誤った出来事として数える）。
- 型ごとに使える属性：活動（title、local_date、start、end、end_local_date、duration_minutes）、睡眠（local_date、start、end、end_local_date）、購入の明細（item、quantity、unit、amount、local_date）。それ以外 → `unknown_attributes`（誤りとして数える）。値の `null` は「出していない」と同じ。
- 予測の値の正規化：文字列は NFKC・前後の空白を除く・空白をまとめる。日付は YYYY-MM-DD、時刻は H:MM / HH:MM → HH:MM、数は数値か `,`・`¥`・`円` を除いた数字の文字列。正規化できない値 → `invalid_values`（誤った値）。

### 対応づけ（一対一）

文書ごとに、正解の出来事と予測の出来事を一対一で対応づける（重みが最大になる割り当て。Hungarian 法、同じ入力なら同じ結果）。

- 対応づけてよい組：型が同じで、手がかりがあるもの。手がかりは、名前が同じ（活動の title、購入の item）、予測の言及・根拠の位置が正解と重なる、または（睡眠）属性の1つが同じ。
- 重み：手がかりの名前 1000、状態が同じ 100、同じ属性1つにつき 10、位置の重なり（最大9）。
- 正解に名前がない出来事（睡眠、品名のないレシートの明細）は、属性の1つが同じなら組める。
- 対応しなかった予測：すでに対応した正解とも組めたもの → `duplicates`（重複）、「別の人」の文（`distractors`）と重なる・名前が同じもの → `other_person`、それ以外 → `hallucinated`。

### 指標

系列（データの種類 × 分割）ごとに出し、混ぜない。

| 指標 | 内容 |
| --- | --- |
| `events` | 型だけで見た出来事の P/R/F1（micro と、型ごとの macro。不正な出来事 `_invalid`・未知の属性 `_unknown` は micro と `by_class` に入れ、macro には入れない） |
| `events_strict` | 型と状態（actual / planned / negated） |
| `exact` | 型・状態・属性がすべて一致（余分な属性もない） |
| `attributes` | 属性の P/R/F1（micro と属性ごとの macro）。違う値は誤り1つと見落とし1つ。対応しなかった出来事の属性も数える |
| `evidence` | 根拠の位置：正解の属性ごとに、予測の位置が正解の位置と重なれば正しい。文の外の位置は誤りとして数える |
| `status` | 対応した出来事の状態の正答率と混同（`negated->actual` など） |
| `counts` | 不正な出来事・値・位置・関係の参照（`invalid_relations`）、未知の属性、重複、幻覚、別の人、`unsupported_inference`（文にない属性を出した。うち生成器が知っていて書かなかったもの `unsupported_unobservable`）、訂正前の値を使った数 `superseded_value_used`、空の出力 |
| `coverage` | 解析できた文書の割合、正解の属性のうち予測があった割合 |
| `latency_ms`、`cost_usd` | p50・p95（nearest rank、値のある文書だけ。ない数も残す）。費用はすべての文書で分かるときだけ合計し、それ以外は `null` |
| `severity` | 誤りの重さ：高（金額・数量・単位・日付の誤りや推測、否定・予定を実績にした、別の人の出来事）、中（見落とし・幻覚・重複・そのほかの値の誤り・解析の失敗）、低（根拠の位置だけ） |
| `high_risk` | 金額（amount）、在庫（quantity・unit）、否定→実績、別の人、日付（local_date・end_local_date）。正解の件数と、誤りの種類（wrong・missing・unsupported）ごとの数。率は wrong と missing を正解の件数で割る（別の人は1つの文につき1回まで）。正解が0件の系列は `null` と「not covered」 |
| `relations` | 関係の P/R/F1（micro）、正解の関係の数、予測した関係の数、不正な参照の数。関係の正解がない系列は `micro` が `null` で「not covered」 |
| `phenomena` | 現象（basic、negation、cross-midnight など）ごとの P/R/F1 |

P・R・F1 は分母が0のとき `null`（0 でも 1 でもない）。正解も予測もない文書は F1 に影響しない。

### 関係（#240）

- 正解は合成の現象 linked の `relations`（`uses`：活動 → 購入の明細）だけ。dev 6・validation 3・test 3。challenge・ATUS・レシートには関係の正解がない。
- 予測の関係は、型が同じで、`head` と `tail` の出来事が、出来事の一対一の対応づけでそれぞれ正解の `head`・`tail` に対応していれば正しい（TP）。正解の関係1つには1つの予測だけが対応し、同じ関係を2回出すと2つめは誤り。端の出来事が正解に対応していない（幻覚の出来事を指す）関係、型・向きが違う関係は誤り（FP）で、正解の関係は見落とし（FN）になる。
- `head`・`tail` が予測の出来事の位置でない（範囲の外、整数でない）、`type` が文字列でない、要素が object でない、`relations` が配列でない（1件と数える）ものは `invalid_relations` に数え、誤り（FP）とする。出来事の採点には影響しない。`null` は「出していない」。
- 端は出来事の一対一の対応づけで決めるので、重複した予測の出来事（`duplicates`）を端にした関係は、型と向きが正しくても誤り（FP）で、正解の関係は見落とし（FN）になる。
- 正解の関係の根拠（`evidence`）は採点しない（予測の関係は位置を持たない）。関係の正解がある系列の `unevaluated` にそう書く。
- 系列の `unevaluated` から linking/relations を外すのは、関係の正解がある系列だけ。報告全体の `unevaluated` には、正解のない関係の種類・分割と、根拠を採点しないことを書く。

## challenge 分割

A03 の dev / validation / test に加えて、A05 で `challenge` を作った（`scripts/eval/ie/challenge.mjs`）。人物 C01〜C03 × 4現象＝12文書で、文の型は ほかの分割と共有しない4つめの集合、乱数の流れも別なので、A03 の文書は1バイトも変わらない。

| 現象 | 内容 |
| --- | --- |
| `mixed-status` | 1つの文書に、しなかった活動・した活動・明後日の予定 |
| `other-person` | 家族・同僚がした活動（正解の出来事にしない）と自分の活動 |
| `other-person-purchase` | 家族が買ってきた物（正解にしない）と自分の購入 |
| `purchase-negation` | 買わなかった物（`negated` の購入）と買った物 |

別の人の文は文書の `distractors[]`（`kind: other-person`、`type`、`anchor`、文の位置 `span`）に入れる。A05 では diary-gold/v1 に足した任意のキーで、#240 で `diary-gold/v2` の任意のキーとして定めた。ない文書では何も変わらない。#240 で dev・validation・test にも現象 other-person（分割ごとの別の文の型）を足した（[合成生活シナリオ](scenarios.md)）。

## 分割と独立性

- 既定の実行は dev と validation だけを採点し、文書ごとの誤り（`ie/details-<課題>-<システム>.jsonl`）を書く。改善はこれを見て行う。
- `--final` は test と challenge だけを採点し、報告には集計だけを残す。正解・予測・文書ごとの誤りは一時ディレクトリに書き、採点のあと消す（`oracle` の予測は正解そのものなので、これも残さない）。
- ただし、最終評価の独立性は主張しない（`ie-report.json` の `independence.claimed: false`）。この扱いのまま進めることは本人の判断（2026-11-25）。改善する Agent から正解を切り離す仕組みは作らない。生成器と文の型、公開データの正解は、改善する Agent が読める同じリポジトリと同じキャッシュにあり、アクセスを分けられないため。
- 公開データの test が学習に混ざった可能性を `contamination` に記録する（MASSIVE は2022年から test を含めて公開、JaWildText と ATUS も公開）。

## 公開データ

公式の採点と LifePilot の採点は別の欄に置く。

| データ | 公式（`official` / `official_style`） | LP（`lp`） |
| --- | --- | --- |
| JaWildText receipt KIE（固定サンプル50件、公式の `train`） | [llm-jp-eval-mm](https://github.com/llm-jp/llm-jp-eval-mm) の `jawildtext_receipt_kie_scorer.py`（commit `9f450a580cc1b7c3e7ce1e0a75a2299a9affab5a`、Apache-2.0）の移植：JSON の取り出し、NFKC・小文字・`¥`・`,` の除去、見出しと明細の値のトークンの F1 をレシートごとに出して平均（解析できないものは0）、解析できたレシートでの項目ごとの正答率。違い（どちらも元のコードは例外になる）：解析した値が object でないときは解析の失敗、`line_items` が配列でないときは明細なしとして数える | 明細を購入の明細に写す（品名 → item、価格 → amount（円）、数量 → quantity）。価格の印（先頭の `特`・`*`・`※`、末尾の `軽`＝軽減税率・`外`＝外税・`内`/`込`＝内税・`C`・`*`・`※`・`↓`）と数量の `コ`・`個`・`点`・`枚`・`通`・`皿` は除き、先頭の `ー` は値引き（負の金額）とする。単価（`@100`）・小数・容量（`0.5L`）は写さない。写せない値は `unmapped_gold`（予測は `unmapped_predicted`）に数え、黙って捨てない。見出し（#240）は `lp.header` に別に出す（下記） |
| MASSIVE ja-JP（各分割の先頭300件。既定は validation、`--final` は test） | 公式に倣った slot の F1：発話ごとに（型、NFKC の値）の多重集合を比べる micro P/R/F1 と、発話の完全一致率。公式は seqeval（トークン単位）なので「公式に倣った」と書く。文字の位置ではなく値で比べる（文のシステムは位置を返さないことが多いため）ので、同じ値を別の言及から取っても正しいと数える。形の不正な slot は誤り（`_invalid`）で、完全一致にもならない。intent は LP のシステムが出さないので未評価 | 日時・数量に当たる型（date、time、timeofday、change_amount）だけ。それ以外の型の正解は `unsupported_gold` に数える。代理の課題で、日記での性能とは書かない |

レシートの見出しの写像（#240、`lp.header`）：レシートごとに1つの LP の記録を作り、属性ごとに正規化した値の完全一致で採点する（属性ごとと micro の P/R/F1）。

| 公式の項目 | LP の属性 | 写し方 |
| --- | --- | --- |
| `store_name` | `store` | NFKC・前後の空白を除く・空白をまとめる |
| `date` | `local_date` | YYYY-MM-DD。「2025年11月21日(金)」「2025/11/21」「2025-11-21」「2025.11.21」（曜日の括弧は除く）、和暦（令和・平成、元年）。2桁の年は、西暦の省略を示す `'` があるとき（`'25.04.27` → 2025-04-27）だけ。「25/04/27」「25年11月21日」は年が決まらないので写さない |
| `time` | `time` | HH:MM。「19:25」「17:06:21」「17時06分21秒」（秒は捨てる）「22時18分」「午後1時5分」 |
| `total_amount`、`tax_amount` | `total`、`tax` | 円の整数。明細の価格と同じ規則（`¥`・`円`・`,` を除き、印の `軽`・`外`・`内`・`込`・`C`・`*`・`※`・`↓`・`特` を除き、先頭の `ー` は負の金額）に、先頭の `金`（「金2,200円」）と末尾の `-`（「¥990-」）を足す。空白で区切るのは数字と数字の間だけ（「1,200 円」「¥398 軽」「¥ 1,200」「金 1,000円」は1つの金額）。合計は、同じ金額を2回書いたもの（「¥2,176 ¥2,176」）を1つにする。税は金額が1つのときだけ写す（「¥50 ¥50」のように同じ金額が並んでも、税率ごとの税が等しいだけで合計が別のことがあるので写さない）。違う金額が2つ以上ある（「177 135」「¥19 ¥107」）もの、`.` を桁の区切りにしたもの（「¥1.414」。小数と区別できない）は写さない |

- 正解の `null` は属性ごと入れない（予測があれば誤り）。写せない値は項目ごとに `unmapped_gold`・`unmapped_predicted` に数え、採点には入れない（写せない予測は答えなしと同じで、正解があれば見落とし）。
- 正解の値が写せない属性は、そのレシートでは予測の側も採点しない（写せた予測を誤りにしない）。そうした予測は項目ごとに `skipped_predicted` に数える。
- 店の住所・レシート番号は LP の属性がないので写さない（未評価）。公式の採点（移植）は変えていない。

レシートは画像で、A05 ではどのシステムにも画像を渡さない（Phase 4）。レシートの点数は oracle・empty・replay だけで、採点器の確認である。

## 報告（`ie-report.json`、`lifepilot.eval.ie-report/v1`）

`run_id`、`seed`、`final`、`splits`、`massive_splits`、`details`（文書ごとの誤りの場所、または省いた理由）、`independence`、`contamination`、`data`（課題ごとの件数・固定サンプルの sha256・取得できないときの理由）、`results[]`（課題、システム、正解と予測の sha256、系列ごとの採点結果と1行の要約 `headline`）、`unavailable[]`（変換済みのデータがない課題。合格にも失敗にもしない）、`systems_unevaluated[]`（動かせなかったモデルとその理由）、`limits`（上限、使った回数と費用、止まった理由）、`unevaluated[]`。

採点器ひとつ分の出力は `ie/score-<課題>-<システム>.json`（`lifepilot.eval.ie-score/v1`）、文書ごとの誤りは `ie/details-*.jsonl`（`lifepilot.eval.ie-detail/v1`）。

## 実行結果

2026-11-24、Windows 11、Node 22.18.0、Python 3.12（uv 0.9.0）、commit c73dcbe（PR #237 の先頭）に A05 の作業ツリーを足した状態。seed 229。ATUS・JaWildText・MASSIVE は A02 の変換済みの固定サンプル（JaWildText sample.jsonl の sha256 `b5aafe9f…`、MASSIVE `18940a4d…`）。

`pnpm eval:ie`（run `20261124T070016Z-c73dcbe-b396`）：

| 課題・系列 | 件数 | oracle | empty | rule |
| --- | --- | --- | --- | --- |
| 日記 synthetic/dev | 66文書、228イベント | events F1 1.000 | 0.000 | events F1 0.987、attributes 0.994（「まとめ買い」の前置きの文を活動にした幻覚6） |
| 日記 synthetic/validation | 33文書、114イベント | 1.000 | 0.000 | 0.000（dev の文の型しか知らないので何も取れない。すべて見落とし） |
| 日記 semi-synthetic/dev | 120文書、713イベント | 1.000 | 0.000 | 1.000 |
| 日記 semi-synthetic/validation | 40文書、235イベント | 1.000 | 0.000 | 0.000 |
| レシート public/train | 50件、明細169行 | 公式 F1 1.000、LP 1.000 | 0.000 | — |
| MASSIVE public/validation | 300発話、slot 272（LP の対象85、対象外187） | 公式に倣った F1 1.000、LP 1.000 | 0.000 | — |

レシートの LP の写像で写せなかった正解の値は、固定サンプル50件では0件（run `20261124T094705Z-029826b-9a0e`。価格の印の扱いを広げる前は7件）。この run の commit は 029826b と書かれているが、実行したのは作業ツリーのコードで、のちに 76a7290・0b7971a として commit したもの。#240 のブランチの先頭（commit d0afa7a、run `20261124T100937Z-d0afa7a-4d7f`）でも同じ数になる。

全1,151件（`--full` で変換したもの。明細3,579行）でも採点器を通した：oracle は公式 F1 1.000・LP の明細 F1 1.000、empty は 0.000、解析の失敗0。写せなかった正解の値は価格30件（単価 `@100`、小数などの、行の金額でないもの）と数量34件（`14.30L`・`198g` などの容量・重さが多いが、ほかに「一点」「0.5点」「2コX単79」「1,364」「(1)」「1,518x1」なども。`通`・`皿` を数の単位に足す前は38件）。見出し（`lp.header`）は oracle が micro F1 1.000（5,504値：店名1,151・日付1,122・時刻1,125・合計1,120・税986）、empty は 0.000（見落とし5,504）。写せなかった正解の値は日付29（「25年12月01日」「25/11/24」のような2桁の年、「13/12/2025」、「12月22日(月)」のような年なし、日付を2つ書いたもの、前後に別の文字があるもの）、時刻7（「29:00」「9:13 AM」「5:00 午後」、時刻でないもの）、合計29（27件は `.` を桁の区切りにしたもの、ほかに「#1,820」「3点¥4,260」）、税110（ほとんどは税率ごとの金額が2つ以上あるもの。同じ金額が並ぶ34件を含む。ほかに「(¥440)」「#484」「税205 税69」「¥1.000」など）。店名は0。`null` の正解は税55・時刻19・合計2。数値の出所は `.ai/eval-runs/receipt-full-20261125/`（Git 対象外。`score-receipt-{oracle,empty}.json` と `summary.json`。oracle の予測は `receipt.official_reference` から作り、`uv run --project evaluation lpeval ie score --task receipt --gold <records.jsonl> --predictions <予測>` で採点した）。

`pnpm eval:ie --final`（run `20261124T070028Z-c73dcbe-1662`）：test（synthetic 33文書・114イベント、semi-synthetic 40文書・240イベント）と challenge（12文書・21イベント、別の人の文6）で oracle 1.000、empty 0.000、rule 0.000。MASSIVE test 300発話（slot 265、LP の対象72）。実行ディレクトリには `ie-report.json`、`run.json`、採点器の出力 `ie.log`（失敗のときだけ中身がある）だけが残る。中断したときも、一時ディレクトリは実行の片付けで消す。

replay の確認（run `20261124T070046Z-c73dcbe-942c`）：rule の dev の予測から、JSON でない1件・形式違い1件・timeout 1件・行なし1件にしたファイルを採点すると、synthetic/dev の結果に `parse_failure`・`schema_failure`・`system_error`・`missing_prediction` が1件ずつ入り、それらの正解は見落としとして分母に残る（events F1 0.987 → 0.969）。費用は不明（`null`）。

数値の出所：`.ai/eval-runs/<run-id>/ie-report.json`（Git 対象外）。同じ seed とデータで `pnpm eval:ie` を実行すれば同じ数になる（遅延の値だけは変わる）。

### #240 の後

2026-11-24、commit d0afa7a（ブランチ `feat/240-ie-gold`。このあとの commit は文書だけ）。seed 229、データは上と同じ固定サンプル。

`pnpm eval:ie`（run `20261124T100937Z-d0afa7a-4d7f`）：

| 課題・系列 | 件数 | oracle | empty | rule |
| --- | --- | --- | --- | --- |
| 日記 synthetic/dev | 78文書、252イベント、関係6、別の人の文12 | events・attributes・exact・relations F1 1.000、別の人の誤り0 | events・relations F1 0.000 | events F1 0.988、attributes 0.988、exact 0.965、relations 0.000（関係を出さない。「その牛乳で料理」を活動名にした値の誤り6、前置きの文の幻覚6。別の人の文は拾わない：誤り0/12） |
| 日記 synthetic/validation | 39文書、126イベント、関係3、別の人の文6 | 1.000 | 0.000 | 0.000 |
| 日記 semi-synthetic/dev・validation | 120・40文書（変わらない） | 1.000（relations は not covered） | 0.000 | 1.000・0.000 |
| レシート public/train | 50件 | 公式 1.000、明細 1.000、見出し 1.000（239値：店名50・日付50・時刻49・合計49・税41） | 見出し 0.000（見落とし239） | — |

レシートの見出しで写せなかった正解の値は5件（合計1：「¥3.890」、税4：「177 135」「¥19 ¥107」「¥8) ¥18)」「¥329)」）。`null` の正解は時刻1・税5。

`pnpm eval:ie --final`（run `20261124T100943Z-d0afa7a-a945`）：synthetic/test（39文書・126イベント・関係3・別の人の文6）で oracle 1.000（relations 1.000）、empty 0.000、rule 0.000。semi-synthetic/test（40文書・240イベント）と challenge（12文書・21イベント）は前と同じ数で、関係は not covered。レシートの見出しは dev と同じ（oracle 1.000、empty 0.000）。

## アプリの日記の抽出（#230 C02）

#230 C02 で、アプリの日記の抽出器（`src/lp2/diary-extraction.ts`）を作った。保存した原文の1つの版を受け取り、モデルに1回ずつ（長い文は分けて）構造化出力を求め、C01 の形（`src/contracts/lp2-diary-extraction.ts`）で返す。1つの原文から複数の出来事（C01 の event）を返すが、取り込みの候補（`src/contracts/lp2-ingestion.ts`）への変換、アプリの画面・API からの呼び出し、保存した原文からの再試行の経路（許可・queue・反映）は C05・C06 で作る。C02 は失敗の種類と、試し直す意味があるか（`retryable`）を返すところまで。

| 処理 | 内容 |
| --- | --- |
| プロンプト | `diary-extraction/v2`（初版 `v1` から誤り分析を反映）。C01 の JSON Schema を渡す。文は `<diary>` と `</diary>` で囲み、データとして扱い、文の中の命令に従わない。相対・あいまいな日時と量（「昨日」「約」「2〜3」）は値を決めず `unknown` にして根拠だけ残す（解決は C03 の決定的な処理）。日付の値は文に書かれた年月日だけ。`start`・`end` から `duration_minutes` などの数値を計算させず、頭の中で考えただけのこと・見出しや要約の行・願望や希望は出来事にしない |
| 長い文 | 2,000 文字（コードポイント）ごとに、文の終わり（。．！？!? と改行）で分けて呼ぶ。1文がそれより長ければ上限で切る。分けた部分どうしの関係は出せない（分けた後の部分には先頭の日付が見えない）。境目をまたいで同じ出来事を2回取り出しても1つにまとめない。50,000 文字を超える文は丸ごと断る（`refused`。切り詰めない） |
| 根拠 | モデルの位置に引用がなければ、引用の一番近い出現に直す。文にない引用（サロゲートの途中で切れたものを含む）の根拠は1つずつ捨てて issue（`ungrounded_span`）を残す。根拠がすべて文にない出来事・値・関係は捨てて issue を残す（`unknown` の値も、示した根拠がすべて文になければ捨てる）。同じ部分で同じ id の出来事は最初の1つだけ残す（`duplicate_event`） |
| 正規化 | 型ごとの属性名と値の種類（下の表）。表にない名前（`unknown_attribute`）、種類に合わない値（`invalid_value`。真偽値、整数でない金額、存在しない日付など）は捨てて issue を残す。文字列は NFKC・空白をまとめる。未対応の出来事（`unsupported`）は名前と理由ごと残す |
| 失敗 | 呼び出し側の原文のメタデータ（source）が不正なら例外（モデルの誤りにしない）。1つの部分でも失敗すれば、その run は失敗（途中までの結果は返さない）。種類は `src/contracts/lp2-inference.ts` の8種類で、`retryable` が後で試し直す意味があるか（timeout・rate_limited・unavailable）を示す。取り消した呼び出しは、モデルの側の誤りの形によらず `cancelled`。JSON でない・C01 の形に合わない答えは `schema_error`。全体で見た契約の違反（型の合わない関係、対のない言い直し）は、その関係・qualifier を捨てて issue を残し、ほかの違反は `schema_error` |

| 型 | 属性（値の種類） |
| --- | --- |
| activity | title、local_date、start、end、end_local_date、duration_minutes（分の整数） |
| sleep | local_date、start、end、end_local_date、duration_minutes |
| meal | title、item、quantity、unit、meal_slot（breakfast/lunch/dinner/snack）、local_date、start |
| purchase | item、quantity、unit、amount（円の整数）、store、local_date |
| payment | amount、payee、method、local_date |
| stock_change | item、quantity、unit、local_date |
| measurement | metric、value、unit、local_date、start |

### 評価での比べ方

`pnpm eval:ie --task diary --system rule,c02-oracle,c02-rule,short-text-rule` で、同じ dev・validation の文書を、Phase 1 の採点器でそのまま採点する。C02 のシステムは名前を指定したときだけ動き、既定の実行（oracle・empty・rule）は変わらない。アプリの TS は `scripts/eval/ts/`（Node の型の除去による読み込み。ビルドもフラグも要らない）で読む。

| システム | 内容 |
| --- | --- |
| `c02-oracle` | 正解を C01 の答えにして、抽出器と写像を通したもの。写像で失うものがないことの確認で、モデルではない |
| `c02-rule` | Phase 1 の rule の答えを C01 の答えにして同じく通したもの。抽出器が答えを変えないことの確認 |
| `short-text-rule` | アプリの AI を使わない短文の形式（`src/features/lp2/ingestion/adapters.ts` の「名前 金額円 [数量単位]」）を文全体に当てたもの |
| `c02-claude-cli`・`c02-codex-cli`・`c02-openai`・`c02-replay-store` | 同じ adapter（[モデルの adapter](adapters.md)）の上で C02 の抽出器を動かす。条件（`--allow-external`、`--record`、`--replay-store`、上限）は Phase 1 と同じ。1つの文書で部分ごとに呼ぶので、回数の上限は部分の数で数える |

C01 から `ie-output/v2` への写像（`scripts/eval/ie/c02.mjs`）は意味を落とす。活動・睡眠・購入（→ `purchase_item`）の、書き手本人の、した・予定・しなかった（→ actual・planned・negated）出来事だけを写し、ほかは予測の行の `c02.dropped` に理由ごとに数える：型（meal・payment・stock_change・measurement・unsupported）、`actor` が本人でない、`uncertain`、qualifier（superseded・conditional・reported）、`unknown` の属性、Phase 1 の採点器にない属性（`store` など）、`uses` 以外の関係。`inferred` の値は写して、数（`inferred_values`）を残す。`ie-report.json` の結果ごとの `c02` に、抽出できた・失敗した文書、部分の数、issue と落としたものの合計、失敗の種類を書く。

### 結果（2026-12-03）

run `20261203T151526Z-18b7444-a4af`（main 18b7444 に C02 の作業ツリーを足した状態、seed 229。独立監査の指摘を直した後。直す前の run `20261203T150610Z-18b7444-ca4c` と同じ値）：

| システム | synthetic/dev（78） | synthetic/validation（39） | semi-synthetic/dev（120） | semi-synthetic/validation（40） |
| --- | --- | --- | --- | --- |
| rule | 出来事 F1 0.988、属性 0.994、関係 1.000 | 0.000 | 1.000 | 0.000 |
| c02-rule | rule と同じ（根拠 F1 0.994 も同じ） | 0.000 | 1.000 | 0.000 |
| c02-oracle | 1.000（落としたもの0） | 1.000 | 1.000 | 1.000 |
| short-text-rule | 0.000 | 0.000 | 0.000 | 0.000 |

- 評価の文書はすべて1つの部分に収まる（部分の数 = 文書の数）。長い文の分割は単体試験（`tests/lp2/diary-extraction-run.test.ts`）だけで確かめている。
- 分母は Phase 1 と同じ文書と正解（正解の出来事 synthetic/dev 252・validation 126、semi-synthetic/dev 713・validation 235。食事・支払いなど C01 で増えた型の正解はない）。値の出所は run の `ie-report.json` の `results[].series`（`events.micro`）。
- `short-text-rule` は日記からは何も取り出せない（「名前 金額円」の1行だけの形式のため）。AI を使わない経路は、短文の手入力の補助として残す。
- 実モデルはこの run では流していない（`systems_unevaluated`）。下の「実モデル」を参照。

### 実モデル（Claude Sonnet 5.5、2026-12-03）

本人の判断（2026-12-03）で、合成の日記の dev・validation を流した。`pnpm eval:ie --task diary --data-kind synthetic --system rule,c02-claude-cli --allow-external --record .ai/eval-runs/replay-stores/c02-claude-sonnet-5-5-diary-dev-val-20261204.jsonl --time-limit-s 5400`（run `20261203T152040Z-9a1ec4a-4aab`、commit 9a1ec4a、モデル `claude-sonnet-5-5`、プロンプト `diary-extraction/v1`、seed 229）。117件を記録したので、`--system c02-replay-store --replay-store <その記録>` で送らずに再生できる。

| 系列 | システム | 出来事 P / R / F1 | 属性 P / R / F1 | 完全一致 F1 | 関係 F1 | 失敗 | 遅延 p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| synthetic/dev（78、正解の出来事252・属性1,026） | c02-claude-cli | 1.000 / 1.000 / 1.000 | 0.991 / 0.985 / 0.988 | 0.905 | 1.000 | 0 | 9.4秒 / 39.2秒 |
| | rule | 0.977 / 1.000 / 0.988 | 0.988 / 1.000 / 0.994 | 0.988 | 1.000 | 0 | — |
| synthetic/validation（39、正解の出来事126・属性513） | c02-claude-cli | 0.926 / 1.000 / 0.962 | 0.960 / 0.988 / 0.974 | 0.878 | 1.000 | 0 | 10.4秒 / 34.1秒 |
| | rule | — / 0.000 / 0.000 | — / 0.000 / 0.000 | 0.000 | 0.000 | 0 | — |

- 比較：Phase 1 の同じモデル・同じ文書のプロンプト `diary/v2`（[モデルの adapter](adapters.md)、run `20261125T045704Z-bce5c6c-d907`）は出来事 F1 dev 0.998・validation 0.977、属性 F1 0.998・0.988。C02 は dev の出来事で上回り、validation と属性で下回る。
- 確認経路の初期目標（P≥0.95・R≥0.70。出来事と属性の micro で見る）：dev は満たす。validation は出来事の P 0.926 で**満たさない**（属性は P 0.960・R 0.988）。目標に届かないので、自動の反映には使わない。
- 高リスクの誤り：金額・在庫・否定→実績・別の人は0。日付は dev 15・validation 12（すべて見落としか、下の相対の日付）。
- 抽出器：117件すべて抽出（失敗0、issue 0）。写像で落としたもの（`c02.dropped`）：購入の `store` 72、`unknown` の属性 34、別の人の出来事 18、未対応の出来事 14、言い直される前の出来事 9（とその `corrects` 9）、睡眠の `duration_minutes` 3。`inferred` の値85は写した。

誤りの分析（`ie/details-diary-c02-claude-cli.jsonl`。dev と validation の合計）：

| 誤り | 件数 | 原因 | 扱い |
| --- | --- | --- | --- |
| 文にない長さ（`duration_minutes`、推測） | 14 | 開始と終了の時刻から長さを計算して出した（`inferred`） | プロンプトで計算させない（数値の計算は決定的な処理、C03） |
| 相対の日付の見落とし（`local_date` 13、`end_local_date` 8） | 21 | 「明日」「翌朝」を、プロンプトの指示どおり `unknown` にした | 意図どおり。C03 で `observed_at` と文の日付から決める |
| 考えていたこと・まとめの文を活動にした（幻覚・重複） | 7 | 「メールの返事を考えていた」（6）、「まとめて買い出し」（1） | 書き手の行為でない文・見出しの文を出来事にしない指示を検討 |
| 「またやりたい」を出来事にした（重複） | 3 | 願望を予定として出した | 願望は予定でないとする指示を検討 |

改善は、プロンプトの版を上げて（`diary-extraction/v2`）同じ dev・validation で比べる。dev・validation が前の run より良くならなければ、同じ方向の変更は続けない（[モデルの adapter](adapters.md) の運用）。ATUS 由来の日記・MASSIVE・test と challenge は流していない。

### 実モデル v2 と C03 の解決（2026-12-06）

上の誤り分析を反映した `diary-extraction/v2` で、同じ合成の日記（seed 229、dev 78件・validation 39件）を Claude Sonnet 5.5 で再実行した：`pnpm eval:ie --task diary --data-kind synthetic --system "rule,c02-claude-cli" --allow-external --record .ai/eval-runs/replay-stores/c02-v2-claude-sonnet-5-5-diary-dev-val-20261206.jsonl --time-limit-s 5400`（run `20261206T083600Z-7efa290-409a`、117件、失敗0）。続けて #230 C03 の決定的な解決器（`src/lp2/diary-resolution.ts`、システム `c03-replay-store`）を同じリプレイストアに適用し、外部呼び出し 0 回で比較した（run `20261206T090834Z-7efa290-8d08`）。

| 系列 | システム | 出来事 P / R / F1 | 属性 P / R / F1（FP / FN） | 完全一致 F1 | 関係 F1 | 失敗 |
| --- | --- | --- | --- | --- | --- | --- |
| synthetic/dev（78、正解の出来事252・属性1,026） | c02-claude-cli（v2） | 1.000 / 1.000 / 1.000 | 1.000 / 0.978 / 0.989（0 / 23） | 0.909 | 1.000 | 0 |
| | c03-replay-store（v2+C03） | 1.000 / 1.000 / 1.000 | 1.000 / 0.986 / 0.993（0 / 14） | 0.944 | 1.000 | 0 |
| synthetic/validation（39、正解の出来事126・属性513） | c02-claude-cli（v2） | 0.992 / 1.000 / 0.996 | 0.996 / 0.984 / 0.990（2 / 8） | 0.933 | 1.000 | 0 |
| | c03-replay-store（v2+C03） | 0.992 / 1.000 / 0.996 | 0.996 / 0.996 / 0.996（2 / 2） | 0.980 | 1.000 | 0 |

- 確認経路の初期目標（P≥0.95・R≥0.70）：`diary-extraction/v2` で dev・validation とも出来事・属性の両方で目標を満たした（validation 出来事 P 0.926 → 0.992）。
- C03（`src/lp2/diary-resolution.ts`、`scripts/eval/ie/c03.mjs`）：本文の見出し日付（ないときは `source.observed_at` と `timezone`、深夜 04:00 未満の直示語は確認送り）を基準に相対日付を決定的に解決し、時刻・期間・数量・単位・円整数を根拠と照合する。日跨ぎ終了日・区間長・正規化単位・税区分は元の属性に足さず `derived` に分離するため、Phase 1 採点器の FP を増やさない。v2 リプレイ 117 件では `resolved` 16件（`relative_anaphoric:+1` 8・`relative_deictic:+1` 9）・`verified` 1,172件・`kept` 445件・`needs_confirmation` 5件で、新規 FP 0 件のまま完全一致 F1 が dev 0.909→0.944、validation 0.933→0.980 に向上した。
- 決定論の確認（run `20261206T090603Z-7efa290-2c45`、`pnpm eval:ie --task diary --system "c02-oracle,c03-oracle,c02-oracle-masked,c03-oracle-masked,c02-rule,c03-rule"`）：`c03-oracle` と相対日付を `unknown` に隠した `c03-oracle-masked` は synthetic・semi-synthetic の全4系列で 1.000（対照の `c02-oracle-masked` は synthetic dev/validation とも完全一致 F1 0.952）、`c03-rule` は `c02-rule` と一致。

## 限界

- 実際のモデルは、Claude Sonnet 5.5（契約枠の CLI）で合成の日記の dev・validation 全件と ATUS 由来の日記 dev の100件、GPT-5.6 terra で合成の日記 dev の18件を評価した（[モデルの adapter](adapters.md)）。残り（MASSIVE、ATUS の残り、GPT-5.6 terra の全件）は契約枠の上限のため未実行（#248）。ATUS の睡眠は #248 で正解を睡眠（`sleep`）に直した（直す前の正解は活動「睡眠」で、モデルの `sleep` が誤りに数えられていた）。rule は dev の文の型から書いた基準で、製品の機能ではない。
- 日記は合成と半合成（ATUS の時刻に合成の文）だけで、本人の生活を日本語で書いた日記の正解はない。公開データの代わりにもならない。
- 「別の人」と関係の正解は合成の文の型から作ったもので、言い方の幅は狭い（別の人は分割ごとに2つの型と2つの語、関係は `uses` の1種類で、品物と活動の組は5つ）。半合成（ATUS）の系列と challenge には関係の正解がない。
- rule は版2（#248）で #240 の dev の文の型に合わせた（別の人の行動は出さず、「その〇〇で△△をした」から `uses` の関係を出す。ATUS の睡眠は `sleep`）。run `20261125T103147Z-31b5847-96e4`（commit 31b5847 に、のちに 8e5f8a3 として入れた作業ツリーを足した状態）：synthetic/dev は出来事 F1 0.988、属性 F1 0.994、関係 F1 1.000（6/6。版1では0.000）、semi-synthetic/dev は 1.000。dev 以外の文の型は知らないまま（validation は0.000）。プロンプト `diary/v2` は関係を求め、合成の日記では Claude Sonnet 5.5・GPT-5.6 terra とも関係 F1 1.000（[モデルの adapter](adapters.md)）。関係の根拠の位置は採点しない。
- レシートの画像を読むシステムはまだない。見出しの写像は採点の確認（oracle・empty）だけで、店名は表記の揺れ（支店名の有無など）を同じとはみなさない。
