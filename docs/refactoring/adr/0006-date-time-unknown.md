# ADR-06 — Date-only / Instant / Timezone / Unknownを区別（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Decision:** UTC instantと現地日付を混ぜない。Date-onlyのdeadline・食事日付・購入日付を`T00:00:00Z`のような時刻に暗黙変換せず、保存元のtimezone/支払日等を尊重。Unknown/null、推定、本人確認済み、予定/実績を分離。新しいQuery/Projectionで既存の期間集計を再定義しない。R4/R5の端末Timezone差と日跨ぎを回帰する。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
