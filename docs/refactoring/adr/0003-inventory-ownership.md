# ADR-03 — 在庫は横断正本、食材はその領域ビュー（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `Product`、`StockEvent`、`ShoppingItem` が共通正本。Food UIと横断Inventoryの双方に表示可能。

**Decision:** `/manage/inventory`は全品目、`/domains/food/stock`は食材だけを絞った専門ワークスペース。同じProduct ID/StockEventを共有する。Food側で食材の詳細編集をできるが、更新は`product.*`、`shopping.*`の既存型付きCommand。購買とExpenseの関係を複製しない。

**Consequences:** 表示用Projection/Filterは許容するが新たなFoodProduct/Stockイベント正本を作らない。衣服・設備への拡張は[#96](https://github.com/CS-Kmkm/lifepilot/issues/96)と[#100](https://github.com/CS-Kmkm/lifepilot/issues/100)の採用後。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
