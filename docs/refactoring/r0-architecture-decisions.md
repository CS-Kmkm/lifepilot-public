# R0: 設計ADR一覧（Issue #82）

**Status: 全11件 Proposed / レビュー待ち**。個別の設計理由・受入れ・採否は下記の**1 ADR 1ファイル**を唯一の正本とする。ADRを承認する前に実装上の互換仕様を書き換えない。根拠は [製品コンセプト](product-concept.md)、[現行16ページ](r0-feature-traceability.md)、[133 Command](r0-command-inventory.md)、[当初要件差分](r0-requirements-gap.md)。本Issue #82は設計だけでアプリ本体を変更しない。

| ADR | 主題・提案の焦点 | 状態 | 関連フェーズ |
| --- | --- | --- | --- |
| [ADR-01](adr/0001-three-axis-ia.md) | 3軸・3層とDomain/Perspectiveの区別 | Proposed | R1/R2/R3 |
| [ADR-02](adr/0002-deep-routing.md) | 深いURL・旧Hash/Query互換 | Proposed | R1/R5 |
| [ADR-03](adr/0003-inventory-ownership.md) | 在庫正本と食材領域ビュー | Proposed | R2/R3 |
| [ADR-04](adr/0004-task-routine-goal.md) | Task/Routine/Procedure/Goalの分離 | Proposed | R3 |
| [ADR-05](adr/0005-calendar-kinds.md) | Calendarの予定・期限・実績投影 | Proposed | R4 |
| [ADR-06](adr/0006-date-time-unknown.md) | Date-only / Timezone / Unknown | Proposed | R4 |
| [ADR-07](adr/0007-search-domains.md) | 検索10種とHealth/Goal追加ゲート | Proposed | R5 |
| [ADR-08](adr/0008-shared-command-context.md) | 共通Session/Snapshot/Typed Command Context | Proposed | R1/R6 |
| [ADR-09](adr/0009-financial-ownership.md) | Subscription/PaymentPlan/Transaction/Taskの区別 | Proposed | R3/R4 |
| [ADR-10](adr/0010-rdb-ai-boundary.md) | 今後のRDB/Embedding設計とリファクタリングの境界 | Proposed | R6 / D0 #100 |
| [ADR-11](adr/0011-mobile-desktop-navigation.md) | Desktop/Mobile階層ナビ | Proposed | R1/R7 |

## レビューの手順

1. 11個のADRを個別にレビューし、採用・修正・却下と根拠、承認者、日付を各ファイルへ記載する。決定前のProposedをAcceptedと呼ばない。
2. DomainとPerspectiveが同一ID/同一正本を参照し、Lifecycleの予定/実績/欠測を混同しないことを最優先基準とする。
3. Router、Date/Time、Task/Routine、Payment等のADRを採用するときは、具体的なURL・SourceRef・コマンド・テストをR1〜R7のIssueへ同期する。
4. D0 #100は現行Data/Command棚卸しを入力として将来RDBのERD/owner/version/relationを決める。**R0はRDB実装を行わない**。
5. ユーザーによるADR採用とR0 PRマージが済んだ後、R1 #83とD0 #100は各自の先行条件を確認して進める。

## 実装されない事項

- 新しい家事・衣服・仕事・学習専門機能は [Product Gap #90](https://github.com/CS-Kmkm/lifepilot/issues/90) の採用判断待ち。
- 汎用Activity TimeEntryの保存は [#99](https://github.com/CS-Kmkm/lifepilot/issues/99)。
- 正規化RDB移行は [#101](https://github.com/CS-Kmkm/lifepilot/issues/101)、Embedding/pgvectorは [#102](https://github.com/CS-Kmkm/lifepilot/issues/102) に分離。
- 外部連携/実モデル・実機評価は [#2](https://github.com/CS-Kmkm/lifepilot/issues/2) の保留方針を変更しない。
