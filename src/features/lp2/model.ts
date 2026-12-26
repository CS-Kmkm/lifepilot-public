import { foodFilterQuery } from "./food/filter";
import { sanitizeReturn as reviewSearchReturn } from "./review-search/filters";
import type { ResourceMoneyTotals, ResourceView } from "@/contracts/lp2-resources";
import type { Area } from "@/contracts/lp2-settings";
import type { Outcome } from "./api";
import { domains, type Domain } from "@/lp2/types";
import { isValidTimezone, localDateOf } from "./zoned";
import { choreFilterQuery, readChoreFilter } from "./household/filter";
import { inventoryFilterQuery, readInventoryFilter } from "./inventory/filter";

// URL state and display helpers shared by every LP2 screen. Pure: no fetch, no DOM.
export { domains, type Domain };
export const domainLabels: Record<Domain, string> = { food: "食事", sleep: "睡眠", exercise: "運動", household: "家事", wardrobe: "衣服", work: "仕事", learning: "学習" };
/** Names of the navigation areas (display settings), the same as their menu entries; each opens /domains/<area>. */
export const areaLabels: Record<Area, string> = { food: "食事", sleep: "睡眠・体調", exercise: "運動", household: "日用品", chores: "家事", wardrobe: "衣服・所有物", work: "仕事", learning: "学習" };
export const statuses = ["active", "cancelled", "all"] as const;
export type Status = typeof statuses[number];
export const statusLabels: Record<Status, string> = { active: "有効のみ", cancelled: "取消済みのみ", all: "すべて" };
export const defaultTimezone = "Asia/Tokyo";
/** The UI shows at most this many days at once; the APIs allow longer periods. */
export const maximumRangeDays = 31;
const minimumDate = "1980-01-01", maximumDate = "2199-12-31";

export interface ViewState { from: string; to: string; tz: string; domains: Domain[]; status: Status }

export function isLocalDate(value: string | null | undefined): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const epoch = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === value && value >= minimumDate && value <= maximumDate;
}
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
/** Inclusive number of calendar days from from to to. */
export function dayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}
export function todayIn(timezone: string, now: Date = new Date()): string { return localDateOf(now.getTime(), timezone); }

/**
 * Read from,to,tz,domains,status. Invalid or out-of-range values fall back to defaults
 * (today in the zone, at most 31 days) and are reported, never silently reinterpreted.
 */
export function readViewState(get: (key: string) => string | null, now: Date = new Date()): { state: ViewState; notices: string[] } {
  const notices: string[] = [];
  let tz = get("tz") ?? defaultTimezone;
  if (!isValidTimezone(tz)) { notices.push(`タイムゾーンを確認できないため、${defaultTimezone}で表示しています。`); tz = defaultTimezone; }
  const today = todayIn(tz, now);
  const rawFrom = get("from"), rawTo = get("to");
  let from = rawFrom ?? rawTo ?? today, to = rawTo ?? rawFrom ?? today;
  if (!isLocalDate(from) || !isLocalDate(to) || from > to) {
    notices.push("期間を確認できないため、今日を表示しています。");
    from = today; to = today;
  } else if (dayCount(from, to) > maximumRangeDays) {
    notices.push(`一度に表示できるのは${maximumRangeDays}日までです。開始日から${maximumRangeDays}日を表示しています。`);
    to = addDays(from, maximumRangeDays - 1);
  }
  const selected: Domain[] = [];
  const rawDomains = get("domains");
  if (rawDomains !== null) {
    const names = rawDomains.split(",");
    if (names.some(name => !(domains as readonly string[]).includes(name))) notices.push("分からない領域の指定は外しました。");
    for (const domain of domains) if (names.includes(domain)) selected.push(domain);
  }
  let status = (get("status") ?? "active") as Status;
  if (!statuses.includes(status)) { notices.push("状態の指定を確認できないため、有効な記録を表示しています。"); status = "active"; }
  return { state: { from, to, tz, domains: selected, status }, notices };
}
/** Canonical query text for a view; extra keys (mode, return) are appended after it. */
export function viewQuery(state: ViewState, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams({ from: state.from, to: state.to, tz: state.tz });
  if (state.domains.length) params.set("domains", state.domains.join(","));
  if (state.status !== "active") params.set("status", state.status);
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) params.set(key, value);
  return params.toString();
}
/** Zone and Domains only, for a page that opens on today. */
export function zoneQuery(state: ViewState): string {
  const params = new URLSearchParams({ tz: state.tz });
  if (state.domains.length) params.set("domains", state.domains.join(","));
  return params.toString();
}
export const hrefWith =(path: string, state: ViewState, extra?: Record<string, string | undefined>) => `${path}?${viewQuery(state, extra)}`;

const uuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const returnablePath = new RegExp(`^(/home|/search|/review|/capture|/records/review|/settings/connections|/settings|/manage/products|/records|/records/new|/records/purchase/new|/manage/goals|/manage/procedures|/manage/contexts|/manage/tasks|/manage/time|/manage/calendar|/manage/money|/manage/inventory|/domains/food|/domains/household|/domains/sleep|/domains/exercise|/domains/work|/domains/learning|/domains/wardrobe|/domains/chores`
  + `|/records/household-chore/${uuidPattern}|/records/owned-item/${uuidPattern}|/records/outfit/${uuidPattern}|/records/wear/${uuidPattern}|/records/care/${uuidPattern}|/records/goal/${uuidPattern}|/records/procedure/${uuidPattern}|/records/context/${uuidPattern}|/records/work/${uuidPattern}|/records/learning/${uuidPattern}|/records/learning-material/${uuidPattern}|/records/task/${uuidPattern}|/records/routine/${uuidPattern}|/records/activity/${uuidPattern}|/records/schedule/${uuidPattern}|/records/purchase/${uuidPattern}|/records/sleep/${uuidPattern}|/records/measurement/${uuidPattern}|/records/exercise/${uuidPattern}|/records/exercise-menu/${uuidPattern}|/manage/inventory/${uuidPattern})$`);
export const isUuid = (value: string) => new RegExp(`^${uuidPattern}$`).test(value);
export const safeDeadlineCursor = (value: string | null) => value && value.length <= 1024 && /^[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
const managementPaths = new Set(["/capture", "/records/review", "/manage/products", "/settings", "/settings/connections"]);
/** These workspaces read their own scalar conditions, never the general date/status filters.
 * Rebuild only known keys, reject duplicate/invalid selectors, and bound nested return hops.
 */
function managementReturn(url: URL, now: Date, depth: number): string | null {
  const selector = url.pathname === "/records/review" || url.pathname === "/settings/connections" ? "source" : url.pathname === "/manage/products" ? "id" : null;
  const allowed = new Set(["return", ...(selector ? [selector] : []), ...(url.pathname === "/manage/products" ? ["status"] : [])]);
  const keys = [...url.searchParams.keys()];
  if (url.hash || keys.some(k => !allowed.has(k)) || new Set(keys).size !== keys.length) return null;
  const query = new URLSearchParams();
  if (selector && url.searchParams.has(selector)) {
    const value = url.searchParams.get(selector)!;
    if (!isUuid(value)) return null;
    query.set(selector, value.toLowerCase());
  }
  const status = url.searchParams.get("status");
  if (status !== null && status !== "active" && status !== "all") return null;
  if (status === "active") query.set("status", status);
  if (url.searchParams.has("return")) {
    const back = depth < 3 ? safeReturn(url.searchParams.get("return"), now, depth + 1) : null;
    if (!back) return null;
    query.set("return", back);
  }
  return `${url.pathname}${query.size ? `?${query}` : ""}`;
}
/** The review queue selects a source item and the connections page a source (both ?source=); capture only carries a validated return URL. */
export function readIngestionLocation(path: "/records/review" | "/capture" | "/settings/connections", params: { toString(): string }, now: Date = new Date()) {
  const href = managementReturn(new URL(`${path}?${params}`, "http://lp2.invalid"), now, 0);
  const url = new URL(href ?? path, "http://lp2.invalid");
  return { source: url.searchParams.get("source"), back: url.searchParams.get("return"), href: url.pathname + url.search, invalid: href === null };
}
export function readProductLocation(params: { toString(): string }, now: Date = new Date()) {
  const href = managementReturn(new URL(`/manage/products?${params}`, "http://lp2.invalid"), now, 0);
  const url = new URL(href ?? "/manage/products", "http://lp2.invalid");
  return { selected: url.searchParams.get("id"), status: url.searchParams.get("status") === "active" ? "active" : "all", back: url.searchParams.get("return"), href: url.pathname + url.search, invalid: href === null };
}
/** Existing record routes whose source can be inspected without changing the specialist page. */
export function provenanceRecordId(pathname: string, params: { get(key: string): string | null; getAll(key: string): string[] }) {
  const tail = pathname.split("/").at(-1) ?? "";
  if ((pathname.startsWith("/records/") || pathname.startsWith("/manage/inventory/")) && returnablePath.test(pathname) && isUuid(tail)) return tail.toLowerCase();
  const selector = pathname === "/domains/food" ? "entry" : pathname === "/manage/money" && params.get("f-kind") === "transactions" ? "f-id" : null;
  if (!selector || params.getAll(selector).length !== 1 || !isUuid(params.get(selector) ?? "")) return null;
  return params.get(selector)!.toLowerCase();
}
const monthPath = new RegExp(`^(/records|/records/purchase/new|/manage/money|/manage/inventory|/domains/food|/domains/household|/domains/sleep|/domains/exercise|/domains/work|/domains/learning|/domains/wardrobe|/records/purchase/${uuidPattern}|/manage/inventory/${uuidPattern})$`);
const inventoryDetailPath = new RegExp(`^/manage/inventory/${uuidPattern}$`);
/**
 * The Stock list keeps its own conditions; a Product detail keeps exactly one flat return (its list,
 * a Domain workspace, a purchase…), never another Product detail or a nested chain.
 */
function inventoryReturn(url: URL, state: ViewState, now: Date): string | null {
  const view = { ...state, status: "active" as const };
  if (url.pathname === "/manage/inventory") return hrefWith(url.pathname, view, inventoryFilterQuery(readInventoryFilter(key => url.searchParams.get(key)).filter));
  if (!inventoryDetailPath.test(url.pathname)) return null;
  const nested = url.searchParams.get("return");
  const back = nested ? safeReturn(nested, now) : null;
  const target = back ? new URL(back, "http://lp2.invalid") : null;
  const flat = target && (!target.searchParams.has("return") || managementPaths.has(target.pathname)) && !inventoryDetailPath.test(target.pathname) ? back : null;
  return hrefWith(url.pathname, view, { return: flat ?? undefined });
}
/** Whether a URL of this path without from/to opens on the month up to today (the resource pages) rather than on today. */
export const opensOnMonth = (pathname: string) => monthPath.test(pathname);
/** One period default for resource pages, their links and their navigation identity. */
export function resourceState(state: ViewState, params: { has(key: string): boolean }, now: Date): ViewState {
  if (params.has("from") || params.has("to")) return state;
  const today = todayIn(state.tz, now);
  return { ...state, from: `${today.slice(0, 8)}01`, to: today };
}
/**
 * The view state the page at pathname shows: readViewState, with a resource page's bare period
 * taken from resourceState. useView, viewIdentity, safeReturn and the menu all read a page's view
 * here, so a bare resource URL and its period written out are one view and carry one period.
 */
export function readPageState(pathname: string, get: (key: string) => string | null, now: Date = new Date()): { state: ViewState; notices: string[] } {
  const read = readViewState(get, now);
  if (!opensOnMonth(pathname)) return read;
  return { state: resourceState(read.state, { has: key => get(key) !== null }, now), notices: read.notices };
}
/**
 * A return target is accepted only as one of the implemented LP2 paths (detail paths with a strict
 * UUID); its query is rebuilt from validated view state, so no external origin, scheme or unknown
 * parameter survives.
 */
// A full valid Japanese search/location pair can expand across two URL-encoded return hops.
export const maximumReturnLength = 8192;
export function safeReturn(raw: string | null | undefined, now: Date = new Date(), depth = 0): string | null {
  if (typeof raw !== "string" || raw.length > maximumReturnLength || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return null; }
  if (url.origin !== "http://lp2.invalid" || !returnablePath.test(url.pathname)) return null;
  if (managementPaths.has(url.pathname)) return managementReturn(url, now, depth);
  const { state } = readPageState(url.pathname, key => url.searchParams.get(key), now);
  if (url.pathname === "/search" || url.pathname === "/review") return `${url.pathname}?${new URLSearchParams(Object.entries(reviewSearchReturn(url.pathname, url.searchParams)).filter(([, value]) => value !== undefined) as [string, string][])}`;
  if (url.pathname === "/domains/food") return hrefWith(url.pathname, state, { ...foodFilterQuery(key => url.searchParams.get(key)), return: foodEntryReturn(url.searchParams.get("return"), now, depth), entry: isUuid(url.searchParams.get("entry") ?? "") ? url.searchParams.get("entry")! : undefined });
  if (url.pathname === "/manage/money") return hrefWith(url.pathname, state, financeQuery(key => url.searchParams.get(key), now));
  if (url.pathname === "/domains/chores") {
    return hrefWith(url.pathname, { ...state, domains: [], status: "active" }, choreFilterQuery(readChoreFilter(key => url.searchParams.get(key)).filter));
  }
  if (url.pathname.startsWith("/records/household-chore/")) {
    // Keep exactly one Household workspace return through canonical Task/Routine/Activity
    // detours. A workspace ignores its own return, so recursion cannot grow a return chain.
    const nested = url.searchParams.get("return");
    const back = nested && nested.startsWith("/domains/chores?") ? safeReturn(nested, now) : foodSourceReturn(nested, now) ?? null;
    return hrefWith(url.pathname, { ...state, domains: [], status: "active" }, { return: back ?? undefined });
  }
  const inventory = inventoryReturn(url, state, now);
  if (inventory) return inventory;
  if (url.pathname === "/manage/calendar") {
    if (url.searchParams.getAll("deadlines_cursor").length > 1) return null;
    const rawCursor = url.searchParams.get("deadlines_cursor"), cursor = safeDeadlineCursor(rawCursor);
    if (rawCursor !== null && !cursor) return null;
    return hrefWith(url.pathname, state, { deadlines_cursor: cursor });
  }
  const mode = url.pathname === "/records/new" && url.searchParams.get("mode") === "plan" ? "plan" : undefined;
  const tab = url.pathname === "/manage/tasks" && url.searchParams.get("tab") === "routines" ? "routines" : undefined;
  const detail = url.pathname.startsWith("/records/") && isUuid(url.pathname.split("/").at(-1) ?? "");
  const back = detail && depth < 3 ? safeReturn(url.searchParams.get("return"), now, depth + 1) : null;
  return hrefWith(url.pathname, state, { mode, tab, return: back ?? undefined });
}

/**
 * What a URL shows, whatever its query order, defaults spelled out or left implicit, or keys no
 * page reads: the path with its validated view state, the new-record mode and the safe return
 * target. URLs with the same identity show the same page and keep the same form.
 */
export function viewIdentity(url: URL, now: Date = new Date()): string {
  const get = (key: string) => url.searchParams.get(key);
  const { state } = readPageState(url.pathname, get, now);
  if (managementPaths.has(url.pathname)) return managementReturn(url, now, 0) ?? `${url.pathname}?invalid=${encodeURIComponent(url.search)}`;
  if (url.pathname === "/search" || url.pathname === "/review") return `${url.pathname}?${new URLSearchParams(Object.entries(reviewSearchReturn(url.pathname, url.searchParams)).filter(([, value]) => value !== undefined) as [string, string][])}`;
  if (url.pathname === "/domains/food") return hrefWith(url.pathname, state, { ...foodFilterQuery(key => url.searchParams.get(key)), return: foodEntryReturn(url.searchParams.get("return"), now, 0), entry: isUuid(get("entry") ?? "") ? get("entry")! : undefined });
  if (url.pathname === "/manage/money") return hrefWith(url.pathname, state, financeQuery(get, now));
  // The Stock list and a Product detail are identified by exactly what their safe return keeps.
  const inventory = inventoryReturn(url, state, now);
  if (inventory) return inventory;
  if (url.pathname === "/manage/calendar") return safeReturn(url.pathname + url.search, now) ?? `${url.pathname}?invalid=${encodeURIComponent(url.search)}`;
  const mode = url.pathname === "/records/new" && get("mode") === "plan" ? "plan" : undefined;
  const tab = url.pathname === "/manage/tasks" && get("tab") === "routines" ? "routines" : undefined;
  // An entry screen started from an earlier record (#212) is another form than the empty one, and than one started from another record.
  const again = againPaths.has(url.pathname) && isUuid(get("again") ?? "") ? get("again")!.toLowerCase() : undefined;
  return hrefWith(url.pathname, state, { mode, tab, again, return: safeReturn(get("return"), now) ?? undefined });
}
/** The entry screens that can start from an earlier record (?again=<id>, #212). */
const againPaths = new Set(["/records/new", "/records/purchase/new", "/domains/work", "/domains/learning"]);

/**
 * The moment whose date fills the defaults of a shown page (a bare URL opens on "today"), with the
 * identity it gave that page. One page keeps one moment: a link, history entry or form compares and
 * renders under it, so passing midnight never turns the same open form into "another" one.
 */
export interface ShownClock { readonly now: Date; readonly identity: string }
/**
 * The clock a URL is shown under: the shown page's clock when the URL is the same view under it,
 * else the clock already taken for that URL while it was being rendered, else a fresh one. Pure.
 */
export function clockFor(shown: ShownClock | null, candidate: ShownClock | null, url: URL, fresh: () => Date): ShownClock {
  for (const clock of [shown, candidate]) if (clock && viewIdentity(url, clock.now) === clock.identity) return clock;
  const now = fresh();
  return { now, identity: viewIdentity(url, now) };
}

const destinations: [RegExp, string][] = [
  [/^\/manage\/goals$/, "目標"], [/^\/manage\/procedures$/, "手続き"], [/^\/records\/goal\//, "目標の詳細"], [/^\/records\/procedure\//, "手続きの詳細"],
  [/^\/domains\/exercise$/, "運動"], [/^\/records\/exercise\//, "運動の詳細"], [/^\/records\/exercise-menu\//, "運動メニューの詳細"],
  [/^\/domains\/sleep$/, "睡眠・体調"], [/^\/records\/sleep\//, "睡眠の詳細"], [/^\/records\/measurement\//, "計測の詳細"],
  [/^\/domains\/work$/, "仕事"], [/^\/domains\/learning$/, "学習"], [/^\/records\/work\//, "仕事の詳細"], [/^\/records\/learning\//, "学習の詳細"], [/^\/records\/learning-material\//, "教材の詳細"], [/^\/manage\/contexts$/, "プロジェクト・文脈"], [/^\/records\/context\//, "文脈の詳細"],
  [/^\/manage\/tasks$/, "タスク・習慣"], [/^\/records\/task\//, "タスクの詳細"], [/^\/records\/routine\//, "繰返しの詳細"],
  [/^\/domains\/wardrobe$/, "衣服・所有物"], [/^\/records\/owned-item\//, "所有物の詳細"], [/^\/records\/outfit\//, "組合せの詳細"], [/^\/records\/wear\//, "着用の詳細"], [/^\/records\/care\//, "手入れの詳細"],
  [/^\/home$/, "ホーム"], [/^\/day-close$/, "1日の締め"], [/^\/records$/, "記録"], [/^\/records\/new$/, "記録の入力"], [/^\/records\/purchase\/new$/, "購入の記録"],
  [/^\/records\/purchase\//, "購入の詳細"], [/^\/records\/activity\//, "活動の詳細"], [/^\/records\/schedule\//, "予定の詳細"],
  [/^\/manage\/calendar$/, "予定"], [/^\/manage\/time$/, "時間"], [/^\/manage\/money$/, "お金"], [/^\/manage\/inventory$/, "在庫"], [/^\/manage\/inventory\//, "在庫の品目"],
  [/^\/domains\/food$/, "食事"], [/^\/domains\/household$/, "日用品"], [/^\/search$/, "検索"], [/^\/review$/, "振り返り"],
  [/^\/domains\/chores$/, "家事"], [/^\/records\/household-chore\//, "家事の詳細"],
  [/^\/capture$/, "取り込み"], [/^\/records\/review$/, "確認待ち"], [/^\/settings\/connections$/, "取得元と許可"], [/^\/settings$/, "表示と許可"], [/^\/manage\/products$/, "品目の整理"],
];
/** Short name of an LP2 page, for "moving to …" and the top bar. */
export const destinationLabel = (pathname: string) => destinations.find(([pattern]) => pattern.test(pathname))?.[1] ?? "次の画面";

const yen = new Intl.NumberFormat("ja-JP");
/** A safe-integer JPY amount as the API gives it; a negative net (refunds) keeps its sign. */
export const formatYen = (amount: number) => `${amount < 0 ? "−" : ""}${yen.format(Math.abs(amount))}円`;
/** An exact decimal quantity string without rounding; only trailing fractional zeros are dropped. */
export function formatQuantity(text: string): string {
  return /^-?\d+\.\d+$/.test(text) ? text.replace(/\.?0+$/, "") : text;
}

type Unresolved = ResourceMoneyTotals["unresolved"];
/** Whether money without a Domain exists: a net zero can still hold offsetting unclassified and unallocated amounts. */
export const hasUnresolved = (unresolved: Unresolved) => unresolved.total !== 0 || unresolved.unclassified_assigned !== 0 || unresolved.amount_unallocated !== 0;
/** The unresolved net, with its two parts whenever both are present (they may offset each other). */
export const unresolvedText = (unresolved: Unresolved) => unresolved.unclassified_assigned !== 0 && unresolved.amount_unallocated !== 0
  ? `${formatYen(unresolved.total)}（未分類の明細${formatYen(unresolved.unclassified_assigned)}・明細に配分していない金額${formatYen(unresolved.amount_unallocated)}）`
  : formatYen(unresolved.total);
export interface ResourceCheck { key: string; text: string; target: "money" | "inventory" }
/**
 * Unknown or unclassified values one resources read reports, each with the page to check it on.
 * Money totals and the undated purchase count cover the whole read (with a Domain filter, its
 * Domains; amounts without a Domain stay visible either way). Stock quantities are known only for
 * the inventory rows read, so stock beyond them is named as not checked here, never as clear.
 */
export function resourceChecks(view: ResourceView): ResourceCheck[] {
  const checks: ResourceCheck[] = [];
  const dated = view.money.dated.totals.unresolved, undated = view.money.undated.totals.unresolved;
  if (view.undated_purchases.total > 0) checks.push({ key: "undated", text: `購入日が分からない購入 ${view.undated_purchases.total}件（期間の金額には含めていません）`, target: "money" });
  if (hasUnresolved(dated)) checks.push({ key: "unresolved", text: `領域が決まっていない支出 ${unresolvedText(dated)}`, target: "money" });
  if (hasUnresolved(undated)) checks.push({ key: "unresolved-undated", text: `購入日が分からない購入のうち、領域が決まっていない金額 ${unresolvedText(undated)}`, target: "money" });
  const read = view.inventory.items, unknownStock = read.filter(item => item.stock.recorded.unknown_quantity_count > 0).length;
  const inconsistent = read.filter(item => item.stock.current.status === "inconsistent" || item.stock.reasons.includes("absence_conflict")).length;
  if (unknownStock > 0) checks.push({ key: "stock", text: `数量が分からない記録を含む在庫（読み込んだ${read.length}品目のうち${unknownStock}品目）`, target: "inventory" });
  if (inconsistent > 0) checks.push({ key: "stock-inconsistent", text: `記録と残量確認が矛盾している在庫（読み込んだ${read.length}品目のうち${inconsistent}品目）`, target: "inventory" });
  if (view.inventory.total > read.length) checks.push({ key: "stock-unchecked", text: `在庫${view.inventory.total}品目のうち${view.inventory.total - read.length}品目は、ここでは数量不明かを確かめていません`, target: "inventory" });
  return checks;
}

/** Detail URL carrying the current view and where its back link leads. */
export const detailHref = (type: "activity" | "schedule", id: string, state: ViewState, returnTo: string) => hrefWith(`/records/${type}/${id}`, state, { return: returnTo });

export function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours}時間${rest}分` : `${hours}時間`;
}
const weekdays = "日月火水木金土";
export function formatDate(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  return `${day.getUTCFullYear()}年${day.getUTCMonth() + 1}月${day.getUTCDate()}日（${weekdays[day.getUTCDay()]}）`;
}
export function formatPeriod(from: string, to: string): string { return from === to ? formatDate(from) : `${formatDate(from)}〜${formatDate(to)}`; }
export const domainText = (values: readonly Domain[]) => values.length ? values.map(domain => domainLabels[domain]).join("・") : "未分類";

/**
 * Record status and certainty are separate facts. Whether a record counts follows the canonical
 * rule of the time-summary (src/lp2/time.ts countsAsConfirmed): only active AND user_confirmed
 * records count; every other active record is excluded as not_user_confirmed.
 */
export type Inclusion = "counted" | "not_active" | "not_user_confirmed";
export function inclusionOf(record: { status: string; certainty: string }): Inclusion {
  if (record.status !== "active") return "not_active";
  return record.certainty === "user_confirmed" ? "counted" : "not_user_confirmed";
}
export const recordStatusLabel = (status: string) => status === "active" ? "有効" : status === "cancelled" ? "取消済み" : status === "deleted" ? "削除済み" : "有効でない";
const certaintyNames: Record<string, string> = { user_confirmed: "本人が確認済み", observed: "観測", estimated: "推定", unknown: "確かさ不明" };
/** Short name of a certainty; an unrecognised value is shown as unknown, never as confirmed. */
export const certaintyName = (certainty: string) => certaintyNames[certainty] ?? certaintyNames.unknown;
/** How sure the record itself is. For a plan this is not its time estimate (見積). */
export const certaintyLabel = (certainty: string) => certainty === "user_confirmed" ? "本人が確認した記録" : `${certaintyName(certainty)}の記録（本人の確認なし）`;
const seriesNames = { actual: "時間の集計", plan: "予定の集計" } as const;
/** Status of a record together with whether its series counts it, and why not. */
export function inclusionText(record: { status: string; certainty: string }, series: keyof typeof seriesNames): string {
  const name = seriesNames[series];
  switch (inclusionOf(record)) {
    case "counted": return `有効（${name}に含めます）`;
    case "not_active": return `${recordStatusLabel(record.status)}（${name}に含めません）`;
    case "not_user_confirmed": return `有効・本人の確認なし（${name}に含めません）`;
  }
}
/** Badge text for an active record that is not counted because nobody confirmed it; null otherwise. */
export const unconfirmedBadge = (record: { status: string; certainty: string }) =>
  inclusionOf(record) === "not_user_confirmed" ? `本人の確認なし（${certaintyName(record.certainty)}）・集計外` : null;
/** A plan's occupancy (#97): reserved time, or a work background or protected slot that occupies no time. */
export type PlanOccupancy = "reserved" | "background" | "protected";
export const occupancyLabels = { background: "勤務の背景（予定の時間に数えません）", protected: "保護枠（予定の時間に数えません）" } as const;
/** How a plan that occupies no time is named wherever it is listed or shown; null for reserved time or an Activity. */
export const planOccupancyLabel = (occupancy: string | null | undefined): string | null =>
  occupancy === "background" || occupancy === "protected" ? occupancyLabels[occupancy] : null;
/** Whether a plan occupies no time (a work background or a protected slot). */
export const occupiesNoTime = (occupancy: string | null | undefined) => planOccupancyLabel(occupancy) !== null;
/** The mark on a reserved plan that overlaps a protected slot (#97). Saving it is still allowed. */
export const protectedOverlapLabel = "保護枠と重なります";
/**
 * The timeline query of one occupancy's active plans (#97). Reserved plans and plans that occupy no time
 * ("background": work backgrounds and protected slots alike) are read as separate pages, so however many
 * of the latter the period has, they never push a reserved one off.
 */
export function planQuery(state: ViewState, occupancy: "reserved" | "background", limit: number): string {
  return viewQuery({ ...state, status: "active" }, { limit: String(limit), types: "schedule", occupancy });
}
/**
 * Up to count plans: the reserved page first, then background plans filling what is left, each in the
 * timeline's order. has_more says plans were left out. While either page loads it is null; a failed
 * page is the outcome, reserved first, so a partial list is never shown as the whole.
 */
export function reservedThenBackground<T>(reserved: Outcome<{ items: T[]; has_more: boolean }> | null, background: Outcome<{ items: T[]; has_more: boolean }> | null, count: number): Outcome<{ items: T[]; has_more: boolean }> | null {
  for (const outcome of [reserved, background]) if (outcome !== null && outcome.kind !== "ok") return outcome;
  if (reserved?.kind !== "ok" || background?.kind !== "ok") return null;
  const all = [...reserved.data.items, ...background.data.items];
  return { kind: "ok", data: { items: all.slice(0, count), has_more: reserved.data.has_more || background.data.has_more || all.length > count } };
}
/** The canonical exclusion counts of one series, each with its own reason; zero counts are omitted. */
export function exclusionNotes(excluded: { cancelled: number; not_user_confirmed: number; background?: number }, noun: string): string[] {
  const notes: string[] = [];
  if ((excluded.background ?? 0) > 0) notes.push(`勤務の背景・保護枠の${noun}${excluded.background}件は、時間を占有しないため予定の時間に数えていません。`);
  if (excluded.not_user_confirmed > 0) notes.push(`本人の確認がない${noun}${excluded.not_user_confirmed}件（推定・観測・確かさ不明）は数えていません。`);
  if (excluded.cancelled > 0) notes.push(`取消済みなど有効でない${noun}${excluded.cancelled}件は数えていません。`);
  return notes;
}
const coverageStates: Record<string, string> = { unconnected: "未接続", success: "取得済み", partial: "一部だけ取得", failed: "取得に失敗", stopped: "停止中" };
/**
 * What coverage metadata says. An empty list only means there is no coverage information for
 * the period: it proves neither hand entry nor the absence of an external connection.
 */
export function coverageLines(coverage: readonly { from_date: string; to_date: string; state: string }[]): string[] {
  if (!coverage.length) return ["この期間の取得範囲を確認できる情報がありません。手で記録したものだけとは限りません。"];
  return coverage.map(item => `取得範囲の情報: ${formatPeriod(item.from_date, item.to_date)}（${coverageStates[item.state] ?? "状態不明"}。この範囲でも、すべての活動を取得したとは限りません）`);
}
/** One flat hop back to the search, review or calendar view that opened a source record; never a chain. */
function foodSourceReturn(raw: string | null, now: Date): string | undefined {
  return raw && (raw.startsWith("/search?") || raw.startsWith("/review?") || raw.startsWith("/manage/calendar?")) ? safeReturn(raw, now) ?? undefined : undefined;
}
const activityDetail = new RegExp(`^/records/activity/${uuidPattern}(?:[?]|$)`);
/** A food entry opened from the Activity holding its time (#92) returns there; the hops stay bounded like other details. */
function foodEntryReturn(raw: string | null, now: Date, depth: number): string | undefined {
  if (raw && activityDetail.test(raw)) return depth < 3 ? safeReturn(raw, now, depth + 1) ?? undefined : undefined;
  return foodSourceReturn(raw, now);
}
const financeTabs = ["accounts", "transactions", "budgets", "contracts", "bills", "purchases"];
/** The Finance workspace keeps its validated tab, record, status filter and source return. */
function financeQuery(get: (key: string) => string | null, now: Date): Record<string, string | undefined> {
  const kind = get("f-kind"), id = get("f-id"), status = get("f-status");
  return {
    "f-kind": kind && financeTabs.includes(kind) ? kind : undefined,
    "f-id": id && isUuid(id) && kind !== "purchases" ? id.toLowerCase() : undefined,
    "f-status": status && ["active", "cancelled", "all"].includes(status) ? status : undefined,
    return: foodSourceReturn(get("return"), now),
  };
}
