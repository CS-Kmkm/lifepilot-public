# LifePilot 既存機能の配置表（R0 baseline）

基準: 2026-10-12 `main` = `b93103178b185a92e8efa16f9322dc3a175f40b7`。本表はソースと画面構成から分かる**現行機能の配置案**であり、全Command網羅を保証する最終監査表ではない。実装前のR0で実際のCommand一覧・API・テスト・現行UIを照合し、漏れを埋めること。[統合コンセプト](product-concept.md)／[実装計画](implementation-plan.md)。 **完全なCommand/テスト単位の棚卸しと未決ADRは [R0 Issue #82](https://github.com/CS-Kmkm/lifepilot/issues/82) が担当**。

> **R0 / Issue #82のソース監査資料（2026-10-12）**: [現行16画面 × Domain/Perspective/Lifecycle × 正本/Command/テスト](r0-feature-traceability.md)、[133 Command kindの検証スキーマ](r0-command-inventory.md)、[61テスト＋1ヘルパーのkind直接言及](r0-test-coverage.md)、[当初要件と現状の差分](r0-requirements-gap.md)、[情報設計ADR案](r0-architecture-decisions.md)、[領域横断のユーザーフロー](r0-user-journeys.md)。既存の下表は**要約・初期配置案**として維持し、詳細な静的ソース対応は上記を参照。ADRはレビュー承認までProposedであり、実装・実機の受入れ済みを意味しない。

## 0. 配置の判定ルール（LifePilotの3軸・3層）

この表は単なるメニューの移動表ではない。すべての機能について次の**3つの軸**を判断する。

1. **生活領域（Domain）** — 食事・睡眠/運動/健康・家事・衣服・仕事・学習の**何について**の機能か。専門サブページで自然に操作できること。未実装領域は「将来候補」と記し空画面を作らない。
2. **横断観点（Perspective）** — 予定・時間・金銭・タスク/目標・在庫・分析の**どこからも**同じ記録を参照したいか。1つのDomainの機能でも複数のPerspectiveに公開され得る。
3. **管理段階（Lifecycle）** — **記録→管理→計画→実行・実績→振り返り・最適化**のどこに位置するか。実行・実績のない記録を後段の実績へ進めない。

UIの3層は、**(L1) Today/Inbox等の共通入口 → (L2) DomainサブページとPerspective横断ビュー → (L3) 同一正本・型付き関連・既存Command**。画面が2か所にあっても、L3の正本を二重保存しない。

### 横断の対応マトリクス（利用者に約束する体験）

| 生活領域 | Task/目標 | 予定・時間 | 金銭 | 在庫・所有物 | 振り返り |
| --- | --- | --- | --- | --- | --- |
| 食事 | 買い物・調理の行動へリンク（既存の実装範囲で） | 献立/食事予定・準備時間 | 食費・購入の同一Transaction | 食材、調理済み品、StockEvent | 栄養・在庫・費用 |
| 健康・睡眠・運動 | 運動Taskや目標と関連できる拡張余地 | 運動予定・確認済み活動時間。未記録は不明 | 発生した場合の関連費用（今回の自動生成なし） | 将来の器具等は採用時に追加 | 睡眠/運動/体調の出所・欠測 |
| 家事・生活 | 共通Task/Routine | 実施予定・家事時間（実績未記録は不明） | 日用品支出 | 日用品・補充 | 買い物・実行状況 |
| 衣服 | 将来の手入れTask | 将来の着用・手入れ予定 | 将来の購入費 | 将来の所有衣類 | 将来候補 |
| 仕事・学習 | 共通Taskから利用。専門画面は将来 | 予定/時間見積り、実績記録は将来 | 必要な関連費用は既存取引 | 教材・用具等は将来候補 | 将来の進捗・投入資源 |

**実装済みと将来候補を混同しない。** 例えば新しい汎用TimeEntry、衣服在庫モデル、仕事/学習の専門画面、新たな自動費用照合はこの再編の必須実装ではない。既存の運動結果や食事実績など、正本がある情報をまず横断Projectionへ公開する。

### 機能行ごとの「所属」より重要なチェック

- Domainから作成・更新した情報が、Perspectiveの画面に**同じID**で現れるか。
- 時間・費用・数量・目標の制約が異なる画面から参照されるとき、どれが正本か。
- 計画・提案・未確認・実績を混同しないか。
- 領域を移動しても、確認と入力の負担がかえって増えないか。
- 関連を辿って元記録、出所、訂正・取消・履歴へ戻れるか。

## 1. 現行メニュー全16件 → 移行先

| 現行メニュー | 新しい主な所属 | 想定パス | 正本・注意点 |
| --- | --- | --- | --- |
| 今日 `today` | 共通Home/Today | `/today` | Task、CalendarBlock、食事・在庫・支払などのProjection |
| 次の一歩 `assistant` | 共通Assistant | `/assistant` | A0はタスク限定、同意・差分確認・Command適用を保持 |
| Inbox `inbox` | 共通Capture/Inbox | `/inbox` | 原文・未整理・整理済み。提案を確定記録にしない |
| 定期の支払 `subscriptions` | 横断：金銭 > 定期支払 | `/manage/finance/recurring` | Contract/Subscription、各請求、解約準備Task |
| 健康・運動 `health` | 領域：健康 | `/domains/health` | HealthRecord、ExercisePlan/Result |
| 目標・管理 `goals` | 横断：タスク・目標 > 目標 | `/manage/goals` | Goal、ManagementPlan、節目・タスク関係 |
| 手続き `procedures` | 横断：タスク・目標 > 手続き | `/manage/tasks/procedures` | Procedure、Task前提、提出・確認を分離 |
| タスク `tasks` | 横断：タスク | `/manage/tasks` | Task、依存関係。領域属性は任意の拡張 |
| ルーティン `routines` | 横断：タスク > 繰り返し | `/manage/tasks/routines` | Routineと当該回のTaskを区別 |
| 時間の使い方 `planning` | 横断：カレンダー・時間 | `/manage/calendar/planning` | WeeklyTemplate、DayOverride、CalendarBlock、Task配置 |
| 振り返り `reflection` | 横断：分析・レビュー | `/insights/review` | 実績・欠測・未整理を区別。任意の振り返り |
| 食事 `meals` | 領域：食事 | `/domains/food` | MealとNutrition、献立／調理など |
| 在庫・買い物 `inventory` | 横断：在庫と食事の領域ビュー | `/manage/inventory`、`/domains/food/stock` | Product/StockEvent/ShoppingItemは一つ。表示をフィルタ |
| 支出 `finance` | 横断：金銭 | `/manage/finance` | Expense/Account/PaymentPlan/Budgetほか |
| 横断検索 `search` | 共通検索 | `/search` | 既存SearchDomain一覧を段階的に拡張 |
| 設定 `settings` | 共通設定 | `/settings` | 認証、通知、資格情報、出力・復元、Undo等 |

`/domains/food` 等のパスは設計案であり、R0のADRで最終確定する。既存 `/` は `/today` へ移動するか互換的に表示する。URL変更を機能のデータ形式変更と結び付けない。

## 2. コンポーネント・機能単位での所属

| 既存実装・コンポーネント | 主表示先／サブページ | 横断参照先 | 既存の正本・注意 |
| --- | --- | --- | --- |
| `LifeToday` | Today、食事概要への導線 | カレンダー・在庫・金銭 | Todayは確認の入口。元データを保存しない |
| `MealsPage` | 食事 > 記録 | Today、カレンダー、検索、分析 | 予定と実績、Mealの取消、支出リンクと在庫消費 |
| `MealCandidates` | 食事 > 献立・調理 | カレンダー、買い物・在庫 | 定番・需要・提案と確定を分離 |
| `LunchPlanning` | 食事 > 昼食計画 | カレンダーの勤務形態参照 | 勤務形態だけで食事需要を確定しない |
| `NutritionReview` | 食事 > 栄養・分析 | 横断分析（要約のみ） | 欠測と記録済みの区別 |
| `CookingInventory` | 食事 > 調理・作り置き | 全在庫・履歴、検索 | 原材料消費と出来上がりを二重計上しない |
| `InventoryPage`／`ProductLifecycle` | 全在庫 > 一覧・履歴 | 食事 > 食材、Today | 食品・日用品の同じProductを共有。残量訂正・購入取消 |
| Shopping / Purchase関連フォーム | 食事 > 買い物、全在庫 > 補充 | 金銭、Today、カレンダー | 買う予定は入庫・支出実績にしない |
| `ReceiptCapture`／`ReceiptInventory`／`ReceiptMappings` | 金銭 > 取込、在庫反映の確認 | 在庫、検索 | OCR候補・品目対応・確認済み登録・原本、操作中断 |
| `CsvFinance` | 金銭 > 取込／出力 | 取引 | プレビュー・重複回避・CSV安全対策 |
| `FinancePage`／`FinanceTransactions` | 金銭 > 取引・概要・口座・予算 | 食事、全体分析、検索 | 収支・返金・振替・口座・予算、未確認と実績 |
| `PaymentPlans` | 金銭 > 支払予定 | カレンダー（期限）・Today | 部分充当・手動精算を維持 |
| `SubscriptionsPage`／`SubscriptionTodayNotice` | 金銭 > 定期支払／Today | タスク・カレンダー・検索 | 契約・請求・解約準備は別状態 |
| `HealthPage` | 健康 > 睡眠／運動／計測 | カレンダー、分析 | 記録・運動予定・実績・本人確認を維持 |
| `GoalsPage`／`GoalsForms`／`ManagementForm` | 目標・管理 | タスク・Today・分析 | 増減維持保護と管理状態 |
| `DependenciesPanel`／`ProceduresPage` | タスク > 前提／手続き | Today・カレンダー・検索 | DAG、期限、提出と相手確認を維持 |
| Task / Routine / Planning forms in `LifePilotApp` | タスク > 一覧・繰り返し、カレンダー > 配置 | Today・各領域 | Task/Routine/CalendarBlock等は別概念 |
| `WorkdaySettings` | カレンダー > 勤務条件 | 食事の昼食計画、Task配置 | WorkScheduleを共通に参照 |
| `CrossDomainSearch` | 検索 | 全ての対象領域 | `contracts/review.ts` の登録を型付きadapter化 |
| `CrossDomainReview` | 分析 > 週月レビュー | 各領域へのリンク | 0～3件の変更は元のCommandで確認 |
| `AssistantPage` | 共通Assistant | Task・Routine・Today | A0以外の自動更新を増やさない |
| `NotificationSettings`・認証・輸出／復元 | 共通設定 | Today通知 | 秘密値の除外と復元後の通知停止 |

## 3. 正本・Projection・操作の所有関係

| ユースケース | 正本の責務 | 参照／Projection | 更新経路 |
| --- | --- | --- | --- |
| 食材を購入 | Shopping + Product/StockEvent + Expense | 食事・全在庫・金銭・Today | 既存の購入確定コマンド（原子的） |
| 食事実績を確定 | Meal + StockEvent + 必要なExpense link | 食事・栄養・在庫・金銭 | 既存食事確定コマンド |
| 契約請求を確認 | Subscription + PaymentPlan | 金銭・Today・カレンダー | 定期支払の既存Command |
| 解約準備を完了 | Task（Subscriptionへの参照） | Task・金銭・Today | Task Command。契約自体は解約しない |
| 運動を実施 | ExercisePlan + ExerciseResult | 健康・カレンダー・分析 | 健康の実績確認 |
| 予定を変更 | Task予定、CalendarBlock、各領域の予定のいずれか | カレンダー・Today | 正本に応じたCommand |
| 予算を変更 | Budget | 金銭・食事の予算参照・レビュー | Budget Command |
| AIの候補を採用 | 原文・候補・既存Task/Routine | Assistant・Today・Task | 差分確認後の型付きCommand |

### 既知の判断点（R0でADRに残す）

1. 食品の在庫詳細編集の第一導線は「食事 > 食材」か「全在庫」か。どちらでも正本は一つ。提案: 食品は食事の作業文脈を優先し、全在庫にも直接アクセス可能とする。
2. 「目標・管理」はタスク群の下か横断トップレベルか。提案: トップレベルでは「タスク・目標」をまとめ、深いURLは独立してよい。
3. 手続きは汎用タスクに置き換えず、専用記録を保つ。
4. ルーティンは一般タスクと同一化しない。ルールと発生回を区別する。
5. 時間実績は現行の運動実績等から参照可能な範囲のみ表示する。汎用TimeEntry追加は別Issue。
6. Calendarの全日イベントは予定・期限・確認日の種類で表示を区別する。金額の入る支払期限が予定占有分数に加算されない。
7. 「全領域の検索」は現行SearchDomainの対象を基準に、追加された健康・目標・Assistant等の検索必要性、出所・機密性・性能をR0で検討する。未対応を隠して「全領域対応」と表示しない。

## 4. 回帰シナリオ表（実装Issueから参照）

| ID | 最小シナリオ | 否定すべき誤動作 |
| --- | --- | --- |
| F-01 | `/` と深いURLでToday・領域ページを開き、更新後も復元 | URLが無効、画面選択が消える |
| F-02 | 食事の予定→実績→取消、在庫と支出リンクを確認 | 二重消費・二重支出・孤立参照 |
| F-03 | 献立と調理→作り置き→摂取 | 原材料を再消費、出来上がり数量がずれる |
| F-04 | 買い物→購入→レシート訂正→金銭と在庫確認 | 未確認候補で即入庫・二重計上 |
| F-05 | CSV取込→再取込→取引訂正→出力 | 二重登録・危険なCSV式の出力 |
| F-06 | 定期支払→請求→一部支払→精算→再開 | 未確認額を確定実績にする |
| F-07 | 解約準備Taskの完了→Subscription確認 | 契約まで解約済みに変わる |
| F-08 | Task期限と予定変更、Routine休止・再開、前提関係 | 期限消失、古い回の一括復活、DAG破壊 |
| F-09 | 運動予定→実績照合→修正 | 計画を実績扱い、未記録を0扱い |
| F-10 | 目標・節目の変更、管理軽減・休止 | 過去の義務・実績を自動消去 |
| F-11 | 横断検索→記録詳細→修正・復元→元ページ | 別レコードの更新、古いリンク |
| F-12 | AI候補→差分確認→適用／棄却／競合 | AIの提案が無確認で保存される |
| F-13 | バックアップ出力・復元、画像原本・秘密除外 | データ欠落、秘密情報の流出、通知の再送 |
| F-14 | PC / 360pxモバイルの直接URL・戻る・前面フォーム | 操作不能・入力中断の消失 |
| F-15 | 不明日・未確認支出・未分類Inboxの表示 | 0や期限超過・完了として誤集計 |

既存テストの期待値を、旧画面の文言に依存しているという理由だけで機械的に緩めない。テストを新しい利用行動に合わせて移す際は同等以上の意味上の保証を残す。

## 5. R0で追記する列

実装開始前、各機能行に **現行Command／API／保存場所／テストファイル／旧URLまたは状態／移行先／新URL／ドメインの正本／Cross-domain表示／担当PR／検証済み** を紐付け、空欄を残さない。PR完了時に行単位でチェックする。元Issueが延期で閉じられていても「実装済み」と書き換えない。
