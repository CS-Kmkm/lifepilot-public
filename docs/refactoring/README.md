# LifePilot LP2 仕様索引

2026-10-13。ユーザーの「9領域を網羅し、取得と入力を自動化して個別/横断管理へ再利用する」方針に基づく目標仕様。既存データ/API/URL互換は不要。**以下の機能が実装済みという文書ではない。**

| 読む順 | 文書 | 責務 |
| --- | --- | --- |
| 1 | [製品コンセプト](product-concept-v2.md) | 価値、管理構造、採用範囲、破壊的再設計 |
| 2 | [領域・横断要件](domain-spec.md) | 9管理領域の要件と担当 |
| 3 | [共通データ契約](data-model-v2.md) | 正本・関連・分類・時間・金銭・訂正・欠測 |
| 4 | [取得・照合仕様](ingestion-spec.md) | 入力/自動化・照合・許可・再処理 |
| 5 | [画面・受入れ仕様](experience-spec.md) | URL・日常操作・ACC・操作負担 |
| 6 | [実装計画](implementation-plan.md) | 順序・PR分割・検証 |
| 7 | [Issue構造](issue-structure.md) | 直接依存と採用/完成の意味 |
| 8 | [現行参考との対応](feature-map.md) | 再利用/置換対象とPR #104 ADRの処遇 |
| 補足 | [データ/AI方針](data-ai-foundation.md) | RDB・取得・検索・AIの責務 |
| 実行補足 | [別セッション向け実行ガイド](execution-guide.md) | セッション単位、#82の作業票、検証と引き渡し。上記仕様の変更ではない |
| 状況確認 | [2026-10-15 実装状況とコンセプト適合](implementation-status-20261015.md) | ローカル実装・画面接続・検証・未実装の区別。当日時点の記録で、仕様の完成宣言ではない |
| 実装進捗 | [指揮下での実装状況](directed-progress.md) | 2026-10-15の専用作業ツリーで実装・検証した範囲、未完了、確認方法。公開済みの意味ではない |
| 実装契約 | [活動・予定・時間の最初の画面](time-ui-contract.md) | 新APIにつながる最初の画面と時間軸一覧Query。採用済みLP2全体の一部 |
| 品質改善 | [コンセプトと製品品質の立て直し](concept-quality-plan.md) | 添付図と旧デザインを基準にした改善範囲、Issue対応、検証基準。全領域の完成ではない |
| 照合記録 | [メニューからの到達とUX-05](shell-reach-ux05-20261022.md) | 全画面へのメニュー2選択以内の数え上げと、UX-05の項目ごとのE2E（#83） |
| 残機能レビュー | [個別機能とIssueの再点検](feature-backlog-review-20261016.md) | open28件と新実装の照合、専門/横断機能の未実装、実装単位と並行順の提案。Issue更新済みの意味ではない |
| 実装進捗 | [機能実装・ブランチ・Issueの進捗](feature-delivery-status-20261016.md) | 2026-10-16以降の機能単位、worktree/branch、対応Issue、実装・試験・監査・統合の実態 |
| 試験対応 | [DATA-02・DATA-05の規則と試験の対応](data-rules-test-map-20261022.md) | 規則ごとの試験の位置と根拠の強さ、未実装（完全消去・保持期間の表示）（#88） |
| 公開・残開発 | [GitHub公開と残開発](remaining-development-20261020.md) | 2026-10-20のpush・Issue整理、残機能の優先順と受入れ条件 |
| 実装契約 | [購入・金銭・在庫のQuery](resource-view-contract.md) | 購入日による金額、全期間の記録上の在庫、未知と領域の集計条件 |
| 実装契約 | [購入・金銭・在庫の画面](resource-ui-contract.md) | 一度の購入入力と訂正・取消・返金、領域と横断画面の接続。検証状況は品質改善記録を参照 |
| 物理契約 | [物理スキーマv23のERDと制約](physical-schema-erd-v23.md) | 全86表のキーと参照、ACC-01/03/10のデータ例、同一owner・参照種別・一意性・原子性・削除のレビュー（#100） |

## 仕様とIssueの優先関係

製品の意味・共通不変条件は本仕様、個別の実装範囲/成果/依存は各Issue、実装済みの事実はコードと試験証拠を正とする。衝突時は相互に更新し、古いIssueの文言だけでLP2を縮小しない。

共通仕様本文の正本はリポジトリ文書とし、公開仕様Issue #106へ転載する。PR #104のレビュー中はその最新head、マージ後はmainを参照し、#106はそこから更新する。両者に差があれば文書を基準に#106を修正する。後続の仕様変更も文書と転載版を一緒に更新する。

従来の product-concept.md、docs/concept.md/requirements.md/data-model.md/architecture.md等は現行実装や過去の採用経緯の資料。LP2の設計/採用/順序に関する衝突はLP2を優先し、過去の実装済み主張を新仕様へ転用しない。PR #104に含まれる[R0監査](r0-feature-traceability.md)と[旧ADR](r0-architecture-decisions.md)は履歴資料であり、旧ADRの承認はLP2実装の開始条件ではない。

## 状態

基本7専門領域と横断管理、情報取得/照合の共通基盤は計画に採用。外部本接続・実機/実モデル・本番切替・高度最適化の保留は #2。この文書整備の対象は仕様・IssueとPR #104への反映。アプリ実装とPRのマージは別作業。


GitHubの入口: [LP2共通仕様 #106](https://github.com/CS-Kmkm/lifepilot/issues/106)、[取得・照合 #107](https://github.com/CS-Kmkm/lifepilot/issues/107)、[記録画面 #108](https://github.com/CS-Kmkm/lifepilot/issues/108)、[取得経路調査 #109](https://github.com/CS-Kmkm/lifepilot/issues/109)。
