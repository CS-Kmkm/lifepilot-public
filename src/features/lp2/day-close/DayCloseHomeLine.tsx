"use client";

import { useEffect, useState } from "react";
import type { DayCloseView } from "@/contracts/lp2-day-close";
import { useReportSettled } from "../detail";
import { useLoad } from "../hooks";
import { formatMinutes } from "../model";
import { Button, StatusBadge } from "../primitives";
import { GuardedLink as Link } from "../Shell";
import { categoryLabels, dayCloseHref, dayCloseUrl, timeLabel } from "./model";

/**
 * Home's day-close line (#216/#217) for one shown day: a one-line notice when days of the last 7 are still unclosed, and
 * the day's estimated actuals as a separate, unconfirmed series behind a toggle (off by default, so Home's density
 * stays). It reads the day-close Query only; a failed read shows nothing rather than a stand-in number. The toggle is a
 * toggle button with a constant label and aria-pressed, so its state is announced once and never contradicted (B05-B06-07).
 */
export function DayCloseHomeLine({ day, tz, refresh, onSettled }: { day: string; tz: string; refresh: number; onSettled?(settled: boolean): void }) {
  const { current, reload } = useLoad<DayCloseView>(dayCloseUrl(day, tz));
  // Home lays out what sits below this line once the read has answered, so a line that appears never pushes it down.
  useReportSettled(current !== null, onSettled);
  const [shown, setShown] = useState(false);
  useEffect(() => { if (refresh > 0) reload(); }, [refresh, reload]);
  if (current?.kind !== "ok") return null;
  const view = current.data, unclosed = view.unclosed.days, totals = view.estimated.totals;
  if (!unclosed.length && !totals.count) return null;
  // The oldest unclosed day first: past days are confirmed one day at a time, in order.
  const oldest = unclosed.at(-1)?.date;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="home-day-close">
      {oldest && <p className="lp2-hint" data-testid="home-unclosed"><Link href={dayCloseHref(view.timezone, oldest)}>締めていない日が{unclosed.length}日あります（直近{view.unclosed.window_days}日）。1日ずつ確かめて締める</Link></p>}
      {totals.count > 0 && (
        <p className="lp2-hint" data-testid="home-estimated">
          <StatusBadge tone="info">推定</StatusBadge> {totals.count}件{totals.minutes ? `・${formatMinutes(totals.minutes)}` : ""}（未確定。記録した時間には含めません）{" "}
          <Button size="sm" variant="quiet" aria-pressed={shown} onClick={() => setShown(value => !value)} data-testid="home-estimated-toggle">推定を表示</Button>{" "}
          {view.closable && <Link href={dayCloseHref(view.timezone, view.date)}>この日を締める</Link>}
        </p>
      )}
      {shown && totals.count > 0 && (
        <ul className="lp2-rows" data-testid="home-estimated-rows">
          {view.estimated.rows.map(row => <li key={row.key} className="lp2-row-item"><span className="lp2-row-main"><span className="lp2-row-title">{row.title}</span><span className="lp2-meta">推定・{categoryLabels[row.category]}・{timeLabel(row)}{row.minutes === null ? "" : `・${formatMinutes(row.minutes)}`}</span></span></li>)}
        </ul>
      )}
    </div>
  );
}
