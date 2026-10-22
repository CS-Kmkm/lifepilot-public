# ADR-08 — 共通の認証/Snapshot/Command Context、Domain UI独立（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** 現行`LifePilotApp.tsx`には`/api/state`、`/api/commands`、Auth/Modal/Toast、各Domainフォームとnavが集中。

**Decision:** 全Routeは唯一のAppSession/AppSnapshot/CommandDispatcher/Concurrency/Undoを共有するProvider/Controllerを使う。Domain個別UIは`snapshot`/read modelとCommand interfaceの契約だけに依存する。Clientから直接DB書込みしない。R1では現行JSONB owner Snapshotを継続し、BFFの領域別Query/Repository PortはR6とD0 ADRに整合させる。大規模DB移行は#101以外では実施しない。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
