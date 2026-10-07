import type { AppState, Deadline, Task } from "./domain";
import { DomainError } from "./domain";

export type ProcedureState = "preparing" | "submitted" | "waiting" | "returned" | "confirmed";
export interface Procedure {
  id: string; title: string; state: ProcedureState; task_ids: string[];
  deadline: Deadline; deadline_timezone: string; deadline_evidence: string | null; evidence_confirmed_on: string | null;
  guidance_source: string | null; required_documents: string | null; next_action: string | null;
  counterpart_status: "unknown" | "received" | "confirmed";
  version: number; deleted_at: string | null;
  events: { at: string; state: ProcedureState; note: string | null; next_action: string | null; counterpart_status: Procedure["counterpart_status"]; deadline: Deadline; deadline_timezone: string; deadline_evidence: string | null; evidence_confirmed_on: string | null }[];
}

export function procedureEvent(item: Omit<Procedure, "id" | "version" | "deleted_at" | "events">, at: string, note: string | null): Procedure["events"][number] {
  return { at, note, state: item.state, next_action: item.next_action, counterpart_status: item.counterpart_status,
    deadline: structuredClone(item.deadline), deadline_timezone: item.deadline_timezone, deadline_evidence: item.deadline_evidence, evidence_confirmed_on: item.evidence_confirmed_on };
}

/** The single readiness rule: the owner's completion, skip or missed record resolves a live prerequisite without changing its own state; cancelled or deleted ones keep blocking. */
export function isResolvedPrerequisite<T extends Pick<Task, "state" | "deleted_at">>(task: T | null | undefined): task is T & { state: "completed" | "skipped" | "missed" } {
  return !!task && !task.deleted_at && (task.state === "completed" || task.state === "skipped" || task.state === "missed");
}
/** Readiness is derived; confirmed schedules and completions are never rewritten. */
export function unmetPrerequisites(state: Pick<AppState, "tasks">, task: Task): { id: string; title: string }[] {
  return (task.prerequisite_ids ?? []).flatMap(id => {
    const prerequisite = state.tasks.find(value => value.id === id);
    return isResolvedPrerequisite(prerequisite) ? [] : [{ id, title: prerequisite?.title ?? "参照先不明" }];
  });
}
/** Prerequisites resolved by skip or missed rather than completion, shown separately so they are not read as done. */
export function waivedPrerequisites(state: Pick<AppState, "tasks">, task: Task): { id: string; title: string; state: "skipped" | "missed" }[] {
  return (task.prerequisite_ids ?? []).flatMap(id => {
    const prerequisite = state.tasks.find(value => value.id === id);
    return isResolvedPrerequisite(prerequisite) && prerequisite.state !== "completed" ? [{ id, title: prerequisite.title, state: prerequisite.state }] : [];
  });
}
export const waivedLabel = (item: { title: string; state: "skipped" | "missed" }) => `前提『${item.title}』は${item.state === "skipped" ? "見送り済み" : "未実施"}`;
export function taskDependents(state: Pick<AppState, "tasks">, id: string): Task[] {
  return state.tasks.filter(task => !task.deleted_at && (task.prerequisite_ids ?? []).includes(id));
}
export function dependencyImpact(state: Pick<AppState, "tasks" | "procedures">, id: string): string {
  const tasks = taskDependents(state, id).map(task => task.title);
  const procedures = (state.procedures ?? []).filter(item => !item.deleted_at && item.task_ids.includes(id)).map(item => item.title);
  return [...tasks.map(title => `前提として参照: ${title}`), ...procedures.map(title => `手続きの関連タスク: ${title}`)].join("、");
}
export function ensureDependencies(state: Pick<AppState, "tasks" | "procedures">): void {
  state.procedures ??= [];
  for (const task of state.tasks) task.prerequisite_ids ??= [];
}
export function validateDependencies(state: Pick<AppState, "tasks" | "procedures">): void {
  const live = new Map(state.tasks.filter(task => !task.deleted_at).map(task => [task.id, task]));
  const done = new Set<string>(), visiting = new Set<string>();
  // Iterative traversal keeps long legitimate task chains off the JS call stack.
  for (const root of live.keys()) {
    const stack: { id: string; exit: boolean }[] = [{ id: root, exit: false }];
    while (stack.length) {
      const { id, exit } = stack.pop()!;
      if (exit) { visiting.delete(id); done.add(id); continue; }
      if (done.has(id)) continue;
      if (visiting.has(id)) throw new DomainError("dependency_cycle", "前提関係が循環しています");
      const task = live.get(id);
      if (!task) throw new DomainError("dependency_reference", "前提には削除されていない同じ所有者のタスクを選んでください");
      const prerequisites = task.prerequisite_ids ?? [];
      if (new Set(prerequisites).size !== prerequisites.length || prerequisites.includes(id)) throw new DomainError("dependency_cycle", "重複や自己参照の前提は登録できません");
      visiting.add(id); stack.push({ id, exit: true });
      for (const prerequisite of prerequisites) {
        if (!live.has(prerequisite)) throw new DomainError("dependency_reference", "前提には削除されていない同じ所有者のタスクを選んでください");
        stack.push({ id: prerequisite, exit: false });
      }
    }
  }
  for (const item of state.procedures ?? []) if (!item.deleted_at) {
    if (item.task_ids.some(id => !live.has(id))) throw new DomainError("dependency_reference", "手続きの関連タスクが削除済みか存在しません");
  }
}
export function requireReady(state: Pick<AppState, "tasks">, task: Task): void {
  const unmet = unmetPrerequisites(state, task);
  if (unmet.length) throw new DomainError("dependency_waiting", `未完了の前提: ${unmet.map(item => item.title).join("、")}。配置・完了の前に確認してください`, 409);
}
