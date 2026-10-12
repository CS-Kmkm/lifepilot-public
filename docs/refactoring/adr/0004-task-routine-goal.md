# ADR-04 — Task / Routine / Procedure / Goalは意味の異なる正本（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `Task`は実行単位、`Routine`は生成規則、`Procedure`は提出・受付・確認の状態、`Goal`は意図・節目・維持/保護など。

**Decision:** トップレベルでは「タスク・目標」にグルーピングし、それぞれの独立した型と既存ID・Versionを維持。Routine生成Task、依存DAG、Procedure/GoalのTask関連は読み取りと型付き操作で結ぶ。`ManagementPlan`の休止・軽減・終了はTask完了やSubscription解除に変換しない。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
