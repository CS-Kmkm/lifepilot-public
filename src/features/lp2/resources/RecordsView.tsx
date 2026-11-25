"use client";

import { useState } from "react";
import type { ActivityTime, TimelineView } from "../api";
import { RerecordPanel } from "../AgainPanel";
import { againFromActivity, canAgainActivity } from "../rerecord";
import { LoadState, RefreshProblem, StatusBadge, UnconfirmedBadge } from "../detail";
import { Notices } from "../fields";
import { useLoad, useTimelinePages, useView } from "../hooks";
import { detailHref, domainText, formatDate, hrefWith, planOccupancyLabel, todayIn, viewQuery, type ViewState } from "../model";
import { ProtectedOverlapMark } from "../ProtectedOverlap";
import { GuardedLink as Link } from "../Shell";
import { itemTimeLabel } from "../Timeline";
import { PurchaseRows, ResourceFilters } from "./ResourceParts";
import { resourceState, resourcesUrl, type ResourceView } from "./resourceApi";

const pageSize = 50;
const timelineUrl = (state: ViewState, cursor?: string) => `/api/lp2/timeline?${viewQuery(state, { limit: String(pageSize), cursor })}`;

/** /records: purchase history (dated and date-unknown kept apart) and Activity/plan history, each opening its source detail. */
export function RecordsView() {
  const { state: raw, notices, params, now } = useView();
  const state = resourceState(raw, params, now);
  const here = hrefWith("/records", state);
  const resources = useLoad<ResourceView>(resourcesUrl(state));
  const timeline = useLoad<TimelineView>(timelineUrl(state));
  return (
    <div className="lp2-stack">
      <header className="lp2-stack">
        <h1>記録</h1>
        <p className="lp2-muted">手で記録した購入と、活動・予定の記録です。それぞれ元の記録を開いて確認・訂正できます。</p>
      </header>
      <Notices notices={notices} />
      <div className="lp2-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/purchase/new", state, { return: here })}>購入を記録</Link>
        <Link className="lp2-button" href={hrefWith("/records/new", state, { return: here })}>活動を記録</Link>
      </div>
      <ResourceFilters key={viewQuery(state)} path="/records" state={state} now={now} showStatus />
      <RefreshProblem problem={resources.problem} noun="購入の一覧" onReload={resources.reload} />
      <LoadState outcome={resources.current} noun="購入の一覧" back={here} onReload={resources.reload}>
        {view => (
          <>
            <section className="lp2-card lp2-stack" aria-labelledby="records-purchases">
              <h2 id="records-purchases">購入（購入日が期間内）</h2>
              <PurchaseRows list={view.purchases} state={state} returnTo={here} testId="records-purchases" empty="この期間・条件の購入の記録はありません。" again />
              <p className="lp2-hint">取消した購入は一覧に出ません。取消した購入の内容は、その購入の詳細で確認できます。</p>
            </section>
            <section className="lp2-card lp2-stack" aria-labelledby="records-undated">
              <h2 id="records-undated">購入日が分からない購入</h2>
              <p className="lp2-muted">期間に関係なく、購入日が分からないまま記録した購入です。</p>
              <PurchaseRows list={view.undated_purchases} state={state} returnTo={here} testId="records-undated" empty="購入日が分からない購入はありません。" again />
            </section>
          </>
        )}
      </LoadState>
      <section className="lp2-card lp2-stack" aria-labelledby="records-timeline">
        <h2 id="records-timeline">活動と予定</h2>
        <RefreshProblem problem={timeline.problem} noun="活動と予定" onReload={timeline.reload} />
        <LoadState outcome={timeline.current} noun="活動と予定" back={here} onReload={timeline.reload}>
          {first => <TimelinePages key={timeline.dataKey ?? viewQuery(state)} first={first} state={state} here={here} today={todayIn(state.tz, now)} onSaved={timeline.reload} />}
        </LoadState>
      </section>
    </div>
  );
}

function TimelinePages({ first, state, here, today, onSaved }: { first: TimelineView; state: ViewState; here: string; today: string; onSaved(): void }) {
  const { items, cursor, busy, error, more } = useTimelinePages(first, timelineUrl(state));
  // The one row whose 同じ内容で記録 is open (#212).
  const [again, setAgain] = useState<string | null>(null);
  if (!items.length) return <p className="lp2-empty" data-testid="records-timeline-empty">この期間・条件の活動と予定はありません。</p>;
  return (
    <div className="lp2-stack" data-testid="records-timeline">
      <ul className="lp2-list">
        {items.map(item => (
          <li key={`${item.type}-${item.id}`} className={item.status === "active" ? undefined : "lp2-cancelled"}>
            <span className="lp2-badge">{item.type === "schedule" ? "予定" : "記録（実績）"}</span>{" "}
            {planOccupancyLabel(item.occupancy) && <><span className="lp2-badge" data-testid="record-background">{planOccupancyLabel(item.occupancy)}</span>{" "}</>}
            <Link href={detailHref(item.type, item.id, state, here)}>{item.title ?? (item.activity_kind === "bed_interval" ? "就床区間" : "（内容なし）")}</Link>
            <span className="lp2-muted"> {formatDate(item.day)} {itemTimeLabel(item, state.tz)}・{domainText(item.domains)}</span>
            {item.status !== "active" && <> <StatusBadge status={item.status} /></>}
            <UnconfirmedBadge record={item} />
            <ProtectedOverlapMark item={item} />
            {item.type === "activity" && canAgainActivity(item) && item.time.kind !== "date" && (
              <> <button type="button" className="lp2-again-link" aria-expanded={again === item.id} aria-controls={`records-again-${item.id}`} onClick={() => setAgain(again === item.id ? null : item.id)}
                aria-label={`「${item.title}」と同じ内容で記録`}>同じ内容で記録</button>
              {again === item.id && <div id={`records-again-${item.id}`} className="lp2-records-again">
                <RerecordPanel source={againFromActivity({ id: item.id, title: item.title, time: item.time as ActivityTime, domains: item.domains })} today={today} state={state} here={here} idPrefix={`records-again-${item.id}`}
                  onSaved={() => { setAgain(null); onSaved(); }} />
              </div>}</>
            )}
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="lp2-error">{error}</p>}
      {cursor && <div><button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button></div>}
    </div>
  );
}
