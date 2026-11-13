"use client";

import { useState, type FormEvent } from "react";
import type { CommandResult, LinkedActual, ScheduleView } from "./api";
import { BackLink, Exclusions, LoadState, Missing, MovedOn, RefreshProblem, sameRefs, StatusBadge, UnconfirmedBadge } from "./detail";
import { describeTime, diffRows, entryDraftFromTime, entryProtectedOverlapUrl, parseMinutes, protectedOverlapUrlOf, recordFromPlanPayload, scheduleCancelPayload, scheduleCorrectPayload, type Content, type RecordEntryDraft } from "./drafts";
import { CommandStatus, DiffTable, Field, Notices } from "./fields";
import { useCommand, useLoad, useView } from "./hooks";
import { ProtectedOverlapList, ProtectedOverlapNotice } from "./ProtectedOverlap";
import { planOccupancyLabel, certaintyLabel, certaintyName, detailHref, domainText, formatDate, formatMinutes, hrefWith, inclusionOf, inclusionText, isUuid, safeReturn, type ViewState } from "./model";
import { routineHref } from "./planning/planning";
import { RecordForm } from "./RecordForm";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "./Shell";
import { splitZoned } from "./zoned";

type Step = "view" | "as-planned" | "changed" | "correct" | "confirm" | "cancel";
const shownActuals = 20;

/** /records/schedule/[id]: one plan, its actuals as a separate series, and recording from it. */
export function ScheduleDetailView({ id }: { id: string }) {
  const { state, notices, params } = useView();
  // Related records carry this same validated list, so 一覧に戻る leads back to where the person started.
  const back = safeReturn(params.get("return")) ?? hrefWith("/manage/calendar", state);
  const valid = isUuid(id);
  const { current, problem, reload } = useLoad<ScheduleView>(valid ? `/api/lp2/schedules?id=${id}` : null);
  if (!valid) return <Missing noun="予定" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="予定" onReload={reload} />
      <LoadState outcome={current} noun="予定" back={back} onReload={reload}>
        {view => <ScheduleBody key={view.schedule.id} view={view} reload={reload} state={state} back={back} />}
      </LoadState>
    </div>
  );
}

/** What "as planned" records, derived the same way as activity.record_from_schedule. */
function asPlannedTime(view: ScheduleView): string {
  const time = view.schedule.time;
  if (time.kind === "interval") return `${describeTime(time)}の時間帯`;
  return time.estimated_minutes === null ? `${formatDate(time.local_date)} 時間不明（見積がないため）` : `${formatDate(time.local_date)} 時間だけ ${formatMinutes(time.estimated_minutes)}（時刻なし）`;
}
const planDate = (view: ScheduleView) => view.schedule.time.kind === "date" ? view.schedule.time.local_date : splitZoned(view.schedule.time.start).date;

function ScheduleBody({ view, reload, state, back }: { view: ScheduleView; reload(): void; state: ViewState; back: string }) {
  const plan = view.schedule, actual = view.actual;
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  // What an open action started from. Its refs are sent and its values shown, so a refetch
  // (after login or a conflict) never silently turns an old action into one against newer data.
  const [base, setBase] = useState<ScheduleView | null>(null);
  const [minutes, setMinutes] = useState("");
  const [minutesError, setMinutesError] = useState("");
  const [proposed, setProposed] = useState<Content | null>(null);
  const [created, setCreated] = useState<{ id: string; text: string } | null>(null);
  const [message, setMessage] = useState("");
  const shown = base ?? view, target = shown.schedule;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  // Another operation's change only once nothing of this page is pending (see MovedOn).
  const moved = drifted && !command.locked;
  // A typed changed duration is unsaved until it is recorded or discarded.
  const typedMinutes = step === "changed" && minutes.trim() !== "";
  useUnsaved(typedMinutes);
  const open = (next: Step) => { command.reset(); setMessage(""); setCreated(null); setMinutes(""); setMinutesError(""); setProposed(null); setBase(view); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setProposed(null); setMinutes(""); setMinutesError(""); };
  const recorded = (text: string) => (result: CommandResult) => { close(); setCreated({ id: result.activity_id!, text }); reload(); };
  const recordAsPlanned = () => {
    if (!base) return;
    void command.send("activity.record_from_schedule", key => recordFromPlanPayload(key, base.refs[0]), recorded("予定どおりの実績を記録しました。"));
  };
  const recordChanged = (event: FormEvent) => {
    event.preventDefault();
    if (!base || moved || command.locked) return;
    const value = parseMinutes(minutes);
    if (value === null) { setMinutesError("実際の時間を1〜1440の分数で入力してください。"); return; }
    setMinutesError("");
    void command.send("activity.record_from_schedule", key => recordFromPlanPayload(key, base.refs[0], value), recorded(`${formatMinutes(value)}の実績を記録しました。`));
  };
  const rows = proposed ? diffRows(target, proposed) : [];
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    void command.send("schedule.correct", key => scheduleCorrectPayload(key, proposed, target.id, base.refs), () => { close(); setMessage("予定を訂正しました。記録済みの実績は変わりません。"); reload(); });
  };
  const confirmCancel = () => {
    if (!base) return;
    void command.send("schedule.cancel", key => scheduleCancelPayload(key, target.id, base.refs), () => { close(); setMessage("予定を取消しました。記録済みの実績は残っています。"); reload(); });
  };
  const rebase = () => { command.reset(); setBase(view); };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="予定" phase={command.phase} onRebase={rebase} />;
  const initial: RecordEntryDraft = { title: target.title, time: entryDraftFromTime(target.time, state.tz), domains: target.domains };
  const active = plan.status === "active";
  // A work background or protected slot reserves no time and is never the source of an actual (#97).
  const background = plan.occupancy !== "reserved";
  const kindLabel = planOccupancyLabel(plan.occupancy) ?? "";
  // Only a reserved plan is checked against protected slots; a date has no time window.
  const reserved = target.occupancy === "reserved";
  const unconfirmed = inclusionOf(plan) === "not_user_confirmed";
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-plan-title">
        <p className="lp2-kicker">{background ? `予定・${kindLabel}` : "予定"}</p>
        <h1 id="lp2-plan-title">{plan.title} <StatusBadge status={plan.status} /> <UnconfirmedBadge record={plan} /></h1>
        {message && <p role="status" className="lp2-notice lp2-success">{message}</p>}
        {created && (
          <div role="status" className="lp2-notice lp2-success">
            <p>{created.text}予定は完了扱いにしていません。</p>
            <p><Link href={detailHref("activity", created.id, state, back)}>記録した実績を開く</Link></p>
          </div>
        )}
        <dl className="lp2-facts">
          <div><dt>{plan.time.kind === "date" ? "予定日" : background ? "時間帯（時間を予約しません）" : "予約した時間帯"}</dt><dd data-testid="plan-time">{describeTime(plan.time)}</dd></div>
          <div><dt>予定の時間</dt><dd data-testid="plan-minutes">{background ? kindLabel : plan.planned_minutes === null ? "見積なし" : formatMinutes(plan.planned_minutes)}</dd></div>
          <div><dt>領域</dt><dd>{domainText(plan.domains)}</dd></div>
          <div><dt>状態</dt><dd data-testid="plan-status">{inclusionText(plan, "plan")}</dd></div>
          <div><dt>記録の確かさ</dt><dd data-testid="plan-certainty">{certaintyLabel(plan.certainty)}</dd></div>
          {plan.routine && <div><dt>繰返し</dt><dd data-testid="plan-routine"><Link href={routineHref(plan.routine.ref.id, state.tz, back)}>繰返しの{formatDate(plan.routine.occurrence_on)}の回</Link>（個別に直すと、繰返しを変えてもこの回は作り直しません）</dd></div>}
        </dl>
        {unconfirmed && <p className="lp2-notice lp2-warn" data-testid="plan-unconfirmed">この予定は本人の確認がないため、予定の集計に含めていません。「記録の確かさ」は予定という記録そのものについてで、予定の見積（分）とは別です。</p>}
        {background && <p className="lp2-notice" data-testid="plan-background">{kindLabel}。時間を占有しない枠なので、予定の集計に含めず、この予定から実績は記録しません。</p>}
        {view.protected_overlaps.length > 0 && <ProtectedOverlapList overlaps={view.protected_overlaps} hrefOf={slot => detailHref("schedule", slot, state, back)} testId="plan-protected-overlaps" saving="予定はそのまま有効です。" />}
        {active && step === "view" && (
          <div className="lp2-actions">
            {!background && <>
              <button type="button" className="lp2-button lp2-primary" onClick={() => open("as-planned")}>予定どおり記録</button>
              <button type="button" className="lp2-button" onClick={() => open("changed")}>時間を変えて記録</button>
            </>}
            <button type="button" className="lp2-button lp2-quiet" onClick={() => open("correct")}>予定を訂正</button>
            <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("cancel")}>予定を取消</button>
          </div>
        )}
      </article>

      {step === "as-planned" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-as-planned">
          <h2 id="lp2-as-planned">予定どおり記録しますか？</h2>
          {movedOn}
          <dl className="lp2-facts">
            <div><dt>内容</dt><dd>{target.title}</dd></div>
            <div><dt>時間</dt><dd>{asPlannedTime(shown)}</dd></div>
            <div><dt>領域</dt><dd>{domainText(target.domains)}</dd></div>
          </dl>
          <p className="lp2-muted">実績を1件作り、この予定に関連付けます。予定はそのまま残ります。</p>
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-primary" onClick={recordAsPlanned} disabled={command.locked || moved}>記録する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      {step === "changed" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-changed">
          <h2 id="lp2-changed">時間を変えて記録</h2>
          {movedOn}
          <form className="lp2-stack" onSubmit={recordChanged} noValidate>
            <Field id="actual-minutes" label="実際にかかった時間（分）" hint={`内容と領域は予定のまま、${formatDate(planDate(shown))}の時刻なしの記録になります。予定は${target.planned_minutes === null ? "見積なし" : formatMinutes(target.planned_minutes)}のまま残ります。`} error={minutesError}>
              <input id="actual-minutes" type="number" inputMode="numeric" min={1} max={1440} step={1} required autoFocus value={minutes} disabled={command.locked}
                onChange={event => setMinutes(event.target.value)} aria-invalid={!!minutesError} aria-describedby={`actual-minutes-hint${minutesError ? " actual-minutes-error" : ""}`} />
            </Field>
            {status}
            <div className="lp2-actions">
              <button type="submit" className="lp2-button lp2-primary" disabled={command.locked || moved}>記録する</button>
              <button type="button" className="lp2-button" onClick={() => { if (confirmDiscard(typedMinutes)) close(); }} disabled={command.locked}>やめる</button>
            </div>
          </form>
        </section>
      )}

      {(step === "correct" || step === "confirm") && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-plan-correct">
          <h2 id="lp2-plan-correct">予定を訂正</h2>
          <p className="lp2-muted">この予定を書き換えます。記録済みの実績は変わりません。{inclusionOf(target) === "not_user_confirmed" ? `記録の確かさ（${certaintyName(target.certainty)}）も変わらず、予定の集計には含めないままです。` : ""}</p>
          {movedOn}
          <div hidden={step === "confirm"}>
            <RecordForm id="plan-correct" initial={initial} variant="plan" titleLabel="予定の内容" submitLabel="変更内容を確認" locked={command.locked} noEstimate={background}
              timeNotice={reserved ? time => <ProtectedOverlapNotice url={entryProtectedOverlapUrl(time, { variant: "plan" }, target.id)} testId="plan-correct-protected-overlap" /> : undefined}
              onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {reserved && <ProtectedOverlapNotice url={protectedOverlapUrlOf(proposed.time, target.id)} testId="plan-confirm-protected-overlap" />}
              {rows.some(row => row.changed) ? (
                <>
                  {status}
                  <div className="lp2-actions">
                    <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved}>この内容で訂正</button>
                    <button type="button" className="lp2-button" onClick={() => setStep("correct")} disabled={command.locked}>入力に戻る</button>
                  </div>
                </>
              ) : (
                <>
                  <p role="status">変更がありません。</p>
                  <div className="lp2-actions"><button type="button" className="lp2-button" onClick={() => setStep("correct")}>入力に戻る</button></div>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-plan-cancel">
          <h2 id="lp2-plan-cancel">この予定を取消しますか？</h2>
          {movedOn}
          <DiffTable caption="取消前と取消後" rows={[
            { label: "予定", before: `${target.title}／${describeTime(target.time)}`, after: `${target.title}／${describeTime(target.time)}`, changed: false },
            { label: "状態", before: inclusionText(target, "plan"), after: inclusionText({ ...target, status: "cancelled" }, "plan"), changed: true },
            { label: "関連する実績", before: `${actual.activities.length}件`, after: `${actual.activities.length}件（そのまま残ります）`, changed: false },
          ]} />
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved}>予定を取消す</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      <section className="lp2-card lp2-stack" aria-labelledby="lp2-plan-actuals">
        <h2 id="lp2-plan-actuals">この予定の実績</h2>
        <p className="lp2-muted">{background ? "勤務の背景・保護枠の予定は時間を予約せず、この予定から実績は記録しません。" : "実績は予定とは別の記録です。予定との差や達成率は出しません。"}</p>
        {actual.recorded_count === 0 && !actual.activities.length ? <p data-testid="plan-actual-empty">{background ? "この予定に関連する実績はありません。" : "実績の記録はまだありません。"}</p> : (
          <>
            <dl className="lp2-numbers">
              <div><dt>時刻のある実績</dt><dd data-testid="plan-actual-interval">{formatMinutes(actual.interval_union_minutes)}</dd></div>
              <div><dt>時間だけの実績</dt><dd data-testid="plan-actual-duration">{formatMinutes(actual.duration_only_minutes)}</dd></div>
              <div><dt>時間不明の実績</dt><dd data-testid="plan-actual-unknown">{actual.unknown_time_count}件</dd></div>
              <div><dt>集計に含めた実績</dt><dd data-testid="plan-actual-count">{actual.recorded_count}件</dd></div>
            </dl>
            <p className="lp2-hint">時刻のある実績と時間だけの実績は、重なりが分からないため合計しません。</p>
            <Exclusions excluded={actual.excluded} noun="実績" testId="plan-actual-excluded" />
            <ul className="lp2-list">
              {actual.activities.slice(0, shownActuals).map(item => <li key={item.id}><LinkedActivity activity={item} href={detailHref("activity", item.id, state, back)} /></li>)}
            </ul>
            {actual.activities.length > shownActuals && <p className="lp2-muted">ほか{actual.activities.length - shownActuals}件</p>}
          </>
        )}
      </section>
    </>
  );
}

/** A linked actual's preview straight from the plan read, so it always matches the figures above it. */
function LinkedActivity({ activity, href }: { activity: LinkedActual; href: string }) {
  const title = activity.title ?? (activity.activity_kind === "bed_interval" ? "就床区間" : "（内容なし）");
  return (
    <span className="lp2-item">
      <Link href={href}>{title}</Link> <span className="lp2-muted">{describeTime(activity.time)}</span> <StatusBadge status={activity.status} /> <UnconfirmedBadge record={activity} />
    </span>
  );
}
