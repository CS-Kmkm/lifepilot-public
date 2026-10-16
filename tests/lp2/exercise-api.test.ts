import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession } from "@/platform/auth/session";
import { Lp2ActivityService } from "@/lp2/activity";
import { Lp2ExerciseService } from "@/lp2/exercise";
import { Lp2ScheduleService } from "@/lp2/schedule";
import { Lp2Service } from "@/lp2/service";
import { EmbeddedLp2Store } from "@/lp2/store";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as entryRoute } from "@/app/api/lp2/exercise/route";
import { GET as menuRoute } from "@/app/api/lp2/exercise-menus/route";
import { GET as activityRoute } from "@/app/api/lp2/activities/route";
import { GET as scheduleRoute } from "@/app/api/lp2/schedules/route";
import { GET as timeRoute } from "@/app/api/lp2/time-summary/route";
import { GET as operationRoute } from "@/app/api/lp2/operations/route";

const owner = "lifepilot-owner";
const config = { password: "synthetic-local", secret: "synthetic-exercise-session-".repeat(3), localDevelopment: true };
const date = "2026-10-16";
const item = (name = "Walk") => ({ name, sets: 2, reps: 10, distance_m: "1.250", load_kg: "0.000" });
const endpoint = (path: string) => new Request(`http://localhost:3000/api/lp2/${path}`);
const command = (kind: string, payload: unknown, origin = "http://localhost:3000") => new Request("http://localhost:3000/api/lp2/commands", {
  method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ kind, payload }),
});
const send = async (kind: string, payload: unknown) => POST(command(kind, payload));
const menuInput = () => ({ operation_key: randomUUID(), name: "Evening routine", items: [item()] });
const planInput = (menu_ref: { type: string; id: string; revision: number }) => ({ operation_key: randomUUID(), title: "Evening walk", menu_ref,
  time: { kind: "date", local_date: date, estimated_minutes: 30 }, domains: ["exercise"] });
let store: EmbeddedLp2Store;
beforeEach(async () => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password);
  vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
  store = new EmbeddedLp2Store(); await store.initialize();
  context.runtime = { store, service: new Lp2Service(store), activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store), exercise: new Lp2ExerciseService(store) };
});
afterEach(async () => { context.cookie = undefined; context.runtime = undefined; vi.unstubAllEnvs(); await store.close(); });

describe("LP2 authenticated Exercise routes", () => {
  it("guards auth, origin, owner, command body, and both strict query surfaces", async () => {
    context.cookie = undefined;
    expect((await menuRoute(endpoint("exercise-menus?status=active"))).status).toBe(401);
    expect((await entryRoute(endpoint(`exercise?from=${date}&to=${date}&tz=UTC&status=active`))).status).toBe(401);
    expect((await send("exercise.menu.create", menuInput())).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(command("exercise.menu.create", menuInput(), "https://foreign.example"))).status).toBe(403);
    expect((await POST(new Request("http://localhost:3000/api/lp2/commands", { method: "POST", headers: { origin: "http://localhost:3000", "content-type": "application/json" },
      body: JSON.stringify({ kind: "exercise.menu.create", payload: menuInput(), owner: "forged" }) }))).status).toBe(422);
    expect((await send("exercise.menu.create", { ...menuInput(), owner_id: "forged" })).status).toBe(422);
    for (const path of ["exercise-menus?id=not-a-uuid", `exercise-menus?id=${randomUUID()}&status=active`, "exercise-menus?status=active&status=cancelled", "exercise-menus?limit=0", "exercise-menus?owner=forged",
      "exercise?status=active", `exercise?from=${date}&to=${date}&tz=UTC&status=active&owner=forged`, `exercise?from=${date}&from=${date}&to=${date}&tz=UTC&status=active`,
      `exercise?from=${date}&to=${date}&tz=UTC&status=active&limit=101`, `exercise?id=${randomUUID()}&kind=plan`]) {
      const route = path.startsWith("exercise-menus") ? menuRoute : entryRoute;
      expect((await route(endpoint(path))).status, path).toBe(422);
    }
    const foreignOwner = "another-owner";
    const foreignExercise = new Lp2ExerciseService(store);
    const foreign = await foreignExercise.createMenu(foreignOwner, menuInput());
    const foreignPlan = await foreignExercise.createPlan(foreignOwner, planInput(foreign.refs[0]));
    expect((await menuRoute(endpoint(`exercise-menus?id=${foreign.menu_id}`))).status).toBe(404);
    expect((await entryRoute(endpoint(`exercise?id=${foreignPlan.entry_id}`))).status).toBe(404);
    expect((await store.query(owner, "SELECT id FROM lp2.exercise_menus WHERE owner_id=$1", [owner])).rows).toHaveLength(0);
  });

  it("uses one canonical Schedule and Activity for 30 planned and 20 actual minutes through HTTP", async () => {
    const menuRequest = menuInput();
    const menuResponse = await send("exercise.menu.create", menuRequest);
    expect(menuResponse.status).toBe(200);
    const menu = await menuResponse.json();
    expect(await (await send("exercise.menu.create", menuRequest)).json()).toEqual(menu);
    const plannedRequest = planInput(menu.refs[0]);
    const plannedResponse = await send("exercise.plan.create", plannedRequest);
    expect(plannedResponse.status).toBe(200);
    const planned = await plannedResponse.json();
    const before = await (await entryRoute(endpoint(`exercise?id=${planned.entry_id}`))).json();
    expect(before).toMatchObject({ kind: "plan", outcome: "pending", time: { kind: "date", estimated_minutes: 30 }, items: [{ name: "Walk" }] });
    expect(JSON.stringify(before)).not.toContain("owner_id");
    const correctedMenu = await send("exercise.menu.correct", { operation_key: randomUUID(), menu_id: menu.menu_id, expected_revisions: menu.refs, name: "Later routine", items: [item("Jog")] });
    expect(correctedMenu.status).toBe(200);
    const recordRequest = { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { duration_minutes: 20 } };
    const recordedResponse = await send("exercise.record_from_plan", recordRequest);
    expect(recordedResponse.status).toBe(200);
    const recorded = await recordedResponse.json();
    expect(await (await send("exercise.record_from_plan", recordRequest)).json()).toEqual(recorded);
    expect(await (await operationRoute(endpoint(`operations?key=${recordRequest.operation_key}`))).json()).toEqual(recorded);
    const actual = await (await entryRoute(endpoint(`exercise?id=${recorded.entry_id}`))).json();
    expect(actual).toMatchObject({ kind: "session", outcome: "performed", items: [{ name: "Walk" }], time: { kind: "duration", duration_minutes: 20 },
      menu_ref: menu.refs[0], from_plan_ref: recorded.refs[2] });
    expect((await (await menuRoute(endpoint(`exercise-menus?id=${menu.menu_id}`))).json()).items[0].name).toBe("Jog");
    const schedule = await (await scheduleRoute(endpoint(`schedules?id=${planned.refs[1].id}`))).json();
    const activity = await (await activityRoute(endpoint(`activities?id=${recorded.refs[1].id}`))).json();
    expect(schedule.schedule).toMatchObject({ planned_minutes: 30, revision: 1 });
    expect(schedule.actual).toMatchObject({ duration_only_minutes: 20, recorded_count: 1 });
    expect(activity.activity).toMatchObject({ time: { kind: "duration", duration_minutes: 20 }, domains: ["exercise"] });
    expect(actual.time_ref).toEqual(activity.refs[0]);
    const summary = await (await timeRoute(endpoint(`time-summary?from=${date}&to=${date}&tz=Asia%2FTokyo`))).json();
    expect(summary.plan.totals.duration_only_minutes).toBe(30);
    expect(summary.totals.duration_only_minutes).toBe(20);
    expect((await store.query(owner, "SELECT activity_id FROM lp2.schedule_activity_links WHERE owner_id=$1", [owner])).rows).toHaveLength(1);
  });

  it("rejects stale and generic invariant breaks, then corrects, cancels, and skips with complete refs", async () => {
    const createdMenu = await (await send("exercise.menu.create", menuInput())).json();
    const planned = await (await send("exercise.plan.create", planInput(createdMenu.refs[0]))).json();
    const recorded = await (await send("exercise.record_from_plan", { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [] })).json();
    expect((await send("exercise.plan.set_outcome", { operation_key: randomUUID(), plan_id: planned.entry_id, outcome: "skipped", expected_revisions: [recorded.refs[2]] })).status).toBe(409);
    const canonical = await (await activityRoute(endpoint(`activities?id=${recorded.refs[1].id}`))).json();
    const badGenericKey = randomUUID();
    expect((await send("activity.correct", { operation_key: badGenericKey, activity_id: recorded.refs[1].id, expected_revisions: canonical.refs,
      title: "Unclassified", activity_kind: "generic", time: canonical.activity.time, domains: [] })).status).toBe(409);
    expect((await operationRoute(endpoint(`operations?key=${badGenericKey}`))).status).toBe(404);
    const badLinkKey = randomUUID();
    expect((await send("activity.set_schedules", { operation_key: badLinkKey, activity_id: recorded.refs[1].id, expected_revisions: canonical.refs, schedule_ids: [] })).status).toBe(409);
    expect((await operationRoute(endpoint(`operations?key=${badLinkKey}`))).status).toBe(404);
    expect((await (await activityRoute(endpoint(`activities?id=${recorded.refs[1].id}`))).json()).activity.schedules).toHaveLength(1);
    const badPlanCancelKey = randomUUID();
    expect((await send("schedule.cancel", { operation_key: badPlanCancelKey, schedule_id: planned.refs[1].id, expected_revisions: [planned.refs[1]] })).status).toBe(409);
    expect((await operationRoute(endpoint(`operations?key=${badPlanCancelKey}`))).status).toBe(404);
    const detail = await (await entryRoute(endpoint(`exercise?id=${recorded.entry_id}`))).json();
    const correction = { operation_key: randomUUID(), entry_id: recorded.entry_id, expected_revisions: [detail.ref, detail.time_ref], title: "Short walk", items: [item("Short walk")],
      time: { kind: "duration", local_date: date, duration_minutes: 15 }, domains: ["exercise"] };
    expect((await send("exercise.entry.correct", { ...correction, expected_revisions: [detail.ref] })).status).toBe(409);
    const changedResponse = await send("exercise.entry.correct", correction);
    expect(changedResponse.status).toBe(200);
    const changed = await changedResponse.json();
    expect((await (await entryRoute(endpoint(`exercise?id=${recorded.entry_id}`))).json()).time.duration_minutes).toBe(15);
    expect((await send("exercise.entry.cancel", { operation_key: randomUUID(), entry_id: recorded.entry_id, expected_revisions: changed.refs })).status).toBe(409);
    const planDetail = await (await entryRoute(endpoint(`exercise?id=${planned.entry_id}`))).json();
    const cancelledResponse = await send("exercise.entry.cancel", { operation_key: randomUUID(), entry_id: recorded.entry_id, expected_revisions: [...changed.refs, ...planDetail.decision_refs.filter((value: { id: string }) => value.id !== changed.refs[1].id)] });
    expect(cancelledResponse.status).toBe(200);
    expect((await cancelledResponse.json()).entry_id).toBe(recorded.entry_id);
    expect((await (await entryRoute(endpoint(`exercise?id=${planned.entry_id}`))).json()).outcome).toBe("pending");
    const pending = await (await entryRoute(endpoint(`exercise?id=${planned.entry_id}`))).json();
    expect((await send("exercise.plan.set_outcome", { operation_key: randomUUID(), plan_id: planned.entry_id, outcome: "skipped", expected_revisions: pending.decision_refs })).status).toBe(200);
  });

  it("keeps query totals across pages and rejects a cursor reused with another filter", async () => {
    const menu = await (await send("exercise.menu.create", menuInput())).json();
    await send("exercise.plan.create", planInput(menu.refs[0]));
    await send("exercise.plan.create", planInput(menu.refs[0]));
    const query = `exercise?from=${date}&to=${date}&tz=Asia%2FTokyo&status=active&limit=1`;
    const firstResponse = await entryRoute(endpoint(query)); expect(firstResponse.status).toBe(200);
    const first = await firstResponse.json();
    expect(first).toMatchObject({ total: 2, has_more: true, summary: { plans: 2, sessions: 0 } });
    const second = await (await entryRoute(endpoint(`${query}&cursor=${encodeURIComponent(first.next_cursor)}`))).json();
    expect(second).toMatchObject({ total: 2, has_more: false, next_cursor: null, summary: first.summary });
    expect(second.items[0].id).not.toBe(first.items[0].id);
    expect((await entryRoute(endpoint(`${query}&kind=session&cursor=${encodeURIComponent(first.next_cursor)}`))).status).toBe(422);
    expect((await menuRoute(endpoint("exercise-menus?status=all&limit=1"))).status).toBe(200);
  });
});
