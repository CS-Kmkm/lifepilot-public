# 睡眠と任意の健康計測

#84/#93の専門記録を共通Activityと接続する。睡眠は`sleep_observations`、健康計測は`health_measurements`に型付きで保存する。汎用JSONや自由な属性・値の表へ押し込まない。これは運動・食事・全健康機能の完成を意味しない。

## 睡眠量と就床区間

`sleep.create`は`operation_key,sleep_date,timezone,sleep_minutes,quality,note,bed`を受け付ける。`sleep_minutes`は0〜1440分または不明null、`quality`は任意の主観的な1〜5または未記録null、`bed`は共通の時差付き区間またはnull。量・質・区間の少なくとも一つを記録する。既知の0分と不明を区別し、質の空欄を低評価にしない。

睡眠日は起床日の暦日として扱う。就床区間を付けるときは終了の現地日付と`sleep_date`、区間のタイムゾーンと`timezone`が一致する必要がある。区間は既存Activityの範囲・分単位・DST/時差の検証を使う。

23時〜翌7時の就床は480分の`bed_interval` Activityを一つ作り、睡眠量420分は専門の観測として別に保持する。420分のActivityを追加せず、時間管理へ900分と二重計上しない。区間が分からなければ睡眠量だけでも保存できる。睡眠量は就床時間から推定しない。

`sleep.correct`は同じ全内容に`sleep_id,expected_revisions`を追加する。訂正時の`bed:{kind:"keep"}`は既存の関連・状態・時刻をそのまま保持する。この指定で睡眠日・タイムゾーンを変更することはできない。`bed:null`は区間の明示的な取り外しで、旧Activityは取消履歴として残る。同じ区間を送っただけではActivityの版・名前・追加領域を変更せず、取消済みの区間を復活させない。区間を変える場合も既存の名前と領域を引き継ぐ。`sleep.cancel`は`operation_key,sleep_id,expected_revisions`を受け取り、睡眠と付属する有効な就床Activityを一括で取り消す。すでに共通画面で取消済みの就床も詳細に状態付きで残し、専門の睡眠量を自動的に消さない。

全Commandは共通のownerトランザクションと一つの操作結果を使う。就床Activityの作成・訂正・取消はトランザクション内部の共通関数を利用し、別トランザクションや二重の操作キーを作らない。訂正・取消には専門レコードと現在の就床Activityの全refsが必要。どちらかの版が古ければ全体を拒否する。DBの遅延制約でも、共通画面からの変更で就床の型・sleep領域・起床日・タイムゾーンが壊れることを防ぐ。

取消済みの就床に対して別の区間を明示すると、新しいActivityを作って関連先を置き換える。古いActivityは活動の取消履歴に残る。同じ区間の再送と区別する。元から就床の関連がない場合のkeepは、その「関連なし」を保持する指定であり、睡眠量または質が必要である。

## 健康計測

`health.measurement.create`は`operation_key,measured_on,measured_at,timezone,metric,value,unit,method,source_label,note`。`measured_at`は分単位の時差付き日時またはnull。日時があるときは計測日の現地日付と一致させる。日付だけの記録も可能。

| metric | unit | 値 |
| --- | --- | --- |
| body_weight | kg | 0より大きく1000以下、小数3桁以内 |
| body_temperature | celsius | 0より大きく100以下、小数3桁以内 |
| resting_heart_rate | bpm | 1〜500の整数 |
| condition | score_1_5 | 任意の主観的な1〜5の整数 |

これは入力可能範囲であり、健康・疾病の判定基準ではない。小数桁超過を丸めて保存せず拒否する。DBでも小数3桁への一致を制約で検査し、直接SQLを使った書込みでも丸めて受理しない。違う単位や指標を合算しない。methodはmanual/file/synthetic/deviceの記録上の出所であり、deviceという値が機器との実接続を意味しない。source_labelは任意200文字、noteは任意2000文字。SourceItemとの根拠関係は共通registryの`source_item_id`で保持し、ラベルだけから原本を捏造しない。

`health.measurement.correct`は作成内容に`measurement_id,expected_revisions`、`.cancel`は`operation_key,measurement_id,expected_revisions`。訂正ではmethod・source_label・note・measured_atを省略できず、暗黙の既定値で取得方法・根拠ラベル・日時を消さない。睡眠の訂正もnoteの明示指定が必要。値だけの訂正では元の取得方法と根拠ラベルを明示して引き継ぐ。訂正は同じID・根拠参照を保持し、取消後も詳細と履歴を読める。

## Query・一覧・集計

`getSleep/getMeasurement`の型は`src/contracts/lp2-health.ts`を正本とし、専門値、状態、revision、certainty、source_item_id、変更に必要な全refsを返す。就床詳細は共通Activityの現在の値・状態を読むため、時間の第二の正本を持たない。

`listSleep/listMeasurements`は必須`from,to,tz`、任意`status=active|cancelled|all`（既定active）、`limit=1〜100`（既定30）、`cursor`。計測のみ任意`metric`。期間は両端を含む366日以内で、睡眠日・計測日は記録した固定日付で絞る。表示タイムゾーンによって日付を移し替えない。未知条件、壊れた日付、違う条件のcursorを拒否する。

一覧は日付・IDの降順keyset方式で、`items,total,has_more,next_cursor`を返す。totalとsummaryは表示上限前の全一致対象で計算する。睡眠summaryは有効かつuser_confirmedの睡眠量合計・量不明件数・質の既知/不明件数を分ける。就床は同じ対象の有効かつuser_confirmedなActivityの区間和集合を数え、睡眠量へ加算しない。対象の就床がない/集計外の件数も示す。取消・本人未確認の除外件数は選んだ一覧条件内の件数。計測summaryは確定件数と除外件数のみで、健康を総合点にしない。

一つのQueryは同じ読取専用snapshotを使い、ownerを全SQLに指定する。空の読取りはowner行を作らない。

## 復元と検証

新しい物理schema5・export形式4を使用し、古い形式1〜3の変換互換は維持しない。専門行の型・値・同ownerの参照、専門睡眠と就床Activityの確定sleep領域、就床の型/起床日、取消状態、source参照、操作結果を検証・復元する。取消済み睡眠に有効な就床を残す不整合は拒否する。DBの遅延検証は変更行と関連する主キー/就床IDに絞り、履歴全体を行ごとに再走査しない。registryのSourceItem参照や確定済み操作の結果は訂正でも消さない。接続許可を復元時に無効にする共通規則は継続する。

`tests/lp2/health.test.ts`はembeddedと明示設定した実PostgreSQLで同じケースを実行する。試験の成功・独立監査・画面の完成は、実行証拠を確認した後に進捗表へ記録する。
