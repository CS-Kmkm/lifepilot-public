import { Lp2SettingsService } from "../../src/lp2/settings";
import { Lp2AiContextService } from "../../src/lp2/ai-context";
import { Lp2PurchaseReconciliationService } from "../../src/lp2/purchase-reconciliation";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2HouseholdConsumptionService } from "../../src/lp2/household-consumption";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2InventoryService } from '@/lp2/inventory';
import { Lp2ProductService } from '@/lp2/products';
import { Lp2HouseholdService } from "@/lp2/household";
import { Lp2OwnedItemService } from "@/lp2/owned-items";
import { Lp2WardrobeService } from "@/lp2/wardrobe";
import { Lp2HealthService } from "@/lp2/health";
import { Lp2ExerciseService } from "@/lp2/exercise";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2WorkService } from "@/lp2/work";
import { Lp2LearningService } from "@/lp2/learning";
import { Lp2ActivityService } from "@/lp2/activity";
import { Lp2ContextService } from "@/lp2/contexts";
import { Lp2TaskService } from "@/lp2/tasks";
import { Lp2GoalService } from "@/lp2/goals";
import { Lp2ProcedureService } from "@/lp2/procedures";
import { Lp2ScheduleService } from "@/lp2/schedule";
import { Lp2Service } from "@/lp2/service";
import { createSession } from "@/platform/auth/session";
import type { Lp2Services } from "@/lp2/commands";
import type { RecordRef } from "@/lp2/types";
import type { LearningMaterialView, LearningResult, LearningView, MaterialResult, SessionPage, WorkResult, WorkView } from "@/contracts/lp2-work-learning";
import type { PlanningPage, TaskDetailDto, TaskRelatedSession } from "@/contracts/lp2-planning";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as workGet } from "@/app/api/lp2/work/route";
import { GET as learningGet } from "@/app/api/lp2/learning/route";
import { GET as materialGet } from "@/app/api/lp2/learning-materials/route";
import { GET as sessionsGet } from "@/app/api/lp2/task-sessions/route";
import { GET as taskGet } from "@/app/api/lp2/tasks/route";

const origin = "http://localhost:3000", owner = "lifepilot-owner", date = "2026-10-16", key = () => randomUUID();
const config = { password: "synthetic-local", secret: "synthetic-work-learning-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), work = new Lp2WorkService(store), learning = new Lp2LearningService(store), activities = new Lp2ActivityService(store), tasks = new Lp2TaskService(store);
const services: Lp2Services = { aiContext: new Lp2AiContextService(store), purchaseReconciliation: new Lp2PurchaseReconciliationService(store), ingestion: new Lp2IngestionService(store), settings: new Lp2SettingsService(store), householdConsumption: new Lp2HouseholdConsumptionService(store), food: new Lp2FoodService(store), finance: new Lp2FinanceService(store),products: new Lp2ProductService(store), inventory: new Lp2InventoryService(store), household: new Lp2HouseholdService(store), ownedItems: new Lp2OwnedItemService(store), wardrobe: new Lp2WardrobeService(store), health: new Lp2HealthService(store), exercise: new Lp2ExerciseService(store), work, learning, activities, tasks, goals: new Lp2GoalService(store), procedures: new Lp2ProcedureService(store), contexts: new Lp2ContextService(store), schedules: new Lp2ScheduleService(store), service: new Lp2Service(store) };
const routes = [[workGet, "work"], [learningGet, "learning"], [materialGet, "learning-materials"], [sessionsGet, "task-sessions"]] as const;
const activity = () => ({ title: "設計を読む", time: { kind: "duration", local_date: date, duration_minutes: 45 }, domains: [] });
const workInput = () => ({ operation_key: key(), activity: activity(), project: null, task: null, content: "設計を検討", result_note: "論点を整理" });
const learningFields = () => ({ operation_key: key(), material: null, context: null, task: null, goal: null, content: "設計を学ぶ", understanding_note: null, progress_value: null });
const materialInput = () => ({ operation_key: key(), title: "参考書", url: null, note: null, unit_kind: "page", unit_label: null, total_quantity: 100, purchases: [] });
const ref = ({ type, id, revision }: RecordRef): RecordRef => ({ type, id, revision });
const request = (kind: string, payload: object, from = origin) => new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify({ kind, payload }) });
async function command<T>(kind: string, payload: object): Promise<T> {
  const response = await POST(request(kind, payload));
  expect(response.status, await response.clone().text()).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function query<T>(get: (request: Request) => Promise<Response>, path: string): Promise<T> {
  const response = await get(new Request(`${origin}/api/lp2/${path}`));
  expect(response.status, await response.clone().text()).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
const counts = () => store.read(owner, async tx => {
  const result: number[] = [];
  for (const table of ["records", "activities", "work_sessions", "learning_sessions", "learning_materials", "operations", "domain_assignments"]) result.push(Number((await tx.query<{ n: string }>(`SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n));
  return result;
});
beforeAll(() => store.initialize(), 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config); context.runtime = { store, ...services };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("work-learning authenticated HTTP stories", () => {
  it("refuses unauthenticated, foreign-origin, forged owner and ambiguous query inputs without journal writes", async () => {
    const before = await counts(); context.cookie = undefined;
    for (const [get, path] of routes) expect((await get(new Request(`${origin}/api/lp2/${path}`))).status).toBe(401);
    expect((await POST(request("work.record", workInput()))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request("work.record", workInput(), "https://foreign.example"))).status).toBe(403);
    expect((await POST(request("work.record", { ...workInput(), owner_id: "foreign" }))).status).toBe(422);
    expect((await POST(request("learning.material.create", { ...materialInput(), unexpected: true }))).status).toBe(422);
    for (const [get, path] of routes) for (const params of ["owner_id=foreign", "unexpected=1", "limit=1&limit=2", `id=${key()}&limit=2`]) {
      expect((await get(new Request(`${origin}/api/lp2/${path}?${params}`))).status, path + params).toBe(422);
    }
    expect(await counts()).toEqual(before);
    const foreign = await tasks.createTask("another-owner", { operation_key: key(), title: "非公開" });
    expect((await sessionsGet(new Request(`${origin}/api/lp2/task-sessions?task_id=${foreign.task_id}`))).status).toBe(404);
    for (const [get, path] of routes.slice(0, 3)) expect((await get(new Request(`${origin}/api/lp2/${path}?id=${key()}`))).status).toBe(404);
  });

  it("records one canonical 45-minute Work activity without a Task, replays once and rejects stale full refs", async () => {
    const before = await counts(), input = workInput(), made = await command<WorkResult>("work.record", input);
    expect(await command<WorkResult>("work.record", input)).toEqual(made);
    const view = await query<WorkView>(workGet, `work?id=${made.work_id}`);
    expect(view.work).toMatchObject({ task_id: null, project_id: null, certainty: "user_confirmed", source_item_id: null });
    expect(view.activity.activity).toMatchObject({ id: made.activity_id, domains: ["work"], time: { kind: "duration", duration_minutes: 45 }, source_item_id: null });
    expect((await counts())[1] - before[1]).toBe(1); expect((await counts())[5] - before[5]).toBe(1);
    const page = await query<SessionPage<WorkView>>(workGet, `work?from=${date}&to=${date}&tz=Asia%2FTokyo`);
    expect(page.items.some(item => item.work.id === made.work_id)).toBe(true);
    const correction = { operation_key: key(), work_id: made.work_id, expected_revisions: view.refs, project: null, task: null, content: "明示して訂正", result_note: null, activity: { action: "keep" } };
    await command<WorkResult>("work.correct", correction);
    const saved = await counts();
    expect((await POST(request("work.correct", { ...correction, operation_key: key() }))).status).toBe(409);
    expect((await POST(request("work.cancel", { operation_key: key(), work_id: made.work_id, expected_revisions: view.refs, activity_action: "keep" }))).status).toBe(409);
    expect(await counts()).toEqual(saved);
  });

  it("requires an explicit Activity action and replays programmatic keep corrections over HTTP unchanged", async () => {
    const made = await command<WorkResult>("work.record", workInput()), view = await query<WorkView>(workGet, `work?id=${made.work_id}`);
    const fields = { operation_key: key(), work_id: made.work_id, expected_revisions: view.refs, project: null, task: null, content: "活動は保持して訂正", result_note: null };
    const before = await counts();
    expect((await POST(request("work.correct", fields))).status).toBe(422);
    expect(await counts()).toEqual(before);
    const input = { ...fields, activity: { action: "keep" } };
    const direct = await work.correct(owner, input), saved = await counts();
    expect(saved[5] - before[5]).toBe(1);
    expect(await command<WorkResult>("work.correct", input)).toEqual(direct);
    expect(await counts()).toEqual(saved);
    const kept = await query<WorkView>(workGet, `work?id=${made.work_id}`);
    expect(kept.activity).toEqual(view.activity);
    await command<WorkResult>("work.correct", { ...fields, operation_key: key(), expected_revisions: kept.refs, activity: { action: "replace", value: { ...activity(), time: { kind: "duration", local_date: date, duration_minutes: 30 } } } });
    expect((await query<WorkView>(workGet, `work?id=${made.work_id}`)).activity.activity.time).toEqual({ kind: "duration", local_date: date, duration_minutes: 30 });
  });

  it("shares an Activity across Work/Learning and preserves material history while Task sessions stay paged and read-only", async () => {
    const before = await counts();
    const task = await command<{ task_id: string; refs: RecordRef[] }>("task.create", { operation_key: key(), title: "設計を読む" });
    const goal = await command<{ goal_id: string; refs: RecordRef[] }>("goal.create", { operation_key: key(), title: "設計を理解", goal_kind: "achievement" });
    const material = await command<MaterialResult>("learning.material.create", materialInput());
    const w = await command<WorkResult>("work.record", { ...workInput(), task: task.refs[0] });
    const l = await command<LearningResult>("learning.attach", { ...learningFields(), activity: w.refs.find(r => r.type === "activity"), material: material.refs[0], task: task.refs[0], goal: goal.refs[0], progress_value: 25 });
    expect(l.activity_id).toBe(w.activity_id); expect((await counts())[1] - before[1]).toBe(1);
    const original = await query<LearningView>(learningGet, `learning?id=${l.learning_id}`);
    expect(original.activity.activity).toMatchObject({ domains: ["learning", "work"], time: { kind: "duration", duration_minutes: 45 }, source_item_id: null });
    expect(original.goal?.id).toBe(goal.goal_id); expect(original.task?.id).toBe(task.task_id);
    await command<MaterialResult>("learning.material.correct", { ...materialInput(), material_id: material.material_id, expected_revisions: material.refs, title: "改訂版", unit_kind: "chapter", total_quantity: 20 });
    const current = await query<LearningView>(learningGet, `learning?id=${l.learning_id}`);
    expect(current.material).toMatchObject({ unit_kind: "chapter", total_quantity: 20, revision: 2 });
    expect(current.progress).toMatchObject({ value: 25, unit_kind: "page", total_quantity: 100, percentage: 25, material_revision: 1, material_title: "参考書" });
    expect(current.learning.source_item_id).toBe(original.learning.source_item_id); expect(current.activity).toEqual(original.activity);
    const saved = await counts();
    const first = await query<PlanningPage<TaskRelatedSession>>(sessionsGet, `task-sessions?task_id=${task.task_id}&limit=1`);
    expect(first).toMatchObject({ total_count: 2, has_more: true }); expect(first.items).toHaveLength(1);
    const next = await query<PlanningPage<TaskRelatedSession>>(sessionsGet, `task-sessions?task_id=${task.task_id}&limit=1&cursor=${first.next_cursor}`);
    expect(next).toMatchObject({ total_count: 2, has_more: false });
    expect(new Set([...first.items, ...next.items].map(item => item.session.id))).toEqual(new Set([w.work_id, l.learning_id]));
    expect([...first.items, ...next.items].every(item => item.activity.id === w.activity_id)).toBe(true);
    const detail = await query<TaskDetailDto>(taskGet, `tasks?id=${task.task_id}`);
    expect(detail).toMatchObject({ task: { state: "todo", revision: 1 }, activities: [], related_sessions: { total_count: 2 } });
    expect(await counts()).toEqual(saved);
    const badCorrection = { ...learningFields(), learning_id: l.learning_id, material: ref(current.material!), task: task.refs[0], goal: goal.refs[0], progress_value: 25, refresh_material_snapshot: false, expected_revisions: original.refs, activity: { action: "keep" } };
    const missingActivity: Record<string, unknown> = { ...badCorrection, expected_revisions: current.refs }; delete missingActivity.activity;
    expect((await POST(request("learning.correct", missingActivity))).status).toBe(422);
    expect((await POST(request("learning.correct", badCorrection))).status).toBe(409);
    expect((await POST(request("learning.correct", { ...badCorrection, operation_key: key(), expected_revisions: current.refs.filter(r => r.type !== "activity") }))).status).toBe(409);
    expect(await counts()).toEqual(saved);
  });

  it("keeps unknown and zero material totals distinct and refuses fabricated progress without leaking rows", async () => {
    for (const total_quantity of [null, 0]) {
      const made = await command<MaterialResult>("learning.material.create", { ...materialInput(), total_quantity });
      const material = await query<LearningMaterialView>(materialGet, `learning-materials?id=${made.material_id}`);
      expect(material.material.total_quantity).toBe(total_quantity);
      const recorded = await command<LearningResult>("learning.record", { ...learningFields(), activity: activity(), material: made.refs[0], progress_value: total_quantity === 0 ? 0 : 12 });
      expect((await query<LearningView>(learningGet, `learning?id=${recorded.learning_id}`)).progress).toMatchObject({ total_quantity, percentage: null, value: total_quantity === 0 ? 0 : 12 });
    }
    const unknown = await command<MaterialResult>("learning.material.create", { ...materialInput(), unit_kind: "unknown", total_quantity: null });
    const saved = await counts();
    expect((await POST(request("learning.record", { ...learningFields(), activity: activity(), material: unknown.refs[0], progress_value: 1 }))).status).toBe(422);
    expect((await POST(request("learning.record", { ...learningFields(), activity: activity(), progress_value: 1 }))).status).toBe(422);
    expect((await POST(request("learning.material.correct", { ...materialInput(), material_id: unknown.material_id, expected_revisions: [...unknown.refs, ...unknown.refs], unit_kind: "unknown", total_quantity: null }))).status).toBe(409);
    expect(await counts()).toEqual(saved);
  });
});
