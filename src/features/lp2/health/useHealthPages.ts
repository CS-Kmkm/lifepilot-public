"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HealthPage } from "@/contracts/lp2-health";
import { getJson } from "../api";
import { useShell } from "../Shell";
import { mergeHealthPages } from "./healthModel";

/**
 * A health list continuation belongs to one first-page read, shown view and login (as
 * useTimelinePages): an answer begun before a login, an accepted leave or an unmount changes nothing.
 * pageUrl gives the URL of the page after cursor; identity names each record for de-duplication.
 */
export function useHealthPages<T>(first: HealthPage<T>, pageUrl: (cursor: string) => string, identity: (item: T) => { id: string; revision: number }) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [items, setItems] = useState(first.items);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [pending, setPending] = useState<{ session: number; leave: number } | null>(null);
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
    setPending({ session: sentUnder, leave: since }); setError("");
    const outcome = await getJson<HealthPage<T>>(pageUrl(cursor));
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergeHealthPages(current, outcome.data.items, identity));
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      return;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "rejected" ? outcome.message : "続きを読み込めませんでした。もう一度お試しください。");
  };
  return { items, cursor, busy, error, more };
}
