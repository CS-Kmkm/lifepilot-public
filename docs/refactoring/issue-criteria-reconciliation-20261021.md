# Issue完了条件と実装・証拠の照合（2026-10-21）

2026-10-21公開追記：機能別コミットを整理して4ブランチをpushし、実装 [#113](https://github.com/CS-Kmkm/lifepilot/pull/113)、取得経路 [#110](https://github.com/CS-Kmkm/lifepilot/pull/110)、派生検索 [#111](https://github.com/CS-Kmkm/lifepilot/pull/111)、AI Context [#112](https://github.com/CS-Kmkm/lifepilot/pull/112) を作成しました。28件のIssueを照合し、27件の進捗欄を更新・読み戻し済みです。#2の保留、元の完了条件・チェックボックス・open状態は維持しています。PRの基準は既存の統合ブランチで、mainへのマージ・Issue closeは行っていません。

対象は、未完了のIssue #2、#81〜#103、#106〜#109です。各Issue本文の「完了条件」を1項目ずつ、ローカルで実行済みの証拠に照らして判定しました。証拠には、今回追加した試験だけでなく、以前から受け入れていた既存の試験と文書も含めます。[残開発の実装と統合検証](remaining-delivery-verification-20261021.md)の結果は、その両方を含む最終ツリーに対するものです。

判定には、元のIssueが求めていない条件を加えていません。

- PRのレビュー・マージは公開の状態で、Issueの完了条件ではありません。
- 子Issueのclose、本人の受入れ、1回の実行での全件合格は、元のIssueが求めていないため条件にしていません。
- #89は実機の評価を非対象にしています。#102・#103・#109は設計Issueで、外部での実行を非対象にしています。
- 実機・外部サービス・実モデル・本番運用の関門は、#2だけに置きます。ローカル・設計のIssueの前提にはしません。
- Issueのチェックボックスは変えていません。これは今回の公開作業で元の本文を保つという管理上の判断で、完了条件に関門を足すものではありません。

## 判定の意味

| 判定 | 意味 |
| --- | --- |
| ローカル合格 | 条件に対応する、ローカルで実行済みの自動試験の証拠がある（以前から受け入れていた既存試験を含む） |
| 一部 | 条件の一部に証拠がある。欠けている証拠・設計・挙動を「残り」に書く |
| 未照合 | 条件との対応を、この照合で確かめていない。確かめるのに必要な証拠を「残り」に書く |
| 文書 | 設計Issueの条件を、設計文書で満たしている |

## 証拠の読み方と条件

- **backend**：保持している一括実行のログ（`controller-v23-lp2-final-1.log`、未公開）のファイル単位の結果を引用します。たとえば `health.test.ts` 42件（ログ309行）、`wardrobe.test.ts` 34件（87行）、`activity.test.ts` 24件（511行）、`food.test.ts` 24件（455行）、`finance.test.ts` 32件（502行）です。ログの各試験名は、実行時間の長いものだけが表示されます。実PostgreSQLで実行した試験には `PostgreSQL` または `real PostgreSQL` の見出しがあり、たとえば食事は464〜469行、金銭は508〜510行です。
- **814件の条件**：814件は複数回の保持実行にまたがる合格の証拠です。一括実行は811成功・3失敗・2skipの終了コード1で、失敗した3ファイルは再実行で76件成功しました。これは証拠の限界の記録で、満たしていない要件ではありません。
- **ブラウザ**：219件は9回の保持実行を合わせた数で、1回の実行ではありません。既存の画面の試験は、次の報告で合格しています。
  - `final-1`：`lp2-health.spec.ts` 15件、`lp2-exercise.spec.ts` 15件
  - `final-2`：`lp2-household-core.spec.ts` 7件、`lp2-household-lifecycle.spec.ts` 4件
  - `final-10`：`lp2-wardrobe.spec.ts` 17件、`lp2-work-learning.spec.ts` 16件、`lp2-time.spec.ts`
- **操作時間**：ローカルChromiumの自動実行時間で、利用者の所要時間ではありません。

詳しくは[公開用の証拠記録](../../.ai/reviews/lp2-remaining-evidence-20261021.md)を参照してください。以下では、試験ファイルを `tests/lp2/` と `tests/browser/` からの名前で示し、行番号は試験の定義の行です。

## 対応するPR

| 公開済みPR | ブランチ | 対象Issue |
| --- | --- | --- |
| [#113](https://github.com/CS-Kmkm/lifepilot/pull/113) | `feat/lp2-remaining-delivery-20261021` | #92、#85、#95、#86、#87、#98、#107、#108、#83、#84、#88、#100、#101。一部の証拠として #81、#89、#90、#91、#94、#97、#106 |
| [#110](https://github.com/CS-Kmkm/lifepilot/pull/110) | `docs/lp2-acquisition-routes-20261021` | #109 |
| [#111](https://github.com/CS-Kmkm/lifepilot/pull/111) | `docs/lp2-derived-search-20261021` | #102 |
| [#112](https://github.com/CS-Kmkm/lifepilot/pull/112) | `docs/lp2-ai-context-gates-20261021` | #103 |

どのPRも、Issueを自動で閉じるキーワードを使いません。

## Epic・横断

### #81 記録・専門画面・横断管理の再設計（Epic）

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 子Issue #82〜#89と#108の必要成果を統合し、ACC-01/02/03/05/09a/10/11を実際の画面から通す | 一部 | 統合ブランチに各成果がある。画面からの証拠: ACC-01は `lp2-ingestion.spec.ts`、ACC-02は `lp2-food.spec.ts`、ACC-03は `lp2-time.spec.ts:178`（全体30・領域各30・時刻不明20、訂正・取消の追随。`final-10`）、ACC-05は `lp2-purchase-reconciliation.spec.ts`、ACC-10は `lp2-finance.spec.ts` と `lp2-product-lifecycle.spec.ts` の応答消失・`lp2-household-relations.spec.ts` の権限切れ、ACC-11は下記 | ACC-09a（汎用の学習Activity 45分→振り返り→次の計画の差分確認）を画面から通す試験は未照合 |
| #89の手入力・確認・遷移の目標を測り、未実装の専門機能を#90の残件として示す | 一部 | `lp2-operation-burden.spec.ts` で6操作を計測（証拠記録の表）。2026-10-22更新（PR #125）：ユーザーの判断（B）により、見積の分数がある予定では実績の記録を「かかった時間だけ変える」と予定の分数で開くようにし、計測は入力1・選択0・確認1・遷移0（`lp2-operation-burden.spec.ts`）。時刻付き・見積なしの予定は従来どおり「予定どおり」で開く（`lp2-exercise.spec.ts` の「recording opens on the estimate's minutes…」） | 睡眠・衣服・家事の操作は計測していない（#90） |
| ACC-11：限定規則の有効化後、別の新規購入は確認0。履歴と取消を提供し、本人訂正との衝突は確認待ち | ローカル合格 | `ingestion-residual.test.ts`（ACC11）、`ingestion.test.ts`（限定規則、上限衝突は確認待ち、取消、版の変化で本人編集を上書きしない）、`lp2-operation-burden.spec.ts`（自動反映は入力0・確認0） | なし。対象は在庫入庫なしの購入候補だけ |

### #82 R0 現行監査と再設計要件の対応付け

既存の成果物は [要件対応・#82引き渡し](requirements-traceability.md)（`9293d18`、基準ブランチに含まれる）と、その[作成・監査の記録](../../.ai/reviews/lp2-82-requirements-traceability.md)です。今回の実装はこの文書を変えていません。

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| LP2仕様と旧ADRの対応、判断の理由、担当、未決点を記載。後続が食品分類やDomain関係を独自に作らなくてよい | 文書 | 「旧ADRの処遇と追加理由」の表（ADR-01〜11の処遇）、要件ごとの担当Issue、#100へ渡すD1〜D6の決定一覧。記録には、ADR 11件すべての処遇と、独立監査の重大指摘3件の解決がある | なし |
| 今回の仕様Issueを入力として設計を完了できる。PR #104の旧ADR承認を前提にしない | 文書 | 同じ文書が、PR #104のマージを設計の完了条件にしないと明記している。D1〜D6はその後 #100/#101 で物理スキーマとして実装された | なし |

### #83 R1 Shellと文脈を保つURL

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 全メニューから2選択以内で到達。PC/360px/キーボードで直URL・Reload・Back/Forwardの対象とフィルタが一致 | 一部 | 新しい画面（取り込み、品目の整理、表示と許可、検索、振り返り）をメニューに追加: `src/features/lp2/Shell.tsx`、`lp2-time.spec.ts`。戻り先の検証: `src/features/lp2/model.ts`、`navigation-return.test.ts`、`time-ui.test.ts`。領域の固定は2件まで: `settings.test.ts`、`lp2-settings.spec.ts`（3幅・キーボード） | 全提供機能について、2選択以内で届くことを数えた記録は未照合 |
| UX-05の中断・未保存の扱いと権限切れをE2Eで検証 | 一部 | 権限切れ後の同じ操作の再送: `lp2-household-relations.spec.ts`。保存の拒否後も入力を保持し、破棄を確認: `lp2-purchase-actions.spec.ts`。期限切れのログインをまたぐ応答消失の再送と、条件を変えても下書きが残ること: `lp2-wardrobe.spec.ts:459`、`:491`。保存中の移動・Back・ログアウト: `lp2-time.spec.ts:553`、`:712`、`:1097` | UX-05の項目ごとにE2Eを対応させた照合は未照合 |

### #88 Core 共通基盤

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-10：再送・同時編集・途中失敗・権限違いで二重・部分適用がない。後の本人訂正をUndoで壊さない | ローカル合格 | 追加データ族: `food.test.ts`、`finance.test.ts`、`household-consumption.test.ts`（全書込み後の失敗で巻き戻し）、`product-lifecycle.test.ts`、`ingestion-review-fixes.test.ts`、各 `*-api.test.ts`（別ownerの偽装を拒否）。既存族: `activity.test.ts:74`、`:87`、`:129`、`household.test.ts:303`、`work-learning.test.ts:311`、`:346`（実PostgreSQLの同時訂正） | なし |
| DATA-02の未分類・多領域・確認済み優先、DATA-05の削除・反映がAPI/DB契約試験で一致 | 一部 | 多領域で一度だけ数え、未分類と未配分を分ける: `resources.test.ts:68`。未分類と時間不明の分離、確認済みの領域で絞る: `time.test.ts:119`。一括分類: `product-lifecycle.test.ts`。混在記録の非表示: `settings.test.ts`。原文の伏字は事実の取消と別: `ingestion.test.ts` | DATA-02・DATA-05の各規則と試験を一対一で対応させた照合は未照合 |

### #89 R7 2フローと操作負担

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| PC/360px/キーボード、正常・再送・競合・許可取消・欠測で2フローが成立。目標を超える操作は修正か仕様判断を記録 | ローカル合格 | 1440/390/360pxとキーボードのブラウザ試験（`lp2-purchase-reconciliation.spec.ts`、`lp2-settings.spec.ts`、`lp2-navigation-provenance.spec.ts`、`lp2-time.spec.ts:178` など）。許可取消は `ingestion.test.ts`。計測は `lp2-operation-burden.spec.ts`。2026-10-22更新（PR #125）：ユーザーの判断（B）により、見積の分数がある予定では実績の記録を「かかった時間だけ変える」と予定の分数で開くようにし、計測は入力1・選択0・確認1・遷移0（`lp2-operation-burden.spec.ts`）。時刻付き・見積なしの予定は従来どおり「予定どおり」で開く（`lp2-exercise.spec.ts` の「recording opens on the estimate's minutes…」）。運動の操作は目標（分数1項目の変更、確定1回以下）内 | なし |
| 新形式のexport/restoreで、全参照・金額配分・時間集計・取得状態を確認。未実装の専門機能と未評価の実機を明示 | ローカル合格 | `independent-restore.test.ts`（実PostgreSQLの別DBへ7領域と追加族を復元し、全テーブルと専門Queryが一致。接続・自動規則・外部AI許可は停止状態）。実機を評価していないことは証拠記録の「Not covered」に明記 | なし |
| ACC-11 | ローカル合格 | #81と同じ | なし |

### #90 7生活領域（Epic）

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| #92〜#99がDOM/CROSS要件とACC-02〜08・ACC-09bの担当範囲を実装。専門画面と共通正本で同じ情報を扱える | 一部 | 7領域すべてに backend と画面の試験の合格がある（各子Issueの節）。今回、食事（#92）、家事の実消費（#95）、学習のACC-09b（#98）を追加 | 子Issueの節で「一部」「未照合」とした条件（#92、#94、#95、#96、#97、#99） |
| 入力負担・欠測・訂正・新形式の出力と復元を各領域で検証 | 一部 | 出力と復元: `independent-restore.test.ts`（7領域）。欠測と訂正: 各子Issueの節。操作負担は食事・仕事・運動を計測 | 睡眠・衣服・家事の入力負担の計測がない |

### #91 正規化データ・取得照合・自動化（Epic）

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| #100/#101/#107の成果を統合し、新形式の参照・原子性・取得範囲を検証 | 一部 | 物理スキーマ23・出力形式21（`src/lp2/schema.ts`、`src/lp2/recovery.ts`）。取得範囲は `ingestion.test.ts`（範囲のページング）と `activity.test.ts:202`（Coverage） | #100/#101で残る条件（下記） |
| #109/#102/#103は設計成果と実接続・実装待ちを明示し、実運用完了と混同しない | 文書 | 3つの設計文書が、状態を「調査と設計案」とし、実接続・実モデル・外部送信を範囲外と明記している | なし（各設計Issueの条件の残りは、それぞれの節） |

### #106 LP2仕様

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 9管理領域・取得経路・2本の横断フローを追跡できる | ローカル合格 | 本書（条件ごとの判定）と [要件対応](requirements-traceability.md)（要件ごとの担当Issue） | なし |
| 全Issueの依存と、設計・実装・外部採用のゲートを確認し、仕様の変更理由を記録 | 一部 | 本書で依存と関門を確認。外部採用の関門は#2に置いた | 実装で仕様と違う形になった点の変更理由が記録されていない。具体的には、確認待ちの入口を `/capture` に置いた点（仕様は `/records/review`、#108） |

### #2 後回し一覧

変更しません。外部接続・実機・実モデル・本番運用の保留は、全体の後回し項目としてそのまま残します。チェックボックスと進捗も更新しません。

## 横断管理

### #84 R2 食事・睡眠・運動の基本記録

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-02の調理3→摂取1→残2を通し、原料を再消費しない。予定どおりは追加入力0・確認1・画面移動0 | ローカル合格 | `src/lp2/food.ts`、`food.test.ts`（実PostgreSQLを含む）、`lp2-food.spec.ts`。計測は入力0・選択0・確認1・遷移0（`lp2-operation-burden.spec.ts`） | なし |
| 食事・在庫・金銭へのRecordRefを保持する（横断遷移の統合確認は#89）。睡眠・運動の未知・出所・予定と実績を保つ | ローカル合格 | 在庫の移動の帰属: `food.test.ts`。食事と金銭の型付きの投影: `review-search.test.ts:79`。出所: `provenance-api.test.ts`。睡眠の質の未入力と出所: `health.test.ts:21`、`:139`。運動の予定30と実績20: `exercise.test.ts:26` | なし |

### #85 R3 金銭・在庫・タスクの横断管理

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-01の手動購入で明細800/200と総支出1000が一致。返金・税値引の端数・未配分・部分支払を単体/DBで検証 | 一部 | `ingestion-residual.test.ts`（1000円の混在レシートに600円と400円の支払で支出は一つ）、`finance.test.ts`（部分支払、返金の上限、未配分を含む予算、部分返金の配分） | 税・値引の端数の配分を確かめる試験は未照合 |
| ACC-05/08：残量確認後の訂正、家事の関連、契約・請求・Taskの独立。領域で絞っても未分類を隠さない | 一部 | `purchase-reconciliation.test.ts`、`lp2-purchase-reconciliation.spec.ts`、`household-consumption.test.ts`、`finance.test.ts`（契約・請求・支払の状態の独立）、`lp2-finance.spec.ts`。Queryでは未分類を分けて数える: `resources.test.ts:68` | 金銭画面で領域を絞ったときに未分類が表示されることの画面での証拠は未照合 |

### #86 R4 予定・期限・活動時間

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-03：散歩＋学習30分で全体30・領域各30、時刻不明20は別小計。日跨ぎ・DST・日付のみ・複数期限を検証 | ローカル合格 | 既存の試験: `time.test.ts:80`（ACC-03）、`:88`（日跨ぎ）、`:49`、`:95`（DST）、`activity.test.ts:202`（DB）、`lp2-time.spec.ts:178`（画面、`final-10`）。日付のみと期限: `planning.test.ts:27`、`:267`。複数期限の一覧: `review-search.test.ts:44` | なし |
| 複数ソースの未照合を表示し、計画の取消・訂正後に全ビューが追随 | 一部 | 重なりを未照合のまま示す: `time.test.ts:103`、`activity.test.ts:202`。記録済みの時間と重なる取得は本人が決める: `ingestion-residual.test.ts`。期限と保護時間の一覧: `review-search.test.ts:44`。訂正・取消の時間画面への追随: `lp2-time.spec.ts:178` | 計画の取消・訂正が、カレンダー・期限・振り返りなどの全ビューに追随することをまとめて確かめた証拠は未照合 |

### #87 R5 ホーム・検索・振り返り

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-05/09a/10を検証。不明を0にしない | 一部 | ACC-05: `purchase-reconciliation.test.ts`。ACC-10: `lp2-finance.spec.ts`（応答消失の再送）。不明・取消済みを表示し続ける: `review-search.test.ts` | ACC-09a（汎用の学習Activity 45分→振り返りで予定変更の差分確認）を通す試験は未照合 |
| ACC-09aは#99の汎用学習活動、ACC-09bは#98で検証 | 一部 | ACC-09b: `review-search.test.ts`、`lp2-review-search.spec.ts`（3幅） | ACC-09a（同上） |
| 同じ事象の確認を重複表示せず、独立義務を消さない。元記録へ移動し、Backで文脈を復元 | ローカル合格 | 食事と金銭はそれぞれ1回だけ数える: `review-search.test.ts:79`。元記録へ移動して戻る: `lp2-review-search.spec.ts`、`navigation-return.test.ts`。健康・仕事の表示範囲は外部AI許可と別: `settings.test.ts`、`lp2-settings.spec.ts` | なし |

## 生活領域

### #92 Food

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-02とUX-04の食事目標。候補だけでは支出・在庫が変わらず、調理・摂取の訂正が関連先へ反映 | ローカル合格 | `src/lp2/food.ts`、`src/features/lp2/food/FoodView.tsx`、`food.test.ts`（献立は在庫を消費しない日付の予定。観測後の訂正は影響の確認が必要。実PostgreSQLを含む）、`lp2-food.spec.ts`、`lp2-operation-burden.spec.ts` | なし |
| 購入・在庫・金銭・時間から同じ根拠を辿れ、重複入力がない | 一部 | 確認済み品目の混在レシートは入力0・確認1。出所の往復: `lp2-navigation-provenance.spec.ts` | 食事と時間（調理のActivity）の関連を辿る証拠は未照合 |

### #93 Sleep

既存の試験の証拠です。今回の実装はこの族を変えていません。

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-07：就床D日60・D+1日420分、睡眠量420分は起床日の値。睡眠量と就床時間の独立、質の未入力、跨日集計、元記録の訂正 | ローカル合格 | 日ごとの就床60/420: `time.test.ts:88`。睡眠量420・就床480・質の未入力・起床日: `health.test.ts:21`（実PostgreSQLを含む）。同じ睡眠とActivityの訂正: `health.test.ts:43`。画面: `lp2-health.spec.ts`（`final-1`、15件） | なし |
| 詳細入力なしでも睡眠量だけを保存でき、取得範囲を誤った記録率にしない | ローカル合格 | 睡眠量だけ・就床なし: `health.test.ts:34`。観測・推定を本人確認済みとして数えない: `health.test.ts:193`。取得範囲は完全とせず不明を残す: `activity.test.ts:202` | なし |

### #94 Exercise

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-04とUX-04の短縮1項目・確認1回。予定30と実績20を独立して保持 | ローカル合格 | 予定30と実績20: `exercise.test.ts:26`（実PostgreSQLを含む）、`lp2-exercise.spec.ts`（`final-1`）。当初の計測は入力1・選択1・確認1・遷移0。2026-10-22更新（PR #125）：ユーザーの判断（B）により、見積の分数がある予定では実績の記録を「かかった時間だけ変える」と予定の分数で開くようにし、計測は入力1・選択0・確認1・遷移0（`lp2-operation-burden.spec.ts`）。時刻付き・見積なしの予定は従来どおり「予定どおり」で開く（`lp2-exercise.spec.ts` の「recording opens on the estimate's minutes…」） | なし |
| 種目の欠測、メニュー変更後の過去実績、複数観測との照合・訂正 | 一部 | 予定のスナップショットから実績を記録し、計画を失わない: `exercise.test.ts:26`、`:51`、`:175`。確認済みの汎用Activityだけから完了を導く: `exercise.test.ts:112` | 種目の欠測と、複数の観測との照合・訂正を運動について確かめる試験は未照合 |

### #95 Household

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-08：完了→前回・次回、見送り→実施記録なし、再開→古い回の大量生成なし | ローカル合格 | 既存の試験: `household.test.ts:203`（延期・見送り・完了・再開・訂正・取消）、`:229`（長い休止の後も見逃した回を作らない）、`:249`（実PostgreSQLを含む、ログ110〜144行）。画面: `lp2-household-core.spec.ts`、`lp2-household-lifecycle.spec.ts`（`final-2`） | なし |
| 消耗品の購入と支出・在庫の同じ参照、少ない入力での周期設定、取消・訂正 | 一部 | 消耗品とRoutineを持つ家事の定義: `household.test.ts:71`。実際に使った消耗品の記録（関連付けだけでは消費しない）: `household-consumption.test.ts`。10→8、Taskを戻しても8、取消で10、金銭と時間は不変: `lp2-household-relations.spec.ts` | 周期設定の入力数を数えた証拠は未照合 |

### #96 Wardrobe

既存の試験の証拠です。今回の実装はこの族を変えていません。

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-06：写真・購入日・価格なしで登録、組合せと着用の分離。取得費用を金銭へ二重計上しない | ローカル合格 | 名前だけの登録: `wardrobe.test.ts:30`。組合せと着用の分離: `:77`。一つの購入明細に複数の個体をつないでも金銭と在庫を重複しない: `:62`（いずれも実PostgreSQLを含む）。画面: `lp2-wardrobe.spec.ts:93`、`:128`（`final-10`） | なし |
| 個体・画像・関係の削除、新形式の出力と復元、所有者の検証。PC/mobileで少数項目から開始 | 一部 | 廃棄と取消の区別: `wardrobe.test.ts:50`。関係の取り外し: `:176`。復元: `:278`。別owner・同一owner FK: `:145`。画像の不正な指定を拒否: `:40`。画面: `lp2-wardrobe.spec.ts`（1440/390/360px、`:93` の名前だけの登録） | 登録済みの画像参照を削除する操作の試験は未照合 |

### #97 Work

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-04：Taskなしの45分作業が仕事と時間へ一度で反映。勤務条件から実働を作らない | 一部 | Taskなし45分: `work-learning.test.ts:36`（実PostgreSQLを含む）。計測は入力3・確認1・遷移0（`lp2-operation-burden.spec.ts`）。画面: `lp2-work-learning.spec.ts`（`final-10`） | 勤務条件から実働の時間を作らないことを確かめる試験は未照合 |
| 検索・ホームの表示範囲と外部AI許可を分け、元の活動・成果・Taskへ辿れる | ローカル合格 | 表示範囲と外部AI許可の分離: `src/lp2/settings.ts`、`settings.test.ts`、`lp2-settings.spec.ts`。Project・Context・Taskへの型付きの関連: `work-learning.test.ts:82` | なし（外部AIそのものは非実装で、条件は許可を分けることだけ） |

### #98 Learning

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-09b：内容＋教材＋45分を一度入力し、学習・時間・振り返りへ反映。時間だけで達成扱いにしない | ローカル合格 | `review-search.test.ts`（教材＋内容＋45分が振り返りに一度だけ入る）、`lp2-review-search.spec.ts`（学習→検索→振り返り→次のTask、3幅） | なし |
| 未記録・教材変更・削除・本人訂正・新形式の出力と復元 | ローカル合格 | 既存の試験: 時間・量の不明を明示 `work-learning.test.ts:130`、教材の版を明示的な更新まで保つ `:114`、廃止した教材の履歴 `:237`、取消 `:164`、`:176`、訂正 `:146`、復元 `:322`（実PostgreSQLを含む）。7領域の独立復元: `independent-restore.test.ts` | なし |

### #99 Activity

既存の試験の証拠です。今回の実装はこの族を変えていません。

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-03/04：散歩＋学習30→全体30、領域各30、時刻不明20は別。DST・timezone・開始終了の境界・時間未記録を単体/DBで検証 | ローカル合格 | 単体: `time.test.ts:80`（ACC-03）、`:49`、`:95`（DST）、`:71`（半開区間）、`:22`（timezone）。DB: `activity.test.ts:202`〜（exercise30・learning30・全体30・所要時間のみ20）、`:33`（時間不明）、`:176`（zone・offsetの拒否）。ACC-04: `exercise.test.ts:26`、`work-learning.test.ts:36` | なし |
| 一つの活動を複数の専門画面で編集しても同じrevision・時間へ反映。未分類のまま保存できる | 一部 | 仕事と学習を一つのActivityに付け、時間を一度だけ数える: `work-learning.test.ts:49`。同じ睡眠とActivityの訂正: `health.test.ts:43`。訂正は同じActivityへ: `activity.test.ts:57`。未分類の時間: `time.test.ts:119`、`activity.test.ts:202` | 二つの専門画面から同じActivityを編集する画面の試験は未照合（backendでは上記で確認） |

## データ・取得

### #100 D0 共通契約

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-01/03/10のデータ例をERD・制約に落とし、同一owner FK・参照種別・一意性・原子性・削除をレビュー | 一部 | 追加族のスキーマと制約（`src/lp2/*-schema.ts`）。直接SQLの変更も拒否: `finance.test.ts`、`food.test.ts`、`product-lifecycle.test.ts`、`household.test.ts:446` | 物理スキーマ23に対応するERD・制約の文書と、そのレビューの記録は未照合 |
| #101/#88/#107/#99が共通型を勝手に増やさず実装可能。破壊的切替の運用境界を明記 | 一部 | 型は `src/contracts/lp2-*.ts` に集約 | 破壊的切替の運用境界を書いた文書の箇所は未照合 |

### #101 D1 スキーマとexport/restore

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 同一owner FK・金額と配賦の整合・参照削除・一意性・rollbackを実PostgreSQLの合成データで検証 | ローカル合格 | 実PostgreSQLの見出しの試験: 食事（ログ464〜469行、配分超過を部分書込みなしで拒否）、金銭（508〜510行、請求の超過照合を原子的に拒否、壊れた残高を拒否）、家事・衣服・仕事と学習（同一owner FK、直接SQLの破損の拒否、同時訂正）。7領域と追加族の独立復元: `independent-restore.test.ts` | なし。条件が挙げる不変条件ごとに実PostgreSQLの証拠がある。追加した試験すべてが実PostgreSQLで動く必要はない |
| export→独立DB restoreでID・関連・原本・Coverageが一致。未知の将来schemaを拒否、空のownerにだけ復元、復元した接続は停止、処理済みSourceItemを再実行しない。古いバックアップの消去済み情報の再出現を明示 | 一部 | `independent-restore.test.ts`（同じID・関連・操作、空でない復元先を拒否、接続・規則・外部AI許可は停止）、`ingestion.test.ts`（改ざんした反映を拒否、復元）、`activity.test.ts:247`（古い形式を拒否） | 未知の将来schemaの拒否と、処理済みSourceItemを再実行しないことの試験名は未照合。古いバックアップから消去済みの情報が再び現れることの明示は、文書の箇所を特定していない |

### #107 Ingestion

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-01/03/10/11：レシート＋決済で支出は一度。重なる活動を無条件に統合しない。許可取消後の待機中の反映を拒否 | ローカル合格 | `src/lp2/ingestion.ts`、`ingestion.test.ts`、`ingestion-residual.test.ts` | なし（実サービスとの接続は本Issueの非対象） |
| 失敗の再試行・結果不明・重複・原本削除・新形式の復元、Coverage、operation_keyの原子性 | ローカル合格 | `ingestion.test.ts`（拒否・再試行で原文を保持、原文の伏字、範囲、復元）、`ingestion-review-fixes.test.ts`（遅れて届いた版、途中失敗の巻き戻し） | なし |
| ACC-11 | ローカル合格 | #81と同じ | なし |

取り込みの入口は、手入力・短文・本人が選んだファイル（JSONまたは決済CSV）・合成データです（`src/features/lp2/ingestion/adapters.ts`）。実OCR・Watch・PayPayとの接続は本Issueの非対象です。

### #108 Records

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| ACC-01/10/11とUX-04：対応済み購入は追加入力0・確認1、根拠・差分へ2選択以内、反映先へ重複入力0 | 一部 | 混在レシートは入力0・確認1・遷移0（`lp2-operation-burden.spec.ts`）。出所の表示: `src/features/lp2/RecordProvenance.tsx`、`lp2-navigation-provenance.spec.ts` | 根拠・差分まで2選択以内で届くことを数えた証拠は未照合 |
| PC/360px/キーボードで例外だけを訂正。未分類・未知・機微情報の表示範囲を保つ | 一部 | `lp2-ingestion.spec.ts`（PCと狭い幅）、`lp2-ingestion-review-fixes.spec.ts`、`lp2-settings.spec.ts` | キーボードだけで取り込みの例外を訂正する試験は未照合 |
| ACC-11 | ローカル合格 | #81と同じ | なし |

確認待ちの入口は `/capture` に置きました。Issueの対象は `/records/review` で、採用済みの仕様にこの違いを認める記述はありません。どちらに置くかの仕様上の判断が残ります（#106）。

## 設計Issue（文書PR）

### #102 D2 検索の採用条件

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 構造化検索だけで足りる用途と意味検索が必要な用途を分け、合成評価セットと採用基準を定義 | 一部 | `docs/refactoring/derived-search-design-20261020.md`（用途の分類、40問以上の固定評価セットの構成案、Recall@10・MRR@10、導入ゲート案） | 固定の合成評価セットそのもの（合成記録、問い、期待結果）が定義されていない。文書は40問以上という構成の提案だけ。全文検索・Embeddingの実行は本Issueの非対象 |
| 削除・権限取消・古い版の結果をContextへ混ぜない設計 | 文書 | 同上（派生索引の更新・削除） | なし |

### #103 D3 用途限定Context

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 食事・時間の相談例で、根拠・未知・期限・版競合・拒否・訂正・許可取消の挙動を仕様化 | 一部 | `docs/refactoring/ai-context-gates-design-20261020.md`（用途の表、停止・再認可・訂正の規則、合成シナリオ） | 食事と時間それぞれの具体的な相談例の記述がない（用途の表は短文の記録候補化・学習計画・支出の振り返り・関連記録の探索）。実モデルの実行は条件ではない |
| 実装する用途と評価方法を列挙し、提供者・保持・費用・非学習の未決を明示 | 一部 | 同上（用途と評価方法） | 提供者・保持・費用・非学習の未決の一覧がない |

### #109 取得経路

| 完了条件 | 判定 | 根拠 | 残り |
| --- | --- | --- | --- |
| 5つの取得案の対応表と、実接続ごとの採用判断・認可・費用・精度と操作負担の評価手順 | 一部 | `docs/refactoring/acquisition-routes-design-20261020.md`（公式資料の確認日は2026-10-20）。経路ごとの判定・認可・費用・限界・LP2での代替の表（10経路）、料金の計算例、取込単位と照合の規則 | 5つの取得案とLP2の取得アダプター（`src/features/lp2/ingestion/adapters.ts`）の対応表がない。精度・訂正時間・操作負担の評価手順は、#103の文書を指す一文だけで、この文書の中に手順がない。実機のサンプルや実接続は本Issueの非対象 |
| APIの存在を仮定せず#2の保留を維持し、実接続は別Issueに分ける | 文書 | 同上（「公式に確認できた取得経路」の判定、「次の判断と未確認事項」で#2の可否を変えないと明記） | なし |
