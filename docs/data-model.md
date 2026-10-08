# データ設計

状態：段階別の論理設計案。実行可能なDDLではない。機能の大枠は[機能要件](requirements.md)、F/N番号の契約は[実装要件](implementation-requirements.md)。§1〜7はP0全体の記録・取り込み・保護規則で、M0ではメモ・タスク等の対象データに必要な部分だけ実装する。§8はM0、§9はM1、§10〜11はP0への拡張、§12はM0からP1への観測・操作の境界。M0から全表を生成しない。保存規則は本書、日常の例はdomain-workflows.mdを正とする。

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

会話を含めた観測・解釈と現在状態の関係は§12。上図の本人確認はP0までの取り込みを示し、P1の限定的な事前許可は構成と連携§11に従う。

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
| meals | record_id, consumed_at, timezone, meal_type, preparation_source, serving_context, note? | 調達方法と食べ方は§9。朝／昼／夕／間食／その他 |
| meal_items | meal_id, name, quantity?, unit?, energy_kcal?, protein_g?, fat_g?, carbohydrate_g?, nutrition_basis, nutrition_source?, food_groups?, vegetable_g? | タグと野菜量も任意、未知はnull。栄養は任意。nutrition_basisはunknown / label / database / estimate |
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

再送でも先に現在の認証・所有者・操作権限を検証する。その後、同じ操作キーで確定済みの同内容なら元の結果を返し、再度の版更新や実績作成はしない。初回の期待版が更新前の値でも、確定済み再送は版競合にしない。同じキーで異なる内容は409。新しい実行だけ期待版を検証する。サーバー確定後に応答が失われた場合は、クライアントで保存を確認できない状態として入力を保持し、同じキーで結果を確認する。

同内容の比較は、検証済みCommandの操作名・スキーマ版・対象ID・型付き引数・期待版を含む正規化表現のダイジェストで行う。操作キー自体、認証トークン、通信request_id、サーバー受信時刻は含めない。クライアントから受ける日時／timezoneは操作の引数なら含める。キー順は固定し、スキーマ上同義の省略値だけを同一表現へ写す。原文の空白・改行・Unicodeは保存どおり比較し、NFKCやtrimで別の原文を同一視しない。具体的な直列化方式と省略値の一覧はP01-Fの機械可読契約に固定する。再送は元の期待版を含む同じ要求を使うため、ダイジェスト一致の後に現在版を再検証しなければよい。期待版を変えた要求は同内容の再送ではない。

## 7. 削除・出力・復元

提案する保存方針：通常削除は30日間のごみ箱。即時の完全削除も用意する。完全削除では関連する原本・候補・版履歴・集計を削除する。ただし他のactive記録が参照する同一原本は残し、確認画面で伝える。処理中ジョブを無効化し、削除後に結果が返っても保存しない。

再同期による復活を防ぐため、通常削除・個別完全削除後には最小限の入力元キーのハッシュと削除状態を保持する案とする。この保持も本人に明示する。「全データ削除」ではこれも消し、接続を解除する。再接続・再取り込みで復活し得ることを表示する。

既存バックアップ内の値は別の保存期限まで残り得る。運用開始条件としてバックアップ残存を最大30日に収める構成を選び、選定先が対応できなければ保持方針を再決定する。復元時にはバックアップ後の削除台帳を再適用してから利用を再開する。台帳はバックアップと別に保全する。

CSVは閲覧・他ツール利用向け。完全復元は`schema_version`付きJSON＋添付＋manifest（件数・SHA-256）を使う。日時、単位、出所、関連ID、修正版、候補状態も含む。秘密鍵・アクセストークンは含めない。別環境への復元では所有者IDを認証済み本人に写像し、他人の所有者IDを信用しない。

## 8. M0：Capture・Today・予定

| エンティティ | 必要な情報 | 契約 |
|---|---|---|
| inbox_items | raw_text, source, captured_at, observed_at?, status, version | sourceは入力経路（アプリ内／アプリ外等）、captured_atはサーバー受信時刻。observed_atは対象を観測した時刻で、不明ならnull。statusはopen/organized/archived。M0はテキスト、添付はM1。分類なしで保存 |
| inbox_links | inbox_id, target_type/id | 整理先への同一リンクは1件。原文は保持 |
| plan_items | title, domain, state, intended_on?, planned_start/end?, due_on/at?, timezone, duration_seconds?, overhead_seconds?, priority, version | stateはunscheduled/scheduled/completed/skipped/cancelled/missed。skippedは今回の見送り／不要、cancelledは項目自体の取消。タイトルだけなら時刻未配置 |
| task_completions | plan_item_id, record_id, completed_at | 完了と計画の更新は同じ操作。実績の共通親recordsへ接続。同一plan_itemの有効な完了実績は最大1件。訂正済み履歴と有効な実績を区別し、DB制約でも二重作成を拒否 |
| routines / occurrences | rule, timezone, active, anchor_on / routine_id, occurrence_key, plan_item_id | 曜日固定と完了後N日。定義と今回を分け、同じ回の生成を一意にする。ruleの種類は使用回数・状態・出来事を後から足せる形にし、M0はこの2種だけ |
| calendar_blocks | start/end, timezone, kind, fixed | 固定予定・保護枠。睡眠等の実績ではない |
| weekly_templates | timezone, version, weekdays | 曜日ごとのwork_modeと任意の利用可能枠。予備時間は各枠の末尾から差し引く秒数（未指定0）、行動の準備時間とは別 |
| day_overrides | local_date, timezone, work_mode, windows, template_version | 同日・本人に1件。空windowsは明示的な枠なし |
| proposals | input_versions, expires_at, operations, reasons, state | 候補は計画・実績を変えない。手動操作に提案生成は必須でない |
| action_groups | operation_key, affected_refs, versions, reversal_of? | 同一操作の二重適用防止、更新のまとまり |
| capture_credentials | label, scope, secret_hash, created_at, last_used_at?, revoked_at? | scopeはinbox_appendのみ。読取・整理・削除は不可。値はハッシュで保存し、本人が一覧・失効できる |
| notification_settings / notification_deliveries | channel, enabled, send_time, timezone, content_level / notification_day_id, local_date, timezone_snapshot, count_local_date, count_timezone, channel, state, item_count, count_breakdown, sent_at? | content_levelは既定count_only、titlesは本人が選ぶ。stateはpending/sent/failed/skipped_empty。送信枠はuser＋notification_day_idで1件、channelは一意キーに含めない。count_breakdownは今日／期限超過／持ち越し／未整理の件数で、item_countはその合計 |

Captureは空でない原文だけの入力で成立し、sourceとcaptured_atはサーバーで付ける。observed_atは任意で、本文から時刻を自動補完しない。タスク化はinboxの版・操作キーを検証し、タスク・リンク・organizedへの変更を1トランザクションで行う。既存対象へのリンクでも所有者を確認する。誤った整理はリンクを外してopenへ戻せるが、対象の削除・取り消しは影響を確認する別操作。元メモの訂正は整理先を無断更新しない。全文保存はユーザーの保存操作が成功した場合のみで、通信断を保存済みと表示しない。

アプリ外のCaptureは追加専用の資格情報で原文と操作キーだけを受け、同じ操作キーの再送は1件にする。資格情報が失効・不正なら保存せず、保存済みと表示しない。

朝の一覧は通知を有効にした本人について、送信時点のTodayと同じ条件で以下を数える。タスクはstateがunscheduled/scheduledのものだけを対象にし、completed/skipped/cancelled/missed、削除済み項目と固定予定は数えない。休止中のルーティン・領域の任意行動は休止前に作った回も除くが、既存の期限付き項目は対象に残す。日付判定は本人の表示timezoneに揃え、日時は変換し、日付だけの指定はその暦日のまま扱う。

| 区分 | 対象 |
|---|---|
| 期限超過 | 期限日時を過ぎた、または日付期限の翌日以降の未完了項目 |
| 今日 | 期限超過でなく、行動日が今日（ルーティンも延期後の行動日で判定）、または当日期限の項目 |
| 持ち越し確認 | 上の2区分に入らず、行動日が過去の未完了項目。期限なしでも対象 |
| 未整理メモ | status=openのinbox_items。原文の期限らしい表現を解釈せず、メモの件数として扱う |

タスクは上から最初に該当した区分だけへ入れ、IDで重複排除する。日付なしの未完了は全未完了一覧で見られるが、朝の通知では数えない。タスク化済みメモはorganizedなので未整理には数えない。リンクを解除してopenへ戻したメモと、別に残したタスクは別の確認対象とする。4区分が全て0ならskipped_emptyとして送らない。未整理だけでも「未整理メモ1件」と通知し、通知からTodayの要確認を経てInboxへ進める。原文は既定の通知に含めない。

sentかskipped_emptyになった日は再送しない。pendingは送信処理中を指し、結果不明で残ったpendingは二重送信を避けて自動では再送しない。送信前の失敗が確認できたfailedだけ、同じ日のうちに再試行する。再試行時も件数を取り直し、0ならskipped_emptyとする。日付が変わったら新しい日の記録を作る。failed／結果不明はアプリ内に表示し、通知の成否で確認済み・完了へ変えない。sentは選定経路で確認できた送信成功であり、端末到達や本人の閲覧を保証しない。M00でその判定根拠を決める。

notification_day_idはサーバーが割り当てる朝の送信枠の識別子で、生成時のtimezoneと現地日の開始・終了時点を固定する。経路・送信時刻・timezoneの設定変更で現在の枠を作り直さない。新しいtimezoneによる枠は現在の枠の終了後から適用し、枠同士を重ねず、過去の送信時刻への追い付き送信はしない。設定画面に反映開始を示す。送信直前に有効設定と送信枠を原子的に確認してpendingを取得した処理だけが外部送信を始める。無効化はこの取得より前なら送信を止め、取得後なら既に開始した送信を撤回したとは表示しない。pendingの処理が落ちた場合も、外部送信がなかったと確認できなければ自動で再取得・再送しない。

timezone_snapshotは送信枠の境界と送信時刻にだけ使い、件数の帰属日には使わない。表示timezoneの変更はTodayへ即時反映し、送信時の4区分もその時点の表示timezoneで共通Queryから取得する。送信枠の切替が翌周期でも、同じ時点・同じ表示timezoneのTodayと通知は同じ件数になる。既に送った通知は過去の送信時点の件数として扱い、再送して更新しない。

切替時には送信枠のlocal_dateと件数のcount_local_dateが異なる場合がある。件数には送信時のcount_timezoneとcount_local_dateを保存し、通知履歴の「今日」がどの日を指すかを表示する。送信枠の日付を件数の対象日と誤表示しない。

capture_credentialsは出力・復元に含めず、復元後は本人が再発行する。notification_deliveriesは復元する。バックアップに当日の記録がなくても、復元した日は朝の一覧を送らない（I11）。

Todayは上記の今日の項目、固定予定、期限と確認案件を表示する。要確認には期限超過・持ち越し確認・未整理メモを置き、全未完了一覧への入口から日付未設定の項目にも到達できる。行動日はintended_on、未指定ならplanned_startを本人の表示timezoneで日付にした値、両方なければ未設定とする。時刻付き予定へintended_onも指定する場合は同じ日付であることを検証する。ルーティンの今回の行動日は延期を反映した日で、occurrence_keyの本来の日とは分ける。

過去日の未完了は行動日を自動更新せず、持ち越しとして本人の実行／延期／見送りを待つ。期限・予定時刻未設定のタスクも手動で今日に置ける。未配置は日程の失敗ではない。期限は日時／日付／なし／不明を分ける。日付のみは時刻を補わず、当日要確認・翌日超過表示。必須期限のある自動配置は日時が既知ならそこまで、日付のみなら前日までを候補とし、当日実行は本人が確認する。ルーティンの休止・自動missedは後述の専用規則を先に適用し、持ち越し表示を理由に過去の回を復活させない。

利用可能枠の優先順位は同日のday_override、対応曜日のtemplate、未設定の順。上書きはその日全体を置換しテンプレートと加算しない。未設定／明示的空枠なら自動配置なし。日を跨ぐ枠は日別に分割して入力する。まず各枠の末尾から予備時間を差し引き、その範囲から固定予定・保護枠・採用済みの時刻付き未完了plan_itemsの占有時間を除いて、既知の所要時間と準備時間が収まるものを配置する。予備時間が枠長以上なら配置可能時間は0。夏時間で一意でない時刻は確認する。変更は新しい提案の根拠を更新するだけで、採用済み予定を無断で移動しない。

planned_start/endは行動本体の区間、overhead_secondsは直前に必要な準備時間とし、占有区間は[planned_start−overhead_seconds, planned_end)。境界が接するだけなら重複ではない。準備時間が不明なら自動配置を止めて確認し、不要と本人が確認した場合だけ0を使う。採用済み予定の準備時間が不明な枠も重複なしと断定して自動配置しない。同じ候補内で置いた項目も順次占有へ加える。再配置する対象だけは元の区間を計算から外せるが、移動前後の差分を採用対象とし、他の採用済み予定は占有のままにする。採用時には現時点の占有集合を再検証し、候補作成後の予定追加や、同じ枠への同時採用でも重複を確定させない。

曜日固定の延期先は次の本来予定日より前に限る。それ以後へ回すなら今回を見送るか、単発タスクへ切り出す。曜日固定は次の本来予定日に古い未完了をmissedとして履歴へ移し、新しい現在回を最大1件にする。完了後N日型は未完了を1件に保ち、完了日から次回を決める。「不要」は完了日を進めず、次の確認日を選ぶか休止する。休止中は生成と自動missed遷移を止める。再開時は固定曜日の古い回の整理を差分確認し、現在以降から開始する。完了後N日は既存未完了を再利用。休止分の回を作らず、整理でmissedとなったものを達成失敗の点数にしない。

提案採用時に対象と入力集合の版、必須制約、期限を再検証する。期限切れ・状態変更は409で再確認。本人による明示更新、実績作成、照合は操作キーと所有者・版を検証し原子的に行う。M0の取り消しは後続依存がないものを補償し、依存があれば影響を示して拒否する。汎用の履歴巻き戻しエンジンは作らない。

## 9. M1：食生活と商品単位の在庫

| エンティティ | 必要な情報 | 契約 |
|---|---|---|
| products / inventory_balances | 商品名、mode、unit / quantityまたはlevel、confirmed_at、nearest_expiry_on?、expiry_basis、version | 1商品1現在値。modeはquantity/level、levelはenough/low/none/unknown。保管場所は任意 |
| inventory_events | product_id, action_group_id, kind, before/after, basis | 購入・調理・摂取・廃棄・訂正の簡単な履歴。購入ロット表は作らない |
| replenishment_rules | product_id, reorder_point?, target_quantity? | 数量型の任意設定。同一単位、targetは補充点以上 |
| meal_templates / template_ingredients | items, preparation_seconds?, yield_servings?, cost?, storage_note? / product_id, quantity?, unit? | 定番と必要食材。未知量を0にしない |
| meal_intents | weekday/work_modeまたはdate、meal_type、choice、servings | choiceは弁当／自宅／外食／欠食／不明。日別意向が優先 |
| meal_plans / cooking_plans | plan_item_id、template_snapshot、servings、需要とのリンク | 食べる予定と作る予定。採用後の版を保存 |
| shopping_items | product_id、period_start/end、suggested_quantity?、basis、state | 同商品・需要期間でopen最大1件。本人訂正量は再生成で上書きしない |
| tradeoff_rules | context, baseline_template_id, min_saved_seconds, max_extra_minor, currency, priority, enabled | 本人が選んだ単純な許容条件。M1はJPY、非負値、同数食の比較 |

preparation_sourceはhome_cooked/restaurant/prepared_purchase/mixed/unknown、serving_contextはpacked/at_home/eat_out/other/unknown。自炊弁当はhome_cooked＋packed。調達方法を示す項目を、出所sourcesとは区別する。食品群food_groupsはvegetable/fish/meat/soy等の任意集合。nullは未確認、確認済み空集合は該当なし。野菜量は当該品目の摂取分gが分かる場合だけ記録する。

週次の魚等の頻度は、そのタグを持つ品目がある食事数を食事IDで数え、同じ食事の魚2品を2食にしない。確認済みタグの食事数／全記録食事数と、記録した日数を併記する。野菜量・栄養も判明分だけ合計。完全な摂取量・医学的不足とは呼ばない。

期限表示は本人が選ぶ注意日数以内の既知期限を対象にし、未設定なら期限一覧だけを出す。同一商品に複数期限が混在する場合の最も近い期限は注意用の代表値で、その数量を特定できない。新しい購入日で古い期限を延長せず、近い分を使い切ったら本人が再確認する。期限不明・当日・超過の商品は自動献立の利用可能在庫へ算入せず確認候補とする。ロット・元ロット復元・ロット別原価はP1で必要性を再検討する。

数量型の補充計算は本人が選ぶ需要期間内の採用済み・未完了食事計画を対象にする。Q=現在の確認済み在庫、D=同一単位の必要量の合計、R=補充点、S=常備目標。必要量は同じ需要IDを二重に数えず、出来高のある調理予定は食事と原料を重複展開しない。補充目標Tは需要期間後の見込み在庫Q−DがR以下ならS、それ以外は0、規則未設定なら0。候補量=max(0,max(D,T)-Q)。例：D=5、R=2、S=6なら、Q=2で4個、Q=3で3個（どちらも期間後1個）。Q=7（Q−D=R）とQ=8（T=0）はどちらも0個。今の在庫Qだけで判定すると、Q=3で補充が働かず期間後0個になり、在庫が多いほど品切れに近づくため使わない。Sは購入直後に持つ量の目標で、Dを満たした後にS個を残す式ではない。

買い物候補はこの必要総量で同じopen項目を更新し、既存の買い物予定を実在庫に足さない。本人が数量を変えていたら差分だけ表示する。Qや必要量が不明・単位不一致なら数値を出さず確認候補。食事需要が未設定ならD=0（需要計画なし）として補充規則だけ使用し、実際の食事が不要と断定しない。段階型はlow/noneで補充候補、量は本人指定。候補取消と購入確定を分離する。

調理・摂取では既知の数量だけを増減する。曖昧な残量は確認待ちにし、原料が量不明でも本人が調理実績と出来高を確認して記録できる。購入→在庫、調理→原料／出来高、摂取→食事／調理済み減を各一操作で更新する。後続変更がなければ保存したbefore値への補償訂正、後続があれば過去の一括取り消しを拒否し、現在の残量訂正と必要な実績訂正を案内する。実際に調理した料理を原材料へ戻す操作とは区別する。訂正でも期限・確認時刻を勝手に新しくしない。

献立候補はdomain-workflowsの順序を使う。最近N日の判定は同じ定番IDへリンクした確定食事のみを使い、リンクなしの食事から「食べていない」と断定しない。履歴不足は「記録上の重複なし」と表示する。作り置きは既知の出来高、同数の需要、本人確認済みの保管・食べ切り日程がある場合のみ候補化する。余剰が出る場合は自動採用しない。

許容規則は比較する基準案と代替案の食数・通貨・費用対象が一致し、準備込み時間と費用の根拠が既知の場合だけ適用する。差額<=許容額かつ短縮>=必要秒数なら推薦対象。複数規則は本人の優先順で最初に成立したものを使い、同順位はID順。必須条件で除外された候補は復活させない。推薦対象を通常の献立順より先に表示し、適用した規則ID・版と差額／短縮を根拠へ残す。確認前に買い物・支出・計画を変更しない。

## 10. P0：金銭・目標・手続き・契約

| エンティティ | 必要な情報と境界 |
|---|---|
| payment_plans / payment_matches | 予定額、JPY、expense/transfer、open/partial/settled/cancelled。実績額を超えて配賦しない |
| goals / milestones / goal_plan_links | 到達条件、期間任意、増減・維持・保護の方向、active/paused/achieved/retired。活動量と本人の到達確認を分離 |
| constraints | 対象・値・期間、hard/soft。意図のみの目標は制約を生成せず、本人が値を確認して紐付けた時に検証 |
| procedures / steps / events | 案内元・確認日、必要書類、次回確認、draft/preparing/submitted/waiting/action_required/completed/withdrawn。相手先の状態（既定unknown）は内部の状態と別に持つ |
| plan_dependencies | item_id、prerequisite_id。同一所有者、自己参照・循環を拒否 |
| deadlines | 日時または日付、timezone、根拠、確認日。不明を無期限と同一視しない |
| subscriptions / terms / cycles / events | 契約状態と管理状態を分離。次回請求・更新・申出期限・終了日、料金・通貨・条件の版 |
| meal_expense_links | meal_id、transaction_id。自動で全支出を食事原価に割り当てない |

支出見込み=同期間の純支出実績＋未実績expense予定残額。partialはmax(予定額−照合額,0)、settled/cancelledは0。1,000円予定へ980円を照合し本人がsettledを選べば残額0、partialなら20。振替予定は資金移動として別表示。予定日と実績日で各期間へ帰属させる。

実装範囲の注記（#8作業ブランチ）：現在の状態は充当額から導出し、1,000円予定への980円充当は一部支払・残額20円のまま。上記の本人による不足額付きsettled指定は後続能力で、今回の照合には含めない。予定取消は別の本人操作であり、1,000円支払済みとは扱わず、20円の実績や充当を合成しない。詳細は[支払照合の実装記録](payment-matching.md)。

食費は取引内訳の分類（外食・自炊食材・便利食品・未分類等）から集計する。食事の調達方法を支出分類へ無条件に変換しない。食事と支出の一括入力は金額・日付・分類を本人が確認し、両方を同一操作で保存する。既存支出を選べばリンクだけ作り、支出を複製しない。金額不明なら食事だけを保存し、未照合表示から後でつなげる。複数食事へリンクした支出を横断合計で繰り返し加算しない。1食原価の按分はP1。

手続きは全準備の完了でもcompletedにせず、本人の提出・差戻し・結果確認イベントで進める。提出済みでも相手先の状態は本人が確認するまでunknownのままにする。添付は任意・非公開。完了取り消しも関連状態を確認し、証跡を黙って消さない。

前提関係はP0で手続きの準備手順と同時に追加し、一般のタスクにも使う。M0のタスクは前提を持たない。実行可能・待ちは保存する状態にせず、前提の完了状況から表示する。

定期の支払（サブスクを含む）の契約状態はtrial/active/cancellation_requested/ending/ended/unknown、管理状態はactive/paused/retired。日付だけで終了確認にしない。cycle_keyは安定した請求回IDとし、再送や料金訂正で同じ回の支払予定を増やさない。P0は本人が確認したJPYの次回1請求を予定化。0円・料金不明・外貨は参照のみで予定化せず、外貨はJPY合計から除外する。サブスクに限らず家賃・光熱費・通信・保険・税等の定期の支払を同じ構造で扱い、種類（kind）と額が毎回変わるか（variable）を持つ。領域キーsubscriptionsと保存形式は変えない。額が変わる支払は明細を本人が確認するまで不明とし、請求の存在だけを確認した回は額未確定の未解決事項として残して次の回へ進めない。直近に確認した額は参考表示に限り、予定・実績・見込みに混ぜない。

cycleの支払状態はリンクした支払予定を正とし、partialも未完了として扱う。予定のない回は未確認／取消のみ。申出や管理休止で請求を消さず、終了確認時も最終請求を残せる。年額÷12は比較値で実績にしない。支払予定がある回の取消は共通取消処理、ない回はcycleのみ。照合済みなら先に照合を訂正する。

## 11. 共通の管理・鮮度・軽減

domainの正規値はexercise（運動）、rest（睡眠・休息）、health（体重・歩数・体調等）、finance、tasks、household、supplies、meals、calendar、goals、procedures、subscriptionsの12個。InboxとTodayは横断の入口で独立領域に数えない。plan_itemの所属は1つで、定期の支払（サブスク・家賃・光熱費等）の請求はsubscriptions、手続き準備はprocedures等とする。M0で全領域設定を要求しない。healthを無効にしても運動・休息の予定は維持する。

管理設定は有効／休止とその期間を持つ。無効化しても過去の閲覧・訂正・削除や既存義務の確認は可能。再開を本人が選び、過去の任意行動を一括生成しない。外部接続解除と契約解約は別操作。

現在の判断に使う値には出所・確認日、必要に応じ再確認期限を持つ。期限未設定は「自動的な鮮度判定なし」で、確認待ちを全件自動生成しない。不明量・根拠変更・本人設定の再確認期限切れは、依存する提案を確認待ちにする。採用直前にも版と必要根拠を確認するが、古い根拠のない独立した手入力は使える。同じ対象の確認案件は1件へ集約する。同期成功は内容の本人確認と別で、過去の確定実績を期限切れにしない。

P0の軽減モードは本人のtimezone、開始／終了日、1日あたり任意候補の最大件数を持ち、同時に1設定だけ有効とする。変更は置き換え差分を本人が確認する。終了翌日の00:00で通常の提案数へ戻すが、休止した領域や既存予定を自動で戻さない。通知表示の上限は別設定。多領域・多timezone・労力段階別の重複制約はP1へ延期する。

§8〜11のメモ・設定・履歴・関連も§7の削除・出力・復元に含める（capture_credentialsは§8のとおり出力・復元しない）。共有する原文を削除する場合は残る参照への影響を示す。現在値を訂正するために必要な履歴でも永久保存の理由にしない。

## 12. 観測から現在状態への境界

下表は意味の対応であり、M0に新たな汎用テーブル群を要求しない。

A0はM0の対象だけで観測・候補・本人確認・訂正の境界を使う。新たな汎用State表や全領域のデータ設計を前提にせず、P1の自動適用と他領域への拡張は分ける。

| 概念 | 既存の保存先と拡張段階 | 意味 |
|---|---|---|
| Observation（観測） | M0のinbox_items、A0の保存対象のタスク会話、P0の原本・入力元、P1の他領域の会話入力 | 原文、source、観測時刻（不明可）、受信時刻を区別。保存だけでは状態を変えない |
| Interpretation / Claim（解釈候補） | A0のタスク会話からの型付き候補、P0のimport_candidates、P1の他領域の会話候補 | 観測参照と版、解釈器の版、候補値、必要なら確からしさとその尺度。モデルの自信を本人確認へ置き換えない |
| State（現在採用している状態） | 在庫・勤務形態・契約等の型付き領域モデル | 現在値と版、根拠参照、観測時刻、本人確認時刻を必要な項目に保持。自動適用時刻を本人確認時刻にしない |
| Intent / Constraint | preferences、goals、constraints等 | 本人の希望と必須条件。観測から勝手に義務を生成しない |
| Proposal / Plan / Actual | proposals、plan_items、領域別の確定実績 | 候補、採用した予定、実際に起きたこと。相互の参照は同一性を意味しない |

unknownは値が不明、staleは既存値の根拠が現在の判断に古いこと。鮮度は確認時刻・再確認期限・根拠の版から§11に従って判定し、期限なしは鮮度判定なしとする。確からしさは使える場合だけ出所と尺度を添え、数値がない場合はnullとする。原文を後で構造化しても元の観測との対応を残し、訂正前の解釈が現在値に見えないよう採用・置換関係を追えるようにする。

A0から操作候補と実行履歴は既存のproposals・action_groups・版履歴を拡張する。操作名とスキーマ版、型付き引数、観測／候補参照と候補版、対象と根拠の期待版、操作キー、実行主体、本人が確認した候補版と確認時刻、適用結果、訂正元／Undo元を追えるようにする。P1で承認方式と自動適用ポリシー版を追加し、自動適用は「本人確認済み」と記録しない。同じ候補の再解釈で操作キーを変えて二重適用しない。内容を変えた再解釈は新しい候補として既適用操作との訂正・置換を明示する。

A0の候補は安定したcandidate_idを持ち、適用したaction_groupとの対応をDBで一意にする。適用後の同内容の再解釈はそのcandidate_idへ戻し、新しいIDで同じ適用を迂回しない。変更した内容を別候補にする場合は訂正／置換元を必須にする。異なる操作キーで同じ候補を同時採用しても適用は一度だけとし、一意制約とトランザクションで検証する。

A0の外部送信同意は本人ごとの版付き設定として保存し、提供者、許可する目的・領域・項目、保持／非学習条件の参照、発効時刻、失効時刻を持つ。Context・候補・適用履歴は使用した同意版を参照する。送信前と候補適用直前に現在の有効版を検証し、変更・失効していれば旧候補を適用しない。必要なら現在の条件で候補を作り直して本人確認を得る。手動のM0操作はこの同意に依存させない。同意記録と参照関係も本節の出力・削除・復元対象とし、復元後の外部送信は本人の再有効化まで停止する。

correct / adjust / undo / reconcileは領域の正式な操作とし、関連する現在値・実績・履歴を一括更新する。後続変更があるUndoは§8〜9の拒否と訂正経路を使い、DBの手修正や過去版の無条件復元を通常操作にしない。P1で自動適用を許す操作は、適用直後のUndoが可能であることを検証する。

本節で追加する観測・候補・承認履歴・派生Contextも§7の所有権、削除、出力、復元の対象。秘密情報は出力しない。復元した自動適用ポリシーは無効状態とし、本人の再有効化まで実行しない。復元やスキーマ移行で候補を再実行しない。
