import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2GoalService } from "@/lp2/goals";
import { Lp2ProcedureService } from "@/lp2/procedures";
import { createSession } from "@/platform/auth/session";
import type { RecordRef } from "@/lp2/types";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as goalGet } from "@/app/api/lp2/goals/route";
import { GET as progressGet } from "@/app/api/lp2/goal-progress/route";
import { GET as milestoneGet } from "@/app/api/lp2/goal-milestones/route";
import { GET as goalTasksGet } from "@/app/api/lp2/goal-tasks/route";
import { GET as procedureGet } from "@/app/api/lp2/procedures/route";
import { GET as stepGet } from "@/app/api/lp2/procedure-steps/route";

const origin = "http://localhost:3000", owner = "lifepilot-owner";
const config = { password: "synthetic-local", secret: "synthetic-advanced-planning-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), goals = new Lp2GoalService(store), procedures = new Lp2ProcedureService(store);
const routes = [[goalGet, "goals"], [progressGet, "goal-progress"], [milestoneGet, "goal-milestones"], [goalTasksGet, "goal-tasks"], [procedureGet, "procedures"], [stepGet, "procedure-steps"]] as const;
const request = (kind: string, payload: object, from = origin) => new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify({ kind, payload }) });
async function command(kind: string, payload: object): Promise<{ goal_id: string; procedure_id: string; progress_id: string; step_id: string; refs: RecordRef[] }> {
  const response = await POST(request(kind, payload));
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
beforeAll(() => store.initialize(), 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config); context.runtime = { store, goals, procedures };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("advanced planning authenticated command/query boundary", () => {
  it("rejects unauthenticated, foreign-origin, duplicate and unknown fields before mutation", async () => {
    context.cookie = undefined;
    for (const [get, path] of routes) expect((await get(new Request(`${origin}/api/lp2/${path}`))).status).toBe(401);
    expect((await POST(request("goal.create", { operation_key: randomUUID(), title: "private" }))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request("goal.create", { operation_key: randomUUID(), title: "foreign" }, "https://foreign.example"))).status).toBe(403);
    for (const [get, path] of routes) for (const query of ["owner_id=foreign", "limit=wrong", "limit=1&limit=2", `id=${randomUUID()}&limit=2`]) {
      expect((await get(new Request(`${origin}/api/lp2/${path}?${query}`))).status, path + query).toBe(422);
    }
    expect((await goalGet(new Request(`${origin}/api/lp2/goals?id=${randomUUID()}`))).status).toBe(404);
  });

  it("records absolute progress once with replay and rejects stale parent references", async () => {
    const payload = { operation_key: randomUUID(), title: "読む", goal_kind: "achievement", measure_unit: "ページ", target_quantity: 100 };
    const created = await command("goal.create", payload); expect(await command("goal.create", payload)).toEqual(created);
    const progress = await command("goal.progress.create", { operation_key: randomUUID(), goal_id: created.goal_id, expected_revisions: created.refs, recorded_on: "2026-10-16", value: 40, unit: "ページ" });
    const response = await goalGet(new Request(`${origin}/api/lp2/goals?id=${created.goal_id}`));
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ comparison: { percentage: 40 }, progress: { total_count: 1 } });
    expect((await progressGet(new Request(`${origin}/api/lp2/goal-progress?goal_id=${created.goal_id}`))).status).toBe(200);
    expect((await POST(request("goal.progress.cancel", { operation_key: randomUUID(), progress_id: progress.progress_id, expected_revisions: created.refs }))).status).toBe(409);
    const foreign = await goals.createGoal("another-owner", { operation_key: randomUUID(), title: "private", goal_kind: "protection" });
    expect((await goalGet(new Request(`${origin}/api/lp2/goals?id=${foreign.goal_id}`))).status).toBe(404);
  });

  it("keeps actual procedure completion independent of pending steps and preserves unknown deadline", async () => {
    const created = await command("procedure.create", { operation_key: randomUUID(), title: "申請", deadline: { kind: "unknown" } });
    await command("procedure.step.create", { operation_key: randomUUID(), procedure_id: created.procedure_id, expected_revisions: created.refs, title: "控えを整理", position: 0 });
    const view = await procedures.getProcedure(owner, created.procedure_id);
    await command("procedure.set_state", { operation_key: randomUUID(), procedure_id: created.procedure_id, expected_revisions: view.refs, state: "completed", submitted_on: "2026-10-15", completed_on: "2026-10-16" });
    const response = await procedureGet(new Request(`${origin}/api/lp2/procedures?id=${created.procedure_id}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ procedure: { state: "completed", deadline: { kind: "unknown" } }, steps: { items: [{ state: "pending" }], total_count: 1 } });
  });
});
