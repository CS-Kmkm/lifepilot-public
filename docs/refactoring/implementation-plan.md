# LifePilot 統合リファクタリング：実装・移行計画

状態: 2026-10-12 設計・Issue起票用。基準main: \`b93103178b185a92e8efa16f9322dc3a175f40b7\`。実装着手時は最新mainとの差分と進行中PRを再確認する。目的は [統合コンセプト](product-concept.md)、詳細な現行→目標の対応は [機能配置表](feature-map.md) を正とする。

## 対応するGitHub Issue（2026-10-12起票）

- [Epic #81](https://github.com/CS-Kmkm/lifepilot/issues/81): 全体進捗・ゲート・最終受入れ
- [R0 #82](https://github.com/CS-Kmkm/lifepilot/issues/82): 監査・設計確定
- [R1 #83](https://github.com/CS-Kmkm/lifepilot/issues/83): Shell・URL
- [R2 #84](https://github.com/CS-Kmkm/lifepilot/issues/84): 食事・健康
- [R3 #85](https://github.com/CS-Kmkm/lifepilot/issues/85): 金銭・タスク・在庫
- [R4 #86](https://github.com/CS-Kmkm/lifepilot/issues/86): Calendar/Time
- [R5 #87](https://github.com/CS-Kmkm/lifepilot/issues/87): Today・検索・分析
- [R6 #88](https://github.com/CS-Kmkm/lifepilot/issues/88): Application・Contracts
- [R7 #89](https://github.com/CS-Kmkm/lifepilot/issues/89): UX・全回帰

## 0. 全担当に共通の作業契約

**優先順位は (1)既存の意味・安全性とデータ互換性 (2)利用導線の改善 (3)コード責務分離 (4)見た目の統一。** 整理を理由に実績・履歴を破壊しない。

- 原則は **挙動互換の分割→ページ・URL移動→横断読み取りProjection→必要な内部モジュール分割**。追加機能・DB移行を混在させない。
- \`docs/concept.md\`、\`docs/requirements.md\`、\`docs/data-model.md\`、\`docs/architecture.md\`、既存機能の仕様記録を確認する。既存契約と衝突する場合はADRを残し、承認されるまで変更しない。
- \`src/contracts/domain.ts\` などのデータ型、Command kind/payload、API、ID、operation_key、版、削除・Undo・出力／復元の互換を原則維持する。変更が不可避な場合は移行・旧形式読込・回帰テストを先に定義する。
- 一つの変更PRでデータ移行・UI大改造・業務規則変更を組み合わせない。各PRは単独でレビュー・動作確認・ロールバックできる範囲に絞る。
- すべてのUIは画面で表示する同一データ正本を参照する。Projectionは表示用で、無断の書き戻しをしない。
- 未確認と0、期限と占有予定、計画と実績、候補と確定、契約と請求と入金、消費と入庫を混同しない。AIとOCRの推定は本人確認を経る既存ルールを維持。
- 新たな外部サービス・課金・API有効化・本番のデータ送信・設定変更・本番DBの変更を行わない。延期中の [#2](https://github.com/CS-Kmkm/lifepilot/issues/2)、[#75](https://github.com/CS-Kmkm/lifepilot/issues/75)、[#23](https://github.com/CS-Kmkm/lifepilot/issues/23) を自動再開しない。
- 失敗した試験をスキップして合格としない。既存の意図的な skip は理由を明示して引き継ぐ。CI/Playwrightの合成検証を実機検証や実モデル精度の合格として報告しない。

## 1. アーキテクチャの境界

\`\`\`text
src/app/              URL / route / layout （Next.js App Router）
src/ui/               AppShell / common interactions / temporary adapters
src/features/         UI + presentation hooks organized by feature or use-case
src/contracts/        typed domain contracts and read models
src/modules/application/  commands, use cases, cross-domain orchestration
src/modules/rules/    domain/pure business rules
src/platform/         persistence, auth, OCR/AI, integrations
\`\`\`

これは**目標構造**であり、全ファイルの一括移動や、新規フォルダ名への強制を意味しない。既存 \`src/ui\` コンポーネントをまず機能の境界で移動・切り出し、機能が安定してからファイル名・配置を整える。AppShellはナビゲーション・Session・共通操作／エラーの提供だけとし、領域個別のフォームを直接内包しない。

### 状態・API境界

現行は \`src/app/page.tsx\` → \`LifePilotApp\` に全画面が載り、\`/api/state\` のSnapshotと \`/api/commands\` を共有する。最初はこの契約を変更せず、**一つの共通AppProvider / CommandContext** から各Routeに注入する。誤って各ページで別々の保存・競合処理を実装しない。

- 実行中の操作、失敗後の未確定状態、復元確認、認証切れ、モーダルとトーストをRoute切替でも扱えるよう設計する。
- 認証済みセッションと明示的な本人確認は既存Server APIを通す。ClientからDBへ直接アクセスしない。
- Snapshotの全領域再読み込みは当初維持してよい。分割後に必要なら測定して、正本が変わらないQuery分割を別PRで検討。
- 永続化は当面 \`lifepilot_state\` JSONBとレシート原本テーブルを維持。全面的なリレーショナル再設計は別の意思決定。

### Cross-domain Read Model 契約

最低限の例（R0で最終化し、必要なものから導入）:

\`\`\`ts
type RecordRef = { kind: string; id: string };
type CalendarViewItem = {
  key: string; source: RecordRef;
  kind: "time_block" | "task_schedule" | "domain_plan" | "deadline" | "observation";
  title: string;
  date?: string;        // date-only に架空の 00:00 を与えない
  start?: string; end?: string; // 実際に時刻があるときのみ
  status: string;
  occupiesTime: boolean; // deadline は false
};
\`\`\`

この例をそのまま保存形式にしない。CalendarItemは各領域のSelector/Adapterの合成結果とし、既存の正本へ参照する。\`occupiesTime\` と \`actual\` は異なる。TimeProjectionは実績のあるものしか実績として表示しない。領域の新規登録を一つの画面分岐に直書きしないため、登録表とAdapterインターフェースを整備するが、過度に汎用化しない。

## 2. 段階・PRの分割と受入れ

各段階に対応するIssueを独立して作る。以下は実装担当への最小作業指示であり、Issueには変更ファイル・必要なテスト・受入れ条件を詳記する。

### R0 — 監査とInformation Architectureの確定（仕様先行）

1. 16画面のすべての機能、フォーム、Command、状態、関連リンク、操作のテストを棚卸しする。
2. \`feature-map.md\` を元に、所有者（正本）・操作経路・Projection・新URL・旧画面遷移を埋める。
3. 曖昧な画面の所属（食材在庫と全在庫、ルーティン、目標、手続き、勤務条件）をADRで決める。
4. ユーザージャーニー（食事→購入→支出、定期支払→Task、健康計画→実績、Inbox→AI候補→確定）をPC/mobileのページ遷移として書く。
5. **ゲート**: 追加要件・DB変更なしに既存機能を失わず移せる設計をレビューしてからR1へ。

### R1 — AppShell、URL、ナビゲーションの分離

1. \`LifePilotApp.tsx\` の認証／Snapshot取得／Command送信／エラー・競合／モーダルを共通Providerとして独立する。
2. \`src/app\` にRouteを作り、既存各画面をAdapterとして表示できる状態から始める。各URLで直アクセス・リロード・戻る／進むを可能にする。
3. Desktop側は生活領域・横断管理・共通機能を明確に分けた階層Sidebar、mobile側は主要ナビ＋全ページメニュー。
4. \`/\` の利用者を既存Todayへ誘導する。旧画面キー参照・日付指定・Search結果からの遷移は互換ルーティングを検討し、直接切捨てない。
5. **ゲート**: 表示機能と保存/認証/競合/未確定操作のふるまいが旧版と同等。PC/360pxのブラウザー回帰追加。

### R2 — 領域別の画面を再配置

1. 食事: 食事記録、献立・需要、調理・作り置き、食品・買い物、栄養の各サブページへ。既存Meal/Stock/Shopping/Expense linksを壊さない。
2. 健康: 睡眠、運動の予定・実績、体重・体調・活動の記録／レビューを見通しよく分ける。
3. 専用機能未実装の家事・衣服・仕事・学習はメニューに空画面を作らない。既存の一般TaskやProductの導線は維持。
4. **ゲート**: [feature-map.md](feature-map.md) のF-02〜F-04、F-09と関連シナリオが通る。権限・確認・原本の意味が同じ。

### R3 — 横断管理画面の再配置

1. 金銭: 取引、口座・予算、支払予定・部分充当、定期支払、レシートOCR・CSV取込をページ分割。
2. タスク・目標: Task一覧、Routine、依存関係、手続き、目標・管理状態を一つのメニューグループに配置する。ただし保存モデルは別々。
3. 全在庫: 食品・日用品を一元表示し、食品領域へのフィルタ・詳細導線を提供。別の在庫を作らない。
4. **ゲート**: F-04〜F-08、F-10、F-11と関連フローが通る。定期請求から解約準備Taskへの参照が壊れない。

### R4 — カレンダー・時間の共通Projection

1. 予定候補、タスク日時・期限、カレンダー固定枠／保護枠、勤務形態、食事／運動の予定、請求／手続き期限を**種別つき表示**で集約する。
2. \`date-only\`、\`timezone\`、\`unknown\`、\`scheduled\`、\`completed\` を区別し、日付しかないものに時刻を作らない。
3. 実際に時間を占有する予定だけ配置計算に関与。期限や金銭額から占有時間を作らない。既存の自動配置ルールの変更は含めない。
4. 期間・領域・種別フィルタ、元ページへの遷移を提供。既存の計画/実績がない分の「推測した実働時間」は実装しない。
5. **ゲート**: 複数領域混在、日付・時刻、期限、編集後反映、原本へのリンクのテストがある。

### R5 — Today・横断検索・分析を再構成

1. Todayを「今日やること」「対応が必要なこと」「当日の領域サマリー」に整理。対象を無条件に増やさず、関連項目の重複表示を防ぐ。
2. CrossDomainSearchを領域別Read Adapterへ分割し、既存の検索対象を維持。健康・目標等の未対応検索を追加する場合は必要な契約・個人情報・性能を検証する小PRとする。
3. 週月レビューを新たな導線へ移し、提案の0〜3件適用／本人確認／版競合を維持。
4. **ゲート**: F-01、F-08、F-11、F-15。旧Todayカウント・検索結果・レビューの集計意味が変わらない。

### R6 — Application・Contractsの責務分離

1. \`src/modules/application/index.ts\` のCommand処理と、\`src/modules/application/lifestyle.ts\` などのユースケース境界を棚卸し。
2. コマンド検証(\`commands.ts\`)、操作の原子性、ライフサイクル、ドメイン固有ロジック、横断調停を意図した境界へ分ける。
3. \`contracts/lifestyle.ts\` の食事・在庫・金銭の契約を必要な範囲で分離。既存のexportと保存形を互換維持し、単なるファイルサイズ削減を目的にしない。
4. 依存方向は \`UI → application → contracts/rules → platform port\` を原則に、循環参照を増やさない。既存構成と矛盾する場合ADRで合意する。
5. **ゲート**: 同じCommand入力で同じ更新・拒否・履歴・出力が得られる。追加された境界テスト・本番ビルドを通過。

### R7 — UI品質・ドキュメント・完了監査

1. 共通フォーム・入力中／エラー／成功・確認／戻る／空状態・検索フィルタを統一する。
2. PCと360px幅のBrowserテスト、キーボード操作、深いURL、再読み込み、ブラウザー戻る／進む、状態の復帰を確認。未実施のiPhone実機受け入れを達成とは呼ばない。
3. \`README.md\`、\`docs/concept.md\`、機能要件・構成・データ設計のリンクと新URL説明を、実際の実装に合わせて更新。途中経過の文書と現在の仕様を区別する。
4. 入力を増やす操作、検索・描画の全件走査、既存処理の冪等性、通信失敗後の再試行を重点監査。
5. **ゲート**: [機能配置表](feature-map.md) の全行が実装・移行・回帰完了。延期の#2項目は保留のまま明示。

## 3. テスト・回帰・展開のルール

**全PRで**差分を検証し、\`pnpm typecheck\`、\`pnpm lint\`、\`pnpm test\`、\`pnpm build\` と関連Playwrightを実行。既存CIの実PostgreSQL、Chromium、Windowsバックアップ復旧、quality gateを維持する。UI文言変更でテストを修正する場合は、元の受入れシナリオと結果をIssueに記録。

特に次のセットを変更PRで繰り返す:

- UI → Command → 再取得 → 別ビュー／元ビューの同一IDと正しい状態。
- 保存成功／通信失敗・結果不明／古いrevision／操作再送／削除・復元・Undo。
- Meal⇄Stock⇄Expense、Subscription⇄PaymentPlan⇄Task、HealthPlan⇄Result等の既存リンク。
- データを取り込んでも未確認は確定しない、削除後の元参照と履歴が整合する。
- 旧JSONの復元と現在形式の出力・復元、レシート原本と資格情報除外。
- Date-only／timezone／欠測／部分実績の表示・集計。
- URL直接アクセス、戻る／進む、編集状態、PC/モバイル幅。

公開運用中のデータに破壊的な実験をしない。既存の安全なデプロイ手順・品質ゲートを使い、必要ならプレビューデプロイで合成データのE2Eを行う。リファクタリング後の旧URLへの互換性はR0の決定に従い、無断で破棄しない。

## 4. Issue・PR運用

- **Epic Issue**: 全体の合意済み範囲、PR順序、完了のゲートを追跡。現在の後回し専用Issue #2は変更しない。
- **実装Issue**: R0〜R7を単位とし、目的／対象／対象外／依存／変更対象／受入れ／テストをすべて記載。
- **PR**: 可能ならIssueより小さく分割。R2の食事・健康、R3の金銭・タスク・在庫、R6の領域は別PR可。各PRに追跡Issueとテストをリンクする。
- **マージ順**: ドキュメント提案が承認・統合 → R0 → R1 → R2/R3を安全に分割 → R4 → R5 → R6 → R7。ただしR6の純粋な分割は関連領域のUI安定後に並行可。
- **定義完了**: 対象機能が消えず、ページ・URL・データ・操作・履歴・回帰・文書が整合したこと。延期条件の合格を主張しない。

## 5. 実装担当への着手時プロンプト

> 基準mainから最新差分と未統合PRを確認。最初に \`docs/refactoring/product-concept.md\`、\`feature-map.md\`、\`implementation-plan.md\` および既存仕様を読む。担当Issueの対象だけを独立ブランチ／PRに実装。保存契約、Command、版、Undo、復元、出所、未確認の意味は維持し、変更前後の同一利用シナリオをテスト。対象外の新機能・本番実験・延期Issueは触らない。完了報告には変更ファイル、旧→新導線、互換性、テスト結果、未確認条件、別Issue化した残件を必ず記載する。
