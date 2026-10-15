"use client";

import Link from "next/link";
import { useState } from "react";
import { getJson, type TimelineItem, type TimelineView } from "./api";
import { LoadState } from "./detail";
import { Notices } from "./fields";
import { FilterBar } from "./FilterBar";
import { useLoad, useView } from "./hooks";
import { hrefWith, viewQuery, type ViewState } from "./model";
import { mergeTimelinePages } from "./pages";
import { useShell } from "./Shell";
import { TimelineDays } from "./Timeline";

const pageSize = 50;
export const timelineUrl = (state: ViewState, limit: number, cursor?: string) =>
  `/api/lp2/timeline?${viewQuery(state, { limit: String(limit), cursor })}`;

/** /manage/calendar: plans and actuals of the period in time order, read through the bounded timeline Query. */
export function CalendarView() {
  const { state, notices } = useView();
  const query = viewQuery(state);
  const here = hrefWith("/manage/calendar", state);
  const { outcome, reload } = useLoad<TimelineView>(timelineUrl(state, pageSize));
  return (
    <div className="lp2-stack">
      <h1>予定と記録</h1>
      <Notices notices={notices} />
      <FilterBar key={query} path="/manage/calendar" state={state} showStatus />
      <div className="lp2-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/new", state, { mode: "plan", return: here })}>予定を作る</Link>
        <Link className="lp2-button" href={hrefWith("/records/new", state, { return: here })}>活動を記録</Link>
      </div>
      <LoadState outcome={outcome} noun="一覧" back={here} onReload={reload}>
        {first => <Pages key={query} first={first} state={state} here={here} />}
      </LoadState>
    </div>
  );
}

function Pages({ first, state, here }: { first: TimelineView; state: ViewState; here: string }) {
  const { expire } = useShell();
  const [items, setItems] = useState<TimelineItem[]>(first.items);
  const [cursor, setCursor] = useState(first.has_more ? first.next_cursor : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const more = async () => {
    if (!cursor || busy) return;
    setBusy(true); setError("");
    const outcome = await getJson<TimelineView>(timelineUrl(state, pageSize, cursor));
    setBusy(false);
    if (outcome.kind === "ok") { setItems(current => mergeTimelinePages(current, outcome.data.items)); setCursor(outcome.data.has_more ? outcome.data.next_cursor : null); return; }
    if (outcome.kind === "unauthenticated") expire();
    setError(outcome.kind === "rejected" ? outcome.message : "続きを読み込めませんでした。もう一度お試しください。");
  };
  if (!items.length) return <p className="lp2-empty" data-testid="calendar-empty">この期間・条件の予定と記録はありません。</p>;
  return (
    <div className="lp2-stack">
      <TimelineDays items={items} state={state} returnTo={here} headingLevel={2} />
      {error && <p role="alert" className="lp2-error">{error}</p>}
      {cursor && <div><button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button></div>}
    </div>
  );
}
