"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getJson, type Outcome } from "../api";
import { useLoad } from "../hooks";
import { useShell } from "../Shell";

/** One page as a list read gives it: total is null where the Query does not count (the timeline). */
export interface PageShape<T> { items: T[]; total: number | null; cursor: string | null }

/**
 * A cursor-paged list Query. The first page comes from useLoad (kept across a failed refetch or an
 * expired session); every next page is requested explicitly and belongs to that first page, the
 * login and the shown page: an answer arriving after a new first page, a login, an accepted leave or
 * an unmount changes nothing. url must already carry a query (the limit), as the cursor is appended.
 * restartOnTotalChange: a next page whose total differs from the list's is not appended; the first page is read again
 * instead (for an order computed per read, where a changed list could make the cursor skip or repeat items). The person is
 * told (notice) and the list shows busy until the new first page answers. It restarts at most once: a list that keeps
 * changing would otherwise never get past its first page, so after one restart a differing page is appended with the id
 * de-dup and its total taken (an item may then be skipped or shown again until the person reloads). An explicit reload,
 * another url or another login allows one restart again. A restart whose first page could not be read again is not spent: the
 * next 続きを表示 restarts again instead of appending from the old cursor. The notice clears after the next page appended.
 */
export function usePaged<P, T>(url: string | null, shape: (data: P) => PageShape<T>, keyOf: (item: T) => string, { restartOnTotalChange = false }: { restartOnTotalChange?: boolean } = {}) {
  const first = useLoad<P>(url);
  const { expire, authVersion, leaves, onLeave } = useShell();
  const data = first.current?.kind === "ok" ? first.current.data : null;
  const [restart, setRestart] = useState<PagedRestart<P> | null>(null);
  // Another url or login ends the restart (its notice and its one allowed use).
  if (restart && !restartHolds(restart, url, authVersion)) setRestart(null);
  const restarting = restartView(restart, { url, session: authVersion, data, answered: first.outcome !== null });
  const [list, setList] = useState<{ data: P | null; items: T[]; cursor: string | null; total: number | null }>({ data: null, items: [], cursor: null, total: null });
  // A fresh first page (another query, a reload) restarts the list and its cursor.
  if (data !== list.data) {
    const page = data === null ? null : shape(data);
    setList({ data, items: page?.items ?? [], cursor: page?.cursor ?? null, total: page?.total ?? null });
  }
  const [pending, setPending] = useState<{ session: number; leave: number; data: P | null } | null>(null);
  const [error, setError] = useState<{ data: P | null; message: string } | null>(null);
  const alive = useRef(false);
  const request = useRef<object | null>(null);
  const owner = useRef({ session: authVersion, data });
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; request.current = null; }; }, []);
  useLayoutEffect(() => { owner.current = { session: authVersion, data }; request.current = null; }, [authVersion, data]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const busy = (pending !== null && pending.session === authVersion && pending.leave === leaves() && pending.data === data) || restarting.busy;
  const more = async () => {
    if (url === null || data === null || list.data !== data || !list.cursor || busy || request.current) return;
    const token = {}, sentUnder = authVersion, since = leaves(), from = data;
    request.current = token;
    setPending({ session: sentUnder, leave: since, data: from }); setError(null);
    const outcome = await getJson<P>(`${url}&cursor=${encodeURIComponent(list.cursor)}`);
    if (!alive.current || request.current !== token || owner.current.session !== sentUnder || owner.current.data !== from || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      const page = shape(outcome.data);
      if (nextPageStep({ restartOnTotalChange, restarted: restarting.valid, listTotal: list.total, pageTotal: page.total }) === "restart") {
        setRestart({ url, session: sentUnder, from });
        first.reload();
        return;
      }
      setList(current => current.data !== from ? current : { ...current, ...appendPage(current, page, keyOf) });
      setRestart(current => current && !current.quiet ? { ...current, quiet: true } : current);
      return;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError({ data: from, message: outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、続きを読み込めませんでした。ログイン後にもう一度お試しください。選択と入力はそのまま残っています。"
      : outcome.kind === "rejected" ? `${outcome.message} 最初から読み込み直してください。` : "続きを読み込めませんでした。選択と入力はそのまま残っています。もう一度お試しください。" });
  };
  const failure = first.current && first.current.kind !== "ok" ? first.current : null;
  const firstReload = first.reload;
  // An explicit reload allows one restart again and clears its notice.
  const reload = useCallback(() => { setRestart(null); firstReload(); }, [firstReload]);
  return {
    items: list.data === data ? list.items : [], total: list.data === data ? list.total : null, hasMore: list.data === data && list.cursor !== null,
    loading: url !== null && first.current === null, failure, problem: first.problem, busy, error: error && error.data === data ? error.message : "", notice: restarting.notice, more, reload, dataKey: first.dataKey,
  };
}
export type Paged<T> = ReturnType<typeof usePaged<unknown, T>>;

/** A restart of a paged list: the url and login it happened under and the first page it replaces. */
export interface PagedRestart<P> { url: string; session: number; from: P; quiet?: boolean }
export const pagedRestartNotice = "一覧が変わったため、最初から読み込み直しました。";
export const pagedRestartFailedNotice = "一覧が変わったため最初から読み込み直そうとしましたが、読み込めませんでした。もう一度お試しください。";
/** A restart counts only under the url and login it happened in. */
export function restartHolds<P>(restart: PagedRestart<P>, url: string | null, session: number): boolean {
  return restart.url === url && restart.session === session;
}
/**
 * What a restart means for the list now: valid (its one allowed use is spent; a failed re-read does not spend it), busy until
 * the first page read again answers (answered: the first read has an outcome for its current request), and the notice for the
 * person (none once a next page was appended after it).
 */
export function restartView<P>(restart: PagedRestart<P> | null, now: { url: string | null; session: number; data: P | null; answered: boolean }): { valid: boolean; busy: boolean; notice: string } {
  if (!restart || !restartHolds(restart, now.url, now.session)) return { valid: false, busy: false, notice: "" };
  const waiting = now.data === restart.from, failed = waiting && now.answered;
  return { valid: !failed, busy: waiting && !now.answered, notice: restart.quiet ? "" : !waiting ? pagedRestartNotice : failed ? pagedRestartFailedNotice : "" };
}
/** Whether a next page is appended or the list restarts from its first page (at most once, see usePaged). */
export function nextPageStep({ restartOnTotalChange, restarted, listTotal, pageTotal }: { restartOnTotalChange: boolean; restarted: boolean; listTotal: number | null; pageTotal: number | null }): "restart" | "append" {
  return restartOnTotalChange && !restarted && pageTotal !== null && listTotal !== null && pageTotal !== listTotal ? "restart" : "append";
}
/** A next page appended to the shown items: an item already shown (by key) is not repeated; the page's total is taken when it counts. */
export function appendPage<T>(current: { items: T[]; total: number | null }, page: PageShape<T>, keyOf: (item: T) => string): { items: T[]; cursor: string | null; total: number | null } {
  const seen = new Set(current.items.map(keyOf));
  return { items: [...current.items, ...page.items.filter(item => !seen.has(keyOf(item)))], cursor: page.cursor, total: page.total ?? current.total };
}

export class ReadFailure extends Error {
  constructor(readonly outcome: Outcome<unknown>, readonly what: string) { super(what); }
}
/** Runs at most limit reads at once, in order of the inputs. */
export async function mapLimit<T, R>(inputs: readonly T[], limit: number, work: (input: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(inputs.length);
  let next = 0;
  const lane = async () => { while (next < inputs.length) { const index = next++; results[index] = await work(inputs[index]); } };
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, lane));
  return results;
}
export type FreshResult<T> = { ok: true; value: T } | { ok: false; message: string; notFound: boolean };
/**
 * Fresh reads right before a Command is prepared. Callers compare their displayed selections
 * before using refs and require deliberate reselection or rebase on drift. One preparation at a time; its answer belongs to the login and the
 * shown page it began under. After an accepted leave, unmount or another login it resolves to null
 * and changes nothing. A 401 ends the current login only.
 */
export function useFreshRead() {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [pendingSession, setPendingSession] = useState<number | null>(null);
  const alive = useRef(false);
  const token = useRef<object | null>(null);
  const session = useRef(authVersion);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; token.current = null; }; }, []);
  useLayoutEffect(() => { session.current = authVersion; token.current = null; }, [authVersion]);
  useEffect(() => onLeave(() => { token.current = null; setPendingSession(null); }), [onLeave]);
  const run = useCallback(async <T>(work: (read: <R>(url: string, what: string) => Promise<R>) => Promise<T>): Promise<FreshResult<T> | null> => {
    if (token.current) return null;
    const mine = {}, since = leaves(), sentUnder = session.current;
    token.current = mine; setPendingSession(sentUnder);
    const read = async <R>(url: string, what: string): Promise<R> => {
      const outcome = await getJson<R>(url);
      if (outcome.kind !== "ok") throw new ReadFailure(outcome, what);
      return outcome.data;
    };
    let result: FreshResult<T>;
    try { result = { ok: true, value: await work(read) }; }
    catch (error) {
      const failure = error instanceof ReadFailure ? error : null;
      const outcome = failure?.outcome;
      result = { ok: false, notFound: outcome?.kind === "not_found",
        message: outcome?.kind === "unauthenticated" ? "ログインの有効期限が切れたため、最新の内容を確認できませんでした。入力と選択はそのまま残っています。ログイン後にもう一度お試しください。"
          : outcome?.kind === "not_found" ? `${failure!.what}が見つかりません。選び直してください。`
          : outcome?.kind === "rejected" ? `${failure!.what}を確認できませんでした（${outcome.message}）。`
          : error instanceof Error && !failure ? error.message : `${failure?.what ?? "最新の内容"}を読み込めませんでした。入力はそのまま残っています。もう一度お試しください。` };
      if (outcome?.kind === "unauthenticated" && session.current === sentUnder && alive.current && leaves() === since) expire();
    }
    if (!alive.current || token.current !== mine || leaves() !== since || session.current !== sentUnder) return null;
    token.current = null; setPendingSession(null);
    return result;
  }, [expire, leaves]);
  return { run, busy: pendingSession === authVersion };
}

/** Focuses a status message after it is rendered, whenever its text changes; never before the commit. */
export function useFocusOn<E extends HTMLElement>(text: string) {
  const ref = useRef<E>(null);
  useEffect(() => { if (text) ref.current?.focus(); }, [text]);
  return ref;
}
/**
 * The control that opened a panel gets focus back when the panel closes. remember() is called by
 * the opening control; restore() schedules the focus for the commit that removes the panel.
 */
export function useReturnFocus() {
  const trigger = useRef<HTMLElement | null>(null);
  const triggerId = useRef<string | null>(null);
  const [due, setDue] = useState(0);
  useEffect(() => {
    if (!due) return;
    const target = triggerId.current ? document.getElementById(triggerId.current) : trigger.current;
    if (target?.isConnected) target.focus();
  }, [due]);
  return {
    remember: (element: EventTarget | null) => { trigger.current = element instanceof HTMLElement ? element : null; triggerId.current = trigger.current?.id || null; },
    restore: () => setDue(value => value + 1),
  };
}
