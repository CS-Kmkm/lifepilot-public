# R0: 既存テストとCommandの直接参照対応表

> `main` = `b93103178b185a92e8efa16f9322dc3a175f40b7` に存在する `tests/**` の54個のTypeScriptテストソースを静的に検査する。**この表は各テストファイルのコードにCommand kindの文字列リテラルが登場することだけを示す**。ブラウザーUI経由の間接テスト、モック経路、未実行の分岐、カバレッジ率の保証ではない。R0で対象の回帰試験群に紐付け、R7で必要なE2Eを強化する。

| テストファイル | kind直接言及数 | スキーマ上のkindの直接言及 |
| --- | ---: | --- |
| [tests/application-sql.test.ts](../../tests/application-sql.test.ts) | 8 | `capture.add`, `credential.create`, `inbox.organize`, `planning.apply`, `planning.propose`, `planning.settings`, `task.add`, `task.complete` |
| [tests/assistant.test.ts](../../tests/assistant.test.ts) | 16 | `action.undo`, `assistant.apply`, `assistant.consent`, `assistant.delete`, `assistant.reject`, `assistant.request`, `capture.add`, `data.clear`, `inbox.delete`, `inbox.edit`, `inbox.link`, `planning.settings`, `task.add`, `task.complete`, `task.edit`, `task.postpone` |
| [tests/browser/assistant.spec.ts](../../tests/browser/assistant.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/cooking-audit.spec.ts](../../tests/browser/cooking-audit.spec.ts) | 3 | `cooking.save`, `data.clear`, `product.discard` |
| [tests/browser/cooking.spec.ts](../../tests/browser/cooking.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/cross-domain-review.spec.ts](../../tests/browser/cross-domain-review.spec.ts) | 6 | `data.clear`, `inbox.delete`, `inbox.organize`, `inbox.purge`, `meal.delete`, `meal.save` |
| [tests/browser/csv.spec.ts](../../tests/browser/csv.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/dependencies.spec.ts](../../tests/browser/dependencies.spec.ts) | 1 | `task.add` |
| [tests/browser/finance.spec.ts](../../tests/browser/finance.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/goals.spec.ts](../../tests/browser/goals.spec.ts) | 2 | `task.add`, `task.complete` |
| [tests/browser/health.spec.ts](../../tests/browser/health.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/lifestyle.spec.ts](../../tests/browser/lifestyle.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/login.ts](../../tests/browser/login.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/meal-candidates.spec.ts](../../tests/browser/meal-candidates.spec.ts) | 5 | `data.clear`, `meal.confirm`, `meal.replenishment.save`, `product.save`, `shopping.add` |
| [tests/browser/meal-expense.spec.ts](../../tests/browser/meal-expense.spec.ts) | 9 | `expense.save`, `meal.confirm`, `meal.save`, `payment.match`, `payment.plan.cancel`, `payment.plan.reopen`, `payment.unmatch`, `product.save`, `transaction.save` |
| [tests/browser/notifications.spec.ts](../../tests/browser/notifications.spec.ts) | 2 | `assistant.request`, `settings.update` |
| [tests/browser/nutrition.spec.ts](../../tests/browser/nutrition.spec.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/browser/payments.spec.ts](../../tests/browser/payments.spec.ts) | 10 | `account.save`, `payment.match`, `payment.plan.save`, `payment.record`, `payment.unmatch`, `product.save`, `shopping.add`, `shopping.purchase`, `transaction.delete`, `transaction.save` |
| [tests/browser/product-lifecycle.spec.ts](../../tests/browser/product-lifecycle.spec.ts) | 5 | `cooking.save`, `data.clear`, `meal.save`, `product.save`, `shopping.add` |
| [tests/browser/receipt-improvements.spec.ts](../../tests/browser/receipt-improvements.spec.ts) | 3 | `data.clear`, `product.save`, `receipt.edit` |
| [tests/browser/receipts.spec.ts](../../tests/browser/receipts.spec.ts) | 1 | `data.clear` |
| [tests/browser/search-residuals.spec.ts](../../tests/browser/search-residuals.spec.ts) | 3 | `cooking.save`, `procedure.add`, `product.save` |
| [tests/browser/shortfall-settlement.spec.ts](../../tests/browser/shortfall-settlement.spec.ts) | 3 | `payment.match`, `payment.plan.save`, `transaction.save` |
| [tests/browser/subscriptions.spec.ts](../../tests/browser/subscriptions.spec.ts) | 2 | `subscription.save`, `task.complete` |
| [tests/browser/workdays.spec.ts](../../tests/browser/workdays.spec.ts) | 3 | `data.clear`, `task.add`, `task.edit` |
| [tests/browser/workflow.spec.ts](../../tests/browser/workflow.spec.ts) | 5 | `capture.add`, `credential.create`, `credential.revoke`, `inbox.delete`, `inbox.purge` |
