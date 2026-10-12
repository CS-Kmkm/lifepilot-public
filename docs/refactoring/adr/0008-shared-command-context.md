# ADR-08 — 共通の認証/Snapshot/Command Context、Domain UI独立（提案: 採用）

**Status: Proposed — #82レビューで採否を決定。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** 現行`LifePilotApp.tsx`には`/api/state`、`/api/commands`、Auth/Modal/Toast、各Domainフォームとnavが集中。

**Decision:** 全Routeは唯一のAppSession/AppSnapshot/CommandDispatcher/Concurrency/Undoを共有するProvider/Controllerを使う。Domain個別UIは`snapshot`/read modelとCommand interfaceの契約だけに依存する。Clientから直接DB書込みしない。R1では現行JSONB owner Snapshotを継続し、BFFの領域別Query/Repository PortはR6とD0 ADRに整合させる。大規模DB移行は#101以外では実施しない。

## 判定・後続への影響

- [ ] 採用・修正・却下の判断と根拠を記録
- [ ] 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- [ ] 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
