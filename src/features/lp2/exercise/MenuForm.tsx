"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { Field } from "../fields";
import { confirmDiscard, useUnsaved } from "../Shell";
import { checkName, checkNote, draftItems, emptyItem, itemsSignature, noteValue, parseItems, type ExerciseMenu, type ItemDraft, type ItemErrors, type MenuContent } from "./exerciseApi";
import { ItemsEditor } from "./ItemsEditor";

export interface MenuDraft { name: string; note: string; items: ItemDraft[] }
export const emptyMenuDraft = (): MenuDraft => ({ name: "", note: "", items: [emptyItem()] });
export const menuDraftOf = (menu: ExerciseMenu): MenuDraft => ({ name: menu.name, note: menu.note ?? "", items: draftItems(menu.items) });
const signature = (draft: MenuDraft) => JSON.stringify([draft.name, draft.note, itemsSignature(draft.items)]);

/**
 * Name, note and ordered items of a reusable menu. Input stays here across refusals, expiry and
 * unknown outcomes; the parent decides what is sent. locked freezes the input (sending, unknown or
 * saved); busy alone disables leaving it while a send is unresolved.
 */
export function MenuForm({ id, initial, baseline = initial, locked, busy, saved = false, submitLabel, onSubmit, cancelLabel, onCancel, children }: {
  id: string; initial: MenuDraft; baseline?: MenuDraft; locked: boolean; busy: boolean; saved?: boolean; submitLabel: string; onSubmit(content: MenuContent): void; cancelLabel: string; onCancel(): void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<{ name?: string; note?: string; items: ItemErrors; message: string | null }>({ items: {}, message: null });
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && signature(draft) !== signature(baseline);
  useUnsaved(dirty);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const name = checkName(draft.name), note = checkNote(draft.note), items = parseItems(draft.items);
    if (name || note || !items.ok) {
      setErrors({ name: name ?? undefined, note: note ?? undefined, items: items.ok ? {} : items.errors, message: items.ok ? null : items.message });
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true'], .lp2-error[id$='-message']")?.focus());
      return;
    }
    setErrors({ items: {}, message: null });
    onSubmit({ name: draft.name.trim(), note: noteValue(draft.note), items: items.items });
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <Field id={`${id}-name`} label="メニュー名" error={errors.name}>
        <input id={`${id}-name`} type="text" required maxLength={500} autoComplete="off" value={draft.name} disabled={locked}
          onChange={event => setDraft({ ...draft, name: event.target.value })} aria-invalid={!!errors.name} aria-describedby={errors.name ? `${id}-name-error` : undefined} />
      </Field>
      <Field id={`${id}-note`} label="メニューのメモ（任意）" error={errors.note}>
        <textarea id={`${id}-note`} maxLength={1000} value={draft.note} disabled={locked}
          onChange={event => setDraft({ ...draft, note: event.target.value })} aria-invalid={!!errors.note} aria-describedby={errors.note ? `${id}-note-error` : undefined} />
      </Field>
      <ItemsEditor id={`${id}-items`} items={draft.items} onChange={items => setDraft({ ...draft, items })} errors={errors.items} message={errors.message} disabled={locked} />
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
        <button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>
      </div>
    </form>
  );
}
