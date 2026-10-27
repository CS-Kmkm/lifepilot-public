"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { activityCreatePayload, emptyTimeDraft, newPlanNotes, protectedOverlapUrl, scheduleCreatePayload, type Content, type RecordDraft } from "./drafts";
import { CommandStatus, Notices } from "./fields";
import { useCommand, useView } from "./hooks";
import { detailHref, domainText, hrefWith, occupancyLabels, protectedOverlapLabel, safeReturn, todayIn, viewIdentity, zoneQuery, type PlanOccupancy, type ViewState } from "./model";
import { ProtectedOverlapNotice } from "./ProtectedOverlap";
import { RecordForm } from "./RecordForm";
import { GuardedLink as Link } from "./Shell";

/** /records/new: a new Activity (no plan, Task or Goal needed) or a new plan. */
export function NewRecordView() {
  const { state, notices, params, now } = useView();
  const plan = params.get("mode") === "plan";
  // The shown page's moment decides "today" for the bare URL, its return target and its identity alike,
  // so the open form stays one form when midnight passes (see ShownClock).
  const identity = useMemo(() => viewIdentity(new URL(`/records/new?${params}`, "http://lp2.invalid"), now), [params, now]);
  const safe = safeReturn(params.get("return"), now);
  const returnTo = safe ?? `/home?${zoneQuery(state)}`;
  // The occupancy choice belongs to one form identity, like the form's own input.
  const [choice, setChoice] = useState<{ identity: string; occupancy: PlanOccupancy } | null>(null);
  const occupancy: PlanOccupancy = plan && choice?.identity === identity ? choice.occupancy : "reserved";
  const notes = newPlanNotes(occupancy);
  const tab = (asPlan: boolean) => hrefWith("/records/new", state, { mode: asPlan ? "plan" : undefined, return: safe ?? undefined });
  return (
    <div className="lp2-stack lp2-stack-loose">
      <p><Link href={returnTo} className="lp2-back">← 戻る</Link></p>
      <header className="lp2-page-head lp2-page-head-compact">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">記録</p>
          <h1 className="lp2-display">{plan ? "予定を作る" : "活動を記録"}</h1>
        </div>
      </header>
      <Notices notices={notices} />
      <nav aria-label="作るものを選ぶ" className="lp2-tabs">
        <Link href={tab(false)} aria-current={plan ? undefined : "page"}>活動を記録</Link>
        <Link href={tab(true)} aria-current={plan ? "page" : undefined}>予定を作る</Link>
      </nav>
      <div className="lp2-layout lp2-layout-form">
        <section className="lp2-card lp2-layout-main" aria-label={plan ? "予定の入力" : "活動の入力"}>
          {/* One action per form identity, not per query text: another URL of the same form (query order,
              defaults spelled out) keeps the input. A different form is reached only by a navigation the
              person accepted, which ends the old action: a late answer never acts on the new form. */}
          <NewRecordAction key={identity} plan={plan} state={state} now={now} returnTo={returnTo} occupancy={occupancy} onOccupancy={value => setChoice({ identity, occupancy: value })} />
        </section>
        <aside className="lp2-layout-aside lp2-panel lp2-panel-quiet" aria-label="この入力について">
          <p>{plan ? notes.about : "必要なのは内容・日付・時間だけです。予定やタスク、領域の設定は任意です。"}</p>
          {state.domains.length > 0 && <p data-testid="new-domains-preset">領域「{domainText(state.domains)}」を選んだ状態で始めています。入力欄で変えられます。</p>}
          <p className="lp2-hint" data-testid="new-record-after">{plan ? notes.after : "保存すると記録の詳細を開きます。「予定」と「時間」の画面にも同じ記録が表れます。"}</p>
        </aside>
      </div>
    </div>
  );
}

const occupancyChoices: { value: PlanOccupancy; label: string }[] = [
  { value: "reserved", label: "予定（時間を確保する）" },
  { value: "background", label: "勤務の背景" },
  { value: "protected", label: "保護枠" },
];
const occupancyHints: Record<PlanOccupancy, string> = {
  reserved: "時間を確保する予定です。時間帯で作ると、保護枠と重なる場合に知らせます。",
  background: `${occupancyLabels.background}。勤務時間のように、ほかの予定と重ねて置く枠です。見積は付けず、この予定から実績は記録しません。保存後は種類を変えられません。`,
  protected: `${occupancyLabels.protected}。休息を守る時間のように空けておきたい枠です。重なる予定に「${protectedOverlapLabel}」と示します。見積は付けず、この予定から実績は記録しません。保存後は種類を変えられません。`,
};

function NewRecordAction({ plan, state, now, returnTo, occupancy, onOccupancy }: { plan: boolean; state: ViewState; now: Date; returnTo: string; occupancy: PlanOccupancy; onOccupancy(value: PlanOccupancy): void }) {
  const router = useRouter();
  const command = useCommand();
  const background = occupancy !== "reserved";
  const done = command.locked || command.phase.kind === "done";
  // Only a reserved interval can sit on a protected slot (timeNotice); the notice is advice and never blocks saving.
  // A work background or protected slot (#97) reserves no time; its kind is fixed once saved.
  // Today in the zone is the default date, and the Domains of the validated URL are the default Domains.
  // Both are fixed per form, so passing midnight never resets typed input.
  const initial = useMemo<RecordDraft>(() => ({ title: "", time: emptyTimeDraft(plan ? "date" : "duration", todayIn(state.tz, now), state.tz), domains: [...state.domains] }), [plan, state.tz, state.domains, now]);
  const submit = (content: Content) => {
    if (plan) void command.send("schedule.create", key => scheduleCreatePayload(key, content, occupancy), result => router.push(detailHref("schedule", result.schedule_id!, state, returnTo)));
    else void command.send("activity.create", key => activityCreatePayload(key, content), result => router.push(detailHref("activity", result.activity_id!, state, returnTo)));
  };
  return (
    <RecordForm id={plan ? "plan" : "activity"} initial={initial} modes={plan ? ["date", "interval"] : ["duration", "interval", "unknown"]}
      titleLabel={plan ? "予定の内容" : "内容"} submitLabel={plan ? "予定を保存" : "記録を保存"} locked={command.locked || command.phase.kind === "done"} saved={command.phase.kind === "done"} onSubmit={submit}
      noEstimate={background} optionsChanged={background} options={plan && (
        <fieldset className="lp2-fieldset" disabled={done} aria-describedby="plan-occupancy-hint">
          <legend>予定の種類</legend>
          <div className="lp2-segmented">
            {occupancyChoices.map(choice => (
              <label key={choice.value} htmlFor={`plan-occupancy-${choice.value}`}>
                <input id={`plan-occupancy-${choice.value}`} type="radio" name="plan-occupancy" value={choice.value} checked={occupancy === choice.value} onChange={() => onOccupancy(choice.value)} />
                <span>{choice.label}</span>
              </label>
            ))}
          </div>
          <p id="plan-occupancy-hint" className="lp2-hint">{occupancyHints[occupancy]}</p>
        </fieldset>
      )}
      timeNotice={plan && occupancy === "reserved" ? time => <ProtectedOverlapNotice url={protectedOverlapUrl(time)} testId="plan-protected-overlap" /> : undefined}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={<p>保存しました。詳細を開いています…</p>} />
    </RecordForm>
  );
}
