"use client";

import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { activityCreatePayload, emptyTimeDraft, scheduleCreatePayload, type Content, type RecordDraft } from "./drafts";
import { CommandStatus, Notices } from "./fields";
import { useCommand, useView } from "./hooks";
import { detailHref, hrefWith, safeReturn, todayIn, viewIdentity, zoneQuery, type ViewState } from "./model";
import { RecordForm } from "./RecordForm";
import { GuardedLink as Link } from "./Shell";

/** /records/new: a new Activity (no plan, Task or Goal needed) or a new plan. */
export function NewRecordView() {
  const { state, notices, params } = useView();
  const plan = params.get("mode") === "plan";
  const identity = useMemo(() => viewIdentity(new URL(`/records/new?${params}`, "http://lp2.invalid")), [params]);
  const safe = safeReturn(params.get("return"));
  const returnTo = safe ?? `/home?${zoneQuery(state)}`;
  const tab = (asPlan: boolean) => hrefWith("/records/new", state, { mode: asPlan ? "plan" : undefined, return: safe ?? undefined });
  return (
    <div className="lp2-stack">
      <p><Link href={returnTo} className="lp2-back">← 戻る</Link></p>
      <h1>{plan ? "予定を作る" : "活動を記録"}</h1>
      <Notices notices={notices} />
      <nav aria-label="作るものを選ぶ" className="lp2-tabs">
        <Link href={tab(false)} aria-current={plan ? undefined : "page"}>活動を記録</Link>
        <Link href={tab(true)} aria-current={plan ? "page" : undefined}>予定を作る</Link>
      </nav>
      <p className="lp2-muted">
        {plan ? "予定は実績とは別に残ります。日付と見積だけでも作れます。" : "必要なのは内容・日付・時間だけです。予定やタスク、領域の設定は任意です。"}
      </p>
      <section className="lp2-card">
        {/* One action per form identity, not per query text: another URL of the same form (query order,
            defaults spelled out) keeps the input. A different form is reached only by a navigation the
            person accepted, which ends the old action: a late answer never acts on the new form. */}
        <NewRecordAction key={identity} plan={plan} state={state} returnTo={returnTo} />
      </section>
    </div>
  );
}

function NewRecordAction({ plan, state, returnTo }: { plan: boolean; state: ViewState; returnTo: string }) {
  const router = useRouter();
  const command = useCommand();
  // Today in the zone is the default date. It is fixed per form, so passing midnight never resets typed input.
  const initial = useMemo<RecordDraft>(() => ({ title: "", time: emptyTimeDraft(plan ? "date" : "duration", todayIn(state.tz), state.tz), domains: [] }), [plan, state.tz]);
  const submit = (content: Content) => {
    if (plan) void command.send("schedule.create", key => scheduleCreatePayload(key, content), result => router.push(detailHref("schedule", result.schedule_id!, state, returnTo)));
    else void command.send("activity.create", key => activityCreatePayload(key, content), result => router.push(detailHref("activity", result.activity_id!, state, returnTo)));
  };
  return (
    <RecordForm id={plan ? "plan" : "activity"} initial={initial} modes={plan ? ["date", "interval"] : ["duration", "interval", "unknown"]}
      titleLabel={plan ? "予定の内容" : "内容"} submitLabel={plan ? "予定を保存" : "記録を保存"} locked={command.locked} saved={command.phase.kind === "done"} onSubmit={submit}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={<p>保存しました。詳細を開いています…</p>} />
    </RecordForm>
  );
}
