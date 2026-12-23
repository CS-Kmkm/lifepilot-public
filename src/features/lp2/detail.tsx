"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Outcome, RecordRef } from "./api";
import type { Phase } from "./hooks";
import { exclusionNotes, recordStatusLabel, unconfirmedBadge } from "./model";
import { GuardedLink as Link } from "./Shell";

/** Back link: the validated return target, else a fixed LP2 list — never history.back(). */
export function BackLink({ href, label = "← 一覧に戻る" }: { href: string; label?: string }) {
  return <p><Link href={href} className="lp2-back">{label}</Link></p>;
}
export function StatusBadge({ status }: { status: string }) {
  return status === "active" ? <span className="lp2-badge lp2-badge-ok">有効</span> : <span className="lp2-badge lp2-badge-off">{recordStatusLabel(status)}</span>;
}
/** Marks an active record that the canonical totals leave out because it is not user-confirmed. */
export function UnconfirmedBadge({ record }: { record: { status: string; certainty: string } }) {
  const text = unconfirmedBadge(record);
  return text ? <span className="lp2-badge lp2-badge-warn" data-testid="unconfirmed-badge">{text}</span> : null;
}
/** The canonical exclusion counts of a series, one line per reason. */
export function Exclusions({ excluded, noun, testId }: { excluded: { cancelled: number; not_user_confirmed: number; background?: number }; noun: string; testId: string }) {
  const notes = exclusionNotes(excluded, noun);
  return notes.length ? <div className="lp2-hint" data-testid={testId}>{notes.map(note => <p key={note}>{note}</p>)}</div> : null;
}
/**
 * How long AfterLoad waits for the part above before it lays out what sits below anyway (#231 B11 review): 1000 ms. Most
 * reads answer well inside it, so the usual page still shows no shift; past about a second a person notices the wait
 * (the common 1 s flow limit), and main content (今日やること, a list, a form) must not stay withheld behind a slow
 * secondary read. A shift when such a read answers later is the accepted cost of that bound.
 */
export const afterLoadWaitMs = 1000;
/** Calls reveal once after ms unless the returned cancel runs first (AfterLoad's bounded wait; a plain timer, testable alone). */
export function revealAfter(reveal: () => void, ms = afterLoadWaitMs): () => void {
  const timer = setTimeout(reveal, ms);
  return () => clearTimeout(timer);
}
/**
 * What sits below a part that is still loading: mounted at once, so its own reads start beside that part's, but laid
 * out only once `settled` (that part's first read has answered), so the answer never pushes it down the screen (layout
 * shift, #231 B11). The wait is bounded: after afterLoadWaitMs it is laid out even if the part above has not answered.
 * Once shown it stays: a later reload of the part above never hides it again. The wrapper takes no box of its own
 * (display: contents), so the page's spacing is unchanged. Nothing inside may take focus on mount.
 * The location's #fragment could not be scrolled to while its target was hidden, so revealing a target scrolls to it once.
 */
export function AfterLoad({ settled, children }: { settled: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(settled);
  if (settled && !shown) setShown(true);
  const ref = useRef<HTMLDivElement>(null), hiddenAtFirst = useRef(!settled), visible = shown || settled;
  useEffect(() => visible ? undefined : revealAfter(() => setShown(true)), [visible]);
  useEffect(() => {
    if (!visible || !hiddenAtFirst.current) return;
    hiddenAtFirst.current = false;
    revealFragment(ref.current);
  }, [visible]);
  return <div ref={ref} className="lp2-after-load" data-pending={visible ? undefined : ""}>{children}</div>;
}
/** Scrolls to the #fragment target when it is inside container and now laid out (a nested AfterLoad still hiding it does so itself). */
export function revealFragment(container: HTMLElement | null) {
  let id = "";
  try { id = decodeURIComponent(window.location.hash.slice(1)); } catch { return; }
  const target = id ? document.getElementById(id) : null;
  if (target && container?.contains(target) && target.getClientRects().length > 0) target.scrollIntoView({ block: "start" });
}
/** Tells the page whether a part's read has answered (for the AfterLoad below it); report must be stable (a state setter). */
export function useReportSettled(settled: boolean, report?: (settled: boolean) => void) {
  useEffect(() => { report?.(settled); }, [settled, report]);
}
/** Loading, missing and failed states of a detail read; the record itself renders only on success. */
export function LoadState<T>({ outcome, noun, back, onReload, children }: { outcome: Outcome<T> | null; noun: string; back: string; onReload(): void; children(data: T): ReactNode }) {
  if (outcome === null) return <p role="status" className="lp2-muted">読み込んでいます…</p>;
  if (outcome.kind === "ok") return <>{children(outcome.data)}</>;
  if (outcome.kind === "not_found") return <Missing noun={noun} back={back} />;
  if (outcome.kind === "unauthenticated") return <p role="status" className="lp2-muted">ログインすると表示します。</p>;
  return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{outcome.kind === "rejected" ? outcome.message : `${noun}を読み込めませんでした。`}</p>
      <button type="button" className="lp2-button" onClick={onReload}>もう一度読み込む</button>
    </div>
  );
}
/** A refetch of a shown record failed: the record and any input stay, and this says why it is not the latest. */
export function RefreshProblem<T>({ problem, noun, onReload }: { problem: Outcome<T> | null; noun: string; onReload(): void }) {
  if (!problem) return null;
  if (problem.kind === "unauthenticated") return <p role="status" className="lp2-notice">ログインすると、{noun}の最新の内容を読み込みます。入力中の内容はそのまま残ります。</p>;
  return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{noun}の最新の内容を読み込めませんでした。表示は前回読み込んだ内容で、入力中の内容はそのまま残っています。</p>
      <button type="button" className="lp2-button" onClick={onReload}>もう一度読み込む</button>
    </div>
  );
}
/** An edit started from these refs; the stored record has moved on when they differ. */
export const sameRefs = (a: RecordRef[], b: RecordRef[]) => JSON.stringify(a) === JSON.stringify(b);
/**
 * The record changed after the edit began. With no operation of this page pending, it was another
 * operation: saving with the old versions would be refused, so compare again first. While this
 * page's own sent operation is unresolved, the newer version may be that operation's own result,
 * so it is never called another operation's change and nothing offers to rebase the fixed attempt:
 * the same-key resend or lookup settles it. Nothing is shown while a send is in flight.
 */
export function MovedOn({ noun, phase, onRebase }: { noun: string; phase: Phase; onRebase(): void }) {
  if (phase.kind === "sending") return null;
  if (phase.kind === "unknown") return (
    <p role="status" className="lp2-notice" data-testid="moved-pending">
      この{noun}は、操作を始めた時から版が変わっています。送信したこの操作が保存された結果かもしれません。下の「同じ操作で再試行」か「保存されたか確認する」で確かめてください。同じ操作は二重には保存されません。
    </p>
  );
  return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>この{noun}は、操作を始めた後にほかの操作で変更されました。入力した内容は残しています。最新の内容と比べ直してから保存してください。</p>
      <button type="button" className="lp2-button" onClick={onRebase}>最新の内容と比べ直す</button>
    </div>
  );
}
export function Missing({ noun, back }: { noun: string; back: string }) {
  return (
    <section className="lp2-card" aria-labelledby="lp2-missing">
      <h1 id="lp2-missing">{noun}が見つかりません</h1>
      <p>このURLの{noun}はありません。リンクが正しいか確認してください。ほかの記録には移動しません。</p>
      <BackLink href={back} />
    </section>
  );
}
