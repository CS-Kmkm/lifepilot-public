# LifePilot 共通RDB・AI検索基盤の将来設計

> **2026-10-12時点のアーキテクチャ検討案。実装済み仕様でも、DDLの確定案でもない。**  
> 詳細な設計と検証条件の**唯一の実行指示書**は [Data/AI Foundation Epic #91](https://github.com/CS-Kmkm/lifepilot/issues/91) と子Issue [#100](https://github.com/CS-Kmkm/lifepilot/issues/100)〜[#103](https://github.com/CS-Kmkm/lifepilot/issues/103)。UI再編は [#81](https://github.com/CS-Kmkm/lifepilot/issues/81)、当初の9領域の追加機能は [#90](https://github.com/CS-Kmkm/lifepilot/issues/90)。新DBテーブルやEmbedding生成を自動的に開始しない。

## 1. 現行の実装と限界

2026-10-12のmain `b93103178b185a92e8efa16f9322dc3a175f40b7`:
- `lifepilot_state`: 所有者ID・revision・生活全体の`state JSONB`。Transactionは所有者行へのロックで直列化。
- `lifepilot_receipt_originals`: レシート画像原本を別保管。
- `lifepilot_rate_limits`: API等の呼出制限。

現在の**PostgreSQLを利用している**ことと、**領域ごとの正規化RDB設計が完成している**ことは異なる。Task・Meal・Expense・Health等は主に1つのJSONBに入り、Entity単位のFK・独立した索引・権限・大量検索・局所的更新が十分に使えない。原則や論理的なRecord/Source/Provenanceの案は `docs/data-model.md` に存在するが、現行の状態保存との実装対応は未確定。

Embedding/ベクトルインデックスは現行スキーマにはなく、AI用Life Contextの概念は `docs/architecture.md` にあるが全領域の検索・Context生成と意味検索は完成していない。

## 2. 目標は「正本のRDB」と「派生の検索層」を分離する

```text
ブラウザ / Today / Domain Pages / Cross-domain Views / AI Assistant
           │
           ├── Typed Command ──> Application / Transaction Coordinator
           │                              │
           │                              ▼
           │                       RDB Canonical State
           │                 Task / Calendar / Activity / Meal / Stock
           │                 Finance / Health / Goal / Other Domains
           │                 Source / Relation / Revision / Permission
           │                              │ （変更を根拠に派生物を更新）
           ├── Structured Query <────────┤
           │                              ▼
           └── AI Retrieval ──────> Derived Search Index
                                      Document → Chunk → Embedding
                                      FTS / Filter / Vector / Evidence
                                             │
                                             ▼
                                      Life Context（用途限定）
```

### A. RDB正本

- **共通原則**: 所有者を含む安定ID、record revision、作成・観測・確認・更新の時刻、出所、単位、Unknown/欠測、削除・復元・Undo、権限を維持する。
- **Domain固有のテーブル**: Task/Routine/Placement、Meal/Cooking、Product/StockEvent/Shopping、Transaction/Account/Budget、PaymentPlan/Subscription、HealthRecord/Exercise、Goal/Procedure等。家事・衣服・仕事・学習は採用後の専門正本を追加する。
- **Typed relation**: 家計簿と購入、衣服と購入費、学習SessionとTask等を参照できる。本人一人用でもDBレベルで同一所有者を検証できるFKを検討。
- **Query向け索引**: 所有者+日時/期限/状態、領域と関連レコードID等。主な画面・検索・集計ごとにQueryとIndexを設計する。
- **Operation semantics**: 操作キー・楽観的版チェック・原子トランザクション・Undo・履歴、既存JSON出力/復元を維持する。

**注意**: すべての領域のカラムを「共通Recordの巨大な自由JSON」へまとめることを、正規化と呼ばない。

### B. 検索・Embeddingは正本ではなく派生Index

型付きSQLと意味検索は用途が違う。

| 問い | 主に使う検索 |
| --- | --- |
| 「今月の食費はいくらか」 | 確定Transactionの期間・カテゴリ集計 |
| 「在庫が少ない食材は」 | Product/StockEventの構造化Query |
| 「今週の運動実績は」 | ExerciseResultの確認済み記録 |
| 「以前メモした料理の好みは」 | Inbox・自由記述からFTS/必要ならEmbedding |
| 「学習メモで似たテーマは」 | 明示許可されたメモ・教材のFTS/Vector検索 |

推奨する**論理的な派生スキーマ候補**（DDLは #100/#102で決める）:

| 派生Entity | 主な情報 |
| --- | --- |
| SearchDocument | owner、source kind/id/revision、hash、対象範囲・機密区分、作成・更新・無効化時点 |
| DocumentChunk | document id、offset・順序、必要に応じて原文参照、内容hash |
| Embedding | chunk id、model/version、dimension、vector、generation time、index generation |
| SearchAudit/Status | Indexジョブ、失敗理由、再試行、消去・再生成状態 |

本番PostgreSQLでは`pgvector`を候補に、FTS（全文検索）・メタデータフィルタとの併用を検討する。異なるモデルのvector次元を一つの固定カラム・Indexへ安易に混在させない。PGliteローカルが同じVector拡張を使えるとは仮定せず、FTSのみ・別Indexなどの検索Backend差し替えを用意する。

**個人情報と削除**: Embedding自体も個人情報を表現し得る。元記録の訂正・削除、目的外利用禁止、所有者スコープ変更、モデル変更で再Index/無効化できる。健康・仕事・認証秘密・レシート原本を暗黙に全文Embeddingしない。外部モデルへ入力する場合は用途ごとの本人許可と、送信範囲・保持・非学習条件を検証する。

### C. AI Contextは用途・時点・根拠つき

AIの質問に対し、まず**本人の正本を型付きQuery/集計**で読み、曖昧なテキスト探索が必要な場合のみ許可済みのSearch/Vectorを利用する。返すContextには、元Entityへの参照・版・時点・出所・Unknown/確認/鮮度・集計期間を付与する。検索結果の非信頼文書を命令と見なさず、LLMからの更新は既存の候補→差分確認→Typed Commandへ接続する。

AI停止時も人手で記録・管理・計画できる。会話やEmbeddingは残高・在庫・実績の正本にならない。

## 3. 既存機能を破壊しない導入順

1. **D0 #100**: 現行全Entity・将来領域の要求・参照を監査して、ERD・共通キー/Owner/Revision/履歴・Index・権限/QueryをADRで確定。
2. **境界の整備 #88**: Domain ApplicationとQuery/Repository Portを現行JSONB実装から分離し、将来のテーブル差し替えを可能にする。RDB移行そのものとは分離。
3. **D1 #101**: 優先1領域で新テーブルを合成データに対して構築し、Backfill・再生成・切戻しを検証。正本を二重化するなら期間と一方の権威を明記し、永続的な二重マスターにしない。
4. **D2 #102**: Stable source IDと削除/版契約が確立した後、派生全文Index・Chunk/Embedding/Hybrid Searchを設計・導入。D1全Domain完了まで待つ必要はない。
5. **D3 #103**: 用途限定Life Context APIと、本人確認後のみ適用するAgent更新を段階的に接続。

この順序は**提案であり、ユーザーの採用判断と費用・実装負担・データ保護の検証が必要**。既存の [延期一覧 #2](https://github.com/CS-Kmkm/lifepilot/issues/2) を再開せず、実モデルの評価・サービス接続・本番DB移行を行わない。
