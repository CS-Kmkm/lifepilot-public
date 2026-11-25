"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { TodayBill, TodayChore, TodaySchedule, TodayTask, TodayView } from "@/contracts/lp2-today";
import type { HouseholdRecordResult } from "@/contracts/lp2-household";
import type { CommandResult, RecordRef } from "./api";
import { LoadState } from "./detail";
import { recordFromPlanPayload } from "./drafts";
import { CommandStatus } from "./fields";
import { useCommand, useLoad } from "./hooks";
import { choreHref } from "./household/model";
import { detailHref, formatDate, formatMinutes, formatYen, hrefWith, type ViewState } from "./model";
import { GuardedLink as Link } from "./Shell";
import { intervalLabel } from "./Timeline";

/**
 * Home's 「今日やること」 (#213): the day's reserved plans, open Tasks, due chores, the review line and near bills, read by
 * one Query (GET /api/lp2/today). Each plan, Task and chore row finishes its action here with one Command operation
 * (useCommand: a resend reuses the key), then shows 済み with 取り消す. Rows done here stay in place until the page is
 * opened again; a recorded plan stays done after a reload through the Query's done flag.
 */
type Row = { key: string; kind: "schedule"; item: TodaySchedule } | { key: string; kind: "task"; item: TodayTask } | { key: string; kind: "chore"; item: TodayChore };
const rank = { schedule: 0, task: 1, chore: 2 } as const;
const rowsOf = (view: TodayView): Row[] => [
  ...view.schedules.items.map(item => ({ key: `schedule:${item.id}`, kind: "schedule" as const, item })),
  ...view.tasks.items.map(item => ({ key: `task:${item.id}`, kind: "task" as const, item })),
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
/** Refs of one decision set, the later revision of the same record winning. */
const mergeRefs = (...lists: RecordRef[][]) => [...new Map(lists.flat().map(ref => [ref.id, ref])).values()];
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const todayUrl = (day: string, tz: string) => `/api/lp2/today?${new URLSearchParams({ date: day, tz })}`;

export function TodayList({ day, state, here, title, onChanged, refresh }: { day: string; state: ViewState; here: string; title: string; onChanged(): void; refresh: number }) {
  const load = useLoad<TodayView>(todayUrl(day, state.tz));
  // New Routine occurrences (useRoutineExtend) are read again.
  const reloadOnExtend = load.reload;
  useEffect(() => { if (refresh > 0) reloadOnExtend(); }, [refresh, reloadOnExtend]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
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
          const shown = rows ?? rowsOf(view), review = view.review && view.review.count > 0 ? view.review : null;
          if (!shown.length && !review && !view.bills.items.length) return <p className="lp2-empty" data-testid="home-today-empty">やることはありません。</p>;
          return (
            <>
              <ul className="lp2-rows lp2-today" data-testid="home-today-rows">
                {shown.map(row => row.kind === "schedule" ? <ScheduleRow key={row.key} item={row.item} day={day} state={state} here={here} onChanged={now => changed(row.key, now)} />
                  : row.kind === "task" ? <TaskRow key={row.key} item={row.item} day={day} state={state} here={here} onChanged={now => changed(row.key, now)} />
                  : <ChoreRow key={row.key} item={row.item} day={day} state={state} here={here} onChanged={now => changed(row.key, now)} />)}
                {review && <li className="lp2-row-item lp2-today-row" data-testid="today-review"><span className="lp2-row-main"><Link href="/records/review">確認待ち {review.count}件</Link></span></li>}
                {view.bills.items.map(bill => <BillRow key={bill.id} bill={bill} day={day} />)}
              </ul>
              <More view={view} state={state} />
            </>
          );
        }}
      </LoadState>
    </section>
  );
}

/** Each type is its own bounded read; a type with more rows than shown links to its full list. */
function More({ view, state }: { view: TodayView; state: ViewState }) {
  const links = [
    view.schedules.has_more && { href: hrefWith("/manage/calendar", { ...state, status: "active" }), label: "予定の続き" },
    view.tasks.has_more && { href: "/manage/tasks", label: "タスクの続き" },
    view.chores.has_more && { href: "/domains/chores", label: "家事の続き" },
    view.bills.has_more && { href: "/manage/money?f-kind=bills", label: "請求の続き" },
  ].filter((link): link is { href: string; label: string } => !!link);
  return links.length ? <p className="lp2-actions">{links.map(link => <Link key={link.label} href={link.href}>{link.label}</Link>)}</p> : null;
}

function RowShell({ id, done, title, meta, actions, status, testId }: { id: string; done: boolean; title: ReactNode; meta: ReactNode; actions: ReactNode; status: ReactNode; testId: string }) {
  return (
    <li className={`lp2-row-item lp2-today-row${done ? " lp2-today-done" : ""}`} data-testid={testId} data-done={done ? "true" : "false"}>
      <span className="lp2-row-main">
        <span id={id} className="lp2-row-title">{title}</span>
        <span className="lp2-meta">{meta}</span>
        {status}
      </span>
      <span className="lp2-actions lp2-today-actions">{actions}</span>
    </li>
  );
}
const doneBadge = <span className="lp2-badge" data-testid="today-done">済み</span>;

function ScheduleRow({ item, day, state, here, onChanged }: { item: TodaySchedule; day: string; state: ViewState; here: string; onChanged(now: "done" | "undone"): void }) {
  const record = useCommand(), undo = useCommand();
  const [result, setResult] = useState<CommandResult | null>(null);
  const done = result !== null || item.done, id = `today-schedule-${item.id}`;
  const time = item.time.kind === "interval" ? intervalLabel(item.time.start, item.time.end, day, state.tz)
    : item.time.estimated_minutes === null ? "日付だけ（見積なし）" : `日付だけ（見積 ${formatMinutes(item.time.estimated_minutes)}）`;
  const asPlanned = () => void record.send("activity.record_from_schedule", key => recordFromPlanPayload(key, item.ref), saved => { setResult(saved); onChanged("done"); });
  const cancel = () => {
    if (!result?.activity_id) return;
    void undo.send("activity.cancel", key => ({ operation_key: key, activity_id: result.activity_id, expected_revisions: result.refs }), () => { record.reset(); undo.reset(); setResult(null); onChanged("undone"); });
  };
  return (
    <RowShell id={id} done={done} testId="today-schedule" title={<Link href={detailHref("schedule", item.id, state, here)}>{item.title}</Link>} meta={<>予定・{time}</>}
      status={<>
        {result && <p role="status" className="lp2-today-note">予定どおりの実績を記録しました。</p>}
        <CommandStatus phase={record.phase} onRetry={() => void record.retry()} onResolve={() => void record.resolveUnknown()} />
        <CommandStatus phase={undo.phase} onRetry={() => void undo.retry()} onResolve={() => void undo.resolveUnknown()} />
      </>}
      actions={done ? <>{doneBadge}{result && <button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={cancel} disabled={undo.locked}>取り消す</button>}</> : <>
        <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={asPlanned} disabled={record.locked}>予定どおり</button>
        <Link className="lp2-button" href={detailHref("schedule", item.id, state, here)} aria-describedby={id}>変えて記録</Link>
      </>} />
  );
}

const reasonText = (task: TodayTask, day: string) => {
  const due = task.deadline?.kind === "date" ? formatDate(task.deadline.due_on) : task.deadline ? task.deadline.due_at.replace("T", " ").slice(0, 16) : "";
  return task.reason === "overdue" ? `期限切れ（${due}）` : task.reason === "due" ? (task.deadline?.kind === "instant" ? `期限 ${due}` : "今日が期限") : `予定日 ${formatDate(task.intended_on ?? day)}`;
};
function TaskRow({ item, day, state, here, onChanged }: { item: TodayTask; day: string; state: ViewState; here: string; onChanged(now: "done" | "undone"): void }) {
  const action = useCommand(), undo = useCommand();
  const [result, setResult] = useState<{ kind: "complete" | "postpone"; refs: RecordRef[] } | null>(null);
  const id = `today-task-${item.id}`;
  const complete = () => void action.send("task.complete", key => ({ operation_key: key, task_id: item.id, expected_revisions: item.refs, completed_on: day }), saved => { setResult({ kind: "complete", refs: saved.refs }); onChanged("done"); });
  const postpone = () => void action.send("task.postpone", key => ({ operation_key: key, task_id: item.id, expected_revisions: item.refs, intended_on: plusDays(day, 1) }), saved => { setResult({ kind: "postpone", refs: saved.refs }); onChanged("done"); });
  const restore = () => {
    if (!result) return;
    const expected = mergeRefs(item.refs, result.refs), back = () => { action.reset(); undo.reset(); setResult(null); onChanged("undone"); };
    if (result.kind === "complete") void undo.send("task.reopen", key => ({ operation_key: key, task_id: item.id, expected_revisions: expected }), back);
    else void undo.send("task.postpone", key => ({ operation_key: key, task_id: item.id, expected_revisions: expected, intended_on: item.intended_on }), back);
  };
  return (
    <RowShell id={id} done={result !== null} testId="today-task" title={<Link href={`/records/task/${item.id}?${new URLSearchParams({ tz: state.tz, return: here })}`}>{item.title}</Link>}
      meta={<>タスク・{reasonText(item, day)}</>}
      status={<>
        {result && <p role="status" className="lp2-today-note">{result.kind === "complete" ? "完了にしました。" : `${formatDate(plusDays(day, 1))}に延期しました。`}</p>}
        <CommandStatus phase={action.phase} onRetry={() => void action.retry()} onResolve={() => void action.resolveUnknown()} />
        <CommandStatus phase={undo.phase} onRetry={() => void undo.retry()} onResolve={() => void undo.resolveUnknown()} />
      </>}
      actions={result ? <>{doneBadge}<button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={restore} disabled={undo.locked}>取り消す</button></> : <>
        <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={complete} disabled={action.locked}>完了</button>
        <button type="button" className="lp2-button" aria-describedby={id} onClick={postpone} disabled={action.locked}>延期</button>
      </>} />
  );
}

function ChoreRow({ item, day, state, here, onChanged }: { item: TodayChore; day: string; state: ViewState; here: string; onChanged(now: "done" | "undone"): void }) {
  const record = useCommand(), undo = useCommand();
  const [result, setResult] = useState<HouseholdRecordResult | null>(null);
  const id = `today-chore-${item.chore_id}`;
  const perform = () => void record.send("household.record", key => ({ operation_key: key, expected_revisions: item.refs, chore_id: item.chore_id, completed_on: day, target: item.target, activity: { action: "none" }, products: [] }),
    saved => { setResult(saved as unknown as HouseholdRecordResult); onChanged("done"); });
  const reopen = () => {
    if (!result) return;
    void undo.send("task.reopen", key => ({ operation_key: key, task_id: result.task_id, expected_revisions: result.task.refs }), () => { record.reset(); undo.reset(); setResult(null); onChanged("undone"); });
  };
  const last = result ? day : item.last_performed_on, next = result ? result.routine?.next_candidate ?? null : item.next_on;
  return (
    <RowShell id={id} done={result !== null} testId="today-chore" title={<Link href={choreHref(item.chore_id, state, here)}>{item.name}</Link>}
      meta={<>家事・前回 <span data-testid="today-chore-last">{last ? formatDate(last) : "なし"}</span>・{!result && item.target.kind === "occurrence" ? "未完了の回 " : "次回 "}<span data-testid="today-chore-next">{next ? formatDate(next) : "なし"}</span></>}
      status={<>
        {result && <p role="status" className="lp2-today-note">実施を記録しました。</p>}
        <CommandStatus phase={record.phase} onRetry={() => void record.retry()} onResolve={() => void record.resolveUnknown()} />
        <CommandStatus phase={undo.phase} onRetry={() => void undo.retry()} onResolve={() => void undo.resolveUnknown()} />
      </>}
      actions={result ? <>{doneBadge}<button type="button" className="lp2-button lp2-quiet" aria-describedby={id} onClick={reopen} disabled={undo.locked}>取り消す</button></>
        : <button type="button" className="lp2-button lp2-primary" aria-describedby={id} onClick={perform} disabled={record.locked}>実施した</button>} />
  );
}

function BillRow({ bill, day }: { bill: TodayBill; day: string }) {
  return (
    <li className="lp2-row-item lp2-today-row" data-testid="today-bill">
      <span className="lp2-row-main">
        <Link href={`/manage/money?f-kind=bills&f-status=all&f-id=${bill.id}`}>{bill.title}</Link>
        <span className="lp2-meta">請求・{bill.due_on === day ? "今日が期限" : `期限 ${formatDate(bill.due_on)}`}・残り {formatYen(Number(bill.outstanding_amount))}{bill.overdue && <span className="lp2-badge lp2-badge-warn">期限切れ</span>}</span>
      </span>
    </li>
  );
}
