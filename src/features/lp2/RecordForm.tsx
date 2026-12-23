"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { buildEntryContent, unsavedInput, type Content, type EntryTimeDraft, type EntryVariant, type FieldErrors, type RecordEntryDraft } from "./drafts";
import { DomainPicker, EntryTimeFields, Field } from "./fields";
import { confirmDiscard, useUnsaved } from "./Shell";
import type { Area } from "@/contracts/lp2-settings";
import { DepthDetails } from "./settings/SettingsContext";

/**
 * Content, time and Domains of one Activity or plan. Input stays in this component
 * across refusals, session expiry, refetches and unknown outcomes; the parent decides what is
 * sent. Input that differs from initial counts as unsaved until saved is set; cancelling asks
 * before discarding it. The parent empties the form by keying it anew.
 */
export function RecordForm({ id, initial, variant, titleLabel, titleRequired = true, submitLabel, continueLabel, locked, saved = false, onSubmit, cancelLabel, onCancel, children, noEstimate = false, options, optionsChanged = false, timeNotice, domainNote, depthArea }: {
  id: string; initial: RecordEntryDraft; variant: EntryVariant; titleLabel: string; titleRequired?: boolean; submitLabel: string; locked: boolean; saved?: boolean;
  /** A second button that saves and stays on the form for the next record; onSubmit then gets next = true. */
  continueLabel?: string;
  onSubmit(content: Content, next: boolean): void; cancelLabel?: string; onCancel?: () => void; children?: ReactNode;
  /** A background plan's date has no estimate field, and a typed estimate is never sent. */
  noEstimate?: boolean;
  /** Choices shown before the time fields, such as a plan's occupancy. */
  options?: ReactNode;
  /** A choice in options differs from its default: unsaved like any typed field. */
  optionsChanged?: boolean;
  /** Advice about the time being typed, shown under the time fields, such as a protected-slot overlap. */
  timeNotice?: (time: EntryTimeDraft) => ReactNode;
  /** A sentence about the Domains the form started with, shown under the Domain field. */
  domainNote?: ReactNode;
  /** The area the form was opened for: at its 差分だけ (#218) the Domains go behind 「詳しく入力」. None: always open. */
  depthArea?: Area;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<FieldErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const dirty = unsavedInput(draft, initial, saved, optionsChanged);
  useUnsaved(dirty);
  const entry = { variant, noEstimate };
  const domains = <>
    <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => setDraft({ ...draft, domains })} disabled={locked} />
    {domainNote}
  </>;
  const submit = (next: boolean) => {
    if (locked) return;
    const built = buildEntryContent(draft, entry, titleRequired);
    if (!built.ok) {
      setErrors(built.errors);
      // Move focus to the first field that needs attention after the errors render.
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
      return;
    }
    setErrors({});
    onSubmit(built.value, next);
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={(event: FormEvent) => { event.preventDefault(); submit(false); }} noValidate>
      <Field id={`${id}-title`} label={titleLabel} error={errors.title}>
        <input id={`${id}-title`} type="text" required={titleRequired} maxLength={500} autoComplete="off" value={draft.title} disabled={locked}
          onChange={event => setDraft({ ...draft, title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={errors.title ? `${id}-title-error` : undefined} />
      </Field>
      {options}
      <EntryTimeFields id={`${id}-time`} draft={draft.time} onChange={time => setDraft({ ...draft, time })} options={entry} errors={errors} disabled={locked} />
      {timeNotice?.(draft.time)}
      {depthArea ? <DepthDetails area={depthArea}>{domains}</DepthDetails> : domains}
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
        {continueLabel && <button type="button" className="lp2-button" disabled={locked} onClick={() => submit(true)}>{continueLabel}</button>}
        {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
      </div>
    </form>
  );
}
