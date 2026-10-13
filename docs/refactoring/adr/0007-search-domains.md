# ADR-07 — 横断検索は現行10領域を維持し、拡張は別ゲート（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** `src/contracts/review.ts`の`searchDomains`は `subscription, inbox, task, availability, meal, stock, shopping, expense, cooking, procedure` の10件。

**Decision:** R5の第一段階ではこの10種を維持。健康/目標や将来Wardrobe等は検索・索引の用途、個人情報、未記録、結果の日付種別、深いURLへ戻る動線を設計/テスト後、**R5内の別小PRで採用判断**する。画面に「全Domain完全検索」を掲げない。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
