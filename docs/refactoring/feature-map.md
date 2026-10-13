# LP2 要件・現行参考・担当の対応

これは新仕様の移行計画であり、既存データ互換表ではない。元の静的監査は[PR #104の旧版（9d04c2a）](https://github.com/CS-Kmkm/lifepilot/tree/9d04c2a9cc4b351ea924946354f44ca86eae5b62/docs/refactoring)、根本方針は[製品コンセプト](product-concept-v2.md)。

履歴の参照先: [16画面の対応](r0-feature-traceability.md)、[133 Command](r0-command-inventory.md)、[テストの静的対応](r0-test-coverage.md)、[当初要件との差分](r0-requirements-gap.md)、[旧ADR一覧](r0-architecture-decisions.md)、[旧ユーザーフロー案](r0-user-journeys.md)。監査時点の事実と旧提案を保存し、今後の設計には下表のLP2要件を使う。

| 新要件 | 現行で参考になるもの | 再設計 | 担当 |
| --- | --- | --- | --- |
| DOM-FOOD | Meal/Cooking/Nutrition/Shopping | 予定どおり・差分入力、共通購入/在庫/時間 | #84/#92 |
| DOM-SLEEP/EXERCISE | HealthRecord、ExercisePlan/Result | ObservationとActivity、質/詳細メニュー | #84/#93/#94/#99 |
| DOM-HOUSEHOLD | Routine/Task/Product | 家事の専門操作と消耗品分類 | #95/#85 |
| DOM-WARDROBE | 汎用Productのみ | 個体所有、組合せ、着用・手入れ | #96 |
| DOM-WORK/LEARNING | Task/Goal/WorkSchedule | Context、専門内容、共通Activity | #97/#98 |
| CROSS-MONEY | Expense/Account/PaymentPlan/Subscription | 購入・支払・配賦・領域/用途を明確に分離 | #85/#100 |
| CROSS-TASK | Task/Routine/Procedure/Goal | 多領域・文脈と独立した活動 | #85/#88 |
| CROSS-INVENTORY | Product/StockEvent | 消耗品/所有物・分類/品目型を分離 | #85/#101 |
| CROSS-TIME | 予定・運動分数 | 区間/所要時間/重複/日跨ぎの共通契約 | #99/#86 |
| CROSS-RECORD、ING | Receipt/CSV/Inbox/Assistant | 取得から正本反映まで共通化、記録UI | #107/#108 |
| CROSS-REVIEW | Search/Review/Today | 取得範囲と欠測、文脈保持、次の計画 | #87 |
| DATA全件 | owner JSONB、既存原子Command | 新正規化RDB・型付き関連・新Command | #100/#101/#88 |

## PR #104のADRの処遇

| ADR | LP2での処遇 |
| --- | --- |
| 01 3軸IA | 意味の区別を継承。記録を第一級入口に、基本7領域を計画採用 |
| 02 URL | UX-01へ置換。旧URL互換不要、新しい文脈付き詳細契約 |
| 03 在庫 | 同じ正本の原則を継承。DATA-02の分類とOwnedItemを追加 |
| 04 Task/Routine/Goal | 意味の分離を継承。活動/多領域/Contextを追加 |
| 05/06 Calendar/日時 | DATA-03へ具体化。所要時間のみ、重複、和集合、Coverage |
| 07 検索10種維持 | 旧種別数の制約を廃止。登録された新Record種別と表示権限を基準 |
| 08 共通Context | 共通Session/Commandの責務を継承。JSONB Snapshot継続義務を廃止 |
| 09 金銭 | 契約/請求/実績の分離を継承。購入/支払/配賦を明確化 |
| 10 RDBは将来 | 新RDBを先行構築へ置換。互換/移行は不要 |
| 11 PC/mobile | 意味に沿うナビを継承、具体的な入口はUX-01 |

旧Command名やテスト件数は新仕様の網羅性の基準にしない。#82で参考実装を調査し、要件ID→操作→正本→試験→Issueを埋める。新要件を実装済みと断定しない。
