export type GoalIntention = "increase" | "decrease" | "maintain" | "protect";
export interface GoalMilestone { id: string; title: string; target_on: string | null; task_ids: string[]; attained_at: string | null; attainment_note: string | null; }
export interface Goal { id: string; title: string; intention: GoalIntention; constraints: string; target_on: string | null; task_ids: string[]; milestones: GoalMilestone[]; attained_at: string | null; attainment_note: string | null; version: number; }
export type ManagementScope = "tasks" | "routines" | "meals" | "inventory" | "finance" | "health" | "goals";
export type ManagementMode = "active" | "reduced" | "paused" | "ended";
export interface ManagementSettings { mode: ManagementMode; from_on: string; review_on: string | null; minimum_action: string; protected_obligations: string; }
export interface ManagementEvent { at: string; before: ManagementSettings | null; after: ManagementSettings; reason: string; }
export interface ManagementPlan extends ManagementSettings { id: string; scope: ManagementScope; version: number; events: ManagementEvent[]; }
export interface GoalsState { goals: Goal[]; management: ManagementPlan[]; }
export const emptyGoals = (): GoalsState => ({ goals: [], management: [] });
export const managementLabels: Record<ManagementMode, string> = { active: "通常", reduced: "軽減", paused: "休止", ended: "終了" };
export const scopeLabels: Record<ManagementScope, string> = { tasks: "タスク", routines: "ルーティン", meals: "食事", inventory: "在庫", finance: "支払・支出", health: "健康", goals: "目標" };
export function managementStatus(plan: ManagementPlan, date: string): string { return date < plan.from_on ? "開始前" : plan.review_on && date >= plan.review_on ? "見直し日到達・本人確認待ち" : managementLabels[plan.mode]; }
