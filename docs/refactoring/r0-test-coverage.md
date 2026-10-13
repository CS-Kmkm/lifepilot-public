# R0: 既存テストとCommandの直接参照対応表

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](README.md)、継承・置換の判断は[対応表](feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

> `main` = `b93103178b185a92e8efa16f9322dc3a175f40b7` に存在する `tests/**` 54件と `src/**` 8件の計62個のTypeScriptソース（**自動テストファイルは61件、`tests/browser/login.ts` はE2E共通ヘルパー1件**）を静的に検査する。**この表は各テストファイルのコードにCommand kindの文字列リテラルが登場することだけを示す**。ブラウザーUI経由の間接テスト、モック経路、未実行の分岐、カバレッジ率の保証ではない。R0で対象の回帰試験群に紐付け、R7で必要なE2Eを強化する。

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
| [tests/cooking-audit.test.ts](../../tests/cooking-audit.test.ts) | 8 | `cooking.delete`, `cooking.save`, `meal.save`, `product.discard`, `product.discard.revert`, `product.save`, `shopping.add`, `shopping.purchase` |
| [tests/cooking.test.ts](../../tests/cooking.test.ts) | 12 | `cooking.delete`, `cooking.save`, `data.clear`, `meal.delete`, `meal.save`, `product.discard`, `product.discard.revert`, `product.save`, `shopping.add`, `shopping.delete`, `shopping.purchase`, `shopping.revert` |
| [tests/cross-domain-review.test.ts](../../tests/cross-domain-review.test.ts) | 29 | `action.undo`, `budget.save`, `capture.add`, `cooking.save`, `data.clear`, `inbox.delete`, `inbox.edit`, `inbox.organize`, `inbox.purge`, `meal.delete`, `meal.save`, `payment.plan.save`, `payment.record`, `planning.apply`, `planning.propose`, `planning.settings`, `procedure.add`, `procedure.delete`, `product.retire`, `product.save`, `review.apply`, `routine.add`, `shopping.add`, `task.add`, `task.complete`, `task.delete`, `task.dependencies`, `task.edit`, `transaction.save` |
| [tests/csv.test.ts](../../tests/csv.test.ts) | 3 | `csv.import`, `transaction.delete`, `transaction.save` |
| [tests/dependencies.test.ts](../../tests/dependencies.test.ts) | 15 | `action.undo`, `data.clear`, `procedure.add`, `procedure.delete`, `procedure.edit`, `procedure.purge`, `routine.add`, `task.add`, `task.complete`, `task.delete`, `task.dependencies`, `task.edit`, `task.purge`, `task.reopen`, `task.skip` |
| [tests/finance.test.ts](../../tests/finance.test.ts) | 17 | `account.delete`, `account.save`, `data.clear`, `expense.delete`, `expense.save`, `meal.confirm`, `meal.delete`, `meal.revert`, `meal.save`, `product.save`, `shopping.add`, `shopping.purchase`, `shopping.revert`, `transaction.cancel`, `transaction.confirm`, `transaction.delete`, `transaction.save` |
| [tests/goals.test.ts](../../tests/goals.test.ts) | 15 | `action.undo`, `data.clear`, `goal.add`, `goal.attainment`, `goal.delete`, `goal.edit`, `goal.milestone.add`, `goal.milestone.delete`, `goal.milestone.edit`, `management.change`, `management.delete`, `management.enroll`, `task.add`, `task.complete`, `task.delete` |
| [tests/lifestyle.test.ts](../../tests/lifestyle.test.ts) | 24 | `budget.save`, `capture.add`, `credential.create`, `data.clear`, `expense.delete`, `expense.save`, `meal.confirm`, `meal.delete`, `meal.revert`, `meal.save`, `payment.plan.cancel`, `payment.record`, `payment.unmatch`, `product.save`, `routine.add`, `settings.update`, `shopping.add`, `shopping.delete`, `shopping.purchase`, `shopping.revert`, `task.add`, `task.complete`, `task.reopen`, `task.skip` |
| [tests/login-limiter.test.ts](../../tests/login-limiter.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/meal-candidates.test.ts](../../tests/meal-candidates.test.ts) | 24 | `cooking.delete`, `cooking.save`, `data.clear`, `meal.confirm`, `meal.delete`, `meal.preferences.save`, `meal.preparation.cancel`, `meal.preparation.confirm`, `meal.proposal.adopt`, `meal.proposal.create`, `meal.proposal.reject`, `meal.replenishment.apply`, `meal.replenishment.delete`, `meal.replenishment.save`, `meal.save`, `meal.template.delete`, `meal.template.save`, `meal.template.unlink`, `meal.tradeoff.save`, `payment.plan.save`, `product.purge`, `product.save`, `settings.update`, `shopping.add` |
| [tests/meal-expense.test.ts](../../tests/meal-expense.test.ts) | 13 | `expense.delete`, `expense.pay`, `expense.save`, `meal.confirm`, `meal.delete`, `meal.revert`, `meal.save`, `payment.record`, `payment.unmatch`, `product.save`, `shopping.add`, `shopping.purchase`, `shopping.revert` |
| [tests/morning-job-route.test.ts](../../tests/morning-job-route.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/notification-webhook.test.ts](../../tests/notification-webhook.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/nutrition.test.ts](../../tests/nutrition.test.ts) | 5 | `data.clear`, `meal.delete`, `meal.revert`, `meal.save`, `nutrition.targets.save` |
| [tests/payments.test.ts](../../tests/payments.test.ts) | 20 | `account.delete`, `account.save`, `data.clear`, `expense.pay`, `meal.confirm`, `meal.delete`, `meal.revert`, `meal.save`, `payment.match`, `payment.plan.cancel`, `payment.plan.delete`, `payment.plan.reopen`, `payment.plan.save`, `payment.plan.settle`, `payment.record`, `payment.unmatch`, `transaction.cancel`, `transaction.confirm`, `transaction.delete`, `transaction.save` |
| [tests/postgres.integration.test.ts](../../tests/postgres.integration.test.ts) | 2 | `capture.add`, `credential.create` |
| [tests/product-lifecycle.test.ts](../../tests/product-lifecycle.test.ts) | 12 | `cooking.delete`, `cooking.save`, `meal.confirm`, `meal.delete`, `meal.save`, `product.discard`, `product.purge`, `product.resume`, `product.retire`, `product.save`, `shopping.add`, `shopping.purchase` |
| [tests/receipt-accounting.test.ts](../../tests/receipt-accounting.test.ts) | 7 | `product.discard`, `product.save`, `receipt.confirm`, `shopping.add`, `shopping.delete`, `shopping.purchase`, `shopping.revert` |
| [tests/receipt-codex.test.ts](../../tests/receipt-codex.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/receipt-evaluation.test.ts](../../tests/receipt-evaluation.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/receipt-extraction.test.ts](../../tests/receipt-extraction.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/receipt-inventory.test.ts](../../tests/receipt-inventory.test.ts) | 5 | `data.clear`, `product.save`, `receipt.confirm`, `receipt.mapping.delete`, `receipt.mapping.edit` |
| [tests/receipt-jobs.test.ts](../../tests/receipt-jobs.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/receipt-many-items.test.ts](../../tests/receipt-many-items.test.ts) | 0 | —（UI経由等の可能性あり） |
| [tests/receipts.test.ts](../../tests/receipts.test.ts) | 7 | `data.clear`, `product.save`, `receipt.confirm`, `receipt.delete`, `receipt.edit`, `shopping.add`, `shopping.revert` |
| [tests/siwc-routes.test.ts](../../tests/siwc-routes.test.ts) | 2 | `assistant.apply`, `assistant.consent` |
| [tests/siwc.test.ts](../../tests/siwc.test.ts) | 2 | `assistant.consent`, `data.clear` |
| [tests/subscriptions.test.ts](../../tests/subscriptions.test.ts) | 15 | `action.undo`, `data.clear`, `payment.match`, `payment.plan.reopen`, `payment.plan.save`, `subscription.bill.cancel`, `subscription.bill.confirm`, `subscription.bill.next`, `subscription.delete`, `subscription.prepare`, `subscription.save`, `task.complete`, `task.delete`, `task.purge`, `transaction.save` |
| [src/modules/application/application.test.ts](../../src/modules/application/application.test.ts) | 26 | `action.undo`, `capture.add`, `credential.create`, `credential.revoke`, `data.clear`, `inbox.delete`, `inbox.edit`, `inbox.organize`, `inbox.purge`, `inbox.restore`, `inbox.unlink`, `planning.apply`, `planning.propose`, `planning.settings`, `reflection.add`, `routine.add`, `routine.toggle`, `settings.update`, `task.add`, `task.complete`, `task.delete`, `task.edit`, `task.postpone`, `task.purge`, `task.restore`, `task.skip` |
| [src/modules/application/health.test.ts](../../src/modules/application/health.test.ts) | 17 | `data.clear`, `exercise.plan.add`, `exercise.plan.delete`, `exercise.plan.execute`, `exercise.plan.match`, `exercise.plan.postpone`, `exercise.plan.reopen`, `exercise.plan.shorten`, `exercise.plan.skip`, `exercise.result.add`, `exercise.result.delete`, `exercise.result.edit`, `health.record.add`, `health.record.delete`, `health.record.edit`, `health.settings`, `task.add` |
| [src/modules/application/workdays.test.ts](../../src/modules/application/workdays.test.ts) | 14 | `action.undo`, `data.clear`, `meal.confirm`, `meal.delete`, `meal.save`, `planning.apply`, `planning.propose`, `planning.settings`, `task.add`, `task.delete`, `task.edit`, `task.purge`, `workday.lunch.plan`, `workday.settings` |
| [src/modules/rules/rules.test.ts](../../src/modules/rules/rules.test.ts) | 0 | —（UI経由等の可能性あり） |
| [src/modules/rules/workdays.test.ts](../../src/modules/rules/workdays.test.ts) | 0 | —（UI経由等の可能性あり） |
| [src/platform/auth/session.test.ts](../../src/platform/auth/session.test.ts) | 0 | —（UI経由等の可能性あり） |
| [src/platform/database/store.test.ts](../../src/platform/database/store.test.ts) | 0 | —（UI経由等の可能性あり） |
| [src/platform/notifications.test.ts](../../src/platform/notifications.test.ts) | 0 | —（UI経由等の可能性あり） |

## コマンド文字列の直接出現に関する監査結果

- Command定義 `133` kinds、検査したTSソース `62` 件（テスト/spec `61` 件、E2Eヘルパー `1` 件）。
- いずれかのテストソースにliteralとして名前が現れるkind：**126件**。それ以外：**7件**。
- リテラル参照のないkind：`inbox.archive`、`planning.reject`、`procedure.restore`、`meal.proposal.delete`、`meal.tradeoff.delete`、`exercise.plan.edit`、`exercise.plan.unmatch`。
- これは**テストが不足している件数とは同義でない**。Browser UI操作・`Health`テストのhelper・動的に選ばれるCommandや、ライブラリ/Schema検証を使う場合がある。必要な分岐カバレッジの測定・改善はR7で別途判断する。
