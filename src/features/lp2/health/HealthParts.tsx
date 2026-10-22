"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Exclusions, StatusBadge, UnconfirmedBadge } from "../detail";
import { Field } from "../fields";
import { addDays, dayCount, formatDate, formatMinutes, formatPeriod, hrefWith, isLocalDate, maximumRangeDays, statusLabels, statuses, todayIn, type Status, type ViewState } from "../model";
import { GuardedLink as Link, useShell } from "../Shell";
import { isValidTimezone } from "../zoned";
import {
  bedMinutesText, measuredText, measurementHref, methodLabel, metricLabels, qualityText, sleepHref, sleepMinutesText, sleepPath, unrecorded, valueText,
  type MeasurementPage, type MeasurementView, type SleepSummary, type SleepView,
} from "./healthModel";
import "./health.css";

/**
 * Period, zone and status of the sleep page. Period steps are links; applying the form pushes a new
 * URL after the shell accepted leaving, so reload and Back/Forward restore exactly these conditions.
 * now is the shown page's clock (useView), so "直近7日" and "今月" end on the page's own today.
 */
export function HealthFilters({ state, now }: { state: ViewState; now: Date }) {
  const router = useRouter();
  const { confirmLeave } = useShell();
  const [draft, setDraft] = useState(state);
  const [error, setError] = useState("");
  const apply = (event: FormEvent) => {
    event.preventDefault();
    if (!isLocalDate(draft.from) || !isLocalDate(draft.to)) { setError("開始日と終了日を入力してください。"); return; }
    if (draft.from > draft.to) { setError("終了日は開始日以降にしてください。"); return; }
    if (dayCount(draft.from, draft.to) > maximumRangeDays) { setError(`期間は${maximumRangeDays}日以内にしてください。`); return; }
    if (!isValidTimezone(draft.tz)) { setError("タイムゾーンをAsia/Tokyoのような地域名で入力してください。"); return; }
    setError("");
    if (confirmLeave()) router.push(hrefWith(sleepPath, draft));
  };
  const length = dayCount(state.from, state.to);
  const shifted = (days: number) => hrefWith(sleepPath, { ...state, from: addDays(state.from, days), to: addDays(state.to, days) });
  const today = todayIn(state.tz, now);
  const step = length === 1 ? "日" : `${length}日`;
  return (
    <section className="lp2-card lp2-filters" aria-label="表示する条件">
      <div className="lp2-actions lp2-period-nav">
        <Link className="lp2-button" href={shifted(-length)}>← 前の{step}</Link>
        <Link className="lp2-button" href={hrefWith(sleepPath, { ...state, from: addDays(today, -6), to: today })}>直近7日</Link>
        <Link className="lp2-button" href={hrefWith(sleepPath, { ...state, from: `${today.slice(0, 8)}01`, to: today })}>今月</Link>
        <Link className="lp2-button" href={shifted(length)}>次の{step} →</Link>
      </div>
      <p data-testid="view-conditions">{formatPeriod(state.from, state.to)}・{state.tz}・{statusLabels[state.status]}</p>
      <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={apply} noValidate>
          <div className="lp2-row">
            <Field id="filter-from" label="開始日"><input id="filter-from" type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></Field>
            <Field id="filter-to" label="終了日"><input id="filter-to" type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></Field>
          </div>
          <Field id="filter-tz" label="タイムゾーン" hint="睡眠の日付と測った日は、記録したときの日付のまま固定です。タイムゾーンを変えても別の日へ振り分け直されることはなく、「直近7日」「今月」などの基準の日付だけが変わります。">
            <input id="filter-tz" type="text" spellCheck={false} autoComplete="off" value={draft.tz} onChange={event => setDraft({ ...draft, tz: event.target.value.trim() })} aria-describedby="filter-tz-hint" />
          </Field>
          <Field id="filter-status" label="記録の状態">
            <select id="filter-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Status })}>
              {statuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}
            </select>
          </Field>
          {error && <p role="alert" className="lp2-error">{error}</p>}
          <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
        </form>
      </details>
    </section>
  );
}

/**
 * The canonical sleep summary of every matching record (not only the page shown). Actual sleep and
 * bed time are separate figures; a total with nothing known says so instead of showing zero.
 */
export function SleepSummaryCard({ summary, period }: { summary: SleepSummary; period: { from: string; to: string } }) {
  const knownSleep = summary.recorded_count - summary.sleep_minutes_unknown_count;
  const knownBed = summary.recorded_count - summary.bed_missing_or_excluded_count;
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="sleep-summary-title" data-testid="sleep-summary">
      <h2 id="sleep-summary-title">睡眠のまとめ<span className="lp2-health-period">{formatPeriod(period.from, period.to)}</span></h2>
      <dl className="lp2-numbers lp2-health-compare">
        <div className="lp2-health-sleep">
          <dt>実際に眠った時間（合計）</dt>
          <dd data-testid="sleep-total">{knownSleep > 0 ? formatMinutes(summary.sleep_minutes_known) : unrecorded}</dd>
          <dd className="lp2-health-hint" data-testid="sleep-total-note">{knownSleep}件の合計{summary.sleep_minutes_unknown_count > 0 ? `・眠った時間が未記録の${summary.sleep_minutes_unknown_count}件は含めていません` : ""}</dd>
        </div>
        <div className="lp2-health-bedtime">
          <dt>布団にいた時間（合計）</dt>
          <dd data-testid="bed-total">{knownBed > 0 ? formatMinutes(summary.bed_interval_union_minutes) : unrecorded}</dd>
          <dd className="lp2-health-hint" data-testid="bed-total-note">重なる時間帯は一度だけ数えます{summary.bed_missing_or_excluded_count > 0 ? `・布団にいた時間帯がない、または数えていない${summary.bed_missing_or_excluded_count}件があります` : ""}</dd>
        </div>
        <div>
          <dt>記録した睡眠</dt>
          <dd data-testid="sleep-count">{summary.recorded_count}件</dd>
          <dd className="lp2-health-hint" data-testid="quality-counts">睡眠の質: 記録あり{summary.quality_known_count}件・未記録{summary.quality_unknown_count}件</dd>
        </div>
      </dl>
      <Exclusions excluded={summary.excluded} noun="睡眠の記録" testId="sleep-excluded" />
      <p className="lp2-hint">布団にいた時間（就床区間）と実際に眠った時間は、別々に記録して別々に合計します。</p>
    </section>
  );
}

/** How much of a list is shown, so a continued list is never read as complete. */
export function ShownCount({ shown, total, testId }: { shown: number; total: number; testId: string }) {
  return <p className="lp2-hint" data-testid={testId}>{shown < total ? `全${total}件のうち${shown}件を表示しています。` : `${total}件`}</p>;
}

/** One night in the history: actual sleep, bed time and quality side by side, opening its source record. */
export function SleepRow({ view, state, returnTo }: { view: SleepView; state: ViewState; returnTo: string }) {
  const sleep = view.sleep;
  return (
    <li data-testid="sleep-row" data-sleep-id={sleep.id} className={sleep.status === "active" ? undefined : "lp2-health-off"}>
      <p className="lp2-health-row-head">
        <Link href={sleepHref(sleep.id, state, returnTo)}>{formatDate(sleep.sleep_date)}の睡眠</Link>
        {sleep.status !== "active" && <StatusBadge status={sleep.status} />}
        <UnconfirmedBadge record={sleep} />
      </p>
      <dl className="lp2-health-figures">
        <div><dt>眠った時間</dt><dd data-testid="row-sleep-minutes" className={sleep.sleep_minutes === null ? "lp2-health-unknown" : undefined}>{sleepMinutesText(sleep.sleep_minutes)}</dd></div>
        <div><dt>布団にいた時間</dt><dd data-testid="row-bed-minutes" className={view.bed ? undefined : "lp2-health-unknown"}>{bedMinutesText(view)}</dd></div>
        <div><dt>睡眠の質</dt><dd data-testid="row-quality" className={sleep.quality === null ? "lp2-health-unknown" : undefined}>{qualityText(sleep.quality)}</dd></div>
      </dl>
      {sleep.note && <p className="lp2-meta lp2-health-note">メモ: {sleep.note}</p>}
    </li>
  );
}

export function MeasurementRow({ view, state, returnTo }: { view: MeasurementView; state: ViewState; returnTo: string }) {
  const record = view.measurement;
  return (
    <li data-testid="measurement-row" data-measurement-id={record.id} className={record.status === "active" ? undefined : "lp2-health-off"}>
      <p className="lp2-health-row-head">
        <Link href={measurementHref(record.id, state, returnTo)}>{metricLabels[record.metric] ?? "計測"}</Link>
        <strong className="lp2-health-reading" data-testid="row-value">{valueText(record.value, record.unit)}</strong>
        {record.status !== "active" && <StatusBadge status={record.status} />}
        <UnconfirmedBadge record={record} />
        {record.method !== "manual" && <span className="lp2-badge">{methodLabel(record.method)}</span>}
      </p>
      <p className="lp2-meta">{measuredText(record)}{record.note ? `・メモ: ${record.note}` : ""}</p>
    </li>
  );
}

export function MeasurementSummaryLine({ page }: { page: MeasurementPage }) {
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p data-testid="measurement-count"><strong>この期間に数えた計測: {page.summary.recorded_count}件</strong></p>
      <Exclusions excluded={page.summary.excluded} noun="計測" testId="measurement-excluded" />
    </div>
  );
}
