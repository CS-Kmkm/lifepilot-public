# ADR-10 — 今後の正規化RDB・AI検索は境界だけを先に規定（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Decision:** R0〜R7は`lifepilot_state`、レシート原本、Typed Commandの後方互換を保持する。将来の新Domain/AI利用にはRecordRef/owner/revision/source/deletionとRepository/Query Portが必要だが、全面DDL・FKの設計決定は[#100](https://github.com/CS-Kmkm/lifepilot/issues/100)、実データ移行は[#101](https://github.com/CS-Kmkm/lifepilot/issues/101)、Embedding/pgvectorの派生Indexは[#102](https://github.com/CS-Kmkm/lifepilot/issues/102)へ。R0の書類でRDB化済みと主張しない。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
