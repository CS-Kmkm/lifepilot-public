import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2Service } from "@/lp2/service";
import { Lp2ActivityService } from "@/lp2/activity";
import { Lp2ScheduleService } from "@/lp2/schedule";
import { Lp2ContextService } from "@/lp2/contexts";
import { Lp2TaskService } from "@/lp2/tasks";
import type { RecordRef } from "@/lp2/types";
import { createSession } from "@/platform/auth/session";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as getContexts } from "@/app/api/lp2/contexts/route";
import { GET as getTasks } from "@/app/api/lp2/tasks/route";
import { GET as getRoutines } from "@/app/api/lp2/routines/route";
import { GET as getContextRecords } from "@/app/api/lp2/context-records/route";

const origin = "http://localhost:3000", owner = "lifepilot-owner";
const config = { password: "synthetic-local", secret: "synthetic-planning-session-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), tasks = new Lp2TaskService(store), contexts = new Lp2ContextService(store);
const key = () => randomUUID();
type Result = { task_id: string; context_id: string; routine_id: string; refs: RecordRef[]; occurrence_on: string };
type TaskDetail = Awaited<ReturnType<Lp2TaskService["getTask"]>>;
type RoutineDetail = Awaited<ReturnType<Lp2TaskService["getRoutine"]>>;
type ContextDetail = Awaited<ReturnType<Lp2ContextService["getContext"]>>;
type Handler = (request: Request) => Promise<Response>;
function request(body: unknown, from = origin) { return new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function command(kind: string, payload: object): Promise<Result> {
  const response = await POST(request({ kind, payload }));
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function query<T>(handler: Handler, path: string): Promise<T> {
  const response = await handler(new Request(`${origin}/api/lp2/${path}`));
  expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
const task = (id: string) => query<TaskDetail>(getTasks, `tasks?id=${id}`);
const routine = (id: string, asOf = "2026-10-16") => query<RoutineDetail>(getRoutines, `routines?id=${id}&as_of=${asOf}`);
async function tableCount(table: string) { return Number((await store.query<{ count: string }>(owner, `SELECT count(*) FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].count); }

beforeAll(async () => { await store.initialize(); }, 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
  context.runtime = { store, contexts, tasks, service: new Lp2Service(store), activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store) };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("planning authenticated routes through actual typed embedded store", () => {
  it("enforces auth/origin and rejects forged owners before writes; empty Queries establish no owner scope", async () => {
    const before = await tableCount("records");
    context.cookie = undefined;
    for (const [handler, path] of [[getContexts, "contexts"], [getTasks, "tasks"], [getRoutines, "routines"], [getContextRecords, `context-records?context_id=${key()}`]] as const) expect((await handler(new Request(`${origin}/api/lp2/${path}`))).status).toBe(401);
    expect((await POST(request({ kind: "task.create", payload: { operation_key: key(), title: "unauthenticated" } }))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request({ kind: "task.create", payload: { operation_key: key(), title: "foreign" } }, "https://foreign.example"))).status).toBe(403);
    expect((await POST(request({ kind: "task.create", payload: { operation_key: key(), title: "forged" }, owner: "other" }))).status).toBe(422);
    expect((await POST(request({ kind: "task.create", payload: { operation_key: key(), title: "forged", owner_id: "other" } }))).status).toBe(422);
    for (const [handler, path] of [[getContexts, "contexts"], [getTasks, "tasks"], [getRoutines, "routines"]] as const) expect(await query(handler, path)).toMatchObject({ items: [], total_count: 0, has_more: false });
    expect(await tableCount("records")).toBe(before);
    expect((await store.query(owner, "SELECT owner_id FROM lp2.owner_scopes WHERE owner_id=$1", [owner])).rows).toEqual([]);
  });

  it("rejects duplicate, unknown and mixed detail/list Query fields and invalid scalars", async () => {
    const id = key();
    for (const [handler, path] of [[getContexts, "contexts"], [getTasks, "tasks"], [getRoutines, "routines"]] as const) {
      for (const bad of [`id=${id}&id=${id}`, `id=${id}&limit=2`, "owner=other", "unknown=value", "limit=abc", "limit=0", "limit=2&limit=3"]) expect((await handler(new Request(`${origin}/api/lp2/${path}?${bad}`))).status, `${path}?${bad}`).toBe(422);
    }
    for (const bad of ["state=unknown", "state=running", "undated=yes", "undated=true&from=2026-10-16", "from=2026-02-30", "context=bad"]) expect((await getTasks(new Request(`${origin}/api/lp2/tasks?${bad}`))).status).toBe(422);
    for (const bad of [`id=${id}`, `id=${id}&as_of=2026-02-30`, `id=${id}&as_of=2026-10-16&as_of=2026-10-17`, "as_of=2026-10-16", "state=todo"]) expect((await getRoutines(new Request(`${origin}/api/lp2/routines?${bad}`))).status).toBe(422);
    for (const bad of ["", `id=${id}`, `context_id=${id}&context_id=${id}`, `context_id=${id}&owner=other`, `context_id=${id}&limit=2&limit=3`]) expect((await getContextRecords(new Request(`${origin}/api/lp2/context-records?${bad}`))).status).toBe(422);
    expect((await getTasks(new Request(`${origin}/api/lp2/tasks?id=${id}`))).status).toBe(404);
    expect((await getRoutines(new Request(`${origin}/api/lp2/routines?id=${id}&as_of=2026-10-16`))).status).toBe(404);
  });

  it("creates/replays/completes a Task with a round-trippable deadline without creating Activity or payment facts", async () => {
    const before = [await tableCount("activities"), await tableCount("transactions")];
    const payload = { operation_key: key(), title: "提出", deadline: { kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" } };
    const created = await command("task.create", payload); expect(await command("task.create", payload)).toEqual(created);
    const view = await task(created.task_id);
    expect(view.task).toMatchObject({ state: "todo", intended_on: null, estimated_minutes: null, deadline: payload.deadline });
    expect(JSON.stringify(view)).not.toContain("owner_id");
    const completed = await command("task.complete", { operation_key: key(), task_id: created.task_id, completed_on: "2026-10-16", expected_revisions: view.refs });
    expect((await task(created.task_id)).task.state).toBe("completed");
    expect((await POST(request({ kind: "task.complete", payload: { operation_key: key(), task_id: created.task_id, completed_on: "2026-10-16", expected_revisions: view.refs } }))).status).toBe(409);
    await command("task.correct", { operation_key: key(), task_id: created.task_id, title: "提出先を訂正", note: view.task.note, domains: view.task.domains, intended_on: view.task.intended_on, estimated_minutes: view.task.estimated_minutes, deadline: view.task.deadline, completed_on: "2026-10-15", expected_revisions: completed.refs });
    expect((await POST(request({ kind: "task.correct", payload: { operation_key: key(), task_id: created.task_id, title: "Omitted deadline", note: view.task.note, domains: view.task.domains, intended_on: view.task.intended_on, estimated_minutes: view.task.estimated_minutes, expected_revisions: (await task(created.task_id)).refs } }))).status).toBe(422);
    expect((await task(created.task_id)).task).toMatchObject({ completed_on: "2026-10-15", deadline: payload.deadline });
    expect([await tableCount("activities"), await tableCount("transactions")]).toEqual(before);
  });

  it("uses explicit Routine materialization, stable postponed identity and pause/resume without a synthetic backlog", async () => {
    const before = await tableCount("tasks");
    const created = await command("routine.create", { operation_key: key(), title: "浴室の掃除", domains: ["household"], rule: { kind: "weekly", timezone: "Asia/Tokyo", anchor_on: "2026-10-01", weekdays: [5] } });
    expect((await routine(created.routine_id)).next_candidate).toBe("2026-10-16");
    expect(await tableCount("tasks")).toBe(before);
    const made = await command("routine.materialize_next", { operation_key: key(), routine_id: created.routine_id, as_of: "2026-10-16", expected_revisions: created.refs });
    await command("task.postpone", { operation_key: key(), task_id: made.task_id, intended_on: "2026-10-18", expected_revisions: (await task(made.task_id)).refs });
    expect((await task(made.task_id)).task).toMatchObject({ occurrence_on: "2026-10-16", intended_on: "2026-10-18" });
    await command("task.skip", { operation_key: key(), task_id: made.task_id, skipped_on: "2026-10-18", expected_revisions: (await task(made.task_id)).refs });
    await command("routine.pause", { operation_key: key(), routine_id: created.routine_id, paused_on: "2026-10-19", expected_revisions: (await routine(created.routine_id)).refs });
    expect(await routine(created.routine_id, "2026-11-16")).toMatchObject({ next_candidate: null, last_completion: null, pending_task: null });
    await command("routine.resume", { operation_key: key(), routine_id: created.routine_id, resume_from: "2026-11-16", expected_revisions: (await routine(created.routine_id)).refs });
    const resumed = await routine(created.routine_id, "2026-11-16"); expect(resumed.next_candidate).toBe("2026-11-20");
    expect(await tableCount("tasks")).toBe(before + 1);
    const next = await command("routine.materialize_next", { operation_key: key(), routine_id: created.routine_id, as_of: "2026-11-16", expected_revisions: resumed.refs });
    expect(next.occurrence_on).toBe("2026-11-20"); expect(await tableCount("tasks")).toBe(before + 2);
    const current = await routine(created.routine_id, "2026-11-16");
    expect((await POST(request({ kind: "routine.materialize_next", payload: { operation_key: key(), routine_id: created.routine_id, as_of: "2026-11-16", expected_revisions: current.refs } }))).status).toBe(409);
  });

  it("links one Context to shared typed facts and queries them without reclassification; rejects other-owner references", async () => {
    const c = await command("context.create", { operation_key: key(), name: "資格の準備", context_kind: "exam", note: "受験メモ", domains: ["learning"] });
    const t = await command("task.create", { operation_key: key(), title: "教材を読む" });
    const activity = await new Lp2ActivityService(store).createActivity(owner, { operation_key: key(), title: "作業", time: { kind: "duration", local_date: "2026-10-16", duration_minutes: 45 }, domains: ["work"] });
    const records = [...t.refs, ...activity.refs];
    await command("context.set_records", { operation_key: key(), context_id: c.context_id, records, expected_revisions: [...c.refs, ...records] });
    const cv = await query<ContextDetail>(getContexts, `contexts?id=${c.context_id}`); expect(cv.context.note).toBe("受験メモ"); expect(cv.records).toHaveLength(2);
    const page = await query<{ items: RecordRef[]; total_count: number; next_cursor: string }>(getContextRecords, `context-records?context_id=${c.context_id}&limit=1`);
    expect(page.total_count).toBe(2);
    const second = await query<{ items: RecordRef[] }>(getContextRecords, `context-records?context_id=${c.context_id}&cursor=${page.next_cursor}`);
    expect(new Set([...page.items, ...second.items].map(item => item.id)).size).toBe(2);
    expect(await query(getTasks, `tasks?context=${c.context_id}`)).toMatchObject({ items: [{ id: t.task_id, domains: [] }], total_count: 1 });
    expect((await new Lp2ActivityService(store).getActivity(owner, activity.activity_id)).activity.domains).toEqual(["work"]);
    const foreign = await tasks.createTask("different-owner", { operation_key: key(), title: "別owner" });
    expect((await POST(request({ kind: "context.set_records", payload: { operation_key: key(), context_id: c.context_id, records: foreign.refs, expected_revisions: [...cv.refs, ...foreign.refs] } }))).status).toBe(404);
    expect((await query<ContextDetail>(getContexts, `contexts?id=${c.context_id}`)).records).toHaveLength(2);
    await command("context.retire", { operation_key: key(), context_id: c.context_id, expected_revisions: cv.refs });
    expect(await query(getContexts, "contexts?status=cancelled&kind=exam")).toMatchObject({ items: [{ id: c.context_id, status: "cancelled" }] });
  });

  it("rejects opaque continuation after filter changes over HTTP while retaining original total counts", async () => {
    const uniqueContext = await command("context.create", { operation_key: key(), name: key(), context_kind: "project" });
    const refs: RecordRef[] = [];
    for (let n = 0; n < 3; n++) refs.push(...(await command("task.create", { operation_key: key(), title: `Page${n}` })).refs);
    await command("context.set_records", { operation_key: key(), context_id: uniqueContext.context_id, records: refs, expected_revisions: [...uniqueContext.refs, ...refs] });
    const first = await query<{ items: RecordRef[]; total_count: number; next_cursor: string }>(getTasks, `tasks?context=${uniqueContext.context_id}&limit=1`);
    expect(first.total_count).toBe(3);
    const next = await query<{ items: RecordRef[]; total_count: number }>(getTasks, `tasks?context=${uniqueContext.context_id}&cursor=${first.next_cursor}&limit=2`);
    expect(next.total_count).toBe(3); expect(new Set([...first.items, ...next.items].map(item => item.id)).size).toBe(3);
    const refused = await getTasks(new Request(`${origin}/api/lp2/tasks?context=${uniqueContext.context_id}&state=todo&cursor=${first.next_cursor}`));
    expect(refused.status).toBe(422); expect(await refused.json()).toMatchObject({ code: "invalid_cursor" });
  });
});
