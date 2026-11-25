# 公開データの登録と取得（#229 A02）

評価に使う公開データの版・取得元・ライセンス・正解の出所・用途・分割を [evaluation/registry/datasets.json](../../evaluation/registry/datasets.json) に登録し、取得・変換・検証を `pnpm eval:datasets` で行う。原本も変換結果も Git に入れない。置き場所は `.ai/eval-data/` で、Git の対象外。

## コマンド

CI（ラベル `ci` の PR と手動実行）は、`evaluation/tests` の pytest を合成の模造データで実行する。データのダウンロードはしない。

```powershell
uv sync --project evaluation --frozen         # 初回だけ。Python 3.12 と固定版の依存（uv.lock）
pnpm eval:datasets                             # 全データ：取得 → 変換 → 検証（all）
pnpm eval:datasets verify                      # 変換済みのものを検査するだけ
pnpm eval:datasets all --dataset massive-ja-jp # 1件だけ（--dataset は繰り返せる）
pnpm eval:datasets all --offline               # ネットワークを使わず、キャッシュだけで再実行
pnpm eval:datasets all --dataset jawildtext-receipt-kie --full   # 全8 shard（3.7 GB）
pnpm eval:smoke --python                       # runner の試験と Python の試験（合成の模造データ）
```

位置引数（`all`・`fetch`・`convert`・`verify`・`list`）はオプションより前に書く。結果は実行ディレクトリの `datasets-report.json`（`lifepilot.eval.dataset-report/v1`）と `run.json` の `results` に入る。1件でも失敗すると終了コードは1になる。利用が許可されていないデータは `blocked` と報告し、取得しない（失敗には数えない）。

## 失敗の扱い

- 取得の失敗は種類つきで報告する：`refused`（401/403/429）、`unavailable`（通信・404 など）、`checksum`（ハッシュ不一致）、`offline`（キャッシュになく `--offline`）、`blocked`（利用不可）。失敗したデータは `real_data_evaluated: false` で、別のデータに置き換えない。
- 登録簿に sha256 があるファイルは、それと一致しなければ拒否する。ダウンロードしたものは `*.rejected` に退避する。
- 登録簿に sha256 がないファイル（HappyDB。ATUS も手で置く前はそうだった）は、最初に見たファイルのハッシュを `.ai/eval-data/raw/<id>/manifest.json` に仮に記録する（`provisional`）。変換に成功した時点で確定し（`first-successful-conversion`）、その後に違うファイルが来たら拒否する。黙って更新しない。仮の記録は、変換できなかった間違いのファイルを置き直せるように差し替えを認め、前のハッシュを `history` に残す。確定した記録を意図して変えるときは、その manifest の該当ファイルの項目を消してから置き直す。
- 変換や検証で例外が出たデータは、種類 `convert` / `verify` の失敗として報告し、ほかのデータの処理と報告は続ける。
- 変換できた記録が0件、または読めなかった行の割合が上限（既定1%、登録簿の `adapter.max_failure_ratio` で変えられる）を超えた変換は、`failure_count` をつけた成功ではなく失敗（`convert`）とする。仮の記録の確定は、この判定と（`all` では）検証が通ってから行う。
- 変換では、読めなかった行を `failures` に残す（捨てない）。LifePilot で表せないラベルは記録に残したうえで `unsupported_labels` に数える。

## 変換結果

`.ai/eval-data/converted/<id>/v<adapter版>/`

| ファイル | 内容 |
| --- | --- |
| `records.jsonl` | 変換したすべての記録（決まった順） |
| `sample.jsonl` | 固定サンプル（登録簿の `fixed_sample` の規則） |
| `manifest.json` | `lifepilot.eval.dataset-manifest/v1`：データの版・revision、adapter、記録の形式、ライセンス、用途、原本の sha256、件数（分割ごと）、対応不能ラベル、失敗、両 jsonl の sha256、`partial`（全体の一部だけを変換したか） |
| `images/` | JaWildText の画像（sha256 名） |

記録の形式は次の4つ。

| 形式 | データ | 中身 |
| --- | --- | --- |
| `lifepilot.eval.atus-day/v1` | ATUS | 1人1日（TUCASEID）。活動ごとの6桁コード、開始・終了、分。LifePilot の領域は第1層コードの粗い対応（対応なしは `null`） |
| `lifepilot.eval.receipt-gold/v1` | JaWildText receipt_kie | 公式の項目（店名、住所、レシート番号、日付、時刻、合計、税、明細）を公式の文字列のまま。空の値は `null`（不明）で、0 にしない。通貨は公式の項目にないので、`¥` などの記号は値の文字列の中にそのまま残し、`currency` は `null`（推測しない）。polygon は公式の形のまま。画像の場所は変換先からの相対パス（`images/<sha256>.<拡張子>`） |
| `lifepilot.eval.slot-gold/v1` | MASSIVE ja-JP | 発話、intent、slot（文字位置つき。位置は括弧の位置から対応づける）。評価する型は日時・数量に当たるもの（date、time、timeofday、change_amount）だけで、`lp_type` を持つ。その他の型は記録に残し、対応不能として数える |
| `lifepilot.eval.unlabelled-text/v1` | HappyDB | 文だけ。`gold` は常に `null` |

## 登録したデータ

| id | 種類 | 用途 | 正解の出所 | 分割 | 状態（2026-11-24） |
| --- | --- | --- | --- | --- | --- |
| `atus-2025` | 公開（米国の時間調査） | UI の fixture、半合成の日記（A03） | BLS の調査コード | TUCASEID 単位で 60/20/20（seed 229） | 下記 |
| `jawildtext-receipt-kie` | 公開（日本語の実レシート画像） | レシート IE の gold 評価（画像を推論に渡すのは Phase 4） | 人手の公式注釈 | 公式の `train` を評価用にそのまま使う | 下記 |
| `massive-ja-jp` | 公開（発話の slot） | 日時・数量などの代理評価。日記での性能とは書かない | 公式 annot_utt | 公式の train/validation/test | 下記 |
| `happydb` | 公開（英語の文） | 頑健性（gold なし） | なし | 作業者単位 | 対象外（本人の判断、2026-11-25）：ライセンスの記載がなく、英語で LifePilot の正解もないため。取得しない。登録は経緯として残す |

外部の推論へ送る可否は、取得の許可とは別に管理する（`external_inference`）。ATUS・JaWildText・MASSIVE は本人の承認（2026-11-25、#248）で `approved`、HappyDB は対象外なので `not-approved`。送るのは `--allow-external` を付けた実行だけ。

## 実行結果

2026-11-24、Windows 11、commit 26a605a（PR #234 の先頭）に A02 の作業ツリーを足した状態。取得は `pnpm eval:datasets`（run `20261124T014724Z-26a605a-6aa8`）。監査の修正後に `pnpm eval:datasets all --offline`（run `20261124T015511Z-26a605a-02dc`）で変換し直した。同じ入力から `--offline` で再実行すると、両方の jsonl の sha256 が一致する（修正の前と後のそれぞれで2回ずつ実行して確認）。

| id | 結果 | 件数 | 補足 |
| --- | --- | --- | --- |
| `atus-2025` | 成功（本人がブラウザーで取得したファイルを置き、`--offline` で変換。run `20261124T022624Z-9840e20-601f`。最初に置いた回答者ファイルの zip には、別の zip が誤って入っていた。BLS から取り直した5ファイルだけの zip で固定し直したが、中のデータは同じで、変換結果の sha256 も変わらない） | 6,146人日（dev 3,688 / validation 1,237 / test 1,221）、活動114,151件（1日平均18.6件）。固定サンプル200 | 自動取得は汎用の User-Agent を BLS が拒否する（HTTP 403。本人の判断で連絡先は送らない）ため、手で置く。2つの zip の sha256 は登録簿に固定した。解析の失敗0。LifePilot の領域がないコードは1,635件で、すべて `50xxxx`（覚えていない・回答拒否などのデータコード）。1日あたりの平均：睡眠9.09時間、余暇5.19、家事2.30、仕事2.25、食事1.17、移動0.99（合計24.0時間。BLS の公表値と同じ水準） |
| `jawildtext-receipt-kie` | 成功（`partial`：shard 0 の先頭50件） | 50件（明細169行） | 不明（`null`）の数：店の住所22、税5、レシート番号1、時刻1、店名・日付・合計0。全1,151件は `--full` で取得できる（未実施） |
| `jawildtext-receipt-kie`（全件、2026-11-24） | 成功（`--full`。キャッシュは別の場所 `.ai/eval-data-full`。run `20261124T093638Z-029826b-00fe` で取得、id を直したあと run `20261124T094525Z-029826b-53f6` で `--offline` の変換と検証） | 1,151件（明細3,579行）。変換の失敗0 | 公式の `image_id` が一意でない（3つの id がそれぞれ別の2枚のレシートを指す：3057、3145、3192）。その6件は id を `<image_id>:<ファイル名>` にし、公式の id を `official_image_id` に残す（manifest の `notes.duplicate_image_ids`）。固定サンプル50件には含まれないので、sample.jsonl の sha256 は部分取得のときと同じ（`b5aafe9f…`）。`verify` は id の重複を誤りとして検出する（直す前の変換は検証で失敗する）。重複の判定は変換した記録の中で行うので、2枚のうち1枚だけを含む部分の変換では、その1枚は公式の id のまま（先頭50件の固定サンプルでは起きない）。表の run の commit は 029826b と書かれているが、実行したのは作業ツリーのコードで、のちに 76a7290（id の修正）と 0b7971a（価格の印）として commit したもの。#240 のブランチの先頭でも同じ数になる |
| `massive-ja-jp` | 成功 | 16,521件（train 11,514 / validation 2,033 / test 2,974。各分割の先頭300件が固定サンプル） | 解析の失敗0。slot 16,052件のうち評価対象外 11,964件（多い順に place_name 1,573、event_name 1,414、person 1,213） |
| `happydb` | `blocked`（対象外） | — | 本人の判断で対象から外した（2026-11-25）。取得しない |

スコアの計算は A05 の `pnpm eval:ie`（[情報抽出の評価](ie.md#公開データ)）。

## 実データについて

- ATUS は日本人の連続した日記ではない。1件は1人の1日で、別の人の日をつないで一人の生活にしない。金額・在庫などは ATUS にないので、fixture で足すときは合成値として印をつける（A03）。
- MASSIVE は仮想アシスタントへの短い発話で、生活の記録ではない。代理の課題として別に集計する。
- 本人の生活を日本語で書いた日記の正解データはない。公開データと合成データで代わりにすることはできず、その不足は評価の限界として報告に残す。
