# Context・タスク・繰返しの契約

対象は #85 のTask/Routineと #88/#97/#98 のContextの基盤。本変更で物理schema 6、export形式5、4つのGET経路、20個のCommandへ登録済み。新形式の出力・空ownerへの復元も実装している。Goal・Procedure・専門領域の画面はこの変更の完成対象ではない。旧アプリの形式との互換は非要件である。

## 正本と更新単位

`contexts`、`tasks`、`routines` はそれぞれ独立したRecordである。`records` がID・revision・取消・確定度・出所を持ち、型付き詳細表と同一ownerの外部キーで結ぶ。通常操作はRecord本体を物理削除しない。関連・前提・期限の置換では、その現在の関連行を削除して置き換える。ContextやRoutineの使用終了は、そのRecord履歴や既存Taskを消さない。

すべてのCommandは厳密な入力検証と外側一回のownerトランザクション、`operation_key`を使う。同じキー・同じ正規化入力は保存済み結果を返し、異なる内容は拒否する。失敗時にTaskだけ・関連だけを残さない。Queryは一つの読取り専用スナップショットで行う。

Contextの変更・使用終了にはContext一件のrefを指定する。`set_records`はContextと指定先すべての最新refを必要とする。新しい関連先は有効な記録に限り、既に結んである取消済み記録の保持・解除はできる。型の許可リストとDBの複合FKが一致しなければ保存しない。

Taskの詳細Queryが返す`refs`はTask、既存の前提Task、生成元Routineである。変更時にこの集合を欠落・重複・古いrevisionなく指定する。関連セットの置換は新しく指定する対象refも加える。Routineに属するTaskの更新はRoutineのrevisionも更新し、次回生成の判断と競合を検出する。

`correct`は全フィールド置換であり、Taskのnote・domains・intended_on・estimated_minutes・deadline、ContextとRoutineのnote・domainsも省略できない。初期値はcreateに限る。空欄や不明を意図して変更するときは、その値を明示する。使用終了済みRoutineでも既存Taskの履歴更新に伴うrevisionは増えるが、規則を再開・有効化する意味ではない。

## Context

種別は`project/topic/exam/other`。名前と任意メモ、確定領域を持つ。仕事のProjectも別IDへ複写せず、project型Contextを使う。現時点の関連先はActivity、Schedule、Purchase、PurchaseLine、Transaction、Task、Routineである。新しい族はその実装と同時に許可リストへ追加する。

関連付けだけで領域・支出・時間を再分類・複製しない。例えば学習Contextに作業Activityを結んでも、そのActivityのwork分類や時間は変わらない。Context一覧は名前・種別・領域・有効/使用終了で検索できる。関連一覧にも続き取得を用意する。

## Taskと期限

Taskは内容だけでも登録できる。日付、見積分数、領域、Context、実績、予定、Goalは必須ではない。実行状態`todo/completed/skipped`とRecordの取消状態を区別する。完了日・見送り日は本人が指定する日付であり、分単位のActivityや支払を生成しない。

期限は`none/date/instant/unknown`を区別する。未設定はnone、不明と明示したものはunknownである。instantはIANAタイムゾーンと実際に一致するオフセットを検証し、表示時もそのゾーンのオフセットを返す。期限は時間を予約するScheduleではない。

内容・分類・期限の訂正は実行状態を変えない。完了済み記録の`completed_on`、見送り済み記録の`skipped_on`を訂正できる。他の状態にその日付を指定すると拒否する。再開は明示的な`reopen`、取消は明示的な`cancel`を使う。

前提は循環しないTask間の関係である。未完了または取消済みの前提は通常の完了操作を止める。免除には本人の説明が必要で、前提Taskを完了扱いにはしない。前提の状態が後で変わっても、完了済みのTaskを勝手に未完了へ戻さない。

完了後の前提変更は現在の構成の訂正として許す。新しい未完了の前提を追加しても、その時点で過去の完了を取り消したことにはしない。未完了へ戻したい場合はreopenを明示する。

## Routineと再開

繰返し規則は「曜日指定」と「実際の完了日からN日後」。周期、IANAタイムゾーン、開始日、現在の分類を保存する。生成時の内容・メモ・分類はTask側へスナップショットとして保存し、後の規則変更を過去回へ反映しない。

Queryは`as_of`で次回候補を表示するだけで、Taskを生成しない。`materialize_next`を明示実行すると最大一件を生成する。同じRoutineの有効な未完了回があれば次回生成を止める。未完了回を残す・完了する・見送る・取り消すの選択を本人に委ねる。

候補は`as_of`、開始日、再開日、最後に生成した回より後という下限を満たす日から選ぶ。曜日指定はその後の最初の該当曜日。完了日起点は最後の有効な完了日＋周期も下限にする。履歴が空でも`as_of`・開始日・再開日の最大値を使う。過去の空白を埋めるTaskを大量生成しない。`as_of`は明示した暦日で、サーバーの今日の日付を暗黙には使わない。生成済みの将来回を取り消しても、その回の識別日を再利用しない。

休止は規則の生成を止めるだけで、既存Task・Activityを取り消さない。再開日は休止日以降を指定する。見送りは実施ではなく、前回完了日を更新しない。延期はTaskの`intended_on`のみを変え、元の`occurrence_on`とID・期限を保持する。取消済みの回は履歴に残るが、未完了回として次回生成を妨げない。

明示的な再開をまだ行っていないRoutineは、DBの`resume_from`をnullで保持する。公開DTOの`resume_from`は常に有効な暦日で、再開日が未指定なら現在の開始日を返す。従って開始日を前へ訂正しても、初回登録時の開始日が隠れた下限として残らない。一度明示した再開日は開始日の訂正でも保持し、次回候補の下限に使う。出力・復元では未指定のnullと明示的な再開日を区別して保持する。

境界例：10月16日の掃除を18日に延期して見送り、11月16日から再開する場合、16日の回のIDは変わらず、前回実施は増えず、11月16日以降の候補が最大一件生成される。休止中の日々を実施・見送りと仮定しない。

## 公開サービスと一覧

`Lp2ContextService`: `createContext/correctContext/retireContext/setContextRecords/getContext/listContexts/listContextRecords`。

`Lp2TaskService`: `createTask/correctTask/completeTask/reopenTask/skipTask/cancelTask/postponeTask/setTaskDependencies/setTaskActivities/setTaskSchedules/getTask/listTasks`と、`createRoutine/correctRoutine/pauseRoutine/resumeRoutine/retireRoutine/materializeNext/getRoutine/listRoutines`。

Command名は`context.create/correct/retire/set_records`、`task.create/correct/complete/reopen/skip/cancel/postpone/set_dependencies/set_activities/set_schedules`、`routine.create/correct/pause/resume/retire/materialize_next`。

Task Queryは期限、前提と免除、元Routine、Activity/Schedule/Context参照を返す。Routine Queryは規則、最後の有効な完了回、未完了回、次回候補、基準日を返す。後続UIは元Recordへのリンクを使い、時間・支出を別正本として保存しない。

一覧はowner内UUID昇順のkeysetで、`items/total_count/has_more/next_cursor`を返す。cursorは所有者・一覧種別・正規化した条件と最後のIDを結んだ不透明な文字列であり、別の条件への流用は422で拒否する。署名付きの認可情報ではなく、認証とowner照合は別に行う。一回の件数変更はできる。合計件数は続き位置より前も含めた条件全体で計算する。Taskの取消済み・日付不明は明示フィルタで閲覧できる。日付不明と期間指定の同時指定、一覧種別と合わない状態値は拒否する。Contextの関連先置換は最大200件、関連一覧APIの一回取得は最大100件、詳細Queryへの埋込みは最大200件である。

GET経路は`/api/lp2/contexts`、`tasks`、`routines`、`context-records`。前3つは一覧または`id`による詳細を返す。Routine詳細には`as_of`が必要で、context-recordsには`context_id`を指定する。同名Queryの重複、未知のキー、一覧条件と詳細IDの混在は拒否する。`TaskListItem`に期限は含まず、`TaskDetailDto.task`で期限を返す。

## 検証と統合境界

専用テストはTaskのみの登録、期限不明/時刻/訂正、冪等再送、stale ref、循環・免除、同一owner/型FK、Context使用終了、分類非伝播、Routine延期・見送り・休止再開・取消、分類スナップショット、一覧の続き、途中失敗のロールバック、復元行の状態・循環を検証する。

`planningDetailTypes/planningSchemaSql/planningRecoveryRows/planningRecoveryTables/validatePlanningRecovery`は共通schema/recoveryへ登録済み。復元の型付き参照・状態・重複キー・循環の不整合は`invalid_recovery_facts`、422で拒否し、深い依存グラフも呼出しスタックを増やさず検査する。DBの遅延制約は変更されたRoutineまたは依存辺からだけ検査し、owner全体の推移閉包を毎行計算しない。タイムアウトを検証エラーへ読み替えず、応答不明の操作は元のキーで結果確認する。

最終固定ツリーで関連LP2全体253件成功・既存2件skip。うち本機能のDB関連36件（embedded 16件、実PostgreSQL 19件、深いグラフのvalidator 1件）とHTTP 6件を確認した。実PostgreSQLへの合成Task 2,000件・依存辺500件の復元は16,149msだった（当該環境の参考値）。型検査と変更全体のlintも成功。証拠はローカルの`.ai/test-results/planning/final-lp2-regression-3.log`等と対応するテストに残す。

独立Opus 5.5監査で、訂正時の省略値による消去、遅延制約の対象範囲、文書の未実装表記を修正し、再確認した。開始日訂正と明示再開日の区別も修正・試験・独立再確認済み。未公開の途中版で初期化した検証DBは再利用せず、この固定schemaで新しいDBを作る。画面と全族の本番規模復元、Goal・Procedureの完成は別ゲートである。
