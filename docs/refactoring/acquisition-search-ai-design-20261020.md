# 取得経路・検索・AIの設計判断（索引）

2026-10-20に作成した取得経路・検索・AIの設計文書は、2026-10-21にIssueごとの独立した3文書へ分割しました。調査内容・公式資料の確認日（2026-10-20）・注意書きは分割前のまま変えていません。各文書は、それぞれの文書ブランチのコミットに固定したリンクで参照します。

| Issue | 文書 | 内容 |
| --- | --- | --- |
| #109 取得経路 | [取得経路の調査と設計判断](https://github.com/CS-Kmkm/lifepilot/blob/fd203bc8b402c1d4864540ea86a47b3f39fcbf69/docs/refactoring/acquisition-routes-design-20261020.md) | レシート・OCR・Apple Health/HealthKit・音声・PayPayについて、公式資料による可否・認可・費用・限界と、正本との境界 |
| #102 派生検索 | [構造化検索を超える検索の採否](https://github.com/CS-Kmkm/lifepilot/blob/f73d3601ecc9b1c3b7045f929dca6c0e7ec02efe/docs/refactoring/derived-search-design-20261020.md) | 構造化検索と文字照合の維持、全文検索の比較評価、Embeddingの保留、派生索引の更新・削除 |
| #103 用途限定AI | [用途限定ContextとAIの境界](https://github.com/CS-Kmkm/lifepilot/blob/835472ea155acbfcb0ba7d1c2cb3fbaa05b35aab/docs/refactoring/ai-context-gates-design-20261020.md) | 用途ごとに渡す材料、許可・停止・再認可・訂正、合成シナリオの合格条件 |

3文書とも調査と設計案です。提供元との実接続、実機・実モデルの評価、外部送信、運用費用の確定、本番切替は行っていません。

作成者による点検の記録も、各文書ブランチに分けて置いています。

- [#109の点検記録](https://github.com/CS-Kmkm/lifepilot/blob/fd203bc8b402c1d4864540ea86a47b3f39fcbf69/.ai/reviews/acquisition-routes-research-20261020.md)
- [#102の点検記録](https://github.com/CS-Kmkm/lifepilot/blob/f73d3601ecc9b1c3b7045f929dca6c0e7ec02efe/.ai/reviews/derived-search-research-20261020.md)
- [#103の点検記録](https://github.com/CS-Kmkm/lifepilot/blob/835472ea155acbfcb0ba7d1c2cb3fbaa05b35aab/.ai/reviews/ai-context-gates-research-20261020.md)
