"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { RecordRef } from "../api";
import { MovedOn } from "../detail";
import { emptyTimeDraft } from "../drafts";
import { Field, TimeFields } from "../fields";
import { formatDate } from "../model";
import { DateField } from "../planning/forms";
import { confirmDiscard, useUnsaved } from "../Shell";
import { DepthDetails } from "../settings/SettingsContext";
import { statusOf, type useFlow } from "../wardrobe/flow";
import { FocusedStatus } from "../wardrobe/parts";
import { focusInvalid } from "./ChoreCreate";
import { freshActivity, freshConsumptionPreview, freshOccurrence, freshProducts } from "./fresh";
import {
  activityPayload, activityText, checkRecord, choreUrl, hasErrors, maximumLinks, performanceTask, productChoiceOf, productProblem, productsText, recordChorePayload, resultOf, sameRefSet,
  targetLabels, targetsOf, unionRefs, emptyConsumptionDraft, consumptionQuantity, type ConsumptionDraft,
  type ActivityAction, type HistoricalTask, type HouseholdChoreDetail, type HouseholdRecordResult, type RecordDraft, type RecordErrors, type RecordTarget, type TargetKind,
} from "./model";
import { ActivityPicker, consumableNote, OptionRow, ProductPicker } from "./parts";

export type ChoreStep = "correct" | "confirm" | "retire" | "record" | "record-confirm";
export type ChoreFlow = ReturnType<typeof useFlow<HouseholdChoreDetail, ChoreStep>>;
/** What a saved performance left: the actual Task and Activity, and the rule's next step after it. */
export interface Recorded { taskId: string | null; activities: { id: string; status: string }[] | null; choreRevision: number | null; title: string; completedOn: string; count: number }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function initialDraft(detail: HouseholdChoreDetail, asOf: string, tz: string, historical: HistoricalTask | null): RecordDraft {
  const t = targetsOf(detail);
  const options: TargetKind[] = [];
  if (t.adHoc) options.push("ad_hoc");
  if (t.pending) options.push("pending");
  if (t.materialize) options.push("materialize");
  if (t.extra) options.push("extra");
  // A single honest target is preselected; with several, the person chooses explicitly.
  const target: TargetKind | null = historical ? "historical" : options.length === 1 ? options[0] : null;
  return { target, historical, completedOn: asOf, title: detail.chore.name, activity: "none", activityTitle: detail.chore.name, time: emptyTimeDraft("duration", asOf, tz), existing: null, products: [] };
}
/** Whether the action base of the chosen target is unchanged between two reads of the chore. */
function sameBase(before: HouseholdChoreDetail, after: HouseholdChoreDetail, target: TargetKind | null): boolean {
  if (before.chore.revision !== after.chore.revision || !sameRefSet(before.action_refs.record_standalone, after.action_refs.record_standalone)) return false;
  if (target === "pending") {
    const a = before.action_refs.record_pending, b = after.action_refs.record_pending;
    return !!a && !!b && a.task_id === b.task_id && sameRefSet(a.refs, b.refs) && sameRefSet(a.activity_refs, b.activity_refs);
  }
  if (target === "materialize") {
    const a = before.action_refs.record_materialize, b = after.action_refs.record_materialize;
    return !!a && !!b && sameRefSet(a, b) && before.current_routine?.next_candidate === after.current_routine?.next_candidate;
  }
  return true;
}
interface Prepared { command: "household.record" | "household.record_with_consumption"; payload: (key: string) => object; rows: { label: string; value: string }[]; consequences: string[]; completedOn: string; title: string }

/**
 * Recording one real performance. Four honest targets: ad hoc (no current rule), extra (a current
 * rule, running or paused; the recurrence is unchanged), an explicitly chosen pending occurrence
 * (current or historical), or the current due candidate materialized and completed in one Command.
 * Optional time is none, a new generic Activity or an existing one; consumables are references only.
 */
export function RecordPanel({ flow, current, asOf, tz, pick, reload, onRecorded }: {
  flow: ChoreFlow; current: HouseholdChoreDetail; asOf: string; tz: string; pick: { task: HistoricalTask; count: number } | null; reload(): void; onRecorded(recorded: Omit<Recorded, "count">): void;
}) {
  const base = flow.target;
  const targets = targetsOf(base);
  const [initial] = useState(() => initialDraft(base, asOf, tz, pick?.task ?? null));
  const [draft, setDraft] = useState<RecordDraft>(initial);
  const [consumptionDrafts, setConsumptionDrafts] = useState<Record<string, ConsumptionDraft>>({});
  const [errors, setErrors] = useState<RecordErrors>({});
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [defaultsNote, setDefaultsNote] = useState("");
  const [seenPick, setSeenPick] = useState(pick?.count ?? 0);
  const form = useRef<HTMLFormElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const restoreReviewFocus = useRef(false);
  const confirmHeading = useRef<HTMLHeadingElement>(null);
  // Another occurrence chosen in the history while this panel is open replaces only the target.
  if (pick && pick.count !== seenPick) {
    setSeenPick(pick.count);
    setDraft(value => ({ ...value, target: "historical", historical: pick.task }));
    setPrepared(null);
  }
  const dirty = !same(draft, initial) || Object.values(consumptionDrafts).some(c => c.enabled);
  useUnsaved(dirty);
  useEffect(() => { if (flow.step === "record-confirm" && prepared) confirmHeading.current?.focus(); }, [flow.step, prepared]);
  useEffect(() => {
    if (flow.step === "record" && restoreReviewFocus.current) {
      restoreReviewFocus.current = false;
      requestAnimationFrame(() => reviewButton.current?.focus());
    }
  }, [flow.step]);
  const busy = flow.busy;
  const retained: ReadonlySet<string> = new Set(draft.target === "historical" ? draft.historical?.products.map(product => product.id) ?? [] : []);
  // The base may have moved without the chore's own refs changing (a pending Task, the next candidate).
  const drift = flow.drifted || !sameBase(base, current, draft.target);
  const moved = drift && !flow.command.locked;
  const set = (patch: Partial<RecordDraft>) => setDraft(value => ({ ...value, ...patch }));
  const setDay = (day: string) => setDraft(value => {
    const follow = (date: string) => date === value.completedOn ? day : date;
    return { ...value, completedOn: day, time: { ...value.time, date: follow(value.time.date), startDate: follow(value.time.startDate), endDate: follow(value.time.endDate) } };
  });
  const defaults = base.products.map(productChoiceOf);
  const addDefaults = () => {
    const usable = defaults.filter(product => !productProblem(product, retained)), skipped = defaults.filter(product => productProblem(product, retained));
    setDraft(value => ({ ...value, products: [...value.products, ...usable.filter(product => !value.products.some(entry => entry.id === product.id))].slice(0, maximumLinks) }));
    setDefaultsNote(skipped.length ? `既定のうち、今は関連付けられない品目は加えていません: ${skipped.map(product => `${product.name}（${productProblem(product, retained)}）`).join("、")}` : `既定の消耗品${usable.length}件を加えました。外すこともできます。`);
  };
  const close = () => { if (flow.command.locked || !confirmDiscard(dirty)) return; flow.close(); };
  const rebase = () => {
    const before = base;
    if (!flow.adopt()) return;
    setPrepared(null); flow.setStep("record");
    // A different pending occurrence or candidate is never adopted silently: the person chooses again.
    const pendingMoved = draft.target === "pending" && before.action_refs.record_pending?.task_id !== current.action_refs.record_pending?.task_id;
    const candidateMoved = draft.target === "materialize" && before.current_routine?.next_candidate !== current.current_routine?.next_candidate;
    if (pendingMoved || candidateMoved) { set({ target: null }); flow.setProblem("記録する対象の回が変わりました。対象を選び直してください。"); }
  };

  const review = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || moved) return;
    const found = checkRecord(draft, targets, retained);
    try { for (const p of draft.products) if (consumptionDrafts[p.id]?.enabled) consumptionQuantity(consumptionDrafts[p.id].quantity); }
    catch (error) { found.products = error instanceof Error ? error.message : "使った量を確認してください。"; }
    setErrors(found);
    if (hasErrors(found)) {
      if (found.target) requestAnimationFrame(() => form.current?.querySelector<HTMLInputElement>("input[name='record-target']:not(:disabled)")?.focus());
      else focusInvalid(form.current);
      return;
    }
    flow.setProblem("");
    const typed = draft;
    const result = await flow.reads.run(async read => {
      const latest = await read<HouseholdChoreDetail>(choreUrl(base.chore.id, asOf), "この家事");
      if (!sameBase(base, latest, typed.target)) return null;
      const productRefs = await freshProducts(read, typed.products, retained);
      const existing = typed.activity === "existing" && typed.existing ? await freshActivity(read, typed.existing) : null;
      const occurrence = typed.target === "historical" && typed.historical ? await freshOccurrence(read, typed.historical) : null;
      return { latest, productRefs, existing, occurrence };
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("家事"); return; }
    const { latest, productRefs, existing, occurrence } = result.value;
    const again = checkRecord(typed, targetsOf(latest), retained);
    if (hasErrors(again)) { setErrors(again); flow.setProblem("最新の内容では、この対象には記録できません。対象を選び直してください。"); return; }
    const kind = typed.target;
    if (!kind) return;
    const attaching = typed.activity !== "none";
    const choreRefs = latest.action_refs.record_standalone;
    let target: RecordTarget, decision: readonly RecordRef[], targetDetail: string, title: string;
    const consequences: string[] = [];
    switch (kind) {
      case "ad_hoc": case "extra": {
        target = { kind, task: performanceTask(typed.title) }; decision = choreRefs; title = typed.title.trim();
        targetDetail = kind === "extra" ? "繰返しの予定回とは別の追加の実施" : "繰返しのない家事の実施";
        consequences.push("完了したタスクを1件作ります。", ...(kind === "extra" ? ["繰返しの予定回は作らず、次の候補日も変わりません。"] : []));
        break;
      }
      case "pending": {
        const pending = latest.action_refs.record_pending!, task = latest.current_routine?.pending_task;
        target = { kind: "occurrence", task_id: pending.task_id }; decision = [...pending.refs, ...(attaching ? pending.activity_refs : [])];
        title = task?.title ?? "予定回"; targetDetail = `「${title}」（予定日 ${task?.occurrence_on ? formatDate(task.occurrence_on) : "日付なし"}）`;
        consequences.push("このタスクだけを完了にします。ほかの未完了の回は完了にしません。");
        break;
      }
      case "historical": {
        const task = occurrence!.task;
        target = { kind: "occurrence", task_id: task.id }; decision = [...choreRefs, ...occurrence!.refs, ...(attaching ? occurrence!.activities : [])];
        title = task.title; targetDetail = `「${task.title}」（予定日 ${task.occurrence_on ? formatDate(task.occurrence_on) : "日付なし"}）`;
        consequences.push("選んだこのタスクだけを完了にします。ほかの未完了の回は完了にしません。");
        break;
      }
      case "materialize": {
        const candidate = latest.current_routine!.next_candidate!;
        target = { kind: "materialize", as_of: latest.as_of }; decision = latest.action_refs.record_materialize!;
        title = latest.current_routine!.routine.title; targetDetail = `「${title}」の${formatDate(candidate)}の回`;
        consequences.push(`予定日${formatDate(candidate)}の回を1件作り、${formatDate(typed.completedOn)}の完了にします。過去の分はまとめて作りません。`);
        break;
      }
      default: return;
    }
    if (typed.activity === "none") consequences.push("新しい活動は追加しません。タスクにすでにある活動の関連や、その時間の集計は変えません。");
    if (typed.activity === "create") consequences.push("汎用の活動を1件作り、このタスクに結び付けます。時間はこの活動として一度だけ数えます。");
    if (typed.activity === "existing") consequences.push("選んだ活動の題名・時間・ほかの領域は変えません。家事の領域がなければ加えます。タスクにすでにある活動の関連はそのまま残します。");
    const consuming = typed.products.filter(p => consumptionDrafts[p.id]?.enabled);
    consequences.push(consuming.length ? "実際に使ったと選んだ品目だけを在庫から一度差し引きます。量不明は不明の使用として残します。購入・支払いは作りません。タスクを未完了・取消にしても実消費は残ります。" : "消耗品は関連付けるだけです。使った量・残量・在庫・購入・支払いは記録しません。");
    const expected = unionRefs(decision, existing ? [existing.ref] : [], productRefs);
    const activity = activityPayload(typed, existing?.ref ?? null), completedOn = typed.completedOn, choreId = latest.chore.id;
    const rows = [
      { label: "家事", value: latest.chore.name },
      { label: "記録する対象", value: `${targetLabels[kind]}: ${targetDetail}` },
      { label: "実施日", value: formatDate(completedOn) },
      { label: "タスク名", value: title },
      { label: "時間", value: activityText(typed) },
      { label: consumableNote, value: productsText(typed.products) },
    ];
    let consumption: Awaited<ReturnType<typeof freshConsumptionPreview>> | null = null;
    if (consuming.length) {
      const checked = await flow.reads.run(read => freshConsumptionPreview(read, typed.products, consumptionDrafts, { chore_id: choreId, completed_on: completedOn, target, activity, products: productRefs }, expected));
      if (!checked) return;
      if (!checked.ok) { flow.setProblem(checked.message); return; }
      consumption = checked.value;
      rows.push({ label: "実際に使った量", value: consuming.map(p => { const c = consumptionDrafts[p.id]; return `${p.name}: ${c.quantity.trim() || "量不明"}${c.quantity.trim() ? p.unit : ""}・${c.position === "after_latest" ? "最新の残量確認より後" : c.position === "before_first" ? "最初の残量確認より前" : "確認との前後不明"}`; }).join("、") });
    }
    const actual = consumption;
    flow.command.reset();
    setPrepared({ command: actual ? "household.record_with_consumption" : "household.record", payload: key => actual ? { ...recordChorePayload(key, choreId, completedOn, target, activity, productRefs, actual.preview.refs), consumptions: actual.consumptions } : recordChorePayload(key, choreId, completedOn, target, activity, productRefs, expected), rows, consequences, completedOn, title });
    flow.setStep("record-confirm");
  };
  const send = () => {
    if (!prepared) return;
    const { completedOn, title } = prepared;
    void flow.command.send(prepared.command, prepared.payload, result => {
      const saved = result as unknown as Partial<HouseholdRecordResult>, ids = resultOf(result);
      onRecorded({ taskId: ids.taskId, activities: saved.task?.activities.map(activity => ({ id: activity.id, status: activity.status })) ?? null, choreRevision: saved.refs?.find(ref => ref.type === "household_chore")?.revision ?? null, title: saved.task?.task.title ?? title, completedOn });
      flow.finish("");
    });
  };
  const back = () => { if (flow.command.locked) return; restoreReviewFocus.current = true; flow.command.reset(); setPrepared(null); flow.setStep("record"); };
  const refused = flow.command.phase.kind === "rejected";
  const choose = (target: TargetKind) => set({ target });
  const pendingTask = base.current_routine?.pending_task ?? null, candidate = targets.materialize;
  const options: { kind: TargetKind; label: string; hint: string }[] = [
    ...(targets.adHoc ? [{ kind: "ad_hoc" as const, label: targetLabels.ad_hoc, hint: "この家事には今の繰返しがありません。完了したタスクを1件作ります。" }] : []),
    ...(targets.pending && pendingTask ? [{ kind: "pending" as const, label: targetLabels.pending, hint: `「${pendingTask.title}」（予定日 ${pendingTask.occurrence_on ? formatDate(pendingTask.occurrence_on) : "日付なし"}）。この回だけを完了にします。` }] : []),
    ...(candidate ? [{ kind: "materialize" as const, label: targetLabels.materialize, hint: `${formatDate(candidate)}の回（${formatDate(base.as_of)}の時点の次の候補）を作って完了にします。予定日が実施日より後なら記録できません。` }] : []),
    ...(targets.extra ? [{ kind: "extra" as const, label: targetLabels.extra, hint: base.current_routine && base.current_routine.routine.state === "paused" ? "繰返しは休止中です。予定回は作らず、追加の実施として残します。" : "予定回とは別に、完了したタスクを1件作ります。未完了の回は完了にしません。" }] : []),
    ...(draft.historical ? [{ kind: "historical" as const, label: targetLabels.historical, hint: `「${draft.historical.title}」（予定日 ${draft.historical.date ? formatDate(draft.historical.date) : "日付なし"}）。実施の履歴で選んだ回です。` }] : []),
  ];
  const activityOptions: { action: ActivityAction; label: string; hint: string }[] = [
    { action: "none", label: "新しい活動は記録しない", hint: "新しい時間は加えません。タスクにすでにある活動の関連と、その時間の集計は変えません。" },
    { action: "create", label: "新しく活動として記録する", hint: "かかった時間、開始と終了の時刻、または時間不明として、汎用の活動を1件作ります。" },
    { action: "existing", label: "記録済みの活動を結び付ける", hint: "同じ時間を二重に数えないよう、すでにある活動を使います。" },
  ];
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="lp2-chore-record" data-testid="record-panel">
      <h2 id="lp2-chore-record" tabIndex={-1}>実施を記録</h2>
      {drift && <MovedOn noun="家事" phase={flow.command.phase} onRebase={rebase} />}
      <FocusedStatus text={flow.problem} tone="warn" testId="record-problem" />
      <div hidden={flow.step === "record-confirm"}>
        <form ref={form} className="lp2-stack" noValidate onSubmit={event => void review(event)}>
          <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={busy} aria-describedby={errors.target ? "record-target-error" : undefined}>
            <legend>記録する対象</legend>
            <div className="lp2-household-options">
              {options.map(option => (
                <OptionRow key={option.kind} id={`record-target-${option.kind}`} name="record-target" label={option.label} hint={option.hint} checked={draft.target === option.kind}
                  errorId={errors.target ? "record-target-error" : undefined} onChoose={() => choose(option.kind)} />
              ))}
            </div>
            {draft.historical && <div><button type="button" className="lp2-button lp2-quiet lp2-household-small" onClick={() => set({ historical: null, target: draft.target === "historical" ? null : draft.target })}>選んだ過去の回を外す</button></div>}
            {targets.extra && <p className="lp2-hint">過去の未完了の回は、下の「実施の履歴」から「この回を記録する」で選べます。</p>}
            {errors.target && <p id="record-target-error" className="lp2-error" role="alert">{errors.target}</p>}
          </fieldset>
          <DateField id="record-day" label="実施した日" value={draft.completedOn} onChange={setDay} required error={errors.completedOn} disabled={busy}
            hint={`基準日（${formatDate(asOf)}）を入れています。時刻は記録しません。`} />
          {(draft.target === "ad_hoc" || draft.target === "extra") && (
            <Field id="record-title" label="タスク名" hint="家事の名前を入れています。変えても家事の名前は変わりません。" error={errors.title}>
              <input id="record-title" type="text" required maxLength={500} autoComplete="off" value={draft.title} disabled={busy} onChange={event => set({ title: event.target.value })}
                aria-invalid={!!errors.title} aria-describedby={["record-title-hint", errors.title && "record-title-error"].filter(Boolean).join(" ")} />
            </Field>
          )}
          <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={busy}>
            <legend>かかった時間（任意）</legend>
            <div className="lp2-household-options">
              {activityOptions.map(option => (
                <OptionRow key={option.action} id={`record-activity-${option.action}`} name="record-activity" label={option.label} hint={option.hint} checked={draft.activity === option.action}
                  onChoose={() => set({ activity: option.action })} />
              ))}
            </div>
            <p className="lp2-hint">時間は活動の記録として数えます。家事の画面に別の時間の記録はありません。</p>
          </fieldset>
          {draft.activity === "create" && (
            <div className="lp2-stack lp2-household-rule" data-testid="record-new-activity">
              <Field id="record-activity-title" label="活動の名前（任意）" error={errors.activityTitle}>
                <input id="record-activity-title" type="text" maxLength={500} autoComplete="off" value={draft.activityTitle} disabled={busy} onChange={event => set({ activityTitle: event.target.value })}
                  aria-invalid={!!errors.activityTitle} aria-describedby={errors.activityTitle ? "record-activity-title-error" : undefined} />
              </Field>
              <TimeFields id="record-time" draft={draft.time} onChange={time => set({ time })} modes={["duration", "interval", "unknown"]} errors={errors.time ?? {}} disabled={busy} />
            </div>
          )}
          {draft.activity === "existing" && (
            <ActivityPicker id="record-existing" selected={draft.existing} onChange={existing => set({ existing })} locked={busy} tz={tz} around={draft.completedOn} error={errors.existing} />
          )}
          {/* 差分だけ (#218): the consumables and their use behind 「詳しく入力」. */}
          <DepthDetails area="chores" filled={initial.products.length > 0}>
            <ProductPicker id="record-products" selected={draft.products} onChange={products => { set({ products }); setConsumptionDrafts(values => Object.fromEntries(Object.entries(values).filter(([id]) => products.some(p => p.id === id)))); }} locked={busy} retained={retained} error={errors.products}
              legend={`${consumableNote}（任意）`} hint="品目を選ぶだけでは在庫は変わりません。実際に使った場合は下で実消費を選んでください。" />
            {draft.products.map(product => {
              const consumption = consumptionDrafts[product.id] ?? emptyConsumptionDraft();
              const update = (patch: Partial<ConsumptionDraft>) => setConsumptionDrafts(values => ({ ...values, [product.id]: { ...(values[product.id] ?? emptyConsumptionDraft()), ...patch } }));
              return <fieldset key={product.id} className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={busy}>
                <legend>{product.name}の実消費（任意）</legend>
                <label><input type="checkbox" checked={consumption.enabled} onChange={event => update({ enabled: event.target.checked })} />実際に使ったことを在庫へ記録する</label>
                {consumption.enabled && <>
                  <label htmlFor={`consume-quantity-${product.id}`}>使った量（{product.unit}、量不明なら空欄）</label>
                  <input id={`consume-quantity-${product.id}`} type="text" inputMode="decimal" value={consumption.quantity} onChange={event => update({ quantity: event.target.value })} />
                  <label htmlFor={`consume-position-${product.id}`}>残量確認との前後関係</label>
                  <select id={`consume-position-${product.id}`} value={consumption.position} onChange={event => update({ position: event.target.value as ConsumptionDraft["position"] })}>
                    <option value="unresolved">確認との前後が不明</option><option value="after_latest">最新の残量確認より後に使った</option><option value="before_first">最初の残量確認より前に使った</option>
                  </select>
                </>}
              </fieldset>;
            })}
            {defaults.length > 0 && (
              <div className="lp2-stack lp2-stack-tight">
                <div><button type="button" className="lp2-button lp2-quiet" onClick={addDefaults} disabled={busy}>この家事の既定の消耗品を加える（{defaults.length}件）</button></div>
                {defaultsNote && <p role="status" className="lp2-hint" data-testid="record-defaults-note">{defaultsNote}</p>}
              </div>
            )}
          </DepthDetails>
          <div className="lp2-actions">
            <button ref={reviewButton} type="submit" className="lp2-button lp2-primary" disabled={busy || moved}>{flow.reads.busy ? "最新の内容を確認しています…" : "内容を確認"}</button>
            <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={flow.command.locked}>記録をやめる</button>
          </div>
        </form>
      </div>
      {flow.step === "record-confirm" && prepared && (
        <div className="lp2-stack" data-testid="record-confirm">
          <h3 id="lp2-chore-record-confirm" ref={confirmHeading} tabIndex={-1}>この内容で記録しますか？</h3>
          <dl className="lp2-facts">
            {prepared.rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
          </dl>
          <ul className="lp2-hint" data-testid="record-consequences">{prepared.consequences.map(text => <li key={text}>{text}</li>)}</ul>
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            {refused
              ? <button type="button" className="lp2-button lp2-primary" onClick={back}>入力に戻って確認し直す</button>
              : <button type="button" className="lp2-button lp2-primary" onClick={send} disabled={busy || moved}>この内容で記録</button>}
            <button type="button" className="lp2-button" onClick={back} disabled={flow.command.locked}>入力に戻る</button>
          </div>
        </div>
      )}
    </section>
  );
}
