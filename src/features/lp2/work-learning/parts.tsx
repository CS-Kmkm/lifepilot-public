"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { PlanningPage, TaskListItem } from "@/contracts/lp2-planning";
import type { GoalDto } from "@/contracts/lp2-goals";
import type { ResourceView } from "@/contracts/lp2-resources";
import { getJson, type ActivityView, type Outcome, type RecordRef, type TimelineItem, type TimelineView } from "../api";
import { StatusBadge } from "../detail";
import { describeTime, type DiffRow } from "../drafts";
import { CommandStatus, DiffTable, Field } from "../fields";
import { useLoad, useTimelinePages, type Phase } from "../hooks";
import { dayCount, domainText, formatDate, formatPeriod, isLocalDate, type Domain } from "../model";
import { ListState } from "../planning/parts";
import type { PurchaseFacts } from "../resources/resourceApi";
import { useShell } from "../Shell";
import {
  contextKindLabels, contextKinds, materialListUrl, orderedDomainText, pickActivity, pickContext, pickMaterial, stateText, totalText,
  type Context, type ContextDetail, type ContextKind, type MaterialView, type Page, type Picked, type PickedActivity, type PickedMaterial,
} from "./sessions";

/** Move keyboard and screen-reader focus after React has shown the requested step. */
export function focusLater(id: string) { requestAnimationFrame(() => document.getElementById(id)?.focus()); }

type AnyPage<T> = Page<T> | PlanningPage<T>;
/** Each item once, at the revision read last, in the order first seen. */
function mergeBy<T>(shown: readonly T[], next: readonly T[], keyOf: (item: T) => [string, number]): T[] {
  const merged = [...shown];
  for (const item of next) {
    const [id, revision] = keyOf(item);
    const index = merged.findIndex(entry => keyOf(entry)[0] === id);
    if (index === -1) merged.push(item);
    else if (revision > keyOf(merged[index])[1]) merged[index] = item;
  }
  return merged;
}
/**
 * Continuation of one list read. The cursor belongs to that read's conditions and login: after a new
 * login or an accepted leave an answer still in flight changes nothing, and the parent remounts the
 * list with a fresh first page (keyed by useLoad's dataKey), so no old cursor survives.
 */
export function usePages<T>(first: AnyPage<T>, url: string, keyOf: (item: T) => [string, number]) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [items, setItems] = useState(first.items);
  const [total, setTotal] = useState(first.total_count);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [pending, setPending] = useState<{ session: number; leave: number } | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const request = useRef<object | null>(null);
  const session = useRef(authVersion);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; request.current = null; }; }, []);
  useLayoutEffect(() => { session.current = authVersion; request.current = null; }, [authVersion]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const busy = pending !== null && pending.session === authVersion && pending.leave === leaves();
  const more = async () => {
    if (!cursor || busy || request.current) return;
    const sentUnder = authVersion, since = leaves(), token = {};
    request.current = token;
    setPending({ session: sentUnder, leave: since }); setError("");
    const outcome = await getJson<AnyPage<T>>(`${url}&cursor=${encodeURIComponent(cursor)}`);
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergeBy(current, outcome.data.items, keyOf));
      setTotal(outcome.data.total_count);
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      return;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "rejected" ? outcome.message : "続きを読み込めませんでした。もう一度お試しください。");
  };
  return { items, total, cursor, busy, error, more };
}

/** How much of the whole matching set is shown, and the continuation when there is more. */
export function Pager({ shown, total, cursor, busy, error, more, testId, noun = "件" }: { shown: number; total: number; cursor: string | null; busy: boolean; error: string; more(): void; testId: string; noun?: string }) {
  return (
    <div className="lp2-plan-pager">
      <p className="lp2-meta" data-testid={testId}>条件に合う{total}{noun}のうち{Math.min(shown, total)}{noun}を表示しています</p>
      {cursor && <button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button>}
      {error && <p role="alert" className="lp2-error">{error}</p>}
    </div>
  );
}

/** Refusals of these Commands that a fresh read and the person's choice resolve, with what to do next. */
const advice: Record<string, string> = {
  work_learning_conflict: "関連する記録の状態と合わないため、この操作はできません。使用終了・取消済みの記録を新しく選んでいないか、同じ活動に同じ種類の記録が既にないかを確認してください。最新の内容を読み込むと確かめられます。",
  planning_conflict: "記録の状態が変わったため、この操作はできません。最新の内容を読み込んで確認してください。",
  activity_conflict: "活動の状態が変わったため、この操作はできません。最新の内容を読み込んで確認してください。",
};
/** CommandStatus with these refusals explained; a reload is offered wherever newer facts may resolve it. */
export function SessionStatus({ phase, onRetry, onResolve, onReload, success }: { phase: Phase; onRetry(): void; onResolve(): void; onReload?: () => void; success?: ReactNode }) {
  const text = phase.kind === "rejected" ? advice[phase.code] : undefined;
  return (
    <>
      <CommandStatus phase={phase} onRetry={onRetry} onResolve={onResolve} onReload={onReload} success={success} />
      {text && (
        <div className="lp2-notice" data-testid="session-advice">
          <p>{text}</p>
          {onReload && phase.kind === "rejected" && phase.code !== "revision_conflict" && phase.code !== "activity_conflict" && <div><button type="button" className="lp2-button" onClick={onReload}>最新の内容を読み込む</button></div>}
        </div>
      )}
    </>
  );
}

/** Only the rows another operation changed, so the person sees what is new before adopting it. */
export function ChangedRows({ rows, caption }: { rows: DiffRow[]; caption: string }) {
  const changed = rows.filter(row => row.changed);
  return changed.length ? <DiffTable rows={changed} caption={caption} /> : <p className="lp2-hint">表示している項目に違いはありません（版だけが変わりました）。</p>;
}

/** The edit began from an older read. Nothing is shown while a send is in flight; an unresolved send is never called another change. */
export function MovedOnWith({ noun, phase, rows, onRebase }: { noun: string; phase: Phase; rows: DiffRow[]; onRebase(): void }) {
  if (phase.kind === "sending") return null;
  if (phase.kind === "unknown") return (
    <p role="status" className="lp2-notice" data-testid="moved-pending">
      この{noun}は、操作を始めた時から版が変わっています。送信したこの操作が保存された結果かもしれません。下の「同じ操作で再試行」か「保存されたか確認する」で確かめてください。同じ操作は二重には保存されません。
    </p>
  );
  return (
    <div role="alert" className="lp2-notice lp2-warn" data-testid="moved-on">
      <p>この{noun}は、操作を始めた後にほかの操作で変更されました。入力した内容は残しています。最新の内容を確かめてから比べ直してください。</p>
      <ChangedRows rows={rows} caption="操作を始めた時と最新の内容" />
      <p className="lp2-hint">比べ直すと、あなたが変えた項目はそのまま残り、変えていない項目は最新の内容になります。</p>
      <div><button type="button" className="lp2-button" onClick={onRebase}>最新の内容と比べ直す</button></div>
    </div>
  );
}

export function SelectField({ id, label, value, options, onChange, disabled }: { id: string; label: string; value: string; options: [string, string][]; onChange(value: string): void; disabled?: boolean }) {
  return (
    <Field id={id} label={label}>
      <select id={id} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
    </Field>
  );
}

// ---------- Fresh reads of chosen targets ----------

type PickType = "context" | "task" | "goal" | "learning_material" | "activity" | "purchase_line";
interface TaskDetailRead { task: TaskListItem }
interface GoalDetailRead { goal: GoalDto }
/** The latest state of one chosen target, read by its own Query. */
async function readPick(pick: Picked): Promise<Outcome<Picked>> {
  const id = encodeURIComponent(pick.ref.id);
  switch (pick.ref.type as PickType) {
    case "context": { const answer = await getJson<ContextDetail>(`/api/lp2/contexts?id=${id}`); return answer.kind === "ok" ? { kind: "ok", data: pickContext(answer.data.context) } : answer; }
    case "learning_material": { const answer = await getJson<MaterialView>(`/api/lp2/learning-materials?id=${id}`); return answer.kind === "ok" ? { kind: "ok", data: pickMaterial(answer.data.material) } : answer; }
    case "activity": { const answer = await getJson<ActivityView>(`/api/lp2/activities?id=${id}`); return answer.kind === "ok" ? { kind: "ok", data: pickActivity(answer.data) } : answer; }
    case "task": {
      const answer = await getJson<TaskDetailRead>(`/api/lp2/tasks?id=${id}`);
      return answer.kind === "ok" ? { kind: "ok", data: { ref: { type: "task", id: answer.data.task.id, revision: answer.data.task.revision }, title: answer.data.task.title, status: answer.data.task.status, detail: stateText(answer.data.task.state) } } : answer;
    }
    case "goal": {
      const answer = await getJson<GoalDetailRead>(`/api/lp2/goals?id=${id}`);
      return answer.kind === "ok" ? { kind: "ok", data: { ref: { type: "goal", id: answer.data.goal.id, revision: answer.data.goal.revision }, title: answer.data.goal.title, status: answer.data.goal.status, detail: stateText(answer.data.goal.state) } } : answer;
    }
    case "purchase_line": {
      if (!pick.source) return { kind: "unknown", message: "購入を確認できません。" };
      const answer = await getJson<PurchaseFacts>(`/api/lp2/purchases?id=${encodeURIComponent(pick.source)}`);
      if (answer.kind !== "ok") return answer;
      const line = answer.data.lines.find(item => item.id === pick.ref.id), ref = answer.data.refs.find(item => item.id === pick.ref.id);
      if (!line) return { kind: "not_found", message: "購入明細が見つかりません。" };
      return { kind: "ok", data: { ...pick, ref: { type: "purchase_line", id: line.id, revision: ref?.revision ?? pick.ref.revision }, title: line.name, status: line.status } };
    }
  }
}

/**
 * Newly chosen targets are outside the read the edit started from. They are read again on their own
 * after a refusal or a refreshed read; any change is shown, and nothing is adopted until the person
 * compares it. A target that is no longer active cannot be newly linked.
 */
export function useFreshPicks(picks: Picked[], refreshKey: string) {
  const { authVersion, expire, leaves, onLeave } = useShell();
  const ids = picks.map(pick => pick.ref.id).sort().join(",");
  const [round, setRound] = useState(0);
  const key = `${ids}:${refreshKey}:${authVersion}:${round}`;
  const [read, setRead] = useState<{ key: string; latest: Picked[]; error: string } | null>(null);
  const current = useRef(picks);
  useLayoutEffect(() => { current.current = picks; });
  useEffect(() => onLeave(() => setRead({ key, latest: [], error: "この画面を離れる前の確認は使いません。選んだ記録を読み直してください。" })), [key, onLeave]);
  useEffect(() => {
    if (!ids) return;
    let live = true;
    const since = leaves();
    void Promise.all(current.current.map(readPick)).then(answers => {
      if (!live || leaves() !== since) return;
      if (answers.some(answer => answer.kind === "unauthenticated")) expire();
      const latest = answers.flatMap(answer => answer.kind === "ok" ? [answer.data] : []);
      setRead({ key, latest, error: latest.length === answers.length ? "" : "選んだ記録の最新の内容を読み込めませんでした。もう一度確認してください。" });
    });
    return () => { live = false; };
  }, [ids, key, expire, leaves]);
  const ready = !ids || read?.key === key;
  const latest = ids && ready ? read?.latest ?? [] : [];
  const changed = latest.filter(item => picks.some(pick => pick.ref.id === item.ref.id && (pick.ref.revision !== item.ref.revision || pick.status !== item.status)));
  const inactive = latest.filter(item => item.status !== "active");
  return { latest, changed, inactive, busy: !ready, error: ids && ready ? read?.error ?? "" : "", reload: () => setRound(value => value + 1) };
}
export type FreshPicks = ReturnType<typeof useFreshPicks>;
/** The comparison of newly chosen targets; blocking is decided by the caller with blocked(). */
export function FreshPicksNotice({ fresh, locked, onAdopt }: { fresh: FreshPicks; locked: boolean; onAdopt(latest: Picked[]): void }) {
  if (fresh.busy) return <p role="status" className="lp2-hint">選んだ記録の最新の内容を確かめています…</p>;
  if (fresh.error) return <div role="alert" className="lp2-notice lp2-warn"><p>{fresh.error}</p><button type="button" className="lp2-button" onClick={fresh.reload} disabled={locked}>選んだ記録を読み直す</button></div>;
  if (fresh.changed.length) return (
    <div role="alert" className="lp2-notice lp2-warn" data-testid="picked-changed">
      <p>新しく選んだ記録が、選んだ後に変更されました。入力は残しています。最新の内容を確かめてから比べ直してください。</p>
      <ul className="lp2-list">{fresh.changed.map(item => <li key={item.ref.id}><strong>{item.title}</strong>{item.detail && `・${item.detail}`}{item.status !== "active" ? "（使用終了・取消済み）" : ""}</li>)}</ul>
      <button type="button" className="lp2-button" onClick={() => onAdopt(fresh.changed)} disabled={locked}>選んだ記録と比べ直す</button>
    </div>
  );
  if (fresh.inactive.length) return <p role="alert" className="lp2-notice lp2-warn">使用終了・取消済みの記録は新しく関連付けられません: {fresh.inactive.map(item => `「${item.title}」`).join("")}。選択から外してください。</p>;
  return null;
}
export const freshBlocked = (fresh: FreshPicks) => fresh.busy || !!fresh.error || fresh.changed.length > 0 || fresh.inactive.length > 0;

// ---------- One optional reference ----------

/**
 * One optional typed reference: the chosen record stays shown from what was chosen (also when it is
 * outside the list page, filter or since retired), with a picker behind a disclosure.
 */
export function PickField({ id, label, hint, value, onChange, disabled, children }: { id: string; label: string; hint?: string; value: Picked | null; onChange(next: Picked | null): void; disabled?: boolean; children(pick: (next: Picked) => void): ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="lp2-wl-pick" role="group" aria-labelledby={`${id}-label`}>
      <p id={`${id}-label`} className="lp2-wl-pick-label">{label}</p>
      {hint && <p className="lp2-hint">{hint}</p>}
      {value ? (
        <div className="lp2-wl-chosen" data-testid={`${id}-chosen`}>
          <span className="lp2-wl-chosen-main"><strong>{value.title}</strong>{value.detail && <span className="lp2-meta">{value.detail}</span>}{value.status !== "active" && <StatusBadge status={value.status} />}</span>
          <button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)} disabled={disabled} aria-label={`${label}「${value.title}」を外す`}>外す</button>
        </div>
      ) : <p className="lp2-muted" data-testid={`${id}-chosen`}>選んでいません</p>}
      <details className="lp2-plan-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary>{value ? `別の${label}を選ぶ` : `${label}を選ぶ`}</summary>
        {open && children(next => { onChange(next); setOpen(false); focusLater(`${id}-label`); })}
      </details>
    </div>
  );
}

function PickList<T>({ id, url, noun, keyOf, render, empty }: { id: string; url: string; noun: string; keyOf(item: T): [string, number]; render(item: T): ReactNode; empty: string }) {
  const { current, reload, dataKey } = useLoad<AnyPage<T>>(url);
  return (
    <ListState outcome={current} noun={noun} onReload={reload}>
      {first => <PickPages key={dataKey ?? url} id={id} first={first} url={url} keyOf={keyOf} render={render} empty={empty} />}
    </ListState>
  );
}
function PickPages<T>({ id, first, url, keyOf, render, empty }: { id: string; first: AnyPage<T>; url: string; keyOf(item: T): [string, number]; render(item: T): ReactNode; empty: string }) {
  const pages = usePages(first, url, keyOf);
  if (!pages.items.length) return <p className="lp2-empty">{empty}</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid={`${id}-results`}>{pages.items.map(item => <li key={keyOf(item)[0]} className="lp2-plan-item">{render(item)}</li>)}</ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId={`${id}-count`} />
    </>
  );
}
function PickButton({ title, chosen, disabled, onPick, verb = "選ぶ" }: { title: string; chosen: boolean; disabled?: boolean; onPick(): void; verb?: string }) {
  return <button type="button" className="lp2-button" onClick={onPick} disabled={disabled || chosen} aria-label={`「${title}」を${verb}`}>{chosen ? "選択済み" : verb}</button>;
}

/** Active Contexts by name, optionally one kind; the person picks, nobody types an ID. */
export function ContextPicker({ id, kind, chosen, onPick, disabled }: { id: string; kind?: ContextKind; chosen: ReadonlySet<string>; onPick(pick: Picked): void; disabled?: boolean }) {
  const [draft, setDraft] = useState({ q: "", kind: kind ?? "" });
  const [query, setQuery] = useState(draft);
  const params = new URLSearchParams({ status: "active" });
  if (query.kind) params.set("kind", query.kind);
  if (query.q.trim()) params.set("q", query.q.trim());
  params.set("limit", "20");
  return (
    <div className="lp2-stack lp2-stack-tight">
      <div className="lp2-plan-toolbar">
        <Field id={`${id}-q`} label="名前で探す（任意）"><input id={`${id}-q`} type="search" value={draft.q} maxLength={100} onChange={event => setDraft({ ...draft, q: event.target.value })} onKeyDown={onEnter(() => setQuery(draft))} /></Field>
        {!kind && <SelectField id={`${id}-kind`} label="種類" value={draft.kind} options={[["", "すべて"], ...contextKinds.map(value => [value, contextKindLabels[value]] as [string, string])]} onChange={value => setDraft({ ...draft, kind: value as ContextKind })} />}
        <button type="button" className="lp2-button" onClick={() => setQuery(draft)}>表示</button>
      </div>
      <PickList<Context> id={id} url={`/api/lp2/contexts?${params}`} noun="文脈" keyOf={item => [item.id, item.revision]} empty="選べる文脈はありません。"
        render={item => (<>
          <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{item.name}</span><span className="lp2-meta">{contextKindLabels[item.context_kind]}・{domainText(item.domains)}</span></span>
          <PickButton title={item.name} chosen={chosen.has(item.id)} disabled={disabled} onPick={() => onPick(pickContext(item))} />
        </>)} />
    </div>
  );
}

/** Active Tasks, page by page, by title and state. Choosing one changes nothing on the Task. */
export function TaskPicker({ id, chosen, onPick, disabled }: { id: string; chosen: ReadonlySet<string>; onPick(pick: Picked): void; disabled?: boolean }) {
  const [state, setState] = useState("");
  const params = new URLSearchParams({ status: "active" });
  if (state) params.set("state", state);
  params.set("limit", "20");
  return (
    <div className="lp2-stack lp2-stack-tight">
      <SelectField id={`${id}-state`} label="表示するタスク" value={state} options={[["", "すべての有効なタスク"], ["todo", "未完了のみ"], ["completed", "完了のみ"]]} onChange={setState} />
      <PickList<TaskListItem> id={id} url={`/api/lp2/tasks?${params}`} noun="タスク" keyOf={item => [item.id, item.revision]} empty="選べるタスクはありません。"
        render={item => (<>
          <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{item.title}</span><span className="lp2-meta">{stateText(item.state)}・予定日 {item.intended_on ? formatDate(item.intended_on) : "日付なし"}</span></span>
          <PickButton title={item.title} chosen={chosen.has(item.id)} disabled={disabled} onPick={() => onPick({ ref: { type: "task", id: item.id, revision: item.revision }, title: item.title, status: item.status, detail: stateText(item.state) })} />
        </>)} />
    </div>
  );
}

/** Active Goals by title. Choosing one never changes its progress or achievement. */
export function GoalPicker({ id, chosen, onPick, disabled }: { id: string; chosen: ReadonlySet<string>; onPick(pick: Picked): void; disabled?: boolean }) {
  return (
    <PickList<GoalDto> id={id} url="/api/lp2/goals?status=active&limit=20" noun="目標" keyOf={item => [item.id, item.revision]} empty="選べる目標はありません。"
      render={item => (<>
        <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{item.title}</span><span className="lp2-meta">{stateText(item.state)}{item.target_on ? `・目標日 ${formatDate(item.target_on)}` : ""}</span></span>
        <PickButton title={item.title} chosen={chosen.has(item.id)} disabled={disabled} onPick={() => onPick({ ref: { type: "goal", id: item.id, revision: item.revision }, title: item.title, status: item.status, detail: stateText(item.state) })} />
      </>)} />
  );
}

/** Materials in use by title; the unit and total shown are the material as read now. */
export function MaterialPicker({ id, chosen, onPick, disabled }: { id: string; chosen: ReadonlySet<string>; onPick(pick: PickedMaterial): void; disabled?: boolean }) {
  const [draft, setDraft] = useState("");
  const [q, setQ] = useState("");
  return (
    <div className="lp2-stack lp2-stack-tight">
      <div className="lp2-plan-toolbar">
        <Field id={`${id}-q`} label="教材名で探す（任意）"><input id={`${id}-q`} type="search" value={draft} maxLength={500} onChange={event => setDraft(event.target.value)} onKeyDown={onEnter(() => setQ(draft))} /></Field>
        <button type="button" className="lp2-button" onClick={() => setQ(draft)}>表示</button>
      </div>
      <PickList<MaterialView> id={id} url={materialListUrl({ status: "active", q, unitKind: "" })} noun="教材" keyOf={item => [item.material.id, item.material.revision]} empty="使用中の教材はありません。教材は「教材」の欄で追加できます。"
        render={item => (<>
          <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{item.material.title}</span><span className="lp2-meta">{totalText(item.material.unit_kind, item.material.unit_label, item.material.total_quantity)}</span></span>
          <PickButton title={item.material.title} chosen={chosen.has(item.material.id)} disabled={disabled} onPick={() => onPick(pickMaterial(item.material))} />
        </>)} />
    </div>
  );
}

function checkPeriod(from: string, to: string, maximum = 366) {
  return !isLocalDate(from) || !isLocalDate(to) ? "期間の日付を入力してください。" : from > to ? "期間の終わりは始まり以降の日付にしてください。" : dayCount(from, to) > maximum ? `期間は${maximum}日以内にしてください。` : "";
}
/** Enter in a picker's own field applies it, without submitting the form the picker sits in. */
export const onEnter = (apply: () => void) => (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") { event.preventDefault(); apply(); } };
/** A period chooser inside another form: plain fields and a button, never a nested form. */
function PeriodForm({ id, initial, maximum, onShow, label }: { id: string; initial: { from: string; to: string }; maximum?: number; onShow(period: { from: string; to: string }): void; label: string }) {
  const [period, setPeriod] = useState(initial);
  const [error, setError] = useState("");
  const show = () => { const message = checkPeriod(period.from, period.to, maximum); setError(message); if (!message) onShow({ ...period }); };
  return (
    <div className="lp2-stack lp2-stack-tight">
      <div className="lp2-row">
        <Field id={`${id}-from`} label="期間の始まり"><input id={`${id}-from`} type="date" value={period.from} onChange={event => setPeriod({ ...period, from: event.target.value })} onKeyDown={onEnter(show)} aria-invalid={!!error} /></Field>
        <Field id={`${id}-to`} label="期間の終わり"><input id={`${id}-to`} type="date" value={period.to} onChange={event => setPeriod({ ...period, to: event.target.value })} onKeyDown={onEnter(show)} aria-invalid={!!error} /></Field>
      </div>
      {error && <p role="alert" className="lp2-error">{error}</p>}
      <div className="lp2-actions"><button type="button" className="lp2-button" onClick={show}>{label}</button></div>
    </div>
  );
}

/**
 * Recorded generic Activities of a period, from the timeline, page by page. Bed intervals and
 * cancelled Activities are listed as not choosable, so nothing disappears silently.
 */
export function ActivityPicker({ id, tz, initial, chosen, onPick, disabled, anyKind = false }: { id: string; tz: string; initial: { from: string; to: string }; chosen: ReadonlySet<string>; onPick(pick: PickedActivity): void; disabled?: boolean; anyKind?: boolean }) {
  const [shown, setShown] = useState<{ from: string; to: string; round: number } | null>(null);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <PeriodForm id={id} initial={initial} onShow={period => setShown(current => ({ ...period, round: (current?.round ?? 0) + 1 }))} label="この期間の活動を表示" />
      {shown && <ActivityPages key={shown.round} id={id} period={shown} tz={tz} chosen={chosen} onPick={onPick} disabled={disabled} anyKind={anyKind} />}
    </div>
  );
}
function ActivityPages({ id, period, tz, chosen, onPick, disabled, anyKind }: { id: string; period: { from: string; to: string }; tz: string; chosen: ReadonlySet<string>; onPick(pick: PickedActivity): void; disabled?: boolean; anyKind: boolean }) {
  const url = `/api/lp2/timeline?${new URLSearchParams({ from: period.from, to: period.to, tz, status: "active", limit: "50" })}`;
  const { current, reload, dataKey } = useLoad<TimelineView>(url);
  return (
    <ListState outcome={current} noun="活動" onReload={reload}>
      {first => <ActivityRows key={dataKey ?? url} id={id} first={first} url={url} period={period} chosen={chosen} onPick={onPick} disabled={disabled} anyKind={anyKind} />}
    </ListState>
  );
}
const timelinePick = (item: TimelineItem): PickedActivity => ({
  ref: { type: "activity", id: item.id, revision: item.ref.revision }, title: item.title ?? "（内容なし）", status: item.status,
  detail: `${describeTime(item.time)}・${orderedDomainText(item.domains)}`, domains: item.domains as Domain[], activity_kind: item.activity_kind ?? "unknown",
});
function ActivityRows({ id, first, url, period, chosen, onPick, disabled, anyKind }: { id: string; first: TimelineView; url: string; period: { from: string; to: string }; chosen: ReadonlySet<string>; onPick(pick: PickedActivity): void; disabled?: boolean; anyKind: boolean }) {
  const pages = useTimelinePages(first, url);
  const items = pages.items.filter(item => item.type === "activity");
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p className="lp2-meta" data-testid={`${id}-count`}>{formatPeriod(period.from, period.to)}の記録{pages.items.length}件を読み込み、そのうち活動{items.length}件を表示しています{pages.cursor ? "（続きがあります）" : ""}</p>
      {items.length ? (
        <ul className="lp2-plan-items" data-testid={`${id}-results`}>
          {items.map(item => {
            const generic = anyKind || item.activity_kind === "generic";
            return (
              <li key={item.id} className="lp2-plan-item">
                <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{item.title ?? "（内容なし）"}</span><span className="lp2-meta">{describeTime(item.time)}・{orderedDomainText(item.domains)}</span>
                  {!generic && <span className="lp2-meta">就床区間などの一般でない活動には付けられません</span>}</span>
                <PickButton title={item.title ?? "内容なし"} chosen={chosen.has(item.id)} disabled={disabled || !generic} onPick={() => onPick(timelinePick(item))} />
              </li>
            );
          })}
        </ul>
      ) : <p className="lp2-empty">{pages.cursor ? "読み込んだ範囲に活動はありません。続きを読み込めます。" : "この期間に記録した活動はありません。"}</p>}
      {pages.cursor && <button type="button" className="lp2-button" onClick={() => void pages.more()} disabled={pages.busy}>{pages.busy ? "読み込んでいます…" : "さらに表示"}</button>}
      {pages.error && <p role="alert" className="lp2-error">{pages.error}</p>}
    </div>
  );
}

/**
 * Purchase lines of a period. The purchases Query reads at most 100 purchases per period and has no
 * continuation, so a period with more says so and asks for a shorter one instead of hiding the rest.
 */
export function PurchaseLinePicker({ id, tz, initial, chosen, onPick, disabled }: { id: string; tz: string; initial: { from: string; to: string }; chosen: ReadonlySet<string>; onPick(pick: Picked): void; disabled?: boolean }) {
  const [shown, setShown] = useState<{ from: string; to: string; round: number } | null>(null);
  const url = shown ? `/api/lp2/resources?${new URLSearchParams({ from: shown.from, to: shown.to, tz, limit: "100" })}` : null;
  const { current, reload } = useLoad<ResourceView>(url);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <PeriodForm id={id} initial={initial} maximum={366} onShow={period => setShown(previous => ({ ...period, round: (previous?.round ?? 0) + 1 }))} label="この期間の購入を表示" />
      {shown && (
        <ListState outcome={current} noun="購入" onReload={reload}>
          {view => {
            const purchases = [...view.purchases.items, ...view.undated_purchases.items];
            const more = view.purchases.has_more || view.undated_purchases.has_more;
            return (
              <div className="lp2-stack lp2-stack-tight">
                <p className="lp2-meta" data-testid={`${id}-count`}>購入日がこの期間の購入{view.purchases.total}件と購入日不明の購入{view.undated_purchases.total}件のうち、{purchases.length}件を表示しています</p>
                {more && <p className="lp2-notice lp2-warn">一度に読める購入は100件までです。続きはこの画面では読めないため、期間を短くしてください。</p>}
                {purchases.length ? <ul className="lp2-plan-items">{purchases.map(purchase => <PurchaseLines key={purchase.id} purchaseId={purchase.id} title={purchase.title} day={purchase.purchased_on} chosen={chosen} onPick={onPick} disabled={disabled} />)}</ul>
                  : <p className="lp2-empty">この期間の購入はありません。</p>}
              </div>
            );
          }}
        </ListState>
      )}
    </div>
  );
}
function PurchaseLines({ purchaseId, title, day, chosen, onPick, disabled }: { purchaseId: string; title: string; day: string | null; chosen: ReadonlySet<string>; onPick(pick: Picked): void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="lp2-plan-item lp2-plan-item-stack">
      <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="lp2-plan-more">
        <summary>{title}（{day ? formatDate(day) : "購入日不明"}）</summary>
        {open && <LineList purchaseId={purchaseId} chosen={chosen} onPick={onPick} disabled={disabled} />}
      </details>
    </li>
  );
}
function LineList({ purchaseId, chosen, onPick, disabled }: { purchaseId: string; chosen: ReadonlySet<string>; onPick(pick: Picked): void; disabled?: boolean }) {
  const { current, reload } = useLoad<PurchaseFacts>(`/api/lp2/purchases?id=${encodeURIComponent(purchaseId)}`);
  return (
    <ListState outcome={current} noun="購入明細" onReload={reload}>
      {facts => (
        <ul className="lp2-plan-items">
          {facts.lines.map(line => {
            const ref = facts.refs.find(item => item.id === line.id), active = line.status === "active" && ref !== undefined;
            return (
              <li key={line.id} className="lp2-plan-item" data-cancelled={!active || undefined}>
                <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{line.name}</span>{!active && <span className="lp2-meta">取消済みのため新しく関連付けられません</span>}</span>
                <PickButton title={line.name} chosen={chosen.has(line.id)} disabled={disabled || !active} onPick={() => ref && onPick({ ref: { type: "purchase_line", id: line.id, revision: ref.revision }, title: line.name, status: line.status, detail: facts.purchase.title, source: purchaseId })} />
              </li>
            );
          })}
        </ul>
      )}
    </ListState>
  );
}

/** A chosen record's refs for the expected revisions, read from a pick. */
export const pickRefs = (picks: (Picked | null)[]): RecordRef[] => picks.filter((pick): pick is Picked => pick !== null).map(pick => pick.ref);
