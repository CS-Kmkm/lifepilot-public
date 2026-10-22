"use client";

import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { RefreshProblem, StatusBadge } from "../detail";
import { Field, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { domainLabels, domains, domainText, formatDate, statuses, todayIn, type Domain, type Status } from "../model";
import { GuardedLink as Link } from "../Shell";
import { DateField, RoutineForm, TaskForm } from "./forms";
import { ListState, Pager, PlanningStatus, StateBadge, usePlanningPages } from "./parts";
import {
  checkTaskFilter, defaultRoutineFilter, defaultTaskFilter, emptyRoutineDraft, emptyTaskDraft, estimateText, intendedText, routineCreatePayload, routineFilterText, routineHref,
  routineListUrl, routineStateLabels, routineStates, routineStateText, routineStatusLabels, ruleText, taskCreatePayload, taskFilterText, taskHref, taskListUrl, taskStateLabels,
  taskStates, taskStateText, taskStatusLabels, workspaceHref,
  type Page, type PlanningResult, type Routine, type RoutineContent, type RoutineFilter, type TaskContent, type TaskFilter, type TaskRow, type WorkspaceTab,
} from "./planning";
import "./planning.css";

const tabLabels: Record<WorkspaceTab, string> = { tasks: "タスク", routines: "繰返し" };
const tabOrder: WorkspaceTab[] = ["tasks", "routines"];

/**
 * /manage/tasks: Tasks and Routines, each with a quick add and a filtered, continued list. Both
 * panels stay mounted, so typed input survives switching between them and a new login.
 */
export function PlanningView() {
  const { state, notices, params, now } = useView();
  const [tab, setTab] = useState<WorkspaceTab>(() => params.get("tab") === "routines" ? "routines" : "tasks");
  const buttons = useRef<Partial<Record<WorkspaceTab, HTMLButtonElement | null>>>({});
  // "Today" of the shown page: the default start of a new Routine. Fixed per page across midnight (see ShownClock).
  const today = todayIn(state.tz, now);
  const keys = (event: KeyboardEvent) => {
    const index = tabOrder.indexOf(tab);
    const next = event.key === "ArrowRight" ? tabOrder[(index + 1) % tabOrder.length] : event.key === "ArrowLeft" ? tabOrder[(index + tabOrder.length - 1) % tabOrder.length]
      : event.key === "Home" ? tabOrder[0] : event.key === "End" ? tabOrder[tabOrder.length - 1] : null;
    if (!next) return;
    event.preventDefault();
    setTab(next);
    buttons.current[next]?.focus();
  };
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head lp2-page-head-compact">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">全体管理</p>
          <h1 className="lp2-display">タスク・習慣</h1>
          <p className="lp2-lede">やることと、繰り返す習慣を残します。日付や期限は必要なときだけ決められます。</p>
        </div>
      </header>
      <Notices notices={notices} />
      <div role="tablist" aria-label="表示するもの" className="lp2-plan-tabs" onKeyDown={keys}>
        {tabOrder.map(item => (
          <button key={item} ref={node => { buttons.current[item] = node; }} type="button" role="tab" id={`plan-tab-${item}`} aria-selected={tab === item}
            aria-controls={`plan-panel-${item}`} tabIndex={tab === item ? 0 : -1} onClick={() => setTab(item)}>{tabLabels[item]}</button>
        ))}
      </div>
      <div role="tabpanel" id="plan-panel-tasks" aria-labelledby="plan-tab-tasks" hidden={tab !== "tasks"}>
        <TaskWorkspace tz={state.tz} returnTo={workspaceHref(state.tz, "tasks")} />
      </div>
      <div role="tabpanel" id="plan-panel-routines" aria-labelledby="plan-tab-routines" hidden={tab !== "routines"}>
        <RoutineWorkspace tz={state.tz} today={today} returnTo={workspaceHref(state.tz, "routines")} />
      </div>
    </div>
  );
}

function focusLater(id: string) { requestAnimationFrame(() => document.getElementById(id)?.focus()); }

function TaskWorkspace({ tz, returnTo }: { tz: string; returnTo: string }) {
  // The applied conditions and their read live here, so a new Task reloads the list it belongs to.
  const [filter, setFilter] = useState<TaskFilter>(defaultTaskFilter);
  const url = taskListUrl(filter);
  const load = useLoad<Page<TaskRow>>(url);
  return (
    <div className="lp2-plan-layout">
      <section className="lp2-card lp2-stack lp2-plan-create" aria-labelledby="plan-task-create">
        <h2 id="plan-task-create">タスクを追加</h2>
        <p className="lp2-hint">タスク名だけで追加できます。日付・見積・期限は後から決めても構いません。</p>
        <TaskCreate tz={tz} returnTo={returnTo} onCreated={load.reload} />
      </section>
      <section className="lp2-card lp2-stack lp2-plan-list" aria-labelledby="plan-task-list">
        <TaskList tz={tz} returnTo={returnTo} filter={filter} onFilter={setFilter} url={url} load={load} />
      </section>
    </div>
  );
}
type Load<T> = ReturnType<typeof useLoad<T>>;

/** A saved Task is final: the form stays locked with a link to it until the person starts the next one. */
function TaskCreate({ tz, returnTo, onCreated }: { tz: string; returnTo: string; onCreated(): void }) {
  const command = useCommand();
  const [round, setRound] = useState(0);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);
  const initial = useMemo(() => emptyTaskDraft(tz), [tz]);
  const done = command.phase.kind === "done";
  const submit = (content: TaskContent) => {
    void command.send("task.create", key => taskCreatePayload(key, content), result => {
      setCreated({ id: (result as PlanningResult).task_id!, title: content.title });
      onCreated();
    });
  };
  const next = () => { command.reset(); setCreated(null); setRound(value => value + 1); focusLater("new-task-title"); };
  return (
    <TaskForm key={round} id="new-task" initial={initial} compact submitLabel="タスクを追加" locked={command.locked || done} saved={done} onSubmit={submit}>
      <PlanningStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={created && (
        <>
          <p>「{created.title}」を追加しました。</p>
          <div className="lp2-actions">
            <Link href={taskHref(created.id, tz, returnTo)} className="lp2-button">追加したタスクを開く</Link>
            <button type="button" className="lp2-button lp2-primary" onClick={next}>続けて追加する</button>
          </div>
        </>
      )} />
    </TaskForm>
  );
}

function TaskList({ tz, returnTo, filter, onFilter: setFilter, url, load }: { tz: string; returnTo: string; filter: TaskFilter; onFilter(next: TaskFilter): void; url: string; load: Load<Page<TaskRow>> }) {
  const [draft, setDraft] = useState<TaskFilter>(filter);
  const [filterError, setFilterError] = useState("");
  const { current, problem, reload, dataKey } = load;
  const set = (patch: Partial<TaskFilter>) => setDraft({ ...draft, ...patch });
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const error = checkTaskFilter(draft);
    setFilterError(error ?? "");
    if (error) return;
    if (taskListUrl(draft) === url) reload(); else setFilter(draft);
  };
  const isDefault = taskListUrl(filter) === taskListUrl(defaultTaskFilter);
  return (
    <>
      <div className="lp2-panel-head">
        <h2 id="plan-task-list">タスク</h2>
        <button type="button" className="lp2-button lp2-quiet" onClick={reload}>最新の内容を読み込む</button>
      </div>
      <div className="lp2-filters">
        <p className="lp2-meta" data-testid="task-conditions">表示中の条件: {taskFilterText(filter)}</p>
        <details>
          <summary>条件を変える</summary>
          <form className="lp2-stack" onSubmit={apply} noValidate>
            <div className="lp2-row">
              <SelectField id="task-filter-status" label="記録" value={draft.status} options={statuses.map(value => [value, taskStatusLabels[value]] as [string, string])} onChange={value => set({ status: value as Status })} />
              <SelectField id="task-filter-state" label="実行状態" value={draft.state} options={[["", "すべて"], ...taskStates.map(value => [value, taskStateLabels[value]] as [string, string])]} onChange={value => set({ state: value as TaskFilter["state"] })} />
              <SelectField id="task-filter-domain" label="領域" value={draft.domain} options={[["", "すべて"], ...domains.map(value => [value, domainLabels[value]] as [string, string])]} onChange={value => set({ domain: value as "" | Domain })} />
            </div>
            <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight">
              <legend>予定日</legend>
              <div className="lp2-segmented">
                {([["any", "指定しない"], ["dated", "日付ありのみ（期間も指定できます）"], ["undated", "日付なしのみ"]] as const).map(([value, label]) => (
                  <label key={value} htmlFor={`task-filter-dates-${value}`}>
                    <input id={`task-filter-dates-${value}`} type="radio" name="task-filter-dates" checked={draft.dates === value} onChange={() => set({ dates: value })} /><span>{label}</span>
                  </label>
                ))}
              </div>
              {draft.dates === "dated" && (
                <div className="lp2-row">
                  <DateField id="task-filter-from" label="期間の始まり（任意）" value={draft.from} onChange={from => set({ from })} />
                  <DateField id="task-filter-to" label="期間の終わり（任意）" value={draft.to} onChange={to => set({ to })} />
                </div>
              )}
            </fieldset>
            {filterError && <p role="alert" className="lp2-error">{filterError}</p>}
            <div className="lp2-actions">
              <button type="submit" className="lp2-button lp2-primary">この条件で表示</button>
              <button type="button" className="lp2-button lp2-quiet" onClick={() => { setDraft(defaultTaskFilter); setFilterError(""); setFilter(defaultTaskFilter); }}>条件を戻す</button>
            </div>
          </form>
        </details>
      </div>
      <RefreshProblem problem={problem} noun="タスクの一覧" onReload={reload} />
      <ListState outcome={current} noun="タスク" onReload={reload}>
        {page => <TaskPages key={dataKey ?? url} first={page} url={url} tz={tz} returnTo={returnTo} isDefault={isDefault} />}
      </ListState>
    </>
  );
}

function SelectField({ id, label, value, options, onChange }: { id: string; label: string; value: string; options: [string, string][]; onChange(value: string): void }) {
  return (
    <Field id={id} label={label}>
      <select id={id} value={value} onChange={event => onChange(event.target.value)}>
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
    </Field>
  );
}

function TaskPages({ first, url, tz, returnTo, isDefault }: { first: Page<TaskRow>; url: string; tz: string; returnTo: string; isDefault: boolean }) {
  const pages = usePlanningPages(first, url);
  if (!pages.items.length) return <p className="lp2-empty" data-testid="task-empty">{isDefault ? "まだタスクはありません。「タスクを追加」から、タスク名だけで追加できます。" : "この条件に合うタスクはありません。"}</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="task-list">
        {pages.items.map(task => <TaskItem key={task.id} task={task} tz={tz} returnTo={returnTo} />)}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId="task-count" />
    </>
  );
}

function TaskItem({ task, tz, returnTo }: { task: TaskRow; tz: string; returnTo: string }) {
  const cancelled = task.status !== "active";
  return (
    <li className="lp2-plan-item" data-cancelled={cancelled || undefined} data-testid="task-row">
      <div className="lp2-plan-item-main">
        <Link href={taskHref(task.id, tz, returnTo)} className="lp2-plan-item-title">{task.title}</Link>
        <p className="lp2-meta">予定日 {intendedText(task.intended_on)}・{estimateText(task.estimated_minutes)}・{domainText(task.domains)}</p>
        {task.routine_id && (
          <p className="lp2-meta">繰返しの回{task.occurrence_on ? `（${formatDate(task.occurrence_on)}の回）` : ""}・<Link href={routineHref(task.routine_id, tz, returnTo)}>元の繰返しを開く</Link></p>
        )}
      </div>
      <div className="lp2-plan-badges">
        <StateBadge text={taskStateText(task)} tone={task.state === "completed" ? "ok" : undefined} />
        {cancelled && <StatusBadge status={task.status} />}
      </div>
    </li>
  );
}

function RoutineWorkspace({ tz, today, returnTo }: { tz: string; today: string; returnTo: string }) {
  const [filter, setFilter] = useState<RoutineFilter>(defaultRoutineFilter);
  const url = routineListUrl(filter);
  const load = useLoad<Page<Routine>>(url);
  return (
    <div className="lp2-plan-layout">
      <section className="lp2-card lp2-stack lp2-plan-create" aria-labelledby="plan-routine-create">
        <h2 id="plan-routine-create">繰返しを追加</h2>
        <p className="lp2-hint">繰返しを作っても、タスクはまだ作りません。次の回は詳細画面の「次の一件を用意」で一件ずつ作ります。</p>
        <RoutineCreate tz={tz} today={today} returnTo={returnTo} onCreated={load.reload} />
      </section>
      <section className="lp2-card lp2-stack lp2-plan-list" aria-labelledby="plan-routine-list">
        <RoutineList tz={tz} returnTo={returnTo} filter={filter} onFilter={setFilter} url={url} load={load} />
      </section>
    </div>
  );
}

function RoutineCreate({ tz, today, returnTo, onCreated }: { tz: string; today: string; returnTo: string; onCreated(): void }) {
  const command = useCommand();
  const [round, setRound] = useState(0);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);
  const initial = useMemo(() => emptyRoutineDraft(today, tz), [today, tz]);
  const done = command.phase.kind === "done";
  const submit = (content: RoutineContent) => {
    void command.send("routine.create", key => routineCreatePayload(key, content), result => {
      setCreated({ id: (result as PlanningResult).routine_id!, title: content.title });
      onCreated();
    });
  };
  const next = () => { command.reset(); setCreated(null); setRound(value => value + 1); focusLater("new-routine-title"); };
  return (
    <RoutineForm key={round} id="new-routine" initial={initial} compact submitLabel="繰返しを追加" locked={command.locked || done} saved={done} onSubmit={submit}>
      <PlanningStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={created && (
        <>
          <p>「{created.title}」を追加しました。タスクはまだ作っていません。</p>
          <div className="lp2-actions">
            <Link href={routineHref(created.id, tz, returnTo)} className="lp2-button">追加した繰返しを開く</Link>
            <button type="button" className="lp2-button lp2-primary" onClick={next}>続けて追加する</button>
          </div>
        </>
      )} />
    </RoutineForm>
  );
}

function RoutineList({ tz, returnTo, filter, onFilter: setFilter, url, load }: { tz: string; returnTo: string; filter: RoutineFilter; onFilter(next: RoutineFilter): void; url: string; load: Load<Page<Routine>> }) {
  const [draft, setDraft] = useState<RoutineFilter>(filter);
  const { current, problem, reload, dataKey } = load;
  const set = (patch: Partial<RoutineFilter>) => setDraft({ ...draft, ...patch });
  const apply = (event: FormEvent) => {
    event.preventDefault();
    if (routineListUrl(draft) === url) reload(); else setFilter(draft);
  };
  const isDefault = url === routineListUrl(defaultRoutineFilter);
  return (
    <>
      <div className="lp2-panel-head">
        <h2 id="plan-routine-list">繰返し</h2>
        <button type="button" className="lp2-button lp2-quiet" onClick={reload}>最新の内容を読み込む</button>
      </div>
      <div className="lp2-filters">
        <p className="lp2-meta" data-testid="routine-conditions">表示中の条件: {routineFilterText(filter)}</p>
        <details>
          <summary>条件を変える</summary>
          <form className="lp2-stack" onSubmit={apply} noValidate>
            <div className="lp2-row">
              <SelectField id="routine-filter-status" label="記録" value={draft.status} options={statuses.map(value => [value, routineStatusLabels[value]] as [string, string])} onChange={value => set({ status: value as Status })} />
              <SelectField id="routine-filter-state" label="状態" value={draft.state} options={[["", "すべて"], ...routineStates.map(value => [value, routineStateLabels[value]] as [string, string])]} onChange={value => set({ state: value as RoutineFilter["state"] })} />
              <SelectField id="routine-filter-domain" label="領域" value={draft.domain} options={[["", "すべて"], ...domains.map(value => [value, domainLabels[value]] as [string, string])]} onChange={value => set({ domain: value as "" | Domain })} />
            </div>
            <p className="lp2-hint">繰返しの一覧は日付では絞り込みません。次の候補は各繰返しの詳細で確かめられます。</p>
            <div className="lp2-actions">
              <button type="submit" className="lp2-button lp2-primary">この条件で表示</button>
              <button type="button" className="lp2-button lp2-quiet" onClick={() => { setDraft(defaultRoutineFilter); setFilter(defaultRoutineFilter); }}>条件を戻す</button>
            </div>
          </form>
        </details>
      </div>
      <RefreshProblem problem={problem} noun="繰返しの一覧" onReload={reload} />
      <ListState outcome={current} noun="繰返し" onReload={reload}>
        {page => <RoutinePages key={dataKey ?? url} first={page} url={url} tz={tz} returnTo={returnTo} isDefault={isDefault} />}
      </ListState>
    </>
  );
}

function RoutinePages({ first, url, tz, returnTo, isDefault }: { first: Page<Routine>; url: string; tz: string; returnTo: string; isDefault: boolean }) {
  const pages = usePlanningPages(first, url);
  if (!pages.items.length) return <p className="lp2-empty" data-testid="routine-empty">{isDefault ? "まだ繰返しはありません。「繰返しを追加」から作れます。" : "この条件に合う繰返しはありません。"}</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="routine-list">
        {pages.items.map(routine => <RoutineItem key={routine.id} routine={routine} tz={tz} returnTo={returnTo} />)}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId="routine-count" />
    </>
  );
}

function RoutineItem({ routine, tz, returnTo }: { routine: Routine; tz: string; returnTo: string }) {
  const retired = routine.status !== "active";
  return (
    <li className="lp2-plan-item" data-cancelled={retired || undefined} data-testid="routine-row">
      <div className="lp2-plan-item-main">
        <Link href={routineHref(routine.id, tz, returnTo)} className="lp2-plan-item-title">{routine.title}</Link>
        <p className="lp2-meta">{ruleText(routine)}・{formatDate(routine.anchor_on)}から・{domainText(routine.domains)}</p>
      </div>
      <div className="lp2-plan-badges">
        <StateBadge text={routineStateText(routine)} tone={retired ? "off" : routine.state === "paused" ? "warn" : "ok"} />
      </div>
    </li>
  );
}
