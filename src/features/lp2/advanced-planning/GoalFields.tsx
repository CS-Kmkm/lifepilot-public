"use client";

import { DomainPicker } from "../fields";
import type { GoalDraft } from "./goalDrafts";
import { Choices, DateChoiceField, NoteInput, TextInput } from "./parts";
import { goalKindLabels, goalKinds, goalStateLabels, goalStates } from "./planningApi";
import type { Errors } from "./values";

const kindOptions = goalKinds.map(kind => [kind, goalKindLabels[kind]] as const);
const stateOptions = goalStates.map(state => [state, goalStateLabels[state]] as const);

/**
 * Every editable field of a Goal. withState adds its execution state and achievement date (a
 * correction states all fields; a quick create starts active). Unit and target stay empty when not
 * known: an empty target is "not set", never zero.
 */
export function GoalFields({ id, draft, onChange, errors, disabled, withState, today, folded }: { id: string; draft: GoalDraft; onChange(next: GoalDraft): void; errors: Errors; disabled: boolean; withState: boolean; today?: string; folded?: boolean }) {
  const set = (patch: Partial<GoalDraft>) => onChange({ ...draft, ...patch });
  const optional = (
    <div className="lp2-stack">
      <div className="lp2-row">
        <TextInput id={`${id}-unit`} label="単位（任意）" value={draft.unit} onChange={unit => set({ unit })} error={errors.unit} disabled={disabled} maxLength={40} hint="例: ページ、km、回。分からなければ空欄のままにできます。" />
        <TextInput id={`${id}-quantity`} label="目標量（任意）" value={draft.quantity} onChange={quantity => set({ quantity })} error={errors.quantity} disabled={disabled} inputMode="decimal" hint="0より大きい数。空欄は「未設定」で、0ではありません。" />
      </div>
      <DateChoiceField id={`${id}-target`} legend="目標日" knownLabel="日付を指定" openLabel="目標日なし" value={draft.target} onChange={target => set({ target })} error={errors.target} disabled={disabled} />
      <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={disabled} />
      <NoteInput id={`${id}-note`} value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={disabled} />
    </div>
  );
  // A folded create keeps optional details closed, but opens them whenever one of them has an error.
  const optionalError = ["unit", "quantity", "target", "note"].some(field => errors[field]);
  return (
    <div className="lp2-stack">
      <TextInput id={`${id}-title`} label="目標の名前" value={draft.title} onChange={title => set({ title })} error={errors.title} disabled={disabled} required />
      <Choices id={`${id}-kind`} legend="目標の種類" options={kindOptions} value={draft.kind} onChange={kind => set({ kind })} error={errors.kind} disabled={disabled}
        hint="達成の目標だけ、目標量に対する割合を出します。維持・保護には割合を出しません。" />
      {withState && (
        <>
          <Choices id={`${id}-state`} legend="状態" options={stateOptions} value={draft.state} onChange={state => set({ state })} disabled={disabled}
            hint="タスクの完了や節目の到達では変わりません。達成以外の状態では達成日を持ちません。" />
          {draft.state === "achieved" && (
            <DateChoiceField id={`${id}-achieved`} legend="達成日" knownLabel="日付を指定" openLabel="達成日は不明" value={draft.achieved} onChange={achieved => set({ achieved })} error={errors.achieved} disabled={disabled} today={today} />
          )}
        </>
      )}
      {folded ? (
        <details className="lp2-ap-more" open={optionalError || undefined}>
          <summary>単位・目標量・目標日・領域・メモ（任意）</summary>
          {optional}
        </details>
      ) : optional}
    </div>
  );
}
