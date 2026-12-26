import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "@/features/lp2/api";
import { renderHook, settle } from "./hook-harness";

// #231 B09 review: the review queue (/records/review) reads its first page again when a next page's total differs
// (restartOnTotalChange), because its order is computed per read. The restart is told to the person, shows busy until
// the new first page answers, and happens at most once per list, so a queue that keeps changing can still be read past
// its first 30 items. usePaged runs here on the hook harness with the first read, the shell and getJson replaced.
vi.mock("react", async importOriginal => (await import("./hook-harness")).mockReact(await importOriginal<Record<string, unknown>>()));
type Item = { id: string };
type Page = { items: Item[]; total: number; cursor: string | null };
const env = vi.hoisted(() => {
  const state = {
    authVersion: 1, leaves: 0,
    first: { current: null as Outcome<unknown> | null, outcome: null as Outcome<unknown> | null },
    reload: (() => {}) as () => void, getJson: ((): Promise<Outcome<unknown>> => new Promise(() => {})) as (url: string) => Promise<Outcome<unknown>>,
    expire: () => {}, leaves_: () => state.leaves, onLeave: () => () => {},
  };
  return state;
});
vi.mock("@/features/lp2/Shell", () => ({ useShell: () => ({ expire: env.expire, authVersion: env.authVersion, leaves: env.leaves_, onLeave: env.onLeave }) }));
vi.mock("@/features/lp2/hooks", () => ({ useLoad: () => ({ current: env.first.current, outcome: env.first.outcome, problem: null, reload: env.reload, dataKey: null }) }));
vi.mock("@/features/lp2/api", async importOriginal => ({ ...await importOriginal<object>(), getJson: (url: string) => env.getJson(url) }));
const { usePaged, pagedRestartNotice, pagedRestartFailedNotice } = await import("@/features/lp2/wardrobe/hooks");

const url = "/api/lp2/ingestion?state=needs_review&order=review&limit=30";
const items = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: `item-${from + i}` }));
const shape = (page: Page) => page;
const keyOf = (item: Item) => item.id;
/** The first read answers with page (a new object each time, as a real read). */
const answerFirst = (page: Page) => { const outcome = { kind: "ok" as const, data: { ...page } }; env.first.current = outcome; env.first.outcome = outcome; };
let reload: ReturnType<typeof vi.fn>, getJson: ReturnType<typeof vi.fn>, next: ((outcome: Outcome<Page>) => void)[];
/** Answers the oldest next-page request. */
const answerNext = async (outcome: Outcome<Page>) => { next.shift()!(outcome); await settle(); };
beforeEach(() => {
  env.authVersion = 1; env.leaves = 0; next = [];
  // The real useLoad keeps the shown page while it reads again; its outcome for the new request is null until it answers.
  reload = vi.fn(() => { env.first.outcome = null; });
  getJson = vi.fn(() => new Promise<Outcome<unknown>>(resolve => next.push(resolve as (outcome: Outcome<Page>) => void)));
  env.reload = reload as unknown as () => void; env.getJson = getJson as unknown as (url: string) => Promise<Outcome<unknown>>;
  answerFirst({ items: items(0, 30), total: 40, cursor: "c1" });
});
afterEach(() => { env.first.current = env.first.outcome = null; });
const render = () => renderHook(() => usePaged<Page, Item>(url, shape, keyOf, { restartOnTotalChange: true }));

describe("usePaged restartOnTotalChange", () => {
  it("restarts once with a notice and busy until the new first page answers, then appends with the id de-dup", async () => {
    const view = render();
    expect(view.current).toMatchObject({ total: 40, hasMore: true, busy: false, notice: "" });
    void view.current.more(); await settle();
    expect(getJson).toHaveBeenLastCalledWith(`${url}&cursor=c1`);
    expect(view.current.busy).toBe(true);
    // The list changed (41 instead of 40): the page is not appended, the first page is read again and the control stays busy.
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(view.current.items).toHaveLength(30);
    expect(view.current).toMatchObject({ busy: true, hasMore: true, notice: "" });
    void view.current.more(); await settle();
    expect(getJson).toHaveBeenCalledTimes(1);

    answerFirst({ items: [{ id: "new" }, ...items(0, 29)], total: 41, cursor: "c2" }); view.rerender();
    expect(view.current).toMatchObject({ busy: false, total: 41, notice: pagedRestartNotice });
    expect(view.current.items.map(keyOf).slice(0, 2)).toEqual(["new", "item-0"]);

    // Changed again: no second restart. The page is appended without the item already shown and its total taken.
    void view.current.more(); await settle();
    expect(getJson).toHaveBeenLastCalledWith(`${url}&cursor=c2`);
    await answerNext({ kind: "ok", data: { items: items(28, 5), total: 42, cursor: "c3" } });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(view.current.items.map(keyOf)).toEqual([...["new", ...items(0, 29).map(keyOf)], ...items(29, 4).map(keyOf)]);
    // The notice belonged to the restart: it is gone once a next page was appended after it.
    expect(view.current).toMatchObject({ total: 42, hasMore: true, busy: false, notice: "" });
  });

  it("allows one restart again after an explicit reload, which also clears the notice", async () => {
    const view = render();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    answerFirst({ items: items(0, 30), total: 41, cursor: "c2" }); view.rerender();
    expect(view.current.notice).toBe(pagedRestartNotice);
    view.current.reload(); await settle();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(view.current.notice).toBe("");
    answerFirst({ items: items(0, 30), total: 41, cursor: "c3" }); view.rerender();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 45, cursor: null } });
    expect(reload).toHaveBeenCalledTimes(3);
    expect(view.current.busy).toBe(true);
  });

  it("allows one restart again under another login, and drops the notice", async () => {
    const view = render();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    answerFirst({ items: items(0, 30), total: 41, cursor: "c2" }); view.rerender();
    expect(view.current.notice).toBe(pagedRestartNotice);
    env.authVersion = 2; answerFirst({ items: items(0, 30), total: 41, cursor: "c3" }); view.rerender();
    expect(view.current.notice).toBe("");
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 44, cursor: null } });
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("ends busy and says so when the first page read again fails", async () => {
    const view = render();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    expect(view.current.busy).toBe(true);
    // The real useLoad keeps the last good page as current and reports the failed outcome.
    env.first.outcome = { kind: "unknown", message: "failed" }; view.rerender();
    expect(view.current).toMatchObject({ busy: false, notice: pagedRestartFailedNotice });
    expect(view.current.items).toHaveLength(30);
  });

  it("does not spend the restart on a failed re-read: the next 続きを表示 restarts again instead of using the old cursor", async () => {
    const view = render();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    env.first.outcome = { kind: "unknown", message: "failed" }; view.rerender();
    expect(view.current).toMatchObject({ busy: false, notice: pagedRestartFailedNotice });
    // Still changed: the old cursor page is not appended; the first page is read again.
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 11), total: 41, cursor: null } });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(view.current.items).toHaveLength(30);
    expect(view.current).toMatchObject({ busy: true, notice: "" });
    answerFirst({ items: items(0, 30), total: 41, cursor: "c2" }); view.rerender();
    expect(view.current).toMatchObject({ busy: false, total: 41, notice: pagedRestartNotice });
  });

  it("clears the failed notice once a next page with the same total is appended", async () => {
    const view = render();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    env.first.outcome = { kind: "unknown", message: "failed" }; view.rerender();
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 40, cursor: null } });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(view.current.items).toHaveLength(40);
    expect(view.current).toMatchObject({ hasMore: false, notice: "" });
  });

  it("keeps the guards: a page answered after another login or an unmount restarts nothing", async () => {
    const view = render();
    void view.current.more(); await settle();
    env.authVersion = 2; view.rerender();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    expect(reload).not.toHaveBeenCalled();
    expect(view.current).toMatchObject({ busy: false, notice: "" });
    void view.current.more(); await settle();
    view.unmount();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    expect(reload).not.toHaveBeenCalled();
  });

  it("appends a differing page at once when the list does not restart", async () => {
    const view = renderHook(() => usePaged<Page, Item>(url, shape, keyOf));
    void view.current.more(); await settle();
    await answerNext({ kind: "ok", data: { items: items(30, 10), total: 41, cursor: null } });
    expect(reload).not.toHaveBeenCalled();
    expect(view.current).toMatchObject({ total: 41, hasMore: false, notice: "" });
    expect(view.current.items).toHaveLength(40);
  });
});
