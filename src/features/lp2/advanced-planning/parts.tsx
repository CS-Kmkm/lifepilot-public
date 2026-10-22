"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Outcome, RecordRef } from "../api";
import { sameRefs } from "../detail";
import type { DiffRow } from "../drafts";
import { DiffTable } from "../fields";
import type { DateChoice } from "./values";
import { describedBy } from "./values";
import "./advanced.css";

/** Reach the mounted create form without discarding a draft or an unresolved operation. */
export function focusCreateForm(id: "goal" | "procedure") {
  const input = document.getElementById(`${id}-create-title`);
  const target = input instanceof HTMLInputElement && input.getClientRects().length && !input.disabled ? input : document.getElementById(`${id}-create-heading`);
  target?.scrollIntoView({ block: "center" });
  target?.focus({ preventScroll: true });
}

/** An action card whose heading takes focus when it opens and again when its step changes (edit → confirm). */
export function PanelCard({ id, title, step, testId, children, focusOnOpen = true }: { id: string; title: string; step: string; testId?: string; children: ReactNode; focusOnOpen?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // A form that is part of the page from the start (a workspace create) takes focus only when its step changes.
  const shown = useRef<string | null>(focusOnOpen ? null : step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    heading.current?.focus();
  }, [step]);
  return (
    <section className="lp2-card lp2-stack lp2-ap-panel" aria-labelledby={`${id}-heading`} data-testid={testId}>
      <h2 id={`${id}-heading`} ref={heading} tabIndex={-1}>{title}</h2>
      {children}
    </section>
  );
}

/**
 * Where focus goes back after a panel closes: the button that opened it, else a fallback (the
 * page heading) when that button is gone, e.g. after a retire removed the action.
 */
export function useFocusReturn(fallback: string) {
  const [target, setTarget] = useState<{ opener: string } | null>(null);
  useEffect(() => {
    if (!target) return;
    // A button disabled while the page reads again cannot take focus; the heading takes it instead.
    const opener = document.getElementById(target.opener);
    (opener && !(opener as HTMLButtonElement).disabled ? opener : document.getElementById(fallback))?.focus();
  }, [target, fallback]);
  return useCallback((opener: string) => setTarget({ opener }), []);
}

/**
 * What an open action started from. Its refs are what the write sends, so a later read never
 * silently turns it into a write against newer data; rebase adopts the latest read explicitly.
 */
export function useFrozen<T>(latest: T, refsOf: (value: T) => RecordRef[]) {
  const [base, setBase] = useState(latest);
  return { base, drifted: !sameRefs(refsOf(base), refsOf(latest)), rebase: () => setBase(latest) };
}

/** Loading and failure of a read inside a page section or panel; the content renders only on success. */
export function InlineLoad<T>({ outcome, noun, onReload, children }: { outcome: Outcome<T> | null; noun: string; onReload(): void; children(data: T): ReactNode }) {
  if (outcome === null) return <p role="status" className="lp2-muted">読み込んでいます…</p>;
  if (outcome.kind === "ok") return <>{children(outcome.data)}</>;
  if (outcome.kind === "unauthenticated") return <p role="status" className="lp2-muted">ログインすると表示します。</p>;
  return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{outcome.kind === "not_found" ? `${noun}が見つかりません。` : outcome.kind === "rejected" ? outcome.message : `${noun}を読み込めませんでした。`}</p>
      <div><button type="button" className="lp2-button" onClick={onReload}>もう一度読み込む</button></div>
    </div>
  );
}

export function TextInput({ id, label, value, onChange, error, hint, disabled, required, inputMode, maxLength }: {
  id: string; label: string; value: string; onChange(next: string): void; error?: string; hint?: string; disabled?: boolean; required?: boolean; inputMode?: "decimal" | "numeric" | "text"; maxLength?: number;
}) {
  return (
    <div className="lp2-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="text" value={value} disabled={disabled} required={required} inputMode={inputMode} maxLength={maxLength} autoComplete="off"
        onChange={event => onChange(event.target.value)} aria-invalid={!!error} aria-describedby={describedBy(id, error, !!hint)} />
      {hint && <p id={`${id}-hint`} className="lp2-hint">{hint}</p>}
      {error && <p id={`${id}-error`} className="lp2-error" role="alert">{error}</p>}
    </div>
  );
}
export function NoteInput({ id, value, onChange, error, disabled, label = "メモ（任意）" }: { id: string; value: string; onChange(next: string): void; error?: string; disabled?: boolean; label?: string }) {
  return (
    <div className="lp2-field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} value={value} disabled={disabled} rows={3} onChange={event => onChange(event.target.value)} aria-invalid={!!error} aria-describedby={describedBy(id, error)} />
      {error && <p id={`${id}-error`} className="lp2-error" role="alert">{error}</p>}
    </div>
  );
}

/** One choice of a small fixed set as radio buttons; every id derives from the group id. */
export function Choices<T extends string>({ id, legend, options, value, onChange, error, disabled, hint }: {
  id: string; legend: string; options: readonly (readonly [T, string])[]; value: NoInfer<T> | ""; onChange(next: NoInfer<T>): void; error?: string; disabled?: boolean; hint?: string;
}) {
  return (
    <fieldset className="lp2-fieldset" disabled={disabled}>
      <legend>{legend}</legend>
      <div className="lp2-segmented">
        {options.map(([option, label]) => (
          <label key={option} htmlFor={`${id}-${option}`}>
            <input id={`${id}-${option}`} type="radio" name={id} checked={value === option} onChange={() => onChange(option)} aria-describedby={describedBy(id, error, !!hint)} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {hint && <p id={`${id}-hint`} className="lp2-hint">{hint}</p>}
      {error && <p id={`${id}-error`} className="lp2-error" role="alert">{error}</p>}
    </fieldset>
  );
}

/**
 * A date that is stated, or deliberately left open ("unknown" or "none"). The open choice is never
 * replaced by today; the today button only fills the field when pressed.
 */
export function DateChoiceField({ id, legend, knownLabel, openLabel, value, onChange, error, disabled, today }: {
  id: string; legend: string; knownLabel: string; openLabel: string; value: DateChoice; onChange(next: DateChoice): void; error?: string; disabled?: boolean; today?: string;
}) {
  // Until a mode is chosen there is no date input, so the error describes the two choices.
  const choiceError = error && value.mode !== "known" ? `${id}-date-error` : undefined;
  return (
    <fieldset className="lp2-fieldset lp2-ap-date" disabled={disabled}>
      <legend>{legend}</legend>
      <div className="lp2-segmented">
        <label htmlFor={`${id}-known`}><input id={`${id}-known`} type="radio" name={`${id}-mode`} checked={value.mode === "known"} onChange={() => onChange({ ...value, mode: "known" })} aria-describedby={choiceError} /><span>{knownLabel}</span></label>
        <label htmlFor={`${id}-open`}><input id={`${id}-open`} type="radio" name={`${id}-mode`} checked={value.mode === "open"} onChange={() => onChange({ ...value, mode: "open" })} aria-describedby={choiceError} /><span>{openLabel}</span></label>
      </div>
      {value.mode === "known" && (
        <div className="lp2-field">
          <label htmlFor={`${id}-date`}>{legend}（日付）</label>
          <div className="lp2-ap-inline">
            <input id={`${id}-date`} type="date" value={value.date} onChange={event => onChange({ mode: "known", date: event.target.value })} aria-invalid={!!error} aria-describedby={describedBy(`${id}-date`, error)} />
            {today && <button type="button" className="lp2-button lp2-quiet" onClick={() => onChange({ mode: "known", date: today })}>今日の日付を入れる</button>}
          </div>
        </div>
      )}
      {error && <p id={`${id}-date-error`} className="lp2-error" role="alert">{error}</p>}
    </fieldset>
  );
}

/** Rows shown so far against the Query's count of every match, and the continuation, if any. */
export function PageFooter({ shown, total, cursor, busy, error, more, noun }: { shown: number; total: number; cursor: string | null; busy: boolean; error: string; more(): void; noun: string }) {
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p className="lp2-hint" data-testid="page-count">{cursor || shown < total ? `全${total}件のうち${shown}件の${noun}を表示しています。` : `全${total}件の${noun}`}</p>
      {error && <p role="alert" className="lp2-error">{error}</p>}
      {cursor && <div><button type="button" className="lp2-button" onClick={more} disabled={busy}>{busy ? "読み込んでいます…" : "さらに表示"}</button></div>}
    </div>
  );
}

/** What a new record will hold, for the check before a create. */
export function Summary({ caption, items, testId }: { caption: string; items: readonly (readonly [string, string])[]; testId?: string }) {
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid={testId}>
      <h3>{caption}</h3>
      <dl className="lp2-facts">{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </div>
  );
}

/**
 * The final check before a write: the comparison (or, for a create, the new record's content),
 * what the write does and keeps, and the send. Without a change there is nothing to send.
 */
export function ConfirmStep({ caption, rows, summary, effects, status, sendLabel, onSend, onBack, backLabel = "入力に戻る", disabled, danger, requireChange = true, locked }: {
  caption: string; rows?: DiffRow[]; summary?: readonly (readonly [string, string])[]; effects: ReactNode; status: ReactNode; sendLabel: string; onSend(): void; onBack(): void;
  backLabel?: string; disabled: boolean; danger?: boolean; requireChange?: boolean; locked: boolean;
}) {
  const changed = !requireChange || !!summary || (rows ?? []).some(row => row.changed);
  return (
    <div className="lp2-stack">
      {rows && <DiffTable rows={rows} caption={caption} />}
      {summary && <Summary caption={caption} items={summary} testId="create-summary" />}
      {changed ? (
        <>
          <div className="lp2-stack lp2-stack-tight">{effects}</div>
          {status}
          <div className="lp2-actions">
            <button type="button" className={danger ? "lp2-button lp2-danger" : "lp2-button lp2-primary"} onClick={onSend} disabled={disabled}>{sendLabel}</button>
            <button type="button" className="lp2-button" onClick={onBack} disabled={locked}>{backLabel}</button>
          </div>
        </>
      ) : (
        <>
          <p role="status">変更がありません。</p>
          <div className="lp2-actions"><button type="button" className="lp2-button" onClick={onBack}>{backLabel}</button></div>
        </>
      )}
    </div>
  );
}

export function EditActions({ submitLabel, onCancel, locked }: { submitLabel: string; onCancel(): void; locked: boolean }) {
  return (
    <div className="lp2-actions">
      <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
      <button type="button" className="lp2-button lp2-quiet" onClick={onCancel} disabled={locked}>やめる</button>
    </div>
  );
}
