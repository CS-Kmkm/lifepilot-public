"use client";

import { SettingsProvider, useDisplaySettings, useSettingsReady } from "./settings/SettingsContext";
import { RecordProvenance } from "./RecordProvenance";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { Area, ManagementSection } from "@/contracts/lp2-settings";
import { getJson, postJson } from "./api";
import { Icon, type IconName } from "./Icon";
import { QuickAdd, type QuickEntry } from "./QuickAdd";
import { useScrollRestore } from "./scrollRestore";
import { areaLabels, clockFor, destinationLabel, hrefWith, opensOnMonth, readPageState, viewIdentity, zoneQuery, type ShownClock, type ViewState } from "./model";

type Auth = "checking" | "in" | "out" | "expired" | "unavailable";
interface ShellApi {
  /** A request answered 401: keep the page mounted (and its unsaved input) and ask for the password. */
  expire(): void;
  /** Increments after every login, so pages refetch what failed while signed out. */
  authVersion: number;
  /** Marks one source of unsaved input (draft) or of a sent Command not yet confirmed (sent) as present, or gone (null). */
  setUnsaved(source: string, kind: Unsaved | null): void;
  /**
   * True when nothing unsaved would be lost, or the person chose to leave anyway. Either way the
   * leave is accepted and counted at once, before the router replaces the page.
   */
  confirmLeave(): boolean;
  /**
   * Accepted leaves so far (links, Back/Forward, logout), read synchronously. An action begun under
   * an earlier count belongs to a page the person left, even while that page is still shown.
   */
  leaves(): number;
  /**
   * Calls listener synchronously at every accepted leave, right after it is counted and before the
   * router replaces the page. Returns the unsubscribe function.
   */
  onLeave(listener: () => void): () => void;
  /**
   * The moment the page at href (path and query) takes "today" from. The shown page keeps its own
   * moment for every URL of the same view, so its links, history entries and form identity agree
   * across midnight; another view gets a fresh one. useView passes it on as now.
   */
  shownAt(href: string): Date;
  /**
   * True from an accepted move to another page by a link or Back/Forward until that page is shown.
   * Meanwhile the old page is inert and says it is moving; leaving again asks nothing.
   */
  moving: boolean;
  /**
   * Shows that a record was saved, with a link to it, once in the shell (#211). "here": on the shown page (a form
   * that stays for the next record). "next": on the next page the router shows (the screen the form returns to).
   * The notice is held in memory only, so no query parameter is added; the next move to another view removes it.
   */
  announceSaved(notice: SavedNotice, where: "here" | "next"): void;
}
/** The shell's notice after a save: what was saved and where to open it. */
export interface SavedNotice { label: string; href: string }
const ShellContext = createContext<ShellApi>({
  expire() {}, authVersion: 0, setUnsaved() {}, confirmLeave: () => true, leaves: () => 0, onLeave: () => () => {}, shownAt: () => new Date(), moving: false, announceSaved() {},
});
export const useShell = () => useContext(ShellContext);

/** draft: typed input that exists only on this page. sent: a Command already sent whose result this page has not confirmed. */
type Unsaved = "draft" | "sent";
const draftLeaveMessage = "入力中の内容はまだ保存されていません。このページを離れると失われます。離れますか？";
// A sent Command may already be stored or be stored later; leaving only ends the confirmation on this page.
const sentLeaveMessage = "送信した操作の結果をまだ確認できていません。すでに保存されたか、離れた後に保存される可能性があり、離れても取り消されません。離れると、この画面での確認と表示中の入力内容はなくなります。保存されたかは「予定」や「時間」の画面で確かめられます。離れますか？";
const discardMessage = "入力した内容は保存されていません。破棄しますか？";
/** Cancel-edit actions: true when nothing was typed, or the person chose to discard it. */
export const confirmDiscard = (unsaved: boolean) => !unsaved || window.confirm(discardMessage);

/** Registers unsaved input (or a sent, unconfirmed Command) while unsaved is true; leaving the page then asks first. */
export function useUnsaved(unsaved: boolean, kind: Unsaved = "draft") {
  const { setUnsaved } = useShell();
  const source = useId();
  useEffect(() => { setUnsaved(source, unsaved ? kind : null); }, [source, unsaved, kind, setUnsaved]);
  useEffect(() => () => setUnsaved(source, null), [source, setUnsaved]);
}

const toUrl = (href: string) => new URL(href, typeof window === "undefined" ? "http://lp2.invalid" : window.location.href);
const pathAndQuery = (url: URL) => `${url.pathname}${url.search}`;

/** Shell internals the guarded links and history guard share; not part of the page API. */
interface Navigation {
  /** Whether href is another URL of the shown view, compared under the shown page's clock. */
  sameView(href: string): boolean;
  /** Marks an accepted move to href as in progress until the router shows another view. */
  beginMove(href: string, traversal?: boolean): void;
}
const NavigationContext = createContext<Navigation>({ sameView: href => viewIdentity(toUrl(href)) === viewIdentity(toUrl(window.location.href)), beginMove() {} });

/** Programmatic changes of a selected record use the same leave accounting as links and history. */
export function useGuardedNavigate() {
  const router = useRouter(), { confirmLeave } = useShell(), { sameView, beginMove } = useContext(NavigationContext);
  return useCallback((href: string) => {
    if (!sameView(href)) {
      if (!confirmLeave()) return false;
      beginMove(href);
    }
    router.push(href);
    return true;
  }, [router, confirmLeave, sameView, beginMove]);
}

/** Whether href is another URL of the shown view: following it keeps the page (and moves nowhere). */
export function useSameView() { return useContext(NavigationContext).sameView; }

/** next/link that asks before a client navigation would drop unsaved input. Used for every LP2 link. */
export function GuardedLink({ onNavigate, ...props }: Omit<ComponentProps<typeof Link>, "href"> & { href: string }) {
  const { confirmLeave } = useShell();
  const { sameView, beginMove } = useContext(NavigationContext);
  return <Link {...props} onNavigate={event => {
    let prevented = false;
    onNavigate?.({ preventDefault() { prevented = true; event.preventDefault(); } });
    if (prevented) return;
    // A URL of the same view (another query order, defaults spelled out, the same day) keeps this page and its form, so nothing is lost.
    if (sameView(props.href)) return;
    if (!confirmLeave()) { event.preventDefault(); return; }
    beginMove(props.href);
  }} />;
}

/**
 * How a menu link carries the shown conditions: view = period, zone, Domains and status; filters =
 * without status; period = period and zone only (a Domain workspace sets its own Domain); zone = zone
 * and Domains, opening on today (Home).
 */
type Carry = "view" | "filters" | "period" | "zone" | "none";
/** section: a whole-life entry the person may hide from the menu; its page stays reachable by URL. */
interface NavItem { path: string; label: string; icon: IconName; carry: Carry; section?: ManagementSection; match(pathname: string): boolean }
const home: NavItem = { path: "/home", label: "ホーム", icon: "home", carry: "zone", match: p => p === "/home" };
const records: NavItem = { path: "/records", label: "記録", icon: "records", carry: "filters",
  match: p => p === "/records" || p.startsWith("/records/activity/") || (p.startsWith("/records/purchase/") && p !== "/records/purchase/new") };
const reviewQueue: NavItem = { path: "/records/review", label: "確認待ち", icon: "inbox", carry: "none", match: p => p === "/records/review" };
/** The day close (#217): confirms a day's estimated actuals in the shown zone, opening on today. */
const dayClose: NavItem = { path: "/day-close", label: "1日の締め", icon: "arrow", carry: "zone", match: p => p === "/day-close" };
const calendar: NavItem = { path: "/manage/calendar", label: "予定", icon: "calendar", carry: "view", match: p => p === "/manage/calendar" || p.startsWith("/records/schedule/") };
/** A 生活領域 entry: one navigation area of the display settings, named as in areaLabels. */
const area = (key: Area, icon: IconName, match: (pathname: string) => boolean): NavItem => ({ path: `/domains/${key}`, label: areaLabels[key], icon, carry: "period", match });
// Whole-life screens are split by what they are for: looking back and across (見る), planning (計画), and bringing
// records in and setting up the app (取り込みと設定). The mobile bar keeps the calendar as a shortcut.
const groups: { label: string | null; items: NavItem[] }[] = [
  { label: null, items: [home, records, reviewQueue, dayClose] },
  { label: "生活領域", items: [
    area("food", "food", p => p === "/domains/food"),
    area("sleep", "sleep", p => p === "/domains/sleep" || p.startsWith("/records/sleep/") || p.startsWith("/records/measurement/")),
    area("exercise", "exercise", p => p === "/domains/exercise" || p.startsWith("/records/exercise/") || p.startsWith("/records/exercise-menu/")),
    area("work", "briefcase", p => p === "/domains/work" || p.startsWith("/records/work/")),
    area("learning", "book", p => p === "/domains/learning" || p.startsWith("/records/learning/") || p.startsWith("/records/learning-material/")),
    area("household", "household", p => p === "/domains/household"),
    area("chores", "broom", p => p === "/domains/chores" || p.startsWith("/records/household-chore/")),
    area("wardrobe", "shirt", p => p === "/domains/wardrobe" || p.startsWith("/records/owned-item/") || p.startsWith("/records/outfit/") || p.startsWith("/records/wear/") || p.startsWith("/records/care/")),
  ] },
  { label: "見る", items: [
    calendar,
    { path: "/manage/time", label: "時間", icon: "time", carry: "view", section: "time", match: p => p === "/manage/time" },
    { path: "/manage/money", label: "お金", icon: "money", carry: "filters", match: p => p === "/manage/money" },
    { path: "/manage/inventory", label: "在庫", icon: "inventory", carry: "filters", match: p => p === "/manage/inventory" || p.startsWith("/manage/inventory/") },
    { path: "/review", label: "振り返り", icon: "chart", carry: "view", section: "reviews", match: p => p === "/review" },
    { path: "/search", label: "検索", icon: "search", carry: "view", match: p => p === "/search" },
  ] },
  { label: "計画", items: [
    { path: "/manage/tasks", label: "タスク・習慣", icon: "task", carry: "zone", match: p => p === "/manage/tasks" || p.startsWith("/records/task/") || p.startsWith("/records/routine/") },
    { path: "/manage/goals", label: "目標", icon: "target", carry: "zone", section: "goals", match: p => p === "/manage/goals" || p.startsWith("/records/goal/") },
    { path: "/manage/procedures", label: "手続き", icon: "steps", carry: "zone", section: "procedures", match: p => p === "/manage/procedures" || p.startsWith("/records/procedure/") },
    { path: "/manage/contexts", label: "プロジェクト・文脈", icon: "folder", carry: "zone", section: "projects", match: p => p === "/manage/contexts" || p.startsWith("/records/context/") },
  ] },
  { label: "取り込みと設定", items: [
    { path: "/capture", label: "取り込み", icon: "capture", carry: "none", match: p => p === "/capture" },
    { path: "/settings/connections", label: "取得元と許可", icon: "link", carry: "none", match: p => p === "/settings/connections" },
    { path: "/manage/products", label: "品目の整理", icon: "tag", carry: "none", section: "products", match: p => p === "/manage/products" },
    { path: "/settings", label: "表示と許可", icon: "sliders", carry: "none", match: p => p === "/settings" },
  ] },
];
const tabItems = [home, records, calendar];
const carriedKeys = ["from", "to", "tz", "domains", "status"];

function hrefFor(item: NavItem, state: ViewState | null): string {
  if (!state) return item.path;
  switch (item.carry) {
    case "none": return item.path;
    case "zone": return `${item.path}?${zoneQuery(state)}`;
    case "view": return hrefWith(item.path, state);
    case "filters": return hrefWith(item.path, { ...state, status: "active" });
    case "period": return hrefWith(item.path, { ...state, domains: [], status: "active" });
  }
}

/**
 * The shown conditions the menu carries, or null when the URL names none (links stay bare). A bare
 * resource page still shows a period of its own (its month up to today), so the menu carries that.
 */
function useCarried(): { pathname: string; state: ViewState | null } {
  const pathname = usePathname(), params = useSearchParams();
  const { shownAt } = useShell();
  if (!opensOnMonth(pathname) && !carriedKeys.some(key => params.has(key))) return { pathname, state: null };
  const query = params.toString();
  return { pathname, state: readPageState(pathname, key => params.get(key), shownAt(query ? `${pathname}?${query}` : pathname)).state };
}

function NavEntry({ item, pathname, state, onPick, className }: { item: NavItem; pathname: string; state: ViewState | null; onPick?: () => void; className?: string }) {
  const current = item.match(pathname);
  return (
    <GuardedLink href={hrefFor(item, state)} className={className} aria-current={current ? "page" : undefined} onClick={onPick}>
      <Icon name={item.icon} /><span>{item.label}</span>
    </GuardedLink>
  );
}

function MenuList({ pathname, state, onPick }: { pathname: string; state: ViewState | null; onPick?: () => void }) {
  const settings = useDisplaySettings(), ready = useSettingsReady();
  // Each 生活領域 entry is one area (its /domains/<area> path): chores is shown, ordered and pinned on its own.
  const areaOf = (item: NavItem) => item.path.split("/")[2] as Area;
  // An area at 使わない and a hidden whole-life entry leave the menu only: their pages stay reachable by URL and search.
  const displayGroups = groups.map(group => group.label !== "生活領域" ? { ...group, items: group.items.filter(item => !item.section || settings.isManagementVisible(item.section)) } : ({ ...group, items: group.items.filter(item => settings.isAreaVisible(areaOf(item))).sort((a,b) => settings.domain_order.findIndex(area=>area===areaOf(a))-settings.domain_order.findIndex(area=>area===areaOf(b))) })).filter(group => group.items.length > 0);
  const pinned = settings.pinned_domains.flatMap(area => groups.flatMap(g=>g.items).filter(item=>item.path===`/domains/${area}`));
  // Laid out once with the saved settings: entries never move or vanish under the person after the read answers.
  if (!ready) return null;
  return (
    <>
      {/* Recording starts from 「＋」 (#212); the menu lists places. */}
      {pinned.length > 0 && <div className="lp2-nav-group"><p className="lp2-nav-heading">固定した領域</p><ul>{pinned.map(item=><li key={item.path}><NavEntry item={item} pathname={pathname} state={state} onPick={onPick}/></li>)}</ul></div>}
      {displayGroups.map(group => (
        <div className="lp2-nav-group" key={group.label ?? "main"}>
          {group.label && <p className="lp2-nav-heading">{group.label}</p>}
          <ul>{group.items.map(item => <li key={item.path}><NavEntry item={item} pathname={pathname} state={state} onPick={onPick} /></li>)}</ul>
        </div>
      ))}
    </>
  );
}
/** Below the menu, so it appears with it (never placed first and then moved down by the entries). */
function SidebarNote() {
  return useSettingsReady() ? <p className="lp2-sidebar-note">生活の記録を、領域別にも全体の時間・お金からも確かめられます。</p> : null;
}
function CarriedMenu({ onPick }: { onPick(): void }) {
  const { pathname, state } = useCarried();
  return <MenuList pathname={pathname} state={state} onPick={onPick} />;
}
/** The bottom bar: ホーム・記録・＋・予定 (and メニュー after them); add is 「＋」, placed after the first two. */
function TabList({ pathname, state, onPick, add }: { pathname: string; state: ViewState | null; onPick?: () => void; add: ReactNode }) {
  const tab = (item: NavItem) => <NavEntry key={item.path} item={item} pathname={pathname} state={state} onPick={onPick} className="lp2-tab" />;
  return <>{tabItems.slice(0, 2).map(tab)}{add}{tabItems.slice(2).map(tab)}</>;
}
function CarriedTabs({ onPick, add }: { onPick(): void; add: ReactNode }) {
  const { pathname, state } = useCarried();
  return <TabList pathname={pathname} state={state} onPick={onPick} add={add} />;
}

/**
 * 「記録を追加」 with its entry screens (#212): 活動 and 購入 carry what the menu's entries for them carried before (the
 * period and filters), and 食事 and 睡眠・体調 carry their area, so QuickAdd offers them only at 差分だけ and 詳しく (#218).
 */
function CarriedQuickAdd({ suspended, onClose }: { suspended: boolean; onClose(): void }) {
  const { state } = useCarried();
  const entry = (item: NavItem, label: string): QuickEntry => ({ href: hrefFor(item, state), label, icon: item.icon });
  const areas = groups.flatMap(group => group.items).filter(item => item.path === "/domains/food" || item.path === "/domains/sleep");
  return <QuickAdd onClose={onClose} suspended={suspended} entries={[
    { ...entry(newActivity, "活動"), returnHere: true },
    { ...entry(newPurchase, "購入"), returnHere: true },
    ...areas.map(item => ({ ...entry(item, item.label), area: item.path.split("/")[2] as Area })),
    { href: "/capture", label: "メモ・日記", icon: "inbox" },
  ]} />;
}
const newActivity: NavItem = { path: "/records/new", label: "活動", icon: "time", carry: "view", match: p => p === "/records/new" };
const newPurchase: NavItem = { path: "/records/purchase/new", label: "購入", icon: "bag", carry: "filters", match: p => p === "/records/purchase/new" };

/** Where the shown page sits in the menu, for the top bar. */
function Crumb() {
  const pathname = usePathname();
  const group = groups.find(entry => entry.items.some(item => item.match(pathname)));
  return (
    <p className="lp2-crumb">
      {group?.label && <><span>{group.label}</span><span aria-hidden="true"> / </span></>}
      <span className="lp2-crumb-current">{destinationLabel(pathname)}</span>
    </p>
  );
}

/** Reports the URL the router has rendered, after each commit. */
function LocationWatch({ onShown }: { onShown(href: string): void }) {
  const pathname = usePathname(), params = useSearchParams();
  const query = params.toString();
  const href = query ? `${pathname}?${query}` : pathname;
  useEffect(() => { onShown(href); }, [href, onShown]);
  return null;
}

/** The entry index of the Navigation API, where the browser provides it. */
type EntryIndex = { currentEntry: { index: number } | null; addEventListener(type: string, listener: (event: Event & { navigationType?: string }) => void): void; removeEventListener(type: string, listener: (event: Event & { navigationType?: string }) => void): void };

/**
 * Browser Back/Forward while something is unsaved. The App Router renders history entries from
 * its own popstate listener; this capture listener runs first at the window. On "stay" the router
 * never sees the event and history.go returns to the entry still shown, so no entry is added.
 * Without the Navigation API the step back cannot be computed, and only reload/close are guarded.
 * A step to another view is an accepted leave (left), counted before the router sees the event,
 * and a move in progress until the router shows that entry.
 */
function useHistoryGuard(leaveText: () => string | null, left: () => void, { sameView, beginMove }: Navigation) {
  useEffect(() => {
    const navigation = (window as unknown as { navigation?: EntryIndex }).navigation;
    if (!navigation?.currentEntry) return;
    let index = navigation.currentEntry.index, returning = false;
    const changed = (event: Event & { navigationType?: string }) => {
      // Pushes and replaces (links, router, the router's own state updates) move the shown entry; traversals are judged on popstate.
      if (event.navigationType === "traverse" || !navigation.currentEntry) return;
      index = navigation.currentEntry.index;
    };
    const popped = (event: PopStateEvent) => {
      const now = navigation.currentEntry?.index ?? index;
      if (returning) { returning = false; event.stopImmediatePropagation(); return; }
      // A fragment entry (the skip link) or another URL of the shown view leaves nothing behind.
      const leaving = now !== index && !sameView(window.location.href);
      const text = leaving ? leaveText() : null;
      if (text && !window.confirm(text)) {
        event.stopImmediatePropagation();
        returning = true;
        window.history.go(index - now);
        return;
      }
      if (leaving) { left(); beginMove(window.location.href, true); }
      index = now;
    };
    navigation.addEventListener("currententrychange", changed);
    window.addEventListener("popstate", popped, true);
    return () => { navigation.removeEventListener("currententrychange", changed); window.removeEventListener("popstate", popped, true); };
  }, [leaveText, left, sameView, beginMove]);
}

function LoginPanel({ expired, onSuccess }: { expired: boolean; onSuccess(): void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    const outcome = await postJson("/api/auth/login", { password });
    setBusy(false);
    if (outcome.kind === "ok") { setPassword(""); onSuccess(); return; }
    setError(outcome.kind === "unauthenticated" ? "パスワードを確認してください。" : outcome.kind === "rejected" ? outcome.message : "ログインを確認できませんでした。少し待ってからもう一度お試しください。");
  };
  return (
    <section className="lp2-login" aria-labelledby="lp2-login-title">
      <p className="lp2-login-mark" aria-hidden="true"><Icon name="leaf" size={24} /></p>
      <h1 id="lp2-login-title">{expired ? "ログインの有効期限が切れました" : "ログイン"}</h1>
      <p>{expired ? "入力中の内容はこの画面に残っています。ログインすると、続きから操作できます。" : "この画面を開くには、パスワードを入力してください。ログイン後もこのページのまま表示します。"}</p>
      <form onSubmit={submit} className="lp2-stack">
        <div className="lp2-field">
          <label htmlFor="lp2-password">パスワード</label>
          <input id="lp2-password" type="password" autoComplete="current-password" required autoFocus value={password} onChange={event => setPassword(event.target.value)} aria-describedby={error ? "lp2-login-error" : undefined} />
        </div>
        {error && <p id="lp2-login-error" role="alert" className="lp2-error">{error}</p>}
        <div><button type="submit" className="lp2-button lp2-primary lp2-wide" disabled={busy}>{busy ? "確認しています…" : "ログイン"}</button></div>
      </form>
    </section>
  );
}

/** An accepted move: where to, how it was started, and the view it leaves. */
interface Move { href: string; label: string; traversal: boolean; from: string | null }

/**
 * The page area. While the view an accepted move leaves is still the one rendered, the page is
 * inert and says where it is going, so nothing on it (a same-key retry, a save) can start a result
 * page over the chosen destination. This is decided in render from the rendered URL, so the
 * arriving page is never inert, even before the shell clears the finished move.
 */
function PageArea({ move, blocked, onStay, saved, children }: { move: Move | null; blocked: boolean; onStay(): void; saved: { notice: SavedNotice; on: string | null } | null; children: ReactNode }) {
  const pathname = usePathname(), params = useSearchParams();
  const { shownAt } = useShell();
  const query = params.toString();
  const href = query ? `${pathname}?${query}` : pathname;
  const identity = viewIdentity(toUrl(href), shownAt(href));
  const leaving = move !== null && (move.from === null || identity === move.from);
  // Shown only on the view it belongs to, so it never appears on the form before the router shows the screen it returns to.
  const notice = saved && saved.on === identity ? saved.notice : null;
  return (
    <>
      {/* One live region for the saved notice, present before its text so screen readers announce it. */}
      <div role="status" className="lp2-saved-region" data-testid="lp2-saved-region">
        {notice && (
          <div className="lp2-notice lp2-success" data-testid="lp2-saved">
            <p>保存しました。<GuardedLink href={notice.href}>{notice.label}</GuardedLink></p>
          </div>
        )}
      </div>
      {leaving && move && (
        <div role="status" className="lp2-notice lp2-moving" data-testid="lp2-moving">
          <p className="lp2-moving-title"><span className="lp2-spinner" aria-hidden="true" />「{move.label}」へ移動しています…</p>
          <p>移動が終わるまで、この画面の操作は止めています。送信済みの操作は取り消されません。</p>
          <div className="lp2-actions">
            <a className="lp2-button lp2-quiet" href={move.href}>移動先を開き直す</a>
            {!move.traversal && <button type="button" className="lp2-button lp2-quiet" onClick={onStay}>この画面で続ける</button>}
          </div>
        </div>
      )}
      <div className="lp2-page" inert={blocked || leaving} aria-busy={leaving ? true : undefined}>{children}</div>
    </>
  );
}

/** Authenticated client shell: one gate for every LP2 page, the menu, session expiry and leave warnings. */
export function Lp2Shell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [auth, setAuth] = useState<Auth>("checking");
  const [authVersion, setAuthVersion] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const sources = useRef(new Map<string, Unsaved>());
  useEffect(() => {
    let live = true;
    void getJson<{ authenticated: boolean }>("/api/auth/status").then(outcome => {
      if (!live) return;
      setAuth(outcome.kind === "ok" ? (outcome.data.authenticated ? "in" : "out") : "unavailable");
    });
    return () => { live = false; };
  }, [attempt]);
  // A ref beside the state: the guards read it synchronously, before React renders again.
  const [moving, setMoving] = useState<Move | null>(null);
  const move = useRef<Move | null>(null);
  const setMove = useCallback((next: Move | null) => { move.current = next; setMoving(next); }, []);
  /**
   * What leaving would lose, or null when nothing would. A sent Command is named as such, never as
   * lost input. A leave already accepted (a move in progress) is not asked again: another link,
   * Back, logout, or the browser loading the target itself after a failed client navigation.
   */
  const leaveText = useCallback(() => {
    if (move.current) return null;
    const kinds = new Set(sources.current.values());
    return kinds.has("sent") ? sentLeaveMessage : kinds.size ? draftLeaveMessage : null;
  }, []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (leaveText()) event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [leaveText]);
  // A ref, not state: an answer arriving before the router commits the new page must already see the leave.
  const leaveCount = useRef(0);
  const leaveListeners = useRef(new Set<() => void>());
  const left = useCallback(() => {
    leaveCount.current++;
    for (const listener of [...leaveListeners.current]) listener();
  }, []);
  const leaves = useCallback(() => leaveCount.current, []);
  const onLeave = useCallback((listener: () => void) => {
    leaveListeners.current.add(listener);
    return () => { leaveListeners.current.delete(listener); };
  }, []);

  // The clock of the rendered page, and the one taken for a URL being rendered but not yet shown.
  const shown = useRef<ShownClock | null>(null);
  const candidate = useRef<ShownClock | null>(null);
  const shownHref = useRef<string | null>(null);
  const shownAt = useCallback((href: string) => {
    const clock = clockFor(shown.current, candidate.current, toUrl(href), () => new Date());
    if (clock !== shown.current) candidate.current = clock;
    return clock.now;
  }, []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  // The saved notice and the view it belongs to (null: the next view the router shows). A ref beside the state, so
  // the location watch reads the current one synchronously.
  const [saved, setSavedState] = useState<{ notice: SavedNotice; on: string | null } | null>(null);
  const savedRef = useRef<{ notice: SavedNotice; on: string | null } | null>(null);
  const setSaved = useCallback((next: { notice: SavedNotice; on: string | null } | null) => { savedRef.current = next; setSavedState(next); }, []);
  const announceSaved = useCallback((notice: SavedNotice, where: "here" | "next") => setSaved({ notice, on: where === "here" ? shown.current?.identity ?? null : null }), [setSaved]);
  const onShown = useCallback((href: string) => {
    const clock = clockFor(shown.current, candidate.current, toUrl(href), () => new Date());
    shown.current = clock; candidate.current = null; shownHref.current = href;
    // A notice waiting for the next view belongs to this one; one shown on another view is gone with that view.
    const notice = savedRef.current;
    if (notice && notice.on === null) setSaved({ ...notice, on: clock.identity });
    else if (notice && notice.on !== clock.identity) setSaved(null);
    // The router shows another view: the accepted move is over, whichever way it ended there.
    if (move.current && move.current.from !== clock.identity) setMove(null);
    setMenuOpen(false);
    setQuickOpen(false);
  }, [setMove, setSaved]);
  const navigation = useMemo<Navigation>(() => ({
    sameView: href => {
      const clock = shown.current;
      return clock ? viewIdentity(toUrl(href), clock.now) === clock.identity : viewIdentity(toUrl(href)) === viewIdentity(toUrl(window.location.href));
    },
    beginMove: (href, traversal = false) => {
      const url = toUrl(href);
      setMove({ href: pathAndQuery(url), label: destinationLabel(url.pathname), traversal, from: shown.current?.identity ?? null });
      setMenuOpen(false);
      setQuickOpen(false);
    },
  }), [setMove]);
  useHistoryGuard(leaveText, left, navigation);
  const restoreScroll = useScrollRestore(useCallback(() => move.current !== null, []));
  const onLocation = useCallback((href: string) => { onShown(href); restoreScroll(href); }, [onShown, restoreScroll]);
  /**
   * Stays on the shown page after an accepted link move that has not arrived. A newer navigation
   * supersedes the one still loading, so the abandoned target is not shown over this page later.
   * The leave stays counted: what was sent before it is settled here by the same-key recovery.
   */
  const stay = () => {
    if (!move.current || move.current.traversal) return;
    setMove(null);
    if (shownHref.current) router.replace(shownHref.current, { scroll: false });
  };

  const expire = useCallback(() => setAuth(current => current === "in" ? "expired" : current), []);
  const setUnsaved = useCallback((source: string, kind: Unsaved | null) => { if (kind) sources.current.set(source, kind); else sources.current.delete(source); }, []);
  const confirmLeave = useCallback(() => {
    const text = leaveText();
    if (text && !window.confirm(text)) return false;
    left();
    return true;
  }, [leaveText, left]);
  const api = useMemo(() => ({ expire, authVersion, setUnsaved, confirmLeave, leaves, onLeave, shownAt, moving: moving !== null, announceSaved }),
    [expire, authVersion, setUnsaved, confirmLeave, leaves, onLeave, shownAt, moving, announceSaved]);
  const signedIn = () => { setAuth("in"); setAuthVersion(value => value + 1); };
  const [logoutState, setLogoutState] = useState<"idle" | "busy" | "refused" | "unknown">("idle");
  /**
   * Shows the login only once the session is known to be gone. A logout request that failed may
   * never have reached the server, so the session status is asked; until then the page and its
   * input stay mounted and the person can try again. Accepting the logout is a leave: answers to
   * Commands sent before it never navigate or sign out, even if the logout then fails. Such a
   * Command is already shown as of unknown outcome then, so the page that stays can settle it.
   * A logout is not a move: the page is not inert while it is asked, and stays usable if it fails.
   */
  const logout = async () => {
    if (logoutState === "busy" || !confirmLeave()) return;
    setMove(null);
    setLogoutState("busy");
    const outcome = await postJson("/api/auth/logout", {});
    const status = outcome.kind === "ok" ? null : await getJson<{ authenticated: boolean }>("/api/auth/status");
    if (outcome.kind === "ok" || (status?.kind === "ok" && !status.data.authenticated)) { setLogoutState("idle"); setAuth("out"); setSaved(null); return; }
    setLogoutState(status?.kind === "ok" ? "refused" : "unknown");
  };
  const logoutProblem = logoutState === "refused" ? "ログアウトできませんでした。まだログインしたままです。入力中の内容は残っています。"
    : logoutState === "unknown" ? "ログアウトできたか確認できませんでした。入力中の内容は残っています。通信を確認して、もう一度お試しください。" : "";

  const signed = auth === "in" || auth === "expired";
  // While the login is checked, the page is laid out as signed in (most visits are), so the frame does not move aside
  // for the sidebar once the answer comes (layout shift, #231 B11). Only a signed-out answer changes the layout.
  const framed = signed || auth === "checking";
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const toggleQuick = (opener: HTMLButtonElement) => {
    opener.focus();
    setMenuOpen(false);
    setQuickOpen(true);
  };
  const closeQuick = useCallback(() => setQuickOpen(false), []);
  const addTab = <button type="button" className="lp2-tab lp2-tab-add" aria-label="記録を追加" aria-haspopup="dialog" aria-expanded={quickOpen} onClick={event => toggleQuick(event.currentTarget)}>
    <span className="lp2-tab-add-mark"><Icon name="plus" size={24} /></span>
  </button>;
  useEffect(() => { if (menuOpen) panel.current?.querySelector<HTMLElement>("a")?.focus(); }, [menuOpen]);
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !menuOpen) return;
    setMenuOpen(false);
    toggle.current?.focus();
  };
  return (
    <ShellContext.Provider value={api}>
      <NavigationContext.Provider value={navigation}>
        <SettingsProvider enabled={auth === "in"} early={auth === "checking"} version={authVersion}>
        <div className={framed ? "lp2 lp2-signed" : "lp2"} data-menu={menuOpen ? "open" : undefined} onKeyDown={escape}>
          <a className="lp2-skip" href="#lp2-main">本文へ移動</a>
          <Suspense fallback={null}><LocationWatch onShown={onLocation} /></Suspense>
          {framed && (
            <div className="lp2-sidebar" id="lp2-menu-panel" ref={panel}>
              <div className="lp2-sidebar-brand">
                <span className="lp2-brand"><Icon name="leaf" size={22} />LifePilot</span>
                <span className="lp2-brand-caption">暮らしの記録と見通し</span>
              </div>
              {signed && <>
                <nav className="lp2-nav" aria-label="メニュー">
                  <Suspense fallback={<MenuList pathname="" state={null} />}><CarriedMenu onPick={closeMenu} /></Suspense>
                </nav>
                <SidebarNote />
              </>}
            </div>
          )}
          {signed && menuOpen && <div className="lp2-scrim" aria-hidden="true" onClick={closeMenu} />}
          <div className="lp2-frame">
            <header className="lp2-topbar">
              <span className="lp2-brand lp2-topbar-brand"><Icon name="leaf" size={20} />LifePilot</span>
              {signed && <Crumb />}
              {signed && <button type="button" className="lp2-button lp2-primary lp2-topbar-add" aria-label="記録を追加" aria-haspopup="dialog" aria-expanded={quickOpen} onClick={event => toggleQuick(event.currentTarget)}><Icon name="plus" /><span>記録</span></button>}
              {signed && <GuardedLink href="/search" className="lp2-button lp2-quiet lp2-topbar-search"><Icon name="search" /><span>検索</span></GuardedLink>}
              {signed && <button type="button" className="lp2-button lp2-quiet lp2-logout" onClick={logout} disabled={logoutState === "busy"}>{logoutState === "busy" ? "ログアウトしています…" : "ログアウト"}</button>}
            </header>
            <main id="lp2-main" className="lp2-main" tabIndex={-1}>
              {logoutProblem && signed && (
                <div role="alert" className="lp2-notice lp2-warn">
                  <p>{logoutProblem}</p>
                  <div><button type="button" className="lp2-button" onClick={logout}>もう一度ログアウトする</button></div>
                </div>
              )}
              {auth === "checking" && <p role="status" className="lp2-loading">ログイン状態を確認しています…</p>}
              {auth === "unavailable" && (
                <div role="alert" className="lp2-notice lp2-warn">
                  <p>ログイン状態を確認できませんでした。</p>
                  <div><button type="button" className="lp2-button" onClick={() => setAttempt(value => value + 1)}>もう一度確認する</button></div>
                </div>
              )}
              {(auth === "out" || auth === "expired") && <LoginPanel expired={auth === "expired"} onSuccess={signedIn} />}
              {signed && <Suspense fallback={null}><PageArea move={moving} blocked={auth === "expired"} onStay={stay} saved={saved}><RecordProvenance />{children}</PageArea></Suspense>}
            </main>
          </div>
          {signed && quickOpen && <Suspense fallback={null}><CarriedQuickAdd suspended={auth === "expired"} onClose={closeQuick} /></Suspense>}
          {signed && (
            <nav className="lp2-tabbar" aria-label="主な移動先">
              <Suspense fallback={<TabList pathname="" state={null} add={addTab} />}><CarriedTabs onPick={closeMenu} add={addTab} /></Suspense>
              <button type="button" ref={toggle} className="lp2-tab" aria-expanded={menuOpen} aria-controls="lp2-menu-panel" onClick={() => { setQuickOpen(false); setMenuOpen(open => !open); }}>
                <Icon name={menuOpen ? "close" : "menu"} /><span>メニュー</span>
              </button>
            </nav>
          )}
        </div>
      </SettingsProvider>
      </NavigationContext.Provider>
    </ShellContext.Provider>
  );
}
