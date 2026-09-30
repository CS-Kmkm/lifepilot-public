# データ設計

状態：生活運用を含む実装前の論理設計。テーブル名と型は契約案で、実行可能なDDLではない。§1〜7の確定記録を維持し、§8〜11に予定・提案・在庫・生活行動、§12〜14に長期目標・手続き・サブスクと共通ライフサイクルを定義する。領域ごとの正規化テーブルを主とし、外部サービス固有の未加工データだけJSONとして保持する。

## 1. 原本・候補・確定値を分ける

```mermaid
flowchart LR
  A[画像・CSV・端末ログ] --> B[原本と取り込みジョブ]
  B --> C[抽出候補・検証結果]
  C --> D[本人による確認]
  D --> E[金銭・食事・健康の確定記録]
  E --> F[日・週・月の集計]
  E --> G[版と修正履歴]
```

OCR再実行で確定済み記録を上書きしない。候補の新しい版を作り、差分を本人が採用する。集計は確定記録から再生成できるものとし、集計表を唯一の保存先にしない。

## 2. 共通モデル

全ての本人データに`id`、`user_id`、作成・更新日時を持たせる。子テーブルからの参照も所有者の一致を制約で保証する。本人1名でもAPIと保存層の両方で所有権を検証する。`source_record_key`は入力元の1行／1記録を一意に識別するキーで、生成規則は§6に示す。

| エンティティ | 主な項目 | 意味・制約 |
|---|---|---|
| users / preferences | timezone, locale, currency, source_priority | 表示設定。初期案Asia/Tokyo、ja-JP、JPY |
| sources | kind, provider, device, account_ref | manual / receipt / csv / healthkit等の入力元。秘密情報は別の秘密管理領域 |
| attachments | object_key, sha256, mime, size, status | 非公開原本。ファイル名を公開URLにしない |
| import_jobs | source_id, attachment_id, state, attempts, parser_version, error_code | 取り込み単位。外部処理ID、期限、処理リースも保持 |
| import_candidates | job_id, row_key, domain, payload, field_evidence, validation_errors, version, state | 抽出候補。confidenceは未提供ならnullで、確率と見なさない |
| records | domain, status, version, deleted_at | 確定記録の共通親。domainごとに対応する子が1件のみ存在 |
| record_origins | record_id, source_id, candidate_id?, external_id?, external_revision?, source_record_key | 1件に複数の出所を紐付け可能。手入力も出所を持つ |
| record_attachments | record_id, attachment_id, role | 原本・食事写真等。共有原本を誤削除しない参照管理 |
| record_revisions | record_id, version, actor, reason, changes | 修正理由と差分。完全削除時には個人データを含む履歴も削除 |
| import_decisions | source_record_key, target_record_id?, action | 確定・スキップ・既存紐付け・削除済みを追跡する取り込み台帳 |

`records.status`はactive / trashed。draftは候補側に置き、集計に入れない。ドメイン間の紐付けは別の型付き関係で持たせる。全てを自由なkey/valueへ押し込まない。

## 3. 金銭

| エンティティ | 主な項目 | 意味・制約 |
|---|---|---|
| accounts | name, kind, currency | 現金、銀行、カード、不明。初期版は残高照合を必須にしない |
| categories | name, domain, parent_id? | 初期分類と本人の追加分類。「未分類」を許容 |
| financial_transactions | record_id, kind, occurred_on, occurred_at?, amount_minor, currency, account_id?, destination_account_id?, merchant?, refund_of? | kindはincome / expense / refund / transfer。金額は正の整数。JPYのみ受付 |
| transaction_allocations | transaction_id, category_id, amount_minor | 分類別の内訳。income / expense / refundは合計が取引額と一致。transferには作らない |
| receipt_lines | transaction_id, name, quantity?, unit?, line_total_minor? | レシートの品目。抽出できた範囲を保持し、分類内訳と二重に足さない |

金額に浮動小数点を使わない。`amount_minor=1200, currency=JPY`は1,200円。現金のお預かり額や釣銭は支出に使わない。税込総額を正とし、税・値引きがあるレシートの品目合計が不明でも、本人が総額と分類内訳を確認すれば確定できる。品目不足は表示する。

返金は正の金額を持つrefundとして別記録にする。純支出から差し引き、原取引を残す。元取引があれば`refund_of`で紐付けるが、過去データを未導入の場合は未紐付けを許す。返金は返金日の集計に計上する。

振替は出金元と入金先を必須とする1つの取引。自己口座間移動とカード代金引落を振替とし、購入時のexpenseに追加して支出にしない。カード明細・レシート・銀行CSVの照合は候補提示後に同じ取引へ紐付ける。金額・日付の一致だけで自動統合しない。

### 集計定義

- 収入 = 対象期間のincome合計。
- 総支出 = expense合計、返金 = refund合計、純支出 = 総支出 − 返金。
- 収支 = 収入 − 純支出。口座残高や資産額とは呼ばない。
- 分類別純支出 = 当該分類のexpense内訳 − refund内訳。
- 期間は`occurred_on`の暦日で判定。月は月初以上、翌月初未満。確定かつactiveだけが対象。

例：収入300,000円、食費900円＋日用品300円、食費返金200円、振替10,000円なら、純支出1,000円、食費700円、収支299,000円。receipt_linesはこの合計に足さない。

## 4. 食事

| エンティティ | 主な項目 | 意味・制約 |
|---|---|---|
| meals | record_id, consumed_at, timezone, meal_type, note? | 朝／昼／夕／間食／その他 |
| meal_items | meal_id, name, quantity?, unit?, energy_kcal?, protein_g?, fat_g?, carbohydrate_g?, nutrition_basis, nutrition_source? | 栄養は任意。nutrition_basisはunknown / label / database / estimate |
| meal_templates | name, items | よく食べる組み合わせ。複製時に食事へスナップショット保存 |
| meal_purchase_links | meal_item_id, receipt_line_id | 任意の購入元。消費量・消費日時は別に入力 |

栄養値は「実際に記録した摂取量ぶん」に正規化して保存する。100g当たりの値を取得した場合は元の基準量・単位・換算倍率も出所に保持。量不明の料理名から栄養を確定しない。食品DBの後日の変更で過去の食事を書き換えない。

栄養値nullは不明、0は確認済みの0。エネルギー既知2品・不明1品なら「判明分650kcal／3品中2品」と表示し、1日の完全な摂取量として扱わない。栄養記録率は値がある品目数／記録品目数であり、未記録の食事を含む完全性の指標ではない。

## 5. 健康

| エンティティ | 主な項目 | 意味・制約 |
|---|---|---|
| sleep_sessions | record_id, started_at, ended_at, timezone, awake_seconds?, asleep_seconds?, measurement_basis | 開始＜終了。睡眠区間と実睡眠を区別 |
| sleep_segments | session_id, started_at, ended_at, stage | P1端末連携用。stageはawake / asleep / core / deep / rem / unknown等を入力元から変換 |
| activity_sessions | record_id, started_at, ended_at, active_seconds?, activity_type, distance_m? | 運動時間。経過時間と実活動時間を区別 |
| health_observations | record_id, metric, value, unit, observed_at?, period_start?, period_end?, local_date?, granularity, coverage | 体重kg、歩数count、体調score等。指標ごとの型・範囲を検証 |

体調は1=とても悪い〜5=とても良いという本人の主観尺度。体重は正の数、歩数は0以上の整数。負値やNaNは禁止。妥当性の警告と医学的判定を混同しない。

瞬時値は`observed_at`、区間値は`period_start/end`、日次集計は`local_date`とtimezoneを必須にする。`granularity`はinstant / interval / daily_total、`coverage`はpartial / complete / unknown。日次合計を区間値と混ぜて足さない。

### 重なりと欠測の規則

- 歩数：初期版は日付×指標ごとに採用元を1つ選ぶ。明示した手動補正を最優先、次に本人設定の入力元順位。日次合計は同じ採用元の最新の版を使う。別の端末の値を足し合わせない。区間値しかない場合は同一入力元で重ならない区間だけ合算し、重複は確認待ち。
- 手入力の日次値はcoverageを本人が選び、既定はunknown。計測値の0でも、入力元が欠測を0で返す仕様ならunknownへ変換する。部分同期ならpartialと最終取得時刻を表示する。
- 睡眠：起床日のtimezoneに基づき日付を付与。初期版では1つの採用元を用い、重ならない昼寝を合計可能。重複セッションは本人が採用を決めるまで日合計から除外し「要確認」と表示する。
- 実睡眠：手入力では区間秒数−既知の覚醒秒数。覚醒不明なら実睡眠はnull。端末由来は重複しないasleep系区間の和とし、in-bed相当やunknownは実睡眠に足さない。
- 運動：同一元の重ならないセッションを合算。重複候補を未解決のまま足さない。日をまたぐ区間は現地日界で分割。日別のactive_secondsが不明なら按分せず日別実活動時間をunknownとする。
- 体重：日代表値は当日の最後の計測値、同時刻なら採用元順位を使う。元の全計測を履歴に残す。
- 週の睡眠平均は実睡眠既知の日だけを分母にし、「5/7日記録」と併記。睡眠区間しかない日は実睡眠平均に含めず別表示する。

## 6. 日時・単位・重複の横断規則

時刻がある値はUTCの時点とIANA timezoneを保存する。日付しかないレシートやCSVはdateとして保存し、偽の00:00を補わない。週は月曜始まり。既存記録の帰属日は記録時のtimezoneで保持し、表示設定を変えても無断で組み替えない。夏時間の曖昧な現地時刻はオフセット確認が必要。

正規単位はJPY、kg、m、秒、歩、kcal、g。保存／CSVの単位コードでは秒=s、歩=count、体調の尺度=scoreとし、画面で日本語表示する。取り込み時に単位を検証して換算し、元の値と単位も出所に残す。自由入力の単位をそのまま集計しない。

| ケース | 識別と処理 |
|---|---|
| 同じ保存要求の再送 | user＋operation＋idempotency_keyを一意制約。同じpayloadは同じ結果、異なるpayloadは409 |
| 同一ファイルの再投入 | user＋入力元＋ファイルsha256＋行番号でsource_record_keyを生成。既存台帳から再利用。別形式の同内容は類似候補として扱う |
| 外部IDがあるデータ | user＋入力元＋external_idで一意。revisionが進んだ場合は修正候補。本人の修正を無断で上書きしない |
| 同日の同額の別購入 | 異なる記録として許容。あくまで重複候補の警告 |
| 画像再撮影やファイル並べ替え | ハッシュでは一致しないため、日付・金額・店名等で候補を提示。自動削除しない |

初期の類似判定は以下の固定規則とし、判定規則の版を保存する。曖昧な類似を理由に自動統合しない。

- 金銭の強い重複候補：同一user・kind・暦日・通貨・総額に加え、空でない店名がNFKC正規化・前後空白除去・連続空白の単一化・英字小文字化の後で完全一致。本人が「別取引として作成」「既存へ紐付け」「取り込みを破棄」のいずれかを選ぶまで確定不可。
- 金銭の弱い候補：同一user・kind・暦日・通貨・総額だが、店名が欠落または不一致。警告のみで確定可能。日付が違うものはこの規則では候補にせず、手動照合は可能とする。
- 食事：同一user・UTCへ正規化した時点・前後空白除去後の品目名が完全一致するものは弱い候補。複数人分や複数品を誤統合しないよう、本人の判断で別記録にできる。
- 健康：同一user・metric・日付のdaily_totalは採用元選択の対象。睡眠／運動の区間は`max(start1,start2) < min(end1,end2)`なら重複候補で、境界の接触は重複ではない。採用規則は§5に従う。取り込みの保存自体は可能だが、未解決の重複区間は集計から除外する。

APIの「重複候補未解決で422」は金銭の強い候補、および既存のsource_record_keyと内容が矛盾する場合に適用する。弱い候補や集計時の健康ソース選択には適用しない。確定直前にも再判定し、本人が判断した候補集合が変わった場合は再確認する。

確定、台帳更新、履歴作成は1トランザクション。HTTP再送やワーカー再起動があっても部分確定を残さない。編集はversionの一致を必須とする。

## 7. 削除・出力・復元

提案する保存方針：通常削除は30日間のごみ箱。即時の完全削除も用意する。完全削除では関連する原本・候補・版履歴・集計を削除する。ただし他のactive記録が参照する同一原本は残し、確認画面で伝える。処理中ジョブを無効化し、削除後に結果が返っても保存しない。

再同期による復活を防ぐため、通常削除・個別完全削除後には最小限の入力元キーのハッシュと削除状態を保持する案とする。この保持も本人に明示する。「全データ削除」ではこれも消し、接続を解除する。再接続・再取り込みで復活し得ることを表示する。

既存バックアップ内の値は別の保存期限まで残り得る。運用開始条件としてバックアップ残存を最大30日に収める構成を選び、選定先が対応できなければ保持方針を再決定する。復元時にはバックアップ後の削除台帳を再適用してから利用を再開する。台帳はバックアップと別に保全する。

CSVは閲覧・他ツール利用向け。完全復元は`schema_version`付きJSON＋添付＋manifest（件数・SHA-256）を使う。日時、単位、出所、関連ID、修正版、候補状態も含む。秘密鍵・アクセストークンは含めない。別環境への復元では所有者IDを認証済み本人に写像し、他人の所有者IDを信用しない。

## 8. 目標・提案・計画・実績の共通モデル

以下も本人所有・version・出所・削除規則の対象。`records`は確定実績の親として維持し、計画は別の`plan_items`へ保存する。計画の採用だけではrecordsを作らない。すべてを汎用タスクに変換せず、計画の共通親から型付きの領域別詳細を参照する。

| エンティティ | 主な項目 | 規則 |
|---|---|---|
| goals | domain, title, direction, success_criteria, metric?, period?, target?, unit?, priority, lifecycle_state, review_on? | directionはincrease/decrease/maintain/protect。数値目標は任意、metric/target/unitは組で設定。未設定の数値をAIが補完しない。詳細は§12 |
| constraints | scope, kind, strength, value, valid_from/to | strengthはhard/soft。当日限定条件は日付付きで親設定を上書きしない |
| calendar_blocks | start/end, timezone, fixed, source_id, external_id?, source_revision? | 固定予定・保護枠。外部予定と内部行動を区別 |
| availability_windows | date, start/end, timezone, work_mode, buffer_seconds | 本人が明示した利用可能枠。未登録時間は利用不可 |
| plan_items | domain, state, planned_start/end?, due_at?, due_on?, deadline_precision, timezone, priority, duration_seconds, overhead_seconds, effort?, version | stateはscheduled/unscheduled/completed/skipped/cancelled/missed。missedは期限超過で実績なし。priorityは1〜5（1が最高、既定3）。延期は同一項目の予定時刻変更とrevisionで保持。期限は§13の精度規則を適用 |
| plan_dependencies | item_id, prerequisite_id | 同一所有者。自己参照・循環を拒否 |
| plan_actual_links | plan_item_id, record_id, role | 本人が対応付け。既存実績を複製しない。領域別に許される組み合わせを検証 |
| proposals | engine, rule/model_version, state, expires_at, reason, input_versions, operations | stateはproposed/applied/rejected/expired/stale。operationは型付き操作候補 |
| proposal_evidence | proposal_id, entity_type/id, version, evidence_kind | 根拠の出所。必須条件・不明状態・棄却した代替案も示せる |
| action_groups / action_effects | request_key, actor, proposal_id?, state, affected_refs, before/after_versions, reverses_group_id? | 一操作に伴う関連更新をまとめて追跡。再送・取り消しの単位 |
| feedback | proposal_id?, plan_item_id?, outcome, reason? | 採用／修正／却下等。理由は任意で、未回答を推定しない |
| notification_preferences | card_limit, paused, later_quiet_hours? | P0はアプリ内表示。通知の既読と実績は独立 |

P0の提案採用は、前提検証・必要なplan_items生成／更新・action_groupの成功・proposalのapplied化を1トランザクションにする。失敗時は採用済みにしない。期限は`now >= expires_at`で失効。参照行のversionに加え、日別の計画変更カウンター等の入力集合版も比較し、新しい固定予定の追加を見逃さない。

状態が変わった提案はstaleとして409、新しい候補を作る。採用済み計画の前提変更は計画を実績へ変えず、競合を示して再計画候補を作る。複数領域をまとめて再計画する場合も、採用した操作集合を一度に反映する。

P0の実績対応は運動・家事・食事・支払いごとの専用操作を使う。完了ボタンは対象の実績作成または既存実績への紐付けを含む確認操作。睡眠保護枠の終了や支払予定日の到来は実績を生成しない。実績が取り消された場合は関連計画の完了状態も再評価する。

## 9. 領域別の計画と周期

| エンティティ | 主な項目 | 規則 |
|---|---|---|
| activity_plans | plan_item_id, activity_type, location?, alternative_template_ids | 本人の代替候補を使う。計測ログだけで自動完了しない |
| rest_windows | calendar_block_id, origin_constraint_id, date_override? | 本人の希望を計画上で保護。sleep_sessionsとは別 |
| tasks / task_completions | plan_item_id, location?, equipment? / record_id, task_id, completed_at | 完了実績を持ち、延期を完了と区別 |
| routines | kind, timezone, weekday?, interval_days?, active_from, version | kindはfixed_weekday/after_completion。状態依存はP1 |
| routine_occurrences | routine_id, occurrence_key, plan_item_id, completion_record_id?, next_review_on? | 定義と各回を分離。user＋routine＋occurrence_keyを一意にする |
| payment_plans | plan_item_id, expected_amount_minor, currency, effect_kind, account_id?, coverage_state | effect_kindはexpense/transfer。JPY、正の整数。coverage_stateはopen/partial/settled/cancelled |
| payment_matches | payment_plan_id, transaction_id, matched_amount_minor | 同一所有者・通貨・effect_kindを検証。予定と実績を二重計上しない |
| meal_plans | plan_item_id, recipe/template_id?, snapshot, planned_servings | 食べる予定。調理する予定とは別項目で必要なら依存関係を持つ |
| cooking_plans | plan_item_id, recipe_snapshot, expected_yield | 調理実績・原料消費は実行確認時に生成 |

曜日固定のoccurrence_keyは本来の実行予定日と定義版。個別延期でもキーは維持する。ルール編集は未実行の対象回を選んで再生成する操作とし、旧版の未実行回を残したまま重複生成しない。

曜日固定はroutineのtimezoneで次の本来予定日の00:00に、前回のscheduled/unscheduled項目をmissedへ移し、当回をTodayの対象とする。先の回を作る場合も日付単位の一意キーを使い、現在の回として繰り越す未完了は最大1件。延期先は次の本来予定日より前に制限する。今回は不要なら当回をskippedにし、次回の生成日は変えない。未来の計画一覧と、期限超過の履歴はTodayの実行対象と分ける。休止・無効化中の停止と再開時の差分適用は§14を正とする。

完了後N日はroutineのtimezoneでの完了日＋N暦日。初回は本人が基準日を指定する。未完了の回は最大1件。今回は不要の場合は完了日を進めず、次の確認日を指定するか要設定で停止する。完了取り消しで次回候補が影響を受ける場合もaction_groupで整合させる。

支出見込みは同一期間の純支出実績＋open/partialのexpense予定残額とする。予定残額は`max(予定額−照合済み額, 0)`、settled/cancelledなら0。照合を追加したときの既定はpartialで、支払済みは本人がsettledを明示する。実績980円で1,000円の予定を支払済みにする場合は残額20円を残さない。partialなら20円を残す。実績額を超える照合配賦は拒否。1実績を複数予定へ配賦する場合も合計を実績額以下に制限する。支出実績は取引自体を1回だけ集計する。

transfer予定は資金移動の一覧に置き、支出見込みに含めない。対象期間は予定は予定日、実績は§3の発生日で判定し、照合済み予定は元の期間の残額から除く。返金は既存規則に従い、支払予定の復活は本人の明示操作に限定する。

## 10. 食品・日用品・調理・購買

| エンティティ | 主な項目 | 規則 |
|---|---|---|
| products | name, kind, stock_mode, canonical_unit?, package_size? | kindはfood/supply/prepared_food、stock_modeはquantity/level |
| inventory_lots | product_id, storage_location_id?, expiry_date?, expiry_basis?, last_confirmed_at | 期限不明を許容。数量／段階の現在値はイベントから再構成 |
| inventory_events | lot_id, type, delta?, level?, basis, action_group_id, effective_at, recorded_at | quantityはpurchase/consume/discard/adjust/cook_input/cook_output/reversalの差分。levelは状態の観測・訂正 |
| storage_locations | name, capacity_level? | 未計測の容量を空きと断定しない。厳密容量計算は後続 |
| purchases / purchase_items | transaction_id / receipt_line_id?, product_id?, quantity?, unit?, price_minor?, stock_applied_at? | 1支出と購入品を対応。未照合品は在庫へ反映しない |
| shopping_lists / shopping_items | status / product_id?, requested_quantity?, unit?, demand_key, state, purchase_item_id? | 同一需要の未完了項目は1件。購入予定は実績とは別 |
| recipes / recipe_ingredients | version, yield, duration, skill_tags? / product_id, amount, unit | P0は本人の定番。計画・調理時に版と量をスナップショット保存 |
| cooking_batches | record_id, recipe_snapshot, input_event_ids, output_lot_id, produced_servings | 原料消費と調理済み食品生成を同時に確定 |
| meal_consumptions | meal_item_id, lot_id, quantity, unit, inventory_event_id | 摂取は調理済み在庫を消費。購入価格を再度支出にしない |

P0のlevelはfull/half/low/empty/unknownで、食品・日用品に適した日本語ラベルを表示する。段階を数値へ勝手に換算しない。差分を計算できない消費は、本人の残量確認またはunknownへの変更で記録する。残量観測には0差分の確認イベントを許し、根拠と時刻を残す。

quantityの在庫が不足する操作は黙って負にせず、実行事実を保持した候補として確認待ちにする。本人は数量訂正を含めて確定するか、実績だけを確定し在庫への対応は未解決として明示する。未解決在庫は確実な供給量として次の計画に使わない。

料理は原料を使った時点で消費し、摂取時は調理済み食品を消費する。栄養はレシピ・表示等からの推定スナップショットで、配分の根拠を保持する。P1の食事原価と廃棄額は在庫ロットの購入額からの配賦であり、家計簿の新たな支出ではない。価格不明は0円にしない。

支出先行確定と品目後追い確定を分け、`purchase_item_id＋反映用途`の一意制約で在庫増加を1回にする。レシート再解析は既存購入品への修正候補で、確定した在庫履歴を直接上書きしない。

P1のstores / price_observations / cooking_skills、P2のoffers / flyer_sourcesは拡張境界として予約する。価格観測には商品・容量・通貨・税込区分・値引条件・日時・出所を持たせる。推定原価や将来の特売予測を確定価格へ混ぜない。

## 11. 関連更新・取り消し・保管

一操作によるDB内の実績作成、在庫イベント、計画状態、照合、履歴は単一トランザクション。`user＋operation＋idempotency_key`の規則を適用し、同じ実績の照合を再送しても複製しない。stock等の更新対象にはversion検証または排他制御を行う。

取り消しは元のaction_groupへの補償操作として記録し、元イベントを無言で消さない。後続の摂取・在庫修正・支払照合・次回ルーティン等が元操作に依存している場合は409と影響一覧を返す。初期版は本人が後続から順に取り消すか訂正する方式で、依存分を自動的に巻き戻さない。二重取り消しは同じ結果を返す。

調理取り消しは誤記録の訂正であり、実際に調理済みの食品を原材料へ戻す操作ではない。後続依存がない場合、cook_input/cook_outputを対のreversalで打ち消し、原料を元ロットへ戻し、調理済みロットを0食で閉じる。原料の期限とlast_confirmed_atは元値を維持し、訂正の記録時刻だけを新しくする。元ロットが完全削除済みなら409で復元しない。期限が過ぎた元ロットでも期限を延長せず、訂正後のロットは計画の利用可能在庫から除外する。原料に関する後続訂正がある場合も通常の依存競合として扱う。

ごみ箱削除も業務上の寄与を取り除く操作であり、関連効果の取り消しと整合させる。依存が解消されるまで削除を確定しない。完全削除では§7の規則で関連個人情報も消し、残す必要のあるactive記録へ個人内容を含むスナップショットを残さない。影響対象を表示して削除範囲を確定する。

追加した提案・計画・根拠・操作群・在庫・ルーティン・照合も版付きJSONの出力、復元、削除、バックアップの対象。復元時は通知送信・計画実行・外部API更新を起動せず、参照版の再検証後に候補生成を再開する。監査履歴を理由に個人データを永久保存しない。

## 12. 長期目標と資源配分

| エンティティ | 主な項目 | 規則 |
|---|---|---|
| goal_milestones | goal_id, title, success_criteria, due_on?, state | planned/achieved/retired。節目の達成は本人が確認 |
| goal_plan_links | goal_id, milestone_id?, plan_item_id, role | 目標のための行動を対応付ける。関連だけで達成にはしない |
| goal_progress | goal_id, record_id?, metric?, value?, observed_at, basis, note? | 活動量・観測・本人の到達確認を区別。user＋goal＋record＋metricの重複を拒否 |
| resource_intents | goal_id?, resource, direction, amount?, unit?, period?, strength, constraint_ids | resourceはtime/money/effort等。strengthはinformational/soft/hard。計画制約との対応は下記 |
| goal_reviews | goal_id, reviewed_at, decision, reason?, next_review_on? | 継続・変更・休止・廃止・達成の本人判断。理由は任意 |

goals.lifecycle_stateはactive/paused/achieved/retired。目標の到達確認はgoal_reviewsを通して達成状態へ移し、関連タスクの完了率と分ける。再開・到達確認の取り消しにも版とaction_groupを適用する。基準値不明なら増減率を表示しない。

directionだけでは制約を生成しない。resource_intents.strength=informationalはconstraint_idsを空とし、意図の表示だけに使う。空でない場合は無視せず422。soft/hardは本人が対象期間・値・保護枠を確認して、同じstrengthのconstraintsを1件以上作成または選択し、同一操作で紐付ける。紐付けなしのsoft/hardは422。未紐付けのprotectはstrength=informationalの場合のみ許容し、「意図のみ・配置への強制なし」と表示する。resource_intentを持たないgoals.direction=protectも同じ表示とし、制約を生成しない。hardは採用時に必須検証、softは不一致の理由を表示する。目標の休止だけで紐付く制約を削除せず、制約変更は別途影響確認する。

同じ活動を複数目標の根拠にすることは許すが、横断の活動時間は実績IDで重複排除する。目標ごとの数値を足して全体時間にしない。休止は計画の新規生成対象から外すが、既存計画の取り消しや期限延長は影響一覧を本人が確認してから行う。

## 13. 手続きとサブスクリプション

| エンティティ | 主な項目 | 規則 |
|---|---|---|
| procedures | title, destination, state, deadline_id?, guidance_id?, next_check_on? | stateはdraft/preparing/submitted/waiting/action_required/completed/withdrawn。完了・差戻し等は本人確認のイベントで変更 |
| procedure_steps | procedure_id, plan_item_id, kind, required, state | 準備・予約・提出・結果確認等。既存タスクと依存関係を使う |
| procedure_documents | procedure_id, name, required, status, attachment_id?, reference_url? | 必要書類チェック。機微情報の添付は任意。収集済みを提出済みと解釈しない |
| procedure_events | procedure_id, type, occurred_at/on, evidence_ref?, actor, action_group_id | 提出・差戻し・結果確認・取り下げ等。再送は1回、訂正は履歴を保持 |
| deadlines | kind, due_at?, due_on?, precision, timezone, basis, checked_at?, source_ref? | kindは手続き期限／申出期限等。precisionはinstant/date/unknown |
| subscriptions | name, purpose?, provider, service_state, tracking_state, currency, term_version | 契約状態とアプリ管理状態を分離。認証情報を保存しない |
| subscription_terms | subscription_id, version, amount_minor?, billing_interval?, next_charge_on?, renewal_on?, notice_deadline_id?, service_end_on?, auto_renew?, source_ref, checked_at? | 金額・日時・自動更新不明を許容。履歴を上書きせず版を持つ |
| subscription_cycles | subscription_id, cycle_key, terms_version, charge_on?, amount_minor?, currency, payment_plan_id?, state | stateはunconfirmed/scheduled/settled/cancelled。1請求回に最大1支払予定 |
| subscription_events | subscription_id, type, effective_on?, observed_at, evidence_ref?, action_group_id | 申出・確認・終了等を記録。契約先への操作ではない |

期限精度instantはdue_atのみ、dateはdue_onのみ、unknownは両方null。timezoneを必須にし、日付から架空の締切時刻を作らない。日付のみは当日を要確認、翌日を期限超過表示とする。計画エンジンでは、date期限の自動配置は前暦日までを候補にし、当日の配置は受付時刻の確認候補として未配置にする。unknownも期限確認を先行させる。日時期限はその時点までに完了する枠だけを使う。期限表示・配置は法的判断ではなく、確認済み案内に依存する。

proceduresの全書類・全準備タスクが完了してもstateをcompletedにしない。提出イベントでsubmitted、本人の待ち状態確認でwaiting、差戻しイベントでaction_required、本人の結果確認でcompletedへ移る。提出済みからも差戻しを許す。完了訂正は結果確認イベントの補償で前状態へ戻し、関連タスク・証跡にも§11の依存検証を適用する。

service_stateはtrial/active/cancellation_requested/ending/ended/unknown。解約申出でcancellation_requested、受付・終了予定を確認するとending、終了確認でended。日付到来だけでendedにしない。tracking_stateはactive/paused/retiredで、変更してもservice_stateを変えない。アプリ管理の終了は外部契約の終了ではない。

cycle_keyは契約内の安定した請求回ID。user＋subscription＋cycle_keyを一意にし、日付・金額・term_versionを変えても別の請求回を自動生成しない。外部IDがなければ本人が新しい回を作る際にUUIDを付与し、再送では同じキーを使う。P0は本人が確認した次回1回のみ予定化し、一般の定期取引推定はP1に残す。

支払予定化は既存payment_plansへリンクし、実績はF20の照合で登録する。契約の比較用月額（年額÷12等）は表示上の派生値で、financeやpayment_plansへ毎月の支出として保存しない。試用中0円は比較表示可能だが、正の金額を要求するpayment_plansを0円で生成しない。不明な請求額も予定化せず確認候補にする。外貨は参照専用でJPY合計から除外し、除外した契約件数を併記する。

支払予定があるcycle.stateはpayment_plans.coverage_stateを正として導出する。open/partialはscheduled、settledはsettled、cancelledはcancelled。予定がない回はunconfirmedまたは本人が取り消したcancelledのみとし、0円・不明額からsettledを推定しない。照合・訂正・取消・取り消しの補償では、支払予定とcycle表示を同一トランザクションで整合させる。cycle画面の取消は、payment_plan_idを持つ回なら共通の支払予定取消処理を呼び、照合済み実績があれば先に照合を取り消すまで409。支払予定を持たない回はcycle単体をcancelledへ更新し、action_groupと補償による取り消しを適用する。部分支払から全額処理済みを本人が選ぶF20の操作も、この対応に従う。

契約条件変更時は未照合の予定に差分を提示し、本人確認で同じcycleを更新する。既照合の予定・支出を無断で再計算しない。解約申出・管理休止では予定を残す。終了確認時は最終請求と影響する未実績cycleの一覧を示し、本人が選んだ回だけ取り消す。終了後の最終請求が残る場合も扱えるよう、service_stateとcycle.stateを独立させる。

## 14. 鮮度・休止・軽減・再開

| エンティティ | 主な項目 | 規則 |
|---|---|---|
| evidence_checks | entity_type/id, checked_at?, next_check_at/on?, timezone, source_revision?, validity, trigger_revision | validityはcurrent/review_due/unknown。再確認期限は日時か日付の一方のみ。timezoneは設定時に保持 |
| review_cases | subject_type/id, reason_set, state, generation | user＋対象にopen案件を最大1件。期限到来と値変更が重なれば理由を統合 |
| domain_settings | domain, enabled, paused_until?, version | 履歴と外部接続権限から独立。無効化は削除ではない |
| lifecycle_changes | target_type/id, action, effective_from/to?, previous_state, action_group_id | 休止・再開・廃止・頻度変更を記録 |
| capacity_overrides | from_date, through_date, timezone, domain_scope, effort_count_limits?, proposal_limit?, version | 段階別の1日件数上限と1回の提案件数上限（非負整数）。少なくとも一方必須。timezoneは設定時に保持 |
| source_health | source_id, last_attempt_at, last_success_at?, state | stateはavailable/degraded/unavailable/revoked。同期時刻と内容確認時刻を混同しない |

domainの正規値はexercise（運動）、rest（睡眠・休息）、finance（金銭・支払予定）、tasks（タスク・締切）、household（家事・ルーティン）、supplies（日用品・設備）、meals（食事・調理・買い物）、calendar（Calendar・時間配分）、goals（長期目標）、procedures（行政等の手続き・期限付きの用事）、subscriptions（サブスクリプション）の11個。domain_settingsと計画の所属に共通利用する。Today・振り返り・鮮度制御は領域ではない。型付き詳細を共用してもplan_itemの所属は1つとし、サブスク請求はsubscriptions、手続き準備はprocedures、家事のタスクはhouseholdとする。横断提案は変更する全対象の管理状態を検証する。領域を無効化しても他領域の閲覧・手入力や、既存義務の処理を止めない。

evidence_checksは現在の判断の根拠になる在庫・契約条件・手続き案内等へ付ける。確定実績そのものを期限切れにしない。確認時刻または再確認期限がない根拠はunknown。日時期限は到来時、日付期限は対象timezoneの当日00:00からreview_due。source_revisionの変化もreview_dueにする。同じ世代の確認案件を処理しても、根拠確認が更新されなければcurrentにしない。

採用処理ではinput_versionsだけでなく、必要な根拠の鮮度とsource_healthも再検証する。古い・不明な根拠が必須なら409で採用を止め、更新または本人の新しい入力から候補を作り直す。単なる「警告を無視」操作で確認時刻を捏造しない。本人が出所と値を確認して更新した場合はmanualの出所を残す。不要な根拠の不足で全領域の操作を止めない。

目標・ルーティン・管理領域の休止／廃止は任意の候補生成を止める。既存の予定・手続き期限・payment_plansは変更せず、確認一覧に残す。既存予定の見送りや延期は差分を確認して別の操作として適用する。

ルーティンまたは所属領域の休止・無効化中は、occurrence生成と§9の自動missed遷移を停止する。再開時にバックフィルしない。固定曜日で次の本来予定日を過ぎた既存未完了回があれば、missedへの整理と次の該当日からの再開を差分として示し、本人の再開確認と同一操作で適用する。同意前は休止を維持する。次の本来予定日より前の未完了回は再利用する。完了後N日型も既存未完了回を再利用し、なければ現在の候補を最大1件作る。現在の回として扱う未完了は最大1件、休止中の日付の回は作らず、休止に跨るmissedは履歴の休止期間で識別して目標の失敗数には加算しない。固定予定・手続き期限・請求の期限表示は休止中も継続する。

capacity_overridesは当該設定のtimezoneで開始日から終了日を含む期間にだけ適用し、終了翌日の00:00で効果を失う。期間が終わっても既存予定を勝手に戻したり、休止した目標を無断で再開したりしない。今後の提案へ通常の制約を使うだけとする。重なる設定は労力・提案件数の両方について後述の規則ですべて検証する。複数上限が重なるだけでは矛盾とせず、既存予定や必須条件を保持したまま全条件を満たせない場合に競合を表示する。

effort_count_limitsはlight/normal/heavyそれぞれの1日最大件数で、未指定段階は上限なし。本人の通常制約も同じ形式を使い、段階を数値換算して合計しない。対象日の既存予定（完了済みを含む、取消・見送りを除く）と候補をIDで重複排除し、当該上限設定のtimezoneで予定開始日へ帰属させ、1項目1件として数える。対象日にいずれかの段階上限がありeffort不明なら、自動配置せず本人確認へ回す。既存予定が上限超過なら自動削除せず競合を示す。重なる設定は各設定の対象・timezoneで別々に検証してすべて満たす必要がある。domain_scopeは上記11個の正規domainの空でない集合とし、全領域は11個すべてを指定する。proposal_limitはその集合について生成1回の任意候補数を制限するが、必須の確認案件を隠さない。これは通知表示上限notification_preferences.card_limitとは別設定で、F26とL02の通知量検証は後者を指す。

再開時は未処理期限・未照合請求・鮮度不明の根拠をまとめて提示し、任意の計画は本人が選ぶ。期間付き休止は終了日に再開確認案件を出す方式で、自動再開しない。管理領域無効化でも過去履歴は閲覧・持ち出し・削除可能。外部接続解除は別操作で、P1で認可取消と回復を実装する。

§12〜14の目標・手続き資料・契約条件・確認履歴・制御設定も所有者検証、版、操作キー、関連取り消し、JSON出力／復元、削除の対象。復元時は休止・無効状態を維持し、期限や契約終了の外部操作を起動しない。参照元を完全削除する際は、関連提案等の個人内容も§11の規則で処理する。
