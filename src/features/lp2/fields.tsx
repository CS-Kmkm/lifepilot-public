"use client";

import type { ReactNode } from "react";
import { domainLabels, domains, type Domain } from "./model";
import { isValidTimezone, localPartsIn, resolveLocalTime, splitZoned } from "./zoned";
import { entryEndDate, entryPreview, hasLengthField, type DiffRow, type EntryOptions, type EntryTimeDraft, type FieldErrors, type TimeDraft, type TimeMode } from "./drafts";
import type { Phase } from "./hooks";

const modeLabels: Record<TimeMode, string> = { duration: "時間だけ（分）", interval: "開始と終了の時刻", unknown: "時間は不明", date: "日付だけ（見積は任意）" };
const commonZones = ["Asia/Tokyo", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Australia/Sydney"];

export function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className="lp2-field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && <p id={`${id}-hint`} className="lp2-hint">{hint}</p>}
      {error && <p id={`${id}-error`} className="lp2-error" role="alert">{error}</p>}
    </div>
  );
}
const described = (id: string, hint?: string, error?: string) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;

export function DomainPicker({ id, value, onChange, disabled }: { id: string; value: Domain[]; onChange(next: Domain[]): void; disabled?: boolean }) {
  const toggle = (domain: Domain, on: boolean) => onChange(domains.filter(item => item === domain ? on : value.includes(item)));
  return (
    <fieldset className="lp2-fieldset" disabled={disabled}>
      <legend>領域（任意・複数選べます）</legend>
      <div className="lp2-chips">
        {domains.map(domain => (
          <label key={domain} className="lp2-chip" htmlFor={`${id}-${domain}`}>
            <input id={`${id}-${domain}`} type="checkbox" checked={value.includes(domain)} onChange={event => toggle(domain, event.target.checked)} />
            <span>{domainLabels[domain]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ChoiceFor({ id, label, date, time, timezone, value, onChange }: { id: string; label: string; date: string; time: string; timezone: string; value: string; onChange(next: "earlier" | "later"): void }) {
  const resolved = resolveLocalTime(date, time, timezone);
  if (resolved.kind !== "ambiguous") return null;
  const offset = (text: string) => splitZoned(text).offset;
  return (
    <fieldset className="lp2-fieldset lp2-choice">
      <legend>{label}の{time}は{timezone}で2回あります。どちらですか？</legend>
      <label htmlFor={`${id}-earlier`}><input id={`${id}-earlier`} type="radio" name={id} checked={value === "earlier"} onChange={() => onChange("earlier")} /> 早い方（UTC{offset(resolved.earlier)}）</label>
      <label htmlFor={`${id}-later`}><input id={`${id}-later`} type="radio" name={id} checked={value === "later"} onChange={() => onChange("later")} /> 遅い方（UTC{offset(resolved.later)}）</label>
    </fieldset>
  );
}

/** Time entry for Activities (duration/interval/unknown) and plans (date/interval). */
export function TimeFields({ id, draft, onChange, modes, errors, disabled, noEstimate = false }: { id: string; draft: TimeDraft; onChange(next: TimeDraft): void; modes: TimeMode[]; errors: FieldErrors; disabled?: boolean; noEstimate?: boolean }) {
  const set = (patch: Partial<TimeDraft>) => onChange({ ...draft, ...patch });
  const plan = modes.includes("date");
  return (
    <div className="lp2-stack">
      {modes.length > 1 && (
        <fieldset className="lp2-fieldset" disabled={disabled}>
          <legend>{plan ? "予定の時間" : "時間の記録方法"}</legend>
          <div className="lp2-segmented">
            {modes.map(mode => (
              <label key={mode} htmlFor={`${id}-mode-${mode}`}>
                <input id={`${id}-mode-${mode}`} type="radio" name={`${id}-mode`} checked={draft.mode === mode}
                  onChange={() => set({ mode, ...(mode === "interval" && !draft.startTime ? { startDate: draft.date, endDate: draft.date } : {}) })} />
                <span>{plan && mode === "interval" ? noEstimate ? "時間帯（予約しない）" : "時間帯を予約" : modeLabels[mode]}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {draft.mode !== "interval" && (
        <div className="lp2-row">
          <Field id={`${id}-date`} label="日付" error={errors.date}>
            <input id={`${id}-date`} type="date" required value={draft.date} disabled={disabled} onChange={event => set({ date: event.target.value })} aria-describedby={described(`${id}-date`, undefined, errors.date)} aria-invalid={!!errors.date} />
          </Field>
          {(draft.mode === "duration" || (draft.mode === "date" && !noEstimate)) && (
            <Field id={`${id}-minutes`} label={draft.mode === "duration" ? "かかった時間（分）" : "見積（分・任意）"} error={errors.minutes}>
              <input id={`${id}-minutes`} type="number" inputMode="numeric" min={1} max={1440} step={1} required={draft.mode === "duration"} value={draft.minutes} disabled={disabled}
                onChange={event => set({ minutes: event.target.value })} aria-describedby={described(`${id}-minutes`, undefined, errors.minutes)} aria-invalid={!!errors.minutes} />
            </Field>
          )}
        </div>
      )}
      {draft.mode === "unknown" && <p className="lp2-hint">時刻も長さも分からない記録として残します。時間の合計には入れず、件数で数えます。</p>}
      {draft.mode === "duration" && <p className="lp2-hint">時刻は記録しません。時刻のある記録とは別に合計します。</p>}
      {draft.mode === "interval" && (
        <>
          <div className="lp2-row">
            <Field id={`${id}-start-date`} label="開始日" error={errors.start}>
              <input id={`${id}-start-date`} type="date" required value={draft.startDate} disabled={disabled} onChange={event => set({ startDate: event.target.value, startChoice: "", ...(draft.endDate === draft.startDate ? { endDate: event.target.value, endChoice: "" } : {}) })} aria-invalid={!!errors.start} aria-describedby={described(`${id}-start-date`, undefined, errors.start)} />
            </Field>
            <Field id={`${id}-start-time`} label="開始時刻">
              <input id={`${id}-start-time`} type="time" required value={draft.startTime} disabled={disabled} onChange={event => set({ startTime: event.target.value, startChoice: "" })} aria-invalid={!!errors.start} />
            </Field>
          </div>
          <ChoiceFor id={`${id}-start-choice`} label="開始" date={draft.startDate} time={draft.startTime} timezone={draft.timezone} value={draft.startChoice} onChange={startChoice => set({ startChoice })} />
          <div className="lp2-row">
            <Field id={`${id}-end-date`} label="終了日" error={errors.end}>
              <input id={`${id}-end-date`} type="date" required value={draft.endDate} disabled={disabled} onChange={event => set({ endDate: event.target.value, endChoice: "" })} aria-invalid={!!errors.end} aria-describedby={described(`${id}-end-date`, undefined, errors.end)} />
            </Field>
            <Field id={`${id}-end-time`} label="終了時刻">
              <input id={`${id}-end-time`} type="time" required value={draft.endTime} disabled={disabled} onChange={event => set({ endTime: event.target.value, endChoice: "" })} aria-invalid={!!errors.end} />
            </Field>
          </div>
          <ChoiceFor id={`${id}-end-choice`} label="終了" date={draft.endDate} time={draft.endTime} timezone={draft.timezone} value={draft.endChoice} onChange={endChoice => set({ endChoice })} />
          <Field id={`${id}-timezone`} label="タイムゾーン" hint="開始・終了の時刻をこの地域の時刻として記録します。" error={errors.timezone}>
            <input id={`${id}-timezone`} type="text" list={`${id}-zones`} required autoComplete="off" spellCheck={false} value={draft.timezone} disabled={disabled}
              onChange={event => set({ timezone: event.target.value.trim(), startChoice: "", endChoice: "" })} aria-describedby={described(`${id}-timezone`, "hint", errors.timezone)} aria-invalid={!!errors.timezone} />
            <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
          </Field>
        </>
      )}
    </div>
  );
}

/** The zone the times are read in, folded away until the person wants another (the sleep form's pattern). */
function ZoneFold({ id, value, error, disabled, onChange }: { id: string; value: string; error?: string; disabled?: boolean; onChange(next: string): void }) {
  return (
    <details className="lp2-fold" open={!!error || undefined}>
      <summary>タイムゾーン: <span className="lp2-fold-value">{value || "未入力"}</span></summary>
      <Field id={`${id}-timezone`} label="タイムゾーン" hint="開始・終了の時刻をこの地域の時刻として記録します。" error={error}>
        <input id={`${id}-timezone`} type="text" list={`${id}-zones`} required autoComplete="off" spellCheck={false} value={value} disabled={disabled}
          onChange={event => onChange(event.target.value.trim())} aria-describedby={described(`${id}-timezone`, "hint", error)} aria-invalid={!!error} />
        <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
      </Field>
    </details>
  );
}

/**
 * Time entry of the Activity and plan forms (#211): no mode choice. The date, the length (a plan's optional
 * estimate) and optional start and end times; the kind of time follows what is filled (drafts.ts entryShape).
 * Start and end make the length; one time and the length make the other time. The end date is typed only under
 * 日をまたぐ, and an end before the start is otherwise on the next day. The zone is folded away.
 */
export function EntryTimeFields({ id, draft, onChange, options, errors, disabled }: { id: string; draft: EntryTimeDraft; onChange(next: EntryTimeDraft): void; options: EntryOptions; errors: FieldErrors; disabled?: boolean }) {
  const set = (patch: Partial<EntryTimeDraft>) => onChange({ ...draft, ...patch });
  const unknown = options.variant === "activity" && draft.unknown;
  const timesOff = disabled || unknown;
  const length = hasLengthField(options);
  const both = !!draft.startTime && !!draft.endTime;
  const preview = entryPreview(draft, options);
  const lengthLabel = options.variant === "plan" ? "見積（分・任意）" : "長さ（分）";
  const optional = options.variant === "interval" ? "" : "（任意）";
  /** The wall clock now in the form's zone, or null while the zone is not valid. */
  const now = () => isValidTimezone(draft.timezone) ? localPartsIn(Date.now(), draft.timezone) : null;
  const startNow = () => {
    const at = now();
    if (at) set({ date: at.date, startTime: at.time, startChoice: "", ...(draft.crossDay ? {} : { endDate: at.date }) });
  };
  const endNow = () => {
    const at = now();
    if (!at) return;
    if (!draft.startTime) { set({ date: at.date, endTime: at.time, endChoice: "", crossDay: false, endDate: at.date }); return; }
    const closed = { ...draft, endTime: at.time, endChoice: "" as const, crossDay: false };
    set(entryEndDate(closed) === at.date ? closed : { ...closed, crossDay: true, endDate: at.date });
  };
  const describedNote = preview.note ? `${id}-derived` : undefined;
  return (
    <div className="lp2-stack">
      <div className="lp2-row">
        <Field id={`${id}-date`} label="日付" error={errors.date}>
          <input id={`${id}-date`} type="date" required value={draft.date} disabled={disabled}
            onChange={event => set({ date: event.target.value, startChoice: "", endChoice: "", ...(draft.crossDay ? {} : { endDate: event.target.value }) })}
            aria-describedby={described(`${id}-date`, undefined, errors.date)} aria-invalid={!!errors.date} />
        </Field>
        {length && (
          <Field id={`${id}-minutes`} label={lengthLabel} hint={both && !unknown && preview.minutes !== null ? "開始と終了の時刻から計算しています。" : undefined} error={errors.minutes}>
            <input id={`${id}-minutes`} type="number" inputMode="numeric" min={1} max={1440} step={1} disabled={timesOff}
              readOnly={both} value={both ? preview.minutes === null ? "" : String(preview.minutes) : draft.minutes}
              onChange={event => { if (!both) set({ minutes: event.target.value }); }}
              aria-describedby={described(`${id}-minutes`, both && !unknown && preview.minutes !== null ? "hint" : undefined, errors.minutes)} aria-invalid={!!errors.minutes} />
          </Field>
        )}
      </div>
      <div className="lp2-row">
        <Field id={`${id}-start-time`} label={`開始時刻${optional}`} error={errors.start}>
          <div className="lp2-inline">
            <input id={`${id}-start-time`} type="time" required={!optional} value={draft.startTime} disabled={timesOff} onChange={event => set({ startTime: event.target.value, startChoice: "" })}
              aria-invalid={!!errors.start} aria-describedby={[errors.start && `${id}-start-time-error`, describedNote].filter(Boolean).join(" ") || undefined} />
            <button type="button" className="lp2-button lp2-quiet" disabled={timesOff} onClick={startNow}>今から</button>
          </div>
        </Field>
        <Field id={`${id}-end-time`} label={`終了時刻${optional}`} error={errors.end}>
          <div className="lp2-inline">
            <input id={`${id}-end-time`} type="time" required={!optional} value={draft.endTime} disabled={timesOff} onChange={event => set({ endTime: event.target.value, endChoice: "" })}
              aria-invalid={!!errors.end} aria-describedby={[errors.end && `${id}-end-time-error`, describedNote].filter(Boolean).join(" ") || undefined} />
            <button type="button" className="lp2-button lp2-quiet" disabled={timesOff} onClick={endNow}>今まで</button>
          </div>
        </Field>
      </div>
      {preview.note && !unknown && <p id={`${id}-derived`} className="lp2-hint" data-testid={`${id}-derived`}>{preview.note}</p>}
      {!unknown && <ChoiceFor id={`${id}-start-choice`} label="開始" date={draft.date} time={draft.startTime} timezone={draft.timezone} value={draft.startChoice} onChange={startChoice => set({ startChoice })} />}
      {!unknown && draft.endTime && <ChoiceFor id={`${id}-end-choice`} label="終了" date={entryEndDate(draft)} time={draft.endTime} timezone={draft.timezone} value={draft.endChoice} onChange={endChoice => set({ endChoice })} />}
      {!unknown && (
        <details className="lp2-fold" open={draft.crossDay} onToggle={event => {
          const open = event.currentTarget.open;
          if (open !== draft.crossDay) set(open ? { crossDay: true, endDate: entryEndDate(draft), endChoice: "" } : { crossDay: false, endChoice: "" });
        }}>
          <summary>日をまたぐ</summary>
          <Field id={`${id}-end-date`} label="終了日">
            <input id={`${id}-end-date`} type="date" value={draft.endDate} disabled={timesOff || !draft.crossDay} onChange={event => set({ endDate: event.target.value, endChoice: "" })} />
          </Field>
        </details>
      )}
      {!unknown && <ZoneFold id={id} value={draft.timezone} error={errors.timezone} disabled={disabled} onChange={timezone => set({ timezone, startChoice: "", endChoice: "" })} />}
      {options.variant === "activity" && (
        <div className="lp2-stack lp2-stack-tight">
          <div className="lp2-chips">
            <label className="lp2-chip" htmlFor={`${id}-unknown`}>
              <input id={`${id}-unknown`} type="checkbox" checked={draft.unknown} disabled={disabled} onChange={event => set({ unknown: event.target.checked })} />
              <span>時間は分からない</span>
            </label>
          </div>
          {unknown && <p className="lp2-hint">時刻も長さも分からない記録として残します。時間の合計には入れず、件数で数えます。</p>}
        </div>
      )}
    </div>
  );
}

export function DiffTable({ rows, caption }: { rows: DiffRow[]; caption: string }) {
  return (
    <div className="lp2-table-wrap">
      <table className="lp2-table lp2-diff">
        <caption>{caption}</caption>
        <thead><tr><th scope="col">項目</th><th scope="col">変更前</th><th scope="col">変更後</th></tr></thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.label} className={row.changed ? "lp2-changed" : undefined}>
              <th scope="row">{row.label}{row.changed && <span className="lp2-badge">変更</span>}</th><td>{row.before}</td><td>{row.after}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const conflictAdvice = "ほかの操作でこの記録が変わっています。入力は残しています。最新の内容を読み込み、確認してからもう一度保存してください。";
const conflictCodes = new Set(["food_conflict", "finance_conflict", "household_consumption_conflict", "household_conflict", "wardrobe_conflict", "outfit_selection_conflict", "health_conflict", "exercise_conflict", "planning_conflict", "revision_conflict", "activity_conflict", "schedule_conflict"]);
/** The state of the last Command and the next action it allows. */
/** conflictFirst leads a conflict with the change itself (task recovery); elsewhere the server reason, which may be a refusal, comes first. */
export function CommandStatus({ phase, onRetry, onResolve, onReload, success, conflictFirst = false }: { phase: Phase; onRetry(): void; onResolve(): void; onReload?: () => void; success?: ReactNode; conflictFirst?: boolean }) {
  switch (phase.kind) {
    case "idle": return null;
    case "sending": return <p role="status" className="lp2-notice">保存しています…</p>;
    case "done": return success ? <div role="status" className="lp2-notice lp2-success">{success}</div> : null;
    case "auth": return <p role="alert" className="lp2-notice lp2-warn">ログインの有効期限が切れたため、保存していません。入力はそのまま残っています。ログイン後に、同じボタンでもう一度保存してください。</p>;
    case "rejected": return (
      <div role="alert" className="lp2-notice lp2-warn">
        {conflictFirst && conflictCodes.has(phase.code) ? <>
          <p>{conflictAdvice}</p>
          {phase.code !== "revision_conflict" && <p>{phase.message}</p>}
        </> : <>
          <p>{phase.message}</p>
          {conflictCodes.has(phase.code) && <p>{conflictAdvice}</p>}
        </>}
        {phase.code === "not_found" && <p>対象の記録が見つかりません。一覧から開き直してください。</p>}
        {conflictCodes.has(phase.code) && onReload && <button type="button" className="lp2-button" onClick={onReload}>最新の内容を読み込む</button>}
      </div>
    );
    case "unknown": return (
      <div role="alert" className="lp2-notice lp2-warn">
        <p>{phase.message}</p>
        <div className="lp2-actions">
          <button type="button" className="lp2-button lp2-primary" onClick={onRetry} disabled={phase.checking}>同じ操作で再試行</button>
          <button type="button" className="lp2-button" onClick={onResolve} disabled={phase.checking}>{phase.checking ? "確認しています…" : "保存されたか確認する"}</button>
        </div>
      </div>
    );
  }
}

export function Notices({ notices }: { notices: string[] }) {
  if (!notices.length) return null;
  return <div role="status" className="lp2-notice">{notices.map(text => <p key={text}>{text}</p>)}</div>;
}
