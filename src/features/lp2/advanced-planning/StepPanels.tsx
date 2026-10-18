"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { MovedOn } from "../detail";
import { CommandStatus, DiffTable } from "../fields";
import { useCommand, useLoad, type Phase } from "../hooks";
import { confirmDiscard, useUnsaved } from "../Shell";
import type { TaskPick } from "./goalDrafts";
import { Choices, ConfirmStep, DateChoiceField, EditActions, InlineLoad, NoteInput, PanelCard, TextInput, useFrozen } from "./parts";
import { stepStateLabels, stepStates, stepUrl, type ProcedureDetailDto, type StepDetail, type StepState } from "./planningApi";
import type { ProcedurePage } from "./ProcedureDetailView";
import {
  buildStep, doneChoice, doneText, draftFromStep, emptyStepDraft, stepCancelPayload, stepContentOf, stepCorrectPayload, stepCreatePayload, stepDiffRows, stepStatePayload, stepTaskText,
  type StepContent, type StepDraft,
} from "./procedureDrafts";
import { TaskPicker } from "./TaskPicker";
import { pickRows, useTaskRefresh } from "./useTaskRefresh";
import { readDate, type DateChoice, type Errors } from "./values";

const stateOptions = stepStates.map(state => [state, stepStateLabels[state]] as const);
export const stepIndependence = "ステップを確認済みにしても、関連するタスクは完了しません。タスクを完了しても、ステップは確認済みになりません。手続きの外部での状態も変わりません。";

/**
 * A newly chosen Task can change without the Procedure or step changing. After a refusal of stale
 * refs it is read again by its id (and the parent again); adopt applies what was read only when
 * the person compares again, keeping the same Task chosen.
 */
function useStalePick(phase: Phase, pick: TaskPick | null, previousTaskId: string | null, reloadParent: () => void) {
  const fresh = useTaskRefresh();
  const chosen = pick && pick.id !== previousTaskId ? pick : null;
  const { refresh } = fresh;
  const chosenId = chosen?.id ?? null;
  const reloadAll = useCallback(() => { reloadParent(); if (chosenId) void refresh([chosenId]); }, [reloadParent, refresh, chosenId]);
  const handled = useRef<Phase | null>(null);
  useEffect(() => {
    if (phase.kind !== "rejected" || phase.code !== "revision_conflict" || handled.current === phase) return;
    handled.current = phase;
    reloadAll();
  }, [phase, reloadAll]);
  const adopt = (current: TaskPick | null) => {
    const latest = current ? fresh.latest[current.id] : undefined;
    return current && latest && latest !== "missing" ? latest : current;
  };
  return { rows: chosen ? pickRows([chosen], fresh.latest) : [], missing: !!chosen && fresh.latest[chosen.id] === "missing", reloadAll, adopt, busy: fresh.busy, error: fresh.error };
}

function StepInputs({ id, draft, onChange, errors, disabled, today, previousTaskId }: { id: string; draft: StepDraft; onChange(next: StepDraft): void; errors: Errors; disabled: boolean; today: string; previousTaskId: string | null }) {
  const set = (patch: Partial<StepDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack">
      <TextInput id={`${id}-title`} label="ステップの名前" value={draft.title} onChange={title => set({ title })} error={errors.title} disabled={disabled} required />
      <TextInput id={`${id}-position`} label="表示順" value={draft.position} onChange={position => set({ position })} error={errors.position} disabled={disabled} inputMode="numeric"
        hint="0〜1000000の整数。小さい順に並び、同じ表示順のステップどうしは一定の順で並びます。" />
      <Choices id={`${id}-state`} legend="アプリでの確認" options={stateOptions} value={draft.state} onChange={state => set({ state })} disabled={disabled} />
      {draft.state === "done" && (
        <DateChoiceField id={`${id}-done`} legend="確認した日" knownLabel="日付を指定" openLabel="確認した日は不明" value={draft.done} onChange={done => set({ done })} error={errors.done} disabled={disabled} today={today} />
      )}
      <div className="lp2-stack lp2-stack-tight">
        <h3>関連するタスク（任意）</h3>
        <p id={`${id}-task-current`} data-testid={`${id}-task-current`}>
          {stepTaskText(draft.task)}
          {draft.task && draft.task.status !== "active" && draft.task.id === previousTaskId && <span className="lp2-hint">（取消済みのタスクですが、このステップの関連として残せます）</span>}
        </p>
        {errors.task && <p id={`${id}-task-error`} className="lp2-error" role="alert">{errors.task}</p>}
        {draft.task && <div><button type="button" className="lp2-button lp2-quiet" disabled={disabled} onClick={() => set({ task: null })} aria-describedby={errors.task ? `${id}-task-error` : undefined}>関連付けを外す</button></div>}
        <details className="lp2-ap-more">
          <summary>タスクを選ぶ</summary>
          <TaskPicker id={`${id}-pick`} mode="single" selected={draft.task ? [draft.task.id] : []} onToggle={(task, on) => { if (on) set({ task }); }} disabled={disabled} />
        </details>
      </div>
      <NoteInput id={`${id}-note`} value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={disabled} />
    </div>
  );
}

/** The comparison shown when the parent or the chosen Task moved after the action began. */
function Moved({ noun, phase, parentMoved, rows, onRebase }: { noun: string; phase: Phase; parentMoved: boolean; rows: ReturnType<typeof pickRows>; onRebase(): void }) {
  if (!parentMoved && !rows.length) return null;
  if (phase.kind === "unknown" || phase.kind === "sending" || !rows.length) return <MovedOn noun={noun} phase={phase} onRebase={onRebase} />;
  return (
    <div role="alert" className="lp2-notice lp2-warn" data-testid="step-pick-moved">
      <p>操作を始めた後に{parentMoved ? `${noun}や` : ""}選んだタスクが変わりました。入力は残しています。最新の内容と比べ直してから保存してください。</p>
      <DiffTable caption="始めた時と最新の内容" rows={rows} />
      <div><button type="button" className="lp2-button" onClick={onRebase}>最新の内容と比べ直す</button></div>
    </div>
  );
}

const procedureRefs = (view: ProcedureDetailDto) => view.refs;
export function StepAdd({ page }: { page: ProcedurePage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, procedureRefs), base = frozen.base;
  const [initial] = useState(() => emptyStepDraft(String(page.view.steps.total_count)));
  const [draft, setDraft] = useState<StepDraft>(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<StepContent | null>(null);
  const stale = useStalePick(command.phase, draft.task, null, page.reload);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const drifted = frozen.drifted || stale.rows.length > 0;
  const blocked = (drifted && !command.locked) || base.procedure.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildStep(draft, null);
    if (!built.ok || stale.missing) { setErrors(built.ok ? { task: "選んだタスクが見つかりません。別のタスクを選ぶか、関連付けを外してください。" } : built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const rebase = () => { if (command.locked) return; command.reset(); frozen.rebase(); setDraft(current => ({ ...current, task: stale.adopt(current.task) })); setContent(null); };
  const send = () => { if (content) void command.send("procedure.step.create", key => stepCreatePayload(key, base.procedure.id, base.refs[0], content), () => page.finished(`ステップ「${content.title}」を追加しました。`)); };
  return (
    <PanelCard id="step-add" title={content ? "追加するステップの確認" : "ステップを追加"} step={content ? "confirm" : "edit"} testId="step-add">
      <Moved noun="手続き" phase={command.phase} parentMoved={frozen.drifted} rows={stale.rows} onRebase={rebase} />
      {stale.busy && <p role="status" className="lp2-muted">選んだタスクの最新の内容を読み込んでいます…</p>}
      {stale.error && <p role="alert" className="lp2-error">{stale.error} <button type="button" className="lp2-button lp2-quiet" onClick={stale.reloadAll}>もう一度読み込む</button></p>}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <StepInputs id="step-add" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} previousTaskId={null} />
        <EditActions submitLabel="内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="追加するステップ" rows={stepDiffRows(null, content)} requireChange={false} locked={command.locked} disabled={command.locked || blocked} sendLabel="このステップを追加" onSend={send}
          onBack={() => { command.reset(); setContent(null); }}
          status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={stale.reloadAll} />}
          effects={<p>{stepIndependence}</p>} />
      )}
    </PanelCard>
  );
}

/** Correction, check state or cancellation of one step, from the refs its own detail read returned (Procedure, step and its Task). */
export function StepEdit({ page, id, action }: { page: ProcedurePage; id: string; action: "correct" | "state" | "cancel" }) {
  const detail = useLoad<StepDetail>(stepUrl(id));
  const { reload } = detail;
  const title = action === "correct" ? "ステップを訂正" : action === "state" ? "ステップの確認を記録" : "ステップを取消";
  if (detail.current?.kind !== "ok") {
    return (
      <PanelCard id="step-edit" title={title} step="loading">
        <InlineLoad outcome={detail.current} noun="ステップ" onReload={reload}>{() => null}</InlineLoad>
        <div className="lp2-actions"><button type="button" className="lp2-button lp2-quiet" onClick={page.close}>やめる</button></div>
      </PanelCard>
    );
  }
  return <StepEditor page={page} latest={detail.current.data} action={action} reload={reload} />;
}

function StepEditor({ page, latest, action, reload }: { page: ProcedurePage; latest: StepDetail; action: "correct" | "state" | "cancel"; reload(): void }) {
  const command = useCommand();
  const frozen = useFrozen(latest, value => value.refs), base = frozen.base, step = base.step;
  const original = stepContentOf(step), previousTaskId = step.task?.id ?? null;
  const [initial, setInitial] = useState(() => draftFromStep(step));
  const [draft, setDraft] = useState<StepDraft>(initial);
  const [state, setState] = useState<StepState>(step.state);
  const [done, setDone] = useState<DateChoice>(() => doneChoice(step));
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<StepContent | null>(action === "cancel" ? original : null);
  const { reload: reloadPage } = page;
  const reloadBoth = useCallback(() => { reload(); reloadPage(); }, [reload, reloadPage]);
  const stale = useStalePick(command.phase, action === "correct" ? draft.task : null, previousTaskId, reloadBoth);
  const dirty = action === "correct" ? JSON.stringify(draft) !== JSON.stringify(initial)
    : action === "state" ? state !== step.state || JSON.stringify(done) !== JSON.stringify(doneChoice(step)) : false;
  useUnsaved(dirty);
  const drifted = frozen.drifted || stale.rows.length > 0;
  const blocked = (drifted && !command.locked) || step.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (action === "correct") {
      const built = buildStep(draft, previousTaskId);
      if (!built.ok || stale.missing) { setErrors(built.ok ? { task: "選んだタスクが見つかりません。別のタスクを選ぶか、関連付けを外してください。" } : built.errors); return; }
      setErrors({}); command.reset(); setContent(built.value);
      return;
    }
    const found: Errors = {}, date = state === "done" ? readDate(done, "done", "確認した日", "確認した日は不明", found) : null;
    setErrors(found);
    if (Object.keys(found).length) return;
    command.reset(); setContent({ ...original, state, done_on: date });
  };
  /** Adopts the latest step read and chosen Task; the typed fields and the chosen Task stay. */
  const rebase = () => {
    if (command.locked) return;
    command.reset();
    frozen.rebase();
    // A kept Task is shown as the latest step read has it; its ref comes from those refs at send.
    const kept = latest.step.task;
    const keep = (task: TaskPick | null) => task && kept && task.id === kept.id ? { id: kept.id, title: kept.title, state: kept.state, status: kept.status, revision: kept.revision } : stale.adopt(task);
    setInitial(draftFromStep(latest.step));
    setDraft(current => ({ ...current, task: keep(current.task) }));
    if (action !== "cancel") setContent(null);
  };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={stale.reloadAll} />;
  const send = () => {
    if (!content) return;
    if (action === "cancel") void command.send("procedure.step.cancel", key => stepCancelPayload(key, step.id, base.refs), () => page.finished("ステップを取消しました。取消済みのステップは「表示: 取消済み」で確認できます。"));
    else if (action === "state") void command.send("procedure.step.set_state", key => stepStatePayload(key, step.id, base.refs, content.state, content.done_on), () => page.finished(`ステップを「${stepStateLabels[content.state]}」にしました。タスクと外部での状態は変わっていません。`));
    else void command.send("procedure.step.correct", key => stepCorrectPayload(key, step.id, base.refs, content), () => page.finished("ステップを訂正しました。"));
  };
  const heading = action === "cancel" ? "このステップを取消しますか？" : content ? "変更内容の確認" : action === "state" ? "ステップの確認を記録" : "ステップを訂正";
  return (
    <PanelCard id="step-edit" title={heading} step={content ? "confirm" : "edit"} testId="step-edit">
      <Moved noun="ステップ" phase={command.phase} parentMoved={frozen.drifted} rows={stale.rows} onRebase={rebase} />
      {stale.busy && <p role="status" className="lp2-muted">選んだタスクの最新の内容を読み込んでいます…</p>}
      {stale.error && <p role="alert" className="lp2-error">{stale.error} <button type="button" className="lp2-button lp2-quiet" onClick={stale.reloadAll}>もう一度読み込む</button></p>}
      {step.status !== "active" && <p className="lp2-notice lp2-warn">このステップは取消済みのため、変更できません。</p>}
      {base.procedure.status !== "active" && <p className="lp2-hint">手続きは取消済みですが、既存のステップの訂正・取消と、関連するタスクの変更はできます。手続きの取消は取り消されません。</p>}
      {action === "correct" && (
        <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
          <StepInputs id="step-edit" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} previousTaskId={previousTaskId} />
          <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
        </form>
      )}
      {action === "state" && (
        <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
          <Choices id="step-set-state" legend="アプリでの確認" options={stateOptions} value={state} onChange={setState} disabled={command.locked} />
          {state === "done" && (
            <DateChoiceField id="step-set-done" legend="確認した日" knownLabel="日付を指定" openLabel="確認した日は不明" value={done} onChange={setDone} error={errors.done} disabled={command.locked} today={page.today} />
          )}
          <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
        </form>
      )}
      {content && (action === "cancel" ? (
        <ConfirmStep caption="取消の前と後" locked={command.locked} disabled={command.locked || blocked} danger sendLabel="ステップを取消する" onSend={send} onBack={page.close} backLabel="やめる"
          rows={[
            { label: "ステップ", before: `${step.title}（${doneText(step)}）`, after: "取消済み（履歴に残ります）", changed: true },
            { label: "関連するタスク", before: stepTaskText(original.task), after: `${stepTaskText(original.task)}（タスクは変わりません）`, changed: false },
          ]}
          status={status} effects={<p>記録は消さずに取消済みとして残します。手続きの外部での状態は変わりません。</p>} />
      ) : (
        <ConfirmStep caption="変更前と変更後" rows={stepDiffRows(original, content)} locked={command.locked} disabled={command.locked || blocked} sendLabel={action === "state" ? "この状態にする" : "この内容で訂正"} onSend={send}
          onBack={() => { command.reset(); setContent(null); }} status={status}
          effects={<><p>{stepIndependence}{original.state === "done" && content.state === "pending" ? "未確認に戻すと、確認した日は記録から外れます。" : ""}</p>
            {action === "correct" && original.task && original.task.status !== "active" && original.task.id !== content.task?.id && <p className="lp2-notice lp2-warn" data-testid="step-task-remove-warning">取消済みのタスク「{original.task.title}」は、関連付けを外すと再び関連付けられません。</p>}</>} />
      ))}
    </PanelCard>
  );
}
