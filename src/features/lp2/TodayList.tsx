"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { TodayBill, TodayChore, TodayHabit, TodaySchedule, TodayTask, TodayView } from "@/contracts/lp2-today";
import type { HouseholdRecordResult } from "@/contracts/lp2-household";
import type { CommandResult, RecordRef } from "./api";
import { LoadState, useReportSettled } from "./detail";
import { parseMinutes, recordFromPlanPayload } from "./drafts";
import { CommandStatus, Field } from "./fields";
import { useCommand, useLoad } from "./hooks";
import { choreHref } from "./household/model";
import { detailHref, formatDate, formatMinutes, formatYen, hrefWith, type ViewState } from "./model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "./Shell";
import { useDisplaySettings } from "./settings/SettingsContext";
import { intervalLabel } from "./Timeline";
import { splitZoned } from "./zoned";

/**
 * Home's 「今日やること」 (#213, #230 B02): the day's reserved plans, open Tasks, habits, due chores, the review line and near
 * bills, read by one Query (GET /api/lp2/today). Each plan, Task, habit and chore row finishes its action here with the
 * existing Commands (useCommand: a resend reuses the key), then shows 済み with 取り消す. Rows done here stay in place
 * until the page is opened again; a recorded plan stays done after a reload through the Query's done flag. A refused
 * action (a conflict) offers to read the day again, after which the row acts on the current revisions.
 * An area at 使わない (#218, #231 B08) is not offered here: chores rows and 「家事の続き」 leave Home with the 家事 menu entry,
 * while the chores themselves, their direct URLs, search, export and totals stay as they are.
 */
type Row = { key: string; kind: "schedule"; item: TodaySchedule } | { key: string; kind: "task"; item: TodayTask }
  | { key: string; kind: "habit"; item: TodayHabit } | { key: string; kind: "chore"; item: TodayChore };
const rank = { schedule: 0, task: 1, habit: 2, chore: 3 } as const;
const rowsOf = (view: TodayView): Row[] => [
  ...view.schedules.items.map(item => ({ key: `schedule:${item.id}`, kind: "schedule" as const, item })),
  ...view.tasks.items.map(item => ({ key: `task:${item.id}`, kind: "task" as const, item })),
  ...view.habits.items.map(item => ({ key: `habit:${item.routine_id}`, kind: "habit" as const, item })),
  ...view.chores.items.map(item => ({ key: `chore:${item.chore_id}`, kind: "chore" as const, item })),
];
/** A newer read replaces each row's data; a row finished here that the read no longer lists stays where it was. */
function merge(previous: Row[] | null, next: Row[], done: ReadonlySet<string>): Row[] {
  if (!previous) return next;
  const fresh = new Map(next.map(row => [row.key, row]));
  const rows = previous.flatMap(row => fresh.get(row.key) ?? (done.has(row.key) ? [row] : []));
  const seen = new Set(rows.map(row => row.key));
  for (const row of next) {
    if (seen.has(row.key)) continue;
    let at = rows.length;
    while (at > 0 && rank[rows[at - 1].kind] > rank[row.kind]) at--;
    rows.splice(at, 0, row);
  }
  return rows;
}
/** Refs of one decision set: for each record, the highest revision any list knows. */
const mergeRefs = (...lists: RecordRef[][]) => {
  const refs = new Map<string, RecordRef>();
  for (const ref of lists.flat()) { const known = refs.get(ref.id); if (!known || known.revision < ref.revision) refs.set(ref.id, ref); }
  return [...refs.values()];
};
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const todayUrl = (day: string, tz: string) => `/api/lp2/today?${new URLSearchParams({ date: day, tz })}`;

type Changed = (now: "done" | "undone") => void;
/** today: the shown day is today in the view's timezone; another day is never called 今日. */
interface RowProps<T> { item: T; day: string; today: boolean; state: ViewState; here: string; onChanged: Changed; reload(): void }

/** Keyed by day and timezone by its parents: rows finished on one day never carry over to another. */
/** onSettled: whether the first read has answered, for what Home shows below the list (AfterLoad). */
export function TodayList({ day, today, state, here, title, onChanged, refresh, onSettled }: { day: string; today: boolean; state: ViewState; here: string; title: string; onChanged(): void; refresh: number; onSettled?(settled: boolean): void }) {
  const load = useLoad<TodayView>(todayUrl(day, state.tz));
  useReportSettled(load.current !== null, onSettled);
  // New Routine occurrences (useRoutineExtend) are read again.
  const reloadOnExtend = load.reload;
  useEffect(() => { if (refresh > 0) reloadOnExtend(); }, [refresh, reloadOnExtend]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const chores = useDisplaySettings().isAreaVisible("chores");
  const data = load.current?.kind === "ok" ? load.current.data : null;
  if (data && load.dataKey !== seen) { setSeen(load.dataKey); setRows(merge(rows, rowsOf(data), done)); }
  const reload = load.reload;
  const changed = useCallback((key: string, now: "done" | "undone") => {
    setDone(current => { const next = new Set(current); if (now === "done") next.add(key); else next.delete(key); return next; });
    onChanged();
    // An undone row needs its current refs before it can be finished again.
    if (now === "undone") reload();
  }, [onChanged, reload]);
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="lp2-today-title" data-testid="home-today">
      <h2 id="lp2-today-title">{title}</h2>
      <LoadState outcome={load.current} noun="今日やること" back={here} onReload={load.reload}>
        {view => {
          const shown = (rows ?? rowsOf(view)).filter(row => chores || row.kind !== "chore"), review = view.review && view.review.count > 0 ? view.review : null;
          if (!shown.length && !review && !view.bills.items.length) return <p className="lp2-empty" data-testid="home-today-empty">やることはありません。</p>;
          return (
            <>
              <ul className="lp2-rows lp2-today" data-testid="home-today-rows">
                {shown.map(row => {
                  const props = { day, today, state, here, reload, onChanged: (now: "done" | "undone") => changed(row.key, now) };
                  return row.kind === "schedule" ? <ScheduleRow key={row.key} item={row.item} {...props} />
                    : row.kind === "task" ? <TaskRow key={row.key} item={row.item} {...props} />
                    : row.kind === "habit" ? <HabitRow key={row.key} item={row.item} {...props} />
                    : <ChoreRow key={row.key} item={row.item} {...props} />;
                })}
                {review && <li className="lp2-row-item lp2-today-row" data-testid="today-review"><span className="lp2-row-main"><Link href="/records/review">確認待ち {review.count}件</Link><span className="lp2-meta">取り込んだ記録の確認</span></span></li>}
                {view.bills.items.map(bill => <BillRow key={bill.id} bill={bill} day={day} today={today} />)}
              </ul>
              <More view={view} state={state} chores={chores} />
            </>
          );
        }}
      </LoadState>
    </section>
  );
}

/** Each type is its own bounded read; a type with more rows than shown links to its full list. */
function More({ view, state, chores }: { view: TodayView; state: ViewState; chores: boolean }) {
  const links = [
    view.schedules.has_more && { href: hrefWith("/manage/calendar", { ...state, status: "active" }), label: "予定の続き" },
    view.tasks.has_more && { href: "/manage/tasks", label: "タスクの続き" },
    view.habits.has_more && { href: "/manage/tasks", label: "習慣の続き" },
    chores && view.chores.has_more && { href: "/domains/chores", label: "家事の続き" },
    view.bills.has_more && { href: "/manage/money?f-kind=bills", label: "請求の続き" },
  ].filter((link): link is { href: string; label: string } => !!link);
  return links.length ? <p className="lp2-actions">{links.map(link => <Link key={link.label} href={link.href}>{link.label}</Link>)}</p> : null;
}

/**
 * One row. When the row becomes done or is undone, focus moves to the first control of its actions (取り消す, or the
 * action again), so a keyboard or screen reader user is not left on a button that is gone.
 */
function RowShell({ id, done, title, meta, actions, status, testId, extra }: { id: string; done: boolean; title: ReactNode; meta: ReactNode; actions: ReactNode; status: ReactNode; testId: string; extra?: ReactNode }) {
  const rowRef = useRef<HTMLLIElement>(null), actionsRef = useRef<HTMLSpanElement>(null), previous = useRef(done);
  useEffect(() => {
    if (previous.current === done) return;
    previous.current = done;
    // Only when focus was in this row or was lost with its pressed button: a change read from elsewhere takes no focus.
    const active = document.activeElement;
    if (active && active !== document.body && !rowRef.current?.contains(active)) return;
    actionsRef.current?.querySelector<HTMLElement>("button:not([disabled]), a[href]")?.focus();
  }, [done]);
  return (
    <li ref={rowRef} className={`lp2-row-item lp2-today-row${done ? " lp2-today-done" : ""}`} data-testid={testId} data-done={done ? "true" : "false"}>
      <span className="lp2-row-main">
        <span id={id} className="lp2-row-title">{title}</span>
        <span className="lp2-meta">{meta}</span>
        {status}
      </span>
      <span ref={actionsRef} className="lp2-actions lp2-today-actions">{actions}</span>
      {extra}
    </li>
  );
}
const doneBadge = <span className="lp2-badge" data-testid="today-done">済み</span>;
/**
 * A Command's state in a row; a refused one (a conflict) offers to read the day again. Its message stays until the row's
 * new data arrives (useClearRefused), so the action is not pressed again with the revisions that were refused.
 */
function Status({ command, reload }: { command: ReturnType<typeof useCommand>; reload(): void }) {
  return <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
}
/** Clears refused (not pending or finished) Commands of a row when a newer read replaces the row's data. */
function useClearRefused(item: unknown, ...commands: ReturnType<typeof useCommand>[]) {
  const latest = useRef(commands);
  useEffect(() => { latest.current = commands; });
  const first = useRef(item);
  useEffect(() => {
    if (first.current === item) return;
    first.current = item;
    for (const command of latest.current) if (command.phase.kind === "rejected") command.reset();
  }, [item]);
}

function ScheduleRow({ item, day, state, here, onChanged, reload }: RowProps<TodaySchedule>) {
  const record = useCommand(), undo = useCommand();
  useClearRefused(item, record, undo);
  const [result, setResult] = useState<{ saved: CommandResult; text: string } | null>(null);
  // 「変えて記録」 in the row: the actual minutes, recorded as a duration on the plan's date (as on the plan's screen).
  const [changing, setChanging] = useState(false);
  const [minutes, setMinutes] = useState(""), [error, setError] = useState("");
  const typed = changing && minutes.trim() !== "";
  useUnsaved(typed);
  // Closing the form without recording returns focus to 変えて記録.
  const changeButton = useRef<HTMLButtonElement>(null), wasChanging = useRef(false);
  useEffect(() => { if (wasChanging.current && !changing) changeButton.current?.focus(); wasChanging.current = changing; }, [changing]);
  const done = result !== null || item.done, id = `today-schedule-${item.id}`, fieldId = `${id}-minutes`;
  const time = item.time.kind === "interval" ? intervalLabel(item.time.start, item.time.end, day, state.tz)
    : item.time.estimated_minutes === null ? "日付だけ（見積なし）" : `日付だけ（見積 ${formatMinutes(item.time.estimated_minutes)}）`;
  const planDate = item.time.kind === "date" ? item.time.local_date : splitZoned(item.time.start).date;
  const finished = (text: string) => (saved: CommandResult) => { setChanging(false); setMinutes(""); setResult({ saved, text }); onChanged("done"); };
  const asPlanned = () => void record.send("activity.record_from_schedule", key => recordFromPlanPayload(key, item.ref), finished("予定どおりの実績を記録しました。"));
  const close = () => { if (!confirmDiscard(typed)) return; setChanging(false); setMinutes(""); setError(""); if (!record.locked) record.reset(); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (record.locked) return;
    const value = parseMinutes(minutes);
    if (value === null) { setError("実際の時間を1〜1440の分数で入力してください。"); return; }
    setError("");
    void record.send("activity.record_from_schedule", key => recordFromPlanPayload(key, item.ref, value), finished(`${formatMinutes(value)}の実績を記録しました。`));
  };
  const cancel = () => {
    const activity = result?.saved.activity_id;
    if (!activity || !result) return;
    void undo.send("activity.cancel", key => ({ operation_key: key, activity_id: activity, expected_revisions: result.saved.refs }), () => { record.reset(); undo.reset(); setResult(null); onChanged("undone"); });
  };
  const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); } };
  return (
    <RowShell id={id} done={done} testId="today-schedule" title={<Link href={detailHref("schedule", item.id, state, here)}>{item.title}</Link>} meta={<>予定・{time}</>}
      status={<>
        {result && <p role="status" className="lp2-today-note">{result.text}</p>}
        {!changing && <Status command={record} reload={reload} />}
        <Status command={undo} reload={reload} />
      </>}
      actions={done ? <>{doneBadge}{result && <button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={cancel} disabled={undo.locked}>取り消す</button>}</>
        : changing ? null : <>
          <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={asPlanned} disabled={record.locked}>予定どおり</button>
          <button ref={changeButton} type="button" className="lp2-button" aria-describedby={id} onClick={() => { record.reset(); setChanging(true); }} disabled={record.locked}>変えて記録</button>
        </>}
      extra={changing && !done && (
        <form className="lp2-stack lp2-today-form" onSubmit={submit} onKeyDown={escape} noValidate aria-label={`${item.title}を時間を変えて記録`}>
          <Field id={fieldId} label="実際にかかった時間（分）" hint={`内容と領域は予定のまま、${formatDate(planDate)}の時刻なしの記録になります。予定はそのまま残ります。`} error={error}>
            <input id={fieldId} type="number" inputMode="numeric" min={1} max={1440} step={1} required autoFocus value={minutes} disabled={record.locked}
              onChange={event => setMinutes(event.target.value)} aria-invalid={!!error} aria-describedby={`${fieldId}-hint${error ? ` ${fieldId}-error` : ""}`} />
          </Field>
          <Status command={record} reload={reload} />
          <div className="lp2-actions">
            <button type="submit" className="lp2-button lp2-primary" disabled={record.locked}>記録する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={record.locked}>やめる</button>
          </div>
        </form>
      )} />
  );
}

const dayWord = (today: boolean) => today ? "今日" : "この日";
const reasonText = (task: TodayTask, day: string, today: boolean) => {
  const due = task.deadline?.kind === "date" ? formatDate(task.deadline.due_on) : task.deadline ? task.deadline.due_at.replace("T", " ").slice(0, 16) : "";
  return task.reason === "overdue" ? `期限切れ（${due}）` : task.reason === "due" ? (task.deadline?.kind === "instant" ? `期限 ${due}` : `${dayWord(today)}が期限`) : `予定日 ${formatDate(task.intended_on ?? day)}`;
};
type TaskOutcome = { kind: "complete" | "postpone"; task_id: string; refs: RecordRef[]; base: RecordRef[]; intended_on: string | null };
/** 完了 / 延期 of an open Task and their undo (task.reopen, or task.postpone back to the earlier intended day). */
function useTaskActions(item: unknown, day: string, onChanged: Changed) {
  const action = useCommand(), undo = useCommand();
  useClearRefused(item, action, undo);
  const [result, setResult] = useState<TaskOutcome | null>(null);
  // Revisions written by an undo, used until the day is read again (the higher revision of each record wins).
  const [undone, setUndone] = useState<RecordRef[]>([]);
  const complete = (task_id: string, base: RecordRef[], intended_on: string | null) => {
    const refs = mergeRefs(base, undone);
    void action.send("task.complete", key => ({ operation_key: key, task_id, expected_revisions: refs, completed_on: day }),
      saved => { setResult({ kind: "complete", task_id, refs: saved.refs, base: refs, intended_on }); onChanged("done"); });
  };
  const postpone = (task_id: string, base: RecordRef[], intended_on: string | null) => {
    const refs = mergeRefs(base, undone);
    void action.send("task.postpone", key => ({ operation_key: key, task_id, expected_revisions: refs, intended_on: plusDays(day, 1) }),
      saved => { setResult({ kind: "postpone", task_id, refs: saved.refs, base: refs, intended_on }); onChanged("done"); });
  };
  const restore = () => {
    if (!result) return;
    const expected = mergeRefs(result.base, result.refs);
    const back = (saved: CommandResult) => { action.reset(); undo.reset(); setUndone(mergeRefs(expected, saved.refs)); setResult(null); onChanged("undone"); };
    if (result.kind === "complete") void undo.send("task.reopen", key => ({ operation_key: key, task_id: result.task_id, expected_revisions: expected }), back);
    else void undo.send("task.postpone", key => ({ operation_key: key, task_id: result.task_id, expected_revisions: expected, intended_on: result.intended_on }), back);
  };
  const note = result && <p role="status" className="lp2-today-note">{result.kind === "complete" ? "完了にしました。" : `${formatDate(plusDays(day, 1))}に延期しました。`}</p>;
  return { action, undo, result, complete, postpone, restore, note };
}

function TaskRow({ item, day, today, state, here, onChanged, reload }: RowProps<TodayTask>) {
  const { action, undo, result, complete, postpone, restore, note } = useTaskActions(item, day, onChanged);
  const id = `today-task-${item.id}`;
  return (
    <RowShell id={id} done={result !== null} testId="today-task" title={<Link href={`/records/task/${item.id}?${new URLSearchParams({ tz: state.tz, return: here })}`}>{item.title}</Link>}
      meta={<>タスク・{item.reason === "overdue" ? <span className="lp2-badge lp2-badge-warn">{reasonText(item, day, today)}</span> : reasonText(item, day, today)}</>}
      status={<>{note}<Status command={action} reload={reload} /><Status command={undo} reload={reload} /></>}
      actions={result ? <>{doneBadge}<button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={restore} disabled={undo.locked}>取り消す</button></> : <>
        <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={() => complete(item.id, item.refs, item.intended_on)} disabled={action.locked}>完了</button>
        <button type="button" className="lp2-button" aria-describedby={id} onClick={() => postpone(item.id, item.refs, item.intended_on)} disabled={action.locked}>延期</button>
      </>} />
  );
}

/**
 * A habit's day. A pending occurrence is finished like a Task. An occurrence not made yet is made first
 * (routine.materialize_next) and then completed with the made Task's refs: two existing Commands. If the second one
 * fails, the made occurrence stays and 完了 completes it, never making another one.
 */
function HabitRow({ item, day, today, state, here, onChanged, reload }: RowProps<TodayHabit>) {
  const { action, undo, result, complete, postpone, restore, note } = useTaskActions(item, day, onChanged);
  const make = useCommand();
  useClearRefused(item, make);
  const [made, setMade] = useState<{ task_id: string; refs: RecordRef[] } | null>(null);
  const id = `today-habit-${item.routine_id}`;
  const occurrence = item.target.kind === "occurrence" ? { task_id: item.target.task_id, refs: item.refs } : made;
  const finish = () => {
    if (occurrence) { complete(occurrence.task_id, occurrence.refs, item.target.kind === "occurrence" ? item.intended_on : day); return; }
    void make.send("routine.materialize_next", key => ({ operation_key: key, routine_id: item.routine_id, expected_revisions: item.refs, as_of: day }), saved => {
      const task_id = (saved as CommandResult & { task_id: string }).task_id, next = { task_id, refs: saved.refs };
      setMade(next);
      complete(task_id, saved.refs, day);
    });
  };
  const when = item.target.kind === "occurrence" && item.on < day ? `${formatDate(item.on)}の回（まだ済んでいません）` : `${dayWord(today)}の回`;
  return (
    <RowShell id={id} done={result !== null} testId="today-habit" title={<Link href={`/records/routine/${item.routine_id}?${new URLSearchParams({ tz: state.tz, return: here })}`}>{item.title}</Link>}
      meta={<>習慣・{when}</>}
      status={<>{note}<Status command={make} reload={reload} /><Status command={action} reload={reload} /><Status command={undo} reload={reload} /></>}
      actions={result ? <>{doneBadge}<button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={restore} disabled={undo.locked}>取り消す</button></> : <>
        <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={finish} disabled={make.locked || action.locked}>完了</button>
        {item.target.kind === "occurrence" && <button type="button" className="lp2-button" aria-describedby={id} onClick={() => postpone(item.target.kind === "occurrence" ? item.target.task_id : "", item.refs, item.intended_on)} disabled={action.locked}>延期</button>}
      </>} />
  );
}

function ChoreRow({ item, day, state, here, onChanged, reload }: RowProps<TodayChore>) {
  const record = useCommand(), undo = useCommand();
  useClearRefused(item, record, undo);
  const [result, setResult] = useState<HouseholdRecordResult | null>(null);
  const id = `today-chore-${item.chore_id}`;
  // After an undo the chore's target (the reopened occurrence) and its refs come only from the next read of the day:
  // 実施した pressed before that read arrives waits for it and then records with the new target.
  const stale = useRef(false), queued = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const send = () => void record.send("household.record", key => ({ operation_key: key, expected_revisions: item.refs, chore_id: item.chore_id, completed_on: day, target: item.target, activity: { action: "none" }, products: [] }),
    saved => { setResult(saved as unknown as HouseholdRecordResult); onChanged("done"); });
  const latestSend = useRef(send);
  useEffect(() => { latestSend.current = send; });
  const seenItem = useRef(item);
  useEffect(() => {
    if (seenItem.current === item) return;
    seenItem.current = item;
    if (!stale.current) return;
    stale.current = false;
    if (queued.current) { queued.current = false; setWaiting(false); latestSend.current(); }
  }, [item]);
  const perform = () => { if (stale.current) { queued.current = true; setWaiting(true); return; } send(); };
  const reopen = () => {
    if (!result) return;
    void undo.send("task.reopen", key => ({ operation_key: key, task_id: result.task_id, expected_revisions: result.task.refs }), () => { stale.current = true; record.reset(); undo.reset(); setResult(null); onChanged("undone"); });
  };
  const last = result ? day : item.last_performed_on, next = result ? result.routine?.next_candidate ?? null : item.next_on;
  return (
    <RowShell id={id} done={result !== null} testId="today-chore" title={<Link href={choreHref(item.chore_id, state, here)}>{item.name}</Link>}
      meta={<>家事・前回 <span data-testid="today-chore-last">{last ? formatDate(last) : "なし"}</span>・{!result && item.target.kind === "occurrence" ? "未完了の回 " : "次回 "}<span data-testid="today-chore-next">{next ? formatDate(next) : "なし"}</span></>}
      status={<>
        {result && <p role="status" className="lp2-today-note">実施を記録しました。</p>}
        {waiting && <p role="status" className="lp2-today-note">最新の内容を読み込んでから記録します…</p>}
        <Status command={record} reload={reload} />
        <Status command={undo} reload={reload} />
      </>}
      actions={result ? <>{doneBadge}<button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={reopen} disabled={undo.locked}>取り消す</button></>
        : <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={perform} disabled={record.locked || waiting}>実施した</button>} />
  );
}

function BillRow({ bill, day, today }: { bill: TodayBill; day: string; today: boolean }) {
  return (
    <li className="lp2-row-item lp2-today-row" data-testid="today-bill">
      <span className="lp2-row-main">
        <Link href={`/manage/money?f-kind=bills&f-status=all&f-id=${bill.id}`}>{bill.title}</Link>
        <span className="lp2-meta">請求・{bill.due_on === day ? `${dayWord(today)}が期限` : `期限 ${formatDate(bill.due_on)}`}・残り {formatYen(Number(bill.outstanding_amount))}{bill.overdue && <span className="lp2-badge lp2-badge-warn">期限切れ</span>}</span>
      </span>
    </li>
  );
}
