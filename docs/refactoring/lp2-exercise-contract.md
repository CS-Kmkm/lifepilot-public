# LP2 運動の正本と操作契約

運動メニューは再利用する種目の集合です。予定と実績は、それぞれ作成時点の種目を独立したスナップショットとして保存します。メニューを訂正・引退しても、既存の予定・実績は変わりません。種目は1〜50件で、順序は0からの連番です。セット数は1〜10,000、回数は1〜1,000,000、距離は0より大きく10,000,000m以下、負荷は0〜10,000kg。距離と負荷は小数第3位までを受け取り、表示・APIでは固定3桁の文字列にします。不明な数値は`null`であり、0と区別します。

`exercise_menu`と`exercise_entry`はLP2 Recordです。Entryは`plan`または`session`の一方で、planはScheduleを1件、sessionはActivityを1件参照します。運動のSchedule/Activityは確認済み`exercise` Domainを含みます。表題・時刻・所要時間・予定時間はSchedule/Activityだけが正本であり、Exercise表に複製しません。Exerciseの詳細Queryは同じトランザクションでその正本を読み、共通画面と同じ版・時間・確度・取込元IDを返します。一般のActivity/Schedule操作で型付き関係、状態、運動Domain、元予定とのリンクが破れる変更は、遅延DB制約が拒否します。一方、一般のActivityを運動予定に紐付けて実績とする操作は許します。

| Command | 入力の要点 | 原子的に変わる記録 |
| --- | --- | --- |
| `exercise.menu.create/correct/retire` | 名前、任意メモ、種目。訂正・引退はメニューの最新`expected_revisions` | メニューと種目。引退は`cancelled`だが履歴閲覧可 |
| `exercise.plan.create` | 表題、任意メモ、最新`menu_ref`または種目、Scheduleの`time`、`domains` | EntryとSchedule。初期`outcome=pending` |
| `exercise.session.create` | 同様、Activityの`time` | EntryとActivity。`outcome=performed` |
| `exercise.session.attach` | 有効な一般のActivityの最新参照、`menu_ref`または種目、任意のメモ、任意の`plan`（予定・Schedule・関連するActivityの最新参照） | 既存のActivityに付けたsession。運動の確定領域がなければActivityを訂正し、予定を選べば予定の種目を写してActivityを予定と結ぶ（#161、[Activity契約](activity-contract.md#運動への適用161で実装)） |
| `exercise.record_from_plan` | 最新のplan・Schedule参照、既存リンク先すべての`linked_activities`参照、任意の`changes` | 予定の種目スナップショットを基にsessionとActivityを追加。元planの版・保存状態は変更しない |
| `exercise.entry.correct/cancel` | Entry・時間正本・planなら全リンク先の最新参照。元plan付きsession取消は元planの判定参照も含む。sessionの取消は任意の`activity_action`（`keep`／`cancel`。省略は`cancel`と同じ結果で、要求の内容は#161より前と同じ） | Entryと時間正本を同時訂正・取消（`keep`ではsessionだけを取り消し、Activityは残す）。元planの版・保存状態は変更しない |
| `exercise.plan.set_outcome` | plan・Schedule・全リンク先の最新参照、`pending`または`skipped` | planの保存状態のみ。同じ状態への再設定は競合。確認済み実績のあるplanは見送り不可 |

どのCommandも`operation_key`が必須で、同じ所有者・種類・正規化した内容の再送は保存済み結果を返します。キーを別の内容に使うと競合します。訂正の`expected_revisions`は判定に関わる全RecordRefを過不足なく含めます。運動の30分予定を20分で実施した場合、`record_from_plan`の`changes`に`duration_minutes:20`だけ指定できます。Scheduleは予定30分、Activityは時刻不明の所要時間20分となり、完了時刻から実時間を推測しません。

planの保存状態は`pending`か`skipped`のみです。表示上の`performed`は紐付いた有効かつ`user_confirmed`のActivityが1件以上あるときに導出します。一般のActivityによる実績も同じ規則です。取消・未確認の候補は実績数・実績時間に含めず、詳細の関連Activity一覧には残します。確認済みでも時間不明なら実施件数には含め、分数を0分と断定しません。sessionの取消後もリンクは履歴として残ります。他に確認済みの有効な実績がなければ、元planは未実施の表示に戻ります。予定分数と実績分数は別に示し、複数区間実績の時間は重複部分を除いた和です。種目スナップショットは型付きsessionだけにあり、一般のActivityには架空のセット数・回数を付けません。型付きのsessionも同じ規則で、時間正本のActivityが`user_confirmed`でなければ表示上の結果を`pending`（実績として未確認）とし、`summary.sessions`と`outcome=performed`の絞り込みに含めません（2026-10-24、#94）。

取得した活動の候補は、時刻の種類が違っても同じ現地日の有効な記録を似た記録として示し、本人の判断を求めます。区間の日はその区間のtimezoneで読みます。自動では統合せず、時間の集計の重なりは従来どおり区間どうしだけです（2026-10-24、#94。全領域の活動候補に適用）。

`getMenu/getEntry`は取消済みも取得できます。`listMenus`は状態、`listEntries`は必須の`from/to/tz/status`と任意のkind/outcomeで絞ります。Entryの日付は日付型時間の暦日、または選択タイムゾーンで見た区間開始日です。期間は両端含み最大366日です。両一覧はID昇順のキークセットページングで、件数は1〜100。`next_cursor`は正規化フィルターとページ件数に結び付くため、別条件への流用は422です。`total`と結果別件数はページではなく条件全体を数えます。`summary.performed_plans`は実績のある予定だけ、`summary.sessions`は型付き実績だけを別々に数えます。同じ運動の予定と実績を足して実施回数とはしません。詳細の`cancel_refs`は取消に必要な参照一式を返すため、クライアントが元予定の参照を組み立てる必要はありません。時間正本の取消で、同じActivityを参照する他の予定の集計も再計算されます。

復元形式は運動4表を依存順で含み、種目の連番・範囲、型付き参照、メニュー版のスナップショット、運動Domain、予定と実績の関係を復元前に検証します。異常な束は部分復元しません。現段階は運動のデータ/API基盤であり、専用画面・操作負担の実測・運動傾向の提案は含みません。

## 本人の判断（2026-10-26、未実装）

2026-10-26に、汎用化と観測からの確定は#161で実装した（[Activity契約の「運動への適用」](activity-contract.md#運動への適用161で実装)）。「記録Xと同じ」の入力は2026-10-27に実装した（下の最後の項目）。見出しの「未実装」は、ほかの文書からのリンク先を保つためにそのままにしている。

- 運動の実績の汎用化：運動の実績を「一般のActivity＋任意の運動の詳細」へ寄せます。詳細の付け方と外し方、詳細表の形と基数、数え方、内容と時間を同時に訂正する時の影響集合、参照先のActivityを取り消した時の詳細の扱いは、[Activity契約の「専門の詳細とActivityの関係」](activity-contract.md#専門の詳細とactivityの関係160)で、ほかの領域と一緒に決めました（2026-10-26、#160。運動を仕事・学習と同じ形にそろえ、既存の一般のActivityに付ける操作と、取消でActivityを残す選択を加えます）。物理版・出力形式の変更の要否もその設計で決め、変える場合も旧形式の変換は付けません（[DATA-07](data-model-v2.md#data-07-新設計への切替)）。
- 観測されたActivityの確定：取り込んだ活動の候補を確定する時に、運動の予定・メニューを選び、種目つきの運動の実績として一度で反映できるようにします。自動では統合せず、本人の確認を経る規則は変えません。
- 「記録Xと同じ」の入力（過去の実績の種目を写して記録する）は、2026-10-26の時点では後回しにしました。2026-10-27に本人が決め、実装しました：運動の実績を記録する画面で、過去の運動の実績を1件選びます。一覧は有効な実績を日付の新しい順に示し、さらに前を読み込めます（今日を含む90日ずつ。一覧Queryは`kind=session&status=active&limit=100`で期間全体を読み、日付順はクライアントで並べます。サーバーの並び順・リクエストの形・カーソルは変えていません）。選ぶと、その実績の内容（タイトル）と種目（種目名・セット数・回数・距離・負荷・種目のメモ）を入力欄に写します。時間は写さず、今回入力する値のままです。領域と記録全体のメモも写しません。写した後もすべて書き換えられ、通常の「実績を保存」を押すまで何も保存しません。保存は既存の`exercise.session.create`で、新しいCommandやスキーマの変更はありません。入力済みの内容・種目・選んだメニューがある時だけ、置き換えてよいかを確かめます（何も入力していなければ確認なしで写します）。
