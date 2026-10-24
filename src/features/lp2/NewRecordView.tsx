"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { activityCreatePayload, emptyTimeDraft, newPlanNotes, scheduleCreatePayload, type Content, type RecordDraft } from "./drafts";
import { CommandStatus, Notices } from "./fields";
import { useCommand, useView } from "./hooks";
import { backgroundPlanLabel, detailHref, domainText, hrefWith, safeReturn, todayIn, viewIdentity, zoneQuery, type ViewState } from "./model";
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
  const [choice, setChoice] = useState<{ identity: string; background: boolean } | null>(null);
  const background = plan && choice?.identity === identity && choice.background;
  const notes = newPlanNotes(background);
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
          <NewRecordAction key={identity} plan={plan} state={state} now={now} returnTo={returnTo} background={background} onBackground={value => setChoice({ identity, background: value })} />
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

function NewRecordAction({ plan, state, now, returnTo, background, onBackground }: { plan: boolean; state: ViewState; now: Date; returnTo: string; background: boolean; onBackground(value: boolean): void }) {
  const router = useRouter();
  const command = useCommand();
  // A background or protected-time plan (#97) reserves no time; its kind is fixed once saved.
  // Today in the zone is the default date, and the Domains of the validated URL are the default Domains.
  // Both are fixed per form, so passing midnight never resets typed input.
  const initial = useMemo<RecordDraft>(() => ({ title: "", time: emptyTimeDraft(plan ? "date" : "duration", todayIn(state.tz, now), state.tz), domains: [...state.domains] }), [plan, state.tz, state.domains, now]);
  const submit = (content: Content) => {
    if (plan) void command.send("schedule.create", key => scheduleCreatePayload(key, content, background), result => router.push(detailHref("schedule", result.schedule_id!, state, returnTo)));
    else void command.send("activity.create", key => activityCreatePayload(key, content), result => router.push(detailHref("activity", result.activity_id!, state, returnTo)));
  };
  return (
    <RecordForm id={plan ? "plan" : "activity"} initial={initial} modes={plan ? ["date", "interval"] : ["duration", "interval", "unknown"]}
      titleLabel={plan ? "予定の内容" : "内容"} submitLabel={plan ? "予定を保存" : "記録を保存"} locked={command.locked || command.phase.kind === "done"} saved={command.phase.kind === "done"} onSubmit={submit}
      noEstimate={background} optionsChanged={background} options={plan && (
        <fieldset className="lp2-fieldset" disabled={command.locked || command.phase.kind === "done"}>
          <legend>時間の扱い</legend>
          <div className="lp2-chips">
            <label className="lp2-chip" htmlFor="plan-background">
              <input id="plan-background" type="checkbox" checked={background} onChange={event => onBackground(event.target.checked)} aria-describedby="plan-background-hint" />
              <span>時間を占有しない（勤務の背景・保護枠）</span>
            </label>
          </div>
          <p id="plan-background-hint" className="lp2-hint">{background ? `${backgroundPlanLabel}。見積は付けず、この予定から実績は記録しません。保存後は種類を変えられません。` : "勤務時間や休息を守る時間など、ほかの予定と重ねて置く枠に使います。"}</p>
        </fieldset>
      )}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={<p>保存しました。詳細を開いています…</p>} />
    </RecordForm>
  );
}
