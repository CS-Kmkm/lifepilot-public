# 目標・手続きの契約

対象は #85 のGoal・Procedureと #88 の共通操作。Task/Routine・Contextの正本へ接続し、目標・節目・進捗と、手続き・ステップ・外部の状態を別々に管理する。画面、実際の外部申請・契約解除・支払、全アプリの完成をこの基盤だけで完了とはしない。

## 正本と状態の独立性

Goal、進捗観測、節目、Procedure、ステップはそれぞれ独立したRecordである。owner/idの複合FK、revision、active/cancelled、確定度、出所は既存基盤を使う。Task関連と期限は専用の型付き関連表に置く。現在の関連を置き換えるときは関連行を入れ替えるが、Record本体は通常操作で物理削除しない。子Recordの親IDと自身のID・ownerは変更できない。

Task完了、ステップ完了、外部への提出・受理、Goal達成、支払、契約解除は別の事実である。いずれかを記録しても他を自動で完了しない。例えばTaskが完了でもステップは未確認でよく、外部では手続きが完了していてもアプリのステップが未確認なら、その両方を表示する。時間や金銭の別正本は作らない。

## Goal・進捗・節目

Goalの種類はachievement（達成）、maintenance（維持）、protection（保護）。実行状態はactive/paused/achieved、使用終了はRecordのcancelledで表す。達成日は不明ならnullでよく、未入力を今日の日付へ変換しない。達成以外の状態に達成日を指定することはできない。

任意の目標日、単位、数量を持つ。目標数量は既知なら0より大きい数、単位は数量があるときに必須である。数量・単位とも不明のまま始められる。進捗値は0以上10億以下・小数6桁以内の明示的な到達量で、差分の加算ではない。「30ページ」「40ページ」と観測しても70ページにはしない。進捗が不明なら観測を作らず、架空の0を保存しない。

新しい観測の単位は、設定済みのGoal単位と一致させる。Goal単位の訂正で過去の観測を塗り替えない。以前の単位の観測はその単位のまま訂正できるが、新しい単位へ変えるときは現在のGoal単位と照合する。比較には有効で本人が確認した同単位の最新観測だけを使う。観測日、登録時点、IDの順に比較し、同じ日の複数入力でも順序を確定する。

割合を出すのは、achievementで正の目標数量と同単位の観測があるときだけ。数量を小数6桁の整数へ換算して比を求め、表示用の割合は小数6桁へ四捨五入してnumberで返す。非常に大きな割合ではJavaScriptのnumber精度に従うため、小数6桁の完全な保持は保証しない。未設定の分母を補わず、maintenance/protectionには進捗率を作らない。目標を超える観測はそのまま表示でき、100%を超えてもGoalを自動達成にしない。節目のopen/reachedも明示操作で、Goalの状態を自動変更しない。到達日は不明ならnullである。

## Procedure・ステップ・期限

Procedureの状態はpreparing/submitted/waiting/completed。任意の受付番号等のreference、提出日、完了日を保存する。既知の日付は提出日≦完了日で、不明な日付はnullである。完了日はcompletedのときだけ指定できる。差戻し等で準備へ戻しても、提出した日を記録として保持することはできる。状態変更には日付の保持・訂正・不明をすべて明示する。

ステップはタイトル、任意メモ、表示位置、pending/done、任意Task参照を持つ。doneの日付は不明でもよく、pendingには実施日を入れない。同じ表示位置を許し、同順位はIDで安定して並べる。Taskは作成必須ではなく、参照先のTaskを完了してもステップの確認にはならない。

期限はTaskと同じnone/date/instant/unknown。予定の占有時間にしない。instantはIANAタイムゾーンと実在するオフセットを検証する。日付は`to_char`、時刻はepoch分で読み、DBのDateStyleやセッションTimeZoneに依存せず元のゾーンで表示する。

## Commandとref

外側一回のownerトランザクションとoperation_keyを使う。同一キー・同一の正規化入力は保存済み結果を返し、別の内容は拒否する。部分失敗時は本体・子・revision・操作結果をまとめてロールバックする。createだけ初期値を持ち、correctはstate、日付、note、domains、単位・数量、期限を含むすべての編集対象を明示する。

親の操作は親一件のref、子の作成は親のref、子の訂正・状態変更・取消は親と子のrefが必要である。子の更新は毎回親のrevisionも進める。Taskを関連付ける操作では選択したTaskのrefも必要。既存ステップはTaskを変更・解除するときだけでなく、状態変更・取消にも既存Taskのrefを含め、表示した関連状態が古ければ操作全体を止める。子の詳細Queryがその操作用refsを返す。

GoalのTask集合の置換にはGoalと、置換前・置換後のTaskの和集合の最新refが必要である。取消済みTaskやプレビューの続きにあるTaskを外すときも省略できない。`getGoal`の`task_link_refs`はGoalと関連中のすべてのTask（集合は最大200件）の操作用refを返す。復元データもGoalごとに最大200件とし、上限を超えた集合は拒否する。新しいTaskを加えるときはその最新refも追加する。`refs`はGoal単体用のままである。使用終了したGoalでは`set_tasks`による追加・解除・置換を認めず、既存のTask関連を保持する。

使用終了した親に新しい子は作らない。既に存在する有効な子の訂正・取消は可能で、親のrevisionも更新するが使用終了を取り消さない。使用終了したProcedureでも、既存ステップの履歴訂正として有効なTaskを新しく関連付けられる。これは新しいステップ作成や親の再開を意味しない。取消済みの子自体は再編集しない。取消済みTaskの既存参照は保持・解除できるが、新しく結び付けない。

Goal Commandは`goal.create/correct/set_state/retire/set_tasks`、`goal.progress.create/correct/cancel`、`goal.milestone.create/correct/set_state/cancel`。Procedure Commandは`procedure.create/correct/set_state/cancel`、`procedure.step.create/correct/set_state/cancel`の計20種である。

## Query・続き取得・出力復元

`Lp2GoalService`は親・進捗・節目の詳細/一覧と`listGoalTasks`を返す。`GoalDetailDto`のprogress/milestones/tasksはそれぞれ独立したPageである。詳細内のTaskプレビューは取消済みを含む全状態を対象にし、通常の一覧Queryではstatusを指定できる。プレビューのitemsだけを集合置換の入力に使わず、全関連と`task_link_refs`を確認する。`Lp2ProcedureService`は親・ステップの詳細/一覧を返す。親一覧には詳細だけの期限や子集合を約束せず、親詳細で期限と子Pageを返す。Taskプレビューはページ内でまとめて取得する。

各Pageはitems/total_count/has_more/next_cursorを返す。合計件数は続き位置の手前も含めた条件全体で数える。cursorは認可情報ではなく、owner・一覧の族・親ID・フィルタに結んだ不透明な続き位置である。他の条件への流用は422で拒否し、件数変更は許す。通常はUUID順、ステップは位置とIDの組で並べる。複数ページにまたがる固定スナップショットを保持するものではなく、途中で並び順を訂正した場合は先頭から確認し直す。

`advancedPlanningDetailTypes/SchemaSql/RecoveryRows/RecoveryTables/validateAdvancedPlanningRecovery`を共通基盤に登録する。現在の統合先は物理schema 8・export形式7である。新しい族、複合FK、関連、日付不明、状態、正確な数量、出所IDを出力し、空ownerへIDを変えず復元する。未知の版・型、不正な状態・数量・同owner参照・重複キーは明示的に拒否する。過去の単位と現在のGoal単位が違うこと自体は不正な復元ではない。

検証対象は状態の独立、未知値、割合の条件、単位訂正と履歴、全フィールド置換、stale ref/owner/型、再送・途中失敗、使用終了後の履歴、100件超の続き取得、期限のDST/DateStyle、実DBの競合、出所を含む出力→空owner復元である。試験・独立監査の結果は実行記録が出るまで未完了とし、手動・合成データの試験を外部申請や本番運用の証明にはしない。
