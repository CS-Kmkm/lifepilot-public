# LP2 予定と実績の契約と最初の実装

[要件対応](requirements-traceability.md)のD1/D3/D4/D6のうち、予定（Schedule）と実績（Activity）の関係を確定する#100の契約スライス。実装は#99（ACC-04の予定部分、予定/実績照合）、DDL/復元は#101、共通部品は#88が担当する。[Activity契約](activity-contract.md)の上に積む増分であり、#99/#100/#101/#86全体の完了や画面の受入れを意味しない。LP2仕様本文（DATA-01/03、CROSS-TIME、ACC-04）は変更しない。物理版・export形式・Command kind一覧は、この文書がActivity契約の記述を置き換える。

## この契約で決めること

| 区分 | 決定 | 実装 |
| --- | --- | --- |
| D1 Schedule正本 | 予約区間型と実施予定日型（見積は任意）、題名、確定領域、状態 | 実装 |
| D1 予定と実績の関係 | Activityが持つ多対多の関係、基数、取消・訂正時の扱い | 実装 |
| D3/D4 Command | 予定の作成・訂正・取消、予定からの実績記録（予定どおり／差分だけ）、関係の置換、影響revision | 実装 |
| D3 Query | 予定の詳細と実績系列、Activityの関係表示、時間集計の予定系列 | 実装 |
| D6 物理版・出力形式 | 物理schema 4、export形式3、形式1・2の受入れ | 実装 |
| 背景・保護枠 | 時間を占有しない予定（勤務の背景`occupancy=background`）。[背景・保護枠の予定](#背景保護枠の予定97)で決定 | 実装（#97） |
| 保護枠の種類と重なりの注意 | 保護枠を3つ目の種類`occupancy=protected`に分け、予約の区間予定が保護枠と重なれば入力・詳細・一覧で「保護枠と重なります」と示す（保存は止めない）。2026-10-27決定、[保護枠との重なり](#保護枠との重なり2026-10-27) | 実装（#97、2026-10-27） |
| 繰返しの予定 | 曜日で繰り返すRoutineが先の四週間の回を予定として作る。[繰返しの予定](#繰返しの予定2026-10-27)で決定 | 実装（2026-10-27） |
| 期限・Task | 期限（非占有）、Taskとの関連・見積 | 未実装（後続） |

## Schedule正本

`lp2.schedules`は型付き詳細表で、registryの`record_type='schedule'`と一対一。状態はactiveかcancelledだけ（`deleted`はDBのCHECKと復元検査で拒否）。Commandはすべて`certainty=user_confirmed`で登録する。領域は`domain_assignments`をActivityと同じ規則（`domains`は確定領域の全体、未確定候補は残す）で使う。

| 項目 | 内容 |
| --- | --- |
| `title` | 必須。Activityのgenericと同じ規則（前後の空白を除いて1〜500コードポイント） |
| `time_kind=interval` | 予約区間。`start`/`end`/`timezone`の入力・offset検査・分単位・範囲・31日以内はActivityの区間と同じ。予定分数は区間の実経過分 |
| `time_kind=date` | 実施予定日。`local_date`と任意の`estimated_minutes`（1〜1440またはnull）。予定分数は見積、見積がなければ不明（null）。時刻・timezoneを持たず、架空の00:00や予約枠を作らない |

予定は実績ではない。予定から実績を自動生成せず、予定に完了・見送りの状態を持たせない。実績が関連していない過去の予定は「実績の記録なし」であり、未実施・未達と表示しない（DATA-06）。

## 予定と実績の関係（D1）

`lp2.schedule_activity_links(owner_id, activity_id, schedule_id)`。主キーは三つ組で、`(owner_id,activity_id)`はactivities、`(owner_id,schedule_id)`はschedulesへの同ownerの複合FK（RESTRICT）。予定側の照会のため`(owner_id,schedule_id)`に索引を持つ。

- 多対多。一つの予定に複数の実績（短縮した一回、分割、複数回）を関連でき、一つの実績は最大20件の予定に関連できる。
- **関係の集合はActivityの内容の一部**。関係を変えるとActivityのrevisionが上がり、予定のrevisionは実績の追加・変更で変わらない。予定と実績は独立して訂正できる。
- 新しく関連させる予定はactiveでなければならない（取消済みは409 `schedule_conflict`）。既にある関係は、予定の取消・訂正、Activityの訂正・取消のいずれでも残る。予定の取消は実績や関係を消さず、実績の取消は予定を変えない。
- 他ownerや存在しない予定は404。関係の行は同ownerの複合FKでも保証する。

## Command（D3/D4）

入口・operation_key・request_hash・エラー本文・確認順（存在404→版409 `revision_conflict`→状態409）は[Activity契約](activity-contract.md#共通command境界d3d488)と同じ。内部ラベルはkind名と同じ文字列（`schedule.create`等）で固定し、既存7種のラベル・正規化・hashは変えない（固定値の試験で確認）。

| Command | payload | 結果・規則 |
| --- | --- | --- |
| `schedule.create` | `operation_key,title,time,domains`、任意の`occupancy`（[背景・保護枠](#背景保護枠の予定97)） | `{schedule_id,refs}`。`time`は`{kind:"interval",start,end,timezone}`または`{kind:"date",local_date,estimated_minutes?}`（省略はnull） |
| `schedule.correct` | 上記＋`schedule_id,expected_revisions` | 内容・時間・領域を置き換え、同じIDのrevisionを上げる。関連する実績は変えない。取消済みは409 `schedule_conflict` |
| `schedule.cancel` | `operation_key,schedule_id,expected_revisions` | 状態cancelled。予定系列から除外し、事実と関係は照会できる。取消済みは409 |
| `activity.record_from_schedule` | `operation_key,schedule,changes?` | 予定から実績を一件作り、その予定に関連させる。`{activity_id,refs}` |
| `activity.set_schedules` | `operation_key,activity_id,expected_revisions,schedule_ids` | 関連する予定の全体を置き換え、Activityのrevisionを上げる。取消済みActivityは409 `activity_conflict` |

影響revision：予定のCommandの影響集合は予定一件、`activity.set_schedules`はActivity一件（予定のrevisionは固定しない。関係は予定の内容に依存しないため）。`activity.record_from_schedule`は`schedule`に予定のRecordRef（現在のrevision）を要求する。実績の内容を「見た時点の予定」から作るため、予定が訂正・取消されていれば409で何も作らない。

### 予定どおり／差分だけ（`activity.record_from_schedule`）

基になる内容は予定から作る：題名、確定領域、`activity_kind=generic`、時間は区間予定なら同じ区間・timezone、見積のある日付予定なら所要時間型（同じ`local_date`と見積分）、見積のない日付予定なら時間不明型（同じ`local_date`）。`changes`を省略すると「予定どおり」で、確認一回で実績になる。

`changes`は差分だけを持つ：`title`、`activity_kind`、`domains`、`time`（Activityと同じ時間入力で全置換）、または`duration_minutes`。`duration_minutes`だけを変えた実績は、実際の時刻が分からないため所要時間型とし、日付は予定の日（日付予定はその`local_date`、区間予定は開始の予定timezoneでの現地日付）。区間を短く切って架空の終了時刻を作らない。`time`と`duration_minutes`の同時指定は422。結果はActivityの作成と同じ検査（就床区間はsleep等）を通す。

ACC-04：Asia/Tokyo 18:00〜18:30の運動予定に`changes:{duration_minutes:20}`→2026-10-14の所要時間20分・exerciseのActivity一件と関係。予定はrevision 1・予定30分のまま。入力した差分は分数の一項目、確認は一回。

## Query（D3）

QueryはActivityと同じ読み取り専用snapshotで行い、予定・関連Activity・実績系列を一つのcommit済み状態から作る（[購入基盤の契約](core-contract.md#操作競合結果照会)）。

`GET /api/lp2/schedules?id=UUID`（`id`以外や重複は422）：

- `schedule`：題名、時間（区間は記録timezoneの現地時刻とoffset、`minutes`。日付は`local_date`と`estimated_minutes`）、`planned_minutes`（区間の分数、見積、または不明でnull。勤務の背景・保護枠の予定は常にnull）、`occupancy`（`reserved`／`background`／`protected`）、確定領域、状態、revision、certainty、出所。
- `protected_overlaps`：有効な予約の区間予定が重なる、有効な保護枠の区間予定の一覧（`ref`、`title`、`start`・`end`はその保護枠のtimezoneの現地時刻とoffset、`timezone`。開始・id順）。それ以外の予定では空。規則は[保護枠との重なり](#保護枠との重なり2026-10-27)。
- `actual`：関連するActivityから作る実績系列。`interval_union_minutes`（区間の和集合）、`duration_only_minutes`、`unknown_time_count`、`recorded_count`、`records`（集計に含めたActivityのRecordRef）、`excluded`（`cancelled`、`not_user_confirmed`）、`activities`（関連する全Activityの一覧、id順）。予定と実績を引き算した残りや達成率は出さない。
- `actual.activities`の各項目は`type,id,revision,status`に加え、`title`（就床区間ではnullがありうる）、`activity_kind`、`time`、`certainty`を持つ。`time`は`GET /api/lp2/activities?id=`の`activity.time`と同じ形（区間はそのActivityのtimezoneでの現地時刻とoffset、`minutes`。所要時間型は`local_date`と`duration_minutes`、時間不明型は`local_date`）。値は集計と同じ一回の関連Activityの読み取り（同じsnapshot）から作り、Activityごとの追加照会はしない。取消済み・未確定のActivityも一覧には残し、集計からは従来どおり除く。確定領域は含めない。Query専用の追加であり、物理schema・export形式・Command・hashは変えない。
- `refs`：予定一件（次のexpected_revisions）。owner_idは返さない。

`GET /api/lp2/schedules?protected_overlaps=1&start=…&end=…&timezone=…[&exclude=UUID]`：作成・訂正の入力中に、提案した区間に重なる有効な保護枠を`{protected_overlaps:[…]}`（上と同じ形）で返す。`start`・`end`・`timezone`は`schedule.create`の区間と同じ検査（offsetの一致、分単位、31日以内）。`exclude`は訂正中の予定を除く。各keyは一度だけ、ほかのkeyや`protected_overlaps`が`1`以外なら422。読み取りだけで、保存の条件にはしない。

`GET /api/lp2/activities?id=`は`schedules`（関連する予定のRecordRefと状態、id順）を追加する。`refs`はActivity一件のまま。

`GET /api/lp2/time-summary`は既存の実績系列を変えずに`plan`を追加する。activeかつuser_confirmedの予定を同じ暦日窓・同じ領域フィルタで集計し、実績と同じ形（`totals`、`days`、`excluded`、`records`）で返す。予定では`interval_*`が予約区間、`duration_only_*`が日付予定の見積、`unknown_time_*`が見積のない日付予定、`bed_interval_minutes`は常に0、`records`の種別は`schedule`。重なった予定は通常なので`overlaps`は返さない。予定と実績を合算しない。勤務の背景・保護枠の予定は状態によらず数えず、期間と領域フィルタに当たる件数を合わせて`plan.excluded.background`で示す（#97）。

## 物理版と新形式の復元（D6、#101）

物理schemaを4にする（この増分時点の記述。物理版30以降は起動時に移行する。[物理版の更新](core-contract.md#物理版の更新173)）。版3以前のDBは変換せず起動を拒否する。移行は、物理版3のbuild（この増分より前、例えばcommit 5e17488）で形式2をexportし、新しい空の`lifepilot_lp2_`DBへ切り替え、物理版4のbuildでrestoreする。旧DBは変更せず残す。

export形式3は`schedules`と`schedule_activity_links`の表を含む。restoreは形式1・2をそれぞれ専用のstrict形式（`schedule`種別も新しい表もない）で検証してから空の表を加え、形式3は両表を必須とする。それ以外の版や形式の取り違えは422。予定の行は形・範囲・分単位・題名・見積を検査し、timezoneは解決できるIANA名であることを検査して表記を保持する。状態はactive/cancelledのみ。関係の行は両端がbundle内の同ownerのActivityとScheduleであること、重複がないことを検査する（取消済みの予定への関係も復元する）。復元した操作は同じkeyと内容の再送で保存済み結果を返す。

## 背景・保護枠の予定（#97）

2026-10-24決定、2026-10-27に保護枠を別の種類に分けた。勤務の背景（例：勤務 9:00〜18:00）と保護枠（例：休息を守る 22:00〜07:00）は、時間を占有しない予定として、既存のScheduleに`occupancy`を加えて表す。予約区間・実施予定日の予定（`reserved`）と違い、実績にも予約した時間にも数えない。以下「時間を占有しない」は`occupancy <> 'reserved'`（`background`と`protected`）を指す。

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| 保存 | `schedules.occupancy`（`reserved`／`background`／`protected`、既定`reserved`）。時間を占有しない予定は区間または日付で、見積（`estimated_minutes`）を持たない（DBのCHECK） | 予定の題名・時間・領域・状態・復元の規則をそのまま使える。期限のような別の正本は要らない |
| 種類 | `background`は勤務の背景、`protected`は保護枠（2026-10-27決定）。扱い（時間を占有せず、実績を作らない）は同じで、保護枠だけが重なりの注意の対象になる | 勤務の背景との重なりは通常なので、注意を出すには保護枠を区別する必要がある（[保護枠との重なり](#保護枠との重なり2026-10-27)） |
| 作成 | `schedule.create`の任意の`occupancy`。省略はreserved（既定値を持たない任意項目にし、省略した要求の正規化とhashは変わらない）。時間を占有しない予定に見積を付けると422 | 既存の予定の作成と再送を変えない |
| 変更 | 作成後は変えない。`schedule.correct`は`occupancy`を受け付けず（strictで422）、元の値を保つ。時間を占有しない予定の訂正で見積を付けると422。勤務の背景と保護枠のあいだでも変えられない。種類を変えるには取り消して作り直す | 予約と背景を行き来すると、実績・Task・専門の予定との関係の扱いが必要になる |
| 実績との関係 | 時間を占有しない予定は、`activity.record_from_schedule`、`activity.set_schedules`、Taskの確保した時間の関連の対象にしない（409 `schedule_conflict`）。DBの遅延制約（`background_relations`）でも、`occupancy <> 'reserved'`の予定への関係（実績・Task・食事・運動）を拒否する | 「勤務条件から実働を作らない」。予定どおりの一回の確認で勤務の時間を実績にする経路を作らない |
| 時間の集計 | `GET /api/lp2/time-summary`の予定系列（`plan`）は時間を占有しない予定を数えず、勤務の背景と保護枠を合わせた件数を`plan.excluded.background`で示す（keyは変えない）。実績系列は変えない | 予約した時間に数えない |
| 表示 | 予定の詳細・カレンダー・記録の一覧・検索・期限の欄で、勤務の背景は「勤務の背景（予定の時間に数えません）」、保護枠は「保護枠（予定の時間に数えません）」と示し、「実績を記録」の操作を出さない。カレンダーでは両者を別の一覧にする。作成は記録の追加の画面の予定で「予定の種類」を予定（時間を確保する）／勤務の背景／保護枠から選ぶ | — |
| 一覧Query | `GET /api/lp2/timeline`の任意の`occupancy`（`reserved`／`background`）で、その占有の予定だけを読む。`background`は時間を占有しない予定のすべて（勤務の背景と保護枠）を意味し、keyとcursorの形は変えない（`protected`という値は受け付けず422）。`types=schedule`と一緒のときだけ受け付け（実績は占有を持たない。ほかは422 `invalid_input`）、cursorの条件に含める。省略時は従来どおりすべてで、既存の応答とcursorを変えない。予定の項目は`occupancy`に加えて`protected_overlap`（下記。実績はnull）を持つ | 一つのページを並べ替えるだけでは、背景の予定が多いと予約の予定がページから押し出される |
| 次の予定 | ホームの「予定から始める」（4件）と振り返りの「次の期間の予定」（20件）は、有効な予定を予約・時間を占有しない予定の2つのページで読み、予約の予定を先に、残りの枠を時間を占有しない予定（保護枠を含む）で埋める。どちらかに続きがあれば一覧への続きを示す。時間を占有しない予定には種類ごとの上の表示を、保護枠と重なる予約の予定には重なりの印を付ける | 期間内に予約の予定があれば、背景の予定や実績の数によらず先頭の枠に載る |
| 版 | 物理版29（CHECKと遅延制約の変更、[v29の差分](physical-schema-erd-v29.md)）、出力形式25のまま。行の形は変わらないので形式25のbundleはそのまま有効で、復元は`protected`を受け付けて勤務の背景と同じ検査（見積なし、関係なし）をする。旧形式は従来どおり受け付けない | 旧形式の変換は非要件（DATA-07） |
| 保護枠との重なり | 2026-10-27決定・実装。予約の予定が保護枠と重なれば注意を示し、保存は止めない。下の節 | 保護枠を使い始めたため |

### 保護枠との重なり（2026-10-27）

重なりは、同じownerの**有効な予約の区間予定**と**有効な保護枠の区間予定**のあいだだけで数える（`a.start < b.end AND b.start < a.end`）。端が接するだけ（例：保護枠12:00〜13:00と予定13:00〜15:00）は重ならない。日付だけの予定（予約・保護枠のどちらも）は時刻の窓を持たないので数えない。取消済みの保護枠や予定、勤務の背景、ほかのownerの保護枠も数えない。保護枠は31日以内なので、照会は開始時刻の索引の範囲で済む。

| 場所 | 内容 |
| --- | --- |
| 作成・訂正の入力 | 区間を入力し終えると、確認・保存の前に「保護枠と重なります」と重なる保護枠（題名と時間帯）を示す（上の重なりの照会、入力が止まってから読む）。訂正では確認の画面にも示す。保存はそのままできる。照会に失敗しても何も示さず、保存を妨げない |
| 予定の詳細 | `protected_overlaps`の保護枠を、それぞれの詳細へのリンク付きで示す |
| カレンダー・記録の一覧・次の予定 | `protected_overlap`がtrueの予定に「保護枠と重なります」の印を付ける。値は一覧のQueryの中でEXISTSで求めるので、ページとcursorは変わらない |

重なりは保存する事実ではなく、照会のたびに現在の保護枠から求める。保護枠を取り消せば、重なっていた予定の注意は消える。物理表・Command・hashは変えない。

残る事項は2026-10-26に本人が決めた。

- 旧画面の勤務形態（`workday.settings`）は取り込まない。曜日ごとと日付を指定した上書きの、勤務形態・昼食の希望・昼食の調達元だけで時刻を持たず、予定の形にならない。旧JSONの移行は非要件（[DATA-07](data-model-v2.md#data-07-新設計への切替)）。必要なら背景の予定として入れる。
- 繰返しの背景の予定は今は作らない。集計に入らず表示だけのため急がず、Routineからの予定の生成（下の「繰返しとRoutine」）と一緒に決める。→ 2026-10-27に、[繰返しの予定](#繰返しの予定2026-10-27)として実装した（予約・勤務の背景・保護枠のどれも作れる）。
- ~~保護枠と重なる予定の注意表示は後回し。勤務の背景との重なりは通常なので、作るなら勤務の背景と保護枠の種類を分けることが前提になる。保護枠を使い始めて必要が出た時に、種類の分離と一緒に決める。~~ 2026-10-27に本人が決め、同日実装した。保護枠を`occupancy=protected`として分け、予約の予定との重なりを入力・詳細・一覧で示す（上の表の「種類」と[保護枠との重なり](#保護枠との重なり2026-10-27)）。

## 繰返しの予定（2026-10-27）

2026-10-27の本人の判断（先の四週間分を作る、予約・背景のどちらも、時刻や曜日を変えたら未来の未使用分だけ作り直す、休止したら未使用の回を取り消す）を実装した。技術的な設計は作業の契約 `.ai/tasks/routine-schedules.md`。物理版30・出力形式26（[ERD v30](physical-schema-erd-v30.md)）。

| 事項 | 決定 | 理由 |
| --- | --- | --- |
| 対象 | 曜日で繰り返すRoutineだけが予定の型（`schedule`：現地の開始時刻・長さ・占有の種類）を持てる。完了した日から数えるRoutineは422 | 次の日付が完了で決まり、先の日付がない |
| 作る範囲 | Routineのtimezoneで、今日・開始日・再開日の遅い方から今日＋27日までの、選んだ曜日の回。すでに始まった回は作らない。同じ回（Routineと日付）に有効な予定は一件まで。型を持つRoutineを、型を省略したまま完了した日から数えるRoutineに訂正すると422（`schedule: null`で外す） | 先の予定を予定として見る。過去の予定は作らない |
| 時刻 | 回の日付と開始時刻をRoutineのtimezoneの現地時刻として読む。日付をまたいでよい。夏時間で二度ある時刻は早い方、存在しない時刻は前の時差で読む（後ろへ進む） | 毎回同じ壁時計の時刻 |
| 題名・領域 | Routineの名前と確定領域を使う | Routineが一つの正本 |
| 作る時 | `routine.create`・`routine.correct`・`routine.resume`の同じCommandの中と、`routine.schedules.extend`。画面はカレンダーとホームを開いた時に一日一回`extend`を送る（その日の操作キーで、二度目は一度目の再送） | 背景の処理を持たない |
| 未使用 | 有効で、本人が直していない（版1）、実績・Task・食事・運動のどれにも結ばれていない、開始が今より後の回 | 使った回は本人の事実として残す |
| 訂正 | 回の作り方（曜日・timezone・名前・領域・型・開始日）が変わった時だけ未使用の回を取り消して作り直す。メモだけの訂正では回を変えない。使った回がある日付には新しい回を作らない | 予定のIDを無駄に変えない |
| 休止・使用終了 | 未使用の回を取り消す。再開は再開日から作る | 本人の判断 |
| 個別の回 | 普通の予定として直せる（日付だけの予定にも直せる）。直した回は使った回になり、Routineの訂正で作り直さない。本人が取り消した回の日付には、続きを足す時も訂正の時も新しい回を作らない（自動で取り消した回の日付には作る） | 本人が要らないとした日を戻さない |
| 要求の内容 | `schedule`は既定値を持たない。省略した`routine.create`・`routine.correct`は前と同じ内容・ハッシュ。訂正で省略は型を保ち、`null`で外す | 既存の操作の再送を変えない |
| 表示 | Routineの詳細に型とこれからの回（最大10件）、予定の詳細に「繰返しの〜の回」を示す | — |

## 後続で決める事項（未実装）

| 事項 | 現時点の案と残る決定 | 担当 |
| --- | --- | --- |
| 期限（Deadline） | 期限は時間を予約しない別正本。勤務背景・保護枠は[背景・保護枠の予定](#背景保護枠の予定97)で決定（#97） | #100→#85/#86 |
| 繰返しとRoutine | 予定の生成は[繰返しの予定](#繰返しの予定2026-10-27)で決定・実装。完了した日から数えるRoutineの予定と、過去回への反映は扱わない | #85 |
| Taskとの関連・見積 | Taskの見積と予定の関係、Task完了と実績の独立（ACC-04のTask complete_atのみ→Activity0は#85/#97で検証） | #85/#97 |
| 予定変更の提案 | 振り返りからの予定変更提案と差分確認（ACC-09a） | #87 |
| 照合候補 | 取得した観測・活動と予定の関係候補、確定前の表示 | #107 |
| 見送り・計画の結果 | 見送りを予定の状態とするか別の事実とするか | #94/#99 |
| 専門詳細・Observation・Context | [Activity契約](activity-contract.md#後続で決める事項未実装)の後続事項のまま | #99ほか |
| 汎用入力UI・カレンダー投影 | 予定どおり／差分だけ／予定なしの入力画面、予定と実績の並列表示 | #99（UI）、#86（投影） |

## 検証

結果、実行/省略した試験、監査は[実装記録](../../.ai/reviews/lp2-schedule-actual.md)に残す。合成データと専用のローカルPostgreSQLだけを使う。API/DBの証拠であり、ブラウザでの受入れではない。
