"use client";

import { splitZoned } from "../zoned";
import { deadlineAmbiguity, deadlineKindLabels, deadlineKinds, type DeadlineDraft } from "./deadline";
import { Choices } from "./parts";
import { describedBy, type Errors } from "./values";

const kindOptions = deadlineKinds.map(kind => [kind, deadlineKindLabels[kind]] as const);
const commonZones = ["Asia/Tokyo", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Australia/Sydney"];

/**
 * A Procedure deadline: none, a date (no time is invented), an instant typed as a wall time in an
 * IANA zone, or "a deadline exists but is unknown". A wall time repeated by a transition is chosen
 * explicitly; a skipped one is refused when the form is checked.
 */
export function DeadlineFields({ id, draft, onChange, errors, disabled }: { id: string; draft: DeadlineDraft; onChange(next: DeadlineDraft): void; errors: Errors; disabled: boolean }) {
  const set = (patch: Partial<DeadlineDraft>) => onChange({ ...draft, ...patch });
  const ambiguity = deadlineAmbiguity(draft);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <Choices id={`${id}-kind`} legend="期限" options={kindOptions} value={draft.kind} onChange={kind => set({ kind })} disabled={disabled}
        hint="期限は予定の時間としては数えません。日付だけの期限に時刻は付けません。" />
      {draft.kind === "date" && (
        <div className="lp2-field">
          <label htmlFor={`${id}-date`}>期限の日付</label>
          <input id={`${id}-date`} type="date" value={draft.date} disabled={disabled} onChange={event => set({ date: event.target.value })} aria-invalid={!!errors.deadline} aria-describedby={describedBy(`${id}-date`, errors.deadline)} />
          {errors.deadline && <p id={`${id}-date-error`} className="lp2-error" role="alert">{errors.deadline}</p>}
        </div>
      )}
      {draft.kind === "instant" && (
        <>
          <div className="lp2-row">
            <div className="lp2-field">
              <label htmlFor={`${id}-local-date`}>期限の日付（現地）</label>
              <input id={`${id}-local-date`} type="date" value={draft.localDate} disabled={disabled} onChange={event => set({ localDate: event.target.value, occurrence: "" })} aria-invalid={!!errors.deadline} aria-describedby={describedBy(`${id}-local-date`, errors.deadline)} />
            </div>
            <div className="lp2-field">
              <label htmlFor={`${id}-local-time`}>期限の時刻（現地）</label>
              <input id={`${id}-local-time`} type="time" value={draft.localTime} disabled={disabled} onChange={event => set({ localTime: event.target.value, occurrence: "" })} aria-invalid={!!errors.deadline} aria-describedby={describedBy(`${id}-local-date`, errors.deadline)} />
            </div>
          </div>
          {errors.deadline && <p id={`${id}-local-date-error`} className="lp2-error" role="alert">{errors.deadline}</p>}
          <div className="lp2-field">
            <label htmlFor={`${id}-zone`}>タイムゾーン</label>
            <input id={`${id}-zone`} type="text" list={`${id}-zones`} autoComplete="off" spellCheck={false} value={draft.timezone} disabled={disabled}
              onChange={event => set({ timezone: event.target.value.trim(), occurrence: "" })} aria-invalid={!!errors.deadlineZone} aria-describedby={describedBy(`${id}-zone`, errors.deadlineZone, true)} />
            <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
            <p id={`${id}-zone-hint`} className="lp2-hint">日付と時刻をこの地域の時刻として残し、表示もこの地域の時刻で行います。</p>
            {errors.deadlineZone && <p id={`${id}-zone-error`} className="lp2-error" role="alert">{errors.deadlineZone}</p>}
          </div>
          {ambiguity && (
            <fieldset className="lp2-fieldset lp2-choice" disabled={disabled}>
              <legend>{draft.localTime}は{draft.timezone}で2回あります。どちらですか？</legend>
              <label htmlFor={`${id}-occurrence-earlier`}><input id={`${id}-occurrence-earlier`} type="radio" name={`${id}-occurrence`} checked={draft.occurrence === "earlier"} onChange={() => set({ occurrence: "earlier" })} /> 早い方（UTC{splitZoned(ambiguity.earlier).offset}）</label>
              <label htmlFor={`${id}-occurrence-later`}><input id={`${id}-occurrence-later`} type="radio" name={`${id}-occurrence`} checked={draft.occurrence === "later"} onChange={() => set({ occurrence: "later" })} /> 遅い方（UTC{splitZoned(ambiguity.later).offset}）</label>
            </fieldset>
          )}
        </>
      )}
      {draft.kind === "unknown" && <p className="lp2-hint">期限があることだけを残します。日付が分かったら訂正してください。</p>}
    </div>
  );
}
