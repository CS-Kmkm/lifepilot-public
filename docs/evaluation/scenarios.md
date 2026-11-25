# 合成生活シナリオ（#229 A03）

UI 評価の fixture（既存の Command で投入する記録）と、IE 評価の日記・短文と正解イベントを、1つの seed から生成する。実装は [scripts/eval/scenarios/](../../scripts/eval/scenarios/)、試験は [scripts/eval/scenarios.test.mjs](../../scripts/eval/scenarios.test.mjs)（`pnpm eval:smoke` に含まれる）。

## コマンド

```powershell
pnpm eval:scenarios                     # generate：生成だけ（DB・ネットワークなし）
pnpm eval:scenarios seed                # 生成 → build → 使い捨てDBで起動 → Command で投入 → 読み取りで確認 → 片付け
pnpm eval:scenarios seed --reuse-build --scenario SC-DENSE-DAY --scenario SC-CONFLICT
pnpm eval:scenarios --seed 7            # 別の seed（既定は 229）
```

| 引数 | 内容 |
| --- | --- |
| `generate` / `seed` | 位置引数。省略すると `generate` |
| `--seed n` | 乱数の seed。同じ seed と同じ ATUS の入力からは、同じバイト列のファイルができる |
| `--scenario SC-id` | 一部のシナリオだけ（繰り返せる） |
| `--data-dir dir` | 変換済みの公開データの場所（既定 `.ai/eval-data`、または `LIFEPILOT_EVAL_DATA_DIR`） |
| `--reuse-build`、`--keep` | `eval:ui` と同じ |

結果は実行ディレクトリ（`.ai/eval-runs/<run-id>/`）に書く。

| ファイル | 内容 |
| --- | --- |
| `scenarios/manifest.json` | `lifepilot.eval.scenario-set/v1`：seed、生成器の版、ATUS の有無と固定サンプルの sha256、シナリオごとの状態・網羅・手順と確認の数、IE の件数（データの種類ごと・分割ごと・現象ごと）、各ファイルの sha256 |
| `scenarios/fixtures/SC-*.json` | `lifepilot.eval.scenario-fixture/v1`：手順（Command・読み取り・preview）と、投入直後の確認 |
| `scenarios/ie/docs.jsonl` | `lifepilot.eval.diary-gold/v2`：日記・短文と正解イベント（下記） |
| `seed-report.json` | `seed` だけ。`lifepilot.eval.seed-report/v1`：シナリオごとの結果（送った手順の数、確認ごとの成否と件数、失敗の内容）、合計、データの種類ごとの合計 |

## UI の fixture

- 記録は、アプリの正本の Command（`POST /api/lp2/commands`）と、その前提の読み取り（`/api/lp2/inventory-impact`、`/api/lp2/food-preview` など）だけで作る。SQL を直接書かない。ログインは1回の実行で1回（ログインの制限は1分に10回）。
- `operation_key` は (seed, シナリオ, 手順) から決まる。投入は新しい DB が前提で、同じ DB にもう一度送ると、途中で読んだ revision が変わった手順が `operation_conflict` で失敗する（二重にはならないが、再実行は成功しない）。`SC-EMPTY` も新しい DB でしか通らない。
- シナリオごとに、遠い未来の別々の期間（`year` の4月1日から）を使う。確認は自分の期間の記録だけを見る。
- 投入の直後に、読み取り（timeline、search、tasks、sleep、food、ingestion、settings、purchases）で件数と内容を確かめる（Query の整合性）。ページは cursor をたどってすべて読む。確認が1つでも合わなければ、その実行は失敗（終了コード1）。手順が失敗したシナリオは、そこで止めて確認を `not run` とし、ほかのシナリオは続ける。
- `SC-EMPTY` は何も投入しない前（新しい DB）に確かめる。`SC-HIDDEN-AREA` は持ち主全体の設定を変えるので最後に投入する。

| id | 内容 | 種類 | 網羅 | 関係する受入れシナリオ・場面 |
| --- | --- | --- | --- | --- |
| `SC-EMPTY` | 初回利用（記録なし、既定の設定） | 合成 | empty | |
| `SC-DAY-ALL-AREAS` | 1日に7領域（食事・睡眠・運動・家事・衣服・仕事・学習）と時間・お金・在庫・タスクの記録 | 合成 | 7領域、横断4、1日 | ACC-01（購入の形） |
| `SC-WEEK-ROUTINE` | 1週間の睡眠・仕事・運動・夕食 | 合成 | 1週 | |
| `SC-MONTHS-LEARNING` | 91日の学習（記録のない日を含む）と週1回の購入 | 合成 | 複数月 | ACC-09a |
| `SC-DENSE-DAY` | 1日に活動120件 | 合成 | 100件以上の日 | |
| `SC-MANY-ITEM-PURCHASE` | 60品目の購入（支払額は明細の合計から150円引き） | 合成 | 多品目購入 | S6 |
| `SC-LONG-JAPANESE` | 500字の活動名、長いメモ、長い品名 | 合成 | 長い日本語 | |
| `SC-CROSS-MIDNIGHT` | D日23:00〜D+1日07:00の就床・睡眠420分・質は空欄、日を跨ぐ夜勤 | 合成 | 日跨ぎ | ACC-07 |
| `SC-PLAN-VS-ACTUAL` | 予定30分→運動20分、Taskなしの作業45分、予定10:00〜11:00→実績10:15〜11:05 | 合成 | 予定と実績の差 | ACC-04、S4 |
| `SC-GAP-7-DAYS` | 3日記録→7日なし→在庫を「少ない」に訂正して再開 | 合成 | 欠測7日 | ACC-05 |
| `SC-LINK-STOPPED` | 取込の連携に確認待ちが1件あるまま、連携を停止 | 合成 | 連携停止 | ACC-10（一部） |
| `SC-CONFLICT` | 訂正のあとに古い revision で訂正すると 409 で拒否される | 合成 | 競合 | ACC-10（一部） |
| `SC-HIDDEN-AREA` | 衣服の領域を非表示にする。既存の記録は残る | 合成 | 領域の非表示 | ACC-15 |
| `SC-ATUS-DAYS` | ATUS の人日3つ（dev 分割の固定サンプルから）を、35日ずつ離して（別の月・別の週に）置く | 半合成 | 1日 | |

ACC-01〜15（[体験仕様](../refactoring/experience-spec.md)）と #210 の S1〜S6（[操作基準値](../refactoring/operation-baseline-20261113.md)）は名前を変えずに参照するだけで、SC の id には使わない。「関係する」は形が近いという意味で、その受入れシナリオの合格を示すものではない。

通信断（オフライン）はブラウザーの条件なので UI 評価（A04）で扱う。ここでは競合の半分（古い revision の拒否）だけを投入時に確かめる。

### ATUS（半合成）

- 1件は1人の1日で、別の人の日をつないで一人の生活にしない。人日ごとに別の月に置くので、週・月の画面に別の人の日が並ばない。日付・活動名・領域は合成（`provenance.synthetic_fields`）で、開始と終了の時刻は ATUS の値（`start`・`stop`）。
- ATUS の1日は04:00から翌日04:00まで。04:00より前に始まる活動は翌日の日付。終わりは `stop`（開始より後でなければ翌日）。変換後の `duration_min` は04:00の区切りで打ち切られているので使わない。
- 1日の最初の活動は、調査の区切りの04:00に始まったことになっているだけで、本当の開始は分からない。fixture にも IE の文にも入れない。
- 睡眠（ATUS の area が sleep）の文は、ほかの活動と同じく「22時半から7時10分まで睡眠をした」と書くが、正解の出来事は睡眠（`sleep`：開始・終了・日付。名前は持たない。「睡眠」の語は言及の位置）にする（#248、生成器の版3）。LifePilot の睡眠の記録に当たるため。文は版2と1文字も変わらない（試験で確かめる）。UI の fixture（`SC-ATUS-DAYS`）でも、睡眠は睡眠の記録（`sleep.create`：起きた日を睡眠日、就床の時間帯、睡眠の分数、質は空欄）として投入する（#248）。就床の時間帯は名前のない活動（`bed_interval`）になるので、時間の画面の確認は件数に数え、名前の確認からは外す。睡眠の画面でも件数を確かめる。この変更の前後で、UI 評価の半合成の撮影（ホーム・予定と記録の `semi-synthetic`）は「睡眠」の代わりに「就床区間」を表示するので、#248 より前の撮影とは比べられない。
- データコード（`50xxxx`：覚えていない・回答拒否など）は欠測なので投入しない。ATUS の領域のうち LifePilot にないもの（移動、身支度、余暇など）は領域なしの活動にする。
- 変換済みの ATUS（`pnpm eval:datasets --dataset atus-2025`）がないとき、または固定サンプルの sha256 が manifest と合わないときは、`SC-ATUS-DAYS` を `unavailable` とし、IE の半合成の文書も作らない。別のデータで代えない。

## IE の日記と正解イベント（`lifepilot.eval.diary-gold/v2`）

v2（#240）は v1 に任意のキー `distractors[]` と `relations[]` を足したもので、ほかは同じ。v1 の文書はそのまま v2 としても正しく、採点器は v1 と v2 の両方を読む。

1行が1文書。

| キー | 内容 |
| --- | --- |
| `doc_id` | `syn-<人物>-<現象>` または `atus-<TUCASEID>` |
| `data_kind` | `synthetic`（完全合成）/ `semi-synthetic`（ATUS 由来）。報告では混ぜない |
| `split` | `dev` / `validation` / `test` |
| `group` | 分割の単位：`persona`（合成の人物）または `atus-respondent-day` |
| `template_pool` | 文の型の集合。分割と同じ名前で、分割をまたいで共有しない |
| `phenomena` | 現象：basic、missing-time、missing-date、cross-midnight、negation、plan、correction、duplicate、long、many-items、empty、other-person、linked（ATUS は atus-day と、該当すれば cross-midnight） |
| `source` | 合成は `{kind: "generator"}`。ATUS は `dataset`、`record_id`、`synthetic_fields`（文・活動名）、`atus_fields`（日付・開始・長さ） |
| `text` | 日記・短文 |
| `events[]` | 正解イベント（下記）。現象 empty では空 |
| `distractors[]` | 任意（v2）。書き手以外の人の活動・購入の文：`{kind: "other-person", type, anchor, span}`（`anchor` は活動名・品名、`span` は文全体の位置）。正解のイベントにはしない。challenge 分割と同じ形 |
| `relations[]` | 任意（v2）。イベントの間の関係：`{relation_id, type: "uses", head, tail, evidence: [{start, end}]}`。`head` は活動の `event_id`、`tail` は購入の明細の `event_id` で、「その活動で、買った物を使った」を表す。`evidence` は品物を指す言及の位置（dev は「その牛乳」、validation は「買った鶏肉」のような句、test は品名だけの「鶏肉」）。採点には使わない（[情報抽出の評価](ie.md#関係240)） |

イベント：

| キー | 内容 |
| --- | --- |
| `event_id`、`type` | `activity` / `sleep` / `purchase_item` |
| `status` | `actual`（実績）/ `planned`（予定）/ `negated`（明示の否定：しなかった）。否定と「書いていない」は別 |
| `attributes` | 正規化した値：`title`、`item`、`local_date`（ISO）、`start`・`end`（HH:MM）、`end_local_date`、`duration_minutes`、`quantity`、`unit`、`amount`（円） |
| `evidence` | 属性ごとの根拠の文字位置 `[{start, end}]`（`text` の文字単位。文字は BMP だけなので UTF-16 の位置とコードポイントの位置は同じ） |
| `mentions` | イベントへの言及の位置。同じ出来事を2回書いた文書（duplicate）は1イベントに2つ |
| `unobservable` | 生成器は知っていたが文に書かなかった事実（時刻のない活動の `start`・`end`、日付のない文書の `local_date`、ATUS の日を跨ぐ終わりの日付など）。正解には入れない |
| `corrections` | 訂正（「30分した、いや、20分だった」）：後の値が正解で、前の値と位置をここに残す |

規則：

- 正解の属性は、文に書いた値だけ。書いていない属性は `null` で埋めず、属性ごと入れない（欠測を推測で補わない）。区間の長さのように計算で出せる値も、文に書いていなければ入れない。
- 予定（「明日10時から…の予定」）の日付は、文書の日付と「明日」から決まり、その根拠は「明日」の位置。文書の日付がない文書には相対の日付を書かない。
- 日を跨ぐ睡眠（「23時に寝て、翌朝6時半に起きた」）は `end_local_date` を持ち、その根拠は「翌朝」。
- 別の人（other-person）：書き手の活動1つ・購入1つと、ほかの人（「父」「弟」など、分割ごとに別の語）の活動1つ・購入1つを書く。正解は書き手のものだけで、ほかの人の文は `distractors` に入れる。
- つながり（linked）：品物を買い、そのあとでそれを使った活動を書く（「牛乳を1本買って290円だった。…その牛乳で料理をした。」）。正解は購入の明細と活動（活動名と日付）と、`relations` の `uses`（活動 → 購入）。関係の根拠は、使った文の頭から品名の終わりまで（dev「その牛乳」、validation「買った鶏肉」、test は文が品名で始まるので品名だけ「鶏肉」）。その品名は、購入の明細の2つめの言及（`mentions`）にもなる。
- `distractors` と `relations` は v2 で足した任意のキーで、使わない利用者には影響がない。どちらもない文書にはキーそのものがない。#240 の現象は `PHENOMENA` の末尾に足したので、人物ごとの乱数の流れで前の現象が引く値は変わらず、A03 の文書（ATUS の文書を含む）は `schema` の値（v1 → v2）のほかは1バイトも変わらない。試験は、main 029826b で生成した文書の正規化した JSON の sha256 と、`schema` を v1 に置き換えた今の文書の sha256 を比べる。
- 分割：合成は人物（12人：dev 6 / validation 3 / test 3）、ATUS は A02 の TUCASEID の分割（60/20/20）をそのまま使う。文の型・埋め草の文・固定の語（「翌朝」「明日」、別の人を表す語など）と、日付・時刻の書き方は分割ごとに別で、同じ型の文が分割をまたがない（試験で確かめる）。1時間未満の長さ（「30分」）と数量（「2本」）の書き方は分割の間で同じになることがある。`challenge` 分割は A05 で作った（[情報抽出の評価](ie.md#challenge-分割)。任意のキー `distractors` を足した）。#240 の別の人・つながりの文の型と人を表す語は、challenge の文の型・語とも重ならない（試験で確かめる）。

## 実行結果

2026-11-24、Windows 11、Node 22.18.0、PostgreSQL 17（embedded-postgres 17.10.0-beta.17）、commit f8a5523（PR #235 の先頭）に A03 の作業ツリーを足した状態。`pnpm eval:scenarios seed`（build し直し、seed 229、run `20261124T025807Z-f8a5523-91d9`）。ATUS は変換済みの固定サンプル（sample.jsonl の sha256 `777814c1…`）。

| 項目 | 値 |
| --- | --- |
| シナリオ | 14件すべて passed（合成13、半合成1）。手順323（うち Command 317）、確認36 |
| IE（合成） | 132文書（dev 66 / validation 33 / test 33）、456イベント（12人 × 11現象） |
| IE（半合成、ATUS） | 200文書（固定サンプル：dev 120 / validation 40 / test 40）、1,188イベント。終わりが日を跨ぐ活動を含む文書91 |
| 時間 | 生成0.1秒、投入と確認11.9秒（build 42秒、PostgreSQL の起動11秒を除く） |

#240 で現象 other-person と linked を足した後（2026-11-24、commit d0afa7a、`pnpm eval:scenarios`、生成だけ、run `20261124T101012Z-d0afa7a-4801`、生成器の版 2、diary-gold/v2）：

| 項目 | 値 |
| --- | --- |
| IE（合成） | 156文書（dev 78 / validation 39 / test 39）、504イベント（dev 252 / validation 126 / test 126。12人 × 13現象）。別の人の文24（12人 × 活動・購入）、関係12（12人 × 1） |
| IE（半合成、ATUS） | 200文書、1,188イベント（変わらない） |

## 限界

- 合成の文は型から作るので、実際の日記の書き方の幅はない。公開データの代わりとしての評価にはしない（別系列で集計する）。本人の生活を日本語で書いた日記の正解データはない。
- ATUS の文は活動の領域名（「家事」「移動」など）だけで、何をしたかの細かい内容は書かない。
- 衣服の領域は、活動の領域と所有物（durable の品目）で表し、着用・組合せの記録（outfit、wear）は投入しない。
