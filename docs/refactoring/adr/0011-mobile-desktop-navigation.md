# ADR-11 — PCとmobileナビを意味に沿って分ける（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Decision:** DesktopはSidebarの3区分（Common / Domain / Perspective）と子ページ。mobileは主要導線（例：Today・Inbox・Task・Calendar・全メニュー）だけを固定表示し、全Domain/Perspectiveは1〜2操作のメニューから到達可能にする。**固定5タブに全16機能を圧縮しない**。未実装領域は表示しない。R1で実際の狭幅/キーボード/Back/Forward E2Eを定義する。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
