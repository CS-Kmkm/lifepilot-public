"use client";

import { useRef, useState, type FormEvent } from "react";
import { buildTime, checkTitle, describeTime, draftFromTime, emptyTimeDraft, parseMinutes, type FieldErrors, type TimeDraft } from "../drafts";
import { Field, TimeFields } from "../fields";
import { formatDate } from "../model";
import { confirmDiscard, useUnsaved } from "../Shell";
import { asPlannedTime, checkNote, draftItems, entryDate, itemsSignature, noteValue, parseItems, plannedText, type ExerciseEntry, type ItemDraft, type ItemErrors, type RecordChanges } from "./exerciseApi";
import { ItemsEditor } from "./ItemsEditor";

type Choice = "planned" | "minutes" | "time";
const choices: [Choice, string][] = [["planned", "予定どおり"], ["minutes", "かかった時間だけ変える"], ["time", "時刻や記録方法を入力し直す"]];
interface Draft { choice: Choice; minutes: string; time: TimeDraft; title: string; note: string; items: ItemDraft[] }
interface Errors { minutes?: string; time: FieldErrors; title?: string; note?: string; items: ItemErrors; itemsMessage: string | null }
const noErrors: Errors = { time: {}, items: {}, itemsMessage: null };
const signature = (draft: Draft) => JSON.stringify([draft.choice, draft.minutes, draft.time, draft.title, draft.note, itemsSignature(draft.items)]);

/**
 * What actually happened, as changes to the plan: nothing for "as planned", one duration for a plan
 * done in another length (30 planned → 20 done sends duration_minutes alone), or a re-entered time.
 * Title, note and items are prefilled from the plan and sent only when the person changed them, so
 * nothing unchanged is retyped and the server takes the rest from the plan's latest version.
 */
export function RecordActualForm({ plan, tz, locked, busy, onSubmit, onCancel }: {
  plan: ExerciseEntry; tz: string; locked: boolean; busy: boolean; onSubmit(changes: RecordChanges): void; onCancel(): void;
}) {
  const date = entryDate(plan.time);
  // UX-04 "運動短縮": a dated plan with an estimate opens on its minutes, so a shorter session is one changed
  // field and no extra choice; confirming it unchanged records the same duration as "予定どおり". A timed or
  // unestimated plan opens as planned, so its clock times or unknown length are never replaced by a guess.
  const estimate = plan.time.kind === "date" ? plan.time.estimated_minutes : null;
  const [initial] = useState<Draft>(() => ({
    choice: estimate === null ? "planned" : "minutes", minutes: estimate === null ? "" : String(estimate),
    time: plan.time.kind === "interval" ? draftFromTime(plan.time, tz)
      : { ...emptyTimeDraft("duration", date, tz), minutes: plan.time.kind === "date" && plan.time.estimated_minutes !== null ? String(plan.time.estimated_minutes) : "" },
    title: plan.title ?? "", note: plan.note ?? "", items: draftItems(plan.items),
  }));
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Errors>(noErrors);
  const [extras, setExtras] = useState(false);
  // Typed minutes are the person's actual, even when they equal the estimate; only the untouched prefill means "as planned".
  const [typedMinutes, setTypedMinutes] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const dirty = signature(draft) !== signature(initial);
  useUnsaved(dirty);
  const set = (patch: Partial<Draft>) => setDraft(current => ({ ...current, ...patch }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const next: Errors = { time: {}, items: {}, itemsMessage: null }, changes: RecordChanges = {};
    if (draft.choice === "minutes") {
      const minutes = parseMinutes(draft.minutes.normalize("NFKC"));
      if (minutes === null) next.minutes = "実際にかかった時間を1〜1440の分数で入力してください。";
      // The untouched estimate is "as planned": no change is sent, so a plan re-compared after its estimate
      // was corrected elsewhere records the latest estimate rather than the one this form opened with.
      else if (typedMinutes || minutes !== estimate) changes.duration_minutes = minutes;
    }
    if (draft.choice === "time") {
      const built = buildTime(draft.time);
      if (built.ok) changes.time = built.value; else next.time = built.errors;
    }
    if (draft.title.trim() !== initial.title.trim()) {
      const error = checkTitle(draft.title, true);
      if (error) next.title = error; else changes.title = draft.title.trim();
    }
    if (draft.note !== initial.note) {
      const error = checkNote(draft.note);
      if (error) next.note = error; else changes.note = noteValue(draft.note);
    }
    if (itemsSignature(draft.items) !== itemsSignature(initial.items)) {
      const parsed = parseItems(draft.items);
      if (parsed.ok) changes.items = parsed.items; else { next.items = parsed.errors; next.itemsMessage = parsed.message; }
    }
    const extraError = !!(next.title || next.note || next.itemsMessage || Object.values(next.items).some(error => Object.keys(error).length > 0));
    if (next.minutes || Object.keys(next.time).length || extraError) {
      setErrors(next);
      if (extraError) setExtras(true);
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true'], .lp2-error[tabindex='-1']")?.focus());
      return;
    }
    setErrors(noErrors);
    onSubmit(changes);
  };
  const minutesDescribed = `record-minutes-hint${errors.minutes ? " record-minutes-error" : ""}`;
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <fieldset className="lp2-fieldset" disabled={locked}>
        <legend>実施した時間</legend>
        <div className="lp2-segmented">
          {choices.map(([value, label]) => (
            <label key={value} htmlFor={`record-choice-${value}`}>
              <input id={`record-choice-${value}`} type="radio" name="record-choice" checked={draft.choice === value} onChange={() => set({ choice: value })} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {draft.choice === "planned" && (
        <p className="lp2-hint" data-testid="record-as-planned">
          予定どおりの実績: {describeTime(asPlannedTime(plan.time))}{plan.time.kind === "date" && plan.time.estimated_minutes === null ? "（予定に見積がないため、時間不明の実績になります）" : ""}
        </p>
      )}
      {draft.choice === "minutes" && (
        <Field id="record-minutes" label="実際にかかった時間（分）" error={errors.minutes}
          hint={`${formatDate(date)}の、時刻なし・時間だけの実績になります。終わった時刻から実際の時刻は推測しません。予定の時間（${plannedText(plan.planned_minutes)}）はそのまま残ります。`}>
          <input id="record-minutes" type="text" inputMode="numeric" autoComplete="off" value={draft.minutes} disabled={locked}
            onChange={event => { setTypedMinutes(true); set({ minutes: event.target.value }); }} aria-invalid={!!errors.minutes} aria-describedby={minutesDescribed} />
        </Field>
      )}
      {draft.choice === "time" && <TimeFields id="record-time" draft={draft.time} onChange={time => set({ time })} modes={["duration", "interval", "unknown"]} errors={errors.time} disabled={locked} />}
      <details className="lp2-exercise-disclosure" open={extras} onToggle={event => setExtras(event.currentTarget.open)}>
        <summary>内容・メモ・種目も変える（任意）</summary>
        <div className="lp2-stack">
          <p className="lp2-hint">変えなかった項目は、予定の内容をそのまま実績に使います。予定そのものは変わりません。</p>
          <Field id="record-title" label="実績の内容" error={errors.title}>
            <input id="record-title" type="text" maxLength={500} autoComplete="off" value={draft.title} disabled={locked} onChange={event => set({ title: event.target.value })}
              aria-invalid={!!errors.title} aria-describedby={errors.title ? "record-title-error" : undefined} />
          </Field>
          <Field id="record-note" label="実績のメモ（任意）" error={errors.note}>
            <textarea id="record-note" maxLength={1000} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })}
              aria-invalid={!!errors.note} aria-describedby={errors.note ? "record-note-error" : undefined} />
          </Field>
          <ItemsEditor id="record-items" items={draft.items} onChange={items => set({ items })} errors={errors.items} message={errors.itemsMessage} disabled={locked} />
        </div>
      </details>
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>記録内容を確認</button>
        <button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>やめる</button>
      </div>
    </form>
  );
}
