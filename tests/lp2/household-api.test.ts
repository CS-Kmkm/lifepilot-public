import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HouseholdChoreDetail, HouseholdChoreListItem, HouseholdChoreResult, HouseholdHistoryItem, HouseholdLocationDto, HouseholdPage, HouseholdRecordResult } from "@/contracts/lp2-household";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2Service } from "@/lp2/service";
import { Lp2ActivityService } from "@/lp2/activity";
import { Lp2ScheduleService } from "@/lp2/schedule";
import { Lp2ContextService } from "@/lp2/contexts";
import { Lp2ProductService } from "@/lp2/products";
import { Lp2TaskService } from "@/lp2/tasks";
import { Lp2HouseholdService } from "@/lp2/household";
import type { RecordRef } from "@/lp2/types";
import { createSession } from "@/platform/auth/session";
import { classify, commandOutcome } from "@/features/lp2/api";
import { exportLp2 } from "@/lp2/recovery";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as getHousehold } from "@/app/api/lp2/household/route";
import { GET as getHistory } from "@/app/api/lp2/household-history/route";
import { GET as getLocations } from "@/app/api/lp2/household-locations/route";

const origin = "http://localhost:3000", owner = "lifepilot-owner";
const config = { password: "synthetic-local", secret: "synthetic-household-session-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), tasks = new Lp2TaskService(store), household = new Lp2HouseholdService(store), purchases = new Lp2Service(store), products = new Lp2ProductService(store);
const key = () => randomUUID();
const monday = "2026-10-19", tuesday = "2026-10-20";
const weekly = { title: "浴室の掃除", domains: ["household"], rule: { kind: "weekly", timezone: "Asia/Tokyo", anchor_on: "2026-10-05", weekdays: [1] } };
type Handler = (request: Request) => Promise<Response>;
type Materialized = { task_id: string; routine_id: string; occurrence_on: string; refs: RecordRef[] };
function request(body: unknown, from = origin) { return new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function command<T>(kind: string, payload: object): Promise<T> {
  const response = await POST(request({ kind, payload }));
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function refused(kind: string, payload: object, status: number, code?: string) {
  const before = (await exportLp2(store, owner)).tables;
  const response = await POST(request({ kind, payload }));
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  if (code) {
    const body = await response.json();
    expect(body).toMatchObject({ code });
    expect(commandOutcome(classify(response.status, body))).toMatchObject({ kind: "rejected", status, code });
  }
  expect((await exportLp2(store, owner)).tables).toEqual(before);
}
async function query<T>(handler: Handler, path: string): Promise<T> {
  const response = await handler(new Request(`${origin}/api/lp2/${path}`));
  expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function status(handler: Handler, path: string) {
  const response = await handler(new Request(`${origin}/api/lp2/${path}`));
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.status;
}
const chore = (id: string, asOf = monday) => query<HouseholdChoreDetail>(getHousehold, `household?id=${id}&as_of=${asOf}`);
async function tableCount(table: string) { return Number((await store.query<{ count: string }>(owner, `SELECT count(*) FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].count); }

beforeAll(async () => { await store.initialize(); }, 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
  context.runtime = { store, tasks, household, products, service: purchases, contexts: new Lp2ContextService(store), activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store) };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("household authenticated routes through the actual embedded store", () => {
  it("enforces auth/origin and refuses forged owners before writes", async () => {
    const before = await tableCount("records");
    context.cookie = undefined;
    for (const [handler, path] of [[getHousehold, `household?as_of=${monday}`], [getHistory, `household-history?chore_id=${key()}`], [getLocations, "household-locations"]] as const) expect(await status(handler, path)).toBe(401);
    expect((await POST(request({ kind: "household.chore.create", payload: { operation_key: key(), name: "未認証" } }))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request({ kind: "household.chore.create", payload: { operation_key: key(), name: "外部" } }, "https://foreign.example"))).status).toBe(403);
    expect((await POST(request({ kind: "household.chore.create", payload: { operation_key: key(), name: "偽装" }, owner: "other" }))).status).toBe(422);
    await refused("household.chore.create", { operation_key: key(), name: "偽装", owner_id: "other" }, 422, "invalid_input");
    await refused("household.record", { operation_key: key(), owner_id: "other" }, 422, "invalid_input");
    expect(await tableCount("records")).toBe(before);
  });

  it("rejects repeated, unknown, forged and malformed Query parameters on every route", async () => {
    const id = key();
    for (const bad of [`as_of=${monday}&as_of=${tuesday}`, `as_of=${monday}&owner=other`, `as_of=${monday}&unknown=1`, `as_of=${monday}&limit=0`, `as_of=${monday}&limit=101`, `as_of=${monday}&limit=abc`, "as_of=2026-02-30", "", `as_of=${monday}&cursor=***`, `as_of=${monday}&scheduling=weekly`,
      `id=${id}`, `id=${id}&as_of=${monday}&status=active`, `id=bad&as_of=${monday}`, `id=${id}&id=${id}&as_of=${monday}`]) {
      expect(await status(getHousehold, `household?${bad}`), bad).toBe(422);
    }
    expect(await status(getHousehold, `household?id=${id}&as_of=${monday}`)).toBe(404);
    for (const bad of ["", "chore_id=bad", `chore_id=${id}&chore_id=${id}`, `id=${id}`, `chore_id=${id}&owner=x`, `chore_id=${id}&from=2026-02-30`, `chore_id=${id}&membership=both`, `chore_id=${id}&from=${tuesday}&to=${monday}`]) {
      expect(await status(getHistory, `household-history?${bad}`), bad).toBe(422);
    }
    expect(await status(getHistory, `household-history?chore_id=${id}`)).toBe(404);
    for (const bad of ["limit=101", "q=a&q=b", `id=${id}`, "owner=x", "cursor=***", "q="]) expect(await status(getLocations, `household-locations?${bad}`), bad).toBe(422);
  });

  it("defines, records, replays and projects canonical Planning changes through real handlers with settled refusals", async () => {
    const created = await command<HouseholdChoreResult>("household.chore.create", { operation_key: key(), name: "浴室", location: `浴室-${key()}`, routine: weekly });
    const view = await chore(created.chore_id);
    expect(view).toMatchObject({ chore: { name: "浴室" }, current_routine: { next_candidate: monday }, history_total_count: 0 });
    expect(JSON.stringify(view)).not.toContain("owner_id");
    const unscheduled = await command<HouseholdChoreResult>("household.chore.create", { operation_key: key(), name: "臨時の家事" });
    const unscheduledView = await chore(unscheduled.chore_id);
    await refused("household.record", { operation_key: key(), chore_id: unscheduled.chore_id, completed_on: monday, target: { kind: "extra", task: { title: "追加のつもり" } }, expected_revisions: unscheduledView.action_refs.record_standalone }, 409, "household_unscheduled");
    const durablePurchase = await command<{ refs: RecordRef[] }>("purchase.create", { operation_key: key(), title: "道具の購入", purchased_on: monday, lines: [{ name: "掃除機", unit: "台", product_kind: "durable", quantity: 1, amount: 10000, domains: ["household"] }] });
    const durable = durablePurchase.refs.find(item => item.type === "product")!;
    await refused("household.chore.create", { operation_key: key(), name: "耐久品を消耗品として選ぶ", products: [durable], expected_revisions: [durable] }, 409, "household_conflict");
    const made = await command<Materialized>("routine.materialize_next", { operation_key: key(), routine_id: created.routine_id, as_of: monday, expected_revisions: view.current_routine!.refs });
    const pending = await chore(created.chore_id);
    expect(pending.action_refs.record_pending).toMatchObject({ task_id: made.task_id, activity_refs: [] });
    await refused("household.record", { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "ad_hoc", task: { title: "単発" } }, expected_revisions: pending.action_refs.record_standalone }, 409, "household_scheduled");
    await refused("household.chore.retire", { operation_key: key(), chore_id: created.chore_id, expected_revisions: pending.action_refs.retire }, 409, "routine_running");
    await refused("household.record", { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "occurrence", task_id: made.task_id }, products: [{ type: "product", id: key(), revision: 1, quantity: 1 }], expected_revisions: pending.action_refs.record_pending!.refs }, 422, "invalid_input");
    const payload = { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "occurrence", task_id: made.task_id }, activity: { action: "create", value: { title: "浴室を掃除", time: { kind: "duration", local_date: monday, duration_minutes: 25 }, domains: [] } }, expected_revisions: pending.action_refs.record_pending!.refs };
    const recorded = await command<HouseholdRecordResult>("household.record", payload);
    expect(await command<HouseholdRecordResult>("household.record", payload)).toEqual(recorded);
    await refused("household.record", { ...payload, completed_on: tuesday }, 409, "operation_conflict");
    expect(recorded).toMatchObject({ task: { task: { state: "completed", completed_on: monday } }, routine: { next_candidate: "2026-10-26" } });
    const history = await query<HouseholdPage<HouseholdHistoryItem>>(getHistory, `household-history?chore_id=${created.chore_id}`);
    expect(history).toMatchObject({ total_count: 1, items: [{ id: made.task_id, membership: "scheduled", state: "completed", activities: [{ id: recorded.activity_id }], products: [] }] });
    await command("task.reopen", { operation_key: key(), task_id: made.task_id, expected_revisions: recorded.task.refs });
    expect((await query<HouseholdPage<HouseholdHistoryItem>>(getHistory, `household-history?chore_id=${created.chore_id}`)).items[0]).toMatchObject({ state: "todo" });
    expect((await chore(created.chore_id)).last_performed).toBeNull();
    const reopened = await chore(created.chore_id, tuesday);
    expect(reopened.action_refs.record_materialize).toBeNull();
    expect(reopened.current_routine?.pending_task?.id).toBe(made.task_id);
    const latestTask = (await tasks.getTask(owner, made.task_id)).refs;
    await command("task.cancel", { operation_key: key(), task_id: made.task_id, expected_revisions: latestTask });
    const clear = await chore(created.chore_id, tuesday);
    await refused("household.record", { operation_key: key(), chore_id: created.chore_id, completed_on: tuesday, target: { kind: "materialize", as_of: tuesday }, expected_revisions: clear.action_refs.record_materialize }, 409, "candidate_not_due");
    const extra = await command<HouseholdRecordResult>("household.record", { operation_key: key(), chore_id: created.chore_id, completed_on: tuesday, target: { kind: "extra", task: { title: "追加の掃除" } }, expected_revisions: clear.action_refs.record_standalone });
    expect(extra.task.task).toMatchObject({ routine_id: null, state: "completed" });
    expect((await chore(created.chore_id, tuesday)).last_performed).toMatchObject({ task_id: extra.task_id, membership: "standalone" });
    const all = await query<HouseholdPage<HouseholdHistoryItem>>(getHistory, `household-history?chore_id=${created.chore_id}&status=all`);
    expect(all.total_count).toBe(2);
    expect(all.items.find(item => item.id === made.task_id)).toMatchObject({ status: "cancelled", activities: [{ id: recorded.activity_id }] });
  });

  it("continues location and chore pages over HTTP with full totals and query-bound cursors, resolving Products by id", async () => {
    const prefix = `API棚-${key().slice(0, 8)}`;
    for (const n of [1, 2, 3]) await command("household.chore.create", { operation_key: key(), name: `${prefix}の家事${n}`, location: `${prefix}-${n}` });
    const seen: HouseholdLocationDto[] = [];
    let page = await query<HouseholdPage<HouseholdLocationDto>>(getLocations, `household-locations?q=${encodeURIComponent(prefix)}&limit=1`);
    expect(page.total_count).toBe(3); seen.push(...page.items);
    while (page.next_cursor) { page = await query<HouseholdPage<HouseholdLocationDto>>(getLocations, `household-locations?q=${encodeURIComponent(prefix)}&limit=1&cursor=${page.next_cursor}`); expect(page.total_count).toBe(3); seen.push(...page.items); }
    expect(seen.map(item => item.location)).toEqual([`${prefix}-1`, `${prefix}-2`, `${prefix}-3`]);
    const first = await query<HouseholdPage<HouseholdLocationDto>>(getLocations, `household-locations?q=${encodeURIComponent(prefix)}&limit=1`);
    const refusedCursor = await getLocations(new Request(`${origin}/api/lp2/household-locations?q=${encodeURIComponent(`${prefix}-1`)}&cursor=${first.next_cursor}`));
    expect(refusedCursor.status).toBe(422); expect(await refusedCursor.json()).toMatchObject({ code: "invalid_cursor" });
    const list = await query<HouseholdPage<HouseholdChoreListItem>>(getHousehold, `household?as_of=${monday}&q=${encodeURIComponent(prefix)}&limit=2`);
    expect(list).toMatchObject({ total_count: 3, has_more: true });
    const rest = await query<HouseholdPage<HouseholdChoreListItem>>(getHousehold, `household?as_of=${monday}&q=${encodeURIComponent(prefix)}&limit=2&cursor=${list.next_cursor}`);
    expect(new Set([...list.items, ...rest.items].map(item => item.chore.id)).size).toBe(3);
    expect(await status(getHousehold, `household?as_of=${tuesday}&q=${encodeURIComponent(prefix)}&cursor=${list.next_cursor}`)).toBe(422);
    await purchases.createPurchase(owner, { operation_key: key(), title: "洗剤の購入", purchased_on: monday, lines: Array.from({ length: 101 }, (_, n) => ({ name: `${prefix}洗剤${n}`, unit: "本", product_kind: "material", quantity: null, amount: 100, domains: [] })) });
    const catalog = await products.listProducts(owner, { q: prefix, limit: 100 });
    const later = (await products.listProducts(owner, { q: prefix, limit: 100, cursor: catalog.next_cursor })).items[0];
    const target = list.items[0].chore.id, detail = await chore(target);
    const created = await command<HouseholdRecordResult>("household.record", { operation_key: key(), chore_id: target, completed_on: monday, target: { kind: "ad_hoc", task: { title: "拭き掃除" } }, products: [later.ref], expected_revisions: [...detail.action_refs.record_standalone, later.ref] });
    expect((await query<HouseholdPage<HouseholdHistoryItem>>(getHistory, `household-history?chore_id=${target}`)).items.find(item => item.id === created.task_id)?.products).toMatchObject([{ id: later.id }]);
  }, 60000);});
