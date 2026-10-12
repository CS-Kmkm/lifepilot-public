# ADR-11 — PCとmobileナビを意味に沿って分ける（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Decision:** DesktopはSidebarの3区分（Common / Domain / Perspective）と子ページ。mobileは主要導線（例：Today・Inbox・Task・Calendar・全メニュー）だけを固定表示し、全Domain/Perspectiveは1〜2操作のメニューから到達可能にする。**固定5タブに全16機能を圧縮しない**。未実装領域は表示しない。R1で実際の狭幅/キーボード/Back/Forward E2Eを定義する。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
