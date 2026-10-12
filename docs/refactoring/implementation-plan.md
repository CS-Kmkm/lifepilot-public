# LifePilot リファクタリング実施・進捗管理ルール

> この文書は **横断する依存関係・作業運用・品質条件だけ** を定義する。**各段階の要件、具体的な変更指示、作業手順、受入れ条件は対応するGitHub Issue本文を唯一の詳細な作業指示として扱う**。同じ作業指示をこの文書やAIへの一括プロンプトで複製しない。

製品の最上位設計: [product-concept.md](product-concept.md)  
現行機能の所在と正本: [feature-map.md](feature-map.md)  
**全Epicの親子・ブロッカー・着手ゲート: [issue-structure.md](issue-structure.md)**  
全体進捗: [Epic #81](https://github.com/CS-Kmkm/lifepilot/issues/81)  
設計PR: [#80](https://github.com/CS-Kmkm/lifepilot/pull/80)  
起点: `main` (`b93103178b185a92e8efa16f9322dc3a175f40b7`, 2026-10-12 時点)。実装開始時は最新mainとOpen PRを再確認。

## 1. 前提となる3軸・3層

**3軸**:
- **Domain（生活領域）**: 食事、睡眠・運動、家事、衣服、仕事、学習。必要な専門サブページを持つ。
- **Perspective（横断観点）**: 時間・予定、金銭、タスク・目標、在庫・所有物、分析。複数領域の同じ記録を集約する。
- **Lifecycle（管理段階）**: 記録 → 状態管理 → 計画 → 実行・実績 → 振り返り・最適化。各領域で必要な段階を繋ぐ。

**3層**: 統合ホーム（Today/Inbox） → 領域別サブページと横断ビュー（並列の見方） → 共通正本・関連・操作基盤。機能の再配置が済んでも、3層を横断する生活フローが繋がらなければ完了ではない。

## 2. 全体Issueと依存関係

| 順 | 詳細指示（各Issueを正とする） | 終了に必要な主な成果 |
| --- | --- | --- |
| R0 | [#82 機能棚卸し・IA・ADR](https://github.com/CS-Kmkm/lifepilot/issues/82) | 既存機能全件→領域/横断/共通・管理段階・正本・URL・Command・テストの対応 |
| R1 | [#83 Shell / ルート / ナビ](https://github.com/CS-Kmkm/lifepilot/issues/83) | 3層のUI入口、直URL、共通操作の分離 |
| R2 | [#84 領域別サブページ](https://github.com/CS-Kmkm/lifepilot/issues/84) | 食事・健康の「記録→管理→計画→実績」の再配置と正本の共有 |
| R3 | [#85 横断管理](https://github.com/CS-Kmkm/lifepilot/issues/85) | 金銭・タスク・目標・全在庫の領域横断ビュー |
| R4 | [#86 Calendar / Time](https://github.com/CS-Kmkm/lifepilot/issues/86) | 予定・期限・見積り・記録済み実績の区別と領域横断参照 |
| R5 | [#87 Today / Search / Review](https://github.com/CS-Kmkm/lifepilot/issues/87) | 全領域の確認→次の行動→振り返りのループ |
| R6 | [#88 Application / Contracts](https://github.com/CS-Kmkm/lifepilot/issues/88) | 正本・領域間調停・Projection Queryの責務分離 |
| R7 | [#89 UX / Regression / Docs](https://github.com/CS-Kmkm/lifepilot/issues/89) | 既存全機能と横断フローの回帰、3軸・3層への適合証拠 |

**順序**: PR #80 の設計レビュー・統合 → R0のADRレビュー・統合 → R1 → R2/R3（共有部分が安定したら独立に並行可） → R4・R5 → R6の安定した境界からの小PR → R7。各作業の開始条件・完了条件は各Issue参照。開発を自動でマージ・デプロイしない。

## 3. すべての実装Issueで守る契約

- 業務データの正本を複製しない。領域別ページと横断ビューは同一IDを参照し、更新は既存のTyped Command／Cross-domain Use Caseを経由させる。
- Task ≠ Schedule ≠ ActivityLog、予定 ≠ 実績、支払予定 ≠ 取引実績、契約 ≠ 請求、不明 ≠ 0、観測 ≠ 確定。無い実績を見積りや完了日時から補わない。
- `src/contracts`、`src/modules/application`、`src/platform` を変更するときは `schema_version`、冪等性、version、Undo、履歴、削除・復元・JSON出力・レシート原本・秘密除外への影響を評価。
- 最初は `lifepilot_state` JSONBと既存APIを維持。DB全面正規化、汎用Event Sourcing、汎用TimeEntry、全領域AI等は別の採用判断とする。
- すべてのUIに共通のフラットメニューを復活させず、Home／領域別／横断の構造にする。未実装の専門領域は表示しない。
- 現行機能を削除せず、旧から新への移動先を `feature-map.md` に残す。URL変更時は直リンク・戻る／進む・再読込と検索結果のリンクを回帰。
- 外部サービスの有効化・課金・実データ送信・本番DB変更・保留Issue #2/#75 の再開は禁止。CIの合成回帰検証と未実施の実機受入れは区別する。

## 4. 変更PRの契約

**1 PRは一つのレビュー可能な目的**を扱う。大きなIssueは機能群ごとにPRを分割し、別PRの未マージ変更には暗黙に依存しない。

各PRに次を記載する:

1. 親Issueと対象のチェック項目、採用したADR
2. 変更対象・差分の責務（Domain/横断/共通/基盤）
3. 画面・URLの旧→新対応と元データへの参照方法
4. 保存・Command・関連ID・Undo・復元に影響したか（なければ「なし」と明記）
5. 変更前後の同一ユーザーフローでの回帰テスト、品質ゲート結果、skipsの理由
6. 未実装・未検証・保留事項と参照先

品質ゲート: `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、関係するPlaywright。既存のCIにある実PostgreSQL・Windowsバックアップ復旧・Quality gateを弱めない。テスト失敗をskip・期待値の無条件修正によって隠さない。

## 5. AI実装エージェントへの最小共通指示

> 最新のmainと現在のPRを確認。まず `docs/refactoring/product-concept.md` の**3軸・3層・管理ループ**を読み、次に担当する **Issue #NN** の全文を読む。具体的なスコープ・実装順・完了条件は**そのIssue本文だけを正**とする。ほかの段階の作業を前倒ししない。既存機能・正本・業務契約・データ互換を保ち、変更前後の利用シナリオをテストする。専用ブランチ／独立PRにまとめ、レビュー待ちで止める。合意のないmainマージ・外部接続・デプロイ・延期Issueの再開はしない。実装内容・テスト・未検証範囲をPRとIssueへ報告する。

## 6. 最終の判定

Epic #81のすべての子Issueの確認が終わり、**(a) 領域別で自然に日常操作できる、(b) 時間・金銭・予定・タスク・在庫等の横断ビューで同じ正本が見える、(c) 記録→管理→計画→実績→レビューの連動が成立する、(d) 全既存機能・データが保全されている**ことを回帰結果で示せたとき、リファクタリングを完了とする。延期中の本番試験等を合格扱いしない。
