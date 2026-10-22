"use client";

import { useState, type MouseEvent } from "react";
import type { TaskDetailDto } from "@/contracts/lp2-planning";
import type { TransactionReferenceView } from "@/contracts/lp2-references";
import type { ActivityView, RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, StatusBadge } from "../detail";
import { describeTime, type DiffRow } from "../drafts";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { isUuid } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { ConfirmBlock, freshActivity, freshItems, freshTask, freshTransaction, movedOf, sameRefs, statusOf, useFlow } from "./flow";
import { CareFields } from "./forms";
import {
  activityUrl, careCancelPayload, careCorrectPayload, careDateText, careKindLabels, careUrl, checkCare, currentText, dirtyOf, edit, eligibility, evidencePresentation, evidenceText, pickedOf, rebaseTracked, resetCareConsent,
  purchaseHref, recordHref, refOf, sameZone, taskUrl, track, transactionChoiceOf, transactionUrl, unionRefs, wardrobeReturn, workspaceHref,
  type ActivityChoice, type CareDraft, type CareDto, type CareErrors, type CareRead, type TaskChoice, type Tracked, type TransactionChoice,
} from "./model";
import { ActivityName, FocusedStatus, ItemFacts, TaskName, taskStateLabel } from "./parts";

type Step = "correct" | "confirm" | "cancel";

/** /records/care/[id]: one care record of one item, with optional evidence it points at and never changes. */
export function CareDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const tz = state.tz;
  const back = wardrobeReturn(params.get("return"), now) ?? workspaceHref(tz, { tab: "care" });
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<CareRead>(valid ? careUrl(id) : null);
  if (!valid) return <Missing noun="手入れの記録" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="手入れの記録" onReload={reload} />
      <LoadState outcome={current} noun="手入れの記録" back={back} onReload={reload}>
        {read => <CareBody key={read.care.id} read={read} fresh={outcome?.kind === "ok"} reload={reload} tz={tz} now={now} here={recordHref("care", id, tz)} />}
      </LoadState>
    </div>
  );
}

/** The stored payment is named from its own read, including cancelled history. */
function TransactionInfo({ status, known, tz }: { status: string; known: TransactionChoice | null; tz: string }) {
  return (
    <span data-testid="care-transaction">
      {known ? <><strong>{known.title}</strong> <span className="lp2-muted">{known.detail}</span></> : <strong>購入の記録にある支払い</strong>}
      {known?.purchaseId && <span> <Link href={purchaseHref(known.purchaseId, tz)}>購入の記録を開く</Link></span>}
      {status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
      {!known && <span className="lp2-hint">（支払いの内容を読み込めていません）</span>}
    </span>
  );
}

function CareBody({ read, fresh, reload, tz, now, here }: { read: CareRead; fresh: boolean; reload(): void; tz: string; now: Date; here: string }) {
  const care = read.care;
  const flow = useFlow<CareRead, Step>(read, value => value.care.revision, reload, "care");
  const { command, target } = flow;
  const task = useLoad<TaskDetailDto>(care.task ? taskUrl(care.task.id) : null).current;
  const activity = useLoad<ActivityView>(care.activity ? activityUrl(care.activity.id) : null).current;
  const paymentRead = useLoad<TransactionReferenceView>(care.transaction ? transactionUrl(care.transaction.id) : null).current;
  /** The payment last chosen here, so its purchase can still be named after saving. */
  const [chosenPayment, setChosenPayment] = useState<TransactionChoice | null>(null);
  const [tracked, setTracked] = useState<Tracked<CareDraft> | null>(null);
  const [errors, setErrors] = useState<CareErrors>({});
  const [prepared, setPrepared] = useState<{ rows: DiffRow[]; payload: (key: string) => object; payment: TransactionChoice | null } | null>(null);
  const dirty = dirtyOf(tracked);
  useUnsaved((flow.step === "correct" || flow.step === "confirm") && dirty);
  const knownPayment = (record: CareDto["transaction"]) => record && paymentRead?.kind === "ok" && paymentRead.data.transaction.id === record.id && paymentRead.data.transaction.revision === record.revision ? transactionChoiceOf(paymentRead.data.transaction)
    : record && chosenPayment && chosenPayment.id === record.id && chosenPayment.revision === record.revision ? chosenPayment : null;
  const draftOf = (record: CareRead): CareDraft => {
    const c = record.care;
    const taskView = task?.kind === "ok" && task.data.task.id === c.task?.id && task.data.task.revision === c.task?.revision ? task.data.task : null;
    const activityView = activity?.kind === "ok" && activity.data.activity.id === c.activity?.id && activity.data.activity.revision === c.activity?.revision ? activity.data.activity : null;
    const taskChoice: TaskChoice | null = c.task && { id: c.task.id, title: taskView?.title ?? "記録済みのタスク", detail: taskView ? taskStateLabel(taskView.state) : "", status: c.task.status, revision: c.task.revision };
    const activityChoice: ActivityChoice | null = c.activity && { id: c.activity.id, title: activityView?.title ?? "記録済みの活動", detail: activityView ? describeTime(activityView.time) : "", status: c.activity.status, revision: c.activity.revision };
    const candidate = knownPayment(c.transaction), known = candidate?.revision === c.transaction?.revision ? candidate : null;
    const transactionChoice: TransactionChoice | null = c.transaction && { id: c.transaction.id, purchaseId: known?.purchaseId ?? null, title: known?.title ?? "購入の記録にある支払い", detail: known?.detail ?? "", status: c.transaction.status, revision: c.transaction.revision };
    return { item: pickedOf(c.owned_item), kind: c.kind, performed_on: c.performed_on ?? "", date_unknown: c.performed_on === null, timezone: c.timezone, note: c.note,
      task: taskChoice, activity: activityChoice, transaction: transactionChoice, include_unavailable: false };
  };
  const shownDraft = (draft: CareDraft): CareDraft => {
    const live = draftOf(target);
    return { ...draft, task: evidencePresentation(draft.task, live.task), activity: evidencePresentation(draft.activity, live.activity), transaction: evidencePresentation(draft.transaction, live.transaction) };
  };
  const shownRows = (rows: DiffRow[], draft: CareDraft): DiffRow[] => {
    const before = draftOf(target), after = shownDraft(draft);
    const fields = { タスク: "task", 活動: "activity", 支払い: "transaction" } as const;
    return rows.map(row => {
      const key = fields[row.label as keyof typeof fields];
      return key ? { ...row, before: evidenceText(before[key]), after: evidenceText(after[key]) } : row;
    });
  };
  const set = <K extends keyof CareDraft>(field: K, value: CareDraft[K]) => setTracked(current => {
    if (!current) return current;
    const next = edit(current, field, value);
    return edit(next, "include_unavailable", resetCareConsent(current.draft, next.draft).include_unavailable);
  });
  const open = (next: Step) => (event: MouseEvent<HTMLButtonElement>) => {
    flow.open(next, event.currentTarget); setErrors({}); setPrepared(null);
    setTracked(next === "correct" ? track(draftOf(read)) : null);
  };
  const close = () => { if (!confirmDiscard(dirty)) return; flow.close(); setTracked(null); setPrepared(null); };
  const rebase = () => {
    if (!flow.adopt()) return;
    setTracked(current => current && rebaseTracked(current, draftOf(read)));
    setPrepared(null); flow.setStep(current => current === "confirm" ? "correct" : current);
  };
  const review = async () => {
    if (!tracked || flow.busy) return;
    const draft = shownDraft(tracked.draft), priorItem = target.care.owned_item.id;
    const found = checkCare(draft, priorItem);
    setErrors(found);
    if (Object.keys(found).length) return;
    flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await readFresh<CareRead>(careUrl(target.care.id), "この手入れの記録");
      if (latest.care.revision !== target.care.revision || !sameRefs(target.refs, latest.refs)) return null;
      const c = latest.care, keptItem = draft.item!.id === c.owned_item.id;
      const item = keptItem ? { picked: pickedOf(c.owned_item), ref: refOf(latest.refs, c.owned_item.id)! } : await freshItems(readFresh, [draft.item!]).then(value => ({ picked: value.items[0], ref: value.refs[0] }));
      const taskRef = !draft.task ? null : draft.task.id === c.task?.id ? refOf(latest.refs, draft.task.id) : await freshTask(readFresh, draft.task, false);
      const activityRef = !draft.activity ? null : draft.activity.id === c.activity?.id ? refOf(latest.refs, draft.activity.id) : await freshActivity(readFresh, draft.activity, false);
      const transactionRef = !draft.transaction ? null : draft.transaction.id === c.transaction?.id ? refOf(latest.refs, draft.transaction.id) : await freshTransaction(readFresh, draft.transaction);
      return { latest, keptItem, item, taskRef, activityRef, transactionRef };
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("手入れの記録"); return; }
    const { latest, keptItem, item, taskRef, activityRef, transactionRef } = result.value;
    let next = draft;
    if (!keptItem) {
      next = { ...draft, item: item.picked };
      const again = checkCare(next, priorItem);
      setErrors(again);
      if (Object.keys(again).length) { flow.setProblem("選んだ物の今の状態が変わっていました。候補を読み直して選び直してください。"); return; }
    }
    const historical = !keptItem && eligibility(item.picked, "care").historical;
    const content: CareDraft = { ...next, include_unavailable: historical && next.include_unavailable };
    const refs = { item: item.ref, task: taskRef, activity: activityRef, transaction: transactionRef };
    const expected = unionRefs(latest.refs, [item.ref, taskRef, activityRef, transactionRef]);
    const before = draftOf(latest);
    const rows: DiffRow[] = [
      { label: "手入れした物", before: `${latest.care.owned_item.name}（${currentText(latest.care.owned_item)}）`, after: `${item.picked.name}（${currentText(item.picked)}）${historical ? "・過去の実績として記録" : ""}`, changed: !keptItem },
      { label: "種類", before: careKindLabels[before.kind], after: careKindLabels[content.kind], changed: before.kind !== content.kind },
      { label: "実施日", before: careDateText(latest.care.performed_on), after: careDateText(content.date_unknown ? null : content.performed_on), changed: latest.care.performed_on !== (content.date_unknown ? null : content.performed_on) },
      { label: "タイムゾーン", before: latest.care.timezone, after: content.timezone, changed: !sameZone(latest.care.timezone, content.timezone) },
      { label: "タスク", before: evidenceText(before.task), after: evidenceText(content.task), changed: (before.task?.id ?? null) !== (content.task?.id ?? null) },
      { label: "活動", before: evidenceText(before.activity), after: evidenceText(content.activity), changed: (before.activity?.id ?? null) !== (content.activity?.id ?? null) },
      { label: "支払い", before: evidenceText(before.transaction), after: evidenceText(content.transaction), changed: (before.transaction?.id ?? null) !== (content.transaction?.id ?? null) },
      { label: "メモ", before: latest.care.note || "なし", after: content.note || "なし", changed: latest.care.note !== content.note },
    ];
    command.reset();
    setPrepared({ rows, payload: key => careCorrectPayload(key, target.care.id, content, refs, expected), payment: content.transaction });
    flow.setStep("confirm");
  };
  const send = () => {
    if (!prepared) return;
    const payment = prepared.payment;
    void command.send("care.correct", prepared.payload, () => {
      if (payment?.purchaseId) setChosenPayment(payment);
      setTracked(null); setPrepared(null); flow.finish("訂正しました。タスク・活動・支払いの記録は変えていません。");
    });
  };
  const cancel = async () => {
    if (flow.busy) return;
    flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await readFresh<CareRead>(careUrl(target.care.id), "この手入れの記録");
      return latest.care.revision === target.care.revision && sameRefs(target.refs, latest.refs) ? latest.refs : null;
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("手入れの記録"); return; }
    const expected: RecordRef[] = result.value;
    void command.send("care.cancel", key => careCancelPayload(key, target.care.id, expected), () => flow.finish("手入れの記録を取消しました。物と関連する記録は変わりません。"));
  };
  const active = care.status === "active";
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-care-title">
        <p className="lp2-kicker">手入れの記録</p>
        <h1 id="lp2-care-title">{careKindLabels[care.kind]}・{care.owned_item.name} <StatusBadge status={care.status} /></h1>
        <FocusedStatus text={flow.message} testId="care-message" />
        <CareFactsList care={care} tz={tz} here={here} payment={knownPayment(care.transaction)} />
        {active && flow.step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions"><button id="lp2-care-action-correct" type="button" className="lp2-button lp2-primary" onClick={open("correct")} disabled={!fresh}>訂正する</button></div>
            <div className="lp2-danger-zone">
              <button id="lp2-care-action-cancel" type="button" className="lp2-button lp2-quiet lp2-danger" onClick={open("cancel")} disabled={!fresh}>取消す</button>
              <span className="lp2-hint">物と関連する記録は変わりません（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(flow.step === "correct" || flow.step === "confirm") && tracked && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-care-correct">
          <h2 id="lp2-care-correct" tabIndex={-1}>この手入れの記録を訂正</h2>
          {movedOf(flow, "手入れの記録", rebase)}
          <FocusedStatus text={flow.problem} tone="warn" testId="care-problem" />
          <div hidden={flow.step === "confirm"}>
            <form className="lp2-stack" noValidate onSubmit={event => { event.preventDefault(); void review(); }}>
              <CareFields id="care-correct" draft={shownDraft(tracked.draft)} set={set} errors={errors} locked={flow.busy} tz={tz} now={now} priorItem={pickedOf(target.care.owned_item)} />
              <div className="lp2-actions">
                <button type="submit" className="lp2-button lp2-primary" disabled={flow.busy}>{flow.reads.busy ? "最新の内容を確認しています…" : "変更内容を確認"}</button>
                <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={command.locked}>訂正をやめる</button>
              </div>
            </form>
          </div>
          {flow.step === "confirm" && prepared && (
            <ConfirmBlock flow={flow} rows={shownRows(prepared.rows, tracked.draft)} caption="訂正前と訂正後" sendLabel="この内容で訂正" onSend={send} reload={reload} testId="care-confirm"
              onBack={() => { command.reset(); setPrepared(null); flow.setStep("correct"); }} onRecheck={() => void review()}
              note={<p className="lp2-hint">関連先は結び付けるだけです。タスクの完了、活動や時間の作成、支払いの記録はしません。</p>} />
          )}
        </section>
      )}

      {flow.step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-care-cancel">
          <h2 id="lp2-care-cancel" tabIndex={-1}>この手入れの記録を取消しますか？</h2>
          {movedOf(flow, "手入れの記録", () => void flow.adopt())}
          <FocusedStatus text={flow.problem} tone="warn" testId="care-problem" />
          <p>記録は取消済みとして残ります。物、関連するタスク・活動・支払いの記録は変わりません。</p>
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={() => void cancel()} disabled={flow.busy || flow.moved}>取消す</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}
    </>
  );
}

function CareFactsList({ care, tz, here, payment }: { care: CareDto; tz: string; here: string; payment: TransactionChoice | null }) {
  const item = care.owned_item;
  return (
    <dl className="lp2-facts">
      <div><dt>手入れした物</dt><dd data-testid="care-item">
        <Link href={recordHref("owned_item", item.id, tz, here)}>{item.name}</Link> <ItemFacts item={item} />
        <span className="lp2-hint">{item.status !== "active" ? "記録を取消済みのため、新しい手入れには選べません" : eligibility(pickedOf(item), "care").historical ? "貸出中・処分済みのため、新しい手入れは過去の実績としてだけ記録できます" : "今も手入れの記録に選べます"}</span>
      </dd></div>
      <div><dt>種類</dt><dd>{careKindLabels[care.kind]}</dd></div>
      <div><dt>実施日</dt><dd data-testid="care-date">{careDateText(care.performed_on)}（{care.timezone}）</dd></div>
      <div><dt>関連するタスク</dt><dd data-testid="care-task">{care.task ? <TaskName id={care.task.id} tz={tz} returnTo={here} /> : "なし"}</dd></div>
      <div><dt>関連する活動</dt><dd data-testid="care-activity">{care.activity ? <ActivityName id={care.activity.id} tz={tz} returnTo={here} /> : "なし（時間や活動は記録していません）"}</dd></div>
      <div><dt>関連する支払い</dt><dd>{care.transaction ? <TransactionInfo status={care.transaction.status} known={payment} tz={tz} /> : "なし（支払いは記録していません）"}</dd></div>
      <div><dt>メモ</dt><dd className="lp2-wardrobe-note">{care.note || "なし"}</dd></div>
      <div><dt>記録の状態</dt><dd>{care.status === "active" ? "有効" : "取消済み"}</dd></div>
    </dl>
  );
}
