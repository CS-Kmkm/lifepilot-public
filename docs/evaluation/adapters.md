# モデルの adapter（#229 A06）

IE の評価（[情報抽出の評価](ie.md)）で、モデルに文を渡して答えをもらう部分の約束である。A06 では、約束（型・失敗の種類・上限）と、mock・replay・OpenAI 互換の接続先の3つの adapter を作った。既定では何も外部に送らない。#240・#248 で契約枠の CLI（`claude-cli`・`codex-cli`）を足し、実際のモデル（Claude Sonnet 5.5、GPT-5.6 terra）でも評価した（下記）。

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
| OpenAI 互換 | 設定がなければ `unconfigured`（実行は「未評価」として記録）。ループバック以外の接続先は `--allow-external` が必要。さらに、登録簿で外部の推論が未承認のデータ（`external_inference: not-approved`。いまは対象外の HappyDB だけ。ATUS・JaWildText・MASSIVE は #248 で承認済み）は、外部の接続先には送らない（`refused`）。HTTP 401・403 → `refused`、404 → `unconfigured`（接続先やモデル名の誤り）、429 → `rate_limited`、408 → `timeout`、5xx・通信の失敗 → `unavailable`、ほかの 4xx（要求を受け付けない）→ `refused`、モデルの拒否（`refusal`、`content_filter`）→ `refused`。転送（3xx）はたどらず `refused`（この端末の接続先がデータを外へ転送しないように。転送する代理サーバーを置くのは運用者の責任） |

プロンプト（`scripts/eval/adapters/prompts.mjs`）は課題ごとに版（`diary/v2`、`massive/v1`）を持ち、その版は replay の鍵に入る。`diary/v2`（#240）は ie-output/v2 を求め、関係（`{type: "uses", head, tail}`、出来事の位置）を出すことと、書き手以外の人がしたこと・買ったことは出来事にしないことを書いた。`diary/v1` で記録した replay は、版が違うので使われない。プロンプトには、正解も、分割ごとの言い回しも入れない。モデルには `{task, doc_id, text}` から作った文だけを渡し、正解は渡さない（試験で確かめる）。

## 契約枠の CLI（`claude-cli`・`codex-cli`、#240）

本人の判断（2026-11-25）：外部への送信を許可する。モデルは当面、OpenAI の GPT-5.6 terra（API 経由）か、Codex・Claude の契約枠。この端末には API キーがないので、契約枠の CLI を adapter にした（`scripts/eval/adapters/cli.mjs`）。`codex-cli` の既定は本人が名前を挙げた GPT-5.6 terra。`claude-cli` の既定の Sonnet 5.5 は、Claude の契約枠の経路でのこちらの選択（Opus より枠の消費が少ない）で、本人の指定ではない。

| system | 呼び出し | 既定のモデル | 条件 |
| --- | --- | --- | --- |
| `claude-cli` | `claude -p`（Claude Code） | `claude-sonnet-5-5`（こちらの選択。`LIFEPILOT_EVAL_CLAUDE_MODEL` で変える） | `--allow-external` |
| `codex-cli` | `codex exec` | `gpt-5.6-terra`（`LIFEPILOT_EVAL_CODEX_MODEL`） | `--allow-external` と、評価専用の Codex のホーム `LIFEPILOT_EVAL_CODEX_HOME` |

- 呼び出しごとに空の一時フォルダーで動かし、終わったら消す（中断したときも実行の片付けで子プロセスを止めて消す）。プロジェクトや本人の指示ファイル・設定・MCP は読まない（Claude：`--tools ""`・`--system-prompt`・`--setting-sources ""`・`--strict-mcp-config`。Codex：`--ignore-user-config`・`--ephemeral`・`--ignore-rules`）。プロンプトは標準入力で渡す。
- ツール：Claude はなし（画像のときは Read だけ）。Codex はシェルを外せない（`codex exec` は常にシェルを持つ）ので、読み取り専用の sandbox と、シェルに環境変数を渡さない設定（`shell_environment_policy.inherit=none`）で狭める。読み取り専用でも端末のファイルは読めるので、Codex の経路は Claude ほど閉じていない（`codex-cli` は #248 で実際に動かした。シェルに環境変数を渡さない設定の効き目は確かめていない）。
- 子プロセスの環境：runner の `isolatedEnv`（`DATABASE_URL`・`LIFEPILOT_*`・`LP2_*`・`PG*`・`POSTGRES*`・`SUPABASE*`・`VERCEL*`・`NODE_OPTIONS` を除き、手元の `.env*` のキーを空にする）から、さらに `ANTHROPIC_*`・`OPENAI_*`・`CODEX_*`・`CLAUDE_CODE_*`・`AWS_*` などと、名前に TOKEN・SECRET・PASSWORD・API_KEY・PRIVATE_KEY を含むものを除く。API の課金に切り替わらず、本番・DB・秘密の値は渡らない。
- Codex は、ふだん使う `~/.codex` に本人の AGENTS.md とスキルがあり、すべてのプロンプトに入ってしまう。そのため評価専用のホームを使う：`$env:CODEX_HOME = "<評価用のフォルダー>"; codex login` を一度行い、そのフォルダーを `LIFEPILOT_EVAL_CODEX_HOME` にする。指示ファイル（AGENTS.md・skills・rules）がそのフォルダーにあれば `unconfigured`。 Codex は初めて使ったときにホームに自分のシステムスキル（`skills/.system`：imagegen・openai-docs など）を置く。これは Codex の既定の一部なので許し、それ以外のスキル・AGENTS.md・rules があれば止める。評価専用のホームでも、Codex 自体の指示・ツールの定義・システムスキルで、1件の入力は約1.9万 token（run `20261125T061818Z-6bd9dc9-3506` の18件で19,051〜19,527）になり、ふだんのホームとほとんど変わらない。評価専用のホームを使う理由は token ではなく、本人の指示が評価のプロンプトに混ざらないこと。
- 外部の推論が未承認のデータは送らない（`refused`、送る前に止めるので回数に数えない）。ATUS・JaWildText・MASSIVE は本人の承認（2026-11-25、#248）で承認済み、HappyDB は対象外。日記を合成だけにするには `--data-kind synthetic`。
- 使用量の上限に当たったら（`rate_limited`）、その実行の残りは CLI を起動せずに `rate_limited` とする（上限は数時間続くので、繰り返し叩かない）。誤りの分類は CLI の誤りの文（`result`・`error`・標準エラー）だけで行い、出力の JSON 全体の数字（`duration_ms: 429` など）では判断しない。モデル名の誤りは `unconfigured`。
- 契約枠の呼び出しには価格がないので、費用は `null`。`--max-cost-usd` は使えない（終了コード2）。回数と時間の上限を使う。
- 画像（Vision レビュー）：Claude は画像を空のフォルダーに写して Read で開かせ、Codex は `-i` で渡す。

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

### 実モデルの基準値（#240、2026-11-25）

`pnpm eval:ie --task diary --system claude-cli --allow-external --data-kind synthetic --record .ai/eval-runs/replay-stores/claude-sonnet-5-5-diary-dev-val-20261125.jsonl`（run `20261125T045704Z-bce5c6c-d907`、commit bce5c6c に #240 の adapter の作業ツリーを足した状態。モデル `claude-sonnet-5-5`、プロンプト `diary/v2`、seed 229）。117件を記録したので、`--system replay-store --replay-store <その記録>` で再生できる。

| 系列 | 文書 | 出来事 F1 | 属性 F1 | 完全一致 F1 | 根拠 F1 | 関係 F1 | 遅延 p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| synthetic/dev | 78（失敗0） | 0.998 | 0.998 | 0.994 | 0.974 | 1.000 | 9.4秒 / 32.8秒 |
| synthetic/validation | 39（失敗0） | 0.977 | 0.988 | 0.977 | 0.949 | 1.000 | 8.8秒 / 28.9秒 |

- 高リスク：金額・在庫・否定→実績・別の人の誤りは0（別の人の正解 dev 12・validation 6）。日付は dev 1・validation 6（幻覚や重複の出来事についた日付）。
- 誤りのほとんどは validation の「買った鶏肉を使って料理」の言い回しで購入を二重に取り出したもの（重複3）と、空の日記・日を跨ぐ睡眠の文書での余計な出来事（幻覚3）。dev では1件、文にない長さ（30分）を補った（推測1）。
- 入力は1件あたり約1,200 token（1,140〜1,735。指示ファイルを読まないため）、費用は契約枠なので `null`。
- 合成の日記は文の型から作るので、実際の日記より易しい。この点は実際の日記での性能ではない。

### GPT-5.6 terra と公開データ（#248、2026-11-25）

本人の判断：Claude の契約枠では Claude のモデルを使ってよい。公開データ（ATUS・JaWildText・MASSIVE）も外部の推論へ送ってよい。

**GPT-5.6 terra（`codex-cli`、評価専用の Codex のホーム）**：run `20261125T061818Z-6bd9dc9-3506`（合成の日記の dev・validation）は、18件を答えたところで Codex の契約枠の上限に当たり、残り99件は `rate_limited`（上限は数時間続くので、残りは CLI を起動せずに止めた）。1件の入力が約1.9万 token（19,051〜19,527）で、5時間の枠で18件を処理したところで上限に当たった。全件は数日に分けて流す必要がある（#248）。答えた18件（すべて dev）で、同じ文書の Claude Sonnet 5.5 の答え（run `20261125T045704Z-bce5c6c-d907`）と並べた：

| モデル | 出来事 F1 | 属性 F1 | 完全一致 F1 | 根拠 F1 | 関係 F1 | 日付の誤り | 遅延 p50 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GPT-5.6 terra | 0.971 | 0.959 | 0.857 | 0.662 | 1.000 | 7 | 18.6秒 |
| Claude Sonnet 5.5 | 0.990 | 0.990 | 0.971 | 0.959 | 1.000 | 1 | 9.4秒 |

18件だけの比較なので、差は参考。数値の出所は `.ai/eval-runs/paired-terra-sonnet-20261125/summary.json`（記録した2つの予測を同じ正解の部分集合で採点し直したもの）。

**Claude Sonnet 5.5 の公開データ**：run `20261125T061730Z-103765a-4605`（ATUS 由来の日記 dev・validation と MASSIVE validation）は、ATUS の dev 100件を答えたところで Claude の契約枠の5時間の上限に当たり、残り（ATUS dev 20・validation 40、MASSIVE 300）は `rate_limited`。この評価はこのセッションと同じ契約枠を使うので、大きな実行は作業の合間に分けて流す。答えた100件だけで採点すると：

| 系列 | 文書 | 出来事 F1 | 属性 F1 | 完全一致 F1 | 根拠 F1 | 遅延 p50 |
| --- | --- | --- | --- | --- | --- | --- |
| semi-synthetic/dev（答えた分） | 100 | 0.916 | 0.918 | 0.901 | 0.913 | 16.1秒 |

- 誤りはほぼすべて、ATUS の睡眠の扱いの違い：正解は ATUS の文を「22時から6時まで睡眠をした」という活動（`activity`、名前「睡眠」）にしているが、モデルは睡眠（`sleep`）として取り出した。1件につき見落とし1つと余計な出来事1つになり、これが50組。日付の誤り141のうち132もこの組に付いたもの（見落とした活動「睡眠」の日付50、モデルの `sleep` の日付50と終わりの日付32）で、残り9は文にない終わりの日付を補ったもの（推測）。正解の型の決め方の問題で、モデルの誤りとは言いにくい。#248 で正解を睡眠（`sleep`）に直し、記録した同じ答えを採点し直すと（run `20261125T103042Z-31b5847-d266`、`--predictions` で再生、モデルは呼んでいない。答えた100件）、出来事 F1 1.000、属性 F1 0.991、完全一致 0.931、根拠 F1 0.986。残る誤りは、文に書いていない終わりの日付を補った41件（推測。日を跨ぐ睡眠32、活動9）と、根拠の位置の見落とし60・誤り5（根拠の再現率0.974）。この2つの実行は commit 31b5847 に、のちに 6f3e95f・8e5f8a3 として入れた作業ツリーを足した状態。答えた文書だけの採点は `uv run --project evaluation lpeval ie score --task diary --gold <実行>/ie/gold-diary.jsonl --predictions <実行>/ie/predictions-diary-replay-claude-cli.jsonl --out <出力> --answered-only`（答えのない文書と誤りの文書を除き、除いた数を報告に書く）で再現できる。
- 数値の出所は `.ai/eval-runs/answered-claude-atus-dev-20261125/score.json`（直す前）と `.ai/eval-runs/20261125T103042Z-31b5847-d266/answered/score.json`（直した後）。

## 未評価

- 実際のモデルの baseline：Claude Sonnet 5.5 は合成の日記の dev・validation を全件、ATUS 由来の日記 dev を100件。GPT-5.6 terra は合成の日記 dev の18件。残り（GPT-5.6 terra の全件、ATUS の残りと MASSIVE）は契約枠の上限のため未実行（#248）。test・challenge（`--final`）は、改善を始める前の今は使っていない。
- 画像（レシート）と音声の adapter：Phase 4 以降。
- アプリの API・画面で失敗の種類を返す処理：約束（`src/contracts/lp2-inference.ts`）だけで、呼び出す処理はまだない。
- 用途ごとの queue：評価は worker を通らないので足していない。
