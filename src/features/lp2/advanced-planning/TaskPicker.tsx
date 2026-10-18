"use client";

import { useState } from "react";
import { RefreshProblem } from "../detail";
import { useLoad } from "../hooks";
import { pickOf, type TaskPick } from "./goalDrafts";
import { InlineLoad, PageFooter } from "./parts";
import { activeTasksUrl, taskStateLabel, type PlanningPage, type TaskListItem } from "./planningApi";
import { usePages } from "./usePlanningPages";

/**
 * Chooses Tasks by name from the Task list Query (active Tasks, page by page). A cancelled Task
 * is never offered for a new link. The name filter narrows only the rows read so far, and says so.
 */
export function TaskPicker({ id, mode, selected, linked, onToggle, disabled }: {
  id: string; mode: "multi" | "single"; selected: readonly string[]; linked?: ReadonlySet<string>; onToggle(task: TaskPick, on: boolean): void; disabled?: boolean;
}) {
  const list = useLoad<PlanningPage<TaskListItem>>(activeTasksUrl);
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid={`${id}-picker`}>
      <RefreshProblem problem={list.problem} noun="タスクの一覧" onReload={list.reload} />
      <InlineLoad outcome={list.current} noun="タスクの一覧" onReload={list.reload}>
        {first => <PickerRows key={list.dataKey ?? "tasks"} id={id} first={first} mode={mode} selected={selected} linked={linked} onToggle={onToggle} disabled={disabled} />}
      </InlineLoad>
    </div>
  );
}

function PickerRows({ id, first, mode, selected, linked, onToggle, disabled }: {
  id: string; first: PlanningPage<TaskListItem>; mode: "multi" | "single"; selected: readonly string[]; linked?: ReadonlySet<string>; onToggle(task: TaskPick, on: boolean): void; disabled?: boolean;
}) {
  const pages = usePages(first, activeTasksUrl);
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLocaleLowerCase();
  const rows = needle ? pages.items.filter(task => task.title.toLocaleLowerCase().includes(needle)) : pages.items;
  return (
    <>
      <div className="lp2-field">
        <label htmlFor={`${id}-filter`}>タスク名で絞り込む</label>
        <input id={`${id}-filter`} type="search" value={filter} onChange={event => setFilter(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} aria-describedby={`${id}-filter-hint`} disabled={disabled} />
        <p id={`${id}-filter-hint`} className="lp2-hint">読み込んだタスクの中から絞り込みます。見つからないときは「さらに表示」で続きを読み込んでください。</p>
      </div>
      {rows.length ? (
        <fieldset className="lp2-fieldset" disabled={disabled}>
          <legend>{mode === "multi" ? "追加するタスク（複数選べます）" : "関連付けるタスク"}</legend>
          <ul className="lp2-list lp2-ap-picks">
            {rows.map(task => {
              const already = linked?.has(task.id) ?? false;
              const checked = selected.includes(task.id);
              return (
                <li key={task.id}>
                  <label htmlFor={`${id}-task-${task.id}`} className="lp2-ap-pick">
                    <input id={`${id}-task-${task.id}`} type={mode === "multi" ? "checkbox" : "radio"} name={`${id}-task`} checked={already || checked} disabled={already}
                      onChange={event => onToggle(pickOf(task), event.target.checked)} />
                    <span><strong>{task.title}</strong> <span className="lp2-muted">（{taskStateLabel(task.state)}）{already ? "・関連付け済み" : ""}</span></span>
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
      ) : <p className="lp2-empty">{needle ? "読み込んだタスクに、この名前を含むものはありません。" : "選べる有効なタスクはありません。"}</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="有効なタスク" />
    </>
  );
}
