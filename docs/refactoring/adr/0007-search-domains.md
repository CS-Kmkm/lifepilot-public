# ADR-07 — 横断検索は現行10領域を維持し、拡張は別ゲート（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `src/contracts/review.ts`の`searchDomains`は `subscription, inbox, task, availability, meal, stock, shopping, expense, cooking, procedure` の10件。

**Decision:** R5の第一段階ではこの10種を維持。健康/目標や将来Wardrobe等は検索・索引の用途、個人情報、未記録、結果の日付種別、深いURLへ戻る動線を設計/テスト後、**R5内の別小PRで採用判断**する。画面に「全Domain完全検索」を掲げない。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
