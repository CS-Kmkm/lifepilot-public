# ADR-01 — 画面の分類はDomain × Perspective × Lifecycle（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `LifePilotApp.tsx` の現行`Page`は16種類を一列に並べ、現在の`/`のPage stateで表示を切り替える。

**Decision:** Common（Today/Inbox/Assistant/Search/Settings）、Domain（Food/Health。Household/Wardrobe/Work/Learningは採用後）、Perspective（Task/Goal/Calendar/Time/Finance/Inventory/Insights）を別グループの2階層ナビゲーションにする。各Domainの内部は概要/計画/記録・実績/履歴など必要な作業で分けるが、汎用フォームを強制しない。Lifecycleを独立のトップレベルメニューとして増やさない。

**Consequences:** R1のAppShellを先に作り、R2/R3の各業務UIを移す。現行16画面の全操作へのアクセスを維持し、未実装領域の空ページを表示しない。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
