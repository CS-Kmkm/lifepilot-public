"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { RecordRef } from "../api";
import { MovedOn, RefreshProblem } from "../detail";
import type { DiffRow } from "../drafts";
import { CommandStatus, DiffTable, Field } from "../fields";
import { useCommand, useLoad, type Phase } from "../hooks";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import type { GoalPage } from "./GoalDetailView";
import { goalTasksPayload, pickRef, type TaskPick } from "./goalDrafts";
import { ConfirmStep, InlineLoad, PageFooter, PanelCard, useFrozen } from "./parts";
import { childStatusLabels, goalTasksUrl, listStatuses, taskHref, taskStateLabel, type GoalDetailDto, type LinkedTask, type ListStatus, type PlanningPage } from "./planningApi";
import { TaskPicker } from "./TaskPicker";
import { useAllPages, usePages } from "./usePlanningPages";
import { pickMoved, pickRows, useTaskRefresh } from "./useTaskRefresh";

const maximumLinks = 200;
const independence = "タスクを完了しても目標は達成になりません。関連を変えても、タスク自体の状態は変わりません。";
const linkedRefs = (view: GoalDetailDto) => view.task_link_refs;
const taskRefsOf = (view: GoalDetailDto) => view.task_link_refs.filter(ref => ref.type === "task");
const taskText = (task: { title: string; state: string; status: string } | undefined) => task ? `${task.title}（${taskStateLabel(task.state)}${task.status === "active" ? "" : "・取消済み"}）` : "名前を確認できていないタスク";

/** The Tasks linked to the Goal, page by page and by record status; the full set is edited in its own panel. */
export function GoalTasks({ page }: { page: GoalPage }) {
  const goal = page.view.goal;
  const [status, setStatus] = useState<ListStatus>("all");
  const url = goalTasksUrl(goal.id, status);
  const list = useLoad<PlanningPage<LinkedTask>>(url);
  const { reload } = list;
  useEffect(() => { if (page.generation) reload(); }, [page.generation, reload]);
  const busy = page.panel !== null || !page.fresh;
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="goal-tasks-title" data-testid="goal-tasks">
      <div className="lp2-ap-section-head">
        <h2 id="goal-tasks-title">関連するタスク</h2>
        {goal.status === "active" && <button type="button" id="goal-tasks-open" className="lp2-button" disabled={busy} onClick={() => page.open({ kind: "tasks" }, "goal-tasks-open")}>関連を編集</button>}
      </div>
      <p className="lp2-hint">{independence}</p>
      {goal.status !== "active" && <p className="lp2-hint" data-testid="goal-tasks-frozen">目標は使用終了しているため、タスクの関連は今のまま残し、追加・解除はできません。</p>}
      {page.panel?.kind === "tasks" && <GoalTasksEditor page={page} />}
      <div className="lp2-ap-filters" role="group" aria-label="関連するタスクの表示条件">
        <Field id="goal-tasks-status" label="表示">
          <select id="goal-tasks-status" value={status} onChange={event => setStatus(event.target.value as ListStatus)}>
            {listStatuses.map(value => <option key={value} value={value}>{childStatusLabels[value]}</option>)}
          </select>
        </Field>
      </div>
      <RefreshProblem problem={list.problem} noun="関連するタスク" onReload={reload} />
      <InlineLoad outcome={list.current} noun="関連するタスク" onReload={reload}>
        {first => <LinkedRows key={list.dataKey ?? url} first={first} url={url} />}
      </InlineLoad>
    </section>
  );
}

function LinkedRows({ first, url }: { first: PlanningPage<LinkedTask>; url: string }) {
  const pages = usePages(first, url);
  return (
    <div className="lp2-stack lp2-stack-tight">
      {pages.items.length ? (
        <ul className="lp2-ap-rows">
          {pages.items.map(task => (
            <li key={task.id} className="lp2-ap-row" data-status={task.status} data-testid="goal-task-row" data-task-id={task.id}>
              <p className="lp2-ap-row-title"><Link href={taskHref(task.id)}>{task.title}</Link></p>
              <p className="lp2-meta">
                <span className="lp2-badge">{taskStateLabel(task.state)}</span>
                {task.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み（関連は履歴として残っています）</span>}
              </p>
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件の関連するタスクはありません。</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="関連するタスク" />
    </div>
  );
}

/**
 * Full replacement of the Goal's Task set. The previous set is every ref the Goal read returned
 * (seen in a list or not, cancelled or not); a link leaves only by an explicit removal. A newly
 * chosen Task may change without the Goal changing: after a refusal it is read again by its id and
 * the person compares and adopts the latest refs, keeping their choices.
 */
function GoalTasksEditor({ page }: { page: GoalPage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, linkedRefs), base = frozen.base;
  const names = useAllPages<LinkedTask>(goalTasksUrl(base.goal.id, "all", 100));
  const fresh = useTaskRefresh();
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const [added, setAdded] = useState<TaskPick[]>([]);
  const [confirming, setConfirming] = useState(false);
  const previous = taskRefsOf(base), previousIds = new Set(previous.map(ref => ref.id));
  const known = new Map<string, LinkedTask>();
  for (const task of [...base.tasks.items, ...names.items]) known.set(task.id, task);
  const removing = previous.filter(ref => removed.has(ref.id));
  const adding = added.filter(pick => !previousIds.has(pick.id));
  const requested: RecordRef[] = [...previous.filter(ref => !removed.has(ref.id)), ...adding.map(pickRef)];
  const unusable = adding.filter(pick => fresh.latest[pick.id] === "missing" || pick.status !== "active");
  const error = requested.length > maximumLinks ? `関連付けられるタスクは${maximumLinks}件までです。今の選択は${requested.length}件です。`
    : unusable.length ? `見つからない、または取消済みのタスクは新しく関連付けられません: ${unusable.map(pick => pick.title).join("、")}。追加をやめてください。` : "";
  const dirty = removing.length > 0 || adding.length > 0;
  useUnsaved(dirty);
  const movedPicks = pickRows(adding, fresh.latest);
  const drifted = frozen.drifted || movedPicks.length > 0;
  const blocked = (drifted && !command.locked) || base.goal.status !== "active" || !!error;

  const { refresh } = fresh, { reload: reloadNames } = names, { reload: reloadGoal } = page;
  const reloadAll = useCallback(() => { reloadGoal(); reloadNames(); void refresh(added.map(pick => pick.id)); }, [reloadGoal, reloadNames, refresh, added]);
  // A refusal of stale refs reads the Goal and every chosen Task again; adopting what was read stays explicit.
  const handled = useRef<Phase | null>(null);
  useEffect(() => {
    const phase = command.phase;
    if (phase.kind !== "rejected" || phase.code !== "revision_conflict" || handled.current === phase) return;
    handled.current = phase;
    reloadAll();
  }, [command.phase, reloadAll]);
  /** Adopts the latest Goal read and chosen Tasks; removals and additions stay as chosen. */
  const rebase = () => {
    if (command.locked) return;
    command.reset();
    frozen.rebase();
    const nowLinked = new Set(taskRefsOf(page.view).map(ref => ref.id));
    setAdded(current => current.filter(pick => !nowLinked.has(pick.id)).map(pick => {
      const latest = fresh.latest[pick.id];
      return latest && latest !== "missing" ? latest : pick;
    }));
  };

  const toggleRemoved = (id: string) => setRemoved(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const toggleAdded = (task: TaskPick, on: boolean) => setAdded(current => on ? [...current.filter(pick => pick.id !== task.id), task] : current.filter(pick => pick.id !== task.id));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (error) return;
    command.reset(); setConfirming(true);
  };
  const send = () => {
    if (error) return;
    const goalRef = base.task_link_refs.find(ref => ref.type === "goal") ?? base.refs[0];
    void command.send("goal.set_tasks", key => goalTasksPayload(key, base.goal.id, goalRef, previous, requested), () => page.finished("タスクの関連を更新しました。タスク自体の状態は変わっていません。"));
  };

  const latestPrevious = taskRefsOf(page.view);
  const goalRows: DiffRow[] = frozen.drifted ? [
    { label: "目標", before: base.goal.title, after: page.view.goal.status === "active" ? page.view.goal.title : `${page.view.goal.title}（使用終了）`, changed: base.refs[0]?.revision !== page.view.refs[0]?.revision },
    { label: "関連中のタスク", before: `${previous.length}件`, after: `${latestPrevious.length}件`, changed: JSON.stringify(previous) !== JSON.stringify(latestPrevious) },
  ] : [];
  const unnamed = previous.filter(ref => !known.has(ref.id)).length;
  const cancelledRemovals = removing.filter(ref => { const task = known.get(ref.id); return task !== undefined && task.status !== "active"; });
  const unknownRemovals = removing.filter(ref => !known.has(ref.id));
  return (
    <PanelCard id="goal-tasks-edit" title={confirming ? "関連の変更の確認" : "関連するタスクを編集"} step={confirming ? "confirm" : "edit"} testId="goal-tasks-edit">
      {drifted && (command.phase.kind === "unknown" || command.phase.kind === "sending" ? <MovedOn noun="目標" phase={command.phase} onRebase={rebase} /> : (
        <div role="alert" className="lp2-notice lp2-warn" data-testid="goal-tasks-moved">
          <p>操作を始めた後に、目標の関連や選んだタスクが変わりました。外す・追加する選択は残しています。最新の内容と比べ直してから保存してください。</p>
          <DiffTable caption="始めた時と最新の内容" rows={[...goalRows.filter(row => row.changed), ...movedPicks]} />
          <div><button type="button" className="lp2-button" onClick={rebase}>最新の内容と比べ直す</button></div>
        </div>
      ))}
      {fresh.busy && <p role="status" className="lp2-muted">選んだタスクの最新の内容を読み込んでいます…</p>}
      {fresh.error && <p role="alert" className="lp2-error">{fresh.error} <button type="button" className="lp2-button lp2-quiet" onClick={reloadAll}>もう一度読み込む</button></p>}
      {error && <p role="alert" className="lp2-error" id="goal-tasks-error">{error}</p>}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={confirming}>
        <div className="lp2-stack lp2-stack-tight">
          <h3>今の関連（{previous.length}件）</h3>
          <p className="lp2-hint" data-testid="goal-tasks-counts">
            関連中のタスク{previous.length}件をすべて保持したまま編集します。名前を読み込めたのは{previous.length - unnamed}件です。外すときは「外す」を押したものだけを外します。
          </p>
          {!names.complete && !names.error && <p role="status" className="lp2-muted">関連するタスクの名前を読み込んでいます…（{names.items.length}件{names.total !== null ? ` / 全${names.total}件` : ""}）</p>}
          {names.error && (
            <div role="alert" className="lp2-notice lp2-warn">
              <p>{names.error} 名前が分からないタスクも関連はそのまま残します。</p>
              <div><button type="button" className="lp2-button" onClick={names.reload}>もう一度読み込む</button></div>
            </div>
          )}
          {previous.length ? (
            <ul className="lp2-ap-rows">
              {previous.map(ref => {
                const task = known.get(ref.id), off = removed.has(ref.id);
                return (
                  <li key={ref.id} className="lp2-ap-row" data-status={task?.status ?? "active"} data-testid="goal-task-edit-row" data-task-id={ref.id}>
                    <p className="lp2-ap-row-title">{taskText(task)}</p>
                    <p className="lp2-meta">{off ? <span className="lp2-badge lp2-badge-warn">外す予定</span> : <span className="lp2-badge">残す</span>}</p>
                    <div className="lp2-actions">
                      <button type="button" id={`goal-task-remove-${ref.id}`} className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => toggleRemoved(ref.id)}>
                        {off ? "外すのをやめる" : "外す"}<span className="lp2-visually-hidden">: {task?.title ?? "名前を確認できていないタスク"}</span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : <p className="lp2-empty">まだ関連するタスクはありません。</p>}
        </div>
        <div className="lp2-stack lp2-stack-tight">
          <h3>追加するタスク（{adding.length}件）</h3>
          {adding.length > 0 && (
            <ul className="lp2-list">
              {adding.map(pick => (
                <li key={pick.id} data-testid="goal-task-add-row">
                  {taskText(pick)}{pickMoved(pick, fresh.latest) && <span className="lp2-badge lp2-badge-warn">内容が変わっています</span>}{" "}
                  <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => toggleAdded(pick, false)}>追加をやめる<span className="lp2-visually-hidden">: {pick.title}</span></button>
                </li>
              ))}
            </ul>
          )}
          <TaskPicker id="goal-tasks-pick" mode="multi" selected={adding.map(pick => pick.id)} linked={previousIds} onToggle={toggleAdded} disabled={command.locked} />
        </div>
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={command.locked} aria-describedby={error ? "goal-tasks-error" : undefined}>変更内容を確認</button>
          <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) page.close(); }}>やめる</button>
        </div>
      </form>
      {confirming && (
        <ConfirmStep caption="変更前と変更後" locked={command.locked} disabled={command.locked || blocked} sendLabel="この内容で関連を更新" onSend={send}
          onBack={() => { command.reset(); setConfirming(false); }}
          rows={[
            { label: "関連するタスクの数", before: `${previous.length}件`, after: `${requested.length}件`, changed: dirty },
            { label: "外すタスク", before: "—", after: removing.length ? removing.map(ref => taskText(known.get(ref.id))).join("、") : "なし", changed: removing.length > 0 },
            { label: "追加するタスク", before: "—", after: adding.length ? adding.map(taskText).join("、") : "なし", changed: adding.length > 0 },
            { label: "そのまま残すタスク", before: `${previous.length - removing.length}件`, after: `${previous.length - removing.length}件（取消済みのタスクや一覧の続きにあるものも含みます）`, changed: false },
          ]}
          status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reloadAll} />}
          effects={<ul className="lp2-list">
            <li>外したタスクは削除されず、タスクとして残ります。</li>
            {cancelledRemovals.length > 0 && <li className="lp2-notice lp2-warn" data-testid="goal-task-remove-warning">取消済みのタスクは、外すと再び関連付けられません: {cancelledRemovals.map(ref => known.get(ref.id)!.title).join("、")}</li>}
            {unknownRemovals.length > 0 && <li className="lp2-notice lp2-warn" data-testid="goal-task-unknown-removal">外すタスクのうち{unknownRemovals.length}件は状態を確認できていません。取消済みなら、外すと再び関連付けられません。</li>}
            <li>{independence}</li>
          </ul>} />
      )}
    </PanelCard>
  );
}
