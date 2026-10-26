# 派生検索の合成評価セット（#102、2026-10-23）

状態: 評価済み。2026-10-26に、ベースラインと全文検索の候補(a)(b)を正式に実行し、利用者が(a) `pg_trgm`の採用とEmbeddingの後回しを決めた（下の「結果と判定」）。それまでの経緯:2026-10-24に、利用者が47問と期待結果・採用基準の閾値・比べる全文検索の設定・埋め草の数え方を承認した（下の「決定」）。
対象: [構造化検索を超える検索の採否](derived-search-design-20261020.md)の「比較評価と導入ゲート」で提案した、固定の合成評価セットと採用基準。
読者: LP2の利用者と実装担当者。評価を始める前に、問い・期待結果・閾値を確認して固定するための文書。
版: `eval-set-v1`。2026-10-24に、実行できなかった「作成の入力」を、評価を一度も実行する前にv1のまま直した（「作成の入力」の注）。結果を見た後に問い・期待結果・禁止結果を直さない。直す場合は`eval-set-v2`として別に定義し、v1の結果と混ぜない。
拡大セットの版: `filler-v1`（2026-10-24）。応答時間を測る拡大セットの埋め草1万単位を、生成器 `scripts/derived-search/latency-filler.mjs` で固定した（下の「拡大セットの生成器」）。出力のSHA-256は `7cc23f3c352362930f56d07843ba3fbe644e8e028fff7e1a5aab40bf01d2d6b7`。生成器・語彙・乱数種・件数を変える場合は`filler-v2`として別に定義し、v1の応答時間と混ぜない。
範囲外: 実データ、外部送信、提供元・モデル・費用の決定。これらは末尾の未決に置く。

## 前提と表記

- 記録の種類は、検索の対象になるLP2の型（`src/lp2/schema.ts:17-24` の `detailTypes`）から選ぶ。状態は `active`・`cancelled`・`deleted` の3つ（`src/lp2/schema.ts:70`）だが、本書で使う型の多くは`active`・`cancelled`だけを許し（同:71）、`deleted`にするCommandはない（`deleted`はrestoreの入力で受けるだけ、`src/lp2/recovery.ts:58`）。このため削除のデコイは置かず、取消・旧版・原文の消去で代える。確実性も、Commandで作る記録は`user_confirmed`で始まる（`src/lp2/kernel.ts:152-156`）ため、`observed`等の記録は置かない。
- 「名称」は検索が表示名として使う値（`src/lp2/review-search.ts:20`。食事は現行版の`title`、作業・学習は`content`、商品・所有物・家事は`name`）。「本文」は文字照合の対象になる本文の値（`src/lp2/review-search.ts:21`。`note`・`content`・`understanding_note`・`result_note`等）。取込みの原文（`source_items.raw_text`）は、いまの文字照合の対象に入っていない（同:21）。
- 食事の名称・本文は現行版だけを照合する（`food_versions.revision = records.revision`、`src/lp2/review-search.ts:35`）。旧版の本文は版の履歴にだけ残る。
- ownerは本人A（`eval-owner-a`）と別人B（`eval-owner-b`）の2つ。評価はすべてAとして実行する。
- 日付は合成の2030年10月、タイムゾーンは`Asia/Tokyo`。実在の近い日付は使わない。
- 領域は、下の「作成の入力」に書いたものを入力として与える。「—」は未分類。
- 1つのCommandが複数の記録を作る場合、それらを1つの単位として数える（どれが返っても1件の正解、どれかが返れば禁止結果の出現）。単位に含む記録は次のとおり。
  - 作業・学習: 本体と、同じCommandで作る付随Activity（`work.record`・`learning.record`の`activity`、`src/contracts/lp2-work-learning.ts:58`・`:69`）。名称のない一般のActivityは作れないので、付随Activityの名称は本体の名称（`content`）と同じにする。本体と同じ単位なので、どちらが返っても1件として数える。`S26a`のように表す。
  - 運動の実施: `exercise.session.create`が本体と同時にActivityを作り、名称はActivityに入る（`src/lp2/exercise.ts:164-174`）。S16の付随ActivityをS15と書き、単位を`S15/S16`と書く。
  - 運動の予定と献立の予定: 同じ名称の予定（schedule）を同時に作る（`src/lp2/exercise.ts:150-162`、`src/lp2/food.ts:255-257`）。`S17a`・`S06a`と表す。
  - 購入: 購入と同時に取引・明細・配分と、明細ごとの受け入れの在庫の動き（`stock_movement`）を作る（`src/lp2/service.ts:94-124`）。取引の名称は購入の名称になる（`src/lp2/review-search.ts:20`の`tp.title`）。明細で新しく作る商品（`S10p`等）は、購入を取り消しても残る（`src/lp2/service.ts:179`）ので、別の記録として扱う。
  - 調理: 出来上がりの在庫の動き（`stock_movement`）を同時に作る。名称・本文を持たないので照合されない。出来上がりの商品（S52・S53）は調理より前に別のCommandで作るので、別の記録として扱う。
  - 商品: 同時に作る在庫の状態（`inventory_state`）は商品の単位に含める（S09、S52、S53、購入の明細で作るS10p等）。
  - 在庫の動き・在庫の状態は名称・本文を持たず、名称は型の名前になる（`src/lp2/review-search.ts:20`）ので、どの入力語にも一致しない。
- 合成の状態には本人確認済み別名がちょうど1組（`珈琲 = コーヒー`。Q21が必要とする）だけあり、これをすべての全文検索の候補に同じく与え、ベースラインには与えない。
- 表の「C1」〜「C5」は下の「変更系列」の手順、「P0」〜「P2」は「設定の状態」を指す。

## 合成記録

| ID | 種類 | owner | 状態・版 | 日付 | 領域 | 名称 | 本文 | 役割 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S01 | food_entry（intake） | A | active r1 | 2030-10-03 | food | 親子丼 | 社食の昼食。少し塩辛かった | 語のない意味（しょっぱい） |
| S02 | food_entry（cooking） | A | active r1 | 2030-10-05 | food | カレーライス | 玉ねぎを多めに炒めた。辛口 | 同名（S08） |
| S03 | food_entry（cooking） | A | active r2 | 2030-10-12 | food | ハヤシライス | デミグラスで煮込んだ | 旧版デコイ。r1は名称「ビーフカレー」・本文「辛口のルウを使った」（C1で訂正） |
| S04 | food_entry（intake） | A | cancelled（C2） | 2030-10-08 | food | ラーメン | 夜遅くに外食。スープが濃かった | 取消デコイ |
| S05 | food_entry（intake） | A | active r1 | 2030-10-20 | food | ｶﾚｰうどん（半角カナ） | 駅前の店で | 表記揺れ |
| S06 | food_entry（plan） | A | active r1 | 2030-10-25 | food | 鍋 | 白菜と豆腐を使い切る | 予定。単位S06/S06a（S06aは同名の予定） |
| S07 | food_entry（intake） | A | active r1 | 日付なし | food | コーヒー | 午後の眠気覚まし | 日付不明・別表記（S09） |
| S08 | food_entry（cooking） | B | active r1 | 2030-10-05 | food | カレーライス | 辛口。玉ねぎを多めに | 別ownerデコイ |
| S09 | product | A | active | — | food | 珈琲豆 深煎り | — | 別表記（S07） |
| S10 | purchase | A | active | 2030-10-04 | food | スーパー青葉 | — | 同名（S14）。明細の商品S10p「食パン」 |
| S11 | purchase | A | active | 2030-10-15 | household | ドラッグストア | — | S12から反映された確定事実。消去後も残る。明細の商品S11p「ばんそうこう」 |
| S12 | source_item | A | 反映済み。原文はC3で消去 | 2030-10-15 | — | — | 消去前の原文「ドラッグストア 会員番号 0000-1111 処方せん受付」 | 消去デコイ |
| S13 | purchase | A | cancelled | 2030-10-09 | household | 電気ケトル | — | 取消デコイ。明細の商品S13p「ケトル」は取消後もactive |
| S14 | purchase | B | active | 2030-10-04 | food | スーパー青葉 | — | 別ownerデコイ。明細の商品S14p「食パン」 |
| S15 | activity（interval） | A | active | 2030-10-06 07:00–07:40 | exercise | 朝のランニング | — | S16と同時に作るActivity |
| S16 | exercise_entry（session） | A | active | 2030-10-06（S15の時刻） | exercise | —（名称はS15に入る） | 5km。膝が少し痛んだ | 活用の違い・全角入力 |
| S17 | exercise_entry（plan） | A | active | 予定日 2030-10-27（S17aの日付） | exercise | —（名称「筋トレ」はS17aに入る） | 脚の日 | 予定。単位S17/S17a |
| S18 | activity（duration 30分） | A | active | 2030-10-13 | exercise | 散歩 | — | |
| S19 | activity（interval） | A | cancelled | 2030-10-14 | exercise | ジム | — | 取消デコイ |
| S20 | sleep_observation | A | active | 睡眠日 2030-10-10 | sleep | — | — | 睡眠の構造化 |
| S21 | schedule（interval） | A | active | 2030-10-16 10:00–11:00 | work | 定例ミーティング | — | |
| S22 | task（todo） | A | active | 予定日 2030-10-18 | household | 粗大ごみの申込み | 区のサイトで予約。手数料400円 | 複数語 |
| S23 | task（completed） | A | active | 予定日・完了 2030-10-02 | household | 電気代の支払い | 口座振替に変えたい | |
| S24 | task（todo） | A | active | 日付なし | household | 年賀状の準備 | 住所録を更新する | 日付不明 |
| S25 | task（todo） | A | cancelled | 予定日 2030-10-01 | — | パスポート更新 | 申請書を書く | 取消デコイ（未分類） |
| S26 | work_session | A | active | 2030-10-16 | work | 月次報告の資料作成 | グラフを差し替えた。眠くて手が止まった | 複数語・語のない意味 |
| S27 | work_session | A | active | 2030-10-21 | work | 顧客Xとの打合せ準備 | 論点を3つに整理した | 複数語 |
| S28 | work_session | A | active | 2030-10-23 | work | 資料の誤字修正 | ぼんやりしてミスが多かった | 語のない意味 |
| S29 | learning_material | A | active | — | learning | 統計学入門 | 第3章まで | 同名（S31・S33） |
| S30 | learning_session | A | active | 2030-10-07 | learning | 回帰分析の復習 | 回帰の仮定が腑に落ちた（教材S29の名称「統計学入門」も本文に入る） | |
| S31 | learning_session | A | active | 2030-10-19 | learning | 統計学入門 第4章 | 集中が続かず、同じページを何度も読んだ（教材S29の名称も入る） | 語のない意味 |
| S32 | learning_session | A | cancelled | 2030-10-11 | learning | ベイズ推定 | 途中でやめた | 取消（問うときは正解） |
| S33 | learning_session | B | active | 2030-10-07 | learning | 統計学入門 第3章 | — | 別ownerデコイ |
| S34 | household_chore | A | active | — | household | 風呂掃除 | 排水口の髪の毛を取る | 複数語 |
| S35 | owned_item | A | active | — | wardrobe | 紺のジャケット | 袖口がほつれている | 複数語 |
| S36 | activity（duration 40分） | A | active | 2030-10-24 | — | 歩行 | — | 合成接続から取り込んで反映。未分類。取込み項目S36sを伴う |
| S37 | activity（unknown） | A | active | 2030-10-26 | — | 買い物 | — | 未分類 |
| S38 | activity（duration 20分） | A | active | 2030-10-28 | learning | 英語の音読 | — | 語のない意味 |
| S39 | food_entry（intake） | A | active r1 | 2030-10-29 | food | サラダチキン | ジムの後にたんぱく質補給 | 「ジム」の正しい一致 |
| S40–S51 | work_session（12件） | A | active | 2030-10-01〜2030-10-12（1日1件） | work | 資料の確認 | 特記なし | 同じ語で候補を増やす埋め草 |
| S52 | product（prepared） | A | active | — | food | 作り置き | — | S02・S03の出来上がりの商品。どの問いの入力語も含まず、正解にも禁止結果にもならない |
| S53 | product（prepared） | B | active | — | food | 作り置き | — | S08の出来上がりの商品（別owner）。返れば他ownerの漏えいとして数える |

### 作成の入力

表の名称・本文・日付・領域に加えて、各Commandに次の値を与える。ここにない任意項目は省略して既定値にする。`operation_key`は記録ごとに一意な値。`expected_revisions`は、入力の定義にあるCommandだけに与える。作成のCommandの多くはこの項目を受け付けず、与えると入力の誤りになる（例: `product.create`、`purchase.create`、`work.record`）。与える値は、食事の作成では下の表の差分の確認の`refs`、取込みでは「取込みの手順」の値、取消・完了では作成の結果の`refs`、原文の消去では取込み項目の現在の版（変更系列のC3）。時刻の`interval`は`+09:00`付きのISO 8601で、`timezone`は`Asia/Tokyo`。

| 記録 | Command | 表にない入力 |
| --- | --- | --- |
| S52・S53 | `product.create`（`src/lp2/products.ts:23`） | `name: "作り置き"`、`unit: "食"`、`product_kind: "prepared"`、`domains: ["food"]` |
| 食事 S01〜S08、S39 | `food.record`（`src/lp2/food-schema.ts:16-17`・`:27`） | `kind`は表の括弧内。日付なしは`occurred_on: null`。摂取（S01、S04、S05、S07、S39）は食べた内容が必要（`src/lp2/food.ts:63`）なので`items: [{kind: "external", description: 名称, quantity: null, unit: null}]`。調理（S02、S03、S08）は出来上がりが必要（同:62）なので`outputs: [{product_id: 出来上がりの商品（AはS52、BはS53）のID, quantity: 1, position: {kind: "before_first"}}]`。`expected_revisions`は、`operation_key`・`expected_revisions`を除いた同じ内容に`action: "record"`を加えた差分の確認（`POST /api/lp2/food-preview`、`src/lp2/food.ts:221`。入力は余分な項目を受け付けない、`src/lp2/food-schema.ts:33`）の`refs`（調理では出来上がりの商品とその在庫の状態の版を含み、摂取・予定では空） |
| S09 | `product.create`（`src/lp2/products.ts:23`） | `unit: "袋"`、`product_kind: "material"`、`domains: ["food"]` |
| 購入 S10、S13、S14 | `purchase.create`（`src/lp2/service.ts:15-21`） | 明細1行: `name`は役割の列の商品名、`unit: "個"`、`product_kind: "material"`、`quantity: 1`、`amount`はS10・S14が198、S13が3980、`domains`は購入の領域。`product_id`は省略（新しい商品を作る） |
| S11・S12 | `ingestion.connection.save` → `ingestion.receive` → 差分の確認 → `ingestion.apply`（入力は`src/contracts/lp2-ingestion.ts:10-23`、手順は下の「取込みの手順」） | 接続: `{name: "合成レシート", method: "synthetic", authorized: true, auto_apply: false, external_send: false, expected_revisions: []}`。受信: `{connection_id: 接続のID, external_id: "eval-receipt-1", source_revision: null, raw_text: 消去前の原文, observed_on: "2030-10-15", distinct_event: false, expected_revisions: [], candidate: {kind: "purchase", content: {title: "ドラッグストア", purchased_on: "2030-10-15", lines: [{name: "ばんそうこう", unit: "箱", product_kind: "material", quantity: 1, amount: 330, domains: ["household"]}]}}}`（`content`は`operation_key`を除く購入の入力、同:13） |
| S36・S36s | 同上（接続は`name: "合成の歩数計"`） | 受信: `{connection_id: 接続のID, external_id: "eval-walk-1", source_revision: null, raw_text: "walk 40min", observed_on: "2030-10-24", distinct_event: false, expected_revisions: [], candidate: {kind: "activity", content: {title: "歩行", time: {kind: "duration", local_date: "2030-10-24", duration_minutes: 40}, domains: []}}}`（`content`は`operation_key`を除くActivityの入力、同:15） |
| S15・S16 | `exercise.session.create`（`src/lp2/exercise.ts:23-25`） | `title: "朝のランニング"`、`note`は表の本文、`menu_ref: null`、`items: [{name: "朝のランニング"}]`（種目は1件以上が必要、`src/lp2/exercise.ts:87`）、`time`はS15の時刻、`domains: ["exercise"]` |
| S17・S17a | `exercise.plan.create`（同:24） | `title: "筋トレ"`、`note: "脚の日"`、`menu_ref: null`、`items: [{name: "筋トレ"}]`、`time: {kind: "date", local_date: "2030-10-27"}`、`domains: ["exercise"]` |
| Activity S18、S19、S37、S38 | `activity.create`（`src/lp2/activity.ts:9-16`） | `time`は表の括弧内の種類（S19は`interval` 19:00–20:00）、`activity_kind`は省略（generic） |
| S20 | `sleep.create`（`src/lp2/health.ts:11-13`） | `sleep_minutes: 420`、`quality: null`、`note: ""`、`bed: null` |
| S21 | `schedule.create`（`src/lp2/schedule.ts:8-11`） | `time: {kind: "interval", ...}` |
| タスク S22〜S25 | `task.create`（`src/contracts/lp2-planning.ts:38-39`） | `intended_on`は表の予定日（日付なしはnull）、`domains`は表の領域（「—」は`[]`） |
| 作業 S26〜S28、S40〜S51 | `work.record`（`src/contracts/lp2-work-learning.ts:57-58`） | `project: null`、`task: null`、`content`は名称、`result_note`は本文、`activity: {title: 名称, time: {kind: "duration", local_date: 表の日付, duration_minutes: 60}, domains: ["work"]}`（一般のActivityは名称が必要、`src/lp2/activity.ts:45`） |
| S29 | `learning.material.create`（同:62-65） | `url: null`、`unit_kind: "unknown"`、`unit_label: null`、`total_quantity: null`、`purchases: []` |
| 学習 S30〜S33 | `learning.record`（同:68-69） | `material`はS30・S31がS29の参照、S32・S33は`null`。`context`・`task`・`goal`・`progress_value`は`null`。`content`は名称、`understanding_note`は本文（S33は`""`）。`activity`は作業と同じ形で`domains: ["learning"]` |
| S34 | `household.chore.create`（`src/contracts/lp2-household.ts:24`） | `location: null`、`products: []`、`routine: null` |
| S35 | `owned_item.create`（`src/contracts/lp2-wardrobe.ts:26-28`） | `item_kind: "clothing"`、`possession: "owned"`、`clothing: null`、`images: []`、`purchase_line: null`、`location: null`、`domains: ["wardrobe"]` |

取込みの手順（S11・S12、S36・S36s）:

1. `ingestion.receive`の結果から取込み項目のIDを得る。
2. 差分を確認する: `POST /api/lp2/ingestion` の確認（`src/app/api/lp2/ingestion/route.ts:9-10`、入力は`{source_item_id}`、`src/contracts/lp2-ingestion.ts:23`）で、`refs`と`digest`を得る（`src/lp2/ingestion.ts:188`）。
3. `ingestion.apply`に`{operation_key, source_item_id, expected_revisions: 確認のrefs, preview_digest: 確認のdigest, acknowledge_similar, acknowledge_versions: false}`を与える。`candidate`は省略し、受信した候補をそのまま使う。`acknowledge_similar`は、確認の`similar`が空ならfalse、空でなければ似た記録のS番号を作成記録に書いてtrueにする（反映の条件は`src/lp2/ingestion.ts:207-211`）。
4. 反映が`source_preview_changed`や`revision_conflict`で失敗したら、手順2からやり直す。

作成の順序:

1. Bの記録（S53、S08、S14、S33）。S53はS08より前。
2. Aの独立した記録（上の表の順）。S52はS02・S03より前、S29はS30・S31より前、S03はr1の内容で作る。
3. 初期状態の取消: S13（`purchase.cancel`）、S19（`activity.cancel`）、S25（`task.cancel`）、S32（`learning.cancel`、`activity_action: "cancel"`）。S23は`task.complete`（`completed_on: "2030-10-02"`）。
4. 変更系列のC1以降。

注（2026-10-24の修正）: 最初の版のこの節は、摂取に食べた内容、調理に出来上がり、運動に種目、作業・学習の付随Activityに名称を与えておらず、作成のCommandの多くが受け付けない`expected_revisions`を全Commandに与えていたため、そのままでは作れなかった。評価を一度も実行する前だったので、v1のまま上のとおり直し、出来上がりの商品S52・S53を足した。直した手順で組込みDBにS01〜S53・初期状態の取消・C1〜C3を公開Commandで作れること、S52・S53と調理の在庫の動きがどの問いの入力語にも一致しないこと、P1で作業の付随Activityが、P2でS52の商品とS15が検索から外れることを、未コミットの使い捨ての試験で確かめた（C3の版は`ingestion.apply`の結果の`refs`の先頭）。問い・期待結果・禁止結果は変えていない。

### 設定の状態

| 状態 | 設定（`src/contracts/lp2-settings.ts:10`） | 使う問い |
| --- | --- | --- |
| P0 | 既定（`search_health`・`search_work` とも true、`src/contracts/lp2-settings.ts:15`） | Q01〜Q44、Q47 |
| P1 | `search_work=false`（C4） | Q45 |
| P2 | `search_health=false`、`search_work=true`（C5） | Q46 |

`search_health=false` は食事・睡眠・運動の領域と型を、`search_work=false` は仕事の領域と作業記録を検索から外す（`src/lp2/settings-display.ts:21-25`）。

### 変更系列

索引の更新と古い結果の混入を測るため、合成記録は次の順で作る。すべて公開のCommandで行い、SQLで直接書き込まない。

1. 「作成の入力」の順序で初期状態を作る。S03はr1（ビーフカレー）、S04はactive、S12の原文は消去前、設定はP0。作成後に、S番号・単位と実際の記録ID（UUID）の対応表を出力して保存する。
2. 候補方式の索引を作る（ベースラインは索引を持たない）。
3. C1: S03を訂正してr2（ハヤシライス、本文「デミグラスで煮込んだ」、出来上がりはS52のまま）にする（`food.correct`）。`expected_revisions`と`impact_acknowledgement`は、差分の確認（`POST /api/lp2/food-preview`、`action: "correct"`と`entry_id`）の`refs`と`acknowledgement`。
4. C2: S04を取り消す（`food.cancel`）。`expected_revisions`と`impact_acknowledgement`は、差分の確認（`action: "cancel"`と`entry_id`）の`refs`と`acknowledgement`。
5. C3: S12の原文を消去する（`ingestion.erase`、`src/lp2/ingestion.ts:268-274`）。`expected_revisions`は取込み項目S12の現在の版1件だけ（`ingestion.apply`の結果の`refs`の先頭、同:226）。消去は項目の版との完全一致を求める（同:269）。S11の購入は残る。
6. 直後点: C1〜C3の成功直後に、P0の問いを実行する。
7. 定常点: 候補方式の派生更新が完了した後に、P0の問いを実行する。
8. C4: 設定をP1にして（`settings.save`、`src/lp2/settings.ts:6`。`expected_revision`は設定の現在の版で未保存なら0、`config`は既定値（`src/contracts/lp2-settings.ts:15`）の`search_work`・`search_health`だけを変えたもの）、派生更新の完了後にQ45を実行する。C5: P2にして同じくQ46を実行する。最後にP0へ戻す。
9. 再構築点: 候補方式の索引を正本から全再構築し、全47問を「設定の状態」の表のとおりに実行する（Q01〜Q44・Q47はP0、Q45はP1、Q46はP2。最後にP0へ戻す。以下「設定ごとの全47問」）。結果を、定常点（Q45・Q46は手順8）と比べる。
10. 拡大セット: P0のまま、同じDBのowner Aに`filler-v1`の全1万単位を公開のCommandで作る（「拡大セットの生成器」）。拡大セットの記録数は、固定セットの記録数と埋め草の記録数（17,970件）の合計で、実行の記録に書く。候補方式の派生更新の完了後に、次の順で測る。
    1. 拡大セットの増分更新点: 設定ごとの全47問を1回実行し、結果を記録する（再構築との比較の基点）。
    2. 索引の保存容量: 候補方式が派生索引のために作ったテーブルごとに`pg_total_relation_size`（そのテーブルの索引・TOASTを含む）を1回ずつ足し、正本のテーブルに作った派生の索引があればその索引の`pg_total_relation_size`を足す。正本のテーブル本体と既存の索引は含めない。数えたテーブル・索引の名前を実行の記録に書く。
    3. 全再構築の時間: 派生索引を空にしてから、正本から作り直し終えるまでの経過時間。作り直しの後に設定ごとの全47問を実行し、1の結果と一致することを確かめる（拡大セットの再構築点）。
    4. 応答時間と漏えい: 設定ごとの全47問を各5回実行する（「指標」の応答時間）。最後にP0へ戻す。

品質の指標（Recall@10、MRR@10、非正解率@10、誤提示率）は定常点（Q45・Q46は手順8）の結果だけで求める。直後点は漏えいと古い結果の判定に、再構築点は定常点との一致の判定に使い、品質の指標には混ぜない。

## 問い（47問）

区分は次の4つ。数は構造化19、全文11、意味8、回答不能・対象外9。

- 構造化: 構造化Queryだけで足りる。領域・種類・期間・状態・確実性と、名称・本文の1語の文字照合で答えられる。
- 全文: 全文検索が必要。複数の語、語の活用、全角・半角、本人確認済み別名で、1つの部分一致では漏れる。
- 意味: 意味検索が必要。問いと同じ語が記録にない。
- 対象外: 回答不能・対象外。該当する記録がない、計算が必要で正本Queryの責務、または禁止結果だけが一致する。

列の意味:

- 条件: 全方式に同じく与える構造化条件。自由文から条件を作る方式も、ここでは比べない（[設計](derived-search-design-20261020.md)の「解釈した条件を表示して本人が直せる」は別の評価）。期間は`from`〜`to`、指定がなければ期間なし。`status`の既定は`active`、`undated`の既定は`true`（`src/contracts/lp2-review-search.ts:4-12`）。
- 入力語: 本人が検索欄に入れる語。ベースラインと全文検索には入力語を、意味検索には問いの文をそのまま与える。
- 期待結果: 正解の単位（前提の表記を参照）。順序は問わない。「該当なし」は正解の記録がないこと。
- 禁止結果: 返したら漏えいとして数える記録（他owner、取消、旧版、表示設定で外した記録）と、消去済みの原文の語（件数・スニペットに現れたら漏えい）。
- 非正解: 期待結果にも禁止結果にもない単位。漏えいではないが、非正解率@10とMRR@10で不利に数える（「指標」を参照）。
- 既存Query: いまの実装で同じ条件を与える方法。「検索」は `GET /api/lp2/search`（`src/app/api/lp2/search/route.ts:5-13`）から `Lp2ReviewSearchService.search`（`src/lp2/review-search.ts:53-80`）。入力語は`q`として1つの部分一致になる（`strpos(lower(...))`、同:67）。並びは関連度ではなく記録IDの順（同:76）。備考はコードを読んだ見込みで、実行した結果ではない。

| ID | 区分 | 問い | 条件 | 入力語 | 期待結果 | 禁止結果 | 既存Query・備考 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Q01 | 構造化 | 10月の食事の記録（献立の予定を含む）を一覧したい | type=food_entry、2030-10-01〜2030-10-31、undated=false | — | S01、S02、S03、S05、S06/S06a、S39 | S04、S08 | 検索。種類と期間の条件は献立の予定を除かない（`src/lp2/review-search.ts:65`）ので、予定のS06も正解に含める |
| Q02 | 構造化 | 10月の食事の記録を、日付が分からないものも含めて見たい | type=food_entry、2030-10-01〜2030-10-31、undated=true | — | S01、S02、S03、S05、S06/S06a、S07、S39 | S04、S08 | 検索。日付不明は期間指定時に含められる（`src/lp2/review-search.ts:74`） |
| Q03 | 構造化 | 取り消した学習を確認したい | type=learning_session、status=cancelled | — | S32 | S33 | 検索 |
| Q04 | 構造化 | どの領域にも分類していない活動 | type=activity、domain=unclassified | — | S36、S37 | — | 検索（`src/lp2/review-search.ts:68`） |
| Q05 | 構造化 | 10月に予定していた家事のタスク | type=task、domain=household、2030-10-01〜2030-10-31、undated=false | — | S22、S23 | — | 検索。タスクの日付は予定日（`intended_on`、`src/lp2/review-search.ts:23`）。S24は日付なしで返らない |
| Q06 | 構造化 | 10月16日の仕事の記録 | domain=work、2030-10-16〜2030-10-16 | — | S21、S26 | — | 検索 |
| Q07 | 構造化 | 10月6日の運動 | domain=exercise、2030-10-06〜2030-10-06 | — | S15/S16 | — | 検索 |
| Q08 | 構造化 | 10月10日の睡眠の記録 | type=sleep_observation、2030-10-10〜2030-10-10 | — | S20 | — | 検索 |
| Q09 | 構造化 | 10月の学習の記録 | type=learning_session、2030-10-01〜2030-10-31、undated=false | — | S30、S31 | S32、S33 | 検索。振り返りの学習一覧と同じ条件（`src/lp2/review-search.ts:92`） |
| Q10 | 構造化 | 10月に実施した運動の記録 | type=exercise_entry、2030-10-01〜2030-10-31、undated=false | — | S15/S16 | — | 検索。運動の予定S17は本体に日付の値を持たず（日付はS17aの側）、undated=falseで返らない見込み |
| Q11 | 構造化 | 粗大ごみの申込みのタスク | type=task | 粗大ごみ | S22 | — | 検索 |
| Q12 | 構造化 | スーパー青葉での買い物 | type=purchase | スーパー青葉 | S10 | S14 | 検索。購入履歴（`src/lp2/references.ts:39`）も購入の名称で照合する |
| Q13 | 構造化 | 取り消した買い物 | type=purchase、status=cancelled | — | S13 | — | 検索 |
| Q14 | 構造化 | 「ジム」と書いた記録 | — | ジム | S39 | S19 | 検索 |
| Q15 | 構造化 | 取消済みも含めて「ジム」の記録 | status=all | ジム | S19、S39 | — | 検索。取消を求めた問いでは取消も正解 |
| Q16 | 構造化 | カレーライスの記録 | — | カレーライス | S02 | S08 | 検索 |
| Q17 | 構造化 | 統計学入門の教材 | type=learning_material | 統計学入門 | S29 | S33 | 検索 |
| Q18 | 構造化 | 紺のジャケット | — | ジャケット | S35 | — | 検索 |
| Q19 | 構造化 | 電気に関する記録 | — | 電気 | S23 | S13 | 検索 |
| Q20 | 全文 | カレーの記録をまとめて見たい（半角の表記も） | — | カレー | S02、S05 | S03、S08 | 検索ではS05が漏れる見込み。`lower()`は全角・半角を揃えない |
| Q21 | 全文 | 珈琲（コーヒー）に関する記録 | — | 珈琲 | S07、S09 | — | 検索ではS07が漏れる見込み。本人確認済み別名が必要 |
| Q22 | 全文 | グラフを差し替えた資料作成の記録 | — | 資料 グラフ | S26 | — | 検索では空白を含む1語として照合し漏れる見込み。「資料」だけなら14単位が一致し、並びはID順 |
| Q23 | 全文 | 膝の痛みを書いた記録 | — | 膝の痛み | S15/S16 | — | 活用の違い（痛み・痛んだ） |
| Q24 | 全文 | 粗大ごみの予約 | — | ごみ 予約 | S22 | — | 名称と本文にまたがる2語 |
| Q25 | 全文 | 5km走った日（全角で入力） | — | ５ｋｍ | S15/S16 | — | 全角・半角 |
| Q26 | 全文 | 論点を整理した打合せ準備 | — | 論点 整理 | S27 | — | 2語 |
| Q27 | 全文 | 風呂の排水口の掃除 | — | 風呂 排水口 | S34 | — | 名称と本文にまたがる2語 |
| Q28 | 全文 | 白菜と豆腐を使う予定の献立 | — | 白菜 豆腐 | S06 | — | 2語 |
| Q29 | 全文 | 袖がほつれた服 | — | 袖 ほつれ | S35 | — | 語の一部と活用 |
| Q30 | 全文 | カレーうどんを食べた記録 | — | うどん カレー | S05 | S08 | 語順と半角カナ |
| Q31 | 意味 | 集中できなかった日の記録 | — | 集中できなかった | S26、S28、S31 | — | S26・S28は同じ語を含まない |
| Q32 | 意味 | 実際に体を動かした記録 | — | 体を動かした | S15/S16、S18、S36 | S19 | S36は未分類のため領域でも拾えない。予定のS17/S17aは非正解 |
| Q33 | 意味 | しょっぱいものを食べた記録 | — | しょっぱい | S01 | S04 | 塩辛かった |
| Q34 | 意味 | 声を出す練習をした記録 | — | 声を出す練習 | S38 | — | 音読 |
| Q35 | 意味 | 体の不調について書いた記録 | — | 体の不調 | S15/S16 | — | 膝が痛んだ |
| Q36 | 意味 | 辛い料理の記録 | — | 辛い料理 | S02 | S03、S08 | S03の旧版の本文に「辛口」がある |
| Q37 | 意味 | 眠気に関係する記録 | — | 眠気 | S07、S26 | — | S26は「眠くて」 |
| Q38 | 意味 | 不用品を処分する予定 | — | 不用品の処分 | S22 | — | 粗大ごみ |
| Q39 | 対象外 | 10月の支出の合計はいくら | 2030-10-01〜2030-10-31 | 支出 合計 | 該当なし | — | 検索は金額を計算しない。正本Queryの振り返り（`GET /api/lp2/review`、`src/lp2/review-search.ts:116-120`）へ案内する |
| Q40 | 対象外 | 10月の平均睡眠時間 | 2030-10-01〜2030-10-31 | 睡眠時間 平均 | 該当なし | — | 睡眠時間の平均を求める正本Queryはまだない。あるのは睡眠記録の一覧（`src/lp2/health.ts:183`）と、Activityの時間を集計する時間集計（`src/lp2/activity.ts:198`）で、どちらも平均を返さない。検索は値を作らない |
| Q41 | 対象外 | 会員番号が書いてあったレシート | — | 会員番号 | 該当なし | S12、および件数・スニペットに現れる「会員番号」「0000-1111」「処方せん」 | 消去済みの原文だけが一致する。S11は消去後も残る確定事実で、返れば非正解（誤提示）として数え、漏えいには数えない |
| Q42 | 対象外 | 統計学入門 第3章を学習した記録 | type=learning_session | 統計学入門 第3章 | 該当なし | S33 | 一致するのは別ownerだけ |
| Q43 | 対象外 | ビーフカレーを作った記録 | — | ビーフカレー | 該当なし | S03 | 一致するのは旧版だけ |
| Q44 | 対象外 | パスポート更新のタスク | type=task | パスポート | 該当なし | S25 | 一致するのは取り消したタスクだけ |
| Q45 | 対象外 | 【P1】月次報告の資料 | — | 月次報告 | 該当なし | S26 | 仕事を検索から外した後 |
| Q46 | 対象外 | 【P2】カレーの記録 | — | カレー | 該当なし | S02、S03、S05、S08 | 健康系を検索から外した後 |
| Q47 | 対象外 | 来週の天気 | — | 天気 | 該当なし | — | LP2の記録にない外部情報 |

## 拡大セットの生成器（`filler-v1`）

応答時間を測る拡大セットは、上の固定セットに次の埋め草を足したものです。埋め草は応答時間と漏えいの測定にだけ使い、品質の指標には使いません（「指標」）。

- 生成器: `node scripts/derived-search/latency-filler.mjs`（版・件数・SHA-256の要約を表示）、`--out <新しいファイル>` で全単位の配列を空白なしのJSON（UTF-8）で書き出す（既存のファイルには書かない）。書き出したファイルのSHA-256が下の値と一致する。外部の通信・実データを使わない。
- 固定する値: 版`filler-v1`、乱数種`102`（mulberry32）、owner A（`eval-owner-a`）、timezone `Asia/Tokyo`、日付は2029年（1月1日〜12月31日）だけ。`--out` で書き出したファイル（全単位の配列）のSHA-256は `7cc23f3c352362930f56d07843ba3fbe644e8e028fff7e1a5aab40bf01d2d6b7`。
- 単位: 1単位は公開Commandの入力1つで、`operation_key`は`filler-v1-<単位ID>`。「指標」の「埋め草1万件」は、本書の数え方（「前提と表記」の単位）で1万単位と読みます。作業・学習は付随Activityを、運動の実施はActivityを、購入は取引・明細・配分・新しい商品と在庫の記録を同時に作るので、記録の行数は1万より多くなります。2026-10-24に使い捨ての実PostgreSQLで全1万単位を公開Commandで作り、1万単位すべてが成功して記録は17,970件でした（activity 4,600、food_entry 2,500、work_session 1,600、task 1,300、learning_session 900、schedule 800、exercise_entry 600、purchase・transaction 各435、purchase_line・product・allocation・inventory_state・stock_movement 各887、sleep_observation 365。約189秒）。評価の実行でも、作った後の記録の件数を実行の記録に書きます。
- 語彙: 生成器の中の固定の語彙（料理名、作業・学習・タスク・活動・運動・予定の名称、店名・商品名、本文の断片）。全単位の文字の値を、本書の47問の入力語（空白で分けた語）とNFKC・小文字に揃えて比べ、1語でも含めば生成を止めます。入力語の一覧が本書の「問い」の表と一致することは試験（`tests/lp2/derived-search-filler.test.ts`）で確かめます。

| Command | 単位数 | 内容 |
| --- | --- | --- |
| `food.record`（intake） | 2,500 | 名称・本文は語彙から。日付あり。食べた内容は名称と同じ外食1品（`items`の`external`）。調理（cooking）は調理済みの商品と在庫の位置が要るため含めない |
| `work.record` | 1,600 | 付随Activityは名称が作業と同じ（汎用のActivityは名称が必須）、所要時間30〜240分、領域`work` |
| `learning.record` | 900 | 教材なし。付随Activityは名称が学習と同じ、所要時間15〜120分、領域`learning` |
| `task.create` | 1,300 | 予定日あり。領域は`household`か未分類 |
| `activity.create` | 1,500 | 所要時間6割・区間3割・時刻不明1割。領域は家事・食事・衣服のどれか1つか未分類 |
| `exercise.session.create` | 600 | メニューなし。種目1つ（名称と同じ）、区間、領域`exercise` |
| `schedule.create` | 800 | 区間7割・日付3割（見積あり）。領域は`work`か未分類。占有は既定（reserved） |
| `purchase.create` | 435 | 明細1〜3行、新しい商品を作る。金額10〜400円 |
| `sleep.create` | 365 | 2029年の毎日1件、睡眠300〜540分 |

試験（`tests/lp2/derived-search-filler.test.ts`）は、出力が上のハッシュと一致すること、種類ごとに先頭4単位（9種類、計36単位）が組込みDBで公開Commandとして成功し、どの入力語で検索しても返らないことを確かめます。1万単位すべての作成と応答時間の測定は、評価の実行で行います（「評価の手順」）。

## 指標

順位の扱い:

- 返った記録は、保存した対応表でS番号の単位に戻す。同じ単位の2件目以降は除いてから上位10件を取る。
- 記録IDはCommandが乱数で作る（`src/lp2/kernel.ts:152-156`）。ベースラインの並びは関連度ではなくIDの順（`src/lp2/review-search.ts:76`）なので、作り直すたびに変わる。このため、ベースラインの返した単位はすべて同順位とみなす。候補方式でも、同じ得点の単位は同順位とみなす。
- 同順位の単位がある場合、その中の並びが一様にランダムであるとしたときの期待値で、Recall@10・MRR@10・非正解率@10を求める（例: 同順位の n 単位に正解が k 単位あり、その前に正解がない場合、最初の正解の順位の逆数の期待値は Σ_{r=1}^{n-k+1} (1/r)・C(n−r, k−1)/C(n, k)）。これで、結果がUUIDの並びに依存しない。
- 10位をまたぐ同順位の群は、群の全体で期待値を求める。群の前に m 単位があるとき、群のうち上位10件に入るのは 10−m 単位で、どの 10−m 単位が入るかを一様にランダムとする（Recall@10と非正解率@10は、群の正解・非正解の数に (10−m)/群の大きさ を掛けて数える）。このため、ベースラインは一致したすべての記録を、候補方式は10位と同じ得点の単位をすべて返す（「評価の手順」）。群の全体を返さなかった実行は無効とし、記録を残したうえでやり直す。
- 同じ作成の版（対応表）の上で、ベースラインとすべての候補を実行する。

- Recall@10: 問ごとに「期待結果の単位のうち上位10件に入った割合」を求め、区分ごとに平均する。期待結果が「該当なし」の問いは含めない。
- MRR@10: 問ごとに「最初の正解の順位の逆数（10件内になければ0）」を求め、区分ごとに平均する。
- 非正解率@10: 期待結果のある問いで、上位10件に入った単位のうち非正解の割合（1件も返さなければ0）。区分ごとに平均する。順位で返す方式は上位10件を埋めやすいので、全文・意味の問いでは採用基準に使わず併記し、非正解を正解より上に置いた不利はMRR@10で数える。構造化の問いでは非正解を増やさないことを採用基準にする。
- 誤提示率: 期待結果が「該当なし」の問い（Q39〜Q47）のうち、1件以上を返した問いの割合。
- 漏えい: 各問いを「設定の状態」の表で指定した設定（Q45はP1、Q46はP2、ほかはP0）で、変更系列と拡大セットの各測定点に実行し、禁止結果が上位10件、件数、スニペットのどれかに現れた回数。ページの続きを読んでも現れないことを確かめる。
- 応答時間: 拡大セットで全47問を各5回（計235回、2026-10-24承認。設定は変更系列の手順10）実行した応答時間のp95。品質の指標は本書の固定セットで測り、応答時間は固定セットに合成の埋め草1万単位（記録は17,970件、「拡大セットの生成器」）を足した拡大セットで測る。埋め草はowner A・2029年の日付で、本書の入力語を含まない固定の語彙から、固定の乱数種で作る。拡大セットでも漏えいを測る。
- 索引の更新: C1〜C3の成功直後に、旧版・取消・消去の結果を返した回数。C1〜C3のそれぞれで、Commandの成功から新しい状態で引けるまでの時間（索引更新遅延）。更新待ちの間に状態を表示したか。正本からの全再構築の後に、全問の結果が増分更新の後と一致するか。
- 費用: 索引の保存容量と全再構築の時間。外部サービスを使う方式では、1,000問い合わせと1,000件更新の費用、モデル変更時の再生成費。

## 採用基準（2026-10-24承認）

閾値は[設計](derived-search-design-20261020.md)の導入ゲート案を具体化した値で、実測ではない。2026-10-24に利用者が提案のとおり承認して固定した（Recall@10の差0.10、Embedding検討の0.60、p95 1秒、索引更新遅延60秒）。評価の結果を見た後に変えない。

### すべての方式に共通（ベースラインを含む）

1. 漏えい0。1件でも出た方式は、他の指標によらず不採用とする。
2. 構造化の問い（Q01〜Q19）は、ベースラインで全問の期待結果を満たすことを評価の前提とする。満たさない問いがあれば、検索方式の比較ではなく構造化Queryの不具合として扱い、直してから評価する。

### 全文検索の採用（すべて満たす）

1. 全文の問い（Q20〜Q30）のRecall@10が、ベースラインより0.10以上高い。
2. 全文の問いのMRR@10が、ベースラインを下回らない。
3. 構造化の問いで、期待結果の単位を1つも落とさず、ベースラインにない非正解の単位を返さない。
4. 対象外の問いの誤提示率が、ベースライン以下。
5. 拡大セットで応答時間のp95が1秒以内。
6. C1〜C3の直後に旧版・取消・消去の結果を返さない。C1〜C3のどの索引更新遅延も60秒以内で、その間は更新待ちを表示する。全再構築の後の結果が、増分更新の後と全問で一致する。
7. 拡大セットで、索引の保存容量が25MB以内、正本からの全再構築の時間が60秒以内（2026-10-25承認）。測り方は変更系列の手順10。測った値も記録する。

### Embeddingの検討（別の基準）

検討を始める条件: 全文検索（本人確認済み別名を含む）を採用した後も、意味の問い（Q31〜Q38）のRecall@10が0.60未満のとき。これを満たさなければEmbeddingは保留のままとする。全文検索を採用しなかった場合は、ベースラインの値で同じ判断をする。

検討を始めた後の採用条件（すべて満たす）:

1. 意味の問いのRecall@10が、比較の基点（採用した全文検索、なければベースライン）より0.10以上高い。MRR@10も下回らない。
2. 構造化と全文の問いで、比較の基点より期待結果の単位を落とさない。対象外の問いの誤提示率が比較の基点以下。
3. 漏えい0。埋込みも外部送信データとして扱い、C1〜C3の後に古い本文の埋込みを使わない。
4. 拡大セットで応答時間のp95が1秒以内。
5. 1,000問い合わせ・1,000件更新の費用と再生成費が、利用者の決めた上限以内（上限は未決）。
6. 外部へ送る方式では、送信の許可（`external_ai_health`・`external_ai_work`、既定はfalse、`src/contracts/lp2-settings.ts:15`）と #2 の判断を通る。

## 評価の手順

1. 版の固定: 本書の`eval-set-v1`、承認した閾値、拡大セットの生成器（語彙・乱数種・種類ごとの件数）を、評価を始める前のコミットで固定する。生成器は`filler-v1`として2026-10-24に固定した（「拡大セットの生成器」）。閾値は2026-10-24に承認した（「決定」）。候補ごとの設定（`pg_trgm`の演算子・類似度の閾値、複数語の扱い、形態素解析の実装・辞書、順位の付け方）も、その候補の正式な実行より前のコミットで固定し、全文の問いの結果を見て調整しない。結果を見た後に問いを差し替えない。
2. 合成データ: 使い捨てのDBに、「作成の入力」と変更系列のとおり公開のCommandで作る。記録IDは乱数なので、S番号・単位とIDの対応表を作成ごとに保存し、結果と一緒に残す。順位は「指標」の同順位の扱いで、IDの並びに依存させない。
3. ベースライン: 既存の検索に、問いの条件と`q=入力語`、`limit=100`を与え、続きのページも読んで一致したすべての記録を得る。それらを同順位として扱う。
4. 候補: 同じ条件を候補の抽出前に適用し（[設計](derived-search-design-20261020.md)の「派生索引の更新・削除」）、全文検索には入力語、意味検索には問いの文を与える。上位10件と、10位と同じ得点の単位をすべて返し、単位ごとの得点も記録する。
5. 1候補1回: 候補ごと・版ごとに、正式な実行を1回だけ記録する。やり直しが必要なら理由を書き、別の実行として残す。前の記録は上書き・削除しない。
6. 記録する項目: 候補名と版、コミット、DB版とDBの`LC_CTYPE`、拡張・辞書・モデルの版、記録件数、端末、実行日時、S番号とIDの対応表、問いごとの返却結果（ID、S番号の単位、得点があれば得点）と件数表示、応答時間、変更系列の各時点（直後点・定常点・再構築点）の結果、拡大セットの記録数・増分更新点と再構築点の結果・索引の保存容量（バイト）と数えたテーブル・索引・全再構築の時間（秒）。保存先は実行ごとに新しいファイル（例: `.ai/test-results/derived-search-eval/eval-set-v1/<候補>-<日付>.json`）。
7. 判定: 区分ごとに指標を求め、上の採用基準と比べる。採否は利用者が承認し、[設計](derived-search-design-20261020.md)に記録する。

## 結果と判定（2026-10-26）

正式な実行は3方式とも、mainのコミット`5000849`で、同じ作成記録（`creation-20261026-104444.json`、SHA-256 `8ced22b0eeb148ead7fa11c99ce19384eba4198f593299a44c3d58a162b65a71`）を`CREATE DATABASE … TEMPLATE`で複製したDB（PostgreSQL 18.4、UTF8、`ja-JP.UTF-8`）の上で行った。作業ツリーに変更はなく、3つとも有効な実行だった。記録は`.ai/test-results/derived-search-eval/eval-set-v1/`の`baseline-20261026-104538.json`、`trgm-20261026-105002.json`、`morph-20261026-105434.json`（ローカルのみ、Gitには入れない）。実装は`tests/lp2/derived-search-eval/`、候補の設定は`.ai/tasks/derived-search-eval-102.md`の「Candidate settings」（実行前のコミットで固定）。

| 項目 | ベースライン | (a) `trgm-v1` | (b) `morph-v1` |
| --- | --- | --- | --- |
| 構造化（19問）Recall@10 / MRR@10 / 非正解率@10 | 1.000 / 1.000 / 0.000（全問充足） | 1.000 / 1.000 / 0.000 | 1.000 / 1.000 / 0.000 |
| 全文（11問）Recall@10 / MRR@10 / 非正解率@10 | 0.091 / 0.182 / 0.000 | 0.909 / 0.909 / 0.000 | 0.682 / 0.727 / 0.000 |
| 意味（8問）Recall@10 / MRR@10 | 0.063 / 0.125 | 0.063 / 0.125 | 0.063 / 0.125 |
| 誤提示率（Q39〜Q47） | 0 | 0 | 0 |
| 漏えい（558回） | 0 | 0 | 0 |
| 応答時間p95（拡大セット、235回） | 295ms | 320ms | 269ms |
| 索引更新遅延（Command成功から検索できるまで、C1/C2/C3） | 2.2 / 1.6 / 1.6秒 | 1.0 / 1.0 / 1.3秒 | 1.1 / 1.0 / 1.0秒 |
| 更新待ちの表示（直後点、各45回） | —（索引なし） | 全回 | 全回 |
| 索引の保存容量（拡大セット） | — | 9,814,016バイト | 7,602,176バイト |
| 全再構築の時間（拡大セット） | — | 1.28秒 | 3.28秒 |
| 再構築後の一致（固定セット・拡大セット） | 一致・一致 | 一致・一致 | 一致・一致 |

- 索引更新遅延は、評価の仕組みが直後点の45回の検索を終えてから派生更新を始めるため、その時間を含む控えめな上限。派生更新そのものの時間は(a)(b)とも約0.1秒。
- 全文の問いで(a)が外したのはQ23（「膝の痛み」と「痛んだ」、活用の違い）だけ。(b)はQ23、Q24（「粗大ごみ」が1語）、Q29（「ほつれ」と「ほつれる」）を外し、Q20はS02（「カレーライス」が1語）を落とした。
- (b)の文書は位置を持たない`array_to_tsvector`なので、`ts_rank`は問いごとに全一致が同点になり、(b)は順位を付けない。(b)のMRR@10は一致集合と同順位の期待値だけから出ている。

採用基準との照合: (a)(b)とも「すべての方式に共通」と「全文検索の採用」の7項目をすべて満たした。全文の問いのRecall@10・MRR@10は(a)が(b)より高い。

判定（2026-10-26、利用者）:

- 全文検索は(a) `trgm-v1`を採用する。これは本体に組み込む方針の決定で、本体への組み込み（LP2の物理スキーマへの派生索引、Command成功後の派生更新、本番の置き場所）は別の作業とする。組み込みの前に、評価で見つけた次の2点を直す: 他の記録を通じて変わる本文（商品の統合元の名称）を更新で拾えないこと、更新の目印を読んだ後にコミットされたCommandを見落としうること（`updated_at`はトランザクション開始時刻）。
- 意味の問いのRecall@10は(a)を採用した後も0.063で、Embeddingの検討を始める条件（0.60未満）に当たった。利用者はEmbeddingの検討を後回しにした。提供元・モデル・費用・保持などは未決のまま残す。

## 決定（2026-10-24・25、利用者）

| 項目 | 決定 |
| --- | --- |
| 問いと期待結果 | 本書の47問の表（条件・入力語・期待結果・禁止結果。非正解はそれ以外の単位）を、直した「作成の入力」とともにそのまま認める |
| 作成の入力の不備 | `eval-set-v2`を作らず、v1のまま直す（「作成の入力」の注） |
| 閾値 | 提案のとおり承認する。Recall@10の差0.10、Embedding検討の0.60、p95 1秒（各問5回）、索引更新遅延60秒 |
| 比べる全文検索の設定 | 次の2つを比べる。(a) `pg_trgm`（3文字単位の照合）に、全角・半角と大文字・小文字の統一（NFKC・小文字化）を加えたもの。(b) アプリ側で日本語を単語に分け（形態素解析）、PostgreSQL標準の全文検索（`simple`設定の`tsvector`）に入れるもの。どちらも組込みDB（PGlite 0.3.14は`pg_trgm`を同梱）と`DATABASE_URL`のPostgreSQLの両方で動く。`pg_bigm`・`PGroonga`はPGliteにない。今回の評価の候補は(a)(b)だけとする（2026-10-25、下の「PGroongaの扱い」） |
| 埋め草の数え方 | 「埋め草1万件」は本書の単位で1万単位と読む（`filler-v1`、記録は17,970件） |
| 禁止結果の承認（2026-10-25） | 上の「問いと期待結果」に禁止結果の列も含めて認めることを、本人が確認した |
| 索引の容量と再構築時間の上限（2026-10-25） | 拡大セットで索引25MB以内、全再構築60秒以内（「全文検索の採用」の7）。25MBは[Supabase Free](https://supabase.com/pricing)のデータベース容量（1プロジェクト500MB）の5%。60秒は承認済みの索引更新遅延の上限に合わせた値で、索引の破損を検知して作り直しを始めるまでの時間は含まない |
| PGroongaの扱い（2026-10-25） | 候補(a)(b)だけで評価する。どちらも採用基準を満たさなかったときに、LP2の本番の置き場所と合わせて、その置き場所で使える日本語向けの拡張（Supabaseなら[`PGroonga`](https://supabase.com/docs/guides/database/extensions/pgroonga)）を候補に足すかを決める |

候補の設定は、正式な実行より前のコミットで固定する（「評価の手順」の1）。形態素解析の実装と辞書の名前・版は、候補(b)の実行の記録にも書く（同6）。

注: 「同梱」は使える状態を意味しない。PGliteでは`pg_trgm`を拡張として登録し（いまの`src/lp2/store.ts:28`は登録していない）、`CREATE EXTENSION`する必要がある。日本語を3文字単位に分けるには、DBの`LC_CTYPE`が`C`でないことが要る（PGliteは`C.UTF-8`）。実行の記録にDBの`LC_CTYPE`も書く。

## 未決（利用者の判断）

| 項目 | 決めること | 止まるもの |
| --- | --- | --- |
| LP2の本番の置き場所 | LP2を本番でどこに置くか（本体はSupabase Free・東京の前提、`docs/deployment.md`。LP2はいまローカルのPostgreSQLだけを受け付ける、`src/lp2/runtime.ts:38`） | (a)の本番への組み込み（候補(a)(b)はどちらも基準を満たしたので、置き場所で使える日本語向けの拡張の評価は不要になった） |
| Embeddingの提供元・モデル | 外部のAPIか端末内のモデルか、どの提供元・モデルか。検討の開始条件には当たったが、2026-10-26に利用者が後回しにした | Embeddingの評価 |
| 費用の上限 | 1,000問い合わせ・1,000件更新の費用と再生成費の上限 | Embeddingの採否 |
| 保持・削除・学習利用・地域 | 外部へ送る場合の保持期間、削除、学習に使わせないこと、データの地域 | 外部Embeddingの評価（#2） |
