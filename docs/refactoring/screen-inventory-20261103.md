# 画面と機能の一覧（段階 B の材料、2026-11-03）

読者: 本人。段階 B で UI・UX を調整し、機能を整理する時に、何を変えるかを選ぶための一覧。
状態: 2026-11-03 の main（`f7c72bd`）のコードから作った。この一覧を作るために、動きは何も変えていない。
範囲: `src/app/(lp2)/` の全 48 画面と、メニュー、画面どうしの重なり、メニューから行けない画面。目標の仕様は [体験の仕様](experience-spec.md) の UX-01（画面の URL と役割）にある。この文書は、実装の今の姿を記録する。

コードの位置は `src/features/lp2/` を `F/` と略す。「書く記録」は、画面から送る操作（Command）の種類である。

## 1. メニュー

メニューは [Shell.tsx](../../src/features/lp2/Shell.tsx) にある。幅 960px 以上では左に常に出る。それより狭い時は、下の帯の「メニュー」で開く。

| 順 | まとまり | 項目 → 画面 |
| --- | --- | --- |
| 1 | （見出しなし・記録の操作） | 活動を記録 → `/records/new`、購入を記録 → `/records/purchase/new` |
| 2 | 固定した領域 | 設定で固定した領域（最大 2 件）だけ。固定がなければ出ない |
| 3 | （見出しなし） | ホーム → `/home`、記録 → `/records`、確認待ち → `/records/review` |
| 4 | 生活領域 | 初期の順は 食事・睡眠・体調・運動・日用品・家事・衣服・所有物・仕事・学習。設定の表示と順で変えられる |
| 5 | 全体管理 | 取り込み・品目の整理・表示と許可・取得元と許可・検索・振り返り・予定・目標・手続き・プロジェクト・文脈・タスク・習慣・時間・お金・在庫 |

幅が狭い時の下の帯（主な移動先）は、ホーム・記録・予定・メニューの 4 つ。

**表示名のずれ**（メニューの名前と画面の見出しが違うもの）：

| メニュー | 画面の見出し |
| --- | --- |
| 予定 | 予定と記録 |
| 表示と許可 | 表示と許可の設定 |
| プロジェクト・文脈 | 文脈・プロジェクト |
| お金 | 最初のタブでは「支出」、ほかのタブでは「お金の管理」 |
| 日用品 | 日用品と買い物 |
| 衣服・所有物 | 衣服と持ち物 |
| 運動 | 運動の予定と実績 |

- **ホームの領域の一覧**は、別の短い名前（食事・睡眠・運動・家事・衣服・仕事・学習）を使う（[model.ts:12](../../src/features/lp2/model.ts#L12)）。ここで「**家事**」と書いたカードは、**日用品の画面**（`/domains/household`）を開く。家事の画面（`/domains/chores`）は、ホームの一覧にない。
- **領域の固定**は `/domains/<領域>` で項目を探す（[Shell.tsx:194](../../src/features/lp2/Shell.tsx#L194)）。そのため、日用品の領域を固定すると日用品の画面が出て、家事の画面は固定できない。日用品を表示しない設定にすると、日用品と家事の両方が消える。
- 次の画面はブラウザーのタブの題名が「LifePilot」だけになる：取り込み、確認待ち、振り返り、検索、表示と許可、取得元と許可。

## 2. 画面の一覧

### 2.1 入口と全体の画面

| 画面 | 何をする所か | 入口（メニュー以外の例） | 書く記録 |
| --- | --- | --- | --- |
| [`/home`](../../src/features/lp2/HomeView.tsx)（今日） | 次の予定、時系列、時間・お金・在庫の要約、確かめたいこと、領域の一覧 | `/` から自動で移る。新しい記録の画面と設定から戻る | なし（1 日 1 回、習慣の予定を自動で延ばす） |
| [`/records/new`](../../src/features/lp2/NewRecordView.tsx)（活動を記録／予定を作る） | 一般の活動か予定（題名・時間・領域）。`?mode=plan` で予定に切り替わる | ホーム、予定、記録の画面 | 活動の作成、予定の作成 |
| [`/records/purchase/new`](../../src/features/lp2/resources/NewPurchaseView.tsx)（買った物と金額を記録） | 購入と支出。行ごとに在庫に入れるか、領域 | ホーム、在庫、お金、記録、日用品、食事 | 購入の作成 |
| [`/records`](../../src/features/lp2/resources/RecordsView.tsx)（記録の履歴） | 購入（日付あり・なし）と、活動・予定の時系列 | 振り返り、購入の画面から戻る | なし（見るだけ） |
| [`/records/review`](../../src/features/lp2/ingestion/IngestionView.tsx)（確認待ち） | 取り込んだ原文と候補を確かめ、反映・拒否・購入や支払への関連付け | 取り込み、検索、記録の出所の表示、食事の AI 相談 | 取込の反映・拒否・再処理・取消・消去・原文の伏せ字・関連付け・規則 |
| [`/capture`](../../src/features/lp2/ingestion/IngestionView.tsx)（取り込み） | 原文や短いメモ、ファイルの行、PayPay の CSV、Apple Health の書き出しを入れる。取得元を作る | 確認待ち | 取込の受け取り・一括反映・取得範囲、取得元の保存 |
| [`/settings`](../../src/features/lp2/settings/SettingsView.tsx)（表示と許可の設定） | 領域の表示・順・固定、ホームと検索の健康・仕事の表示、AI 相談の許可、PC 用のトークン、バックアップ | ホーム、食事の AI 相談 | 設定の保存、AI の許可と取消。トークンの発行・取消、出力と復元 |
| [`/settings/connections`](../../src/features/lp2/ingestion/IngestionView.tsx)（取得元と許可） | 取得元ごとの許可・停止・自動反映・取得範囲 | 取り込み、確認待ち、振り返り、バックアップ | 取得元の保存 |
| [`/search`](../../src/features/lp2/review-search/SearchView.tsx)（記録を検索） | すべての記録を、語・種類・領域・状態・確かさ・文脈・期間で探す | 振り返り | なし |
| [`/review`](../../src/features/lp2/review-search/ReviewView.tsx)（振り返りと次の計画） | 週・月の時間、取得範囲、食事、日用品の消費、お金、未払いの請求。次の期間の予定とタスク | 検索 | タスクの作成 |

### 2.2 全体管理

| 画面 | 何をする所か | 入口（メニュー以外の例） | 書く記録 |
| --- | --- | --- | --- |
| [`/manage/calendar`](../../src/features/lp2/CalendarView.tsx)（予定と記録） | 予定と記録の時系列、締め切りの一覧 | ホーム、活動・予定の詳細から戻る。下の帯 | なし（予定を自動で延ばすだけ） |
| [`/manage/time`](../../src/features/lp2/TimeView.tsx)（時間） | 時間の集計（実績と予定、日ごと、取得範囲） | ホーム、振り返り、睡眠・運動の詳細 | なし |
| [`/manage/money`](../../src/features/lp2/finance/FinanceView.tsx)（お金の管理） | タブ：口座と残高、収入・支出・振替、予算、契約、請求・支払照合、購入日で見る支出（最初のタブ） | ホーム、食事（食費）、日用品、購入の詳細、振り返り | 口座・予算・契約・請求の保存、取引の作成・訂正・取消・返金・口座への支払の関連付け、請求の照合とその解除 |
| [`/manage/inventory`](../../src/features/lp2/inventory/InventoryWorkspace.tsx)（在庫） | 在庫の一覧と品目の登録 | ホーム、食事、日用品、お金、品目の整理 | 品目の作成 |
| [`/manage/inventory/[id]`](../../src/features/lp2/inventory/InventoryDetailView.tsx)（品目の在庫） | 1 品目の在庫・履歴・出入り・残量の確認 | 在庫の一覧、食事、家事、振り返り、品目の整理 | 在庫の出入りと残量の確認（記録・置換・取消・訂正） |
| [`/manage/products`](../../src/features/lp2/products/ProductManager.tsx)（品目の整理） | 品目の訂正・使用終了・統合・一括の分類 | 在庫、品目の在庫 | 品目の整理 |
| [`/manage/tasks`](../../src/features/lp2/planning/PlanningView.tsx)（タスク・習慣） | タスクと習慣の作成と一覧（`?tab=routines`） | タスク・習慣の詳細から戻る | タスク・習慣の作成 |
| [`/manage/goals`](../../src/features/lp2/advanced-planning/GoalsView.tsx)（目標） | 目標の作成と一覧 | 振り返り | 目標の作成 |
| [`/manage/procedures`](../../src/features/lp2/advanced-planning/ProceduresView.tsx)（手続き） | 手続きの作成と一覧 | 手続きの詳細から戻る、検索の結果 | 手続きの作成 |
| [`/manage/contexts`](../../src/features/lp2/work-learning/ContextsWorkspace.tsx)（文脈・プロジェクト） | 文脈・プロジェクトの作成と一覧 | 仕事・学習 | 文脈の作成 |

### 2.3 生活領域

| 画面 | 何をする所か | 入口（メニュー以外の例） | 書く記録 |
| --- | --- | --- | --- |
| [`/domains/food`](../../src/features/lp2/food/FoodView.tsx)（食事） | 料理・定番・献立・調理・摂取、栄養、買い足しの候補、AI の献立・買い物の相談。`?entry=` で 1 件の詳細 | ホーム、活動の詳細、確認待ち、振り返り | 食事の記録・訂正・取消。AI 相談の作成・送信・回答の確認 |
| [`/domains/sleep`](../../src/features/lp2/health/SleepWorkspace.tsx)（睡眠・体調） | 睡眠と計測の履歴、入力（睡眠／体調・計測の切替） | ホーム | 睡眠、計測の作成 |
| [`/domains/exercise`](../../src/features/lp2/exercise/ExerciseWorkspaceView.tsx)（運動の予定と実績） | 予定を作る・実績を記録・メニューを作る、一覧 | ホーム | 運動の予定・実績・メニューの作成 |
| [`/domains/work`](../../src/features/lp2/work-learning/SessionWorkspace.tsx)（仕事） | 仕事の時間を記録（新しく、または既存の活動に付ける） | ホーム、文脈 | 仕事の記録・付け足し |
| [`/domains/learning`](../../src/features/lp2/work-learning/SessionWorkspace.tsx)（学習） | 仕事と同じ画面で学習を記録。教材の管理 | ホーム、文脈 | 学習の記録・付け足し、教材の作成 |
| [`/domains/household`](../../src/features/lp2/resources/DomainResourceView.tsx)（日用品と買い物） | 日用品に分類した支出・在庫・購入 | ホームの「家事」のカード、家事の画面 | なし（購入の記録へのボタン） |
| [`/domains/chores`](../../src/features/lp2/household/HouseholdView.tsx)（家事） | 家事の登録、前回と次回の日付、場所ごとの一覧。実施の記録は家事の詳細で行う | 家事の詳細から戻るだけ | 家事の作成 |
| [`/domains/wardrobe`](../../src/features/lp2/wardrobe/WardrobeView.tsx)（衣服と持ち物） | 持ち物・組み合わせ・着用・手入れの作成（`?new=` で開いて始まる）と一覧 | ホーム | 持ち物・組み合わせ・着用・手入れの作成 |

### 2.4 記録の詳細

どれも `/records/<種類>/[id]` で、見出しは記録の題名。一覧の行・検索の結果・作成の直後・関連する記録の詳細から開く。メニューには直接はない（開いている間は、対応する領域か管理の項目が選ばれた表示になる）。

| 種類 | 画面 | 書く記録 |
| --- | --- | --- |
| 活動 | [ActivityDetailView](../../src/features/lp2/ActivityDetailView.tsx) | 訂正・取消、運動の実績として付ける |
| 予定 | [ScheduleDetailView](../../src/features/lp2/ScheduleDetailView.tsx) | 訂正・取消、予定から実績を記録 |
| 購入 | [PurchaseDetailView](../../src/features/lp2/resources/PurchaseDetailView.tsx) | 訂正・取消・返金・照合 |
| タスク | [TaskDetailView](../../src/features/lp2/planning/TaskDetailView.tsx) | 訂正・完了・再開・飛ばす・取消・延期、依存・活動・予定の関連付け |
| 習慣 | [RoutineDetailView](../../src/features/lp2/planning/RoutineDetailView.tsx) | 訂正・休止・再開・終了・次の回のタスクの作成 |
| 目標 | [GoalDetailView](../../src/features/lp2/advanced-planning/GoalDetailView.tsx) | 訂正・状態・終了・タスクの関連付け、進み具合、節目 |
| 手続き | [ProcedureDetailView](../../src/features/lp2/advanced-planning/ProcedureDetailView.tsx) | 訂正・状態・取消、手順 |
| 文脈 | [ContextDetailView](../../src/features/lp2/work-learning/ContextDetailView.tsx) | 訂正・終了、記録の関連付け |
| 仕事・学習 | [SessionDetailView](../../src/features/lp2/work-learning/SessionDetailView.tsx) | 訂正・取消 |
| 教材 | [MaterialDetailView](../../src/features/lp2/work-learning/MaterialDetailView.tsx) | 訂正・使用終了 |
| 睡眠 | [SleepDetailView](../../src/features/lp2/health/SleepDetailView.tsx) | 訂正・取消 |
| 計測 | [MeasurementDetailView](../../src/features/lp2/health/MeasurementDetailView.tsx) | 訂正・取消 |
| 運動 | [ExerciseEntryView](../../src/features/lp2/exercise/ExerciseEntryView.tsx) | 予定から実績、訂正・取消、予定の結果 |
| 運動のメニュー | [ExerciseMenuView](../../src/features/lp2/exercise/ExerciseMenuView.tsx) | 訂正・使用終了 |
| 家事 | [ChoreDetailView](../../src/features/lp2/household/ChoreDetailView.tsx) | 訂正・終了、**実施の記録**（消費した日用品を含む）、消費の取消 |
| 持ち物・組み合わせ・着用・手入れ | [wardrobe](../../src/features/lp2/wardrobe/) の各詳細 | 訂正・取消、組み合わせの品の変更 |

画面ではなく、ページの中で詳細を開くものもある：食事の 1 件（`/domains/food?entry=`）、お金の記録（`/manage/money?f-kind=…&f-id=`）、品目（`/manage/products?id=`）、確認待ちの 1 件（`/records/review?source=`）、取得元（`/settings/connections?source=`）。

## 3. 画面どうしの重なり

同じことを複数の画面でできる所。整理の候補として挙げる（どれを残すかは本人が決める）。

| 何を | できる画面 |
| --- | --- |
| 支出を記録する | 購入の記録（`/records/purchase/new`）、お金の「収入・支出・振替」、取り込み→確認待ち（レシートの候補、PayPay の CSV） |
| 支出を見る | お金の最初のタブ（購入日で見る支出）、日用品と買い物、ホームのお金の欄、記録の履歴の購入 |
| 時系列を見る | 記録の履歴（`/records`）と予定と記録（`/manage/calendar`）。ホームはその一部 |
| 予定を作る | 活動を記録の「予定を作る」、運動の「予定を作る」、食事の献立、習慣（曜日を決め、「曜日ごとの回を予定として作る」を選んだ習慣は、4週間先まで予定を自動で作る）。タスクに予定日を付けるのは予定とは別の記録 |
| 時間の記録を作る | 活動を記録、仕事・学習・運動の記録、食事の記録（時刻つき）。既存の活動に付けるのは、仕事・学習は各領域の画面から、運動は活動の詳細から |
| 品目を作る | 在庫の「品目を登録」、購入の記録の「新しい品目」、取り込みの候補。整理は品目の整理だけ |
| 在庫を変える | 品目の在庫（出入り・残量）、購入（在庫に入れる行）、食事（在庫から食べる・調理）、家事の実施（消費） |
| 取得元を作る | 取り込みと、取得元と許可 |
| 設定 | 表示と許可（領域・AI・バックアップ）と、取得元と許可（取り込みの取得元）が別の画面 |
| タスクを作る | タスク・習慣と、振り返り |

## 4. メニューからの行きやすさ

- メニューから行けず、どこからもリンクがない画面は、ない。
- 記録の詳細（2.4）と品目の在庫（`/manage/inventory/[id]`）は、メニューにはない。一覧・検索のほか、作成の直後（活動・予定）や、関連する記録の詳細（食事から活動・品目の在庫など）から開く。
- **家事**（`/domains/chores`）は、メニューの「家事」からしか行けない。ホームの「家事」のカードは日用品の画面を開き、固定もできない。
- **手続き**（`/manage/procedures`）は、メニューのほかは、詳細から戻るリンクと検索の結果だけ。
- 体験の仕様（UX-01）は「全機能へメニューから 2 選択以内」としている。左のメニューが出ている幅では 1 選択で、狭い幅ではメニューを開いて 2 選択になる。

## 5. 使っていないもの

- 日用品の画面の部品（[DomainResourceView](../../src/features/lp2/resources/DomainResourceView.tsx)）に、食事用の表示（食材と食費）が残っている。食事の画面はもう使っていない。
- `/api/lp2/summary` は試験だけが使い、画面は使っていない（ホームと時間は `/api/lp2/time-summary` を使う）。
- PC 用の API（`/api/lp2/ai-worker/*`）は、画面ではなく PC の常駐プログラムが使う。これは設計どおり。
