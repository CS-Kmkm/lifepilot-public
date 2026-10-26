"use client";

import { useMemo, useState } from "react";
import { BackLink, Exclusions, LoadState, Missing, MovedOn, RefreshProblem, StatusBadge, UnconfirmedBadge } from "../detail";
import { describeTime, draftFromTime, type DiffRow, type TimeInput } from "../drafts";
import { CommandStatus, DiffTable, Notices } from "../fields";
import { CorrectionEvidence } from "../CorrectionEvidence";
import { useCommand, useLoad, useView } from "../hooks";
import { certaintyLabel, detailHref, domainText, formatMinutes, hrefWith, inclusionText, isUuid, safeReturn, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { localDateOf } from "../zoned";
import { EntryForm, type EntryDraft } from "./EntryForm";
import {
  actionRefsKey, activityIdOf, asPlannedTime, correctionRows, draftItems, entryCancelPayload, entryCorrectPayload, entryDate, entryHref, entryIdOf, entryUrl,
  contentItems, exerciseDomains, itemRows, menuHref, menuUrl, mergeUntouched, outcomeLabels, outcomePayload, outcomeText, plannedText, recordPayload, sessionTimeText, sourceText,
  timeInputOf, workspaceHref, type EntryContent, type ExerciseEntry, type ExerciseMenu, type ExerciseTime, type RecordChanges,
} from "./exerciseApi";
import { ActionMessage, FocusHeading, focusLater, ItemsList, OutcomeBadge } from "./parts";
import { RecordActualForm } from "./RecordActualForm";

type Step = "view" | "record" | "record-confirm" | "correct" | "correct-confirm" | "cancel" | "skip" | "reset";

/** /records/exercise/[id]: one exercise plan or session, its canonical time, item snapshot and actuals, and every action on it. */
export function ExerciseEntryView({ id }: { id: string }) {
  const { state: raw, notices, params, now } = useView();
  const state: ViewState = { ...raw, domains: [] };
  const back = safeReturn(params.get("return"), now) ?? workspaceHref(state);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<ExerciseEntry>(valid ? entryUrl(id) : null);
  if (!valid) return <Missing noun="運動の記録" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="運動の記録" onReload={reload} />
      <LoadState outcome={current} noun="運動の記録" back={back} onReload={reload}>
        {/* fresh: the shown entry answers the latest read, so its refs are current enough to start an action from. */}
        {entry => <EntryBody key={entry.id} entry={entry} fresh={outcome?.kind === "ok"} reload={reload} state={state} here={hrefWith(`/records/exercise/${entry.id}`, state)} />}
      </LoadState>
    </div>
  );
}

/** The time recording a plan stores with these changes: a re-entered time, one duration on the plan's day, or as planned. */
function recordedTime(plan: ExerciseEntry, changes: RecordChanges): TimeInput {
  if (changes.time) return changes.time;
  if (changes.duration_minutes !== undefined) return { kind: "duration", local_date: entryDate(plan.time), duration_minutes: changes.duration_minutes };
  return asPlannedTime(plan.time);
}
function recordRows(plan: ExerciseEntry, changes: RecordChanges): DiffRow[] {
  const note = changes.note !== undefined ? changes.note : plan.note;
  return [
    { label: "内容", before: plan.title ?? "（なし）", after: changes.title ?? plan.title ?? "（なし）", changed: changes.title !== undefined },
    { label: "時間", before: describeTime(plan.time), after: describeTime(recordedTime(plan, changes)), changed: changes.time !== undefined || changes.duration_minutes !== undefined },
    { label: "メモ", before: plan.note ?? "（なし）", after: note ?? "（なし）", changed: changes.note !== undefined },
    ...itemRows(plan.items, changes.items ?? plan.items),
  ];
}
const recordedMinutesText = (time: TimeInput) => time.kind === "interval" ? `時刻あり ${formatMinutes(Math.round((Date.parse(time.end) - Date.parse(time.start)) / 60_000))}`
  : time.kind === "duration" ? `時間だけ ${formatMinutes(time.duration_minutes)}` : "時間不明（0分とはみなしません）";

function correctionDraft(content: EntryContent, tz: string): EntryDraft {
  const time = content.time.kind === "interval" ? { ...content.time, minutes: Math.round((Date.parse(content.time.end) - Date.parse(content.time.start)) / 60_000) } : content.time;
  return { title: content.title, note: content.note ?? "", source: "items", menu: null, items: draftItems(contentItems(content)), time: draftFromTime(time, tz), domains: exerciseDomains(content.domains) };
}

function EntryBody({ entry, fresh, reload, state, here }: { entry: ExerciseEntry; fresh: boolean; reload(): void; state: ViewState; here: string }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const [opener, setOpener] = useState<string | null>(null);
  // What an open action started from (base, sent as its refs) and what its input was prefilled from (first).
  // A refetch never silently turns an old action into one against newer data; only "compare again" moves base.
  const [base, setBase] = useState<ExerciseEntry | null>(null);
  const [first, setFirst] = useState<ExerciseEntry | null>(null);
  // #161: a session cancellation keeps its Activity only when chosen; each opening starts from cancelling both.
  const [keepActivity, setKeepActivity] = useState(false);
  const [proposed, setProposed] = useState<EntryContent | null>(null);
  const [correctSeed, setCorrectSeed] = useState<{ draft: EntryDraft; time: TimeInput } | null>(null);
  const [correctSerial, setCorrectSerial] = useState(0);
  const [changes, setChanges] = useState<RecordChanges | null>(null);
  const [message, setMessage] = useState("");
  const [recorded, setRecorded] = useState<{ entry: string | null; activity: string | null } | null>(null);
  const target = base ?? entry;
  const mergedProposal = proposed && first ? mergeUntouched(proposed, first, target) : null;
  // The refs the open action sends: a linked actual (or, for a cancellation, the source plan) moving on counts even if this entry's own version did not.
  const drifted = base !== null && actionRefsKey(base, step === "cancel") !== actionRefsKey(entry, step === "cancel");
  const moved = drifted && !command.locked;
  const plan = entry.kind === "plan", active = entry.status === "active";
  const canRecord = plan && active && entry.outcome === "pending";
  const canReset = plan && active && entry.outcome === "skipped";
  const open = (next: Step, from: string) => {
    command.reset(); setMessage(""); setRecorded(null); setProposed(null); setCorrectSeed(null); setChanges(null); setKeepActivity(false); setBase(entry); setFirst(entry); setOpener(from); setStep(next);
  };
  const close = () => { setStep("view"); setBase(null); setFirst(null); setProposed(null); setChanges(null); if (opener) focusLater(opener); };
  const finish = (text: string) => {
    setStep("view"); setBase(null); setFirst(null); setProposed(null); setChanges(null); setMessage(text); reload();
  };
  const rebase = () => { if (command.locked) return; command.reset(); setBase(entry); };
  const backToCorrection = () => {
    if (!mergedProposal || command.locked) return;
    command.reset(); setFirst(target); setCorrectSeed({ draft: correctionDraft(mergedProposal, state.tz), time: mergedProposal.time });
    setCorrectSerial(serial => serial + 1); setProposed(null); setStep("correct");
  };
  const confirmRecord = () => {
    if (!base || !changes) return;
    void command.send("exercise.record_from_plan", key => recordPayload(key, base, changes), result => {
      setRecorded({ entry: entryIdOf(result), activity: activityIdOf(result) });
      finish("実績を記録しました。予定はそのまま残り、記録した実績は確認済みの実績として数えます。");
    });
  };
  const confirmCorrection = () => {
    if (!base || !mergedProposal) return;
    void command.send("exercise.entry.correct", key => entryCorrectPayload(key, mergedProposal, base), () => finish("訂正しました。表示は保存された内容です。共通の予定・活動にも同じ内容が反映されています。"));
  };
  const confirmCancel = () => {
    if (!base) return;
    void command.send("exercise.entry.cancel", key => entryCancelPayload(key, base, keepActivity), () => finish(keepActivity ? "運動の実績を取消しました。活動は時間とともに残っています。" : "取消しました。取消済みの記録として、この画面で読めます。"));
  };
  const confirmOutcome = (outcome: "pending" | "skipped") => {
    if (!base) return;
    void command.send("exercise.plan.set_outcome", key => outcomePayload(key, base, outcome), () => finish(outcome === "skipped" ? "見送りにしました。予定は残っています。" : "未実施に戻しました。"));
  };
  const correctionBaseline = useMemo<EntryDraft | null>(() => first && ({
    title: first.title ?? "", note: first.note ?? "", source: "items", menu: null, items: draftItems(first.items),
    time: draftFromTime(first.time, state.tz), domains: exerciseDomains(first.domains),
  }), [first, state.tz]);
  const correctInitial = correctSeed?.draft ?? correctionBaseline;
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="運動の記録" phase={command.phase} onRebase={rebase} />;
  const day = entry.time.kind === "interval" ? localDateOf(Date.parse(entry.time.start), state.tz) : entryDate(entry.time);
  const dayState: ViewState = { ...state, from: day, to: day, status: "active" };
  const rows = mergedProposal ? correctionRows(target, mergedProposal) : [];
  const linked = entry.actual?.activities ?? [];
  const action = (id: string, next: Step, label: string, tone = "lp2-button") => (
    <button type="button" id={id} className={tone} onClick={() => open(next, id)} disabled={!fresh}>{label}</button>
  );
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="exercise-entry-title">
        <p className="lp2-kicker">{plan ? "運動の予定" : "運動の実績"}</p>
        <h1 id="exercise-entry-title">{entry.title ?? "（内容なし）"} {!active && <StatusBadge status={entry.status} />} <OutcomeBadge entry={entry} /> <UnconfirmedBadge record={entry} /></h1>
        {message && <ActionMessage id="exercise-entry-message" text={message} />}
        {recorded && (
          <div role="status" className="lp2-notice lp2-success" data-testid="entry-recorded">
            {recorded.entry && <p><Link href={entryHref(recorded.entry, state, here)}>記録した運動の実績を開く</Link></p>}
            {recorded.activity && <p><Link href={detailHref("activity", recorded.activity, state, here)}>共通の活動の詳細で見る</Link></p>}
          </div>
        )}
        <dl className="lp2-facts">
          <div><dt>種類</dt><dd data-testid="entry-kind">{plan ? "予定（「予定」の画面と同じ記録）" : "実績（「時間」の画面と同じ活動の記録）"}</dd></div>
          <div><dt>{plan ? (entry.time.kind === "interval" ? "予約した時間帯" : "予定日") : "時間"}</dt><dd data-testid="entry-time">{describeTime(entry.time)}</dd></div>
          {plan ? <div><dt>予定の時間</dt><dd data-testid="entry-planned-minutes">{plannedText(entry.planned_minutes)}</dd></div>
            : <div><dt>実績の時間</dt><dd data-testid="entry-actual-time">{sessionTimeText(entry.time)}</dd></div>}
          <div><dt>実施状況</dt><dd data-testid="entry-outcome">{outcomeText(entry)}</dd></div>
          <div><dt>状態</dt><dd data-testid="entry-status">{inclusionText(entry, plan ? "plan" : "actual")}</dd></div>
          <div><dt>記録の確かさ</dt><dd data-testid="entry-certainty">{certaintyLabel(entry.certainty)}</dd></div>
          <div><dt>取込元</dt><dd data-testid="entry-source">{sourceText(entry.source_item_id)}</dd></div>
          <div><dt>領域</dt><dd data-testid="entry-domains">{domainText(entry.domains)}</dd></div>
          <div><dt>メモ</dt><dd data-testid="entry-note">{entry.note ?? "（なし）"}</dd></div>
        </dl>
        {!active && <p className="lp2-notice lp2-warn" data-testid="entry-cancelled">この記録は取消済みです。履歴として読めますが、訂正・取消・実施の記録はできません。</p>}
        {active && step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              {canRecord && action("entry-action-record", "record", "実施を記録", "lp2-button lp2-primary")}
              {canRecord && action("entry-action-skip", "skip", "見送りにする")}
              {canReset && action("entry-action-reset", "reset", "未実施に戻す", "lp2-button lp2-primary")}
              {action("entry-action-correct", "correct", "訂正する")}
            </div>
            <div className="lp2-exercise-danger">
              {action("entry-action-cancel", "cancel", "取消する", "lp2-button lp2-quiet lp2-danger")}
              <span className="lp2-hint">共通の{plan ? "予定" : "活動"}もあわせて取消します（確認画面で影響を示します）。</span>
            </div>
            {plan && entry.outcome === "performed" && <p className="lp2-hint" data-testid="entry-performed-note">確認済みの実績があるため、見送りにはできず、ここから実績を追加することもできません。</p>}
            {canReset && <p className="lp2-hint">見送りの予定から実績を記録するには、先に「未実施に戻す」を選んでください。</p>}
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
        <nav aria-label="この運動の関連画面" className="lp2-exercise-related">
          <Link href={detailHref(plan ? "schedule" : "activity", entry.time_ref.id, state, here)}>{plan ? "共通の予定の詳細で見る" : "共通の活動の詳細で見る"}</Link>
          <Link href={hrefWith("/manage/calendar", dayState)}>予定の画面で見る</Link>
          <Link href={hrefWith("/manage/time", dayState)}>時間の画面で見る</Link>
          {entry.from_plan_ref && <Link href={entryHref(entry.from_plan_ref.id, state, here)}>元の予定を開く</Link>}
          {entry.menu_ref && <Link href={menuHref(entry.menu_ref.id, state, here)}>元にしたメニューを開く</Link>}
        </nav>
      </article>

      {(step === "record" || step === "record-confirm") && first && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-record-title">
          <FocusHeading id="exercise-record-title" focusKey={step}>{step === "record" ? "実施を記録" : "この内容で実績を記録しますか？"}</FocusHeading>
          {movedOn}
          <div hidden={step !== "record"}>
            <RecordActualForm plan={first} tz={state.tz} locked={command.locked} busy={command.locked} onCancel={close}
              onSubmit={next => { command.reset(); setChanges(next); setStep("record-confirm"); }} />
          </div>
          {step === "record-confirm" && changes && (
            <div className="lp2-stack">
              <DiffTable caption="予定（変更前）と、記録する実績（変更後）" rows={recordRows(target, changes)} />
              <dl className="lp2-numbers">
                <div><dt>予定の時間</dt><dd data-testid="record-planned">{plannedText(target.planned_minutes)}</dd></div>
                <div><dt>記録する実績の時間</dt><dd data-testid="record-actual">{recordedMinutesText(recordedTime(target, changes))}</dd></div>
              </dl>
              <p>「実績を記録する」を押すまで、実績（共通の活動）は作られません。記録すると、この予定に関連付けた実績が1件でき、予定の時間と状態はそのまま残ります。</p>
              {target.outcome !== "pending" || target.status !== "active"
                ? <p role="alert" className="lp2-notice lp2-warn">この予定は今は未実施ではないため、ここから実績を記録できません。</p> : null}
              {status}
              <div className="lp2-actions">
                <button type="button" className="lp2-button lp2-primary" onClick={confirmRecord} disabled={command.locked || moved || target.status !== "active" || target.outcome !== "pending"}>実績を記録する</button>
                <button type="button" className="lp2-button" onClick={() => { command.reset(); setStep("record"); }} disabled={command.locked}>入力に戻る</button>
              </div>
            </div>
          )}
        </section>
      )}

      {(step === "correct" || step === "correct-confirm") && first && correctInitial && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-correct-title">
          <FocusHeading id="exercise-correct-title" focusKey={step}>{step === "correct" ? "運動の記録を訂正" : "訂正の内容を確認"}</FocusHeading>
          <p className="lp2-muted">同じ記録を書き換えます。共通の{plan ? "予定" : "活動"}の内容・時間・領域も同時に書き換わります。{plan ? "関連する実績は変わりません。" : entry.from_plan_ref ? "元の予定は変わりません。" : ""}</p>
          {/* The shared Activity this correction rewrites may come from ingestion (UX-04 evidence). */}
          <CorrectionEvidence recordId={entry.time_ref.id} />
          {movedOn}
          <div hidden={step !== "correct"}>
            <EntryForm key={correctSerial} id="entry-correct" kind={first.kind} mode="correct" initial={correctInitial} baseline={correctionBaseline ?? undefined} keptTime={correctSeed?.time ?? timeInputOf(first.time)} locked={command.locked} busy={command.locked}
              submitLabel="変更内容を確認" onSubmit={content => { command.reset(); setProposed(content); setStep("correct-confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "correct-confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
                  <p>{target.status === "active" ? "保存後の表示は、サーバーに保存された内容を読み直して示します。種目は入力したとおりに置き換え、メニューの最新の種目では置き換えません。" : "この記録は取消済みのため訂正できません。"}</p>
                  {status}
                  <div className="lp2-actions">
                    <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved || target.status !== "active"}>この内容で訂正</button>
                    <button type="button" className="lp2-button" onClick={backToCorrection} disabled={command.locked}>入力に戻る</button>
                  </div>
                </>
              ) : (
                <>
                  <p role="status">変更がありません。</p>
                  <div className="lp2-actions"><button type="button" className="lp2-button" onClick={backToCorrection}>入力に戻る</button></div>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-cancel-title">
          <FocusHeading id="exercise-cancel-title">この運動の記録を取消しますか？</FocusHeading>
          {movedOn}
          <DiffTable caption="取消前と取消後" rows={cancelRows(target, keepActivity)} />
          <ul className="lp2-exercise-notes">
            <li>取消した記録は消えず、取消済みとしてこの画面や共通の画面から読めます。元に戻す操作はないため、必要なら新しく記録し直してください。</li>
            {target.kind === "plan"
              ? <li>関連する実績{(target.actual?.activities.length ?? 0) > 0 ? `${target.actual!.activities.length}件` : ""}は取消されず、そのまま残ります。</li>
              : <li>{keepActivity ? "活動は時間・領域・予定との関係とともに一般の活動として残り、時間の集計にも残ります。種目の記録だけを取り消します。" : "この活動を実績としているほかの予定があれば、その予定の実績の集計からも外れます。予定そのものは書き換えません。"}</li>}
            {target.from_plan_ref && <li>元の予定は変わりません。ほかに確認済みの実績がなければ、元の予定は未実施の表示に戻ります。</li>}
          </ul>
          {target.kind === "session" && <fieldset className="lp2-stack" disabled={command.locked}><legend>活動（時間の記録）</legend>
            <label><input type="radio" name="exercise-cancel-activity" checked={!keepActivity} onChange={() => setKeepActivity(false)} /> 活動も取り消す</label>
            <label><input type="radio" name="exercise-cancel-activity" checked={keepActivity} onChange={() => setKeepActivity(true)} /> 活動は残す（種目の記録だけを取り消す）</label>
          </fieldset>}
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved || target.status !== "active"}>取消を確定する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      {(step === "skip" || step === "reset") && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-outcome-title">
          <FocusHeading id="exercise-outcome-title">{step === "skip" ? "この予定を見送りにしますか？" : "この予定を未実施に戻しますか？"}</FocusHeading>
          {movedOn}
          <DiffTable caption="変更前と変更後" rows={[{ label: "実施状況", before: outcomeLabels[target.outcome], after: step === "skip" ? outcomeLabels.skipped : outcomeLabels.pending, changed: true }]} />
          <p>{step === "skip"
            ? "見送りにしても、予定と共通の予定は消えません。あとで未実施に戻せます。見送りの予定からは実績を記録できません。"
            : "未実施に戻すと、この予定から実績を記録できるようになります。"}</p>
          {step === "skip" && linked.length > 0 && <p className="lp2-hint">関連する記録{linked.length}件は、取消済みか本人の確認がないため、実施には数えていません。</p>}
          {(target.status !== "active" || (step === "skip" ? target.outcome !== "pending" : target.outcome !== "skipped")) && (
            <p role="alert" className="lp2-notice lp2-warn">{target.status !== "active" ? "この予定は取消済みのため、状態を変えられません。" : target.outcome === "performed" ? "この予定には確認済みの実績があるため、実施済みとして扱います。ここでは状態を変えられません。"
              : `この予定はすでに${outcomeLabels[target.outcome]}です。`}</p>
          )}
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-primary" onClick={() => confirmOutcome(step === "skip" ? "skipped" : "pending")}
              disabled={command.locked || moved || target.status !== "active" || (step === "skip" ? target.outcome !== "pending" : target.outcome !== "skipped")}>{step === "skip" ? "見送りを確定する" : "未実施に戻すことを確定する"}</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      <section className="lp2-card lp2-stack" aria-labelledby="exercise-items-title">
        <h2 id="exercise-items-title">種目</h2>
        <p className="lp2-muted">{entry.menu_ref ? "メニューから作成した時点の種目を、この記録の種目として保存しています。" : "この記録のために入力した種目です。"}メニューをあとで訂正・引退しても、ここは変わりません。</p>
        {entry.menu_ref && <MenuNote menuId={entry.menu_ref.id} revision={entry.menu_ref.revision} />}
        <ItemsList items={entry.items} testId="entry-items" />
      </section>

      {plan && entry.actual && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-actuals-title">
          <h2 id="exercise-actuals-title">この予定の実績</h2>
          <p className="lp2-muted">実績は予定とは別の記録です。予定の時間と実績の時間は別々に示し、差や達成率は出しません。運動の実績として記録したものも、一般の活動を予定に関連付けたものも、同じ規則で数えます。</p>
          <dl className="lp2-numbers">
            <div><dt>予定の時間</dt><dd data-testid="entry-plan-minutes">{plannedText(entry.planned_minutes)}</dd></div>
            <div><dt>確認済みの実績</dt><dd data-testid="entry-actual-count">{entry.actual.recorded_count}件</dd></div>
            <div><dt>時刻のある実績</dt><dd data-testid="entry-actual-interval">{formatMinutes(entry.actual.interval_union_minutes)}</dd></div>
            <div><dt>時間だけの実績</dt><dd data-testid="entry-actual-duration">{formatMinutes(entry.actual.duration_only_minutes)}</dd></div>
            <div><dt>時間不明の実績</dt><dd data-testid="entry-actual-unknown">{entry.actual.unknown_time_count}件</dd></div>
          </dl>
          <p className="lp2-hint">時刻のある実績は重なりを除いた合計です。時刻のある実績と時間だけの実績は、重なりが分からないため足し合わせません。時間不明の実績は0分とはみなさず、件数で示します。</p>
          <Exclusions excluded={entry.actual.excluded} noun="実績" testId="entry-actual-excluded" />
          {linked.length ? (
            <ul className="lp2-list" data-testid="entry-linked">
              {linked.map(item => (
                <li key={item.ref.id} data-testid="entry-linked-row" data-activity-id={item.ref.id}>
                  <p><Link href={detailHref("activity", item.ref.id, state, here)}>{item.title ?? "（内容なし）"}</Link> <StatusBadge status={item.status} /> <UnconfirmedBadge record={item} /></p>
                  <p className="lp2-meta">{describeTime(item.time)}・{sessionTimeText(item.time as ExerciseTime)}</p>
                  <p className="lp2-meta">{item.entry_ref
                    ? <Link href={entryHref(item.entry_ref.id, state, here)}>運動の実績として開く</Link>
                    : "一般の活動の記録（種目の記録はありません）"}</p>
                </li>
              ))}
            </ul>
          ) : <p className="lp2-empty" data-testid="entry-linked-empty">関連する実績はまだありません。</p>}
        </section>
      )}
    </>
  );
}

function cancelRows(entry: ExerciseEntry, keepActivity: boolean): DiffRow[] {
  const plan = entry.kind === "plan";
  return [
    { label: plan ? "この予定" : "この実績", before: `${entry.title ?? "（内容なし）"}／${describeTime(entry.time)}`, after: "取消済み（履歴として残ります）", changed: true },
    // #161: a kept Activity stays as it is, counted as before.
    keepActivity && !plan ? { label: "共通の活動", before: inclusionText(entry, "actual"), after: `${inclusionText(entry, "actual")}（活動は残ります）`, changed: false }
      : { label: plan ? "共通の予定" : "共通の活動", before: inclusionText(entry, plan ? "plan" : "actual"), after: inclusionText({ ...entry, status: "cancelled" }, plan ? "plan" : "actual"), changed: true },
    ...(plan ? [{ label: "関連する実績", before: `${entry.actual?.activities.length ?? 0}件`, after: `${entry.actual?.activities.length ?? 0}件（取消されず、そのまま残ります）`, changed: false }] : []),
    ...(entry.from_plan_ref ? [{ label: "元の予定", before: "関連付けあり", after: "そのまま（実施の表示だけ数え直します）", changed: false }] : []),
  ];
}

/** Whether the source menu moved on since the snapshot; the snapshot itself never follows it. */
function MenuNote({ menuId, revision }: { menuId: string; revision: number }) {
  const { current } = useLoad<ExerciseMenu>(menuUrl(menuId));
  if (!current || current.kind !== "ok") return null;
  const menu = current.data;
  const text = menu.status !== "active" ? `元のメニュー「${menu.name}」は引退済みです。この記録の種目にメニューの変更は反映されません。`
    : menu.revision !== revision ? `元のメニュー「${menu.name}」はその後訂正されています。この記録の種目にメニューの変更は反映されません。`
    : `元のメニュー「${menu.name}」は、この記録を作った時点から変わっていません。`;
  return <p className="lp2-hint" data-testid="entry-menu-note">{text}</p>;
}
