# R0: LifePilot ユーザージャーニーとデータ所有の検証シナリオ

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](README.md)、継承・置換の判断は[対応表](feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。**。基準は `main` `b93103178b185a92e8efa16f9322dc3a175f40b7`。根拠: [元コンセプト](../../.ai/reviews/original-concept.md)、[16画面と正本](r0-feature-traceability.md)、[133 Commands](r0-command-inventory.md)。URLは [ADR](r0-architecture-decisions.md) 案。以下は**将来の横断利用の受入れフロー**で、現行の16ページUIですべて実現できていると断定しない。

## J-01 食事→献立・在庫・買い物→購入→支出→栄養レビュー

| 段階 | 領域のUI/将来の移動先 | 正本/Command/表示 | 失敗させてはいけない意味 |
| --- | --- | --- | --- |
| 記録・管理 | `/domains/food` → `/domains/food/stock` | Product/StockEvent、`product.save` | 在庫不明は在庫0でない |
| 計画 | `/domains/food/planning` | MealTemplate/Proposal、`meal.template.*`、`meal.proposal.*` | 提案はMeal実績/支出でない |
| 買い物・行動 | `/domains/food/stock` と `/manage/tasks`（Task関連は採用範囲で） | ShoppingItem、`shopping.add` | 買う予定だけで入庫しない |
| 購入・実績 | `/manage/inventory` と `/manage/finance` | `shopping.purchase` → StockEvent+Expense、金額不明は未確定の規則を尊重 | 二重入庫・二重支出、operation_key再送、Undo |
| 食事・調理実績 | `/domains/food/cooking`、`/domains/food/meals` | `cooking.save`、`meal.confirm`、Consumption | 原材料消費と調理済み品の二重消費を拒否 |
| レビュー | `/domains/food/nutrition` と `/insights/review` | Nutrition、Meal/Expense/StockのRead Query | 欠測/推定を摂取実績に混ぜない |

**現時点の限界**: 一部の献立・在庫候補・購入/消費/栄養の連動は実装済みだが、買い物Task・全体Calendar・全領域費用/時間の一体した自動提案まで完成したとは扱わない。増分追加は[#92](https://github.com/CS-Kmkm/lifepilot/issues/92)等へ。

**最小回帰**: [meal-candidates.test.ts](../../tests/meal-candidates.test.ts)、[meal-expense.test.ts](../../tests/meal-expense.test.ts)、[cooking.test.ts](../../tests/cooking.test.ts)、[finance.test.ts](../../tests/finance.test.ts)、[nutrition.test.ts](../../tests/nutrition.test.ts)、[meal-expense.spec.ts](../../tests/browser/meal-expense.spec.ts)。

## J-02 定期支払→期限→解約準備Task→支払・契約確認

1. 金銭/定期支払で`Subscription`と契約状態を記録（`subscription.save`）。契約は実取引とは別。
2. 請求回と`PaymentPlan`等の既存の関連を確認（`subscription.bill.next`、`subscription.bill.confirm`等の実行境界）。未確認額は未確認のまま。
3. 全体Calendarでは請求/解約申出期限を`kind:deadline`、`occupiesTime:false`で投影。閲覧・期限の表示だけで請求や支払は確定しない。
4. 解約準備`Task`は全Taskビューにも元Subscriptionからも参照。Taskを`task.complete`してもSubscriptionの解約完了を自動推論しない。
5. 金銭では支払予定・部分充当・`payment.match`等、実取引確認、訂正/再開を別で行う。本人が契約状態を確認したときのみ契約を変更する。

**現時点の限界**: Subscription・請求・Taskの関連処理はあるが、期限の全領域Calendar表示は[#86](https://github.com/CS-Kmkm/lifepilot/issues/86)の新Query画面。現行画面の移動は#85。

**最小回帰**: [subscriptions.test.ts](../../tests/subscriptions.test.ts)、[payments.test.ts](../../tests/payments.test.ts)、[subscriptions.spec.ts](../../tests/browser/subscriptions.spec.ts)、[shortfall-settlement.spec.ts](../../tests/browser/shortfall-settlement.spec.ts)。

## J-03 運動予定→共通Calendar→本人確認した実績→時間・目標のレビュー

1. `/domains/health/exercise`（R2移動後）でExercisePlanを`exercise.plan.add`し、予定を保存。計画の登録だけで実施実績は生じない。
2. `/manage/calendar`（R4以降）で予定として投影。`date-only`と時刻付きイベントを区別する。
3. 実施・短縮・見送り・延期などは`exercise.plan.*`、実績の記録は`exercise.result.*`、両者の照合`exercise.plan.match/unmatch`等の既存Commandに従う。
4. `/domains/health`と`/insights/review`で既知の実績時間と予定時間を**別系列**に表示。記録なしは0分ではない。関連Goalを参照しても勝手に達成扱いにしない。
5. 仕事・学習・家事を含めた汎用`TimeEntry`記録は別機能 [#99](https://github.com/CS-Kmkm/lifepilot/issues/99) に委ねる。

**最小回帰**: [health.test.ts](../../src/modules/application/health.test.ts)、[health.spec.ts](../../tests/browser/health.spec.ts)、[goals.test.ts](../../tests/goals.test.ts)。

## J-04 Inbox・Assistant→候補→確認→Typed Command→元Recordへ戻る

1. `/inbox`で`capture.add` / `/api/capture` により原文を保存。締切・対象商品・Taskとして解釈できない状態でも`InboxItem`として残る。
2. タスク/ルーティンの範囲でだけ、`/assistant`により本人が同意した用途で候補を生成。Assistantの会話履歴はLife Stateの正本にしない。
3. 候補と差分・影響対象・元revisionを提示。拒否（`assistant.reject`）は元Taskに影響しない。
4. `assistant.apply`から既存型付きCommandへ適用する前に、同意・owner・revision/版競合・重複適用・期限などを検査。確認なしに外部送信・金銭/健康操作へ拡張しない。
5. `/search`等から元のTask/Inbox/関連記録へ移動でき、削除/Undo/再取得後も新たな別レコードへすり替わらない。

**現時点の限界**: AssistantはA0のタスク/ルーティン用途。食品・健康・仕事/学習の全領域AI操作やEmbedding検索は[#103](https://github.com/CS-Kmkm/lifepilot/issues/103)/[#102](https://github.com/CS-Kmkm/lifepilot/issues/102)の設計の後に採用判断する。

**最小回帰**: [assistant.test.ts](../../tests/assistant.test.ts)、[assistant.spec.ts](../../tests/browser/assistant.spec.ts)、[workflow.spec.ts](../../tests/browser/workflow.spec.ts)、[cross-domain-review.test.ts](../../tests/cross-domain-review.test.ts)。

## J-05 データ正本・回帰の共通ゲート

- 各フローで画面A→Command→`/api/state`再取得→別画面Bの**同一IDと現在の状態**を比較。
- 値の不明/推定/予定/実績を区別。負担が増えるような二重入力を強制しない。
- 保存成功・タイムアウト結果不明・operation_key再送・古いversion・削除/Undo・Export/Restore後の状態を比較。
- 旧データの`schema_version:1`、Receipt originalsの機密、Owner/認証、未知の日付・時刻・timezoneを保つ。
- スマホ幅とDesktop双方でDeep URL→元Record→Browser Back/Forwardが成立することをR1/R7のPlaywrightに追加する。
- R0自体は**設計/ソース調査**。現在のCI結果や現行テストの存在を、新URLへ移行後の動作実証と混同しない。
