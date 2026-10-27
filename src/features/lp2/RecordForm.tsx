"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { buildContent, unsavedInput, type Content, type FieldErrors, type RecordDraft, type TimeDraft, type TimeMode } from "./drafts";
import { DomainPicker, Field, TimeFields } from "./fields";
import { confirmDiscard, useUnsaved } from "./Shell";

/**
 * Content, time and Domains of one Activity or plan. Input stays in this component
 * across refusals, session expiry, refetches and unknown outcomes; the parent decides what is
 * sent. Input that differs from initial counts as unsaved until saved is set; cancelling asks
 * before discarding it.
 */
export function RecordForm({ id, initial, modes, titleLabel, titleRequired = true, submitLabel, locked, saved = false, onSubmit, cancelLabel, onCancel, children, noEstimate = false, options, optionsChanged = false, timeNotice }: {
  id: string; initial: RecordDraft; modes: TimeMode[]; titleLabel: string; titleRequired?: boolean; submitLabel: string; locked: boolean; saved?: boolean;
  onSubmit(content: Content): void; cancelLabel?: string; onCancel?: () => void; children?: ReactNode;
  /** A background plan's date has no estimate field, and a typed estimate is never sent. */
  noEstimate?: boolean;
  /** Choices shown before the time fields, such as a plan's occupancy. */
  options?: ReactNode;
  /** A choice in options differs from its default: unsaved like any typed field. */
  optionsChanged?: boolean;
  /** Advice about the time being typed, shown under the time fields, such as a protected-slot overlap. */
  timeNotice?: (time: TimeDraft) => ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<FieldErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const dirty = unsavedInput(draft, initial, saved, optionsChanged);
  useUnsaved(dirty);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildContent(noEstimate ? { ...draft, time: { ...draft.time, minutes: "" } } : draft, titleRequired);
    if (!built.ok) {
      setErrors(built.errors);
      // Move focus to the first field that needs attention after the errors render.
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
      return;
    }
    setErrors({});
    onSubmit(built.value);
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <Field id={`${id}-title`} label={titleLabel} error={errors.title}>
        <input id={`${id}-title`} type="text" required={titleRequired} maxLength={500} autoComplete="off" value={draft.title} disabled={locked}
          onChange={event => setDraft({ ...draft, title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={errors.title ? `${id}-title-error` : undefined} />
      </Field>
      {options}
      <TimeFields id={`${id}-time`} draft={draft.time} onChange={time => setDraft({ ...draft, time })} modes={modes} errors={errors} disabled={locked} noEstimate={noEstimate} />
      {timeNotice?.(draft.time)}
      <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => setDraft({ ...draft, domains })} disabled={locked} />
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
        {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
      </div>
    </form>
  );
}
