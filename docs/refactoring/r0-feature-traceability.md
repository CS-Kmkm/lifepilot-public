# R0: UI・正本・Command・テストの機能移行追跡表

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](README.md)、継承・置換の判断は[対応表](feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**現行基準**: `main` `b93103178b185a92e8efa16f9322dc3a175f40b7` (2026-10-12)。本表は `src/ui/LifePilotApp.tsx` の `Page` と `pages` 全16項目をソースで突合し、`src/ui/LifestylePages.tsx` 等の子画面・Zodの[133 Command](r0-command-inventory.md)・[61テスト＋1補助ファイル](r0-test-coverage.md)・現行 [AppState](../../src/contracts/domain.ts)に対応付けた**静的コード監査**。ブラウザーの変更後実行、非表示操作の動的カバレッジ、製品採用はまだ証明されていない。URLは R0のADRレビューで承認するまで **提案** とする。

## 1. 16の現行ページと新しい所属

略記：D=専門生活領域、P=横断管理Perspective、C=共通入口、L=管理段階（記録/管理/計画/実績/レビュー）。複数の視点から表示しても正本は一つ。

| 現行Page | 所属・L | 目標パス提案 / 主画面 | 正本・主要Command群 | 回帰の主な証拠 |
| --- | --- | --- | --- | --- |
| `today` | C; 管理・実行 | `/today` / `LifeToday`、`SubscriptionTodayNotice` | [AppState](../../src/contracts/domain.ts)のTask/Routine/Inboxと食事・在庫・請求のSelector（表示のみ）; `task.*` 等は既存Command | [workflow.spec.ts](../../tests/browser/workflow.spec.ts)、[lifestyle.spec.ts](../../tests/browser/lifestyle.spec.ts)、[subscriptions.spec.ts](../../tests/browser/subscriptions.spec.ts) |
| `assistant` | C; 提案・確認・適用 | `/assistant` / `AssistantPage` | AssistantState、`assistant.*`; Task/Routineへ確認済みTyped Command | [assistant.test.ts](../../tests/assistant.test.ts)、[assistant.spec.ts](../../tests/browser/assistant.spec.ts) |
| `inbox` | C; 観測・記録・整理 | `/inbox` / `LifePilotApp`内Formと一覧 | InboxItem、`capture.add`、`inbox.*`、Taskの参照 | [application-sql.test.ts](../../tests/application-sql.test.ts)、[workflow.spec.ts](../../tests/browser/workflow.spec.ts) |
| `subscriptions` | P 金銭; 管理・予定・確認 | `/manage/finance/recurring` / `SubscriptionsPage` | Subscription/請求、PaymentPlan（別正本）、解約Task；`subscription.*` | [subscriptions.test.ts](../../tests/subscriptions.test.ts)、[subscriptions.spec.ts](../../tests/browser/subscriptions.spec.ts) |
| `health` | D 健康; 記録・計画・実績 | `/domains/health` と `sleep`、`exercise`、`measurements` / `HealthPage` | HealthRecord、ExercisePlan/Result；`health.*`、`exercise.*` | [health.test.ts](../../src/modules/application/health.test.ts)、[health.spec.ts](../../tests/browser/health.spec.ts) |
| `goals` | P Task/Goal; 意図・管理・レビュー | `/manage/goals` / `GoalsPage`、`GoalsForms`、`ManagementForm` | Goal、Milestone、ManagementPlan；`goal.*`、`management.*`、Task refs | [goals.test.ts](../../tests/goals.test.ts)、[goals.spec.ts](../../tests/browser/goals.spec.ts) |
| `procedures` | P Task; 管理・計画・結果 | `/manage/tasks/procedures` / `ProceduresPage` | Procedure + Task DAG；`procedure.*`、`task.dependencies` | [dependencies.test.ts](../../tests/dependencies.test.ts)、[dependencies.spec.ts](../../tests/browser/dependencies.spec.ts) |
| `tasks` | P Task; 記録・計画・実績 | `/manage/tasks` と `/manage/tasks/dependencies` / `LifePilotApp` と `DependenciesPanel` | Task（予定は実績ではない）；`task.*`、`task.dependencies` | [application.test.ts](../../src/modules/application/application.test.ts)、[dependencies.test.ts](../../tests/dependencies.test.ts) |
| `routines` | P Task; 周期・実行・継続 | `/manage/tasks/routines` / `LifePilotApp` | Routine（規則）と発生Task（実行回）は別；`routine.*`、`task.*` | [rules.test.ts](../../src/modules/rules/rules.test.ts)、[workflow.spec.ts](../../tests/browser/workflow.spec.ts) |
| `planning` | P Calendar/Time; 予定・見積・候補 | `/manage/calendar/planning` と `/manage/calendar/workday` / `PlanningForm`、`WorkdaySettings` | WeeklyTemplate/DayOverride/CalendarBlock/Proposal + WorkSchedule；`planning.*`、`workday.*` | [workdays.test.ts](../../src/modules/application/workdays.test.ts)、[workdays.spec.ts](../../tests/browser/workdays.spec.ts) |
| `reflection` | P Analytics; 確定実績・レビュー | `/insights/review` / `CrossDomainReview`、`ReflectionForm` | Reflection、Review Changes; `reflection.add`、`review.apply`、関連Task/Budget refs | [cross-domain-review.test.ts](../../tests/cross-domain-review.test.ts)、[cross-domain-review.spec.ts](../../tests/browser/cross-domain-review.spec.ts) |
| `meals` | D 食事; 記録・献立・調理・実績・栄養 | `/domains/food/{meals,planning,cooking,stock,nutrition}` / `MealsPage`、`MealCandidates`、`CookingInventory`、`NutritionReview` | Meal/MealTemplates/Cooking/StockEvent/Nutrition, Expense refs；`meal.*`、`cooking.*`、`nutrition.*` | [meal-candidates.test.ts](../../tests/meal-candidates.test.ts)、[cooking.test.ts](../../tests/cooking.test.ts)、[nutrition.test.ts](../../tests/nutrition.test.ts) |
| `inventory` | P Inventory と D Foodの絞込み; 管理・補充 | `/manage/inventory` と `/domains/food/stock` / `InventoryPage`、`ProductLifecycle` | Product/StockEvent/ShoppingItem; `product.*`、`shopping.*`。複製正本なし | [product-lifecycle.test.ts](../../tests/product-lifecycle.test.ts)、[cooking.test.ts](../../tests/cooking.test.ts)、[product-lifecycle.spec.ts](../../tests/browser/product-lifecycle.spec.ts) |
| `finance` | P Finance; 金銭の記録・請求・取込・実績 | `/manage/finance/{transactions,payments,accounts,import}` / `FinancePage`、`FinanceTransactions`、`ReceiptCapture`、`CsvFinance`、`PaymentPlans` | Account/Budget/Expense/Transaction/PaymentPlan/Match/Receipt; `account.*`、`expense.*`、`transaction.*`、`payment.*`、`receipt.*`、`csv.import` | [finance.test.ts](../../tests/finance.test.ts)、[payments.test.ts](../../tests/payments.test.ts)、[receipts.test.ts](../../tests/receipts.test.ts)、[csv.spec.ts](../../tests/browser/csv.spec.ts) |
| `search` | C; 横断読取 | `/search` / `CrossDomainSearch` | `contracts/review.ts`のSearchRecord/RecordLinkと既存10 SearchDomains。**健康と目標は未登録** | [cross-domain-review.test.ts](../../tests/cross-domain-review.test.ts)、[search-residuals.spec.ts](../../tests/browser/search-residuals.spec.ts) |
| `settings` | C; 権限・通知・出力/復元 | `/settings` / `NotificationSettings`、Credential、Undo・Clear等 | NotificationSettings、CaptureCredential、ExportBundle、Receipt originals；`settings.update`、`credential.*`、`action.undo`、`data.clear` | [notifications.spec.ts](../../tests/browser/notifications.spec.ts)、[store.test.ts](../../src/platform/database/store.test.ts)、[postgres.integration.test.ts](../../tests/postgres.integration.test.ts) |

**注記**: 個々のReactフォームが発行するCommandの全イベント単位のUI網羅は未測定。この表では最も近いコード上の正本とCommand family・既存テストの存在を追跡しており、実際の通過/実行結果は主張しない。細かな登録/取消/返金/復元ごとの契約は [Command全件](r0-command-inventory.md) と元実装が正である。

## 2. UI以外のAPI・外部入力

| Endpoint群 | 主要責務 | 横断不変条件 |
| --- | --- | --- |
| `/api/auth/{login,logout,status}` | セッション認証/状態 | 各Routeが共通セッションを利用 |
| `/api/state`、`/api/commands` | 生活状態のSnapshot読取・Command書込 | owner単位、revision、operation_key、本人確認、Undo/競合 |
| `/api/capture` | Inbox外部Capture | 入力資格情報の権限を越えて読取しない |
| `/api/export`、`/api/restore` | 可搬バックアップと復元 | 旧JSON・画像原本・秘匿値の境界、データ復旧 |
| `/api/receipts`、`/api/receipts/analyze`、`cancel`、`[id]/progress`、`[id]/image` | レシート解析・候補・原本 | 推定候補と確定、元画像と取消、非公開 |
| `/api/assistant`、`/api/assistant/chatgpt`、`callback` | タスク限定Assistantの接続・候補 | 同意・version・差分確認・提案失効 |
| `/api/jobs/morning`、`/api/notifications` | 朝の通知・受付状態 | 保存＝端末通知到達ではない。実送信・実機評価は保留 |

## 3. AppStateと正本の境界

現行 `AppState` は `schema_version:1`、`revision` を持ち、`inbox`、`tasks`、`routines`、`procedures`、`weekly_template`、`day_overrides`、`calendar_blocks`、`proposals`、`credentials`、`notification_settings`、`notification_deliveries`、`journal`、`operations`、`reflections`、`deleted_ids`、`suppress_notifications_on` を含む。`lifestyle` は食事/在庫/金銭、Optional拡張には `health`、`goals`、`receipts`、`receipt_mappings`、`assistant`、`work_schedule` がある。

主な型:
- `contracts/domain.ts`: Task/Routine/CalendarBlock/Proposal/Inbox/Journal/OperationReceipt/Procedure refs
- `contracts/lifestyle.ts`: Meal/Consumption/Product/StockEvent/Cooking/Shopping/Expense/Account/Budget/PaymentPlan/PaymentMatch
- `contracts/health.ts`: HealthRecord/ExercisePlan/ExerciseResult
- `contracts/goals.ts`: Goal/Milestone/Management
- `contracts/subscriptions.ts`: Subscriptionと請求・契約イベント
- `contracts/assistant.ts`: Agent proposalと明示同意
- `contracts/review.ts`: 10種類の検索Adapter（検索対象: subscription,inbox,task,availability,meal,stock,shopping,expense,cooking,procedure）

保存は `lifepilot_state` owner別revision/JSONBと原本レシート別テーブルであり、R0では新規FKやVector Storeを追加しない。将来の関係モデルは [#100](https://github.com/CS-Kmkm/lifepilot/issues/100) を正とする。

## 4. 要件・テスト未完了の引き継ぎ

- 当初要件の差分と採用待ち専門機能は [r0-requirements-gap.md](r0-requirements-gap.md) / [#90](https://github.com/CS-Kmkm/lifepilot/issues/90)。
- 現行URLが `/` のクライアントPage切替に過ぎず、深いURL・Back/Forwardは未実装。移行は [R1 #83](https://github.com/CS-Kmkm/lifepilot/issues/83) の必須受入れ。
- `src/ui/LifePilotApp.tsx` にTask/Form/Modal/Provider/Navが集中し、`LifestylePages.tsx` でFood/Inventory/Financeが混在。実際の分割はR1/R2/R3へ。
- `CrossDomainSearch`にはHealthとGoalsがなく、10 SearchDomainの既存検索を落とさず拡張採否をADRで決める。
- テストの多くは現行フラットUIに依存。将来のdeep URL/PC/mobile切替はR1/R7で新しい導線をテストする。
