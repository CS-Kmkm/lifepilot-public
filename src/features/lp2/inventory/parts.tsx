"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { getJson } from "../api";
import { DiffTable } from "../fields";
import { useShell } from "../Shell";
import { computedText, currentStockText, impactRows, impactTitles, reasonSentences, type ImpactProposal, type InventoryImpact, type InventoryPage, type InventoryProjection, impactUrl } from "./inventoryApi";
import "./inventory.css";

/** Focuses the element with this id after the next commit (an opened step, a restored opener). */
export function focusLater(id: string) {
  requestAnimationFrame(() => document.getElementById(id)?.focus());
}
/** Focus after the notice commits; a single animation frame can run before a concurrent render. */
export function ActionMessage({ id, text, children }: { id: string; text: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, [text]);
  return <div ref={ref} id={id} tabIndex={-1} role="status" className="lp2-notice lp2-success lp2-stock-focus"><p>{text}</p>{children}</div>;
}
/** A heading that takes focus when it appears, and again whenever focusKey changes (input ↔ confirmation). */
export function FocusHeading({ level = 2, id, focusKey, children }: { level?: 2 | 3; id: string; focusKey?: string; children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => { ref.current?.focus(); }, [focusKey]);
  const Tag = level === 2 ? "h2" : "h3";
  return <Tag id={id} ref={ref} tabIndex={-1} className="lp2-stock-focus">{children}</Tag>;
}

/** Each record once, at the revision read last; the keyset order of the earlier pages is kept. */
function mergePages<T>(shown: readonly T[], next: readonly T[], key: (item: T) => [string, number]): T[] {
  const newest = new Map<string, T>();
  for (const item of [...shown, ...next]) {
    const [id, revision] = key(item), kept = newest.get(id);
    if (!kept || revision > key(kept)[1]) newest.set(id, item);
  }
  const emitted = new Set<string>();
  return [...shown, ...next].filter(item => {
    const [id] = key(item);
    if (newest.get(id) !== item || emitted.has(id)) return false;
    emitted.add(id);
    return true;
  });
}
/**
 * Continuation of one first-page read under one login and one shown page. The cursor is bound by the
 * server to the exact conditions of url, so it is only ever appended to that URL; the parent remounts
 * this list whenever conditions or the first page change. An answer to a request begun before a login
 * change or an accepted leave, or after this list was replaced, changes nothing.
 */
export function usePages<T>(first: InventoryPage<T>, url: string, key: (item: T) => [string, number]) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [items, setItems] = useState(first.items);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [latestTotal, setLatestTotal] = useState(first.total_count);
  const [pending, setPending] = useState<{ session: number; leave: number } | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const request = useRef<object | null>(null);
  const session = useRef(authVersion);
  const keyOf = useRef(key);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; request.current = null; }; }, []);
  useLayoutEffect(() => { session.current = authVersion; request.current = null; }, [authVersion]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const busy = pending !== null && pending.session === authVersion && pending.leave === leaves();
  /** Resolves to whether more pages remain after a successful page, or null when nothing was added. */
  const more = async (): Promise<boolean | null> => {
    if (!cursor || busy || request.current) return null;
    const sentUnder = authVersion, since = leaves(), token = {};
    request.current = token;
    setPending({ session: sentUnder, leave: since }); setError("");
    const outcome = await getJson<InventoryPage<T>>(`${url}&cursor=${encodeURIComponent(cursor)}`);
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return null;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergePages(current, outcome.data.items, keyOf.current));
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      setLatestTotal(outcome.data.total_count);
      return outcome.data.has_more;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、続きを読み込めませんでした。ログイン後にもう一度押してください。"
      : outcome.kind === "rejected" ? `${outcome.message}一覧を読み込み直してから続きを読み込んでください。` : "続きを読み込めませんでした。もう一度お試しください。");
    return null;
  };
  return { items, cursor, busy, error, more, latestTotal };
}
export type Pages<T> = ReturnType<typeof usePages<T>>;

/** Count of the whole match, what is shown of it, and the explicit continuation. */
export function PageMore<T>({ pages, total, noun, id, onReload }: { pages: Pages<T>; total: number; noun: string; id: string; onReload(): void }) {
  const more = async () => { if (await pages.more() === false) focusLater(`${id}-meta`); };
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p id={`${id}-meta`} tabIndex={-1} className="lp2-hint" role="status" data-testid={`${id}-meta`}>
        {pages.cursor ? `全${total}${noun}のうち${pages.items.length}${noun}を表示しています。` : `全${total}${noun}を表示しています。`}
      </p>
      {pages.latestTotal !== total && (
        <div className="lp2-notice">
          <p>続きを読み込む間に記録が増減しました（最新の読み込みでは全{pages.latestTotal}{noun}）。件数と一覧をそろえるには読み込み直してください。</p>
          <div><button type="button" className="lp2-button" onClick={onReload}>読み込み直す</button></div>
        </div>
      )}
      {pages.cursor && (
        <div><button type="button" id={`${id}-more`} className="lp2-button" onClick={() => void more()} disabled={pages.busy}>{pages.busy ? "読み込んでいます…" : "続きを読み込む"}</button></div>
      )}
      {pages.error && <p role="alert" className="lp2-error">{pages.error}</p>}
    </div>
  );
}

/** The current amount as the projection states it, with each reason it is not a plain number. */
export function StockFigure({ projection, unit, large = false, testId }: { projection: InventoryProjection; unit: string; large?: boolean; testId: string }) {
  const known = projection.current.status === "exact" || projection.current.status === "level";
  const computed = computedText(projection, unit);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p className={large ? "lp2-stock-figure" : "lp2-stock-figure lp2-stock-figure-small"} data-known={known ? "true" : "false"}>
        <span data-testid={testId}>{currentStockText(projection, unit)}</span>
      </p>
      {computed && <p className="lp2-hint" data-testid={`${testId}-computed`}>{computed}</p>}
      {projection.reasons.length > 0 && (
        <ul className="lp2-stock-reasons" data-testid={`${testId}-reasons`}>
          {reasonSentences(projection).map(text => <li key={text}>{text}</li>)}
        </ul>
      )}
    </div>
  );
}

export type Preview =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; impact: InventoryImpact; signature: string }
  | { kind: "failed"; message: string; auth: boolean };
/**
 * The read-only impact Query of one action. Only the answer to the latest request, asked under the
 * current login and shown page, is kept; a cleared or replaced request never lands later.
 */
export function useImpactPreview() {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [preview, setPreview] = useState<Preview>({ kind: "idle" });
  const [shownSession, setShownSession] = useState(authVersion);
  if (shownSession !== authVersion) {
    setShownSession(authVersion);
    setPreview(current => current.kind === "loading" ? { kind: "failed", auth: false, message: "ログインし直したため、影響をもう一度確認してください。入力は残っています。" } : current);
  }
  const request = useRef<object | null>(null);
  const alive = useRef(false);
  const session = useRef(authVersion);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; request.current = null; }; }, []);
  useLayoutEffect(() => {
    if (session.current !== authVersion) request.current = null;
    session.current = authVersion;
  }, [authVersion]);
  useEffect(() => onLeave(() => {
    request.current = null;
    setPreview(current => current.kind === "loading" ? { kind: "failed", auth: false, message: "画面を移動したため、影響をもう一度確認してください。入力は残っています。" } : current);
  }), [onLeave]);
  const ask = useCallback(async (proposal: ImpactProposal, signature: string): Promise<InventoryImpact | null> => {
    const token = {}, sentUnder = session.current, since = leaves();
    request.current = token;
    setPreview({ kind: "loading" });
    const outcome = await getJson<InventoryImpact>(impactUrl(proposal));
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return null;
    request.current = null;
    if (outcome.kind === "ok") { setPreview({ kind: "ready", impact: outcome.data, signature }); return outcome.data; }
    if (outcome.kind === "unauthenticated") expire();
    setPreview({
      kind: "failed", auth: outcome.kind === "unauthenticated",
      message: outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、影響を確認できませんでした。入力はそのまま残っています。ログイン後にもう一度確認してください。"
        : outcome.kind === "rejected" || outcome.kind === "not_found" ? outcome.message : "影響を確認できませんでした。入力はそのまま残っています。もう一度お試しください。",
    });
    return null;
  }, [expire, leaves]);
  const clear = useCallback(() => { request.current = null; setPreview({ kind: "idle" }); }, []);
  return { preview, ask, clear };
}

/** The before/after facts the person is asked to confirm, and what changed since an earlier preview. */
export function ImpactView({ impact, unit, earlier }: { impact: InventoryImpact; unit: string; earlier?: InventoryImpact | null }) {
  const rows = impactRows(impact, unit);
  const moved = earlier && earlier.acknowledgement !== impact.acknowledgement;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="impact">
      {moved && (
        <div role="status" className="lp2-notice lp2-warn" data-testid="impact-recompared">
          <p>前回確認したときから在庫の記録が変わったため、最新の状態で影響を計算し直しました。下の内容を確かめてから保存してください。</p>
          <p>前回の変更後の在庫: {currentStockText(earlier.after, unit)} → 最新の変更後の在庫: {currentStockText(impact.after, unit)}</p>
        </div>
      )}
      <DiffTable rows={rows} caption={impactTitles[impact.action]} />
      {!impact.changes.current && !impact.changes.base && <p className="lp2-hint" data-testid="impact-unchanged">今の在庫と計算の基準は変わりません。</p>}
    </div>
  );
}
