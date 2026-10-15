"use client";

import Link from "next/link";
import type { TimeSummary, TimelineView } from "./api";
import { Exclusions, LoadState } from "./detail";
import { Notices } from "./fields";
import { timelineUrl } from "./CalendarView";
import { useLoad, useView } from "./hooks";
import { domainText, formatPeriod, hrefWith, todayIn } from "./model";
import { TimelineDays } from "./Timeline";
import { ActualNumbers, summaryUrl } from "./TimeView";

const homeLimit = 100;

/** /home: today's plans and records, the next actions, and today's time at a glance. */
export function HomeView() {
  const { state, notices } = useView();
  const here = hrefWith("/home", state);
  const today = state.from === state.to && state.from === todayIn(state.tz);
  const timeline = useLoad<TimelineView>(timelineUrl({ ...state, status: "active" }, homeLimit));
  const summary = useLoad<TimeSummary>(summaryUrl(state));
  return (
    <div className="lp2-stack">
      <h1>{today ? "今日" : "この期間"}</h1>
      <p className="lp2-muted" data-testid="home-period">{formatPeriod(state.from, state.to)}・{state.tz}{state.domains.length ? `・${domainText(state.domains)}` : ""}</p>
      <Notices notices={notices} />
      <section className="lp2-card lp2-stack" aria-labelledby="lp2-next">
        <h2 id="lp2-next">次にすること</h2>
        <div className="lp2-actions">
          <Link className="lp2-button lp2-primary" href={hrefWith("/records/new", state, { return: here })}>活動を記録</Link>
          <Link className="lp2-button" href={hrefWith("/records/new", state, { mode: "plan", return: here })}>予定を作る</Link>
        </div>
        <p className="lp2-hint">予定を開くと「予定どおり記録」か「時間を変えて記録」で実績にできます。</p>
      </section>
      <section className="lp2-card lp2-stack" aria-labelledby="lp2-today-items">
        <h2 id="lp2-today-items">予定と記録</h2>
        <LoadState outcome={timeline.outcome} noun="予定と記録" back={here} onReload={timeline.reload}>
          {view => view.items.length ? (
            <>
              <TimelineDays items={view.items} state={state} returnTo={here} />
              {view.has_more && <p><Link href={hrefWith("/manage/calendar", state)}>続きは「予定」で見る</Link></p>}
            </>
          ) : <p className="lp2-empty" data-testid="home-empty">{today ? "今日の予定と記録はまだありません。" : "この期間の予定と記録はありません。"}</p>}
        </LoadState>
      </section>
      <section className="lp2-card lp2-stack" aria-labelledby="lp2-today-time">
        <h2 id="lp2-today-time">記録した時間</h2>
        <LoadState outcome={summary.outcome} noun="時間の集計" back={here} onReload={summary.reload}>
          {data => (
            <>
              <ActualNumbers totals={data.totals} compact />
              <Exclusions excluded={data.excluded} noun="記録" testId="home-excluded" />
              <p className="lp2-hint">3つの値は別々に数え、合計しません。<Link href={hrefWith("/manage/time", state)}>時間の詳しい内訳を見る</Link></p>
            </>
          )}
        </LoadState>
      </section>
    </div>
  );
}
