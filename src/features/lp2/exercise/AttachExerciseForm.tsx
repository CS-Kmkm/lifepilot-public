"use client";

import { useState } from "react";
import { Field } from "../fields";
import { useLoad } from "../hooks";
import { menusUrl, noteValue, pendingPlansUrl, planAttachment, type AttachDetail, type ExerciseEntryList, type ExerciseList, type ExerciseMenu } from "./exerciseApi";

/**
 * #161: the exercise detail an existing or observed Activity takes: a pending plan of its day (the plan's items), an
 * active menu, or one entered item. The same form serves the Activity detail and the ingestion review.
 */
export function AttachExerciseForm({ id, date, tz, locked, submitLabel, onSubmit, onCancel }: { id: string; date: string; tz: string; locked: boolean; submitLabel: string; onSubmit(detail: AttachDetail): void; onCancel(): void }) {
  const plans = useLoad<ExerciseEntryList>(pendingPlansUrl(date, tz)).current;
  const menus = useLoad<ExerciseList<ExerciseMenu>>(menusUrl("active")).current;
  const [choice, setChoice] = useState("items"), [name, setName] = useState(""), [note, setNote] = useState(""), [error, setError] = useState("");
  const planItems = plans?.kind === "ok" ? plans.data.items : [], menuItems = menus?.kind === "ok" ? menus.data.items : [];
  const submit = () => {
    const [kind, value] = choice.split(":");
    const plan = kind === "plan" ? planItems.find(p => p.id === value) : undefined, menu = kind === "menu" ? menuItems.find(m => m.id === value) : undefined;
    if (kind === "items" && !name.trim()) { setError("種目を入力してください。"); return; }
    if (kind === "items" && [...name.trim()].length > 500) { setError("種目は500文字以内で入力してください。"); return; }
    setError("");
    onSubmit({ plan: plan ? planAttachment(plan) : null, menu_ref: menu ? { type: menu.ref.type, id: menu.ref.id, revision: menu.ref.revision } : null, ...(kind === "items" ? { items: [{ name: name.trim(), note: null, sets: null, reps: null, distance_m: null, load_kg: null }] } : {}), note: noteValue(note) });
  };
  return (
    <fieldset className="lp2-stack" disabled={locked} data-testid={`${id}-form`}>
      <legend>運動の実績として記録</legend>
      <Field id={`${id}-source`} label="種目の決め方" hint="予定はこの日の未実施の運動の予定です。予定を選ぶと、予定の種目で記録し、予定を実施済みにします。">
        <select id={`${id}-source`} value={choice} onChange={e => setChoice(e.target.value)}>
          <option value="items">種目を入力する</option>
          {planItems.map(p => <option key={p.id} value={`plan:${p.id}`}>予定: {p.title ?? "運動の予定"}</option>)}
          {menuItems.map(m => <option key={m.id} value={`menu:${m.id}`}>メニュー: {m.name}</option>)}
        </select>
      </Field>
      {choice === "items" && <Field id={`${id}-item`} label="種目" error={error || undefined}><input id={`${id}-item`} value={name} onChange={e => setName(e.target.value)} /></Field>}
      <Field id={`${id}-note`} label="メモ（任意）"><input id={`${id}-note`} value={note} onChange={e => setNote(e.target.value)} /></Field>
      <div className="lp2-actions">
        <button type="button" className="lp2-button lp2-primary" onClick={submit}>{submitLabel}</button>
        <button type="button" className="lp2-button" onClick={onCancel}>やめる</button>
      </div>
    </fieldset>
  );
}
