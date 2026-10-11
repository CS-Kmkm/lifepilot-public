import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { emptyGoals, type ManagementPlan, type ManagementSettings } from "../../contracts/goals";
import type { ValidatedCommand } from "./commands";
export function ensureGoals(state: AppState) { state.goals ??= emptyGoals(); }
export function managementFields(plan: ManagementPlan): ManagementSettings { const { mode, from_on, review_on, minimum_action, protected_obligations } = plan; return { mode, from_on, review_on, minimum_action, protected_obligations }; }
export function goalTombstones(state: Pick<AppState, "goals">, deleted: ReadonlySet<string>) {
  if (!state.goals) return;
  state.goals.goals = state.goals.goals.filter(g => !deleted.has(g.id));
  state.goals.management = state.goals.management.filter(g => !deleted.has(g.id));
  for (const goal of state.goals.goals) {
    const old = JSON.stringify(goal);
    goal.milestones = goal.milestones.filter(m => !deleted.has(m.id));
    goal.task_ids = goal.task_ids.filter(id => !deleted.has(id));
    for (const m of goal.milestones) m.task_ids = m.task_ids.filter(id => !deleted.has(id));
    if (JSON.stringify(goal) !== old) goal.version++;
  }
}
export function validateGoals(state: Pick<AppState, "goals" | "tasks">) {
  const goals = state.goals ?? emptyGoals(), tasks = new Set(state.tasks.filter(t => !t.deleted_at).map(t => t.id));
  const ids = [...goals.goals.flatMap(g => [g.id, ...g.milestones.map(m => m.id)]), ...goals.management.map(m => m.id)];
  if (new Set(ids).size !== ids.length || new Set(goals.management.map(m => m.scope)).size !== goals.management.length) throw new DomainError("goal_reference", "目標・節目・管理のIDや対象が重複しています");
  for (const goal of goals.goals) for (const id of [...goal.task_ids, ...goal.milestones.flatMap(m => m.task_ids)]) if (!tasks.has(id)) throw new DomainError("goal_reference", "目標の参照先タスクを確認してください", 409);
  for (const plan of goals.management) {
    if (JSON.stringify(managementFields(plan)) !== JSON.stringify(plan.events.at(-1)!.after)) throw new DomainError("goal_reference", "管理状態と確認履歴が一致しません");
    for (let i = 0; i < plan.events.length; i++) {
      const event = plan.events[i], prior = i ? plan.events[i - 1] : null;
      if (JSON.stringify(event.before) !== JSON.stringify(prior?.after ?? null) || (prior && Date.parse(event.at) < Date.parse(prior.at))) throw new DomainError("goal_reference", "管理の確認履歴が連続していません");
    }
  }
}
export function applyGoals(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
  if (!command.kind.startsWith("goal.") && !command.kind.startsWith("management.")) return null;
  ensureGoals(state); const data = state.goals!, result: CommandResult = { revision: state.revision };
  if (command.kind === "goal.add") {
    if (data.goals.length >= 10000) throw new DomainError("history_limit", "目標の件数の上限です");
    const goal = { ...command.payload, id: randomUUID(), version: 1, milestones: [], attained_at: null, attainment_note: null }; data.goals.push(goal); result.id = goal.id;
  } else if (command.kind === "management.enroll") {
    if (data.management.some(p => p.scope === command.payload.scope)) throw new DomainError("invalid_transition", "この領域は登録済みです", 409);
    const { settings, scope, reason } = command.payload;
    const plan: ManagementPlan = { ...settings, scope, id: randomUUID(), version: 1, events: [{ at: now.toISOString(), before: null, after: structuredClone(settings), reason }] }; data.management.push(plan); result.id = plan.id;
  } else if (command.kind === "management.change" || command.kind === "management.delete") {
    const plan = data.management.find(p => p.id === command.payload.id);
    if (!plan) throw new DomainError("not_found", "管理対象が見つかりません", 404);
    if (plan.version !== command.expected_version) throw new DomainError("version_conflict", "最新の管理状態を確認してください", 409);
    if (command.kind === "management.delete") { data.management = data.management.filter(p => p.id !== plan.id); state.deleted_ids.push(plan.id); }
    else {
      const { before, after, reason } = command.payload;
      if (JSON.stringify(managementFields(plan)) !== JSON.stringify(before)) throw new DomainError("version_conflict", "確認した変更前の状態が異なります", 409);
      if (plan.events.length >= 1000) throw new DomainError("history_limit", "管理の確認履歴の上限です");
      plan.events.push({ at: now.toISOString(), before: structuredClone(before), after: structuredClone(after), reason }); Object.assign(plan, after); plan.version++;
    }
    result.id = plan.id;
  } else if ("id" in command.payload) {
    const id = command.payload.id;
    const goal = data.goals.find(g => g.id === id);
    if (!goal) throw new DomainError("not_found", "目標が見つかりません", 404);
    if (goal.version !== command.expected_version) throw new DomainError("version_conflict", "最新の目標を確認してください", 409);
    if (command.kind === "goal.edit") { const { id: _id, ...fields } = command.payload; Object.assign(goal, fields); }
    else if (command.kind === "goal.delete") { data.goals = data.goals.filter(g => g.id !== goal.id); state.deleted_ids.push(goal.id, ...goal.milestones.map(m => m.id)); }
    else if (command.kind === "goal.milestone.add") {
      if (goal.milestones.length >= 1000) throw new DomainError("history_limit", "節目の件数の上限です");
      const { id: _id, ...fields } = command.payload; goal.milestones.push({ ...fields, id: randomUUID(), attained_at: null, attainment_note: null });
    } else if (command.kind === "goal.milestone.edit" || command.kind === "goal.milestone.delete" || command.kind === "goal.attainment") {
      const mid = command.payload.milestone_id;
      const target = mid === null ? goal : goal.milestones.find(m => m.id === mid);
      if (!target) throw new DomainError("not_found", "節目が見つかりません", 404);
      if (command.kind === "goal.attainment") { target.attained_at = command.payload.attained ? now.toISOString() : null; target.attainment_note = command.payload.attained ? command.payload.note : null; }
      else if (command.kind === "goal.milestone.delete") { goal.milestones = goal.milestones.filter(m => m.id !== mid); state.deleted_ids.push(mid!); }
      else { const { id: _id, milestone_id: _mid, ...fields } = command.payload; Object.assign(target, fields); }
    }
    goal.version++; result.id = goal.id;
  }
  validateGoals(state); return result;
}


