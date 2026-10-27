import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2TimelineService } from "../../src/lp2/timeline";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";
import { createSession } from "../../src/platform/auth/session";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { GET as timelineRoute } from "../../src/app/api/lp2/timeline/route";

const at = (date: string, time: string, offset = "+09:00") => `${date}T${time}:00${offset}`;
const interval = (title: string, start: string, end: string, domains: string[], timezone = "Asia/Tokyo") => ({ operation_key: randomUUID(), title, time: { kind: "interval", start, end, timezone }, domains });
const duration = (title: string, local_date: string, minutes: number, domains: string[]) => ({ operation_key: randomUUID(), title, time: { kind: "duration", local_date, duration_minutes: minutes }, domains });
const unknown = (title: string, local_date: string, domains: string[]) => ({ operation_key: randomUUID(), title, time: { kind: "unknown", local_date }, domains });
const datePlan = (title: string, local_date: string, estimated: number | null, domains: string[]) => ({ operation_key: randomUUID(), title, time: { kind: "date", local_date, estimated_minutes: estimated }, domains });
const day = (date = "2026-10-14", tz = "Asia/Tokyo") => ({ from: date, to: date, tz });

/** Counts store entry points so a Query is shown to use exactly one read snapshot and no write. */
function counting(store: Lp2Store) {
  const calls = { read: 0, transact: 0 };
  const wrapped: Lp2Store = {
    initialize: () => store.initialize(), close: () => store.close(), query: (owner, sql, values) => store.query(owner, sql, values),
    read: (owner, work) => { calls.read++; return store.read(owner, work); },
    transact: (owner, work) => { calls.transact++; return store.transact(owner, work); },
  };
  return { wrapped, calls };
}

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store; let activities: Lp2ActivityService; let schedules: Lp2ScheduleService; let timeline: Lp2TimelineService;
    beforeAll(async () => { store = factory(); await store.initialize(); activities = new Lp2ActivityService(store); schedules = new Lp2ScheduleService(store); timeline = new Lp2TimelineService(store); }, 60_000);
    afterAll(async () => { await store?.close(); });

    it("lists the period's Activities and plans in time order as preview DTOs without owner fields", async () => {
      const owner = `timeline-${randomUUID()}`;
      const walk = await activities.createActivity(owner, interval("散歩しながら学習", at("2026-10-14", "20:00"), at("2026-10-14", "20:30"), ["learning", "exercise"]));
      const run = await activities.createActivity(owner, duration("時刻不明の運動", "2026-10-14", 20, ["exercise"]));
      const memo = await activities.createActivity(owner, unknown("片付け", "2026-10-14", []));
      const reserved = await schedules.createSchedule(owner, interval("運動の予定", at("2026-10-14", "18:00"), at("2026-10-14", "18:30"), ["exercise"]));
      const reading = await schedules.createSchedule(owner, datePlan("読書", "2026-10-14", 30, ["learning"]));
      await activities.createActivity(owner, interval("翌日", at("2026-10-15", "07:00"), at("2026-10-15", "07:30"), ["exercise"]));
      const { wrapped, calls } = counting(store);
      const result = await new Lp2TimelineService(wrapped).timeline(owner, day());
      expect(calls).toEqual({ read: 1, transact: 0 });
      expect(result).toMatchObject({ period: { from: "2026-10-14", to: "2026-10-14", timezone: "Asia/Tokyo" }, conditions: { status: "active", domain_filter: null }, limit: 30, has_more: false, next_cursor: null });
      // Dated records sort at the start of their day (Activities before plans, then by id); intervals by their start.
      const dated = [run.activity_id, memo.activity_id].sort();
      expect(result.items.map(item => item.id)).toEqual([...dated, reading.schedule_id, reserved.schedule_id, walk.activity_id]);
      expect(result.items.find(item => item.id === walk.activity_id)).toEqual({
        type: "activity", id: walk.activity_id, revision: 1, status: "active", certainty: "user_confirmed", title: "散歩しながら学習", activity_kind: "generic",
        time: { kind: "interval", start: at("2026-10-14", "20:00"), end: at("2026-10-14", "20:30"), timezone: "Asia/Tokyo", minutes: 30 },
        domains: ["exercise", "learning"], occupancy: null, protected_overlap: null, day: "2026-10-14", ref: { type: "activity", id: walk.activity_id, revision: 1 },
      });
      expect(result.items.find(item => item.id === run.activity_id)).toMatchObject({ time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, domains: ["exercise"] });
      expect(result.items.find(item => item.id === memo.activity_id)).toMatchObject({ time: { kind: "unknown", local_date: "2026-10-14" }, domains: [] });
      expect(result.items.find(item => item.id === reading.schedule_id)).toEqual({
        type: "schedule", id: reading.schedule_id, revision: 1, status: "active", certainty: "user_confirmed", title: "読書", activity_kind: null,
        time: { kind: "date", local_date: "2026-10-14", estimated_minutes: 30 }, domains: ["learning"], occupancy: "reserved", protected_overlap: false, day: "2026-10-14", ref: { type: "schedule", id: reading.schedule_id, revision: 1 },
      });
      const text = JSON.stringify(result);
      expect(text).not.toContain("owner_id");
      expect(text).not.toContain(owner);
      // Another owner, and an owner without any data, see nothing.
      expect((await timeline.timeline(`timeline-${randomUUID()}`, day())).items).toEqual([]);
    });

    it("includes intervals overlapping the period in the display zone and keeps dated records on their fixed date", async () => {
      const owner = `timeline-${randomUUID()}`;
      const night = await activities.createActivity(owner, interval("夜更かし", at("2026-10-13", "23:00"), at("2026-10-14", "01:00"), []));
      const touching = await activities.createActivity(owner, interval("前日の終わり", at("2026-10-13", "22:00"), at("2026-10-14", "00:00"), []));
      const evening = await activities.createActivity(owner, interval("夕方", at("2026-10-14", "20:00"), at("2026-10-14", "20:30"), []));
      const morning = await activities.createActivity(owner, interval("朝", at("2026-10-14", "10:00"), at("2026-10-14", "10:30"), []));
      const fixed = await activities.createActivity(owner, duration("時刻なし", "2026-10-14", 20, []));
      const tokyo = await timeline.timeline(owner, day());
      expect(tokyo.items.map(item => item.id)).toEqual([night.activity_id, fixed.activity_id, morning.activity_id, evening.activity_id]);
      // A record that began before the period is listed on the first day; one ending exactly at the boundary is not in it.
      expect(tokyo.items[0]).toMatchObject({ day: "2026-10-14", time: { start: at("2026-10-13", "23:00"), minutes: 120 } });
      expect(tokyo.items.map(item => item.id)).not.toContain(touching.activity_id);
      expect((await timeline.timeline(owner, day("2026-10-13"))).items.map(item => item.id)).toEqual([touching.activity_id, night.activity_id]);
      // In New York 2026-10-14, Tokyo 20:00 is 07:00 the same date while Tokyo 10:00 is still 10-13; the dated record does not move.
      const york = await timeline.timeline(owner, day("2026-10-14", "America/New_York"));
      expect(york.period.timezone).toBe("America/New_York");
      expect(york.items.map(item => item.id)).toEqual([fixed.activity_id, evening.activity_id]);
      expect(york.items[1]).toMatchObject({ day: "2026-10-14", time: { start: at("2026-10-14", "20:00"), timezone: "Asia/Tokyo" } });
      const span = await timeline.timeline(owner, { from: "2026-10-13", to: "2026-10-14", tz: "Asia/Tokyo" });
      expect(span.items.map(item => [item.id, item.day])).toEqual([[touching.activity_id, "2026-10-13"], [night.activity_id, "2026-10-13"], [fixed.activity_id, "2026-10-14"], [morning.activity_id, "2026-10-14"], [evening.activity_id, "2026-10-14"]]);
    });

    it("filters by confirmed Domains and status without narrowing each record's own Domains", async () => {
      const owner = `timeline-${randomUUID()}`;
      const both = await activities.createActivity(owner, interval("散歩しながら学習", at("2026-10-14", "20:00"), at("2026-10-14", "20:30"), ["exercise", "learning"]));
      const study = await activities.createActivity(owner, duration("復習", "2026-10-14", 20, ["learning"]));
      const plain = await activities.createActivity(owner, unknown("未分類", "2026-10-14", []));
      const dropped = await activities.createActivity(owner, duration("取消した運動", "2026-10-14", 15, ["exercise"]));
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: dropped.activity_id, expected_revisions: dropped.refs });
      const plan = await schedules.createSchedule(owner, datePlan("運動", "2026-10-14", 30, ["exercise"]));
      const ids = async (query: Record<string, unknown>) => (await timeline.timeline(owner, { ...day(), ...query })).items.map(item => item.id).sort();
      expect(await ids({ domains: ["exercise"] })).toEqual([both.activity_id, plan.schedule_id].sort());
      expect(await ids({ domains: ["learning", "exercise", "learning"] })).toEqual([both.activity_id, study.activity_id, plan.schedule_id].sort());
      expect(await ids({ domains: ["household"] })).toEqual([]);
      expect(await ids({})).toEqual([both.activity_id, study.activity_id, plain.activity_id, plan.schedule_id].sort());
      const filtered = await timeline.timeline(owner, { ...day(), domains: ["exercise"] });
      expect(filtered.conditions.domain_filter).toEqual(["exercise"]);
      expect(filtered.items.find(item => item.id === both.activity_id)?.domains).toEqual(["exercise", "learning"]);
      const cancelled = await timeline.timeline(owner, { ...day(), status: "cancelled" });
      expect(cancelled.items).toHaveLength(1);
      expect(cancelled.items[0]).toMatchObject({ id: dropped.activity_id, status: "cancelled", revision: 2, ref: { type: "activity", id: dropped.activity_id, revision: 2 } });
      expect(await ids({ status: "all" })).toEqual([both.activity_id, study.activity_id, plain.activity_id, dropped.activity_id, plan.schedule_id].sort());
      // A cancelled plan follows the same rule and keeps its id.
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions: plan.refs });
      expect(await ids({ domains: ["exercise"] })).toEqual([both.activity_id]);
      expect((await timeline.timeline(owner, { ...day(), status: "cancelled", domains: ["exercise"] })).items.map(item => [item.type, item.status])).toEqual([["activity", "cancelled"], ["schedule", "cancelled"]]);
    });

    it("pages through one stable order with no duplicate or missing record", async () => {
      const owner = `timeline-${randomUUID()}`;
      const created: string[] = [];
      for (let index = 0; index < 3; index++) created.push((await activities.createActivity(owner, duration(`所要時間${index}`, "2026-10-14", 10 + index, []))).activity_id);
      for (const time of ["08:00", "08:00", "09:00", "21:00"]) created.push((await activities.createActivity(owner, interval(`区間${time}`, at("2026-10-14", time), at("2026-10-14", "23:00"), []))).activity_id);
      created.push((await schedules.createSchedule(owner, datePlan("予定", "2026-10-14", null, []))).schedule_id);
      created.push((await schedules.createSchedule(owner, interval("予約", at("2026-10-14", "08:00"), at("2026-10-14", "09:00"), []))).schedule_id);
      const whole = await timeline.timeline(owner, { ...day(), limit: 100 });
      expect(whole.items).toHaveLength(created.length);
      const seen: string[] = [];
      let cursor: string | undefined, pages = 0;
      do {
        const page = await timeline.timeline(owner, { ...day(), limit: 3, ...(cursor ? { cursor } : {}) });
        pages++;
        expect(page.items.length).toBeLessThanOrEqual(3);
        expect(page.has_more).toBe(page.next_cursor !== null);
        seen.push(...page.items.map(item => item.id));
        cursor = page.next_cursor ?? undefined;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(whole.items.map(item => item.id));
      expect(new Set(seen).size).toBe(created.length);
      expect([...seen].sort()).toEqual([...created].sort());
      // A record added after the first page is not duplicated; one sorting later appears on a later page.
      const first = await timeline.timeline(owner, { ...day(), limit: 3 });
      const late = await activities.createActivity(owner, interval("追加", at("2026-10-14", "22:00"), at("2026-10-14", "22:30"), []));
      const rest = await timeline.timeline(owner, { ...day(), limit: 100, cursor: first.next_cursor! });
      expect(rest.items.map(item => item.id)).toContain(late.activity_id);
      expect(rest.items.map(item => item.id).filter(id => first.items.some(item => item.id === id))).toEqual([]);
    });

    it("refuses invalid conditions and cursors with 422 and reads nothing for them", async () => {
      const owner = `timeline-${randomUUID()}`;
      await activities.createActivity(owner, duration("a", "2026-10-14", 10, ["exercise"]));
      await activities.createActivity(owner, duration("b", "2026-10-14", 10, ["exercise"]));
      const reject = (query: Record<string, unknown>, code: string) => expect(timeline.timeline(owner, query)).rejects.toMatchObject({ code, status: 422 });
      for (const bad of [{ ...day(), owner_id: owner }, { ...day(), extra: 1 }, { from: "2026-10-14", to: "2026-10-14" }, { ...day(), limit: 0 }, { ...day(), limit: 101 }, { ...day(), limit: 1.5 }, { ...day(), limit: "10" },
        { ...day(), status: "deleted" }, { ...day(), domains: [] }, { ...day(), domains: ["sleepy"] }, { ...day(), cursor: "" }, { ...day(), cursor: "not a cursor!" }, { ...day(), cursor: "x".repeat(513) }]) {
        await reject(bad, "invalid_input");
      }
      await reject({ from: "2026-10-15", to: "2026-10-14", tz: "Asia/Tokyo" }, "invalid_period");
      await reject({ from: "2026-01-01", to: "2027-01-02", tz: "Asia/Tokyo" }, "invalid_period");
      await reject({ ...day(), tz: "+09:00" }, "invalid_timezone");
      await reject({ ...day("2026-02-30") }, "invalid_date");
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const page = await timeline.timeline(owner, { ...day(), limit: 1 });
      expect(page.has_more).toBe(true);
      await reject({ ...day(), cursor: encode({}) }, "invalid_cursor");
      await reject({ ...day(), cursor: Buffer.from("{not json").toString("base64url") }, "invalid_cursor");
      // A cursor belongs to its conditions: other Domains, status, period or zone would skip or repeat records.
      for (const other of [{ ...day(), domains: ["exercise"] }, { ...day(), status: "all" }, { from: "2026-10-14", to: "2026-10-15", tz: "Asia/Tokyo" }, day("2026-10-14", "UTC")]) {
        await reject({ ...other, cursor: page.next_cursor }, "invalid_cursor");
      }
      const decoded = JSON.parse(Buffer.from(page.next_cursor!, "base64url").toString("utf8"));
      await reject({ ...day(), cursor: encode({ ...decoded, f: "0".repeat(16) }) }, "invalid_cursor");
      await reject({ ...day(), cursor: encode({ ...decoded, k: [decoded.k[0], 2, decoded.k[2], decoded.k[3]] }) }, "invalid_cursor");
      await reject({ ...day(), cursor: encode({ ...decoded, k: [decoded.k[0], decoded.k[1], "purchase", decoded.k[3]] }) }, "invalid_cursor");
      // The limit is not part of the conditions, so the same cursor continues with another page size.
      expect((await timeline.timeline(owner, { ...day(), limit: 5, cursor: page.next_cursor })).items).toHaveLength(1);
    });
    it("lists plans alone when asked, so activities never push a plan off a page, and binds the cursor to that choice", async () => {
      const owner = randomUUID();
      for (let n = 0; n < 3; n++) await activities.createActivity(owner, duration(`活動${n}`, "2026-10-14", 10, []));
      await schedules.createSchedule(owner, datePlan("予定だけ", "2026-10-14", 30, []));
      const plans = await timeline.timeline(owner, { ...day(), types: ["schedule"], limit: 1 });
      expect(plans.items.map(item => [item.type, item.title])).toEqual([["schedule", "予定だけ"]]);
      expect(plans.has_more).toBe(false);
      const mixed = await timeline.timeline(owner, { ...day(), limit: 1 });
      expect(mixed.items[0].type).toBe("activity");
      await expect(timeline.timeline(owner, { ...day(), types: ["schedule"], cursor: mixed.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(timeline.timeline(owner, { ...day(), types: ["purchase"] })).rejects.toMatchObject({ status: 422 });
    });
    it("lists plans of one occupancy when asked, so background plans never push a reserved plan off a page (#97)", async () => {
      const owner = randomUUID(), other = randomUUID();
      const background = (title: string, extra: Record<string, unknown>) => schedules.createSchedule(owner, { operation_key: randomUUID(), title, domains: ["work"], occupancy: "background", ...extra });
      // Background plans sort before the reserved one: a dated plan at the start of the day and intervals from 07:00.
      const shifts = [await background("保護枠", { time: { kind: "date", local_date: "2026-10-14" } })];
      for (let n = 0; n < 3; n++) shifts.push(await background(`勤務${n}`, { time: { kind: "interval", start: at("2026-10-14", `0${7 + n}:00`), end: at("2026-10-14", "18:00"), timezone: "Asia/Tokyo" } }));
      const meeting = await schedules.createSchedule(owner, interval("会議", at("2026-10-14", "15:00"), at("2026-10-14", "16:00"), ["work"]));
      const cancelled = await schedules.createSchedule(owner, interval("取り消した会議", at("2026-10-14", "16:00"), at("2026-10-14", "17:00"), ["work"]));
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: cancelled.schedule_id, expected_revisions: cancelled.refs });
      await activities.createActivity(owner, duration("作業", "2026-10-14", 30, ["work"]));
      await schedules.createSchedule(other, interval("他人の会議", at("2026-10-14", "10:00"), at("2026-10-14", "11:00"), ["work"]));
      const plans = { ...day(), types: ["schedule"] };
      // Without the condition the first page holds background plans only.
      const mixed = await timeline.timeline(owner, { ...plans, limit: 2 });
      expect(mixed.items.map(item => item.occupancy)).toEqual(["background", "background"]);
      const reserved = await timeline.timeline(owner, { ...plans, occupancy: "reserved", limit: 2 });
      expect(reserved.items.map(item => [item.id, item.occupancy])).toEqual([[meeting.schedule_id, "reserved"]]);
      expect(reserved).toMatchObject({ has_more: false, next_cursor: null });
      expect((await timeline.timeline(owner, { ...plans, occupancy: "reserved", status: "all" })).items.map(item => item.id)).toEqual([meeting.schedule_id, cancelled.schedule_id]);
      expect((await timeline.timeline(owner, { ...plans, occupancy: "reserved", domains: ["learning"] })).items).toEqual([]);
      // Background plans page in the same order with a cursor bound to the occupancy.
      const first = await timeline.timeline(owner, { ...plans, occupancy: "background", limit: 3 });
      expect(first.items.every(item => item.occupancy === "background")).toBe(true);
      expect(first.has_more).toBe(true);
      const rest = await timeline.timeline(owner, { ...plans, occupancy: "background", limit: 3, cursor: first.next_cursor });
      expect([...first.items, ...rest.items].map(item => item.id)).toEqual(shifts.map(shift => shift.schedule_id));
      expect(rest.has_more).toBe(false);
      for (const query of [{ ...plans, occupancy: "reserved" }, plans, { ...day() }]) {
        await expect(timeline.timeline(owner, { ...query, cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      }
      await expect(timeline.timeline(owner, { ...plans, occupancy: "background", cursor: mixed.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      // An Activity has no occupancy, so the condition needs plans alone; other values are refused.
      for (const bad of [{ ...day(), occupancy: "reserved" }, { ...day(), types: ["activity", "schedule"], occupancy: "reserved" }, { ...day(), types: ["activity"], occupancy: "background" }, { ...plans, occupancy: "free" }, { ...plans, occupancy: ["reserved"] }, { ...plans, occupancy: null }]) {
        await expect(timeline.timeline(owner, bad)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
      expect((await timeline.timeline(other, { ...plans, occupancy: "background" })).items).toEqual([]);
    });
  });
}

suite("LP2 timeline Query (embedded)", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
// Real PostgreSQL only when the dedicated test database is configured; never substituted by PGlite.
if (url) suite("LP2 timeline Query (PostgreSQL)", () => new PgLp2Store(new Pool({ connectionString: url })));

describe("LP2 timeline route", () => {
  const store = new EmbeddedLp2Store();
  const owner = "lifepilot-owner";
  const config = { password: "synthetic-local", secret: "synthetic-lp2-timeline-".repeat(3), localDevelopment: true };
  const get = (query: string) => timelineRoute(new Request(`http://localhost:3000/api/lp2/timeline?${query}`));
  beforeAll(async () => { await store.initialize(); }, 60_000);
  beforeEach(() => {
    vi.stubEnv("LIFEPILOT_PASSWORD", config.password);
    vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
    context.cookie = createSession(config);
    context.runtime = { store, activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store), timeline: new Lp2TimelineService(store) };
  });
  afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

  it("requires a session and answers an owner without data as an empty page without creating the owner", async () => {
    context.cookie = undefined;
    expect((await get("from=2026-10-14&to=2026-10-14&tz=Asia/Tokyo")).status).toBe(401);
    context.cookie = createSession(config);
    const response = await get("from=2026-10-14&to=2026-10-14&tz=Asia/Tokyo");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ items: [], has_more: false, next_cursor: null });
    expect((await store.query(owner, "SELECT owner_id FROM lp2.owner_scopes WHERE owner_id=$1", [owner])).rows).toEqual([]);
  });

  it("validates parameters strictly and pages through the HTTP boundary", async () => {
    const activities = new Lp2ActivityService(store);
    const first = await activities.createActivity(owner, interval("散歩しながら学習", at("2026-10-20", "20:00"), at("2026-10-20", "20:30"), ["exercise", "learning"]));
    const second = await activities.createActivity(owner, duration("時刻不明の運動", "2026-10-20", 20, ["exercise"]));
    const base = "from=2026-10-20&to=2026-10-20&tz=Asia/Tokyo";
    for (const query of [`${base}&from=2026-10-20`, `${base}&owner_id=x`, `${base}&limit=abc`, `${base}&limit=0`, `${base}&limit=1000`, `${base}&domains=`, `${base}&domains=exercise,,learning`, `${base}&status=deleted`, `${base}&cursor=%2F%2F`, "from=2026-10-20&to=2026-10-20"]) {
      const response = await get(query);
      expect(response.status, query).toBe(422);
      const body = await response.json();
      expect(Object.keys(body).sort()).toEqual(["code", "message", "request_id"]);
      expect(JSON.stringify(body)).not.toContain(owner);
    }
    const page = await (await get(`${base}&limit=1&domains=learning,exercise`)).json();
    expect(page.items.map((item: { id: string }) => item.id)).toEqual([second.activity_id]);
    expect(page.has_more).toBe(true);
    const next = await (await get(`${base}&limit=1&domains=learning,exercise&cursor=${page.next_cursor}`)).json();
    expect(next.items.map((item: { id: string }) => item.id)).toEqual([first.activity_id]);
    expect(next).toMatchObject({ has_more: false, next_cursor: null });
    expect(JSON.stringify([page, next])).not.toContain("owner_id");
    expect((await get(`${base}&limit=1&cursor=${page.next_cursor}`)).status).toBe(422);
  });

  it("passes the occupancy condition through the HTTP boundary only with plans alone (#97)", async () => {
    const schedules = new Lp2ScheduleService(store);
    const base = "from=2026-10-21&to=2026-10-21&tz=Asia/Tokyo&types=schedule";
    await schedules.createSchedule(owner, { operation_key: randomUUID(), title: "勤務", time: { kind: "interval", start: at("2026-10-21", "09:00"), end: at("2026-10-21", "18:00"), timezone: "Asia/Tokyo" }, domains: ["work"], occupancy: "background" });
    const meeting = await schedules.createSchedule(owner, interval("会議", at("2026-10-21", "15:00"), at("2026-10-21", "16:00"), ["work"]));
    const page = await (await get(`${base}&occupancy=reserved&limit=1`)).json();
    expect(page.items.map((item: { id: string; occupancy: string }) => [item.id, item.occupancy])).toEqual([[meeting.schedule_id, "reserved"]]);
    expect(page.has_more).toBe(false);
    expect((await (await get(`${base}&occupancy=background`)).json()).items.map((item: { title: string }) => item.title)).toEqual(["勤務"]);
    for (const query of [`${base}&occupancy=free`, `${base}&occupancy=`, `${base}&occupancy=reserved&occupancy=reserved`, `${base}&occupancy=reserved,background`, "from=2026-10-21&to=2026-10-21&tz=Asia/Tokyo&occupancy=reserved"]) {
      expect((await get(query)).status, query).toBe(422);
    }
  });
});
