"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { commandBody, getJson, newOperationKey, postJson, sendCommandBody, settles, type CommandResult, type Outcome, type TimelineView } from "./api";
import { readPageState } from "./model";
import { mergeTimelinePages } from "./pages";
import { useShell, useUnsaved } from "./Shell";

/**
 * Validated view state of the current URL (readPageState: a bare resource page shows its month up
 * to today); reload and history navigation re-read it. now is the
 * moment the shown page takes "today" from (see ShownClock): pass it to safeReturn, viewIdentity
 * and todayIn so a page open across midnight stays one page with one date.
 */
export function useView() {
  const params = useSearchParams();
  const pathname = usePathname();
  const { shownAt } = useShell();
  const query = params.toString();
  const now = shownAt(query ? `${pathname}?${query}` : pathname);
  return useMemo(() => ({ ...readPageState(pathname, key => params.get(key), now), params, now }), [pathname, params, now]);
}

/**
 * GET with the shell's session handling. outcome is the answer to the current request (null
 * while in flight). current is that answer when it succeeded, else the last success for the
 * same URL, so a refetch that fails or meets an expired session never unmounts what the page
 * shows (and the input inside it). problem is the failed answer shown beside that kept data.
 * Data of another URL is never kept.
 */
export function useLoad<T>(url: string | null) {
  const { expire, authVersion } = useShell();
  const [nonce, setNonce] = useState(0);
  const [entry, setEntry] = useState<{ key: string; outcome: Outcome<T> } | null>(null);
  const [kept, setKept] = useState<{ url: string; key: string; outcome: Outcome<T> & { kind: "ok" } } | null>(null);
  const key = `${url}#${nonce}#${authVersion}`;
  useEffect(() => {
    if (url === null) return;
    let live = true;
    void getJson<T>(url).then(outcome => {
      if (!live) return;
      if (outcome.kind === "unauthenticated") expire();
      setEntry({ key, outcome });
      if (outcome.kind === "ok") setKept({ url, key, outcome });
    });
    return () => { live = false; };
  }, [url, key, expire]);
  const reload = useCallback(() => setNonce(value => value + 1), []);
  const outcome = entry && entry.key === key ? entry.outcome : null;
  const last = kept && kept.url === url ? kept.outcome : null;
  const current = outcome?.kind === "ok" ? outcome : last ?? outcome;
  const problem = outcome && outcome.kind !== "ok" && last ? outcome : null;
  // Consumers with local pagination remount only when a fresh successful first page replaces it.
  const dataKey = outcome?.kind === "ok" ? key : kept?.url === url ? kept.key : null;
  return { outcome, current, problem, reload, dataKey };
}

/** A timeline continuation belongs to one first-page read, shown view and login. */
export function useTimelinePages(first: TimelineView, url: string) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [items, setItems] = useState(first.items);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [pending, setPending] = useState<{ token: object; session: number; leave: number } | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const request = useRef<object | null>(null);
  const session = useRef(authVersion);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; request.current = null; }; }, []);
  useLayoutEffect(() => { session.current = authVersion; request.current = null; }, [authVersion]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const busy = pending !== null && pending.session === authVersion && pending.leave === leaves();
  const more = async () => {
    if (!cursor || busy || request.current) return;
    const sentUnder = authVersion, since = leaves(), token = {};
    request.current = token;
    setPending({ token, session: sentUnder, leave: since }); setError("");
    const outcome = await getJson<TimelineView>(`${url}&cursor=${encodeURIComponent(cursor)}`);
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergeTimelinePages(current, outcome.data.items));
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      return;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "rejected" ? outcome.message : "続きを読み込めませんでした。もう一度お試しください。");
  };
  return { items, cursor, busy, error, more };
}

export type Phase =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "done"; result: CommandResult }
  | { kind: "rejected"; status: number; code: string; message: string }
  /** Refused before any work by an expired session; nothing is pending. */
  | { kind: "auth" }
  /** The outcome of the pending operation is not known. */
  | { kind: "unknown"; message: string; checking: boolean };
interface Attempt {
  readonly kind: string;
  readonly key: string;
  /** The content without its key, to recognise a resend of the same intended operation. */
  readonly content: string;
  /** The exact request body; every resend of this operation sends these bytes. */
  readonly body: string;
  readonly onDone?: (result: CommandResult) => void;
}
const unknownMessage = "保存できたか確認できません。入力は固定したまま残しています。「同じ操作で再試行」で、同じ操作として保存を確定してください。";
const notFoundYet = "この時点ではまだ保存は確認できません。元の送信が遅れて保存される可能性があるため、入力は固定したままです。「同じ操作で再試行」で確定してください。二重には保存されません。";
const signedOutMessage = "ログインの有効期限が切れたため、まだ確認できていません。入力は固定したままです。ログイン後に「同じ操作で再試行」で確定してください。";
const leftMessage = "この画面を離れる操作を受け付けたため、それより前の送信や確認の応答はこの画面では使いません。保存できたかはまだ確認できていません。入力は固定したままです。この画面で続ける場合は「同じ操作で再試行」か「保存されたか確認する」で確定してください。二重には保存されません。";

/**
 * One Command at a time with an operation key per intended operation. A resend after a refusal
 * or expiry with the same content reuses the key. After an unknown outcome the attempt (kind,
 * body and key) is fixed: input stays locked and no other operation can be sent until a resend
 * of exactly that body gets a settling answer (a stored result or a Command domain refusal, see
 * settles in api.ts), or the stored result of the key is found. A missing stored result, a 401,
 * any other 4xx or a network failure keeps it pending, because the original send may still commit.
 *
 * The hook belongs to one action: once the person accepts leaving it (a link, Back/Forward or
 * logout, counted by the shell before the router replaces the page) or its component unmounts
 * (the parent keyed it to another form), answers and lookups begun before that change nothing on
 * screen, even while the old page is still shown or if it is shown again. They do not navigate,
 * call onDone, set state or sign the current page out. The server still finishes or refuses the
 * Command as it would; nothing is aborted. At the accepted leave itself, a send or lookup still
 * waiting for its answer makes its attempt pending with an unknown outcome (not checking), so a
 * page that stays (a logout that failed) offers the same-key retry and lookup; those begin under
 * the new count and settle the attempt as usual. While an accepted link or Back/Forward move is
 * still loading, the shell keeps the old page inert, so that retry cannot be pressed and push this
 * action's own result page over the chosen destination; it is offered only if the person stays.
 */
export function useCommand() {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  /** The last attempt that did not succeed; a resend of the same content reuses its key. */
  const last = useRef<Attempt | null>(null);
  /** An attempt whose outcome is unknown. Cleared only by a settling answer for its key. */
  const pending = useRef<Attempt | null>(null);
  /** A successful action is terminal until its owner explicitly starts another action with reset. */
  const completed = useRef(false);
  /** Operation keys whose success was handled: a later answer for the same key (a duplicate resend's) does nothing (#211). */
  const succeeded = useRef(new Set<string>());
  /** Whether the action that owns this hook is still shown. Checked after every await. */
  const alive = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  /** Whether an answer to a request begun under the leave count since still belongs to a shown action. */
  const owned = useCallback((since: number) => alive.current && leaves() === since, [leaves]);
  /** The send or lookup whose answer is awaited; a new object per request, as resends reuse the attempt. */
  const waiting = useRef<{ attempt: Attempt } | null>(null);
  // Refs and the state setter only, so the listener never sees a stale render.
  useEffect(() => onLeave(() => {
    const request = waiting.current;
    if (!request) return;
    waiting.current = null;
    pending.current = request.attempt;
    setPhase({ kind: "unknown", message: leftMessage, checking: false });
  }), [onLeave]);
  /** The current login. A 401 to a request sent before a later login does not end that later login. */
  const session = useRef(authVersion);
  useEffect(() => { session.current = authVersion; }, [authVersion]);
  const signedOut = useCallback((sentUnder: number) => { if (session.current === sentUnder) expire(); }, [expire]);
  const locked = phase.kind === "unknown" || phase.kind === "sending";
  useUnsaved(locked, "sent");
  const succeed = useCallback((attempt: Attempt, result: CommandResult) => {
    // A success runs its callback once per operation, even after reset started the next record.
    if (succeeded.current.has(attempt.key)) return;
    succeeded.current.add(attempt.key);
    completed.current = true;
    pending.current = null; last.current = null;
    setPhase({ kind: "done", result });
    attempt.onDone?.(result);
  }, []);
  const deliver = useCallback(async (attempt: Attempt): Promise<CommandResult | null> => {
    const sentUnder = session.current, since = leaves();
    const request = { attempt };
    waiting.current = request;
    setPhase({ kind: "sending" });
    const outcome = await sendCommandBody(attempt.body);
    if (waiting.current === request) waiting.current = null;
    if (!owned(since)) return null;
    if (outcome.kind === "ok") { succeed(attempt, outcome.data); return outcome.data; }
    if (outcome.kind === "unauthenticated") signedOut(sentUnder);
    if (outcome.kind === "unknown" || (pending.current === attempt && !settles(outcome))) {
      pending.current = attempt;
      setPhase({ kind: "unknown", message: outcome.kind === "unauthenticated" ? signedOutMessage : unknownMessage, checking: false });
      return null;
    }
    pending.current = null;
    if (outcome.kind === "unauthenticated") setPhase({ kind: "auth" });
    else setPhase({ kind: "rejected", status: outcome.kind === "not_found" ? 404 : outcome.status, code: outcome.kind === "not_found" ? "not_found" : outcome.code, message: outcome.message });
    return null;
  }, [leaves, owned, signedOut, succeed]);
  /** build receives the operation key; the same content after a refusal or expiry reuses the previous key. */
  const send = useCallback((kind: string, build: (key: string) => object, onDone?: (result: CommandResult) => void) => {
    // A pending attempt is never replaced, by other content or by a new key.
    if (pending.current || waiting.current || completed.current) return Promise.resolve(null);
    const content = JSON.stringify({ kind, payload: build("") });
    const previous = last.current;
    const key = previous && previous.content === content ? previous.key : newOperationKey();
    const attempt: Attempt = Object.freeze({ kind, key, content, body: commandBody(kind, build(key)), onDone });
    last.current = attempt;
    return deliver(attempt);
  }, [deliver]);
  /** Resends the pending (or last refused) attempt unchanged; single-flight while a send or lookup is awaited. */
  const retry = useCallback(() => {
    if (waiting.current) return Promise.resolve(null);
    const attempt = pending.current ?? last.current;
    return attempt ? deliver(attempt) : Promise.resolve(null);
  }, [deliver]);
  /** Looks up the stored result of the pending key. Only a found result settles it. */
  const resolveUnknown = useCallback(async () => {
    const attempt = pending.current;
    if (!attempt || waiting.current) return;
    const sentUnder = session.current, since = leaves();
    const request = { attempt };
    waiting.current = request;
    setPhase(current => current.kind === "unknown" ? { ...current, checking: true } : current);
    const outcome = await getJson<CommandResult>(`/api/lp2/operations?key=${encodeURIComponent(attempt.key)}`);
    if (waiting.current === request) waiting.current = null;
    if (!owned(since) || pending.current !== attempt) return;
    if (outcome.kind === "ok") { succeed(attempt, outcome.data); return; }
    if (outcome.kind === "unauthenticated") signedOut(sentUnder);
    setPhase({
      kind: "unknown", checking: false,
      message:outcome.kind === "unauthenticated" ? signedOutMessage : outcome.kind === "not_found" ? notFoundYet : "保存されたか確認できませんでした。入力は固定したままです。少し待ってから、もう一度確認するか「同じ操作で再試行」を押してください。",
    });
  }, [leaves, owned, signedOut, succeed]);
  /** Clears a finished or refused attempt. A pending attempt stays until it is settled. */
  const reset = useCallback(() => {
    if (pending.current) return;
    completed.current = false;
    last.current = null;
    setPhase({ kind: "idle" });
  }, []);
  return { phase, send, retry, resolveUnknown, reset, locked };
}

/**
 * Routine occurrences (2026-10-27) are created four weeks ahead in Commands only. Opening the calendar or home sends one
 * routine.schedules.extend a day; the day's operation key makes a second send a replay of the first.
 */
export function useRoutineExtend(today: string, onCreated: () => void) {
  useEffect(() => {
    let live = true;
    void postJson<{ created: number }>("/api/lp2/commands", { kind: "routine.schedules.extend", payload: { operation_key: `routine-schedules-extend-${today}` } })
      .then(outcome => { if (live && outcome.kind === "ok" && outcome.data.created > 0) onCreated(); });
    return () => { live = false; };
  }, [today, onCreated]);
}
