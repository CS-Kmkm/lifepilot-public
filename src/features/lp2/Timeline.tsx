"use client";

import Link from "next/link";
import type { TimelineItem } from "./api";
import { StatusBadge, UnconfirmedBadge } from "./detail";
import { detailHref, domainText, formatDate, formatMinutes, occupancyLabels, occupiesNoTime, type ViewState } from "./model";
import { ProtectedOverlapMark } from "./ProtectedOverlap";
import { localPartsIn } from "./zoned";

/** Clock range of an interval in the display zone; a part on another date names that date. */
export function intervalLabel(start: string, end: string, day: string, timezone: string): string {
  const a = localPartsIn(Date.parse(start), timezone), b = localPartsIn(Date.parse(end), timezone);
  const at = (part: { date: string; time: string }) => part.date === day ? part.time : `${formatDate(part.date)} ${part.time}`;
  return `${at(a)}〜${at(b)}`;
}
export function itemTimeLabel(item: TimelineItem, timezone: string): string {
  const time = item.time;
  switch (time.kind) {
    case "interval": return `${intervalLabel(time.start, time.end, item.day, timezone)}（${formatMinutes(time.minutes)}${time.timezone === timezone ? "" : `、記録は${time.timezone}`}）`;
    case "duration": return `時間だけ ${formatMinutes(time.duration_minutes)}（時刻なし）`;
    case "unknown": return "時間不明";
    case "date": return occupiesNoTime(item.occupancy) ? "日付だけ" : time.estimated_minutes === null ? "日付だけ（見積なし）" : `日付だけ（見積 ${formatMinutes(time.estimated_minutes)}）`;
  }
}
const itemTitle = (item: TimelineItem) => item.title ?? (item.activity_kind === "bed_interval" ? "就床区間" : "（内容なし）");

function Items({ items, state, returnTo, label, testId, level }: { items: TimelineItem[]; state: ViewState; returnTo: string; label: string; testId: string; level: 3 | 4 }) {
  if (!items.length) return null;
  const Heading = level === 3 ? "h3" : "h4";
  return (
    <div className="lp2-group" data-testid={testId}>
      <Heading>{label}</Heading>
      <ul className="lp2-list">
        {items.map(item => (
          <li key={`${item.type}-${item.id}`} className={item.status === "active" ? undefined : "lp2-cancelled"}>
            <Link href={detailHref(item.type, item.id, state, returnTo)}>{itemTitle(item)}</Link>
            <span className="lp2-muted"> {itemTimeLabel(item, state.tz)}・{domainText(item.domains)}</span>
            {item.status !== "active" && <> <StatusBadge status={item.status} /></>}
            <UnconfirmedBadge record={item} />
            <ProtectedOverlapMark item={item} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Items grouped by display day. Within a day, reserved plan intervals, date-only plans, work
 * backgrounds, protected slots and actual records are separate lists so a plan is never read as an
 * actual and a plan that occupies no time never as reserved time.
 */
export function TimelineDays({ items, state, returnTo, headingLevel = 3 }: { items: TimelineItem[]; state: ViewState; returnTo: string; headingLevel?: 2 | 3 }) {
  const days = [...new Set(items.map(item => item.day))];
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const level = headingLevel === 2 ? 3 : 4;
  return (
    <div className="lp2-stack">
      {days.map(day => {
        const of = items.filter(item => item.day === day);
        return (
          <section key={day} className="lp2-day" aria-label={formatDate(day)}>
            <Heading>{formatDate(day)}</Heading>
            <Items level={level} items={of.filter(item => item.type === "schedule" && !occupiesNoTime(item.occupancy) && item.time.kind === "interval")} state={state} returnTo={returnTo} label="予約した時間帯（予定）" testId={`plans-interval-${day}`} />
            <Items level={level} items={of.filter(item => item.type === "schedule" && !occupiesNoTime(item.occupancy) && item.time.kind === "date")} state={state} returnTo={returnTo} label="日付の予定（見積）" testId={`plans-date-${day}`} />
            <Items level={level} items={of.filter(item => item.type === "schedule" && item.occupancy === "background")} state={state} returnTo={returnTo} label={occupancyLabels.background} testId={`plans-background-${day}`} />
            <Items level={level} items={of.filter(item => item.type === "schedule" && item.occupancy === "protected")} state={state} returnTo={returnTo} label={occupancyLabels.protected} testId={`plans-protected-${day}`} />
            <Items level={level} items={of.filter(item => item.type === "activity")} state={state} returnTo={returnTo} label="記録（実績）" testId={`actuals-${day}`} />
          </section>
        );
      })}
    </div>
  );
}
