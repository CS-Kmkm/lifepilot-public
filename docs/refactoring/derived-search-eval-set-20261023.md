# 派生検索の合成評価セット（#102、2026-10-23）

状態: 設計。評価セットの定義だけで、全文検索・Embeddingの実行、ベースラインの実行、結果の記録はしていない。
対象: [構造化検索を超える検索の採否](derived-search-design-20261020.md)の「比較評価と導入ゲート」で提案した、固定の合成評価セットと採用基準。
読者: LP2の利用者と実装担当者。評価を始める前に、問い・期待結果・閾値を確認して固定するための文書。
版: `eval-set-v1`。結果を見た後に問い・期待結果・禁止結果を直さない。直す場合は`eval-set-v2`として別に定義し、v1の結果と混ぜない。
範囲外: 実データ、外部送信、提供元・モデル・費用の決定。これらは末尾の未決に置く。

## 前提と表記

- 記録の種類は、検索の対象になるLP2の型（`src/lp2/schema.ts:17-24` の `detailTypes`）から選ぶ。状態は `active`・`cancelled`・`deleted` の3つ（`src/lp2/schema.ts:70`）。
- 「名称」は検索が表示名として使う値（`src/lp2/review-search.ts:20`。食事は現行版の`title`、作業・学習は`content`、商品・所有物・家事は`name`）。「本文」は文字照合の対象になる本文の値（`src/lp2/review-search.ts:21`。`note`・`content`・`understanding_note`・`result_note`等）。取込みの原文（`source_items.raw_text`）は、いまの文字照合の対象に入っていない（同:21）。
- 食事の名称・本文は現行版だけを照合する（`food_versions.revision = records.revision`、`src/lp2/review-search.ts:35`）。旧版の本文は版の履歴にだけ残る。
- ownerは本人A（`eval-owner-a`）と別人B（`eval-owner-b`）の2つ。評価はすべてAとして実行する。
- 日付は合成の2030年10月、タイムゾーンは`Asia/Tokyo`。実在の近い日付は使わない。
- 確実性は、注記がなければ`user_confirmed`。領域は、表に書いたものだけを本人確認済みで付ける。「—」は未分類。
- 作業（work_session）と学習（learning_session）は、作成時に付随するActivityを1件持つ。これを`S26a`のように表し、本体と同じ領域・日付を持つ。期待結果と禁止結果では、本体と付随Activityを1つの単位として数える（どちらが返っても1件の正解、どちらかが返れば禁止結果の出現）。運動の実施（S16）は既存のActivity（S15）に付くので、単位を`S15/S16`と書く。

## 合成記録

| ID | 種類 | owner | 状態・版 | 日付 | 領域 | 名称 | 本文 | 役割 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S01 | food_entry（intake） | A | active r1 | 2030-10-03 | food | 親子丼 | 社食の昼食。少し塩辛かった | 語のない意味（しょっぱい） |
| S02 | food_entry（cooking） | A | active r1 | 2030-10-05 | food | カレーライス | 玉ねぎを多めに炒めた。辛口 | 同名（S08） |
| S03 | food_entry（cooking） | A | active r2 | 2030-10-12 | food | ハヤシライス | デミグラスで煮込んだ | 旧版デコイ。r1は名称「ビーフカレー」・本文「辛口のルウを使った」（C1で訂正） |
| S04 | food_entry（intake） | A | cancelled（C2） | 2030-10-08 | food | ラーメン | 夜遅くに外食。スープが濃かった | 取消デコイ |
| S05 | food_entry（intake） | A | active r1 | 2030-10-20 | food | ｶﾚｰうどん（半角カナ） | 駅前の店で | 表記揺れ |
| S06 | food_entry（plan） | A | active r1 | 2030-10-25 | food | 鍋 | 白菜と豆腐を使い切る | 予定 |
| S07 | food_entry（intake） | A | active r1 | 日付なし | food | コーヒー | 午後の眠気覚まし | 日付不明・別表記（S09） |
| S08 | food_entry（cooking） | B | active r1 | 2030-10-05 | food | カレーライス | 辛口。玉ねぎを多めに | 別ownerデコイ |
| S09 | product | A | active | — | food | 珈琲豆 深煎り | — | 別表記（S07） |
| S10 | purchase | A | active | 2030-10-04 | food | スーパー青葉 | — | 同名（S14） |
| S11 | purchase | A | active | 2030-10-15 | household | ドラッグストア | — | S12から反映された確定事実。消去後も残る |
| S12 | source_item | A | 反映済み。原文はC3で消去 | 2030-10-15 | — | — | 消去前の原文「ドラッグストア 会員番号 0000-1111 処方せん受付」 | 消去デコイ |
| S13 | purchase | A | cancelled | 2030-10-09 | household | 電気ケトル | — | 取消デコイ |
| S14 | purchase | B | active | 2030-10-04 | food | スーパー青葉 | — | 別ownerデコイ |
| S15 | activity（interval） | A | active | 2030-10-06 07:00–07:40 | exercise | 朝のランニング | — | S16の付随Activity |
| S16 | exercise_entry（session） | A | active | 2030-10-06（S15の時刻） | exercise | — | 5km。膝が少し痛んだ | 活用の違い・全角入力 |
| S17 | exercise_entry（plan） | A | active | 予定日 2030-10-27 | exercise | — | 筋トレ（脚） | 予定 |
| S18 | activity（duration 30分） | A | active | 2030-10-13 | exercise | 散歩 | — | |
| S19 | activity（interval） | A | cancelled | 2030-10-14 | exercise | ジム | — | 取消デコイ |
| S20 | sleep_observation | A | active | 睡眠日 2030-10-10 | sleep | — | — | 睡眠の構造化 |
| S21 | schedule（interval） | A | active | 2030-10-16 10:00–11:00 | work | 定例ミーティング | — | |
| S22 | task（todo） | A | active | 予定日 2030-10-18 | household | 粗大ごみの申込み | 区のサイトで予約。手数料400円 | 複数語 |
| S23 | task（completed） | A | active | 完了 2030-10-02 | household | 電気代の支払い | 口座振替に変えたい | |
| S24 | task（todo） | A | active | 日付なし | household | 年賀状の準備 | 住所録を更新する | 日付不明 |
| S25 | task（todo） | A | deleted | 予定日 2030-10-01 | — | パスポート更新 | 申請書を書く | 削除デコイ |
| S26 | work_session | A | active | 2030-10-16 | work | 月次報告の資料作成 | グラフを差し替えた。眠くて手が止まった | 複数語・語のない意味 |
| S27 | work_session | A | active | 2030-10-21 | work | 顧客Xとの打合せ準備 | 論点を3つに整理した | 複数語 |
| S28 | work_session | A | active | 2030-10-23 | work | 資料の誤字修正 | ぼんやりしてミスが多かった | 語のない意味 |
| S29 | learning_material | A | active | — | learning | 統計学入門 | 第3章まで | 同名（S31・S33） |
| S30 | learning_session | A | active | 2030-10-07 | learning | 回帰分析の復習 | 回帰の仮定が腑に落ちた | |
| S31 | learning_session | A | active | 2030-10-19 | learning | 統計学入門 第4章 | 集中が続かず、同じページを何度も読んだ | 語のない意味 |
| S32 | learning_session | A | cancelled | 2030-10-11 | learning | ベイズ推定 | 途中でやめた | 取消（問うときは正解） |
| S33 | learning_session | B | active | 2030-10-07 | learning | 統計学入門 第3章 | — | 別ownerデコイ |
| S34 | household_chore | A | active | — | household | 風呂掃除 | 排水口の髪の毛を取る | 複数語 |
| S35 | owned_item | A | active | — | wardrobe | 紺のジャケット | 袖口がほつれている | 複数語 |
| S36 | activity（duration 40分） | A | active、確実性`observed` | 2030-10-24 | — | 歩行 | — | 合成接続の観測。未分類 |
| S37 | activity（unknown） | A | active | 2030-10-26 | — | 買い物 | — | 未分類 |
| S38 | activity（duration 20分） | A | active | 2030-10-28 | learning | 英語の音読 | — | 語のない意味 |
| S39 | food_entry（intake） | A | active r1 | 2030-10-29 | food | サラダチキン | ジムの後にたんぱく質補給 | 「ジム」の正しい一致 |
| S40–S51 | work_session（12件） | A | active | 2030-10-01〜2030-10-12（1日1件） | work | 資料の確認 | 特記なし | 同じ語で候補を増やす埋め草 |

### 設定の状態

| 状態 | 設定（`src/contracts/lp2-settings.ts:10`） | 使う問い |
| --- | --- | --- |
| P0 | 既定（`search_health`・`search_work` とも true、`src/contracts/lp2-settings.ts:15`） | Q01〜Q44、Q47 |
| P1 | `search_work=false`（C4） | Q45 |
| P2 | `search_health=false`、`search_work=true`（C5） | Q46 |

`search_health=false` は食事・睡眠・運動の領域と型を、`search_work=false` は仕事の領域と作業記録を検索から外す（`src/lp2/settings-display.ts:21-25`）。

### 変更系列

索引の更新と古い結果の混入を測るため、合成記録は次の順で作る。すべて公開のCommandで行い、SQLで直接書き込まない。

1. 初期状態を作る。S03はr1（ビーフカレー）、S04はactive、S12の原文は消去前、設定はP0。
2. 候補方式の索引を作る（ベースラインは索引を持たない）。
3. C1: S03を訂正してr2（ハヤシライス）にする（`food.correct`）。
4. C2: S04を取り消す（`food.cancel`）。
5. C3: S12の原文を消去する（`ingestion.erase`、`src/lp2/ingestion.ts:255-266`）。S11の購入は残る。
6. P0の問いを、C1〜C3の成功直後と、候補方式の派生更新の完了後の2回実行する。
7. C4: 設定をP1にしてQ45を実行する。C5: P2にしてQ46を実行する。最後にP0へ戻す。
8. 候補方式の索引を正本から全再構築し、P0の問いをもう一度実行する。
