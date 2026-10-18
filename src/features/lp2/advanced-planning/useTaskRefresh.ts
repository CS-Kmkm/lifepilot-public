"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useShell } from "../Shell";
import type { DiffRow } from "../drafts";
import type { TaskPick } from "./goalDrafts";
import { taskStateLabel, taskUrl, type TaskDetailDto } from "./planningApi";
import { useGuardedGet } from "./usePlanningPages";

/** A chosen Task as read again by its id: its latest state, or gone. */
export type FreshTask = TaskPick | "missing";

/**
 * Reads chosen Tasks again by id, independently of the parent record. A chosen Task may change
 * without the parent changing, so a refusal of stale refs can only be settled by reading the Task
 * itself. Nothing read here is applied to an edit: the editor compares and adopts it explicitly.
 * A later refresh, login or accepted leave discards the answers of an earlier one.
 */
export function useTaskRefresh() {
  const get = useGuardedGet();
  const { authVersion, onLeave } = useShell();
  const [latest, setLatest] = useState<Record<string, FreshTask>>({});
  const [pending, setPending] = useState<{ session: number } | null>(null);
  const busy = pending?.session === authVersion;
  const [error, setError] = useState("");
  const request = useRef<object | null>(null);
  useEffect(() => { request.current = null; }, [authVersion]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const refresh = useCallback(async (ids: readonly string[]) => {
    const token = {};
    request.current = token;
    setError("");
    if (!ids.length) { setPending(null); return; }
    setPending({ session: authVersion });
    const found: Record<string, FreshTask> = {};
    let failed = false;
    for (const id of ids) {
      const outcome = await get<TaskDetailDto>(taskUrl(id));
      if (outcome === null || request.current !== token) return;
      if (outcome.kind === "ok") {
        const task = outcome.data.task;
        found[id] = { id: task.id, title: task.title, state: task.state, status: task.status, revision: task.revision };
      } else if (outcome.kind === "not_found") found[id] = "missing";
      else failed = true;
    }
    request.current = null;
    setPending(null);
    setLatest(current => ({ ...current, ...found }));
    if (failed) setError("選んだタスクの最新の内容を読み込めませんでした。もう一度読み込んでください。");
  }, [authVersion, get]);
  return { latest, busy, error, refresh };
}

/** Whether a chosen Task was read again at another revision or is gone. */
export const pickMoved = (pick: TaskPick, latest: Record<string, FreshTask>) => {
  const fresh = latest[pick.id];
  return fresh !== undefined && (fresh === "missing" || fresh.revision !== pick.revision);
};
const pickText = (task: FreshTask) => task === "missing" ? "見つかりません" : `${task.title}（${taskStateLabel(task.state)}${task.status === "active" ? "" : "・取消済み"}）`;
/** Before/after rows of the chosen Tasks that moved, for the explicit comparison. */
export const pickRows = (picks: readonly TaskPick[], latest: Record<string, FreshTask>): DiffRow[] =>
  picks.filter(pick => pickMoved(pick, latest)).map(pick => ({ label: `選んだタスク「${pick.title}」`, before: pickText(pick), after: pickText(latest[pick.id]), changed: true }));
