"use client";

import { useState } from "react";
import { GuardedLink as Link } from "./Shell";
import type { TimelineView } from "./api";
import { AfterLoad, LoadState } from "./detail";
import { Notices } from "./fields";
import { FilterBar } from "./FilterBar";
import { useLoad, useRoutineExtend, useTimelinePages, useView } from "./hooks";
import { hrefWith, safeDeadlineCursor, todayIn, viewQuery, type ViewState } from "./model";
import { TimelineDays } from "./Timeline";
import { Deadlines } from "./review-search/Deadlines";

const pageSize = 50;
export const timelineUrl = (state: ViewState, limit: number, cursor?: string) =>
  `/api/lp2/timeline?${viewQuery(state, { limit: String(limit), cursor })}`;

/** /manage/calendar: plans and actuals of the period in time order, read through the bounded timeline Query. */
export function CalendarView() {
  const { state, notices, params } = useView();
  const query = viewQuery(state);
  const cursor = safeDeadlineCursor(params.get("deadlines_cursor"));
  const here = hrefWith("/manage/calendar", state, { deadlines_cursor: cursor });
  const { outcome, reload } = useLoad<TimelineView>(timelineUrl(state, pageSize));
  // New Routine occurrences of the next four weeks show up once they are created.
  useRoutineExtend(todayIn(state.tz), reload);
  const [deadlinesSettled, setDeadlinesSettled] = useState(false);
  return (
    <div className="lp2-stack">
      <h1>予定</h1>
      <Notices notices={[...notices, ...(params.has("deadlines_cursor") && !cursor ? ["期限一覧の続き位置を確認できないため、最初から表示しています。"] : [])]} />
      <FilterBar key={query} path="/manage/calendar" state={state} showStatus />
      <div className="lp2-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/new", state, { mode: "plan", return: here })}>予定を作る</Link>
        <Link className="lp2-button" href={hrefWith("/records/new", state, { return: here })}>活動を記録</Link>
      </div>
      <Deadlines state={state} here={here} cursor={cursor} onSettled={setDeadlinesSettled} />
      <AfterLoad settled={deadlinesSettled}>
        <LoadState outcome={outcome} noun="一覧" back={here} onReload={reload}>
          {first => <Pages key={query} first={first} state={state} here={here} />}
        </LoadState>
      </AfterLoad>
    </div>
  );
}

function Pages({ first, state, here }: { first: TimelineView; state: ViewState; here: string }) {
  const { items, cursor, busy, error, more } = useTimelinePages(first, timelineUrl(state, pageSize));
  if (!items.length) return <p className="lp2-empty" data-testid="calendar-empty">この期間・条件の予定と記録はありません。</p>;
  return (
    <div className="lp2-stack">
      <TimelineDays items={items} state={state} returnTo={here} headingLevel={2} />
      {error && <p role="alert" className="lp2-error">{error}</p>}
      {cursor && <div><button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button></div>}
    </div>
  );
}
