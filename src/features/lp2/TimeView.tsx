"use client";

import type { TimeSummary, Totals } from "./api";
import { Exclusions, LoadState } from "./detail";
import { Notices } from "./fields";
import { FilterBar } from "./FilterBar";
import { HeadingHelp } from "./HeadingHelp";
import { useLoad, useView } from "./hooks";
import { coverageLines, domainLabels, domains, formatDate, formatMinutes, formatPeriod, hrefWith, viewQuery, type Domain, type ViewState } from "./model";

export const summaryUrl = (state: ViewState) => {
  const params = new URLSearchParams({ from: state.from, to: state.to, tz: state.tz });
  if (state.domains.length) params.set("domains", state.domains.join(","));
  return `/api/lp2/time-summary?${params}`;
};

/**
 * Actual figures as the canonical summary returns them: the interval union, duration-only
 * minutes and unknown-time counts stay separate and are never added into one total.
 */
export function ActualNumbers({ totals, compact = false }: { totals: Totals; compact?: boolean }) {
  return (
    <dl className="lp2-numbers">
      <div><dt>時刻のある記録</dt><dd data-testid="actual-interval">{formatMinutes(totals.interval_union_minutes)}</dd>{!compact && <dd className="lp2-hint">重なった時間は1回だけ数えます。</dd>}</div>
      <div><dt>時間だけの記録</dt><dd data-testid="actual-duration">{formatMinutes(totals.duration_only_minutes)}</dd>{!compact && <dd className="lp2-hint">時刻が分からないため、上と合計しません。</dd>}</div>
      <div><dt>時間不明の記録</dt><dd data-testid="actual-unknown">{totals.unknown_time_count}件</dd>{(!compact || totals.unknown_time_count > 0) && <dd className="lp2-hint" data-testid="actual-unknown-note">分数には数えません。</dd>}</div>
    </dl>
  );
}
export function PlanNumbers({ totals }: { totals: Totals }) {
  return (
    <dl className="lp2-numbers">
      <div><dt>予約した時間帯</dt><dd data-testid="plan-interval">{formatMinutes(totals.interval_union_minutes)}</dd></div>
      <div><dt>日付の予定の見積</dt><dd data-testid="plan-estimate">{formatMinutes(totals.duration_only_minutes)}</dd></div>
      <div><dt>見積のない予定</dt><dd data-testid="plan-unknown">{totals.unknown_time_count}件</dd></div>
    </dl>
  );
}
/** How the actual figures are counted, behind 実績's 「？」 on /manage/time and Home's period view (#230 B03). ActualNumbers'
 * own inline notes (non-compact, and 時間不明 whenever there is one) say the same in shorter words. */
export const actualDefinitions = ["時刻のある記録：重なった時間は1回だけ数えます。", "時間だけの記録：時刻が分からないため、時刻のある記録と合計しません。", "時間不明の記録：件数だけを数え、分数には数えません。"];
const domainDefinition = "領域ごとの値は、領域ごとに数えます。複数の領域に関わる記録はそれぞれの領域に全量を数え、領域の違う記録どうしの重なりも領域ごとに数えるため、足しても全体にはなりません。";
/** Whether the Domain rows (with 未分類) add up to the overall figures; when they do not, the reason is shown inline. The
 * contract's domain_minutes_additive is always false, so this is a UI-only check of the figures on screen (UX-05). */
function domainsAddUp(totals: Totals): boolean {
  const sum = (values: Partial<Record<Domain, number>>, rest: number) => Object.values(values).reduce<number>((total, value) => total + (value ?? 0), rest);
  return sum(totals.interval_domain_minutes, totals.interval_unclassified_minutes) === totals.interval_union_minutes
    && sum(totals.duration_only_domain_minutes, totals.duration_only_unclassified_minutes) === totals.duration_only_minutes
    && sum(totals.unknown_time_domain_counts, totals.unknown_time_unclassified_count) === totals.unknown_time_count;
}
const involved = (totals: Totals) => domains.filter(domain => totals.interval_domain_minutes[domain] !== undefined || totals.duration_only_domain_minutes[domain] !== undefined || totals.unknown_time_domain_counts[domain] !== undefined);

function DomainTable({ totals, caption, testPrefix }: { totals: Totals; caption: string; testPrefix: string }) {
  const rows: Domain[] = involved(totals);
  const unclassified = totals.interval_unclassified_minutes || totals.duration_only_unclassified_minutes || totals.unknown_time_unclassified_count;
  if (!rows.length && !unclassified) return null;
  return (
    <div className="lp2-table-wrap" tabIndex={0} role="region" aria-labelledby={`${testPrefix}-caption`}>
      <table className="lp2-table">
        <caption id={`${testPrefix}-caption`}>{caption}</caption>
        <thead><tr><th scope="col">領域</th><th scope="col">時刻のある記録</th><th scope="col">時間だけ</th><th scope="col">時間不明</th></tr></thead>
        <tbody>
          {rows.map(domain => (
            <tr key={domain} data-testid={`${testPrefix}-${domain}`}>
              <th scope="row">{domainLabels[domain]}</th>
              <td data-testid={`${testPrefix}-${domain}-interval`}>{formatMinutes(totals.interval_domain_minutes[domain] ?? 0)}</td>
              <td data-testid={`${testPrefix}-${domain}-duration`}>{formatMinutes(totals.duration_only_domain_minutes[domain] ?? 0)}</td>
              <td>{totals.unknown_time_domain_counts[domain] ?? 0}件</td>
            </tr>
          ))}
          {!!unclassified && (
            <tr><th scope="row">未分類</th><td>{formatMinutes(totals.interval_unclassified_minutes)}</td><td>{formatMinutes(totals.duration_only_unclassified_minutes)}</td><td>{totals.unknown_time_unclassified_count}件</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function Coverage({ summary }: { summary: TimeSummary }) {
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="lp2-coverage">
      <h2 id="lp2-coverage">記録の範囲</h2>
      {summary.coverage.length ? (
        <ul className="lp2-list">{coverageLines(summary.coverage).map((line, index) => <li key={`${summary.coverage[index].connection_id}-${summary.coverage[index].from_date}`}>{line}</li>)}</ul>
      ) : <p data-testid="coverage-none">{coverageLines([])[0]}</p>}
      <p data-testid="completeness">全体の取得範囲は不明です。記録がない時間は「記録されていない」だけで、何もしなかったという意味ではありません。</p>
    </section>
  );
}

/** /manage/time: plan and actual time across Domains from the canonical time-summary Query. */
export function TimeView() {
  const { state, notices } = useView();
  const here = hrefWith("/manage/time", state);
  const { outcome, reload } = useLoad<TimeSummary>(summaryUrl(state));
  return (
    <div className="lp2-stack">
      <h1>時間</h1>
      <Notices notices={notices} />
      <FilterBar key={viewQuery(state)} path="/manage/time" state={state} />
      <LoadState outcome={outcome} noun="時間の集計" back={here} onReload={reload}>
        {summary => (
          <>
            <section className="lp2-card lp2-stack" aria-labelledby="lp2-actual">
              <HeadingHelp id="lp2-actual" title="実績" name="実績" testId="actual-help">
                <ul className="lp2-list">{actualDefinitions.map(line => <li key={line}>{line}</li>)}</ul>
                <p>{domainDefinition}</p>
              </HeadingHelp>
              <p className="lp2-muted">{formatPeriod(summary.period.from, summary.period.to)}・{summary.period.timezone}・集計に含めた記録 {summary.totals.recorded_count}件（有効で本人が確認したもの）</p>
              <ActualNumbers totals={summary.totals} compact />
              {summary.totals.bed_interval_minutes > 0 && (
                <p data-testid="actual-bed">就床区間 {formatMinutes(summary.totals.bed_interval_minutes)}（横になっていた区間です。睡眠量ではありません）</p>
              )}
              <DomainTable totals={summary.totals} caption="領域ごとの関わり（実績）" testPrefix="actual-domain" />
              {!domainsAddUp(summary.totals) && <p className="lp2-hint" data-testid="domain-note">{domainDefinition}</p>}
              {summary.overlaps.length > 0 && <p className="lp2-notice">時間が重なっている記録が{summary.overlaps.length}組あります。重なりは全体では1回だけ数えています（まだ照合していません）。</p>}
              <Exclusions excluded={summary.excluded} noun="記録" testId="actual-excluded" />
            </section>
            <section className="lp2-card lp2-stack" aria-labelledby="lp2-plan">
              <HeadingHelp id="lp2-plan" title="予定" name="予定" testId="plan-help">
                <p>予定は実績とは別に数えます。予定と実績は足し引きしません。差や達成率は出しません。</p>
                <p>{domainDefinition}</p>
              </HeadingHelp>
              <PlanNumbers totals={summary.plan.totals} />
              <DomainTable totals={summary.plan.totals} caption="領域ごとの関わり（予定）" testPrefix="plan-domain" />
              {!domainsAddUp(summary.plan.totals) && <p className="lp2-hint" data-testid="plan-domain-note">{domainDefinition}</p>}
              <Exclusions excluded={summary.plan.excluded} noun="予定" testId="plan-excluded" />
            </section>
            {summary.days.length > 1 && (
              <section className="lp2-card lp2-stack" aria-labelledby="lp2-days">
                <h2 id="lp2-days">日ごと</h2>
                <div className="lp2-table-wrap" tabIndex={0} role="region" aria-labelledby="lp2-days-caption">
                  <table className="lp2-table">
                    <caption id="lp2-days-caption" className="lp2-visually-hidden">日ごとの実績と予定</caption>
                    <thead><tr><th scope="col">日付</th><th scope="col">実績・時刻あり</th><th scope="col">実績・時間だけ</th><th scope="col">実績・時間不明</th><th scope="col">予定・時間帯</th><th scope="col">予定・見積</th></tr></thead>
                    <tbody>
                      {summary.days.map((day, index) => (
                        <tr key={day.date}>
                          <th scope="row">{formatDate(day.date)}</th>
                          <td>{formatMinutes(day.interval_union_minutes)}</td><td>{formatMinutes(day.duration_only_minutes)}</td><td>{day.unknown_time_count}件</td>
                          <td>{formatMinutes(summary.plan.days[index]?.interval_union_minutes ?? 0)}</td><td>{formatMinutes(summary.plan.days[index]?.duration_only_minutes ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
            <Coverage summary={summary} />
          </>
        )}
      </LoadState>
    </div>
  );
}
