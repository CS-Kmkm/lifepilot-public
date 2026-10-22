"use client";

import { useMemo, useState, type ReactNode } from "react";
import { LoadState, RefreshProblem } from "../detail";
import { CommandStatus, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { todayIn, viewIdentity, viewQuery, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { MeasurementForm, SleepForm } from "./HealthForms";
import {
  emptyMeasurementDraft, emptySleepDraft, healthState, keepsBed, measurementCreatePayload, measurementHref, measurementIdentity, measurementListUrl, metricLabels, metrics,
  resultId, sleepCreatePayload, sleepHomeHref, sleepHref, sleepIdentity, sleepListUrl, sleepPath,
  type HealthMetric, type MeasurementContent, type MeasurementPage, type SleepEntry, type SleepPage,
} from "./healthModel";
import { HealthFilters, MeasurementRow, MeasurementSummaryLine, ShownCount, SleepRow, SleepSummaryCard } from "./HealthParts";
import { useHealthPages } from "./useHealthPages";
import "./health.css";

type Mode = "sleep" | "measurement";

/**
 * /domains/sleep: record a night's sleep or a measurement, and read the period's canonical sleep
 * summary and both histories. Every figure is read back from the health Queries; nothing is summed here.
 */
export function SleepWorkspace() {
  const { state: raw, notices, params, now } = useView();
  const state = healthState(raw);
  const here = sleepHomeHref(state);
  // One entry panel per shown view: a late answer of a left form never acts on another one.
  const identity = useMemo(() => viewIdentity(new URL(`${sleepPath}?${params}`, "http://lp2.invalid"), now), [params, now]);
  const [metric, setMetric] = useState<HealthMetric | null>(null);
  const sleep = useLoad<SleepPage>(sleepListUrl(state));
  const measurements = useLoad<MeasurementPage>(measurementListUrl(state, metric));
  const refresh = () => { sleep.reload(); measurements.reload(); };
  const loading = sleep.outcome === null || measurements.outcome === null;
  return (
    <div className="lp2-stack lp2-stack-loose lp2-health">
      <header className="lp2-page-head lp2-page-head-compact">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">睡眠の領域</p>
          <h1 className="lp2-display">睡眠・体調</h1>
          <p className="lp2-lede">眠った時間と布団にいた時間、体重や体温などの計測を、日ごとに記録して振り返ります。</p>
        </div>
        <div className="lp2-actions lp2-head-actions">
          <button type="button" className="lp2-button lp2-quiet" onClick={refresh} disabled={loading}>{loading ? "読み込んでいます…" : "最新の内容に更新"}</button>
        </div>
      </header>
      <Notices notices={notices} />
      <HealthFilters key={viewQuery(state)} state={state} now={now} />
      <div className="lp2-health-grid">
        <EntryPanel key={identity} state={state} now={now} here={here} onSaved={refresh} />

        <div className="lp2-stack lp2-health-sleep-area">
          <RefreshProblem problem={sleep.problem} noun="睡眠の記録" onReload={sleep.reload} />
          <LoadState outcome={sleep.current} noun="睡眠の記録" back={here} onReload={sleep.reload}>
            {page => (
              <>
                <SleepSummaryCard summary={page.summary} period={page.period} />
                <section className="lp2-card lp2-stack" aria-labelledby="sleep-history-title">
                  <h2 id="sleep-history-title">睡眠の履歴</h2>
                  <SleepHistory key={sleep.dataKey ?? viewQuery(state)} first={page} state={state} here={here} />
                </section>
              </>
            )}
          </LoadState>
        </div>

        <section className="lp2-card lp2-stack lp2-health-measure-area" aria-labelledby="measurement-history-title">
          <h2 id="measurement-history-title">体調・計測の履歴</h2>
          <fieldset className="lp2-fieldset lp2-health-metric-filter">
            <legend>表示する計測</legend>
            <div className="lp2-segmented">
              {([null, ...metrics] as (HealthMetric | null)[]).map(value => (
                <label key={value ?? "all"} htmlFor={`metric-filter-${value ?? "all"}`}>
                  <input id={`metric-filter-${value ?? "all"}`} type="radio" name="metric-filter" checked={metric === value} onChange={() => setMetric(value)} />
                  <span>{value ? metricLabels[value] : "すべて"}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <RefreshProblem problem={measurements.problem} noun="計測" onReload={measurements.reload} />
          <LoadState outcome={measurements.current} noun="計測" back={here} onReload={measurements.reload}>
            {page => (
              <>
                <MeasurementSummaryLine page={page} />
                <MeasurementHistory key={measurements.dataKey ?? `${viewQuery(state)}#${metric}`} first={page} state={state} metric={metric} here={here} />
              </>
            )}
          </LoadState>
        </section>
      </div>
    </div>
  );
}

function SleepHistory({ first, state, here }: { first: SleepPage; state: ViewState; here: string }) {
  const { items, cursor, busy, error, more } = useHealthPages(first, cursor => sleepListUrl(state, cursor), sleepIdentity);
  if (!items.length) return <p className="lp2-empty" data-testid="sleep-empty">この期間・条件の睡眠の記録はありません。「記録する」から残せます。</p>;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="sleep-history">
      <ul className="lp2-list lp2-health-list">{items.map(view => <SleepRow key={view.sleep.id} view={view} state={state} returnTo={here} />)}</ul>
      <ShownCount shown={items.length} total={first.total} testId="sleep-shown" />
      {error && <p role="alert" className="lp2-error">{error}</p>}
      {cursor && <div><button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button></div>}
    </div>
  );
}

function MeasurementHistory({ first, state, metric, here }: { first: MeasurementPage; state: ViewState; metric: HealthMetric | null; here: string }) {
  const { items, cursor, busy, error, more } = useHealthPages(first, cursor => measurementListUrl(state, metric, cursor), measurementIdentity);
  if (!items.length) return <p className="lp2-empty" data-testid="measurement-empty">この期間・条件の計測の記録はありません。</p>;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="measurement-history">
      <ul className="lp2-list lp2-health-list">{items.map(view => <MeasurementRow key={view.measurement.id} view={view} state={state} returnTo={here} />)}</ul>
      <ShownCount shown={items.length} total={first.total} testId="measurement-shown" />
      {error && <p role="alert" className="lp2-error">{error}</p>}
      {cursor && <div><button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button></div>}
    </div>
  );
}

/** Choose what to record. Both forms stay mounted, so switching never drops typed input. */
function EntryPanel({ state, now, here, onSaved }: { state: ViewState; now: Date; here: string; onSaved(): void }) {
  const [mode, setMode] = useState<Mode>("sleep");
  return (
    <section className="lp2-card lp2-stack lp2-health-entry" aria-labelledby="health-entry-title">
      <h2 id="health-entry-title">記録する</h2>
      <fieldset className="lp2-health-mode">
        <legend className="lp2-visually-hidden">記録するもの</legend>
        <div className="lp2-segmented">
          {([["sleep", "睡眠"], ["measurement", "体調・計測"]] as const).map(([value, label]) => (
            <label key={value} htmlFor={`entry-mode-${value}`}>
              <input id={`entry-mode-${value}`} type="radio" name="entry-mode" checked={mode === value} onChange={() => setMode(value)} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div hidden={mode !== "sleep"}><Repeatable>{next => <NewSleep state={state} now={now} here={here} onSaved={onSaved} onNext={next} />}</Repeatable></div>
      <div hidden={mode !== "measurement"}><Repeatable>{next => <NewMeasurement state={state} now={now} here={here} onSaved={onSaved} onNext={next} />}</Repeatable></div>
    </section>
  );
}

/** A saved entry stays locked until the person explicitly starts the next one: a new key is a new form and a new action. */
function Repeatable({ children }: { children(next: () => void): ReactNode }) {
  const [serial, setSerial] = useState(0);
  return <div key={serial}>{children(() => setSerial(value => value + 1))}</div>;
}

interface EntryProps { state: ViewState; now: Date; here: string; onSaved(): void; onNext(): void }

function NewSleep({ state, now, here, onSaved, onNext }: EntryProps) {
  const command = useCommand();
  const [savedId, setSavedId] = useState<string | null>(null);
  // Today under the shown page's clock is the default date, so passing midnight never resets typed input.
  const initial = useMemo(() => emptySleepDraft(todayIn(state.tz, now), state.tz), [state.tz, now]);
  const done = command.phase.kind === "done";
  const submit = (content: SleepEntry) => {
    // A create has no linked bed to keep: only an interval or null is ever sent.
    if (keepsBed(content)) return;
    void command.send("sleep.create", key => sleepCreatePayload(key, content), result => { setSavedId(resultId(result, "sleep_id")); onSaved(); });
  };
  return (
    <SleepForm id="sleep-new" initial={initial} submitLabel="睡眠を保存" locked={command.locked || done} saved={done} onSubmit={submit}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={
        <>
          <p>睡眠を記録しました。{savedId ? <Link href={sleepHref(savedId, state, here)}>記録を開く</Link> : "下の履歴から開けます。"}</p>
          <div><button type="button" className="lp2-button" onClick={onNext}>次の睡眠を入力</button></div>
        </>
      } />
    </SleepForm>
  );
}

function NewMeasurement({ state, now, here, onSaved, onNext }: EntryProps) {
  const command = useCommand();
  const [savedId, setSavedId] = useState<string | null>(null);
  const initial = useMemo(() => emptyMeasurementDraft(todayIn(state.tz, now), state.tz), [state.tz, now]);
  const done = command.phase.kind === "done";
  const submit = (content: MeasurementContent) => {
    void command.send("health.measurement.create", key => measurementCreatePayload(key, content), result => { setSavedId(resultId(result, "measurement_id")); onSaved(); });
  };
  return (
    <MeasurementForm id="measure-new" initial={initial} submitLabel="計測を保存" locked={command.locked || done} saved={done} onSubmit={submit}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={
        <>
          <p>計測を記録しました。{savedId ? <Link href={measurementHref(savedId, state, here)}>記録を開く</Link> : "下の履歴から開けます。"}</p>
          <div><button type="button" className="lp2-button" onClick={onNext}>次の計測を入力</button></div>
        </>
      } />
    </MeasurementForm>
  );
}
