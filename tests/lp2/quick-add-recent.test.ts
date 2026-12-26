import { beforeEach, describe, expect, it, vi } from "vitest";
import { addDays } from "@/features/lp2/model";
import type { Recent } from "@/features/lp2/rerecord";
import { renderHook, settle } from "./hook-harness";

// The reads behind 「＋」's 最近の記録 (#212): a period with more Activities than can be read never hides the newest
// ones, and a login that expired during the read is followed by a new read. Runs on the hook harness, without a browser.
vi.mock("react", async importOriginal => (await import("./hook-harness")).mockReact(await importOriginal<Record<string, unknown>>()));
const env = vi.hoisted(() => ({ authVersion: 1, expire: (() => {}) as () => void, getJson: (async () => ({})) as (url: string) => Promise<unknown> }));
vi.mock("@/features/lp2/Shell", async importOriginal => ({ ...await importOriginal<object>(), useShell: () => ({ expire: env.expire, authVersion: env.authVersion }) }));
vi.mock("@/features/lp2/api", async importOriginal => ({ ...await importOriginal<object>(), getJson: (url: string) => env.getJson(url) }));
const { newestRows, quickRecentList, useRecent } = await import("@/features/lp2/QuickAdd");

const today = "2093-05-14", tz = "Asia/Tokyo", month = { from: addDays(today, -29), to: today, tz };
const time = (day: string) => ({ kind: "duration", local_date: day, duration_minutes: 30 });
const activity = (id: string, day = today) => ({ type: "activity", id, title: id, status: "active", activity_kind: "generic", domains: [], time: time(day) });
const work = (id: string, day: string) => ({ work: { id, activity_id: `${id}-activity`, content: id, status: "active" }, activity: { activity: { title: id, domains: ["work"], time: time(day) } } });
type Row = { day: string; row: unknown };
/** The three lists on real periods and cursors: oldest first, 100 rows a page, as the server pages them. */
const server = (rows: { timeline?: Row[]; work?: Row[] }) => vi.fn(async (url: string) => {
  const { pathname, searchParams: query } = new URL(url, "http://local");
  const all = (pathname.endsWith("/timeline") ? rows.timeline : pathname.endsWith("/work") ? rows.work : undefined) ?? [];
  const found = all.filter(row => row.day >= query.get("from")! && row.day <= query.get("to")!).sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0);
  const at = Number(query.get("cursor") ?? 0), next = at + 100;
  return { kind: "ok", data: { items: found.slice(at, next).map(row => row.row), has_more: next < found.length, next_cursor: next < found.length ? String(next) : null } };
});
const many = (count: number, day: string, make: (id: string, day: string) => unknown = activity): Row[] => Array.from({ length: count }, (_, i) => ({ day, row: make(`${day}-${i}`, day) }));
const rowsOf = async (read: ReturnType<typeof server>) => {
  const outcome = await newestRows(month, read as never);
  if (outcome.kind !== "ok") throw new Error(outcome.kind);
  return outcome.data;
};

describe("newestRows", () => {
  it("reads each list once when the 30 days fit in a page, and follows the cursor when they do not", async () => {
    const small = server({ timeline: many(3, today) });
    expect((await rowsOf(small))!.activities).toHaveLength(3);
    expect(small).toHaveBeenCalledTimes(3);
    expect((await rowsOf(server({ timeline: many(1000, today) })))!.activities).toHaveLength(1000);
  });
  it("keeps the newest records when the 30 days hold too many", async () => {
    const data = await rowsOf(server({ timeline: [...many(1500, addDays(today, -20)), ...many(2, today)] }));
    expect(data!.activities.map(item => item.id)).toEqual([`${today}-0`, `${today}-1`]);
  });
  it("goes back to the older half when the newer one is empty, instead of showing no records", async () => {
    const data = await rowsOf(server({ timeline: [...many(900, addDays(today, -20)), ...many(900, addDays(today, -19))] }));
    expect(new Set(data!.activities.map(item => item.id.slice(0, 10)))).toEqual(new Set([addDays(today, -19)]));
  });
  it("goes back too when the newer half holds only records the list never offers", async () => {
    const sleep = (id: string, day: string) => ({ ...activity(id, day), activity_kind: "bed_interval" });
    const old = addDays(today, -20);
    const data = await rowsOf(server({ timeline: [...many(600, old), ...many(600, addDays(today, -28)), ...many(5, today, sleep)] }));
    expect(data!.activities.some(item => item.id.startsWith(old))).toBe(true);
  });
  it("shortens the Activities with the sessions, so a session's Activity never comes without it", async () => {
    const old = addDays(today, -20);
    const data = await rowsOf(server({ work: [...many(1500, old, work), ...many(1, today, work)], timeline: [{ day: old, row: activity(`${old}-0-activity`, old) }, { day: today, row: activity("new") }] }));
    expect(data!.work).toHaveLength(1);
    expect(data!.activities.map(item => item.id)).toEqual(["new"]);
  });
  it("answers null, not an empty list, when one day alone holds too many", async () => {
    expect(await rowsOf(server({ timeline: many(1001, today) }))).toBeNull();
  });
});

describe("quickRecentList", () => {
  const item = (id: string, domains: string[]) => ({ type: "activity", id, title: id, time: time(today), domains, day: today, at: "" }) as unknown as Recent;
  it("keeps the opened record when others push it past the limit or its area is hidden", () => {
    const items = [...Array.from({ length: 6 }, (_, i) => item(`w${i}`, ["work"])), item("run", ["exercise"])];
    const ids = (show: (area: string) => boolean, open: string | null) => quickRecentList(items, show, open).map(entry => entry.id);
    expect(ids(() => true, null)).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]);
    expect(ids(() => true, "activity-run")).toEqual(["w0", "w1", "w2", "w3", "w4", "w5", "run"]);
    expect(ids(area => area !== "exercise" && area !== "work", "activity-run")).toEqual(["run"]);
  });
});

describe("useRecent", () => {
  let expire: ReturnType<typeof vi.fn>;
  const answers = (titles: string[]) => {
    const lists = server({ timeline: titles.map(title => ({ day: today, row: activity(title) })) });
    return vi.fn(async (url: string): Promise<unknown> => url.startsWith("/api/lp2/resources") ? { kind: "ok", data: { purchases: { items: [] } } } : lists(url));
  };
  beforeEach(() => { env.authVersion = 1; expire = vi.fn(); env.expire = expire as unknown as () => void; });
  it("reads again after the login that ended the first read", async () => {
    env.getJson = async () => ({ kind: "unauthenticated" });
    const view = renderHook(() => useRecent({ tz }, today));
    await settle();
    expect(expire).toHaveBeenCalledTimes(1);
    expect(view.current).toEqual({ kind: "loading" });
    env.getJson = answers(["散歩"]); env.authVersion = 2; view.rerender();
    await settle();
    expect(view.current).toMatchObject({ kind: "ok", items: [{ id: "散歩" }] });
  });
  it("keeps a list already read across a later login, without another read", async () => {
    env.getJson = answers(["散歩"]);
    const view = renderHook(() => useRecent({ tz }, today));
    await settle();
    const shown = view.current, later = answers([]);
    env.getJson = later; env.authVersion = 2; view.rerender();
    await settle();
    expect(later).not.toHaveBeenCalled();
    expect(view.current).toBe(shown);
  });
  it("reads the first time zone again after a failed read of another one", async () => {
    let zone = tz;
    env.getJson = answers(["散歩"]);
    const view = renderHook(() => useRecent({ tz: zone }, today));
    await settle();
    env.getJson = async () => ({ kind: "unknown", message: "failed" }); zone = "UTC"; view.rerender();
    await settle();
    expect(view.current).toEqual({ kind: "failed" });
    env.getJson = answers(["散歩"]); zone = tz; view.rerender();
    await settle();
    expect(view.current).toMatchObject({ kind: "ok", items: [{ id: "散歩" }] });
  });
  it("asks for the login on a 401 of any read, though another read failed first and one is still waiting", async () => {
    env.getJson = async url => url.startsWith("/api/lp2/timeline") ? { kind: "unknown", message: "failed" } : url.startsWith("/api/lp2/work") ? { kind: "unauthenticated" } : new Promise(() => {});
    const view = renderHook(() => useRecent({ tz }, today));
    await settle();
    expect(expire).toHaveBeenCalledTimes(1);
    expect(view.current).toEqual({ kind: "loading" });
  });
  it("asks for no further page once the list is closed", async () => {
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const urls: string[] = [];
    env.getJson = async url => { urls.push(url); await held; return { kind: "ok", data: { items: [], has_more: true, next_cursor: "next" } }; };
    const view = renderHook(() => useRecent({ tz }, today));
    await settle();
    expect(urls).toHaveLength(4);
    view.unmount(); release();
    await settle();
    expect(urls).toHaveLength(4);
  });
  it("drops the answer of an earlier time zone that arrives after the current one", async () => {
    let zone = tz, release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; }), late = answers(["古い"]);
    env.getJson = async url => { await held; return late(url); };
    const view = renderHook(() => useRecent({ tz: zone }, today));
    env.getJson = answers(["新しい"]); zone = "UTC"; view.rerender();
    await settle();
    release();
    await settle();
    expect(late).toHaveBeenCalled();
    expect(view.current).toMatchObject({ kind: "ok", items: [{ id: "新しい" }] });
  });
  it("says so when a read fails for another reason", async () => {
    env.getJson = async () => ({ kind: "unknown", message: "failed" });
    const view = renderHook(() => useRecent({ tz }, today));
    await settle();
    expect(view.current).toEqual({ kind: "failed" });
  });
});
