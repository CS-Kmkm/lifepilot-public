"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { getJson } from "../api";
import { domainLabels, domains, type Domain } from "../model";
import { useShell } from "../Shell";
import { exerciseDomains, itemFigures, outcomeLabels, type ExerciseEntry, type ExerciseItem, type ExerciseList } from "./exerciseApi";
import "./exercise.css";

/** Focuses the element with this id after the next commit (an opened step, a moved row, a restored opener). */
export function focusLater(id: string) {
  requestAnimationFrame(() => document.getElementById(id)?.focus());
}

/** Focus after the notice commits; a single animation frame can run before a concurrent render. */
export function ActionMessage({ id, text }: { id: string; text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { ref.current?.focus(); }, [text]);
  return <p ref={ref} id={id} tabIndex={-1} role="status" className="lp2-notice lp2-success">{text}</p>;
}

/** A heading that takes focus when it appears, and again whenever focusKey changes (input ↔ confirmation). */
export function FocusHeading({ level = 2, id, focusKey, children }: { level?: 2 | 3; id: string; focusKey?: string; children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => { ref.current?.focus(); }, [focusKey]);
  const Tag = level === 2 ? "h2" : "h3";
  return <Tag id={id} ref={ref} tabIndex={-1} className="lp2-exercise-focus">{children}</Tag>;
}

/** Each record once, at the revision read last; the keyset order of the earlier pages is kept. */
function mergePages<T extends { id: string; revision: number }>(shown: readonly T[], next: readonly T[]): T[] {
  const newest = new Map<string, T>();
  for (const item of [...shown, ...next]) {
    const kept = newest.get(item.id);
    if (!kept || item.revision > kept.revision) newest.set(item.id, item);
  }
  const emitted = new Set<string>();
  return [...shown, ...next].filter(item => {
    if (newest.get(item.id) !== item || emitted.has(item.id)) return false;
    emitted.add(item.id);
    return true;
  });
}

/**
 * Continuation of one first-page read under one login and one shown page. The cursor is bound by the
 * server to the exact conditions of url, so it is only ever appended to that URL. An answer to a request
 * begun before a login change or an accepted leave, or after this list was replaced, changes nothing.
 */
export function usePages<T extends { id: string; revision: number }>(first: ExerciseList<T>, url: string) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [items, setItems] = useState(first.items);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [latestTotal, setLatestTotal] = useState(first.total);
  const [pending, setPending] = useState<{ session: number; leave: number } | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const request = useRef<object | null>(null);
  const session = useRef(authVersion);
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
    const outcome = await getJson<ExerciseList<T>>(`${url}&cursor=${encodeURIComponent(cursor)}`);
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return null;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergePages(current, outcome.data.items));
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      setLatestTotal(outcome.data.total);
      return outcome.data.has_more;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、続きを読み込めませんでした。ログイン後にもう一度押してください。"
      : outcome.kind === "rejected" ? `${outcome.message}一覧を読み込み直してから続きを読み込んでください。` : "続きを読み込めませんでした。もう一度お試しください。");
    return null;
  };
  return { items, cursor, busy, error, more, latestTotal };
}
export type Pages<T extends { id: string; revision: number }> = ReturnType<typeof usePages<T>>;

/** Count of the whole match, what is shown of it, and the explicit continuation. */
export function PageMore<T extends { id: string; revision: number }>({ pages, total, noun, id, onReload }: { pages: Pages<T>; total: number; noun: string; id: string; onReload(): void }) {
  const more = async () => { if (await pages.more() === false) focusLater(`${id}-meta`); };
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p id={`${id}-meta`} tabIndex={-1} className="lp2-hint" role="status" data-testid={`${id}-meta`}>
        {pages.cursor ? `全${total}${noun}のうち${pages.items.length}${noun}を表示しています。` : `全${total}${noun}を表示しています。`}
      </p>
      {pages.latestTotal !== total && (
        <div className="lp2-notice">
          <p>続きを読み込む間に記録が増減しました（最新の読み込みでは全{pages.latestTotal}{noun}）。件数と一覧をそろえるには読み込み直してください。</p>
          <div><button type="button" className="lp2-button" onClick={onReload}>一覧を読み込み直す</button></div>
        </div>
      )}
      {pages.cursor && (
        <div><button type="button" id={`${id}-more`} className="lp2-button" onClick={() => void more()} disabled={pages.busy}>{pages.busy ? "読み込んでいます…" : "続きを読み込む"}</button></div>
      )}
      {pages.error && <p role="alert" className="lp2-error">{pages.error}</p>}
    </div>
  );
}

/** A stored item snapshot as recorded: unrecorded figures are named as such, a recorded 0kg is shown as 0kg. */
export function ItemsList({ items, testId }: { items: readonly ExerciseItem[]; testId: string }) {
  if (!items.length) return <p className="lp2-empty" data-testid={testId}>種目の記録はありません。</p>;
  return (
    <ol className="lp2-exercise-snapshot" data-testid={testId}>
      {items.map((item, index) => {
        const { text, missing } = itemFigures(item);
        return (
          <li key={index} data-testid="exercise-item">
            <p><strong>{item.name}</strong>{text && <span className="lp2-exercise-figure-text">{text}</span>}</p>
            {missing.length > 0 && <p className="lp2-hint">記録なし: {missing.join("・")}</p>}
            {item.note && <p className="lp2-muted">メモ: {item.note}</p>}
          </li>
        );
      })}
    </ol>
  );
}

/** A plan's own stored state, or its derived performance; sessions and cancelled plans carry no badge. */
export function OutcomeBadge({ entry }: { entry: ExerciseEntry }) {
  if (entry.kind !== "plan" || entry.status !== "active") return null;
  const tone = entry.outcome === "performed" ? "lp2-badge lp2-badge-ok" : entry.outcome === "skipped" ? "lp2-badge lp2-badge-warn" : "lp2-badge";
  return <span className={tone} data-testid="outcome-badge">{outcomeLabels[entry.outcome]}</span>;
}
export function MenuStatusBadge({ status }: { status: string }) {
  return status === "active" ? <span className="lp2-badge lp2-badge-ok">有効</span> : <span className="lp2-badge lp2-badge-off">引退済み</span>;
}

/** Domains of an exercise record: exercise is always included; other Domains may be added. */
export function ExerciseDomains({ id, value, onChange, disabled }: { id: string; value: Domain[]; onChange(next: Domain[]): void; disabled?: boolean }) {
  const toggle = (domain: Domain, on: boolean) => onChange(exerciseDomains(domains.filter(item => item === domain ? on : value.includes(item))));
  return (
    <fieldset className="lp2-fieldset" disabled={disabled}>
      <legend>領域</legend>
      <p className="lp2-hint" id={`${id}-hint`}>運動の記録には必ず「運動」を含めます。ほかの領域も重ねて選べます（任意）。</p>
      <div className="lp2-chips">
        <span className="lp2-chip lp2-exercise-fixed">運動（必ず含めます）</span>
        {domains.filter(domain => domain !== "exercise").map(domain => (
          <label key={domain} className="lp2-chip" htmlFor={`${id}-${domain}`}>
            <input id={`${id}-${domain}`} type="checkbox" checked={value.includes(domain)} onChange={event => toggle(domain, event.target.checked)} aria-describedby={`${id}-hint`} />
            <span>{domainLabels[domain]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
