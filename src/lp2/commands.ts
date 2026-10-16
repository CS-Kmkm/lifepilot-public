import type { Lp2ActivityService } from "./activity";
import type { Lp2ScheduleService } from "./schedule";
import type { Lp2Service } from "./service";
import type { Lp2HealthService } from "./health";

export interface Lp2Services { service: Lp2Service; activities: Lp2ActivityService; schedules: Lp2ScheduleService; health: Lp2HealthService }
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
  "sleep.create": (s, owner, payload) => s.health.createSleep(owner, payload),
  "sleep.correct": (s, owner, payload) => s.health.correctSleep(owner, payload),
  "sleep.cancel": (s, owner, payload) => s.health.cancelSleep(owner, payload),
  "health.measurement.create": (s, owner, payload) => s.health.createMeasurement(owner, payload),
  "health.measurement.correct": (s, owner, payload) => s.health.correctMeasurement(owner, payload),
  "health.measurement.cancel": (s, owner, payload) => s.health.cancelMeasurement(owner, payload),
} satisfies Record<string, Handler>;
export type CommandKind = keyof typeof handlers;
export const commandKinds = Object.keys(handlers) as [CommandKind, ...CommandKind[]];
export function dispatchCommand(services: Lp2Services, owner: string, kind: CommandKind, payload: unknown) { return handlers[kind](services, owner, payload); }
