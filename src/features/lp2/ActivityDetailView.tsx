"use client";

import { useState } from "react";
import type { ActivityView } from "./api";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem, sameRefs, StatusBadge, UnconfirmedBadge } from "./detail";
import { activityCancelPayload, activityCorrectPayload, describeTime, diffRows, entryDraftFromTime, type Content, type RecordEntryDraft } from "./drafts";
import { CommandStatus, DiffTable, Notices } from "./fields";
import { CorrectionEvidence } from "./CorrectionEvidence";
import { AttachExerciseForm } from "./exercise/AttachExerciseForm";
import { attachPayload } from "./exercise/exerciseApi";
import { useCommand, useLoad, useView } from "./hooks";
import { certaintyLabel, certaintyName, detailHref, domainText, hrefWith, inclusionOf, inclusionText, isUuid, safeReturn, todayIn, type ViewState } from "./model";
import { RerecordPanel } from "./AgainPanel";
import { againFromActivity, canAgainActivity } from "./rerecord";
import { RecordForm } from "./RecordForm";
import { GuardedLink as Link } from "./Shell";
import { splitZoned } from "./zoned";

type Step = "view" | "correct" | "confirm" | "cancel" | "attach" | "again";

/** /records/activity/[id]: one Activity, its plans, and same-record correction or cancellation. */
export function ActivityDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  // Related records carry this same validated list, so 一覧に戻る leads back to where the person started.
  const back = safeReturn(params.get("return")) ?? hrefWith("/manage/calendar", state);
  const valid = isUuid(id);
  const { current, problem, reload } = useLoad<ActivityView>(valid ? `/api/lp2/activities?id=${id}` : null);
  if (!valid) return <Missing noun="活動" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="活動" onReload={reload} />
      <LoadState outcome={current} noun="活動" back={back} onReload={reload}>
        {view => <ActivityBody key={view.activity.id} view={view} reload={reload} stateTz={state.tz} state={state} today={todayIn(state.tz, now)} here={hrefWith(`/records/activity/${view.activity.id}`, state, { return: params.get("return") ?? undefined })} planHref={planId => detailHref("schedule", planId, state, back)}
          foodHref={entry => `/domains/food?${new URLSearchParams({ entry, return: hrefWith(`/records/activity/${view.activity.id}`, state, { return: params.get("return") ?? undefined }) })}`}
          exerciseHref={entry => hrefWith(`/records/exercise/${entry}`, state, { return: hrefWith(`/records/activity/${view.activity.id}`, state, { return: params.get("return") ?? undefined }) })} />}
      </LoadState>
    </div>
  );
}

function ActivityBody({ view, reload, stateTz, state, today, here, planHref, foodHref, exerciseHref }: { view: ActivityView; reload(): void; stateTz: string; state: ViewState; today: string; here: string; planHref(id: string): string; foodHref(id: string): string; exerciseHref(id: string): string }) {
  const activity = view.activity;
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  // What an open correction or cancellation started from. Its refs are sent, so a refetch
  // (after login or a conflict) never silently turns an old edit into one against newer data.
  const [base, setBase] = useState<ActivityView | null>(null);
  const [proposed, setProposed] = useState<Content | null>(null);
  const [message, setMessage] = useState("");
  const target = (base ?? view).activity;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  // Another operation's change only once nothing of this page is pending (see MovedOn).
  const moved = drifted && !command.locked;
  const bed = activity.activity_kind === "bed_interval";
  const unconfirmed = inclusionOf(activity) === "not_user_confirmed";
  const titleOf = (record: ActivityView["activity"]) => record.title ?? (bed ? "就床区間" : "（内容なし）");
  const initial: RecordEntryDraft = { title: target.title ?? "", time: entryDraftFromTime(target.time, stateTz), domains: target.domains };
  const open = (next: Step) => { command.reset(); setMessage(""); setBase(view); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setProposed(null); };
  // The again step replaces the button that opened it: move focus to its heading, and back to the button when it closes.
  const focusSoon = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());
  const openAgain = () => { open("again"); focusSoon("lp2-again-title"); };
  const closeAgain = () => { close(); focusSoon("lp2-again-open"); };
  const rows = proposed ? diffRows(target, proposed) : [];
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    void command.send("activity.correct", key => activityCorrectPayload(key, proposed, target.id, target.activity_kind, base.refs), () => {
      close(); setMessage("訂正しました。表示は保存された内容です。"); reload();
    });
  };
  const confirmCancel = () => {
    if (!base) return;
    void command.send("activity.cancel", key => activityCancelPayload(key, target.id, base.refs), () => {
      close(); setMessage("取消しました。この記録は時間の集計に含まれません。"); reload();
    });
  };
  const confirmAttach = (detail: Parameters<typeof attachPayload>[2]) => {
    if (!base) return;
    void command.send("exercise.session.attach", key => attachPayload(key, base.refs[0], detail), () => {
      close(); setMessage("運動の実績として記録しました。時間はこの活動のままです。"); reload();
    });
  };
  // The Activity's own day and zone: the pending exercise plans offered are those of this day.
  const day = activity.time.kind === "interval" ? splitZoned(activity.time.start).date : activity.time.local_date;
  const zone = activity.time.kind === "interval" ? activity.time.timezone : stateTz;
  const rebase = () => { command.reset(); setBase(view); };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="活動" phase={command.phase} onRebase={rebase} />;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-activity-title">
        <p className="lp2-kicker">活動の記録（実績）</p>
        <h1 id="lp2-activity-title">{titleOf(activity)} <StatusBadge status={activity.status} /> <UnconfirmedBadge record={activity} /></h1>
        {message && <p role="status" className="lp2-notice lp2-success">{message}</p>}
        <dl className="lp2-facts">
          <div><dt>時間</dt><dd data-testid="activity-time">{describeTime(activity.time)}</dd></div>
          <div><dt>領域</dt><dd data-testid="activity-domains">{domainText(activity.domains)}</dd></div>
          {bed && <div><dt>種類</dt><dd>就床区間（睡眠量ではありません）</dd></div>}
          <div><dt>状態</dt><dd data-testid="activity-status">{inclusionText(activity, "actual")}</dd></div>
          <div><dt>確かさ</dt><dd data-testid="activity-certainty">{certaintyLabel(activity.certainty)}</dd></div>
        </dl>
        {unconfirmed && <p className="lp2-notice lp2-warn" data-testid="activity-unconfirmed">この記録は本人の確認がないため、時間の集計に含めていません。表示している時間は記録の内容で、確認済みの時間ではありません。</p>}
        <section aria-labelledby="lp2-activity-plans">
          <h2 id="lp2-activity-plans">関連する予定</h2>
          {activity.schedules.length ? (
            <ul className="lp2-list">
              {activity.schedules.map(plan => <li key={plan.id}><Link href={planHref(plan.id)}>予定を開く</Link> <StatusBadge status={plan.status} /></li>)}
            </ul>
          ) : <p className="lp2-muted">予定とは関連していません。</p>}
        </section>
        <section aria-labelledby="lp2-activity-foods">
          <h2 id="lp2-activity-foods">関連する食事</h2>
          {view.foods.length ? (
            <ul className="lp2-list" data-testid="activity-foods">
              {view.foods.map(food => <li key={food.id}><Link href={foodHref(food.id)}>{food.title}（{food.kind === "cooking" ? "調理" : "摂取"} · {food.occurred_on ?? "日付不明"}）</Link></li>)}
            </ul>
          ) : <p className="lp2-muted">食事の記録とは関連していません。</p>}
          {view.foods.length >= 50 && <p className="lp2-hint">最初の50件だけを表示しています。</p>}
        </section>
        <section aria-labelledby="lp2-activity-exercise">
          <h2 id="lp2-activity-exercise">運動の実績</h2>
          {view.exercise_session ? <p data-testid="activity-exercise"><Link href={exerciseHref(view.exercise_session.id)}>運動の実績を開く</Link></p>
            : <p className="lp2-muted">運動の実績（種目）は付いていません。</p>}
          {!view.exercise_session && activity.status === "active" && activity.activity_kind === "generic" && step === "view" &&
            <button type="button" className="lp2-button" onClick={() => open("attach")}>運動の実績として記録</button>}
        </section>
        {activity.status === "active" && step === "view" && (
          <div className="lp2-actions">
            <button type="button" className="lp2-button" onClick={() => open("correct")}>訂正する</button>
            {canAgainActivity(activity) && <button type="button" className="lp2-button" id="lp2-again-open" onClick={openAgain}>同じ内容で記録</button>}
            <button type="button" className="lp2-button lp2-danger" onClick={() => open("cancel")}>取消する</button>
          </div>
        )}
      </article>
      {step === "again" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-again-title">
          <h2 id="lp2-again-title" tabIndex={-1}>同じ内容で記録</h2>
          <p className="lp2-muted">今日の日付で活動を記録します。関連する仕事・学習・食事などは複製しません。</p>
          <RerecordPanel source={againFromActivity(activity)} today={today} state={state} here={here} idPrefix="activity-again" onSaved={closeAgain} onCancel={closeAgain} />
        </section>
      )}
      {(step === "correct" || step === "confirm") && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-correct-title">
          <h2 id="lp2-correct-title">この活動を訂正</h2>
          <p className="lp2-muted">同じ記録を書き換えます。新しい記録は作りません。</p>
          <CorrectionEvidence recordId={activity.id} />
          {movedOn}
          <div hidden={step === "confirm"}>
            <RecordForm id="correct" initial={initial} variant={bed ? "interval" : "activity"} titleLabel="内容" titleRequired={!bed} submitLabel="変更内容を確認" locked={command.locked}
              onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
                  <p>{inclusionOf(target) === "counted" ? "時間の集計は、訂正後の内容で数え直します。訂正前の値は集計に残りません。"
                    : `訂正しても記録の確かさ（${certaintyName(target.certainty)}）は変わらず、本人の確認がないため時間の集計には含めません。`}</p>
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
      {step === "attach" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-attach-title">
          <h2 id="lp2-attach-title">この活動に運動の種目を付ける</h2>
          <p className="lp2-muted">時間はこの活動のままで、新しい活動は作りません。運動の領域がなければ加えます。</p>
          {movedOn}
          <AttachExerciseForm id="activity-attach" date={day} tz={zone} locked={command.locked || moved} submitLabel="運動の実績として記録する" onSubmit={confirmAttach} onCancel={close} />
          {status}
        </section>
      )}
      {step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-cancel-title">
          <h2 id="lp2-cancel-title">この活動を取消しますか？</h2>
          {movedOn}
          <DiffTable caption="取消前と取消後" rows={[
            { label: "内容", before: titleOf(target), after: titleOf(target), changed: false },
            { label: "時間", before: describeTime(target.time), after: describeTime(target.time), changed: false },
            { label: "状態", before: inclusionText(target, "actual"), after: inclusionText({ ...target, status: "cancelled" }, "actual"), changed: true },
          ]} />
          <p>記録は取消済みとして残り、関連する予定もそのままです。</p>
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved}>取消する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}
    </>
  );
}
