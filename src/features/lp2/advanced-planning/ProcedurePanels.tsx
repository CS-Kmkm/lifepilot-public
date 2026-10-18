"use client";

import { useState, type FormEvent } from "react";
import { MovedOn } from "../detail";
import { CommandStatus } from "../fields";
import { useCommand, useLoad } from "../hooks";
import { confirmDiscard, useUnsaved } from "../Shell";
import { ConfirmStep, EditActions, PanelCard, useFrozen } from "./parts";
import { procedureStateLabels, stepListUrl, type PlanningPage, type ProcedureDetailDto, type ProcedureStepDto } from "./planningApi";
import type { ProcedurePage } from "./ProcedureDetailView";
import { ProcedureFields, StateFields } from "./ProcedureFields";
import {
  buildProcedure, buildState, draftFromProcedure, preparingDateNote, procedureCancelPayload, procedureCorrectPayload, procedureDiffRows, procedureStatePayload, stateDiffRows, stateDraftOf,
  type ProcedureContent, type StateContent, type StateDraft,
} from "./procedureDrafts";
import type { Errors } from "./values";

const procedureRefs = (view: ProcedureDetailDto) => view.refs;
const independence = "外部での状態を変えても、ステップや関連するタスクは変わりません。";
const status = (command: ReturnType<typeof useCommand>, reload: () => void) =>
  <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;

/** A full correction: every field, including the state, both dates and the deadline, is stated again. */
export function ProcedureCorrectPanel({ page }: { page: ProcedurePage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, procedureRefs), base = frozen.base;
  const [draft, setDraft] = useState(() => draftFromProcedure(base.procedure));
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<ProcedureContent | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftFromProcedure(base.procedure));
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || base.procedure.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildProcedure(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("procedure.correct", key => procedureCorrectPayload(key, content, base.procedure.id, base.refs), () => page.finished("手続きを訂正しました。")); };
  return (
    <PanelCard id="procedure-correct" title={content ? "訂正内容の確認" : "手続きを訂正"} step={content ? "confirm" : "edit"} testId="procedure-correct">
      <p className="lp2-muted">同じ手続きを書き換えます。ステップと関連するタスクはそのまま残ります。</p>
      {frozen.drifted && <MovedOn noun="手続き" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <ProcedureFields id="procedure-correct" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} />
        <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="訂正前と訂正後" rows={procedureDiffRows(base.procedure, content)} locked={command.locked} disabled={command.locked || blocked} sendLabel="この内容で訂正" onSend={send}
          onBack={() => { command.reset(); setContent(null); }} status={status(command, page.reload)} effects={<><p>{independence}</p>{preparingDateNote(base.procedure, content) && <p className="lp2-notice">{preparingDateNote(base.procedure, content)}</p>}</>} />
      )}
    </PanelCard>
  );
}

/**
 * The external state with both dates stated again: kept, corrected or unknown, never today by
 * default. Completing externally does not need the steps to be done, and does not mark them done.
 */
export function ProcedureStatePanel({ page }: { page: ProcedurePage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, procedureRefs), base = frozen.base;
  const initial = stateDraftOf(base.procedure);
  const [draft, setDraft] = useState<StateDraft>(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<StateContent | null>(null);
  const pending = useLoad<PlanningPage<ProcedureStepDto>>(stepListUrl(base.procedure.id, "active", "pending", 1));
  const pendingCount = pending.current?.kind === "ok" ? pending.current.data.total_count : null;
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || base.procedure.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildState(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("procedure.set_state", key => procedureStatePayload(key, base.procedure.id, content, base.refs), () => page.finished(`外部での状態を「${procedureStateLabels[content.state]}」にしました。ステップは変わっていません。`)); };
  return (
    <PanelCard id="procedure-state" title={content ? "状態の変更の確認" : "外部での状態を変える"} step={content ? "confirm" : "edit"} testId="procedure-state-panel">
      {frozen.drifted && <MovedOn noun="手続き" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <StateFields id="procedure-set" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} />
        <p className="lp2-hint">提出日と完了日は、入力した日付か「不明」だけを記録します。分かっている日付は、提出日が完了日より後にならないようにしてください。</p>
        <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="変更前と変更後" rows={stateDiffRows(base.procedure, content)} locked={command.locked} disabled={command.locked || blocked} sendLabel="この状態にする" onSend={send}
          onBack={() => { command.reset(); setContent(null); }} status={status(command, page.reload)}
          effects={<>
            <p>{independence}</p>
            {preparingDateNote(base.procedure, content) && <p className="lp2-notice">{preparingDateNote(base.procedure, content)}</p>}
            {content.state === "completed" && pendingCount !== null && pendingCount > 0 && (
              <p data-testid="procedure-complete-pending">未確認のステップが{pendingCount}件ありますが、外部での完了として記録できます。ステップは未確認のまま残ります。</p>
            )}
          </>} />
      )}
    </PanelCard>
  );
}

/** Cancels the Procedure record. Its steps, their Tasks and the history stay. */
export function ProcedureCancelPanel({ page }: { page: ProcedurePage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, procedureRefs), base = frozen.base;
  const steps = useLoad<PlanningPage<ProcedureStepDto>>(stepListUrl(base.procedure.id, "active", null, 1));
  const stepCount = steps.current?.kind === "ok" ? `${steps.current.data.total_count}件` : "（件数を確認中）";
  const send = () => void command.send("procedure.cancel", key => procedureCancelPayload(key, base.procedure.id, base.refs), () => page.finished("手続きを取消しました。ステップと履歴は残っています。"));
  return (
    <PanelCard id="procedure-cancel" title="この手続きを取消しますか？" step="confirm" testId="procedure-cancel">
      {frozen.drifted && <MovedOn noun="手続き" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <ConfirmStep caption="取消の前と後" locked={command.locked} disabled={command.locked || (frozen.drifted && !command.locked)} danger sendLabel="手続きを取消する" onSend={send}
        onBack={() => page.close()} backLabel="やめる"
        rows={[
          { label: "記録", before: "有効", after: "取消済み", changed: true },
          { label: "外部での状態", before: procedureStateLabels[base.procedure.state], after: `${procedureStateLabels[base.procedure.state]}（変わりません）`, changed: false },
          { label: "有効なステップ", before: stepCount, after: `${stepCount}のまま残る（訂正・取消はできます）`, changed: false },
        ]}
        status={status(command, page.reload)}
        effects={<ul className="lp2-list">
          <li>新しいステップの追加と、手続き自体の訂正・状態の変更はできなくなります。取消は元に戻せません。</li>
          <li>関連するタスクは変わらず、外部への申請の取り下げなどもこの操作では行いません。</li>
        </ul>} />
    </PanelCard>
  );
}
