"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RecordRef } from "../api";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem, sameRefs, StatusBadge } from "../detail";
import { DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { certaintyLabel, detailHref, domainText, formatDate, isLocalDate, isUuid, todayIn, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { DateField, TaskForm } from "./forms";
import { DependencyEditor, LinkEditor } from "./links";
import { focusPlanning, LinkedTitle, PlanningStatus, restorePlanningFocus, StateBadge } from "./parts";
import {
  deadlineText, estimateText, intendedText, planningReturn, planningSelf, routineHref, routineUrl, taskActionPayload, taskCompletePayload, taskCorrectPayload,
  taskDependenciesPayload, taskDiffRows, taskDraftFrom, taskHref, taskLinksPayload, taskPostponePayload, taskSkipPayload, taskStateText, taskUrl, workspaceHref,
  type DependencyChoice, type RoutineDetail, type TaskContent, type TaskDetail,
} from "./planning";
import "./planning.css";
import { TaskSessions } from "../work-learning/TaskSessions";

type Step = "view" | "correct" | "confirm" | "complete" | "skip" | "postpone" | "reopen" | "cancel" | "dependencies" | "activities" | "schedules";

/** /records/task/[id]: one Task, what it waits on and is linked to, and its lifecycle on the same record. */
export function TaskDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const back = planningReturn(params.get("return"), now) ?? workspaceHref(state.tz);
  const valid = isUuid(id);
  const { outcome, current, problem, reload, dataKey } = useLoad<TaskDetail>(valid ? taskUrl(id) : null);
  if (!valid) return <Missing noun="タスク" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="タスク" onReload={reload} />
      <LoadState outcome={current} noun="タスク" back={back} onReload={reload}>
        {/* fresh: the shown Task answers the latest read, so its refs are current enough to start a Command from. */}
        {detail => <TaskBody key={detail.task.id} detail={detail} refreshKey={dataKey ?? ""} fresh={outcome?.kind === "ok"} reload={reload} state={state} today={todayIn(state.tz, now)} />}
      </LoadState>
    </div>
  );
}

const stateTone = (state: TaskDetail["task"]["state"]) => state === "completed" ? "ok" as const : undefined;

function TaskBody({ detail, refreshKey, fresh, reload, state, today }: { detail: TaskDetail; refreshKey: string; fresh: boolean; reload(): void; state: ViewState; today: string }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const trigger = useRef<HTMLElement | null>(null);
  const previousStep = useRef<Step>("view");
  useEffect(() => {
    const previous = previousStep.current;
    previousStep.current = step;
    if (step === "view") { if (previous !== "view") restorePlanningFocus(trigger.current, "lp2-task-title"); }
    else focusPlanning(previous === "confirm" && step === "correct" ? "correct-title" : `task-${step === "confirm" ? "correct" : step}-title`);
  }, [step]);
  // What an open action started from. Its refs are sent, so a refetch (after login or a conflict)
  // never silently turns an old edit into one against newer data: the person compares again first.
  const [base, setBase] = useState<TaskDetail | null>(null);
  const [proposed, setProposed] = useState<TaskContent | null>(null);
  const [date, setDate] = useState("");
  const [undated, setUndated] = useState(false);
  const [doneOn, setDoneOn] = useState("");
  const [dateError, setDateError] = useState("");
  const [message, setMessage] = useState<ReactNode>(null);
  const task = detail.task;
  const target = (base ?? detail).task;
  // Linked records can change without bumping the Task. Their revisions also belong to a
  // replacement-link command, so a reload must let that editor compare and rebase them.
  const linkRefs = (value: TaskDetail) => step === "activities" ? value.activities : step === "schedules" ? value.schedules : [];
  const drifted = base !== null && (!sameRefs(base.refs, detail.refs) || !sameRefs(linkRefs(base), linkRefs(detail)));
  // Another operation's change only once nothing of this page is pending (see MovedOn).
  const moved = drifted && !command.locked;
  const active = task.status === "active";
  const self = planningSelf("task", task.id, state.tz);
  const unmet = (base ?? detail).dependencies.filter(dep => !dep.waived && (dep.status !== "active" || dep.state !== "completed"));

  const open = (next: Step, initialDate = "") => {
    if (step === "view") trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    command.reset(); setMessage(null); setBase(detail); setProposed(null); setDate(initialDate); setUndated(false); setDateError("");
    setDoneOn(detail.task.completed_on ?? detail.task.skipped_on ?? ""); setStep(next);
  };
  const close = () => { setStep("view"); setBase(null); setProposed(null); };
  const finished = (text: ReactNode) => () => { close(); setMessage(text); reload(); };
  const rebase = () => { if (command.locked) return; command.reset(); setBase(detail); };
  const refs = (): RecordRef[] => base?.refs ?? [];
  const movedRef = useRef<HTMLDivElement>(null);
  const conflictCompared = moved && command.phase.kind === "rejected" && ["revision_conflict", "planning_conflict"].includes(command.phase.code);
  const status = !conflictCompared && <PlanningStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} conflictFirst />;
  const movedOn = drifted && <div ref={movedRef}><MovedOn noun="タスク" phase={command.phase} onRebase={rebase} /></div>;
  // Reloading removes the status that held the focused reload button: hand focus to the comparison that replaces it.
  useEffect(() => {
    if (conflictCompared && (document.activeElement === document.body || document.activeElement === null)) movedRef.current?.querySelector<HTMLElement>("button")?.focus();
  }, [conflictCompared]);
  const needDate = (value: string, label: string) => { const error = isLocalDate(value) ? "" : `${label}を入力してください。`; setDateError(error); return !error; };

  const confirmComplete = () => {
    if (!base || !needDate(date, "完了した日")) return;
    void command.send("task.complete", key => taskCompletePayload(key, target.id, refs(), date), finished(`${formatDate(date)}に完了したと記録しました。活動や支払いは作っていません。`));
  };
  const confirmSkip = () => {
    if (!base || !needDate(date, "見送った日")) return;
    void command.send("task.skip", key => taskSkipPayload(key, target.id, refs(), date), finished(`${formatDate(date)}に見送ったと記録しました。`));
  };
  const confirmPostpone = () => {
    if (!base || (!undated && !needDate(date, "新しい予定日"))) return;
    const next = undated ? null : date;
    void command.send("task.postpone", key => taskPostponePayload(key, target.id, refs(), next), finished(next ? `予定日を${formatDate(next)}に変えました。` : "予定日を外し、日付なしのタスクにしました。"));
  };
  const confirmReopen = () => { if (base) void command.send("task.reopen", key => taskActionPayload(key, target.id, refs()), finished("未完了に戻しました。")); };
  const confirmCancel = () => { if (base) void command.send("task.cancel", key => taskActionPayload(key, target.id, refs()), finished("取消しました。このタスクは取消済みとして残っています。")); };
  const doneField = target.state === "completed" ? "completed_on" : target.state === "skipped" ? "skipped_on" : null;
  const submitCorrection = (content: TaskContent) => {
    if (doneField && !needDate(doneOn, doneField === "completed_on" ? "完了した日" : "見送った日")) return;
    command.reset(); setProposed(content); setStep("confirm");
  };
  const doneRow = doneField && { label: doneField === "completed_on" ? "完了した日" : "見送った日", before: formatDate((doneField === "completed_on" ? target.completed_on : target.skipped_on) ?? doneOn),
    after: formatDate(doneOn), changed: (doneField === "completed_on" ? target.completed_on : target.skipped_on) !== doneOn };
  const rows = proposed ? [...taskDiffRows(target, proposed), ...(doneRow ? [doneRow] : [])] : [];
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    const dates = doneField === "completed_on" ? { completed_on: doneOn } : doneField === "skipped_on" ? { skipped_on: doneOn } : {};
    void command.send("task.correct", key => taskCorrectPayload(key, proposed, target.id, refs(), dates), finished("訂正しました。表示は保存された内容です。"));
  };
  const saveDependencies = (chosen: DependencyChoice[]) => {
    if (base) void command.send("task.set_dependencies", key => taskDependenciesPayload(key, target.id, refs(), chosen), finished("前提を保存しました。"));
  };
  const saveLinks = (kind: "activity" | "schedule") => (targets: RecordRef[]) => {
    if (base) void command.send(kind === "activity" ? "task.set_activities" : "task.set_schedules", key => taskLinksPayload(kind, key, target.id, refs(), targets),
      finished(kind === "activity" ? "関連する活動を保存しました。活動の時間や領域は変わっていません。" : "関連する予定を保存しました。予定の内容は変わっていません。"));
  };
  const editor = { locked: command.locked, moved, status, movedOn, refreshKey: `${refreshKey}:${command.phase.kind}`, onClose: close };

  return (
    <div className="lp2-layout">
      <div className="lp2-layout-main">
        <article className="lp2-card lp2-stack" aria-labelledby="lp2-task-title">
          <p className="lp2-kicker">タスク</p>
          <h1 id="lp2-task-title" tabIndex={-1}>{task.title} <StateBadge text={taskStateText(task)} tone={stateTone(task.state)} />{!active && <StatusBadge status={task.status} />}</h1>
          {message && <div role="status" className="lp2-notice lp2-success">{message}</div>}
          <dl className="lp2-facts">
            <div><dt>実行状態</dt><dd data-testid="task-state">{taskStateText(task)}</dd></div>
            <div><dt>予定日</dt><dd data-testid="task-intended">{intendedText(task.intended_on)}</dd></div>
            {task.routine_id && (
              <div><dt>繰返し</dt><dd data-testid="task-routine"><RoutineName id={task.routine_id} tz={state.tz} today={today} returnTo={self} />{task.occurrence_on && `の${formatDate(task.occurrence_on)}の回`}</dd></div>
            )}
            <div><dt>期限</dt><dd data-testid="task-deadline">{deadlineText(task.deadline)}</dd></div>
            <div><dt>見積</dt><dd data-testid="task-estimate">{estimateText(task.estimated_minutes)}</dd></div>
            <div><dt>領域</dt><dd data-testid="task-domains">{domainText(task.domains)}</dd></div>
            {task.note && <div><dt>メモ</dt><dd className="lp2-plan-note">{task.note}</dd></div>}
            {task.certainty !== "user_confirmed" && <div><dt>確かさ</dt><dd>{certaintyLabel(task.certainty)}</dd></div>}
          </dl>
          {!active && <p className="lp2-notice" data-testid="task-cancelled">このタスクは取消済みです。記録と前提・関連は履歴として残っています。変更はできません。</p>}
          {active && step === "view" && (
            <div className="lp2-stack lp2-stack-tight">
              <div className="lp2-actions">
                {task.state === "todo" ? (
                  <>
                    <button type="button" className="lp2-button lp2-primary" onClick={() => open("complete", today)} disabled={!fresh}>完了にする</button>
                    <button type="button" className="lp2-button" onClick={() => open("skip", today)} disabled={!fresh}>見送る</button>
                    <button type="button" className="lp2-button" onClick={() => open("postpone", task.intended_on ?? "")} disabled={!fresh}>予定日を変える</button>
                  </>
                ) : <button type="button" className="lp2-button" onClick={() => open("reopen")} disabled={!fresh}>未完了に戻す</button>}
                <button type="button" className="lp2-button" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
              </div>
              <div className="lp2-plan-danger">
                <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("cancel")} disabled={!fresh}>取消する</button>
                <span className="lp2-hint">取消済みとして残します（確認画面があります）。見送りとは別の操作です。</span>
              </div>
              {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
            </div>
          )}
        </article>

        {step === "complete" && (
          <ActionCard title="完了にする" id="complete">
            {movedOn}
            <DateField id="complete-date" label="完了した日" value={date} onChange={setDate} required error={dateError} disabled={command.locked} />
            <p className="lp2-hint">完了した日だけを記録します。かかった時間の活動や支払いは作りません。実績の時間は活動として記録し、「関連する活動」で結べます。</p>
            {unmet.length > 0 && (
              <div className="lp2-notice lp2-warn" data-testid="complete-blocked">
                <p>前提タスクのうち{unmet.length}件が完了していません: {unmet.map(dep => `「${dep.title}」`).join("")}</p>
                <p>完了にするには、前提を完了するか、前提を変えて理由を書いて免除してください。</p>
                <div><button type="button" className="lp2-button" onClick={() => open("dependencies")} disabled={command.locked}>前提を変える</button></div>
              </div>
            )}
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={confirmComplete} disabled={command.locked || moved || unmet.length > 0}>この日で完了にする</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </ActionCard>
        )}

        {step === "skip" && (
          <ActionCard title="見送る" id="skip">
            {movedOn}
            <DateField id="skip-date" label="見送った日" value={date} onChange={setDate} required error={dateError} disabled={command.locked} />
            <p className="lp2-hint">見送りは実施ではなく、取消とも違います。タスクは「見送り」として残ります。{target.routine_id ? "繰返しの前回の完了日は変わりません。" : ""}</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={confirmSkip} disabled={command.locked || moved}>この日で見送る</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </ActionCard>
        )}

        {step === "postpone" && (
          <ActionCard title="予定日を変える" id="postpone">
            {movedOn}
            <DateField id="postpone-date" label="新しい予定日" value={date} onChange={setDate} error={dateError} disabled={command.locked || undated} />
            <label className="lp2-plan-check" htmlFor="postpone-undated">
              <input id="postpone-undated" type="checkbox" checked={undated} onChange={event => setUndated(event.target.checked)} disabled={command.locked} />
              <span>日付なしにする</span>
            </label>
            <p className="lp2-hint">予定日だけを変えます。期限・内容は変わりません。{target.occurrence_on ? `繰返しの回の日付（${formatDate(target.occurrence_on)}）もそのままです。` : ""}</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={confirmPostpone} disabled={command.locked || moved}>予定日を変える</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </ActionCard>
        )}

        {step === "reopen" && (
          <ActionCard title="未完了に戻しますか？" id="reopen">
            {movedOn}
            <DiffTable caption="戻す前と戻した後" rows={[{ label: "実行状態", before: taskStateText(target), after: "未完了", changed: true }]} />
            <p>{target.state === "completed" ? "完了した日の記録は消えます。" : "見送った日の記録は消えます。"}{target.routine_id ? "同じ繰返しにほかの未完了の回があるときは戻せません。" : ""}</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={confirmReopen} disabled={command.locked || moved}>未完了に戻す</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </ActionCard>
        )}

        {step === "cancel" && (
          <ActionCard title="このタスクを取消しますか？" id="cancel">
            {movedOn}
            <DiffTable caption="取消前と取消後" rows={[
              { label: "タスク名", before: target.title, after: target.title, changed: false },
              { label: "記録", before: "有効", after: "取消済み", changed: true },
            ]} />
            <p>タスクは取消済みとして残り、前提・関連する活動や予定も消しません。取消は見送り（実施しなかったと記録する）とは別です。{target.routine_id ? "取消した回は、繰返しの次の回を用意する妨げになりません。" : ""}</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved}>取消する</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </ActionCard>
        )}

        {(step === "correct" || step === "confirm") && base && (
          <ActionCard title="このタスクを訂正" id="correct">
            <p className="lp2-muted">同じタスクを書き換えます。新しいタスクは作らず、実行状態も変えません。</p>
            {movedOn}
            <div hidden={step === "confirm"}>
              <TaskForm id="correct" initial={taskDraftFrom(target, state.tz)} submitLabel="変更内容を確認" locked={command.locked} onSubmit={submitCorrection} cancelLabel="訂正をやめる" onCancel={close}
                extra={doneField && (
                  <DateField id="correct-done" label={doneField === "completed_on" ? "完了した日" : "見送った日"} value={doneOn} onChange={setDoneOn} required error={dateError} disabled={command.locked} />
                )} />
            </div>
            {step === "confirm" && proposed && (
              <div className="lp2-stack">
                <DiffTable rows={rows} caption="訂正前と訂正後" />
                {rows.some(row => row.changed) ? (
                  <>
                    {status}
                    <div className="lp2-actions">
                      <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved}>この内容で訂正</button>
                      <button type="button" className="lp2-button" onClick={() => setStep("correct")} disabled={command.locked}>入力に戻る</button>
                    </div>
                  </>
                ) : (
                  <>
                    <p role="status">変更がありません。</p>
                    <div className="lp2-actions"><button type="button" className="lp2-button" onClick={() => setStep("correct")}>入力に戻る</button></div>
                  </>
                )}
              </div>
            )}
          </ActionCard>
        )}

        {step === "dependencies" && base && (
          <ActionCard title="前提タスクを変える" id="dependencies">
            <p className="lp2-muted">前提が完了していないと、このタスクは完了にできません。理由を書いて免除すると、前提を完了扱いにせずに完了できます。</p>
            <DependencyEditor base={base} {...editor} onSave={saveDependencies} />
          </ActionCard>
        )}
        {step === "activities" && base && (
          <ActionCard title="関連する活動を変える" id="activities">
            <p className="lp2-muted">すでに記録した活動を、このタスクの実績として結びます。活動の時間や領域は変わりません。</p>
            <LinkEditor kind="activity" base={base} tz={state.tz} defaultDay={target.intended_on ?? today} {...editor} onSave={saveLinks("activity")} />
          </ActionCard>
        )}
        {step === "schedules" && base && (
          <ActionCard title="関連する予定を変える" id="schedules">
            <p className="lp2-muted">すでに作った予定を、このタスクのために取った時間として結びます。予定の内容は変わりません。</p>
            <LinkEditor kind="schedule" base={base} tz={state.tz} defaultDay={target.intended_on ?? today} {...editor} onSave={saveLinks("schedule")} />
          </ActionCard>
        )}
      </div>

      <aside className="lp2-layout-aside" aria-label="前提と関連する記録">
        <section className="lp2-panel" aria-labelledby="task-deps-title">
          <div className="lp2-panel-head">
            <h2 id="task-deps-title">前提タスク</h2>
            {active && step === "view" && <button type="button" className="lp2-button lp2-quiet" onClick={() => open("dependencies")} disabled={!fresh}>前提を変える</button>}
          </div>
          {detail.dependencies.length ? (
            <ul className="lp2-plan-items" data-testid="task-dependencies">
              {detail.dependencies.map(dep => (
                <li key={dep.id} className="lp2-plan-item lp2-plan-item-stack" data-cancelled={dep.status !== "active" || undefined}>
                  <div className="lp2-plan-item-main">
                    <Link href={taskHref(dep.id, state.tz, self)} className="lp2-plan-item-title">{dep.title}</Link>
                    <span className="lp2-plan-badges"><StateBadge text={taskStateText({ state: dep.state, completed_on: null, skipped_on: null })} tone={stateTone(dep.state)} />{dep.status !== "active" && <StatusBadge status={dep.status} />}</span>
                  </div>
                  {dep.waived && <p className="lp2-meta">免除（理由: {dep.waiver_note}）</p>}
                </li>
              ))}
            </ul>
          ) : <p className="lp2-muted">前提はありません。</p>}
        </section>
        <LinkedPanel kind="activity" refs={detail.activities} state={state} self={self} canEdit={active && step === "view"} fresh={fresh} onEdit={() => open("activities")} />
        <LinkedPanel kind="schedule" refs={detail.schedules} state={state} self={self} canEdit={active && step === "view"} fresh={fresh} onEdit={() => open("schedules")} />
        <TaskSessions taskId={task.id} tz={state.tz} returnTo={self} />
        <section className="lp2-panel lp2-panel-quiet" aria-labelledby="task-contexts-title">
          <h2 id="task-contexts-title">文脈</h2>
          {detail.contexts.length ? (
            <ul className="lp2-list" data-testid="task-contexts">
              {detail.contexts.map(context => <li key={context.id}><Link href={`/records/context/${context.id}?tz=${encodeURIComponent(state.tz)}&return=${encodeURIComponent(self)}`}>{context.name}</Link>{context.status !== "active" && <span className="lp2-badge lp2-badge-off">使用終了</span>}</li>)}
            </ul>
          ) : <p className="lp2-muted">文脈とは結んでいません。</p>}
        </section>
      </aside>
    </div>
  );
}

function ActionCard({ title, id, children }: { title: string; id: string; children: ReactNode }) {
  return (
    <section className="lp2-card lp2-stack" aria-labelledby={`task-${id}-title`}>
      <h2 id={`task-${id}-title`} tabIndex={-1}>{title}</h2>
      {children}
    </section>
  );
}

function LinkedPanel({ kind, refs, state, self, canEdit, fresh, onEdit }: { kind: "activity" | "schedule"; refs: TaskDetail["activities"]; state: ViewState; self: string; canEdit: boolean; fresh: boolean; onEdit(): void }) {
  const name = kind === "activity" ? "活動" : "予定";
  return (
    <section className="lp2-panel" aria-labelledby={`task-${kind}-title`}>
      <div className="lp2-panel-head">
        <h2 id={`task-${kind}-title`}>関連する{name}</h2>
        {canEdit && <button type="button" className="lp2-button lp2-quiet" onClick={onEdit} disabled={!fresh}>{name}を結ぶ・外す</button>}
      </div>
      {refs.length ? (
        <ul className="lp2-plan-items" data-testid={`task-${kind}-links`}>
          {refs.map(ref => (
            <li key={ref.id} className="lp2-plan-item lp2-plan-item-stack" data-cancelled={ref.status !== "active" || undefined}>
              <LinkedTitle kind={kind} id={ref.id} />
              <span><Link href={detailHref(kind, ref.id, state, self)}>{name}を開く</Link>{ref.status !== "active" && <StatusBadge status={ref.status} />}</span>
            </li>
          ))}
        </ul>
      ) : <p className="lp2-muted">{kind === "activity" ? "結んでいる活動はありません。完了にしても活動は作りません。" : "結んでいる予定はありません。"}</p>}
    </section>
  );
}

/** The Routine this Task came from, read for its name only; reading never creates a Task. */
function RoutineName({ id, tz, today, returnTo }: { id: string; tz: string; today: string; returnTo: string }) {
  const { current } = useLoad<RoutineDetail>(routineUrl(id, today));
  const name = current?.kind === "ok" ? `「${current.data.routine.title}」` : "元の繰返し";
  return <Link href={routineHref(id, tz, returnTo)}>{name}</Link>;
}
