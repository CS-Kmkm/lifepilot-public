import type { Lp2ExerciseService } from "./exercise";
import type { Lp2HealthService } from "./health";
import type { Lp2GoalService } from "./goals";
import type { Lp2ProcedureService } from "./procedures";
import type { Lp2ActivityService } from "./activity";
import type { Lp2ScheduleService } from "./schedule";
import type { Lp2Service } from "./service";
import type { Lp2ContextService } from "./contexts";
import type { Lp2TaskService } from "./tasks";

export interface Lp2Services { service: Lp2Service; activities: Lp2ActivityService; schedules: Lp2ScheduleService; contexts: Lp2ContextService; tasks: Lp2TaskService; goals: Lp2GoalService; procedures: Lp2ProcedureService; health: Lp2HealthService; exercise: Lp2ExerciseService }
type Handler = (services: Lp2Services, owner: string, payload: unknown) => Promise<unknown>;
// Registered public command kinds. The owner always comes from the authenticated session.
const handlers = {
  "purchase.create": (s, owner, payload) => s.service.createPurchase(owner, payload),
  "purchase.correct": (s, owner, payload) => s.service.correctPurchase(owner, payload),
  "purchase.cancel": (s, owner, payload) => s.service.cancelPurchase(owner, payload),
  "transaction.refund": (s, owner, payload) => s.service.refund(owner, payload),
  "activity.create": (s, owner, payload) => s.activities.createActivity(owner, payload),
  "activity.correct": (s, owner, payload) => s.activities.correctActivity(owner, payload),
  "activity.cancel": (s, owner, payload) => s.activities.cancelActivity(owner, payload),
  "activity.record_from_schedule": (s, owner, payload) => s.activities.recordFromSchedule(owner, payload),
  "activity.set_schedules": (s, owner, payload) => s.activities.setSchedules(owner, payload),
  "schedule.create": (s, owner, payload) => s.schedules.createSchedule(owner, payload),
  "schedule.correct": (s, owner, payload) => s.schedules.correctSchedule(owner, payload),
  "schedule.cancel": (s, owner, payload) => s.schedules.cancelSchedule(owner, payload),
  "context.create": (s, owner, payload) => s.contexts.createContext(owner, payload),
  "context.correct": (s, owner, payload) => s.contexts.correctContext(owner, payload),
  "context.retire": (s, owner, payload) => s.contexts.retireContext(owner, payload),
  "context.set_records": (s, owner, payload) => s.contexts.setContextRecords(owner, payload),
  "task.create": (s, owner, payload) => s.tasks.createTask(owner, payload),
  "task.correct": (s, owner, payload) => s.tasks.correctTask(owner, payload),
  "task.complete": (s, owner, payload) => s.tasks.completeTask(owner, payload),
  "task.reopen": (s, owner, payload) => s.tasks.reopenTask(owner, payload),
  "task.skip": (s, owner, payload) => s.tasks.skipTask(owner, payload),
  "task.cancel": (s, owner, payload) => s.tasks.cancelTask(owner, payload),
  "task.postpone": (s, owner, payload) => s.tasks.postponeTask(owner, payload),
  "task.set_dependencies": (s, owner, payload) => s.tasks.setTaskDependencies(owner, payload),
  "task.set_activities": (s, owner, payload) => s.tasks.setTaskActivities(owner, payload),
  "task.set_schedules": (s, owner, payload) => s.tasks.setTaskSchedules(owner, payload),
  "routine.create": (s, owner, payload) => s.tasks.createRoutine(owner, payload),
  "routine.correct": (s, owner, payload) => s.tasks.correctRoutine(owner, payload),
  "routine.pause": (s, owner, payload) => s.tasks.pauseRoutine(owner, payload),
  "routine.resume": (s, owner, payload) => s.tasks.resumeRoutine(owner, payload),
  "routine.retire": (s, owner, payload) => s.tasks.retireRoutine(owner, payload),
  "routine.materialize_next": (s, owner, payload) => s.tasks.materializeNext(owner, payload),
  "goal.create": (s, owner, payload) => s.goals.createGoal(owner, payload),
  "goal.correct": (s, owner, payload) => s.goals.correctGoal(owner, payload),
  "goal.set_state": (s, owner, payload) => s.goals.setGoalState(owner, payload),
  "goal.retire": (s, owner, payload) => s.goals.retireGoal(owner, payload),
  "goal.set_tasks": (s, owner, payload) => s.goals.setGoalTasks(owner, payload),
  "goal.progress.create": (s, owner, payload) => s.goals.createGoalProgress(owner, payload),
  "goal.progress.correct": (s, owner, payload) => s.goals.correctGoalProgress(owner, payload),
  "goal.progress.cancel": (s, owner, payload) => s.goals.cancelGoalProgress(owner, payload),
  "goal.milestone.create": (s, owner, payload) => s.goals.createGoalMilestone(owner, payload),
  "goal.milestone.correct": (s, owner, payload) => s.goals.correctGoalMilestone(owner, payload),
  "goal.milestone.set_state": (s, owner, payload) => s.goals.setGoalMilestoneState(owner, payload),
  "goal.milestone.cancel": (s, owner, payload) => s.goals.cancelGoalMilestone(owner, payload),
  "procedure.create": (s, owner, payload) => s.procedures.createProcedure(owner, payload),
  "procedure.correct": (s, owner, payload) => s.procedures.correctProcedure(owner, payload),
  "procedure.set_state": (s, owner, payload) => s.procedures.setProcedureState(owner, payload),
  "procedure.cancel": (s, owner, payload) => s.procedures.cancelProcedure(owner, payload),
  "procedure.step.create": (s, owner, payload) => s.procedures.createProcedureStep(owner, payload),
  "procedure.step.correct": (s, owner, payload) => s.procedures.correctProcedureStep(owner, payload),
  "procedure.step.set_state": (s, owner, payload) => s.procedures.setProcedureStepState(owner, payload),
  "procedure.step.cancel": (s, owner, payload) => s.procedures.cancelProcedureStep(owner, payload),
  "sleep.create": (s, owner, payload) => s.health.createSleep(owner, payload),
  "sleep.correct": (s, owner, payload) => s.health.correctSleep(owner, payload),
  "sleep.cancel": (s, owner, payload) => s.health.cancelSleep(owner, payload),
  "health.measurement.create": (s, owner, payload) => s.health.createMeasurement(owner, payload),
  "health.measurement.correct": (s, owner, payload) => s.health.correctMeasurement(owner, payload),
  "health.measurement.cancel": (s, owner, payload) => s.health.cancelMeasurement(owner, payload),
  "exercise.menu.create": (s, owner, payload) => s.exercise.createMenu(owner, payload),
  "exercise.menu.correct": (s, owner, payload) => s.exercise.correctMenu(owner, payload),
  "exercise.menu.retire": (s, owner, payload) => s.exercise.retireMenu(owner, payload),
  "exercise.plan.create": (s, owner, payload) => s.exercise.createPlan(owner, payload),
  "exercise.session.create": (s, owner, payload) => s.exercise.createSession(owner, payload),
  "exercise.record_from_plan": (s, owner, payload) => s.exercise.recordFromPlan(owner, payload),
  "exercise.entry.correct": (s, owner, payload) => s.exercise.correctEntry(owner, payload),
  "exercise.entry.cancel": (s, owner, payload) => s.exercise.cancelEntry(owner, payload),
  "exercise.plan.set_outcome": (s, owner, payload) => s.exercise.setPlanOutcome(owner, payload),
} satisfies Record<string, Handler>;
export type CommandKind = keyof typeof handlers;
export const commandKinds = Object.keys(handlers) as [CommandKind, ...CommandKind[]];
export function dispatchCommand(services: Lp2Services, owner: string, kind: CommandKind, payload: unknown) { return handlers[kind](services, owner, payload); }
