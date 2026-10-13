# R0: Typed Command 全件棚卸し（2026-10-12 main）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](README.md)、継承・置換の判断は[対応表](feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**根拠:** `main` commit `b93103178b185a92e8efa16f9322dc3a175f40b7` の `commandSchema`、およびそこへspreadする各Zod Command配列をソースから抽出した。**合計 133 種類の一意なCommand kind**。分類はドメイン/横断責務の概略であり、各種の例外・payload・`expected_version`・トランザクションの詳細は記載の型定義とR6のテストに従う。

**注:** `src/modules/application/commands.ts` の `reviewChange` に現れる `budget.save` などはNested changeにも用いられる。`budget.save` の正本Command定義は `lifestyle-schema.ts` にある。テスト本文に文字列がない場合も、UI-E2E経由で実行され得るため「未テスト」と断定しない。

## Commandと所有分類

| 区分 | 件数 |
| --- | ---: |
| Core: Inbox/Task/Routine/Planning/Procedure/Review/Settings | 39 |
| 食事/調理/栄養 | 22 |
| 在庫/買い物 | 10 |
| 金銭/支払予定/CSV | 19 |
| 睡眠/健康/運動 | 17 |
| 目標/管理 | 10 |
| レシート/商品名対応 | 5 |
| Assistant | 5 |
| 定期支払 | 6 |
| **合計** | **133** |


### Core: Inbox/Task/Routine/Planning/Procedure/Review/Settings（39件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `action.undo` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `capture.add` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `credential.create` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `credential.revoke` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `data.clear` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.archive` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.delete` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.edit` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.link` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.organize` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.purge` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.restore` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `inbox.unlink` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `planning.apply` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `planning.propose` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `planning.reject` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `planning.settings` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `procedure.add` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `procedure.delete` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `procedure.edit` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `procedure.purge` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `procedure.restore` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `reflection.add` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `review.apply` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `routine.add` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `routine.toggle` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `settings.update` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.add` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.complete` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.delete` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.dependencies` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.edit` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.postpone` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.purge` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.reopen` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.restore` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `task.skip` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `workday.lunch.plan` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |
| `workday.settings` | [commands.ts](../../src/modules/application/commands.ts) | Inbox/Task/Routine/Calendar等の既存AppState |

### 食事/調理/栄養（22件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `cooking.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `cooking.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.confirm` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.preferences.save` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.preparation.cancel` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.preparation.confirm` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.proposal.adopt` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.proposal.create` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.proposal.delete` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.proposal.reject` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.replenishment.apply` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.replenishment.delete` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.replenishment.save` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.revert` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.template.delete` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.template.save` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.template.unlink` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.tradeoff.delete` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `meal.tradeoff.save` | [meal-planning-schema.ts](../../src/modules/application/meal-planning-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |
| `nutrition.targets.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Meal/Cooking/MealPlanning・Nutrition; 確定時の在庫/費用は共有 |

### 在庫/買い物（10件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `product.discard` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `product.discard.revert` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `product.purge` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `product.resume` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `product.retire` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `product.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `shopping.add` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `shopping.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `shopping.purchase` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |
| `shopping.revert` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Product/StockEvent/Shopping; 食事領域と全在庫は同じ正本 |

### 金銭/支払予定/CSV（19件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `account.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `account.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `budget.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `csv.import` | [commands.ts](../../src/modules/application/commands.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `expense.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `expense.pay` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `expense.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.match` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.plan.cancel` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.plan.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.plan.reopen` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.plan.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.plan.settle` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.record` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `payment.unmatch` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `transaction.cancel` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `transaction.confirm` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `transaction.delete` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |
| `transaction.save` | [lifestyle-schema.ts](../../src/modules/application/lifestyle-schema.ts) | Transaction/Account/Expense/PaymentPlan/Budget; 契約と取引を区別 |

### 睡眠/健康/運動（17件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `exercise.plan.add` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.delete` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.edit` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.execute` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.match` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.postpone` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.reopen` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.shorten` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.skip` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.plan.unmatch` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.result.add` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.result.delete` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `exercise.result.edit` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `health.record.add` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `health.record.delete` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `health.record.edit` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |
| `health.settings` | [health-schema.ts](../../src/modules/application/health-schema.ts) | HealthRecord/ExercisePlan/Result; 予定と実績を区別 |

### 目標/管理（10件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `goal.add` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `goal.attainment` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `goal.delete` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `goal.edit` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `goal.milestone.add` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `goal.milestone.delete` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `goal.milestone.edit` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `management.change` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `management.delete` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |
| `management.enroll` | [goals-schema.ts](../../src/modules/application/goals-schema.ts) | Goal/Management; Task関係を保持 |

### レシート/商品名対応（5件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `receipt.confirm` | [receipts.ts](../../src/contracts/receipts.ts) | Receipt/ReceiptMapping; 原本/候補/確定を区別 |
| `receipt.delete` | [receipts.ts](../../src/contracts/receipts.ts) | Receipt/ReceiptMapping; 原本/候補/確定を区別 |
| `receipt.edit` | [receipts.ts](../../src/contracts/receipts.ts) | Receipt/ReceiptMapping; 原本/候補/確定を区別 |
| `receipt.mapping.delete` | [receipt-mappings-schema.ts](../../src/modules/application/receipt-mappings-schema.ts) | Receipt/ReceiptMapping; 原本/候補/確定を区別 |
| `receipt.mapping.edit` | [receipt-mappings-schema.ts](../../src/modules/application/receipt-mappings-schema.ts) | Receipt/ReceiptMapping; 原本/候補/確定を区別 |

### Assistant（5件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `assistant.apply` | [assistant.ts](../../src/contracts/assistant.ts) | AssistantState; 明示的な適用・同意を維持 |
| `assistant.consent` | [assistant.ts](../../src/contracts/assistant.ts) | AssistantState; 明示的な適用・同意を維持 |
| `assistant.delete` | [assistant.ts](../../src/contracts/assistant.ts) | AssistantState; 明示的な適用・同意を維持 |
| `assistant.reject` | [assistant.ts](../../src/contracts/assistant.ts) | AssistantState; 明示的な適用・同意を維持 |
| `assistant.request` | [assistant.ts](../../src/contracts/assistant.ts) | AssistantState; 明示的な適用・同意を維持 |

### 定期支払（6件）

| Command kind | 検証スキーマ | 正本・対応の注意 |
| --- | --- | --- |
| `subscription.bill.cancel` | [subscription-schema.ts](../../src/modules/application/subscription-schema.ts) | Subscription/請求回; PaymentPlan・Taskと同一視しない |
| `subscription.bill.confirm` | [subscription-schema.ts](../../src/modules/application/subscription-schema.ts) | Subscription/請求回; PaymentPlan・Taskと同一視しない |
| `subscription.bill.next` | [subscription-schema.ts](../../src/modules/application/subscription-schema.ts) | Subscription/請求回; PaymentPlan・Taskと同一視しない |
| `subscription.delete` | [subscription-schema.ts](../../src/modules/application/subscription-schema.ts) | Subscription/請求回; PaymentPlan・Taskと同一視しない |
| `subscription.prepare` | [subscription-schema.ts](../../src/modules/application/subscription-schema.ts) | Subscription/請求回; PaymentPlan・Taskと同一視しない |
| `subscription.save` | [subscription-schema.ts](../../src/modules/application/subscription-schema.ts) | Subscription/請求回; PaymentPlan・Taskと同一視しない |

## 検証方法と引き継ぎ

- Source of Truthは`src/modules/application/commands.ts` のZod discriminatorを通るValidatedCommand。TypeScriptの型とSchemaが変更される際には再棚卸しする。
- ルーティングに露出するCommandは、従来の`/api/commands`から継続利用し、Domain画面とCross-domain画面に異なる保存処理を作らない。
- Test ↔ Commandの**ソースリテラル出現箇所**は [R0テスト対応表](r0-test-coverage.md) に追跡。文字列検出は実行カバレッジを保証しない。CIの成功と各コマンドの分岐網羅も区別。
- 既存の`schema_version=1`、owner-level revision、冪等性/Undo/削除・復元・原本と秘密除外はR0で変更しない。新RDBモデルは [#100](https://github.com/CS-Kmkm/lifepilot/issues/100) で検討。
