"use client";

import { DomainPicker } from "../fields";
import { DeadlineFields } from "./DeadlineFields";
import { Choices, DateChoiceField, NoteInput, TextInput } from "./parts";
import { procedureStateLabels, procedureStates } from "./planningApi";
import type { ProcedureDraft, StateDraft } from "./procedureDrafts";
import type { Errors } from "./values";

const stateOptions = procedureStates.map(state => [state, procedureStateLabels[state]] as const);

/**
 * The external state and its dates. The submission date is stated, unknown, or (while preparing)
 * not recorded; the completion date exists only for a completed Procedure. Neither is ever today
 * by default. The app's own steps are not part of this: a completed Procedure may keep pending steps.
 */
export function StateFields({ id, draft, onChange, errors, disabled, today }: { id: string; draft: StateDraft; onChange(next: StateDraft): void; errors: Errors; disabled: boolean; today: string }) {
  const set = (patch: Partial<StateDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack lp2-stack-tight">
      <Choices id={`${id}-state`} legend="外部での状態" options={stateOptions} value={draft.state} onChange={state => set({ state })} disabled={disabled}
        hint="申請先などでの実際の状態です。アプリのステップの確認とは別に記録します。" />
      <DateChoiceField id={`${id}-submitted`} legend="提出日" knownLabel="日付を指定" openLabel="提出日は不明・記録しない" value={draft.submitted} onChange={submitted => set({ submitted })} error={errors.submitted} disabled={disabled} today={today} />
      {draft.state === "preparing" && <p className="lp2-hint">差し戻しなどで準備中に戻した場合も、提出した日を残しておけます。</p>}
      {draft.state === "completed" && (
        <DateChoiceField id={`${id}-completed`} legend="完了日" knownLabel="日付を指定" openLabel="完了日は不明" value={draft.completed} onChange={completed => set({ completed })} error={errors.completed} disabled={disabled} today={today} />
      )}
    </div>
  );
}

/** Every editable field of a Procedure. A quick create folds the state and optional details. */
export function ProcedureFields({ id, draft, onChange, errors, disabled, today, folded }: { id: string; draft: ProcedureDraft; onChange(next: ProcedureDraft): void; errors: Errors; disabled: boolean; today: string; folded?: boolean }) {
  const set = (patch: Partial<ProcedureDraft>) => onChange({ ...draft, ...patch });
  const details = (
    <div className="lp2-stack">
      <TextInput id={`${id}-reference`} label="受付番号など（任意）" value={draft.reference} onChange={reference => set({ reference })} error={errors.reference} disabled={disabled} maxLength={200} />
      <DeadlineFields id={`${id}-deadline`} draft={draft.deadline} onChange={deadline => set({ deadline })} errors={errors} disabled={disabled} />
      <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={disabled} />
      <NoteInput id={`${id}-note`} value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={disabled} />
    </div>
  );
  const state = <StateFields id={id} draft={draft} onChange={next => set(next)} errors={errors} disabled={disabled} today={today} />;
  if (!folded) return <div className="lp2-stack"><TextInput id={`${id}-title`} label="手続きの名前" value={draft.title} onChange={title => set({ title })} error={errors.title} disabled={disabled} required />{state}{details}</div>;
  // A folded create opens a group whenever one of its fields has an error.
  const detailError = ["reference", "deadline", "deadlineZone", "note"].some(field => errors[field]);
  const stateError = ["submitted", "completed"].some(field => errors[field]);
  return (
    <div className="lp2-stack">
      <TextInput id={`${id}-title`} label="手続きの名前" value={draft.title} onChange={title => set({ title })} error={errors.title} disabled={disabled} required />
      <details className="lp2-ap-more" open={detailError || undefined}>
        <summary>受付番号・期限・領域・メモ（任意）</summary>
        {details}
      </details>
      <details className="lp2-ap-more" open={stateError || undefined}>
        <summary>すでに提出済み・完了している場合の状態と日付</summary>
        {state}
      </details>
    </div>
  );
}
