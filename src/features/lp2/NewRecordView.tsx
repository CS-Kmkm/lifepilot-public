"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { activityCreatePayload, emptyEntryDraft, entryProtectedOverlapUrl, scheduleCreatePayload, type Content, type RecordEntryDraft } from "./drafts";
import { CommandStatus, Notices } from "./fields";
import { useCommand, useView } from "./hooks";
import { detailHref, domainText, hrefWith, occupancyLabels, protectedOverlapLabel, safeReturn, todayIn, viewIdentity, zoneQuery, type PlanOccupancy, type ViewState } from "./model";
import { ProtectedOverlapNotice } from "./ProtectedOverlap";
import { RecordForm } from "./RecordForm";
import { GuardedLink as Link, useShell } from "./Shell";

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
      <section className="lp2-card" aria-label={plan ? "予定の入力" : "活動の入力"}>
        {/* One action per form identity, not per query text: another URL of the same form (query order,
            defaults spelled out) keeps the input. A different form is reached only by a navigation the
            person accepted, which ends the old action: a late answer never acts on the new form. */}
        <NewRecordAction key={identity} plan={plan} state={state} now={now} back={safe} here={tab(plan)} occupancy={occupancy}
          onOccupancy={value => setChoice({ identity, occupancy: value })} />
      </section>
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

/**
 * One form identity's saves (#211). 保存 goes back to the screen the form was opened from (back) when there is
 * one, else stays; 保存して続けて記録 always stays. Staying empties the form and starts the next record with a
 * new action (reset), only after the saved one has settled. Either way the shell shows that it was saved, with
 * a link to the record. A save whose outcome is unknown keeps the form locked with its key, as before.
 */
function NewRecordAction({ plan, state, now, back, here, occupancy, onOccupancy }: { plan: boolean; state: ViewState; now: Date; back: string | null; here: string; occupancy: PlanOccupancy; onOccupancy(value: PlanOccupancy): void }) {
  const router = useRouter();
  const { announceSaved } = useShell();
  const command = useCommand();
  const [round, setRound] = useState(0);
  const background = occupancy !== "reserved";
  const done = command.locked || command.phase.kind === "done";
  const formId = plan ? "plan" : "activity";
  // Only a reserved interval can sit on a protected slot (timeNotice); the notice is advice and never blocks saving.
  // A work background or protected slot (#97) reserves no time; its kind is fixed once saved.
  // Today in the zone is the default date, and the Domains of the validated URL are the default Domains.
  // Both are fixed per form, so passing midnight never resets typed input.
  const initial = useMemo<RecordEntryDraft>(() => ({ title: "", time: emptyEntryDraft(todayIn(state.tz, now), state.tz), domains: [...state.domains] }), [state.tz, state.domains, now]);
  const saved = (id: string, title: string | null, next: boolean) => {
    const leave = !next && back !== null;
    const label = title ? `「${title}」を開く` : "記録を開く";
    announceSaved({ label, href: detailHref(plan ? "schedule" : "activity", id, state, leave ? back : here) }, leave ? "next" : "here");
    if (leave) { router.push(back); return; }
    command.reset();
    if (background) onOccupancy("reserved");
    setRound(value => value + 1);
  };
  // The emptied form of the next record takes the focus, once it is mounted.
  useEffect(() => { if (round > 0) document.getElementById(`${formId}-title`)?.focus(); }, [round, formId]);
  const submit = (content: Content, next: boolean) => {
    if (plan) void command.send("schedule.create", key => scheduleCreatePayload(key, content, occupancy), result => saved(result.schedule_id!, content.title, next));
    else void command.send("activity.create", key => activityCreatePayload(key, content), result => saved(result.activity_id!, content.title, next));
  };
  return (
    <RecordForm key={round} id={formId} initial={initial} variant={plan ? "plan" : "activity"}
      titleLabel={plan ? "予定の内容" : "内容"} submitLabel={plan ? "予定を保存" : "記録を保存"} continueLabel="保存して続けて記録"
      locked={done} saved={command.phase.kind === "done"} onSubmit={submit}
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
      domainNote={state.domains.length > 0 && <p className="lp2-muted" data-testid="new-domains-preset">領域「{domainText(state.domains)}」を選んだ状態で始めています。入力欄で変えられます。</p>}
      timeNotice={plan && occupancy === "reserved" ? time => <ProtectedOverlapNotice url={entryProtectedOverlapUrl(time, { variant: "plan" })} testId="plan-protected-overlap" /> : undefined}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
    </RecordForm>
  );
}
