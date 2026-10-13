# ADR-03 — 在庫は横断正本、食材はその領域ビュー（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `Product`、`StockEvent`、`ShoppingItem` が共通正本。Food UIと横断Inventoryの双方に表示可能。

**Decision:** `/manage/inventory`は全品目、`/domains/food/stock`は食材だけを絞った専門ワークスペース。同じProduct ID/StockEventを共有する。Food側で食材の詳細編集をできるが、更新は`product.*`、`shopping.*`の既存型付きCommand。購買とExpenseの関係を複製しない。

**Consequences:** 表示用Projection/Filterは許容するが新たなFoodProduct/Stockイベント正本を作らない。衣服・設備への拡張は[#96](https://github.com/CS-Kmkm/lifepilot/issues/96)と[#100](https://github.com/CS-Kmkm/lifepilot/issues/100)の採用後。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
