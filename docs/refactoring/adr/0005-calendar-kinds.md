# ADR-05 — Calendarには予定、期限、実績を種別付きで投影する（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** Taskにduration estimateと予定、CalendarBlockに保護枠、ExercisePlan/Result、PaymentPlan/Subscription/Procedureに期日がある。汎用TimeEntryは現行には無い。

**Decision:** `CalendarViewItem`を**表示用** `sourceRef` + `kind` + date-only / instant / interval + `occupiesTime` + status/confirmed + owner/query range とする。`deadline`は占有時間ゼロ、`task_schedule`や保護枠は適切な時間幅、`actual`は確認済みの元Recordだけを用いる。完了時刻から活動分数を推測しない。WorkScheduleは背景条件であり`calendar_blocks`を勝手に生成しない。

**Consequences:** #86はRead Projection、汎用TimeEntryの新しい登録は[#99](https://github.com/CS-Kmkm/lifepilot/issues/99)に限定。予定の編集は元Commandを通す。日付だけのイベントに人工的な00:00を与えない。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
