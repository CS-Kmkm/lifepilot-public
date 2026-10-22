# ADR-01 — 画面の分類はDomain × Perspective × Lifecycle（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `LifePilotApp.tsx` の現行`Page`は16種類を一列に並べ、現在の`/`のPage stateで表示を切り替える。

**Decision:** Common（Today/Inbox/Assistant/Search/Settings）、Domain（Food/Health。Household/Wardrobe/Work/Learningは採用後）、Perspective（Task/Goal/Calendar/Time/Finance/Inventory/Insights）を別グループの2階層ナビゲーションにする。各Domainの内部は概要/計画/記録・実績/履歴など必要な作業で分けるが、汎用フォームを強制しない。Lifecycleを独立のトップレベルメニューとして増やさない。

**Consequences:** R1のAppShellを先に作り、R2/R3の各業務UIを移す。現行16画面の全操作へのアクセスを維持し、未実装領域の空ページを表示しない。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
