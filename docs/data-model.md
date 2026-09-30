# データ設計

状態：実装前の論理設計。テーブル名と型は契約案で、実行可能なDDLではない。領域ごとの正規化テーブルを主とし、外部サービス固有の未加工データだけJSONとして保持する。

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
