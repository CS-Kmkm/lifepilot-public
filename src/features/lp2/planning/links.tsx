"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { getJson, type ActivityView, type RecordRef, type ScheduleView, type TimelineItem, type TimelineView } from "../api";
import { StatusBadge } from "../detail";
import { describeTime } from "../drafts";
import { Field } from "../fields";
import { useLoad, useTimelinePages } from "../hooks";
import { dayCount, formatDate, isLocalDate, planOccupancyLabel } from "../model";
import { confirmDiscard, useShell, useUnsaved } from "../Shell";
import { DateField } from "./forms";
import { focusPlanning, LinkedTitle, ListState, Pager, StateBadge, usePlanningPages } from "./parts";
import {
  checkTaskFilter, defaultTaskFilter, intendedText, taskListUrl, taskStateText, type DependencyChoice, type Page, type TaskDetail, type TaskFilter, type TaskRow, type TaskState,
} from "./planning";

interface EditorProps {
  base: TaskDetail; locked: boolean; moved: boolean; status: ReactNode; movedOn: ReactNode; refreshKey: string; onClose(): void;
}

interface FreshTarget extends RecordRef { title: string; status: string; state?: TaskState; time?: ActivityView["activity"]["time"] | ScheduleView["schedule"]["time"] }
/** Added targets are outside the Task's refs. Read them independently after a refusal or
 * page refresh; keep these observations separate until the person explicitly compares them. */
function usePickedTargets(kind: "task" | "activity" | "schedule", refs: RecordRef[], refreshKey: string) {
  const { authVersion, expire, leaves, onLeave } = useShell();
  const ids = refs.map(ref => ref.id).sort().join(",");
  const [round, setRound] = useState(0);
  const key = `${kind}:${ids}:${refreshKey}:${authVersion}:${round}`;
  const [read, setRead] = useState<{ key: string; targets: FreshTarget[]; error: string } | null>(null);
  useEffect(() => onLeave(() => setRead({ key, targets: [], error: "この画面を離れる前の確認は使いません。選んだ記録を読み直してください。" })), [key, onLeave]);
  useEffect(() => {
    if (!ids) return;
    let live = true;
    const since = leaves();
    void Promise.all(ids.split(",").map(async id => {
      const path = kind === "task" ? "tasks" : kind === "activity" ? "activities" : "schedules";
      const answer = await getJson<TaskDetail | ActivityView | ScheduleView>(`/api/lp2/${path}?id=${id}`);
      if (answer.kind !== "ok") return answer;
      const record = "task" in answer.data ? answer.data.task : "activity" in answer.data ? answer.data.activity : answer.data.schedule;
      return { kind: "ok" as const, target: { type: kind, id: record.id, revision: record.revision, title: record.title ?? "（内容なし）", status: record.status,
        ...("state" in record ? { state: record.state } : { time: record.time }) } };
    })).then(answers => {
      if (!live || leaves() !== since) return;
      if (answers.some(answer => answer.kind === "unauthenticated")) expire();
      const targets = answers.flatMap(answer => answer.kind === "ok" && "target" in answer ? [answer.target] : []);
      setRead({ key, targets, error: targets.length === answers.length ? "" : "選んだ記録の最新の内容を読み込めませんでした。もう一度確認してください。" });
    });
    return () => { live = false; };
  }, [ids, kind, key, expire, leaves]);
  const ready = !ids || read?.key === key;
  const targets = ids && ready ? read?.targets ?? [] : [];
  const changed = targets.some(target => refs.some(ref => ref.id === target.id && ref.revision !== target.revision));
  return { targets, changed, busy: !ready, error: ids && ready ? read?.error : "", reload: () => setRound(value => value + 1) };
}

function useReviewFocus(confirming: boolean, prefix: string) {
  const previous = useRef(false);
  useEffect(() => {
    if (confirming) focusPlanning(`${prefix}-confirm-title`);
    else if (previous.current) focusPlanning(`${prefix}-review`);
    previous.current = confirming;
  }, [confirming, prefix]);
}

function PickedComparison({ read, locked, onRebase }: { read: ReturnType<typeof usePickedTargets>; locked: boolean; onRebase(): void }) {
  if (read.busy) return <p role="status" className="lp2-hint">選んだ記録の最新の内容を確かめています…</p>;
  if (read.error) return <div role="alert" className="lp2-notice lp2-warn"><p>{read.error}</p><button type="button" className="lp2-button" onClick={read.reload} disabled={locked}>選んだ記録を読み直す</button></div>;
  if (!read.changed) return read.targets.some(target => target.status !== "active") ? <p role="alert" className="lp2-notice lp2-warn">取消済みの記録は新しく結べません。選択から外してください。</p> : null;
  return <div role="alert" className="lp2-notice lp2-warn" data-testid="picked-changed"><p>選んだ記録が、選択した後に変更されました。入力は残しています。最新の内容と比べ直してから保存してください。</p>
    <ul className="lp2-list">{read.targets.map(target => <li key={target.id}>{target.title}{target.time && `・${describeTime(target.time)}`}{target.state && `・${taskStateText({ state: target.state, completed_on: null, skipped_on: null })}`}{target.status !== "active" ? "（取消済み）" : ""}</li>)}</ul>
    <button type="button" className="lp2-button" onClick={onRebase} disabled={locked}>選んだ記録と比べ直す</button></div>;
}

const choiceOf = (dep: TaskDetail["dependencies"][number]): DependencyChoice =>
  ({ task: { type: "task", id: dep.id, revision: dep.revision }, title: dep.title, state: dep.state, status: dep.status, waived: dep.waived, waiverNote: dep.waiver_note ?? "" });
const sameChoice = (a: DependencyChoice, b: DependencyChoice) => a.waived === b.waived && (!a.waived || a.waiverNote.trim() === b.waiverNote.trim());

type Waiver = Pick<DependencyChoice, "waived" | "waiverNote">;
/**
 * The full prerequisite set of a Task, picked from existing Tasks by title. The edit is kept as what
 * the person changed (removed, added, waivers) over the prerequisites of the Task read it is based
 * on, so every prerequisite not removed here is sent, including one another operation added before
 * the person rebased. A kept one is sent at that read's revision, an added one at its list row's.
 */
export function DependencyEditor({ base, locked, moved, status, movedOn, refreshKey, onClose, onSave }: EditorProps & { onSave(chosen: DependencyChoice[]): void }) {
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [picked, setPicked] = useState<DependencyChoice[]>([]);
  const [waivers, setWaivers] = useState<Record<string, Waiver>>({});
  const [confirming, setConfirming] = useState(false);
  useReviewFocus(confirming, "dependency");
  const [error, setError] = useState("");
  const current = base.dependencies.map(choiceOf);
  const withWaiver = (dep: DependencyChoice): DependencyChoice => waivers[dep.task.id] ? { ...dep, ...waivers[dep.task.id] } : dep;
  const added = picked.filter(dep => !current.some(item => item.task.id === dep.task.id)).map(withWaiver);
  const fresh = usePickedTargets("task", added.map(dep => dep.task), refreshKey);
  const rebasePicked = () => { if (locked) return; setPicked(values => values.map(dep => {
    const latest = fresh.targets.find(target => target.id === dep.task.id);
    return latest ? { ...dep, task: { type: "task", id: latest.id, revision: latest.revision }, title: latest.title, status: latest.status, state: latest.state ?? dep.state } : dep;
  })); focusPlanning(confirming ? "dependency-confirm-title" : "dependency-review"); };
  const chosen = [...current.filter(dep => !removedIds.includes(dep.task.id)).map(withWaiver), ...added];
  const removed = current.filter(dep => removedIds.includes(dep.task.id));
  const changed = current.filter(dep => !removedIds.includes(dep.task.id) && !sameChoice(dep, withWaiver(dep))).map(withWaiver);
  const dirty = removed.length + added.length + changed.length > 0;
  useUnsaved(dirty);
  const exclude = new Set([base.task.id, ...chosen.map(dep => dep.task.id)]);
  const update = (dep: DependencyChoice, patch: Partial<Waiver>) => setWaivers({ ...waivers, [dep.task.id]: { waived: dep.waived, waiverNote: dep.waiverNote, ...patch } });
  const remove = (id: string) => current.some(dep => dep.task.id === id) ? setRemovedIds([...removedIds, id]) : setPicked(picked.filter(dep => dep.task.id !== id));
  const pick = (row: TaskRow) => current.some(dep => dep.task.id === row.id) ? setRemovedIds(removedIds.filter(id => id !== row.id)) : setPicked([...picked, { task: { type: "task", id: row.id, revision: row.revision }, title: row.title, state: row.state, status: row.status, waived: false, waiverNote: "" }]);
  const resolved = chosen;
  const check = () => {
    const missing = chosen.find(dep => dep.waived && !dep.waiverNote.trim());
    const message = missing ? `「${missing.title}」の免除の理由を書いてください。` : chosen.length > 100 ? "前提は100件までです。" : "";
    setError(message);
    if (!message) setConfirming(true);
  };
  return (
    <div className="lp2-stack">
      {movedOn}
      <PickedComparison read={fresh} locked={locked} onRebase={rebasePicked} />
      <div hidden={confirming} className="lp2-stack">
        <h3>選んでいる前提（{chosen.length}件）</h3>
        {chosen.length ? (
          <ul className="lp2-plan-items" data-testid="dependency-choices">
            {chosen.map(dep => (
              <li key={dep.task.id} className="lp2-plan-item lp2-plan-item-stack">
                <div className="lp2-plan-item-main">
                  <span className="lp2-plan-item-title">{dep.title}</span>
                  <span className="lp2-plan-badges"><StateBadge text={taskStateText({ state: dep.state, completed_on: null, skipped_on: null })} />{dep.status !== "active" && <StatusBadge status={dep.status} />}</span>
                </div>
                <fieldset className="lp2-plan-waiver" disabled={locked}>
                  <legend className="lp2-visually-hidden">「{dep.title}」の免除</legend>
                  <label className="lp2-plan-check" htmlFor={`waive-${dep.task.id}`}>
                    <input id={`waive-${dep.task.id}`} type="checkbox" checked={dep.waived} onChange={event => update(dep, { waived: event.target.checked })} />
                    <span>免除する（前提を完了扱いにはしません）</span>
                  </label>
                  {dep.waived && (
                    <Field id={`waive-note-${dep.task.id}`} label="免除の理由">
                      <textarea id={`waive-note-${dep.task.id}`} value={dep.waiverNote} onChange={event => update(dep, { waiverNote: event.target.value })} aria-invalid={!dep.waiverNote.trim() && !!error} />
                    </Field>
                  )}
                  <div><button type="button" className="lp2-button lp2-quiet" onClick={() => remove(dep.task.id)}>前提から外す</button></div>
                </fieldset>
              </li>
            ))}
          </ul>
        ) : <p className="lp2-empty">前提はありません。下の一覧から選べます。</p>}
        {removed.length > 0 && (
          <div className="lp2-stack lp2-stack-tight">
            <h3>外す前提（{removed.length}件）</h3>
            <ul className="lp2-plan-items">
              {removed.map(dep => (
                <li key={dep.task.id} className="lp2-plan-item" data-cancelled>
                  <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{dep.title}</span></span>
                  <button type="button" className="lp2-button lp2-quiet" onClick={() => setRemovedIds(removedIds.filter(id => id !== dep.task.id))} disabled={locked}>外すのをやめる</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <details className="lp2-plan-more" open>
          <summary>前提にするタスクを選ぶ</summary>
          <TaskPicker exclude={exclude} onPick={pick} disabled={locked} />
        </details>
        {error && <p role="alert" className="lp2-error">{error}</p>}
        <div className="lp2-actions">
          <button id="dependency-review" type="button" className="lp2-button lp2-primary" onClick={check} disabled={locked}>変更内容を確認</button>
          <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(dirty)) onClose(); }} disabled={locked}>やめる</button>
        </div>
      </div>
      {confirming && (
        <div className="lp2-stack" data-testid="dependency-confirm">
          <h3 id="dependency-confirm-title" tabIndex={-1}>前提タスクの変更内容</h3>
          {added.length + removed.length + changed.length === 0 ? <p role="status">変更がありません。</p> : (
            <ul className="lp2-list">
              {added.map(dep => <li key={dep.task.id}>前提に加える: <strong>{dep.title}</strong></li>)}
              {removed.map(dep => <li key={dep.task.id}>前提から外す: <strong>{dep.title}</strong></li>)}
              {changed.map(dep => <li key={dep.task.id}><strong>{dep.title}</strong>: {dep.waived ? `免除する（理由: ${dep.waiverNote.trim()}）` : "免除をやめる"}</li>)}
            </ul>
          )}
          <p className="lp2-hint">保存後の前提は{resolved.length}件です。外すと決めたもの以外の前提はそのまま残します。</p>
          {status}
          <div className="lp2-actions">
            {added.length + removed.length + changed.length > 0 && <button type="button" className="lp2-button lp2-primary" onClick={() => onSave(resolved)} disabled={locked || moved || fresh.busy || fresh.changed || !!fresh.error || added.some(dep => dep.status !== "active")}>この内容で保存</button>}
            <button type="button" className="lp2-button" onClick={() => setConfirming(false)} disabled={locked}>入力に戻る</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Existing active Tasks by title, page by page; the person picks, nobody types an ID. */
function TaskPicker({ exclude, onPick, disabled }: { exclude: ReadonlySet<string>; onPick(row: TaskRow): void; disabled: boolean }) {
  const [draft, setDraft] = useState<TaskFilter>({ ...defaultTaskFilter, state: "todo" });
  const [filter, setFilter] = useState<TaskFilter>(draft);
  const [error, setError] = useState("");
  const url = taskListUrl(filter);
  const { current, reload, dataKey } = useLoad<Page<TaskRow>>(url);
  const apply = () => {
    const next: TaskFilter = { ...draft, dates: draft.from || draft.to ? "dated" : "any" };
    const message = checkTaskFilter(next);
    setError(message ?? "");
    if (message) return;
    if (taskListUrl(next) === url) reload(); else setFilter(next);
  };
  return (
    <div className="lp2-stack lp2-stack-tight">
      <div className="lp2-row">
        <Field id="dependency-picker-state" label="表示するタスク">
          <select id="dependency-picker-state" value={draft.state} onChange={event => setDraft({ ...draft, state: event.target.value as "" | TaskState })}>
            <option value="todo">未完了のタスク</option>
            <option value="">すべての有効なタスク</option>
          </select>
        </Field>
        <DateField id="dependency-picker-from" label="予定日の始まり（任意）" value={draft.from} onChange={from => setDraft({ ...draft, from })} />
        <DateField id="dependency-picker-to" label="予定日の終わり（任意）" value={draft.to} onChange={to => setDraft({ ...draft, to })} />
      </div>
      {error && <p role="alert" className="lp2-error">{error}</p>}
      <div className="lp2-actions">
        <button type="button" className="lp2-button" onClick={apply}>この条件でタスクを表示</button>
      </div>
      <ListState outcome={current} noun="タスク" onReload={reload}>
        {page => <PickerPages key={dataKey ?? url} first={page} url={url} exclude={exclude} onPick={onPick} disabled={disabled} />}
      </ListState>
    </div>
  );
}
function PickerPages({ first, url, exclude, onPick, disabled }: { first: Page<TaskRow>; url: string; exclude: ReadonlySet<string>; onPick(row: TaskRow): void; disabled: boolean }) {
  const pages = usePlanningPages(first, url);
  if (!pages.items.length) return <p className="lp2-empty">選べるタスクはありません。</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="dependency-picker">
        {pages.items.map(row => (
          <li key={row.id} className="lp2-plan-item">
            <div className="lp2-plan-item-main">
              <span className="lp2-plan-item-title">{row.title}</span>
              <span className="lp2-meta">{taskStateText(row)}・予定日 {intendedText(row.intended_on)}</span>
            </div>
            <button type="button" className="lp2-button" onClick={() => onPick(row)} disabled={disabled || exclude.has(row.id)} aria-label={`「${row.title}」を前提に加える`}>
              {exclude.has(row.id) ? "選択済み" : "加える"}
            </button>
          </li>
        ))}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId="dependency-picker-count" />
    </>
  );
}

const kindNames = { activity: "活動", schedule: "予定" } as const;
interface Chosen { ref: RecordRef; item: TimelineItem | null }

/**
 * The full Activity (or plan) set linked to a Task. Every link read with the Task stays unless
 * removed here; new ones are picked from the timeline of a chosen period, by title and time.
 */
export function LinkEditor({ kind, base, tz, defaultDay, locked, moved, status, movedOn, refreshKey, onClose, onSave }: EditorProps & { kind: "activity" | "schedule"; tz: string; defaultDay: string; onSave(refs: RecordRef[]): void }) {
  const name = kindNames[kind];
  const existing = kind === "activity" ? base.activities : base.schedules;
  // What the person changed over the links of the Task read the edit is based on: every link not
  // removed here is sent (at that read's revision), including one another operation added before a rebase.
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [picked, setPicked] = useState<Chosen[]>([]);
  const [confirming, setConfirming] = useState(false);
  useReviewFocus(confirming, kind);
  const [error, setError] = useState("");
  const [period, setPeriod] = useState({ from: defaultDay, to: defaultDay });
  const [shown, setShown] = useState<{ from: string; to: string } | null>(null);
  const [periodError, setPeriodError] = useState("");
  const [pickerRound, setPickerRound] = useState(0);
  const kept: Chosen[] = existing.filter(ref => !removedIds.includes(ref.id)).map(ref => ({ ref: { type: kind, id: ref.id, revision: ref.revision }, item: null }));
  const added = picked.filter(entry => !existing.some(ref => ref.id === entry.ref.id));
  const fresh = usePickedTargets(kind, added.map(entry => entry.ref), refreshKey);
  const rebasePicked = () => { if (locked) return; setPicked(values => values.map(entry => {
    const latest = fresh.targets.find(target => target.id === entry.ref.id);
    return latest ? { ref: { type: kind, id: latest.id, revision: latest.revision }, item: entry.item ? { ...entry.item, title: latest.title, revision: latest.revision, status: latest.status, time: latest.time ?? entry.item.time } : null } : entry;
  })); focusPlanning(confirming ? `${kind}-confirm-title` : `${kind}-review`); };
  const chosen = [...kept, ...added];
  const removed = existing.filter(ref => removedIds.includes(ref.id));
  const resolved = chosen;
  const dirty = added.length + removed.length > 0;
  useUnsaved(dirty);
  const ids = new Set(chosen.map(entry => entry.ref.id));
  const remove = (id: string) => existing.some(ref => ref.id === id) ? setRemovedIds([...removedIds, id]) : setPicked(picked.filter(entry => entry.ref.id !== id));
  const show = () => {
    const message = !isLocalDate(period.from) || !isLocalDate(period.to) ? "期間の日付を入力してください。"
      : period.from > period.to ? "期間の終わりは始まり以降の日付にしてください。" : dayCount(period.from, period.to) > 366 ? "期間は366日以内にしてください。" : "";
    setPeriodError(message);
    if (!message) { setShown({ ...period }); setPickerRound(value => value + 1); }
  };
  const check = () => {
    const message = resolved.length > 200 ? `${name}は200件までです。` : "";
    setError(message);
    if (!message) setConfirming(true);
  };
  return (
    <div className="lp2-stack">
      {movedOn}
      <PickedComparison read={fresh} locked={locked} onRebase={rebasePicked} />
      <div hidden={confirming} className="lp2-stack">
        <h3>結んでいる{name}（{chosen.length}件）</h3>
        {chosen.length ? (
          <ul className="lp2-plan-items" data-testid={`${kind}-choices`}>
            {chosen.map(entry => (
              <li key={entry.ref.id} className="lp2-plan-item">
                <div className="lp2-plan-item-main">
                  {entry.item ? <span><strong>{entry.item.title ?? "（内容なし）"}</strong> <span className="lp2-meta">{describeTime(entry.item.time)}</span></span> : <LinkedTitle kind={kind} id={entry.ref.id} />}
                </div>
                <button type="button" className="lp2-button lp2-quiet" onClick={() => remove(entry.ref.id)} disabled={locked}>外す</button>
              </li>
            ))}
          </ul>
        ) : <p className="lp2-empty">結んでいる{name}はありません。</p>}
        {removed.length > 0 && (
          <div className="lp2-stack lp2-stack-tight">
            <h3>外す{name}（{removed.length}件）</h3>
            <ul className="lp2-plan-items">
              {removed.map(ref => (
                <li key={ref.id} className="lp2-plan-item" data-cancelled>
                  <div className="lp2-plan-item-main"><LinkedTitle kind={kind} id={ref.id} /></div>
                  <button type="button" className="lp2-button lp2-quiet" onClick={() => setRemovedIds(removedIds.filter(id => id !== ref.id))} disabled={locked}>外すのをやめる</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <details className="lp2-plan-more" open>
          <summary>期間を選んで{name}を加える</summary>
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-row">
              <DateField id={`${kind}-pick-from`} label="期間の始まり" value={period.from} onChange={from => setPeriod({ ...period, from })} />
              <DateField id={`${kind}-pick-to`} label="期間の終わり" value={period.to} onChange={to => setPeriod({ ...period, to })} />
            </div>
            <div className="lp2-actions">
              <button type="button" className="lp2-button" onClick={show}>この期間の{name}を表示</button>
            </div>
            {periodError && <p role="alert" className="lp2-error">{periodError}</p>}
            {shown && <TimelinePicker key={pickerRound} kind={kind} period={shown} tz={tz} chosen={ids} disabled={locked} onPick={item => existing.some(ref => ref.id === item.id) ? setRemovedIds(removedIds.filter(id => id !== item.id))
              : setPicked([...picked, { ref: { type: kind, id: item.id, revision: item.ref.revision }, item }])} />}
          </div>
        </details>
        {error && <p role="alert" className="lp2-error">{error}</p>}
        <div className="lp2-actions">
          <button id={`${kind}-review`} type="button" className="lp2-button lp2-primary" onClick={check} disabled={locked}>変更内容を確認</button>
          <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(dirty)) onClose(); }} disabled={locked}>やめる</button>
        </div>
      </div>
      {confirming && (
        <div className="lp2-stack" data-testid={`${kind}-confirm`}>
          <h3 id={`${kind}-confirm-title`} tabIndex={-1}>関連する{name}の変更内容</h3>
          {added.length + removed.length === 0 ? <p role="status">変更がありません。</p> : (
            <ul className="lp2-list">
              {added.map(entry => <li key={entry.ref.id}>{name}を結ぶ: <strong>{entry.item?.title ?? "（内容なし）"}</strong></li>)}
              {removed.map(ref => <li key={ref.id}>{name}を外す: <LinkedTitle kind={kind} id={ref.id} /></li>)}
            </ul>
          )}
          <p className="lp2-hint">保存後に結ぶ{name}は{resolved.length}件です。すでに結んでいる{name}は、外すと決めたもの以外そのまま残します。{name}の時間や領域は変わりません。</p>
          {status}
          <div className="lp2-actions">
            {added.length + removed.length > 0 && <button type="button" className="lp2-button lp2-primary" onClick={() => onSave(resolved.map(entry => entry.ref))} disabled={locked || moved || fresh.busy || fresh.changed || !!fresh.error || added.some(entry => entry.item?.status !== "active")}>この内容で保存</button>}
            <button type="button" className="lp2-button" onClick={() => setConfirming(false)} disabled={locked}>入力に戻る</button>
          </div>
        </div>
      )}
    </div>
  );
}

function TimelinePicker({ kind, period, tz, chosen, disabled, onPick }: { kind: "activity" | "schedule"; period: { from: string; to: string }; tz: string; chosen: ReadonlySet<string>; disabled: boolean; onPick(item: TimelineItem): void }) {
  const url = `/api/lp2/timeline?${new URLSearchParams({ from: period.from, to: period.to, tz, status: "active", limit: "50" })}`;
  const { current, reload, dataKey } = useLoad<TimelineView>(url);
  return (
    <ListState outcome={current} noun="記録" onReload={reload}>
      {first => <TimelinePages key={dataKey ?? url} first={first} url={url} kind={kind} chosen={chosen} disabled={disabled} onPick={onPick} period={period} />}
    </ListState>
  );
}
function TimelinePages({ first, url, kind, chosen, disabled, onPick, period }: { first: TimelineView; url: string; kind: "activity" | "schedule"; chosen: ReadonlySet<string>; disabled: boolean; onPick(item: TimelineItem): void; period: { from: string; to: string } }) {
  const pages = useTimelinePages(first, url);
  const name = kindNames[kind];
  const items = pages.items.filter(item => item.type === kind);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p className="lp2-meta" data-testid={`${kind}-picker-count`}>
        {formatDate(period.from)}〜{formatDate(period.to)}の記録{pages.items.length}件を読み込み、そのうち{name}{items.length}件を表示しています{pages.cursor ? "（続きがあります）" : ""}
      </p>
      {items.length ? (
        <ul className="lp2-plan-items" data-testid={`${kind}-picker`}>
          {items.map(item => (
            <li key={item.id} className="lp2-plan-item">
              <div className="lp2-plan-item-main">
                <span className="lp2-plan-item-title">{item.title ?? "（内容なし）"}</span>
                <span className="lp2-meta">{describeTime(item.time)}</span>
                {planOccupancyLabel(item.occupancy) && <span className="lp2-meta" data-testid="picker-background">{planOccupancyLabel(item.occupancy)}。時間を確保しないため結べません。</span>}
              </div>
              {planOccupancyLabel(item.occupancy) ? null : (
                <button type="button" className="lp2-button" onClick={() => onPick(item)} disabled={disabled || chosen.has(item.id)} aria-label={`「${item.title ?? "内容なし"}」を結ぶ`}>
                  {chosen.has(item.id) ? "選択済み" : "結ぶ"}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">{pages.cursor ? `読み込んだ範囲に${name}はありません。続きを読み込めます。` : `この期間に${name}はありません。`}</p>}
      {pages.cursor && <button type="button" className="lp2-button" onClick={() => void pages.more()} disabled={pages.busy}>{pages.busy ? "読み込んでいます…" : "さらに表示"}</button>}
      {pages.error && <p role="alert" className="lp2-error">{pages.error}</p>}
    </div>
  );
}
