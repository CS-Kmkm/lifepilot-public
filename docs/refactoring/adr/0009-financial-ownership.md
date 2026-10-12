# ADR-09 — 金銭の正本を契約・請求・取引へ分離（提案: 維持）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Decision:** 契約`Subscription`、請求予定`PaymentPlan`、支払実績`Transaction/Expense`、解約準備の`Task`は別。カレンダーで支払期限を表示しても支払実績にしない。Task完了で契約解除しない。領域別食事の費用は共通の同じ取引を参照。Receipt候補・原本と確定在庫/支出は区別する。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
