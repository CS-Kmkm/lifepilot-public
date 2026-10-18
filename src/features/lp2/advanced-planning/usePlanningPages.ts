"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getJson, type Outcome } from "../api";
import { useShell } from "../Shell";
import { mergeRecords } from "./pageMerge";
import { withCursor, type PlanningPage } from "./planningApi";

/**
 * A GET whose answer belongs to the request that asked: an answer arriving after an unmount, a
 * later login or an accepted leave is dropped (null). A 401 asks for the password and keeps the page.
 */
export function useGuardedGet() {
  const { expire, authVersion, leaves } = useShell();
  const alive = useRef(false);
  const session = useRef(authVersion);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => { session.current = authVersion; }, [authVersion]);
  return useCallback(async <T>(url: string): Promise<Outcome<T> | null> => {
    const sentUnder = session.current, since = leaves();
    const outcome = await getJson<T>(url);
    if (!alive.current || session.current !== sentUnder || leaves() !== since) return null;
    if (outcome.kind === "unauthenticated") expire();
    return outcome;
  }, [expire, leaves]);
}

/**
 * Continuation pages of one first-page read. The parent keys this to that read (useLoad dataKey),
 * so a fresh first page or other conditions start over. A continuation answering an older read,
 * login or accepted leave is discarded. total is the Query's count of every match.
 */
export function usePages<T extends { id: string; revision: number }>(first: PlanningPage<T>, url: string) {
  const { authVersion, leaves, onLeave } = useShell();
  const get = useGuardedGet();
  const [items, setItems] = useState(first.items);
  const [total, setTotal] = useState(first.total_count);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [pending, setPending] = useState<{ session: number } | null>(null);
  const busy = pending?.session === authVersion;
  const [error, setError] = useState("");
  const request = useRef<object | null>(null);
  useLayoutEffect(() => { request.current = null; }, [authVersion]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const more = useCallback(async () => {
    if (!cursor || request.current) return;
    const token = {};
    request.current = token; setPending({ session: authVersion }); setError("");
    const since = leaves();
    const outcome = await get<PlanningPage<T>>(withCursor(url, cursor));
    if (request.current !== token || outcome === null || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergeRecords(current, outcome.data.items));
      setTotal(outcome.data.total_count);
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      return;
    }
    setError(outcome.kind === "rejected" ? `${outcome.message} 一覧を最初から読み込み直してください。` : "続きを読み込めませんでした。もう一度お試しください。");
  }, [authVersion, cursor, get, leaves, url]);
  return { items, total, cursor, busy, error, more };
}

const maximumPages = 10;
/**
 * Every page of one list, read in order with the largest page size, for a screen that must know
 * all of it (the names of every linked Task). complete is false until the last page arrived; a
 * failure keeps what was read and says so, so nothing unread is treated as absent.
 */
export function useAllPages<T extends { id: string; revision: number }>(url: string | null) {
  const get = useGuardedGet();
  const { authVersion } = useShell();
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ key: string; items: T[]; total: number | null; complete: boolean; error: string }>({ key: "", items: [], total: null, complete: false, error: "" });
  const key = `${url}#${nonce}#${authVersion}`;
  useEffect(() => {
    if (url === null) return;
    let live = true;
    void (async () => {
      let items: T[] = [], cursor: string | null = null, total: number | null = null;
      for (let page = 0; page < maximumPages; page++) {
        const outcome: Outcome<PlanningPage<T>> | null = await get<PlanningPage<T>>(cursor ? withCursor(url, cursor) : url);
        if (!live || outcome === null) return;
        if (outcome.kind !== "ok") { setState({ key, items, total, complete: false, error: outcome.kind === "rejected" ? outcome.message : "一覧の続きを読み込めませんでした。" }); return; }
        items = mergeRecords(items, outcome.data.items); total = outcome.data.total_count;
        cursor = outcome.data.has_more ? outcome.data.next_cursor : null;
        setState({ key, items, total, complete: cursor === null, error: "" });
        if (cursor === null) return;
      }
      if (live) setState({ key, items, total, complete: false, error: "件数が多いため、すべては読み込めませんでした。" });
    })();
    return () => { live = false; };
  }, [url, key, get]);
  const current = state.key === key ? state : { key, items: [] as T[], total: null, complete: false, error: "" };
  return { ...current, reload: useCallback(() => setNonce(value => value + 1), []) };
}
