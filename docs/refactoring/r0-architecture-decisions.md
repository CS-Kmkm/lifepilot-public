# R0: 情報設計・正本・ルーティングに関するADR候補

**Status: Proposed / 設計PRでレビュー待ち**（2026-10-12）。この文書は#82の**決定提案**を集約する。現在のコードに実装済みであると主張しない。PRの承認をもって#83〜#89の設計入力として凍結し、変更時はADRを明示改訂する。採用済み業務規則と矛盾した場合は [旧データ設計](../data-model.md)・[元要件](../concept.md) とソースの現行処理を優先し、無断変更しない。

## ADR-01 — 画面の分類はDomain × Perspective × Lifecycle（提案: 採用）

**Context:** `LifePilotApp.tsx` の現行`Page`は16種類を一列に並べ、現在の`/`のPage stateで表示を切り替える。

**Decision:** Common（Today/Inbox/Assistant/Search/Settings）、Domain（Food/Health。Household/Wardrobe/Work/Learningは採用後）、Perspective（Task/Goal/Calendar/Time/Finance/Inventory/Insights）を別グループの2階層ナビゲーションにする。各Domainの内部は概要/計画/記録・実績/履歴など必要な作業で分けるが、汎用フォームを強制しない。Lifecycleを独立のトップレベルメニューとして増やさない。

**Consequences:** R1のAppShellを先に作り、R2/R3の各業務UIを移す。現行16画面の全操作へのアクセスを維持し、未実装領域の空ページを表示しない。

## ADR-02 — URLを第一級のページ状態にする（提案: 採用）

**Context:** 現行`src/app/page.tsx` → `LifePilotApp.tsx`、`setPage`切替。Search/Reviewは`openPage(domain,date)`で画面移動するが、独立URLではない。

**Decision:** App Router上の深いURLを利用し、`/`は`/today`へ。R0目標は以下（最終実装の具体的な動的セグメントはR1でADRを補完可能）:

| 共通 | Domain | Perspective |
| --- | --- | --- |
| `/today`、`/inbox`、`/assistant`、`/search`、`/settings` | `/domains/food`、`/domains/food/meals`、`planning`、`cooking`、`stock`、`nutrition` | `/manage/tasks`、`routines`、`procedures`、`/manage/goals` |
| `/`（互換入口） | `/domains/health`、`sleep`、`exercise`、`measurements` | `/manage/calendar`、`planning`、`workday`、`/manage/finance`、`transactions`、`payments`、`recurring`、`accounts`、`import`、`/manage/inventory`、`/insights/review` |

各派生URLはフルパスを基底から連結する（表の`planning`は`/domains/food/planning`等）。元レコード参照はクエリ文字列の`?record=<ID>`等、安定したURL契約を採用し、IDが削除・復元されたときも元の操作と履歴/失効状態を適切に示す。**このパラメータ名はR1でテスト可能な契約として固定する**。

旧URL`/`、クライアントの`href="#today"`、ChatGPT callback `?chatgpt`、食事の選択日、検索・Reviewの元Recordリンクを確認し、旧hashへのアクセスを無言で無効化しない。Back/Forward/Reloadに加え、未保存フォームの離脱時の扱いを定義する。ここではデータ永続化を増やさない。

## ADR-03 — 在庫は横断正本、食材はその領域ビュー（提案: 採用）

**Context:** `Product`、`StockEvent`、`ShoppingItem` が共通正本。Food UIと横断Inventoryの双方に表示可能。

**Decision:** `/manage/inventory`は全品目、`/domains/food/stock`は食材だけを絞った専門ワークスペース。同じProduct ID/StockEventを共有する。Food側で食材の詳細編集をできるが、更新は`product.*`、`shopping.*`の既存型付きCommand。購買とExpenseの関係を複製しない。

**Consequences:** 表示用Projection/Filterは許容するが新たなFoodProduct/Stockイベント正本を作らない。衣服・設備への拡張は[#96](https://github.com/CS-Kmkm/lifepilot/issues/96)と[#100](https://github.com/CS-Kmkm/lifepilot/issues/100)の採用後。

## ADR-04 — Task / Routine / Procedure / Goalは意味の異なる正本（提案: 採用）

**Context:** `Task`は実行単位、`Routine`は生成規則、`Procedure`は提出・受付・確認の状態、`Goal`は意図・節目・維持/保護など。

**Decision:** トップレベルでは「タスク・目標」にグルーピングし、それぞれの独立した型と既存ID・Versionを維持。Routine生成Task、依存DAG、Procedure/GoalのTask関連は読み取りと型付き操作で結ぶ。`ManagementPlan`の休止・軽減・終了はTask完了やSubscription解除に変換しない。

## ADR-05 — Calendarには予定、期限、実績を種別付きで投影する（提案: 採用）

**Context:** Taskにduration estimateと予定、CalendarBlockに保護枠、ExercisePlan/Result、PaymentPlan/Subscription/Procedureに期日がある。汎用TimeEntryは現行には無い。

**Decision:** `CalendarViewItem`を**表示用** `sourceRef` + `kind` + date-only / instant / interval + `occupiesTime` + status/confirmed + owner/query range とする。`deadline`は占有時間ゼロ、`task_schedule`や保護枠は適切な時間幅、`actual`は確認済みの元Recordだけを用いる。完了時刻から活動分数を推測しない。WorkScheduleは背景条件であり`calendar_blocks`を勝手に生成しない。

**Consequences:** #86はRead Projection、汎用TimeEntryの新しい登録は[#99](https://github.com/CS-Kmkm/lifepilot/issues/99)に限定。予定の編集は元Commandを通す。日付だけのイベントに人工的な00:00を与えない。

## ADR-06 — Date-only / Instant / Timezone / Unknownを区別（提案: 採用）

**Decision:** UTC instantと現地日付を混ぜない。Date-onlyのdeadline・食事日付・購入日付を`T00:00:00Z`のような時刻に暗黙変換せず、保存元のtimezone/支払日等を尊重。Unknown/null、推定、本人確認済み、予定/実績を分離。新しいQuery/Projectionで既存の期間集計を再定義しない。R4/R5の端末Timezone差と日跨ぎを回帰する。

## ADR-07 — 横断検索は現行10領域を維持し、拡張は別ゲート（提案: 採用）

**Context:** `src/contracts/review.ts`の`searchDomains`は `subscription, inbox, task, availability, meal, stock, shopping, expense, cooking, procedure` の10件。

**Decision:** R5の第一段階ではこの10種を維持。健康/目標や将来Wardrobe等は検索・索引の用途、個人情報、未記録、結果の日付種別、深いURLへ戻る動線を設計/テスト後、**R5内の別小PRで採用判断**する。画面に「全Domain完全検索」を掲げない。

## ADR-08 — 共通の認証/Snapshot/Command Context、Domain UI独立（提案: 採用）

**Context:** 現行`LifePilotApp.tsx`には`/api/state`、`/api/commands`、Auth/Modal/Toast、各Domainフォームとnavが集中。

**Decision:** 全Routeは唯一のAppSession/AppSnapshot/CommandDispatcher/Concurrency/Undoを共有するProvider/Controllerを使う。Domain個別UIは`snapshot`/read modelとCommand interfaceの契約だけに依存する。Clientから直接DB書込みしない。R1では現行JSONB owner Snapshotを継続し、BFFの領域別Query/Repository PortはR6とD0 ADRに整合させる。大規模DB移行は#101以外では実施しない。

## ADR-09 — 金銭の正本を契約・請求・取引へ分離（提案: 維持）

**Decision:** 契約`Subscription`、請求予定`PaymentPlan`、支払実績`Transaction/Expense`、解約準備の`Task`は別。カレンダーで支払期限を表示しても支払実績にしない。Task完了で契約解除しない。領域別食事の費用は共通の同じ取引を参照。Receipt候補・原本と確定在庫/支出は区別する。

## ADR-10 — 今後の正規化RDB・AI検索は境界だけを先に規定（提案: 採用）

**Decision:** R0〜R7は`lifepilot_state`、レシート原本、Typed Commandの後方互換を保持する。将来の新Domain/AI利用にはRecordRef/owner/revision/source/deletionとRepository/Query Portが必要だが、全面DDL・FKの設計決定は[#100](https://github.com/CS-Kmkm/lifepilot/issues/100)、実データ移行は[#101](https://github.com/CS-Kmkm/lifepilot/issues/101)、Embedding/pgvectorの派生Indexは[#102](https://github.com/CS-Kmkm/lifepilot/issues/102)へ。R0の書類でRDB化済みと主張しない。

## ADR-11 — PCとmobileナビを意味に沿って分ける（提案: 採用）

**Decision:** DesktopはSidebarの3区分（Common / Domain / Perspective）と子ページ。mobileは主要導線（例：Today・Inbox・Task・Calendar・全メニュー）だけを固定表示し、全Domain/Perspectiveは1〜2操作のメニューから到達可能にする。**固定5タブに全16機能を圧縮しない**。未実装領域は表示しない。R1で実際の狭幅/キーボード/Back/Forward E2Eを定義する。

## レビュー判定と変更手順

| ADR | 状態 | 後続の必須入力 |
| --- | --- | --- |
| ADR-01〜11 | **Proposed。#82レビューで採否を決定** | #83〜#89の対象IssueにURL/正本/Queryの変更を反映 |

この文書が承認されるまでは、具体的なRoute名やRecordRefの新しい保存契約を確定済みとして実装しない。新しい機能の採用も同時に決めない。
