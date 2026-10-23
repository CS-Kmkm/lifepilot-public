# DATA-02・DATA-05の規則と試験の対応（#88）

2026-10-22。#88の完了条件「DATA-02の未分類・多領域・確認済み優先、DATA-05の削除/反映がAPI/DB契約試験で一致」について、[共通データ契約](data-model-v2.md)の規則を一つずつ試験に対応させた表です。試験の位置は `tests/lp2/` からのファイル名と `it(` の行です。根拠の強さを次の3段階で示します。

- **直接**：規則そのものを確かめる試験がある。
- **一部**：規則の一部だけ、または別の目的の試験の副次的な確認しかない。
- **なし**：試験がない。実装の有無を注に書く。

## DATA-02 領域と文脈

#88の対象は、未分類・多領域・確認済み優先の3点です（表の「対象」列）。

| 規則 | 対象 | 根拠 | 試験 | 注 |
| --- | --- | --- | --- | --- |
| Domainは7値で複数可、空集合は未分類として保存できる | 未分類 | 直接 | `activity.test.ts:33`（重複を除いて並べ、空集合を保存して読み戻す）、`activity.test.ts:176`（7値以外を422で拒否）、`purchase.test.ts:45`（空の明細を「領域未分類」に数える） | 7値の正は `src/lp2/types.ts` の `domains`。DDL等の直書きは[ERD文書の残るリスク](physical-schema-erd-v23.md#残るリスク設計判断として記録) |
| 技術的なRecord種別とDomainは別 | | 一部 | `activity.test.ts:33`（仕事の活動も種別は `activity`）、`review-search.test.ts:35`（種別とDomainを別の条件で検索） | 規則として直接確かめる試験はない |
| DomainAssignmentはレコード単位（明細・Allocationを含む）で、basisとconfirmedを持つ | 多領域 | 直接 | `activity.test.ts:202`（`user`・`explicit_context`・`rule_candidate` と確定の有無を読み戻す）、`purchase.test.ts:28`（2026-10-22追加：明細の領域は確定のまま、Allocationの領域だけを候補にすると、金額は「領域未分類」になる。金額の分類は明細ではなくAllocationの確定した領域に従う） | `confirmed_relation` を使う試験はない |
| 本人指定を取込・再計算で上書きしない | 確認済み優先 | 一部 | `ingestion-residual.test.ts:62`（訂正版の照合で購入と明細の領域が変わらない）、`ingestion.test.ts:42`（再取込で本人が編集した題名が残る） | 本人が変えたDomainを再取込・再計算した後に確かめる試験はない |
| 推定候補を確定フィルタに混ぜず、未分類を検索できる | 未分類・確認済み優先 | 直接 | `activity.test.ts:202`（`rule_candidate` だけの記録は学習で絞り込めず、時間は未分類15分）、`purchase.test.ts:28`（2026-10-22追加：候補だけのAllocationは「領域未分類」で、家事の金額に入らない）、`review-search.test.ts:18`（`domain: "unclassified"` で4件を最後まで辿る）、`inventory-ui.test.ts:301` | 確定だけを使うSQLは `src/lp2/fields.ts`、`tasks.ts`、`contexts.ts`、`timeline.ts` |
| Routine由来のTaskは生成時の分類を引き継ぎ、過去回への反映は別操作 | | 一部 | `planning.test.ts:108`（Routineの分類を変えても既存のTaskは元の分類、次の回は新しい分類） | 過去回へ反映する操作は未実装 |
| Productのmaterial/preparedとfood/household分類は独立 | | なし | — | 別の列で、相互の制約はない。試験はない |
| 混在購入のヘッダーは所属の和、配賦は明細金額 | 多領域 | 直接 | `purchase.test.ts:18`（800/200のAllocationと領域別800/200）、`resources.test.ts:78`（2026-10-22追加：ヘッダーの領域は有効な明細の確定した領域の和。訂正で取消済みになった明細の領域と、候補だけの領域は含めない） | — |
| 名称だけで食品と判定しない | | なし | — | 名称から分類する処理はない（短文の取込は `domains: []`）。試験はない |
| 商品分類の変更で過去支出の用途を塗り替えない | | 一部 | `product-lifecycle.test.ts:16`（明細・Allocation・在庫移動の表が変わらない） | Allocationの領域と領域別の金額までは比べていない |
| 多領域の記録は全体で一度だけ数える | 多領域 | 直接 | `time.test.ts:80`（ACC-03：全体30分・各領域30分）、`resources.test.ts:68`（多領域の明細は「複数領域・未配分」に一度だけ） | — |
| 集計は確定した領域を優先し、候補を数えない | 確認済み優先 | 直接 | `activity.test.ts:202`（時間）、`purchase.test.ts:28`（2026-10-22追加：金額） | — |

## DATA-05 出所・訂正・削除

#88の対象は、削除と反映（取消・訂正の集計等への反映）です。

| 規則 | 対象 | 根拠 | 試験 | 注 |
| --- | --- | --- | --- | --- |
| 確度・出所・生成規則/モデル版・観測/取得/確認時点を辿れる | | 一部 | `ingestion-residual.test.ts:25`（取得から作った事実だけが出所を持つ）、`ingestion-residual.test.ts:42`（規則の版と条件を保存し、復元後も残る）、`database.test.ts:91`（確度の往復） | モデル版と確認時点の列はない。観測日・受信時刻・作成/更新時刻の試験もない |
| AIの自信は本人確認ではない | | 直接 | `time.test.ts:136`、`exercise.test.ts:112`、`time-ui.test.ts:452` | 実モデルは非実装。限定規則で自動反映した事実は `user_confirmed` で作る（本人が保存した規則による反映） |
| 訂正は影響差分を示し、owner・revision・冪等性を検証して原子的に適用 | 反映 | 直接 | `purchase-reconciliation.test.ts:15`、`:16`（差分の改ざんと古い版を全体で拒否）、`product-lifecycle.test.ts:41` | — |
| 関連先が変われば全体を止め、部分成功させない | 反映 | 直接 | `product-lifecycle.test.ts:60`、`family-integration.test.ts:64`、`purchase.test.ts:57` | — |
| 後続の本人訂正を自動で戻さない | 反映 | 直接 | `ingestion.test.ts:42`、`ingestion-residual.test.ts:62`、`ingestion-review-fixes.test.ts:95`、`purchase.test.ts:57`（訂正前の版での取消は409） | — |
| 原本だけの削除で確定取引を消さず、根拠が削除された状態を表示 | 削除 | 直接 | `ingestion.test.ts:78`（2026-10-22追加：原文だけを削除しても取得は `applied`、反映先はすべて有効で、支出の集計は削除前と同じ。出所は `raw_available: false`）、`provenance-api.test.ts:51`、`ingestion.test.ts:67`（原文の削除は事実の取消と別の操作） | 画面の文言（`RecordProvenance.tsx`）を確かめる試験はない |
| 事実の取消は集計・関係・検索へ反映 | 反映 | 直接 | `activity.test.ts:106`（時間の集計から除外し、取消として数える）、`resources.test.ts:40`（金額と領域の絞り込みから除く）、`family-integration.test.ts:64`（関係する仕事・学習・Activityへ連鎖）、`review-search.test.ts:29`（2026-10-23更新：既定の検索から取消済みを除き、状態の絞り込みで履歴として辿れる） | 2026-10-23（PR #126）：全記録検索の既定を有効な記録だけにし、要件対応表の「取消後は検索から除外し履歴を辿れる」に合わせた |
| 完全消去は派生Index・キャッシュ・原本を含み、監査履歴に機密本文を残さない | 削除 | なし | — | 未実装。消去の操作はなく、原文の削除は `source_items.raw_text` だけを空にし、解釈の候補（`ingestion_interpretations`）の本文は残る |
| 再取込防止情報の保持目的・期間と、完全消去後の重複防止の限界を表示 | 削除 | なし | — | 未実装。重複判定は `external_id`・`content_hash` を保持して行うが、保持期間が決まっておらず表示もない |

## #88の判定

未分類・多領域・確認済み優先の規則は、「本人指定を取込・再計算で上書きしない」を除いて直接の試験があります。この規則は、再取込の照合で購入と明細が変わらないことは確かめていますが、本人が変えた領域を再取込・再計算した後に確かめる試験がないため「一部」です。削除・反映のうち、取消と訂正の反映、原文だけの削除は直接の試験があります。完全消去と、再取込防止情報の保持の表示は実装がありません。保持期間は#100の設計項目として残っていて、値が決まっていないため、実装の前に判断が必要です。全記録検索の既定は、2026-10-23に有効な記録だけへ改めました（取消済みは状態で選ぶと表示）。
