# ADR-04 — Task / Routine / Procedure / Goalは意味の異なる正本（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `Task`は実行単位、`Routine`は生成規則、`Procedure`は提出・受付・確認の状態、`Goal`は意図・節目・維持/保護など。

**Decision:** トップレベルでは「タスク・目標」にグルーピングし、それぞれの独立した型と既存ID・Versionを維持。Routine生成Task、依存DAG、Procedure/GoalのTask関連は読み取りと型付き操作で結ぶ。`ManagementPlan`の休止・軽減・終了はTask完了やSubscription解除に変換しない。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
