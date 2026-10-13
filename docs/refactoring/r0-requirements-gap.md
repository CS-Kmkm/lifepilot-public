# R0: 当初要件と現行実装の差分監査

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](README.md)、継承・置換の判断は[対応表](feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**監査基準**: `main` `b93103178b185a92e8efa16f9322dc3a175f40b7`（PR #80のドキュメント統合前の実装コード）。根拠は [.ai/reviews/original-concept.md](../../.ai/reviews/original-concept.md)、[docs/concept.md](../concept.md) §3〜4、[implementation-requirements.md](../implementation-requirements.md) のF01〜F40、[現行型](../../src/contracts/domain.ts)、[全Command](r0-command-inventory.md)、[機能配置](r0-feature-traceability.md) と [Product Gap Epic #90](https://github.com/CS-Kmkm/lifepilot/issues/90)。本書は**実装スコープと未実装要件の分類**を示すもので、実機評価や機能品質を測定した結果ではない。

## 1. 区分の定義

- **実装済み（コード存在）**: 保存モデル・操作・画面・関連テストがソースにある。運用条件・実機精度の受入れ済みを意味しない。
- **部分実装**: 基本モデル/操作はあるが、当初想定した省力化・分析・専門的なワークフローが限定される。
- **未実装**: 実装コードに相当のDomainモデル/UIがなく、既存の汎用Task等での代用に留まる。
- **延期/要採用判断**: #2/#23/#75の外部連携・実機実評価・高度化、または#90の新領域。Open Issueを採用済みと読まない。
- **再配置のみ**: #81のR1〜R7で扱う既存実装の所属・導線改善。新機能を暗黙に発生させない。

## 2. 元の利用要求とコードの現状

| 元要件・管理段階 | 確認済み現行実装（正本/Command） | 差分・注意 | 追加Issue / 分類 |
| --- | --- | --- | --- |
| Todayが次の行動を示す | `LifeToday`、`buildToday`、Task/期限/Inbox、SubscriptionTodayNotice | 各領域の全情報を統合した生活全体の行動支援は段階的 | #87 再配置/部分実装 |
| Inboxと外部Quick Capture | InboxItem、`capture.add`、`inbox.*`、`/api/capture` | AIによる全領域の原文解釈は別段階 | #87/#103 部分実装 |
| Calendar、勤務形態、保護時間 | WeeklyTemplate、DayOverride、CalendarBlock、WorkSchedule、`planning.*`、`workday.*` | 16ページ外の全領域予定/期限集約と実活動時間は別途 | #86再配置、#99追加、外部同期#2 |
| Task・Routineと前提条件 | Task/Routine、`task.*`、`routine.*`、`procedure.*`、Dependency DAG | 家事専用UI、仕事/学習とTaskの型付き領域関連は未整備 | #83/#85再配置、#95/#97/#98候補 |
| 食事の予定と摂取実績 | Meal、`meal.save/confirm/revert/delete`、Consumption | 予定/実績を保持するが、全体の入力・調理・買い物の自動化は限定的 | #84再配置、#92部分実装 |
| 献立候補・定番・需要・勤務連携 | `meal.template.*`、`meal.proposal.*`、`meal.preferences.save`、`workday.lunch.plan` | 料理技能・飽き・週の保存容量・予算・調理負担を包括した候補最適化は未達 | #92候補 |
| 在庫・消費・廃棄・補充 | Product/StockEvent/ShoppingItem、`product.*`、`shopping.*` | 食品単位の数量・段階量等が存在。ロット・厳密な期限一括管理は保留 | #84/#85再配置、#2/#23保留 |
| 調理・作り置き | Cooking/StockEvent、`cooking.*`、Mealと製品への参照 | 在庫と消費の基本連携はある。技能・レシピ学習・調理習熟は限定的 | #92候補 |
| 購入から在庫・金銭へ | `shopping.purchase`、StockEvent、Expense、Undo/訂正 | 部分情報・取消は実装。実店舗チラシ/特売/外部自動購入は保留 | #84/#85再配置、#23保留 |
| 価格履歴・セールを条件に買う | 取引・商品・店名の基礎データと月別支出 | 店舗ごとの比較可能な価格観測・チラシ・Offersを構造化する仕組みは未実装 | #2/#23保留。#92で勝手に再開しない |
| レシートOCRで品目・支出・在庫反映 | Receipt/ReceiptMappingと`receipt.*`、`receipt.mapping.*`、原本別保存、候補確認 | 合成データの機能は存在。実レシート精度・操作負荷の実測は未完 | #75保留。#85は画面再配置 |
| 栄養記録・期間集計 | Nutrition/NutritionTargets、`nutrition.targets.save`、栄養集計 | 現行は記録済み値中心。食品DB自動推定・食事計画への広域制約反映は限定 | #84再配置、#92候補 |
| 金銭・予算・口座・取引 | Account/Budget/Expense/Transaction/PaymentPlan/Match、`account.*`、`transaction.*`、`payment.*` | 主要な記録と照合は存在。生活全体の将来の予算配分・時間との最適化は追加設計 | #85再配置、#90で必要時に別Gap追加 |
| 定期契約・請求/支払期限 | Subscription/PaymentPlan/Task、`subscription.*`、`payment.*` | 契約/請求/精算/解約準備Taskを区別。期限の全体Calendar公開は未 | #85/#86再配置 |
| 睡眠と保護枠 | HealthRecord/HealthSettings、`health.record.*`、`health.settings` | 量と実績の基本記録はある。質/習慣・深い傾向と次の行動への反映が限定 | #93追加候補 |
| 運動の予定・実績 | ExercisePlan/Result、`exercise.plan.*`、`exercise.result.*` | 詳細種目/セット・運動メニューや継続支援が未整備。外部Watch同期は保留 | #94追加候補、#23保留 |
| 体重・体調・活動 | HealthRecord、手入力と出所 | 基本的な記録はあるが統合検索と高度分析は限定 | #84再配置、#87検索採否 |
| 家事・生活ルーティン | Task/Routine、Product/StockEventの代用 | 家事種別・必要周期・必要備品・労力を専門的に扱うページはない | #95追加候補 |
| 衣服・所持品・手入れ | 汎用Productはあるが衣服の専用型/着用・組合せモデルなし | 在庫数量と固有の衣服を同一の物理モデルと断定しない | #96追加候補 |
| 仕事・プロジェクト・投入時間 | Task/Calendar/WorkSchedule | 専用Project/WorkItemと確定作業時間はない。勤務条件は業務記録ではない | #97、共通TimeEntry #99 |
| 学習・教材・学習セッション | Task/Goalで計画や節目を代替可能 | 専用LearningSession/教材/学習実績と共通TimeEntryなし | #98、#99 |
| 長期Goal・意図・制約 | Goal/Milestone/Management、`goal.*`、`management.*` | 基本機能あり。全領域の複数制約による計画最適化は未採用 | #85再配置、#90に新Gap必要なら追記 |
| 横断検索・週月レビュー | `searchRecords`、`recordDetail`、`reviewPeriod`、`review.apply` | SearchDomainsは**10種類**でHealth/Goal未登録。期間集計はあるが新Domain未対応 | #87再編/追加範囲ADR |
| AIの自然言語操作と根拠 | Assistant A0（タスク/ルーティン）、`assistant.*`、候補・同意・差分適用 | Food/Health等の全領域AI、Embedding、用途別Life Contextは未 | #103設計、#102検索設計、#2実モデル評価保留 |
| AIの出所・監査・確認 | `journal`、`operations`、ReceiptとAssistant候補/履歴 | すべての候補と元Recordを統合する共通RDB/FKは未 | #100設計、#101実装採用待ち |
| 非公開原本、旧データ、Undo | `lifepilot_state` JSONB、Receipt originals、`action.undo`、`/api/export/restore` | 安全規則の既存実装あり。正規化FKによる広域制約・Embedding削除伝播は未 | #100〜#103別系統 |

### 出典の分離

`docs/concept.md` §3〜4の**採用済み12領域・段階成熟度**と、#90で追跡する**追加の9カテゴリの生活ニーズ**は粒度が異なる。例えば「家事」は元コンセプトのHousehold/Routine、「仕事」は元のCalendar/Work Modeだけではなく後のプロジェクト・実作業時間ニーズ、「衣服」は後から整理されたDomain候補も含む。両方を「当初9領域＝既に全機能採用済み」とは扱わない。

## 3. 追加機能の優先判断（提案、未採用）

| 候補 | 新規正本が必要か | 推奨する先行の契約 | 採用状態 |
| --- | --- | --- | --- |
| #92 Food高度化 | 既存のMeal/Stock/Budgetを最優先で再利用 | #84/#85完了、制約の出所と調理負担評価 | 未採用 |
| #93 Sleep傾向 | 既存HealthRecordの拡張を検討 | #84、プライバシーとUnknown | 未採用 |
| #94 Exercise Menu | 種目/実施内容の型が必要かADR | #84、ExercisePlan/Result互換 | 未採用 |
| #95 Household | 既存Task/Routineを再利用 | #83/#85、備品はProduct共有 | 未採用 |
| #96 Wardrobe | 独立WardrobeItemの候補 | #100 Relation/owner/削除契約、#85 Inventory view | 未採用 |
| #99 Universal Activity | 新規TimeEntryの候補 | #86の読み取りProjectionと#100のRDB/Source契約 | 未採用 |
| #97 Work、#98 Learning | 専門Project/Learning Session候補 | #99/#100、秘密とAI用途制限 | 未採用 |

**#82の完了で新機能を実装・採用しない。** 採用・不採用や価格比較等の旧保留条件はEpic #90と[#2](https://github.com/CS-Kmkm/lifepilot/issues/2)に明確に残し、本人の優先順位を待つ。

## 4. フォローアップ

- F01〜F40の各要件の詳細文言は `docs/implementation-requirements.md` を正とし、実装済みの主張はソース・テスト実行の追加証拠で確定する。Issue #82の静的監査から実機受入れ完了は導かれない。
- 全領域のRDB/FK・Embedding正本・Indexの設計は [D0 #100](https://github.com/CS-Kmkm/lifepilot/issues/100) の入力として、[r0-feature-traceability.md](r0-feature-traceability.md) と [r0-command-inventory.md](r0-command-inventory.md) を利用する。
- URL/ナビの設計判断は [R0 ADR](r0-architecture-decisions.md)、ユーザーシナリオは [R0 Journeys](r0-user-journeys.md) を参照する。
