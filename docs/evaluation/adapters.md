# モデルの adapter（#229 A06）

IE の評価（[情報抽出の評価](ie.md)）で、モデルに文を渡して答えをもらう部分の約束である。A06 では、約束（型・失敗の種類・上限）と、mock・replay・OpenAI 互換の接続先の3つの adapter を作った。既定では何も外部に送らない。実際のモデルでの評価はまだしていない（承認された接続先がない）。

## コマンド

```powershell
pnpm eval:ie --system openai --task diary                       # 設定がなければ「未評価」と記録して終わる（失敗にしない）
pnpm eval:ie --system openai --record store.jsonl               # 呼び出しの結果を replay 用に記録する
pnpm eval:ie --system replay-store --replay-store store.jsonl   # 記録から再生する（何も送らない）
pnpm eval:ie --system openai --max-requests 100 --max-cost-usd 1 --time-limit-s 600
```

| 引数 | 内容 |
| --- | --- |
| `--system openai` | OpenAI 互換の接続先（chat completions、JSON の応答）。設定は下の環境変数 |
| `--system replay-store`、`--replay-store` | `--record` で書いた記録から答えを返す（報告では `kind: replay`。上限の対象にしない） |
| `--record` | 成功した呼び出しを `lifepilot.eval.replay/v1` の JSONL に書く。すでにあるファイルには書かない（終了コード2）。`--system openai` が設定済みでなければ使えない（設定がないと、未評価として記録するのではなく終了コード2）。実行が失敗・中断しても、それまでの記録は片付けのときに書く |
| `--allow-external` | この端末の外（ループバック以外）の接続先に送ることを許す。なければ拒否（`refused`） |
| `--max-requests`、`--max-cost-usd`、`--time-limit-s` | 実行の上限。超えたら残りの文書は `cancelled` の失敗として採点する（分母に残る）。回数は実際の呼び出し（再試行を含み、送る前の拒否を含まない）。費用の上限は価格の設定が必要（なければ終了コード2）で、費用の分からない呼び出し（時間切れ・通信の失敗・token のない答え）が1つでもあればそこで止める。HTTP の誤りの応答（429・5xx・4xx）は費用0として数える |

環境変数（評価専用。値は記録しない）：`LIFEPILOT_EVAL_OPENAI_BASE_URL`、`LIFEPILOT_EVAL_OPENAI_MODEL`、`LIFEPILOT_EVAL_OPENAI_API_KEY`（必要な接続先だけ）、`LIFEPILOT_EVAL_PRICE_INPUT_PER_MTOK`・`LIFEPILOT_EVAL_PRICE_OUTPUT_PER_MTOK`（100万 token あたりの USD。なければ費用は `null`）。

## 約束（`scripts/eval/adapters/contract.mjs`）

adapter は `{descriptor, call(request, {signal}) -> {raw, tokens}}`。

| descriptor のキー | 内容 |
| --- | --- |
| `id`、`version`、`model` | adapter と版、モデル名（mock・replay は `null` または記録したもの） |
| `modalities` | `text` / `image` / `audio`。A06 の adapter は `text` だけ（レシートの画像は Phase 4） |
| `output_schema` | 構造化出力の形（`lifepilot.eval.ie-output/v2`、`lifepilot.eval.slot-output/v1`）。v2（#240）は v1 に任意の `relations`（`[{type, head, tail}]`、`head`・`tail` は `events` の位置）を足したもの。v1 も検査できる形として残す |
| `timeout_ms`、`retries` | 1回の待ち時間と再試行の回数 |
| `cost` | 100万 token あたりの価格。不明は `null`（費用も `null`。0 にしない） |
| `destination` | `none`（送らない）/ `loopback`（この端末）/ `external` |

`invoke` が守ること：

- 待ち時間を過ぎたら `timeout`、呼び出し側の取消は `cancelled`。
- 再試行は `rate_limited` と `unavailable` だけ。間隔は 1、2、4秒…（`Retry-After` があればそれ、どちらも最大30秒）。拒否や形式の誤りは再試行しない。待っている間の取消はすぐに効く。アプリの側の `retryableInferenceErrors` は `timeout` も含む（あとで人が試し直してよい、という意味で、1回の呼び出しの中では繰り返さない）。
- 要求の期限（`deadline`）より後に届いた答えは `stale` として捨てる。
- 答えは JSON にして Zod で形を確かめる。合わなければ `schema_error`（token と費用も残す）。IE の評価では、その答えも文字列のまま採点器に渡し（形の正しい出来事は対応づけられる）、予測の行に `validation: {kind: "schema_error"}` を付けて、結果ごとの数 `contract_validation_failures` に数える。知らない出力の形の名前は誤り（例外）。

失敗の種類：`unconfigured`（設定なし）、`refused`（拒否：認証、外部送信の不許可、モデルの拒否）、`timeout`、`schema_error`、`rate_limited`、`cancelled`、`stale`、`unavailable`（通信の失敗、5xx）。アプリの側の同じ一覧と画面の文言は `src/contracts/lp2-inference.ts`（試験で2つの一覧が同じことを確かめる）。Phase 1 では、アプリの API や画面からモデルを呼ぶ処理はまだない。

## adapter

| adapter | 内容 |
| --- | --- |
| mock | 決まった関数の答え。何も送らない |
| replay | 記録（`lifepilot.eval.replay/v1`）から答える。何も送らない。記録の鍵は、adapter の id・版・モデル・課題・プロンプトの版、プロンプトの本文と出力の形の sha256、入力の sha256（プロンプトを書き換えれば、版を上げ忘れても古い答えは返さない）。記録には答えの sha256 も持つ。記録がない → `unavailable`、記録した adapter の版がいまの版と違う、または答えの書き換え → `stale` |
| OpenAI 互換 | 設定がなければ `unconfigured`（実行は「未評価」として記録）。ループバック以外の接続先は `--allow-external` が必要。さらに、登録簿で外部の推論が未承認のデータ（ATUS・JaWildText・MASSIVE。`external_inference: not-approved`）は、外部の接続先には送らない（`refused`）。外部に送れるのは生成した合成の日記だけ。HTTP 401・403 → `refused`、404 → `unconfigured`（接続先やモデル名の誤り）、429 → `rate_limited`、408 → `timeout`、5xx・通信の失敗 → `unavailable`、ほかの 4xx（要求を受け付けない）→ `refused`、モデルの拒否（`refusal`、`content_filter`）→ `refused`。転送（3xx）はたどらず `refused`（この端末の接続先がデータを外へ転送しないように。転送する代理サーバーを置くのは運用者の責任） |

プロンプト（`scripts/eval/adapters/prompts.mjs`）は課題ごとに版（`diary/v2`、`massive/v1`）を持ち、その版は replay の鍵に入る。`diary/v2`（#240）は ie-output/v2 を求め、関係（`{type: "uses", head, tail}`、出来事の位置）を出すことと、書き手以外の人がしたこと・買ったことは出来事にしないことを書いた。`diary/v1` で記録した replay は、版が違うので使われない。プロンプトには、正解も、分割ごとの言い回しも入れない。モデルには `{task, doc_id, text}` から作った文だけを渡し、正解は渡さない（試験で確かめる）。

## 資格情報と記録

- 読むのは `LIFEPILOT_EVAL_*` だけ。`OPENAI_API_KEY` や本番の `LIFEPILOT_*` は読まない。
- runner の子プロセス（アプリのサーバー、採点器）には `LIFEPILOT_EVAL_*` を渡さない（`isolatedEnv`、試験あり）。
- 記録に残すのは adapter・版・失敗の種類・時間・token・費用だけ。プロンプト、答えの本文、鍵はログに書かない。答えの本文は予測のファイル（`ie/predictions-*.jsonl`）と、`--record` を指定したときの記録にだけ残る。

## 改善する Agent の運用

- 比べる実行は同じ条件にする：seed、データの版（固定サンプルの sha256）、プロンプトの版、adapter の版とモデル。どれも `ie-report.json` と予測のファイルに残る。
- 時間・費用・回数の上限（`--time-limit-s`・`--max-cost-usd`・`--max-requests`）を決めてから実行する。報告の `limits` に上限・使った回数と費用（分からなければ `null`）・止まった理由が残る。
- runner は、実際の承認されたモデルと、同じ接続先に置いた代役を区別できない。モデルが動いた実行でも、実モデルの baseline を済んだとは書かず、動いたシステム（接続先の種類・モデル名）を `unevaluated` に並べる。baseline と認めるかは本人が決める。
- 改善しなければ止める：dev・validation の点が前の実行より良くならなければ、同じ方向の変更を続けない。この判断は Phase 1 では自動化していない（運用の規則）。
- test・challenge（`--final`）は最後に1回だけ使う。独立性は主張しない（[情報抽出の評価](ie.md#分割と独立性)）。

## 既存の AI 相談（#103・#182）との関係

既存の AI 相談（AI Context と PC の Codex worker）は変えていない。用途（food_planning など5つ）、送り先、許可の期間（31日まで）、相談の寿命（30分）、外部の相談は直近24時間で5回まで、lease と試行回数は、そのまま残っている。評価の呼び出しは worker を通らず、その上限も外していない。

将来 worker を adapter として使うときのために、worker の結果を失敗の種類に対応づける関数（`fromWorkerFailure`）だけを用意した：

| worker | 種類 |
| --- | --- |
| `no_answer` | `timeout` |
| `invalid_answer` | `schema_error` |
| `tool_use` | `refused` |
| `codex_error` | `unavailable` |
| 停止 `revision_conflict` | `stale` |
| 停止 `source_stopped` | `cancelled` |

## 実行結果

2026-11-24、Windows 11、Node 22.18.0、Python 3.12、commit 4241177（PR #238 の先頭）に A06 の作業ツリーを足した状態。

| 確認 | 結果 |
| --- | --- |
| `pnpm eval:ie --system openai --task diary`（設定なし） | run `20261124T074530Z-4241177-c8b6`：`openai` は未評価として `systems_unevaluated` に記録。終了コード0 |
| 経路の確認（この端末の上の代役の接続先。答えは rule の基準そのもので、モデルではない） | run `20261124T074431Z-4241177-84cf`：日記259文書と MASSIVE 300発話を `--system openai --record` で呼び出し、559件を記録。25回に1回の 429 は再試行で通った（呼び出し582回）。点は rule と同じ（synthetic/dev events F1 0.987）。報告の `unevaluated` は「実モデルの baseline は runner では決めない。動いたのは openai（loopback、model stand-in）」 |
| 再生（代役を止めた状態） | run `20261124T074520Z-4241177-309e`：`--system replay-store` で、記録した実行と同じ点（synthetic/dev 0.987、semi-synthetic/dev 1.000）。`kind: replay`、上限の回数0 |
| 上限 | run `20261124T074507Z-4241177-a799`：`--max-requests 50` で呼び出し50回（再試行を含む）のあと止まり、残りの文書は `cancelled` の失敗として採点（synthetic/dev は66文書のうち18件が失敗で events F1 0.816、semi-synthetic/dev は120件すべて失敗） |
| 記録の上書き | 同じ `--record` のファイルを指定すると、実行を始める前に終了コード2 |

## 未評価

- 実際のモデルの baseline：承認されたローカルの推論も、設定済みの接続先もないので、していない。
- 画像（レシート）と音声の adapter：Phase 4 以降。
- アプリの API・画面で失敗の種類を返す処理：約束（`src/contracts/lp2-inference.ts`）だけで、呼び出す処理はまだない。
- 用途ごとの queue：評価は worker を通らないので足していない。
