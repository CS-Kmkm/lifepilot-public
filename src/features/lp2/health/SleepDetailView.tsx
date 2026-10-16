"use client";

import { useMemo, useState } from "react";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem, sameRefs, StatusBadge, UnconfirmedBadge } from "../detail";
import { describeTime } from "../drafts";
import { CommandStatus, DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { certaintyLabel, formatDate, hrefWith, inclusionOf, isUuid, recordStatusLabel, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { splitZoned } from "../zoned";
import { SleepForm } from "./HealthForms";
import {
  activeBed, bedText, healthInclusionText, healthReturn, healthState, historyBed, historyBedText, provenanceText, qualityText, sleepCancelPayload, sleepCorrectPayload,
  sleepDiffRows, sleepDraftFrom, sleepHomeHref, sleepMinutesText, sleepUrl, unrecorded, type SleepDraft, type SleepEntry, type SleepView,
} from "./healthModel";
import "./health.css";

type Step = "view" | "correct" | "confirm" | "cancel";

/** /records/sleep/[id]: one night's sleep, its bed interval Activity, and same-record correction or cancellation. */
export function SleepDetailView({ id }: { id: string }) {
  const { state: raw, notices, params, now } = useView();
  const state = healthState(raw);
  const back = healthReturn(params.get("return"), now) ?? sleepHomeHref(state);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<SleepView>(valid ? sleepUrl(id) : null);
  if (!valid) return <Missing noun="睡眠の記録" back={back} />;
  return (
    <div className="lp2-stack lp2-health">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="睡眠の記録" onReload={reload} />
      <LoadState outcome={current} noun="睡眠の記録" back={back} onReload={reload}>
        {/* fresh: the shown record answers the latest read, so its refs are current enough to start a Command from. */}
        {view => <SleepBody key={view.sleep.id} view={view} fresh={outcome?.kind === "ok"} reload={reload} state={state} self={hrefWith(`/records/sleep/${view.sleep.id}`, state)} />}
      </LoadState>
    </div>
  );
}

function SleepBody({ view, fresh, reload, state, self }: { view: SleepView; fresh: boolean; reload(): void; state: ViewState; self: string }) {
  const sleep = view.sleep;
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  // What an open correction or cancellation started from. Its refs (the sleep and its bed Activity) are
  // sent, so a refetch never silently turns an old edit into one against newer data.
  const [base, setBase] = useState<SleepView | null>(null);
  const [proposed, setProposed] = useState<SleepEntry | null>(null);
  const [liveDraft, setLiveDraft] = useState<SleepDraft | null>(null);
  const [draftSeed, setDraftSeed] = useState<SleepDraft | null>(null);
  const [formEpoch, setFormEpoch] = useState(0);
  const [message, setMessage] = useState("");
  const target = base ?? view;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  // Another operation's change only once nothing of this page is pending (see MovedOn).
  const moved = drifted && !command.locked;
  const initial = useMemo(() => base ? sleepDraftFrom(base) : null, [base]);
  const open = (next: Step) => { command.reset(); setMessage(""); setBase(view); setProposed(null); setLiveDraft(null); setDraftSeed(null); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setProposed(null); setLiveDraft(null); setDraftSeed(null); };
  const finished = (text: string) => () => { close(); setMessage(text); reload(); };
  const rebase = () => {
    command.reset();
    setDraftSeed(null);
    const bedChanged = base && (base.sleep.bed_activity_id !== view.sleep.bed_activity_id || base.bed?.activity.revision !== view.bed?.activity.revision || base.bed?.activity.status !== view.bed?.activity.status);
    if (bedChanged && (step === "correct" || step === "confirm")) {
      // A held bed changes which controls are valid. Keep the typed sleep fields, but never carry an
      // interval proposal or its old form state across that boundary.
      const storedDraft = sleepDraftFrom(view);
      setDraftSeed(liveDraft ? { ...storedDraft, hours: liveDraft.hours, minutes: liveDraft.minutes, quality: liveDraft.quality, note: liveDraft.note } : storedDraft);
      setProposed(null);
      setStep("correct");
      setFormEpoch(current => current + 1);
    }
    setBase(view);
  };
  const rows = proposed ? sleepDiffRows(target, proposed) : [];
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    if (historyBed(target) && proposed.bed?.kind === "interval") {
      setProposed(null); setStep("correct"); setMessage("就床区間の状態が変わりました。内容を確認し直してください。");
      return;
    }
    void command.send("sleep.correct", key => sleepCorrectPayload(key, proposed, target.sleep.id, base.refs), finished("訂正しました。表示は保存された内容です。"));
  };
  const confirmCancel = () => {
    if (!base) return;
    void command.send("sleep.cancel", key => sleepCancelPayload(key, target.sleep.id, base.refs),
      finished(activeBed(base) ? "取消しました。この睡眠の記録と就床区間は、期間の集計と時間の記録に含まれません。" : "取消しました。この睡眠の記録は期間の集計に含まれません。"));
  };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="睡眠の記録" phase={command.phase} onRebase={rebase} />;
  const bed = view.bed, liveBed = activeBed(view), targetBed = activeBed(target), targetHistory = historyBed(target);
  const bedPeriod: ViewState | null = bed ? { ...state, from: splitZoned(bed.activity.time.start).date, to: splitZoned(bed.activity.time.end).date, tz: bed.activity.time.timezone } : null;

  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-sleep-title">
        <p className="lp2-kicker">睡眠の記録</p>
        <h1 id="lp2-sleep-title">{formatDate(sleep.sleep_date)}の睡眠 <StatusBadge status={sleep.status} /> <UnconfirmedBadge record={sleep} /></h1>
        {message && <p role="status" className="lp2-notice lp2-success">{message}</p>}
        <dl className="lp2-numbers lp2-health-compare">
          <div className="lp2-health-sleep"><dt>実際に眠った時間</dt><dd data-testid="sleep-minutes" className={sleep.sleep_minutes === null ? "lp2-health-unknown" : undefined}>{sleepMinutesText(sleep.sleep_minutes)}</dd></div>
          <div className="lp2-health-bedtime"><dt>布団にいた時間</dt><dd data-testid="sleep-bed-minutes" className={liveBed ? undefined : "lp2-health-unknown"}>{liveBed ? sleepMinutesText(liveBed.time.minutes) : bed ? recordStatusLabel(bed.activity.status) : sleep.bed_activity_id ? "確認できません" : unrecorded}</dd></div>
          <div><dt>睡眠の質</dt><dd data-testid="sleep-quality" className={sleep.quality === null ? "lp2-health-unknown" : undefined}>{qualityText(sleep.quality)}</dd></div>
        </dl>
        <dl className="lp2-facts">
          <div><dt>睡眠の日付</dt><dd data-testid="sleep-date">{formatDate(sleep.sleep_date)}（{sleep.timezone}）</dd></div>
          <div><dt>布団にいた時間帯</dt><dd data-testid="sleep-bed">{bedText(view)}</dd></div>
          <div><dt>メモ</dt><dd data-testid="sleep-note">{sleep.note ?? "なし"}</dd></div>
          <div><dt>状態</dt><dd data-testid="sleep-status">{healthInclusionText(sleep)}</dd></div>
          <div><dt>確かさ</dt><dd data-testid="sleep-certainty">{certaintyLabel(sleep.certainty)}</dd></div>
          <div><dt>根拠へのリンク</dt><dd data-testid="sleep-source">{provenanceText(sleep.source_item_id)}</dd></div>
        </dl>
        {inclusionOf(sleep) === "not_user_confirmed" && <p className="lp2-notice lp2-warn" data-testid="sleep-unconfirmed">この記録は本人の確認がないため、期間の集計に含めていません。</p>}
        {sleep.status !== "active" && <p className="lp2-notice lp2-warn" data-testid="sleep-cancelled">この睡眠の記録は取消済みです。訂正はできません。</p>}
        {sleep.status === "active" && step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
            </div>
            <div className="lp2-health-danger">
              <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("cancel")} disabled={!fresh}>取消する</button>
              <span className="lp2-hint">この睡眠の記録を集計から外します（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {step === "view" && bed && bedPeriod && (
        <section className="lp2-card lp2-stack lp2-health-bed" aria-labelledby="lp2-bed-title">
          <h2 id="lp2-bed-title">布団にいた時間帯（就床区間）</h2>
          <p>{bedText(view)}</p>
          {bed.activity.status !== "active" && <p className="lp2-notice" data-testid="bed-cancelled">この就床区間は活動として{recordStatusLabel(bed.activity.status)}です。睡眠の記録そのものは残っています。</p>}
          <p className="lp2-hint">就床区間は時間の記録（活動）として別に保存されています。時間の画面では、眠った時間ではなく布団にいた時間として数えます。</p>
          <nav aria-label="就床区間の関連画面" className="lp2-health-related">
            <Link href={hrefWith(`/records/activity/${bed.activity.id}`, bedPeriod, { return: self })}>就床区間の活動を開く</Link>
            <Link href={hrefWith("/manage/time", bedPeriod)}>時間の画面で見る</Link>
          </nav>
        </section>
      )}

      {(step === "correct" || step === "confirm") && initial && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-correct-title">
          <h2 id="lp2-correct-title">この睡眠の記録を訂正</h2>
          <p className="lp2-muted">{targetHistory ? "同じ記録を書き換えます。取消済みの就床区間との関連は、「関連を外す」を選ばない限り残ります。" : "同じ記録を書き換えます。布団にいた時間帯を外すと、今の就床区間は取消されます。"}</p>
          {movedOn}
          <div hidden={step === "confirm"}>
            <SleepForm key={formEpoch} id="sleep-correct" initial={initial} startingDraft={draftSeed ?? undefined} submitLabel="変更内容を確認" locked={command.locked} heldBed={targetHistory ? historyBedText(target) : undefined}
              heldBedUnavailable={targetHistory && target.bed === null}
              onDraftChange={setLiveDraft}
              onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
                  {targetBed && proposed.bed === null && <p className="lp2-notice lp2-warn" data-testid="bed-removal">布団にいた時間帯を外すため、今の就床区間（活動）は取消されます。</p>}
                  {targetHistory && proposed.bed?.kind === "keep" && (
                    <p className="lp2-notice" data-testid="bed-kept">{historyBedText(target)}との関連はそのまま残します。{target.bed ? "就床区間は取消済みのまま変わらず、時間の記録には戻りません。" : "就床区間の状態は確認できず、新しい時間は記録しません。"}</p>
                  )}
                  {targetHistory && proposed.bed === null && (
                    <p className="lp2-notice lp2-warn" data-testid="bed-unlink">{historyBedText(target)}との関連を外します。{target.bed ? "就床区間（活動）は取消済みのまま履歴に残り、" : "就床区間の状態は確認できず、"}新しい時間は記録しません。</p>
                  )}
                  <p>{inclusionOf(target.sleep) === "counted" ? "期間の集計は、訂正後の内容で数え直します。" : "訂正しても、本人の確認がない記録のため集計には含めません。"}</p>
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
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-cancel-title">
          <h2 id="lp2-cancel-title">この睡眠の記録を取消しますか？</h2>
          {movedOn}
          <DiffTable caption="取消前と取消後" rows={[
            { label: "眠った時間", before: sleepMinutesText(target.sleep.sleep_minutes), after: sleepMinutesText(target.sleep.sleep_minutes), changed: false },
            { label: "睡眠の質", before: qualityText(target.sleep.quality), after: qualityText(target.sleep.quality), changed: false },
            { label: "状態", before: healthInclusionText(target.sleep), after: healthInclusionText({ ...target.sleep, status: "cancelled" }), changed: true },
            ...(targetBed ? [{ label: "就床区間（活動）", before: `${describeTime(targetBed.time)}・有効`, after: `${describeTime(targetBed.time)}・取消済み`, changed: true }]
              : targetHistory ? [{ label: "就床区間（活動）", before: historyBedText(target), after: `${historyBedText(target)}（変わりません）`, changed: false }] : []),
          ]} />
          <p>記録は取消済みとして残り、期間の集計に含めなくなります。この操作は元に戻せません。必要なら新しく記録し直してください。</p>
          {targetBed && (
            <p className="lp2-notice lp2-warn" data-testid="cancel-bed-note">
              つながっている就床区間（{describeTime(targetBed.time)}）も、この取消と同時に取消されます。時間の記録とカレンダーから、この布団にいた時間（{sleepMinutesText(targetBed.time.minutes)}）がなくなります。睡眠の記録と就床区間は、どちらも取消済みとして履歴に残ります。
            </p>
          )}
          {targetHistory && (
            <p className="lp2-hint" data-testid="cancel-bed-note">
              {target.bed ? `つながっている${historyBedText(target)}は、取消済みのまま変わりません。` : "つながっている就床区間を読み込めなかったため、その状態は取消後にこの画面で読み直して表示します。"}
            </p>
          )}
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved}>睡眠の記録を取消する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}
    </>
  );
}
