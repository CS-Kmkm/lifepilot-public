"use client";

import { useCallback, useEffect, useRef } from "react";

/** The part of the Navigation API used here, where the browser provides it. */
type Entries = { currentEntry: { key: string } | null; addEventListener(type: string, listener: (event: Event & { navigationType?: string }) => void): void; removeEventListener(type: string, listener: (event: Event & { navigationType?: string }) => void): void };
const entriesOf = (): Entries | undefined => (window as unknown as { navigation?: Entries }).navigation;

/** The current URL as the router reports it (useSearchParams normalises the query, a typed URL need not be). */
const shownUrl = () => {
  const query = new URLSearchParams(window.location.search).toString();
  return query ? `${window.location.pathname}?${query}` : window.location.pathname;
};

/** How long a restored position is kept while the page's reads answer; any input of the person ends it earlier. */
export const restoreLimitMs = 10_000;
const inputs = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"] as const;

/**
 * Keeps the page at y while its content is still growing: applied now and at every change of the page's height, as soon
 * as the page is tall enough. Ends at the first input or after restoreLimitMs, then telling onEnd, or when the returned
 * function is called.
 */
function holdPosition(y: number, onEnd: () => void): () => void {
  const root = document.documentElement;
  const apply = () => {
    if (root.scrollHeight - window.innerHeight >= y - 1 && Math.abs(window.scrollY - y) > 1) window.scrollTo({ top: y, behavior: "instant" });
  };
  const observer = new ResizeObserver(apply);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const type of inputs) window.removeEventListener(type, end, true);
  };
  const end = () => { stop(); onEnd(); };
  const timer = setTimeout(end, restoreLimitMs);
  for (const type of inputs) window.addEventListener(type, end, { capture: true, passive: true });
  observer.observe(document.body);
  apply();
  return stop;
}

/**
 * Back/Forward to a page that reads its content after it is shown (#4): the browser restores the position while the page
 * is still short and stops at its top, so the position of each history entry is remembered here and applied again as the
 * page grows. Positions live as long as the document; a reload leaves restoring to the browser. Without the Navigation
 * API entries cannot be told apart and nothing is added to what the browser does.
 *
 * Call after useHistoryGuard: both listen to popstate in the capture phase, and a step the person declined is stopped
 * there before it reaches this one. moving tells whether an accepted move is still loading.
 * Returns what to call with each URL the router has shown.
 */
export function useScrollRestore(moving: () => boolean): (href: string) => void {
  const positions = useRef(new Map<string, number>());
  const pending = useRef<{ key: string; y: number } | null>(null);
  const shownHref = useRef<string | null>(null);
  const release = useRef<(() => void) | null>(null);
  useEffect(() => {
    const entries = entriesOf();
    if (!entries?.currentEntry) return;
    const remembered = positions.current;
    const drop = () => { release.current?.(); release.current = null; };
    // The entry whose page is shown; during a step the person may still decline, the current entry is another one.
    let shownKey = entries.currentEntry.key;
    const changed = (event: Event & { navigationType?: string }) => {
      if (event.navigationType !== "traverse" && entries.currentEntry) shownKey = entries.currentEntry.key;
    };
    const popped = () => {
      drop();
      const key = entries.currentEntry?.key;
      if (!key || key === shownKey) return;
      shownKey = key;
      // A step within the shown URL (a #fragment) shows no other page: the browser's own restoring is enough.
      const y = shownUrl() === shownHref.current ? undefined : remembered.get(key);
      pending.current = y ? { key, y } : null;
    };
    // The browser's own attempt on the short page also scrolls, and so does the notice of a move above the page being
    // left (scroll anchoring): neither may replace the remembered position.
    const scrolled = () => {
      if (!moving() && !pending.current && !release.current && entries.currentEntry?.key === shownKey) remembered.set(shownKey, window.scrollY);
    };
    entries.addEventListener("currententrychange", changed);
    window.addEventListener("popstate", popped, true);
    window.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      entries.removeEventListener("currententrychange", changed);
      window.removeEventListener("popstate", popped, true);
      window.removeEventListener("scroll", scrolled);
      pending.current = null;
      drop();
    };
  }, [moving]);
  return useCallback(href => {
    shownHref.current = href;
    release.current?.(); release.current = null;
    const target = pending.current;
    pending.current = null;
    if (target && entriesOf()?.currentEntry?.key === target.key) release.current = holdPosition(target.y, () => {
      release.current = null;
      // Where the page is when the hold ends is where the person leaves it, even if nothing scrolls after that.
      positions.current.set(target.key, window.scrollY);
    });
  }, []);
}
