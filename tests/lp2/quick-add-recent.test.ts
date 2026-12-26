import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome, TimelineView } from "@/features/lp2/api";
import { addDays } from "@/features/lp2/model";
import { renderHook, settle } from "./hook-harness";

// The reads behind 「＋」's 最近の記録 (#212): a period with more Activities than can be read never hides the newest
// ones, and a login that expired during the read is followed by a new read. Runs on the hook harness, without a browser.
vi.mock("react", async importOriginal => (await import("./hook-harness")).mockReact(await importOriginal<Record<string, unknown>>()));
const env = vi.hoisted(() => ({ authVersion: 1, expire: (() => {}) as () => void, getJson: (async () => ({})) as (url: string) => Promise<unknown> }));
vi.mock("@/features/lp2/Shell", async importOriginal => ({ ...await importOriginal<object>(), useShell: () => ({ expire: env.expire, authVersion: env.authVersion }) }));
vi.mock("@/features/lp2/api", async importOriginal => ({ ...await importOriginal<object>(), getJson: (url: string) => env.getJson(url) }));
const { recentActivities, useRecent } = await import("@/features/lp2/QuickAdd");

const today = "2093-05-14", tz = "Asia/Tokyo";
const activity = (title: string) => ({ type: "activity", id: title, title, status: "active", activity_kind: "generic", domains: [], time: { kind: "duration", local_date: today, duration_minutes: 30 } });
const page = (titles: string[], next: string | null = null) => ({ kind: "ok", data: { items: titles.map(activity), has_more: next !== null, next_cursor: next } }) as unknown as Outcome<TimelineView>;
const fromOf = (url: string) => new URL(url, "http://local").searchParams.get("from");

describe("recentActivities", () => {
  /** Periods that start on one of endless never end; every other period is one page named after its first day. */
  const reader = (...endless: string[]) => vi.fn(async (url: string) => endless.includes(fromOf(url)!) ? page(["old"], "more") : page([fromOf(url)!]));
  it("reads the 30 days once when they fit", async () => {
    const read = reader();
    expect(await recentActivities(today, tz, read)).toMatchObject({ kind: "ok", data: [{ id: addDays(today, -29) }] });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("reads the last 7 days, then today, when the longer period does not end within its pages", async () => {
    const month = addDays(today, -29), week = addDays(today, -6);
    expect(await recentActivities(today, tz, reader(month))).toMatchObject({ kind: "ok", data: [{ id: week }] });
    const read = reader(month, week);
    expect(await recentActivities(today, tz, read)).toMatchObject({ kind: "ok", data: [{ id: today }] });
    expect(read).toHaveBeenCalledTimes(21);
  });
  it("returns a failed page as it is, without trying a shorter period", async () => {
    const read = vi.fn(async () => ({ kind: "unauthenticated" }) as Outcome<TimelineView>);
    expect(await recentActivities(today, tz, read)).toEqual({ kind: "unauthenticated" });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("useRecent", () => {
  let expire: ReturnType<typeof vi.fn>;
  const answers = (titles: string[]) => vi.fn(async (url: string) =>
    url.startsWith("/api/lp2/timeline") ? page(titles) : { kind: "ok", data: url.startsWith("/api/lp2/work") || url.startsWith("/api/lp2/learning") ? { items: [] } : { purchases: { items: [] } } });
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
  it("keeps a list already read across a later login, so the record opened in it stays", async () => {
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
  it("says so when a read fails for another reason", async () => {
    env.getJson = async () => ({ kind: "unknown", message: "failed" });
    const view = renderHook(() => useRecent({ tz }, today));
    await settle();
    expect(view.current).toEqual({ kind: "failed" });
  });
});
