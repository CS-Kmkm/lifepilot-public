"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { getJson, type ActivityView, type Outcome, type ScheduleView } from "../api";
import { describeTime } from "../drafts";
import { CommandStatus } from "../fields";
import { useLoad, type Phase } from "../hooks";
import { useShell } from "../Shell";
import type { Page } from "./planning";

/** Move keyboard and screen-reader focus after React has shown the requested step. */
export function focusPlanning(id: string) { requestAnimationFrame(() => document.getElementById(id)?.focus()); }
/** Action triggers are rendered again when their card closes, so find the new button. */
export function restorePlanningFocus(trigger: HTMLElement | null, fallbackId: string) {
  requestAnimationFrame(() => {
    const current = trigger?.isConnected ? trigger : [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === trigger?.textContent && !button.disabled);
    (current ?? document.getElementById(fallbackId))?.focus();
  });
}

/** Refusals of the planning Commands that a fresh read and the person's choice resolve, with what to do next. */
const planningAdvice: Record<string, string> = {
  planning_conflict: "記録の状態が変わったため、この操作はできません。最新の内容を読み込んで確認してください。",
  prerequisite_unmet: "前提タスクを完了するか、前提の設定で理由を書いて免除してから完了にしてください。",
  routine_pending: "この繰返しには未完了の回があります。その回を完了・見送り・取消するか、そのまま残してください。",
  routine_paused: "休止中の繰返しでは次の回を用意しません。再開日を決めて再開してください。",
  dependency_cycle: "前提が循環しています。どちらかの前提を外してください。",
  invalid_dependencies: "同じタスクを2回、またはこのタスク自身を前提にはできません。",
  invalid_resume_date: "再開日は休止した日以降にしてください。",
  invalid_routine: "この基準日では次の候補がありません。基準日や繰返しの設定を確認してください。",
};
/** CommandStatus with the planning refusals explained; a reload is offered wherever newer facts may resolve it. */
export function PlanningStatus({ phase, onRetry, onResolve, onReload, success, conflictFirst }: { phase: Phase; onRetry(): void; onResolve(): void; onReload?: () => void; success?: ReactNode; conflictFirst?: boolean }) {
  const advice = phase.kind === "rejected" ? planningAdvice[phase.code] : undefined;
  return (
    <>
      <CommandStatus phase={phase} onRetry={onRetry} onResolve={onResolve} onReload={onReload} success={success} conflictFirst={conflictFirst} />
      {advice && (
        <div className="lp2-notice" data-testid="planning-advice">
          <p>{advice}</p>
          {onReload && phase.kind === "rejected" && phase.code !== "revision_conflict" && <div><button type="button" className="lp2-button" onClick={onReload}>最新の内容を読み込む</button></div>}
        </div>
      )}
    </>
  );
}

/** Loading and failure of a list's first page; the list itself renders only on success. */
export function ListState<T>({ outcome, noun, onReload, children }: { outcome: Outcome<T> | null; noun: string; onReload(): void; children(data: T): ReactNode }) {
  if (outcome === null) return <p role="status" className="lp2-muted">{noun}を読み込んでいます…</p>;
  if (outcome.kind === "ok") return <>{children(outcome.data)}</>;
  if (outcome.kind === "unauthenticated") return <p role="status" className="lp2-muted">ログインすると表示します。</p>;
  return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{outcome.kind === "unknown" ? `${noun}を読み込めませんでした。` : outcome.message}</p>
      <div><button type="button" className="lp2-button" onClick={onReload}>もう一度読み込む</button></div>
    </div>
  );
}

/** Appends a continuation page: each record once, at the revision read last, in the order first seen. */
function mergeById<T extends { id: string; revision: number }>(shown: readonly T[], next: readonly T[]): T[] {
  const merged = [...shown];
  for (const item of next) {
    const index = merged.findIndex(entry => entry.id === item.id);
    if (index === -1) merged.push(item);
    else if (item.revision > merged[index].revision) merged[index] = item;
  }
  return merged;
}

/**
 * Continuation of one planning list read. The cursor is bound to that read's conditions and login:
 * after a new login or an accepted leave an answer still in flight changes nothing, and the parent
 * remounts the list with a fresh first page (keyed by useLoad's dataKey), so no old cursor survives.
 */
export function usePlanningPages<T extends { id: string; revision: number }>(first: Page<T>, url: string) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [items, setItems] = useState(first.items);
  const [total, setTotal] = useState(first.total_count);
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
    const outcome = await getJson<Page<T>>(`${url}&cursor=${encodeURIComponent(cursor)}`);
    if (!alive.current || request.current !== token || session.current !== sentUnder || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setItems(current => mergeById(current, outcome.data.items));
      setTotal(outcome.data.total_count);
      setCursor(outcome.data.has_more ? outcome.data.next_cursor : null);
      return;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "rejected" ? outcome.message : "続きを読み込めませんでした。もう一度お試しください。");
  };
  return { items, total, cursor, busy, error, more };
}

/** How much of the whole matching set is shown, and the continuation when there is more. */
export function Pager({ shown, total, cursor, busy, error, more, testId }: { shown: number; total: number; cursor: string | null; busy: boolean; error: string; more(): void; testId: string }) {
  return (
    <div className="lp2-plan-pager">
      <p className="lp2-meta" data-testid={testId}>条件に合う{total}件のうち{Math.min(shown, total)}件を表示しています</p>
      {cursor && <button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button>}
      {error && <p role="alert" className="lp2-error">{error}</p>}
    </div>
  );
}

/** Title and time of a linked Activity or plan, read from its own record (the Task keeps only the link). */
export function LinkedTitle({ kind, id }: { kind: "activity" | "schedule"; id: string }) {
  const { current } = useLoad<ActivityView | ScheduleView>(kind === "activity" ? `/api/lp2/activities?id=${id}` : `/api/lp2/schedules?id=${id}`);
  if (current === null) return <span className="lp2-muted">読み込んでいます…</span>;
  if (current.kind === "not_found") return <span className="lp2-muted">記録が見つかりません</span>;
  if (current.kind !== "ok") return <span className="lp2-muted">内容を読み込めませんでした</span>;
  const record = "activity" in current.data ? current.data.activity : current.data.schedule;
  return <span><strong>{record.title ?? "（内容なし）"}</strong> <span className="lp2-meta">{describeTime(record.time)}</span></span>;
}

export function StateBadge({ text, tone }: { text: string; tone?: "ok" | "off" | "warn" }) {
  return <span className={`lp2-badge${tone ? ` lp2-badge-${tone}` : ""}`}>{text}</span>;
}
