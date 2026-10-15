"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { getJson, postJson } from "./api";
import { hrefWith, readViewState, viewIdentity, zoneQuery } from "./model";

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
}
const ShellContext = createContext<ShellApi>({ expire() {}, authVersion: 0, setUnsaved() {}, confirmLeave: () => true, leaves: () => 0, onLeave: () => () => {} });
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

/** next/link that asks before a client navigation would drop unsaved input. Used for every LP2 link. */
export function GuardedLink({ onNavigate, ...props }: Omit<ComponentProps<typeof Link>, "href"> & { href: string }) {
  const { confirmLeave } = useShell();
  return <Link {...props} onNavigate={event => {
    onNavigate?.(event);
    // A URL of the same view (another query order, defaults spelled out) keeps this page and its form, so nothing is lost.
    if (viewIdentity(new URL(props.href, window.location.href)) === viewIdentity(new URL(window.location.href))) return;
    if (!confirmLeave()) event.preventDefault();
  }} />;
}

const navItems = [
  { path: "/home", label: "ホーム", match: (p: string) => p === "/home" },
  { path: "/records/new", label: "記録", match: (p: string) => p === "/records/new" || p.startsWith("/records/activity/") },
  { path: "/manage/calendar", label: "予定", match: (p: string) => p === "/manage/calendar" || p.startsWith("/records/schedule/") },
  { path: "/manage/time", label: "時間", match: (p: string) => p === "/manage/time" },
];

function NavLinks() {
  const pathname = usePathname(), params = useSearchParams();
  // The period, zone and Domains travel with the menu; Home keeps the zone and Domains but opens on today.
  const carried = ["from", "to", "tz", "domains", "status"].some(key => params.has(key));
  const state = readViewState(key => params.get(key)).state;
  return navItems.map(item => {
    const href = !carried ? item.path : item.path === "/home" ? `${item.path}?${zoneQuery(state)}` : hrefWith(item.path, state);
    const current = item.match(pathname);
    return <li key={item.path}><GuardedLink href={href} aria-current={current ? "page" : undefined}>{item.label}</GuardedLink></li>;
  });
}

/** The entry index of the Navigation API, where the browser provides it. */
type EntryIndex = { currentEntry: { index: number } | null; addEventListener(type: string, listener: (event: Event & { navigationType?: string }) => void): void; removeEventListener(type: string, listener: (event: Event & { navigationType?: string }) => void): void };

/**
 * Browser Back/Forward while something is unsaved. The App Router renders history entries from
 * its own popstate listener; this capture listener runs first at the window. On "stay" the router
 * never sees the event and history.go returns to the entry still shown, so no entry is added.
 * Without the Navigation API the step back cannot be computed, and only reload/close are guarded.
 * A step to another view is an accepted leave (left), counted before the router sees the event.
 */
function useHistoryGuard(leaveText: () => string | null, left: () => void) {
  useEffect(() => {
    const navigation = (window as unknown as { navigation?: EntryIndex }).navigation;
    if (!navigation?.currentEntry) return;
    const shown = () => viewIdentity(new URL(window.location.href));
    let index = navigation.currentEntry.index, here = shown(), returning = false;
    const changed = (event: Event & { navigationType?: string }) => {
      // Pushes and replaces (links, router, the router's own state updates) move the shown entry; traversals are judged on popstate.
      if (event.navigationType === "traverse" || !navigation.currentEntry) return;
      index = navigation.currentEntry.index; here = shown();
    };
    const popped = (event: PopStateEvent) => {
      const now = navigation.currentEntry?.index ?? index;
      if (returning) { returning = false; event.stopImmediatePropagation(); return; }
      const view = shown();
      // A fragment entry (the skip link) or another URL of the same view leaves nothing behind.
      const leaving = now !== index && view !== here;
      const text = leaving ? leaveText() : null;
      if (text && !window.confirm(text)) {
        event.stopImmediatePropagation();
        returning = true;
        window.history.go(index - now);
        return;
      }
      if (leaving) left();
      index = now; here = view;
    };
    navigation.addEventListener("currententrychange", changed);
    window.addEventListener("popstate", popped, true);
    return () => { navigation.removeEventListener("currententrychange", changed); window.removeEventListener("popstate", popped, true); };
  }, [leaveText, left]);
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
      <h1 id="lp2-login-title">{expired ? "ログインの有効期限が切れました" : "ログイン"}</h1>
      <p>{expired ? "入力中の内容はこの画面に残っています。ログインすると、続きから操作できます。" : "この画面を開くには、パスワードを入力してください。ログイン後もこのページのまま表示します。"}</p>
      <form onSubmit={submit} className="lp2-stack">
        <div className="lp2-field">
          <label htmlFor="lp2-password">パスワード</label>
          <input id="lp2-password" type="password" autoComplete="current-password" required autoFocus value={password} onChange={event => setPassword(event.target.value)} aria-describedby={error ? "lp2-login-error" : undefined} />
        </div>
        {error && <p id="lp2-login-error" role="alert" className="lp2-error">{error}</p>}
        <div><button type="submit" className="lp2-button lp2-primary" disabled={busy}>{busy ? "確認しています…" : "ログイン"}</button></div>
      </form>
    </section>
  );
}

/** Authenticated client shell: one gate for every LP2 page, the menu, session expiry and leave warnings. */
export function Lp2Shell({ children }: { children: ReactNode }) {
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
  /** What leaving would lose, or null when nothing would. A sent Command is named as such, never as lost input. */
  const leaveText = useCallback(() => {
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
  useHistoryGuard(leaveText, left);
  const expire = useCallback(() => setAuth(current => current === "in" ? "expired" : current), []);
  const setUnsaved = useCallback((source: string, kind: Unsaved | null) => { if (kind) sources.current.set(source, kind); else sources.current.delete(source); }, []);
  const confirmLeave = useCallback(() => {
    const text = leaveText();
    if (text && !window.confirm(text)) return false;
    left();
    return true;
  }, [leaveText, left]);
  const api = useMemo(() => ({ expire, authVersion, setUnsaved, confirmLeave, leaves, onLeave }), [expire, authVersion, setUnsaved, confirmLeave, leaves, onLeave]);
  const signedIn = () => { setAuth("in"); setAuthVersion(value => value + 1); };
  const [logoutState, setLogoutState] = useState<"idle" | "busy" | "refused" | "unknown">("idle");
  /**
   * Shows the login only once the session is known to be gone. A logout request that failed may
   * never have reached the server, so the session status is asked; until then the page and its
   * input stay mounted and the person can try again. Accepting the logout is a leave: answers to
   * Commands sent before it never navigate or sign out, even if the logout then fails. Such a
   * Command is already shown as of unknown outcome then, so the page that stays can settle it.
   */
  const logout = async () => {
    if (logoutState === "busy" || !confirmLeave()) return;
    setLogoutState("busy");
    const outcome = await postJson("/api/auth/logout", {});
    const status = outcome.kind === "ok" ? null : await getJson<{ authenticated: boolean }>("/api/auth/status");
    if (outcome.kind === "ok" || (status?.kind === "ok" && !status.data.authenticated)) { setLogoutState("idle"); setAuth("out"); return; }
    setLogoutState(status?.kind === "ok" ? "refused" : "unknown");
  };
  const logoutProblem = logoutState === "refused" ? "ログアウトできませんでした。まだログインしたままです。入力中の内容は残っています。"
    : logoutState === "unknown" ? "ログアウトできたか確認できませんでした。入力中の内容は残っています。通信を確認して、もう一度お試しください。" : "";
  const fallbackLinks = navItems.map(item => <li key={item.path}><GuardedLink href={item.path}>{item.label}</GuardedLink></li>);
  return (
    <ShellContext.Provider value={api}>
      <div className="lp2">
        <a className="lp2-skip" href="#lp2-main">本文へ移動</a>
        <header className="lp2-header">
          <span className="lp2-brand">LifePilot</span>
          {(auth === "in" || auth === "expired") && <button type="button" className="lp2-button lp2-quiet" onClick={logout} disabled={logoutState === "busy"}>{logoutState === "busy" ? "ログアウトしています…" : "ログアウト"}</button>}
        </header>
        {(auth === "in" || auth === "expired") && (
          <nav className="lp2-nav" aria-label="メニュー">
            <ul><Suspense fallback={fallbackLinks}><NavLinks /></Suspense></ul>
          </nav>
        )}
        <main id="lp2-main" className="lp2-main" tabIndex={-1}>
          {logoutProblem && (auth === "in" || auth === "expired") && (
            <div role="alert" className="lp2-notice lp2-warn">
              <p>{logoutProblem}</p>
              <button type="button" className="lp2-button" onClick={logout}>もう一度ログアウトする</button>
            </div>
          )}
          {auth === "checking" && <p role="status" className="lp2-muted">ログイン状態を確認しています…</p>}
          {auth === "unavailable" && (
            <div role="alert" className="lp2-notice">
              <p>ログイン状態を確認できませんでした。</p>
              <button type="button" className="lp2-button" onClick={() => setAttempt(value => value + 1)}>もう一度確認する</button>
            </div>
          )}
          {(auth === "out" || auth === "expired") && <LoginPanel expired={auth === "expired"} onSuccess={signedIn} />}
          {(auth === "in" || auth === "expired") && <div className="lp2-page" inert={auth === "expired"}>{children}</div>}
        </main>
      </div>
    </ShellContext.Provider>
  );
}
