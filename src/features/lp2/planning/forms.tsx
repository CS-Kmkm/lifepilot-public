"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { DomainPicker, Field } from "../fields";
import { resolveLocalTime, splitZoned } from "../zoned";
import { confirmDiscard, useUnsaved } from "../Shell";
import {
  buildRoutine, buildTask, routineOccupancyLabels, weekdayName, weekdayOrder,
  type DeadlineDraft, type RoutineContent, type RoutineDraft, type RoutineErrors, type RoutineOccupancy, type TaskContent, type TaskDraft, type TaskErrors,
} from "./planning";

const commonZones = ["Asia/Tokyo", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Australia/Sydney"];
const described = (id: string, hint?: boolean, error?: string) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
/** After errors render, focus the first field that needs attention (opening a closed disclosure first). */
function focusInvalid(form: HTMLFormElement | null) {
  requestAnimationFrame(() => form?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
}

export function DateField({ id, label, value, onChange, hint, error, required, disabled, min }: {
  id: string; label: string; value: string; onChange(next: string): void; hint?: string; error?: string; required?: boolean; disabled?: boolean; min?: string;
}) {
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <input id={id} type="date" value={value} required={required} disabled={disabled} min={min} onChange={event => onChange(event.target.value)}
        aria-invalid={!!error} aria-describedby={described(id, !!hint, error)} />
    </Field>
  );
}

const deadlineKinds: { kind: DeadlineDraft["kind"]; label: string }[] = [
  { kind: "none", label: "設定しない" }, { kind: "unknown", label: "不明として記録" }, { kind: "date", label: "日付で決める" }, { kind: "instant", label: "日時で決める" },
];
/** Deadline: not set, recorded as unknown, a date, or an instant in a named zone. A deadline reserves no time. */
export function DeadlineFields({ id, draft, onChange, error, disabled }: { id: string; draft: DeadlineDraft; onChange(next: DeadlineDraft): void; error?: string; disabled?: boolean }) {
  const set = (patch: Partial<DeadlineDraft>) => onChange({ ...draft, ...patch });
  const resolved = draft.kind === "instant" ? resolveLocalTime(draft.date, draft.time, draft.timezone) : null;
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={disabled}>
      <legend>期限</legend>
      <div className="lp2-segmented">
        {deadlineKinds.map(option => (
          <label key={option.kind} htmlFor={`${id}-kind-${option.kind}`}>
            <input id={`${id}-kind-${option.kind}`} type="radio" name={`${id}-kind`} checked={draft.kind === option.kind} onChange={() => set({ kind: option.kind })} />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      {draft.kind === "none" && <p className="lp2-hint">期限のないタスクとして残します。</p>}
      {draft.kind === "unknown" && <p className="lp2-hint">期限があるかもしれないが日付は分からない、として記録します。「設定しない」とは区別します。</p>}
      {draft.kind === "date" && (
        <DateField id={`${id}-date`} label="期限の日付" value={draft.date} onChange={date => set({ date })} error={error} required />
      )}
      {draft.kind === "instant" && (
        <>
          <div className="lp2-row">
            <DateField id={`${id}-date`} label="期限の日付" value={draft.date} onChange={date => set({ date, choice: "" })} error={error} required />
            <Field id={`${id}-time`} label="期限の時刻">
              <input id={`${id}-time`} type="time" required value={draft.time} onChange={event => set({ time: event.target.value, choice: "" })} aria-invalid={!!error} />
            </Field>
          </div>
          <Field id={`${id}-zone`} label="期限のタイムゾーン" hint="期限の時刻をこの地域の時刻として記録します。">
            <input id={`${id}-zone`} type="text" list={`${id}-zones`} required autoComplete="off" spellCheck={false} value={draft.timezone}
              onChange={event => set({ timezone: event.target.value.trim(), choice: "" })} aria-describedby={`${id}-zone-hint`} />
            <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
          </Field>
          {resolved?.kind === "ambiguous" && (
            <fieldset className="lp2-fieldset lp2-choice">
              <legend>{draft.time}は{draft.timezone}で2回あります。どちらですか？</legend>
              <label htmlFor={`${id}-earlier`}><input id={`${id}-earlier`} type="radio" name={`${id}-choice`} checked={draft.choice === "earlier"} onChange={() => set({ choice: "earlier" })} /> 早い方（UTC{splitZoned(resolved.earlier).offset}）</label>
              <label htmlFor={`${id}-later`}><input id={`${id}-later`} type="radio" name={`${id}-choice`} checked={draft.choice === "later"} onChange={() => set({ choice: "later" })} /> 遅い方（UTC{splitZoned(resolved.later).offset}）</label>
            </fieldset>
          )}
          <p className="lp2-hint">期限は時間の予約ではありません。予定（時間帯）は別に作れます。</p>
        </>
      )}
      {error && draft.kind !== "date" && draft.kind !== "instant" && <p className="lp2-error" role="alert">{error}</p>}
    </fieldset>
  );
}

/**
 * One Task's content. Input stays in this component across refusals, session expiry, refetches and
 * unknown outcomes; input that differs from initial is unsaved until saved is set. compact keeps the
 * optional fields behind one disclosure (quick add), opened by itself when one of them needs attention.
 */
export function TaskForm({ id, initial, submitLabel, locked, saved = false, compact = false, onSubmit, cancelLabel, onCancel, children, extra }: {
  id: string; initial: TaskDraft; submitLabel: string; locked: boolean; saved?: boolean; compact?: boolean; onSubmit(content: TaskContent): void;
  cancelLabel?: string; onCancel?: () => void; children?: ReactNode; extra?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<TaskErrors>({});
  const [open, setOpen] = useState(!compact);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const set = (patch: Partial<TaskDraft>) => setDraft({ ...draft, ...patch });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildTask(draft);
    if (!built.ok) {
      setErrors(built.errors);
      if (Object.keys(built.errors).some(key => key !== "title")) setOpen(true);
      focusInvalid(form.current);
      return;
    }
    setErrors({});
    onSubmit(built.value);
  };
  const optional = (
    <div className="lp2-stack">
      <div className="lp2-row">
        <DateField id={`${id}-intended`} label="予定日（任意）" value={draft.intendedOn} onChange={intendedOn => set({ intendedOn })} hint="空欄なら日付なしのタスクです。" error={errors.intendedOn} disabled={locked} />
        <Field id={`${id}-estimate`} label="見積（分・任意）" hint="空欄は「見積なし」で、0分とは区別します。" error={errors.estimate}>
          <input id={`${id}-estimate`} type="number" inputMode="numeric" min={1} max={1440} step={1} value={draft.estimate} disabled={locked}
            onChange={event => set({ estimate: event.target.value })} aria-invalid={!!errors.estimate} aria-describedby={described(`${id}-estimate`, true, errors.estimate)} />
        </Field>
      </div>
      <DeadlineFields id={`${id}-deadline`} draft={draft.deadline} onChange={deadline => set({ deadline })} error={errors.deadline} disabled={locked} />
      <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={locked} />
      <Field id={`${id}-note`} label="メモ（任意）" error={errors.note}>
        <textarea id={`${id}-note`} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })} aria-invalid={!!errors.note} />
      </Field>
    </div>
  );
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <Field id={`${id}-title`} label="タスク名" error={errors.title}>
        <input id={`${id}-title`} type="text" required maxLength={500} autoComplete="off" value={draft.title} disabled={locked}
          onChange={event => set({ title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={errors.title ? `${id}-title-error` : undefined} />
      </Field>
      {compact ? (
        <details className="lp2-plan-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
          <summary>予定日・見積・期限・領域・メモ（任意）</summary>
          {optional}
        </details>
      ) : optional}
      {extra}
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
        {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
      </div>
    </form>
  );
}

/** One Routine's content and rule; same input rules as TaskForm. */
export function RoutineForm({ id, initial, submitLabel, locked, saved = false, compact = false, onSubmit, cancelLabel, onCancel, children }: {
  id: string; initial: RoutineDraft; submitLabel: string; locked: boolean; saved?: boolean; compact?: boolean; onSubmit(content: RoutineContent): void;
  cancelLabel?: string; onCancel?: () => void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<RoutineErrors>({});
  const [open, setOpen] = useState(!compact);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const set = (patch: Partial<RoutineDraft>) => setDraft({ ...draft, ...patch });
  const setSchedule = (patch: Partial<RoutineDraft["schedule"]>) => setDraft({ ...draft, schedule: { ...draft.schedule, ...patch } });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildRoutine(draft);
    if (!built.ok) {
      setErrors(built.errors);
      if (built.errors.timezone || built.errors.note) setOpen(true);
      focusInvalid(form.current);
      return;
    }
    setErrors({});
    onSubmit(built.value);
  };
  const toggleDay = (day: number, on: boolean) => set({ weekdays: on ? [...draft.weekdays.filter(item => item !== day), day] : draft.weekdays.filter(item => item !== day) });
  const optional = (
    <div className="lp2-stack">
      <Field id={`${id}-zone`} label="タイムゾーン" hint="曜日と日付をこの地域の暦で数えます。" error={errors.timezone}>
        <input id={`${id}-zone`} type="text" list={`${id}-zones`} required autoComplete="off" spellCheck={false} value={draft.timezone} disabled={locked}
          onChange={event => set({ timezone: event.target.value.trim() })} aria-invalid={!!errors.timezone} aria-describedby={described(`${id}-zone`, true, errors.timezone)} />
        <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
      </Field>
      <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={locked} />
      <Field id={`${id}-note`} label="メモ（任意）" error={errors.note}>
        <textarea id={`${id}-note`} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })} aria-invalid={!!errors.note} />
      </Field>
    </div>
  );
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <Field id={`${id}-title`} label="繰返しの名前" error={errors.title}>
        <input id={`${id}-title`} type="text" required maxLength={500} autoComplete="off" value={draft.title} disabled={locked}
          onChange={event => set({ title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={errors.title ? `${id}-title-error` : undefined} />
      </Field>
      <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked}>
        <legend>繰り返し方</legend>
        <div className="lp2-segmented">
          <label htmlFor={`${id}-weekly`}><input id={`${id}-weekly`} type="radio" name={`${id}-kind`} checked={draft.kind === "weekly"} onChange={() => set({ kind: "weekly" })} /><span>曜日で繰り返す</span></label>
          <label htmlFor={`${id}-after`}><input id={`${id}-after`} type="radio" name={`${id}-kind`} checked={draft.kind === "after_completion"} onChange={() => set({ kind: "after_completion" })} /><span>完了した日から数える</span></label>
        </div>
        {draft.kind === "weekly" ? (
          <fieldset className="lp2-plan-weekdays" aria-describedby={errors.weekdays ? `${id}-weekdays-error` : undefined}>
            <legend>曜日</legend>
            <div className="lp2-chips">
              {weekdayOrder.map(day => (
                <label key={day} className="lp2-chip" htmlFor={`${id}-day-${day}`}>
                  <input id={`${id}-day-${day}`} type="checkbox" checked={draft.weekdays.includes(day)} onChange={event => toggleDay(day, event.target.checked)} aria-invalid={!!errors.weekdays} />
                  <span>{weekdayName(day)}</span>
                </label>
              ))}
            </div>
            {errors.weekdays && <p id={`${id}-weekdays-error`} className="lp2-error" role="alert">{errors.weekdays}</p>}
          </fieldset>
        ) : (
          <Field id={`${id}-interval`} label="間隔（日）" hint="前回完了した日からこの日数の後を、次の候補にします。見送りは完了に数えません。" error={errors.interval}>
            <input id={`${id}-interval`} type="number" inputMode="numeric" min={1} max={3660} step={1} required value={draft.interval}
              onChange={event => set({ interval: event.target.value })} aria-invalid={!!errors.interval} aria-describedby={described(`${id}-interval`, true, errors.interval)} />
          </Field>
        )}
        <DateField id={`${id}-anchor`} label="開始日" value={draft.anchorOn} onChange={anchorOn => set({ anchorOn })} required error={errors.anchorOn}
          hint="この日以降の候補から、次の回を一件ずつ用意します。過去の分をまとめて作りません。" />
      </fieldset>
      {draft.kind === "weekly" && (
        <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-schedule`}>
          <legend>予定</legend>
          <label htmlFor={`${id}-schedule-on`}><input id={`${id}-schedule-on`} type="checkbox" checked={draft.schedule.on} onChange={event => setSchedule({ on: event.target.checked })} /> 曜日ごとの回を予定として作る（4週間先まで）</label>
          {draft.schedule.on && <>
            <div className="lp2-row">
              <Field id={`${id}-schedule-time`} label="開始時刻" error={errors.scheduleTime}>
                <input id={`${id}-schedule-time`} type="time" required step={60} value={draft.schedule.startTime} onChange={event => setSchedule({ startTime: event.target.value })}
                  aria-invalid={!!errors.scheduleTime} aria-describedby={errors.scheduleTime ? `${id}-schedule-time-error` : undefined} />
              </Field>
              <Field id={`${id}-schedule-duration`} label="長さ（分）" error={errors.scheduleDuration}>
                <input id={`${id}-schedule-duration`} type="number" inputMode="numeric" min={1} max={1440} step={1} required value={draft.schedule.duration} onChange={event => setSchedule({ duration: event.target.value })}
                  aria-invalid={!!errors.scheduleDuration} aria-describedby={errors.scheduleDuration ? `${id}-schedule-duration-error` : undefined} />
              </Field>
            </div>
            <fieldset className="lp2-segmented">
              <legend>予定の種類</legend>
              {(Object.keys(routineOccupancyLabels) as RoutineOccupancy[]).map(kind => (
                <label key={kind} htmlFor={`${id}-schedule-${kind}`}><input id={`${id}-schedule-${kind}`} type="radio" name={`${id}-schedule-kind`} checked={draft.schedule.occupancy === kind} onChange={() => setSchedule({ occupancy: kind })} /><span>{routineOccupancyLabels[kind]}</span></label>
              ))}
            </fieldset>
            <p className="lp2-hint">今日から4週間先までの回を予定にします。日が進むと続きを足します。時刻や曜日を変えると、これからのまだ使っていない回だけを作り直します（実績を記録した回や個別に直した回はそのまま）。休止すると、まだ使っていない回を取り消します。</p>
          </>}
        </fieldset>
      )}
      {compact ? (
        <details className="lp2-plan-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
          <summary>タイムゾーン・領域・メモ（任意）</summary>
          {optional}
        </details>
      ) : optional}
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
        {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
      </div>
    </form>
  );
}
