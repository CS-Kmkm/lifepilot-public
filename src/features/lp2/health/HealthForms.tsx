"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Choice } from "../drafts";
import { Field } from "../fields";
import { formatDate, isLocalDate } from "../model";
import { confirmDiscard, useUnsaved } from "../Shell";
import { DepthDetails, useDepthFolded } from "../settings/SettingsContext";
import { resolveLocalTime, splitZoned } from "../zoned";
import {
  buildMeasurement, buildSleep, conditionLabels, metricLabels, metrics, metricUnits, qualityLabels, unitText,
  type MeasurementContent, type MeasurementDraft, type MeasurementErrors, type Quality, type SleepDraft, type SleepEntry, type SleepErrors,
} from "./healthModel";
import "./health.css";

const commonZones = ["Asia/Tokyo", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Australia/Sydney"];
const described = (...ids: (string | false | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;
const scale = ["1", "2", "3", "4", "5"] as const;

/** A wall time that occurs twice in the zone: the person picks which, never a guessed offset. */
function RepeatChoice({ id, label, date, time, timezone, value, onChange, disabled }: { id: string; label: string; date: string; time: string; timezone: string; value: Choice; onChange(next: Choice): void; disabled?: boolean }) {
  const resolved = resolveLocalTime(date, time, timezone);
  if (resolved.kind !== "ambiguous") return null;
  const offset = (text: string) => splitZoned(text).offset;
  return (
    <fieldset className="lp2-fieldset lp2-choice" disabled={disabled}>
      <legend>{label}の{time}は{timezone}で2回あります。どちらですか？</legend>
      <label htmlFor={`${id}-earlier`}><input id={`${id}-earlier`} type="radio" name={id} checked={value === "earlier"} onChange={() => onChange("earlier")} /> 早い方（UTC{offset(resolved.earlier)}）</label>
      <label htmlFor={`${id}-later`}><input id={`${id}-later`} type="radio" name={id} checked={value === "later"} onChange={() => onChange("later")} /> 遅い方（UTC{offset(resolved.later)}）</label>
    </fieldset>
  );
}

/** The zone the record's dates and times are read in, folded away until the person wants another. */
function ZoneField({ id, value, error, disabled, hint = "日付と時刻をこの地域の時刻として記録します。", onChange }: { id: string; value: string; error?: string; disabled?: boolean; hint?: string; onChange(next: string): void }) {
  return (
    <details className="lp2-health-zone" open={!!error || undefined}>
      <summary>タイムゾーン: <span className="lp2-health-zone-value">{value || "未入力"}</span></summary>
      <Field id={`${id}-timezone`} label="タイムゾーン" hint={hint} error={error}>
        <input id={`${id}-timezone`} type="text" list={`${id}-zones`} autoComplete="off" spellCheck={false} value={value} disabled={disabled}
          onChange={event => onChange(event.target.value.trim())} aria-invalid={!!error} aria-describedby={described(`${id}-timezone-hint`, error && `${id}-timezone-error`)} />
        <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
      </Field>
    </details>
  );
}

function FormActions({ submitLabel, locked, dirty, cancelLabel, onCancel }: { submitLabel: string; locked: boolean; dirty: boolean; cancelLabel?: string; onCancel?: () => void }) {
  return (
    <div className="lp2-actions">
      <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
      {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
    </div>
  );
}

/** Focus the first field that needs attention after the errors render. */
const focusFirstError = (form: HTMLFormElement | null) => requestAnimationFrame(() => form?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());

/**
 * One night's sleep: actual sleep, optional quality and an optional bed interval (an Activity of its
 * own), at least one of the three. Input stays here across refusals, expiry and refetches; it is
 * unsaved while it differs from initial and saved is not set.
 * heldBed (corrections only): the description of a linked bed kept as history (cancelled on its own
 * or unreadable). Its link is kept unless the person explicitly drops it; while kept, the sleep date
 * and zone stay the stored ones and no new bed interval is drafted.
 */
export function SleepForm({ id, initial, startingDraft, submitLabel, locked, saved = false, heldBed, heldBedUnavailable = false, onDraftChange, onSubmit, cancelLabel, onCancel, children }: {
  id: string; initial: SleepDraft; startingDraft?: SleepDraft; submitLabel: string; locked: boolean; saved?: boolean; heldBed?: string; heldBedUnavailable?: boolean; onDraftChange?: (draft: SleepDraft) => void;
  onSubmit(content: SleepEntry): void; cancelLabel?: string; onCancel?: () => void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(startingDraft ?? initial);
  useEffect(() => { onDraftChange?.(draft); }, [draft, onDraftChange]);
  const [errors, setErrors] = useState<SleepErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const set = (patch: Partial<SleepDraft>) => setDraft(current => ({ ...current, ...patch }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    // Keep exists only where a held bed was shown; a create form never builds it.
    const built = buildSleep(heldBed ? { ...draft, withBed: false } : { ...draft, keepBed: false });
    if (!built.ok) {
      setErrors(heldBed && !draft.keepBed && built.errors.content
        ? { ...built.errors, content: "関連を外す場合は、眠った時間か睡眠の質を入力してください。" } : built.errors);
      focusFirstError(form.current); return;
    }
    setErrors({});
    onSubmit(built.value);
  };
  const keeping = !!heldBed && draft.keepBed;
  const derivedDate = draft.withBed && isLocalDate(draft.endDate) ? draft.endDate : null;
  // 差分だけ (#218): the quality and the note behind 「詳しく入力」; the quality keeps its place at 詳しく.
  const folded = useDepthFolded("sleep");
  const quality = (
    <fieldset className="lp2-fieldset" disabled={locked}>
      <legend>睡眠の質（任意）</legend>
      <div className="lp2-segmented lp2-health-scale">
        <label htmlFor={`${id}-quality-none`}>
          <input id={`${id}-quality-none`} type="radio" name={`${id}-quality`} checked={draft.quality === ""} onChange={() => set({ quality: "" })} /><span>未記録</span>
        </label>
        {scale.map(value => (
          <label key={value} htmlFor={`${id}-quality-${value}`}>
            <input id={`${id}-quality-${value}`} type="radio" name={`${id}-quality`} checked={draft.quality === value} onChange={() => set({ quality: value as Quality })} />
            <span>{value} {qualityLabels[Number(value)]}</span>
          </label>
        ))}
      </div>
      <p className="lp2-hint">自分で感じた5段階です。選ばなければ「未記録」として残します。</p>
    </fieldset>
  );
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      {keeping ? (
        <p className="lp2-health-derived" data-testid={`${id}-kept-date`}>
          睡眠の日付: <strong>{formatDate(draft.date)}</strong><span className="lp2-hint">（関連を残す就床区間に合わせたまま）</span>
        </p>
      ) : draft.withBed ? (
        <p className="lp2-health-derived" data-testid={`${id}-derived-date`}>
          睡眠の日付: <strong>{derivedDate ? formatDate(derivedDate) : "布団を出た日から決まります"}</strong><span className="lp2-hint">（布団を出た日）</span>
        </p>
      ) : (
        <Field id={`${id}-date`} label="睡眠の日付（起きた日）" error={errors.date}>
          <input id={`${id}-date`} type="date" required value={draft.date} disabled={locked} onChange={event => set({ date: event.target.value })}
            aria-invalid={!!errors.date} aria-describedby={described(errors.date && `${id}-date-error`)} />
        </Field>
      )}

      <fieldset className="lp2-fieldset" disabled={locked} aria-describedby={described(`${id}-sleep-hint`, errors.sleep && `${id}-sleep-error`)}>
        <legend>実際に眠った時間（任意）</legend>
        <div className="lp2-health-duration">
          <input id={`${id}-hours`} type="text" inputMode="numeric" autoComplete="off" maxLength={2} value={draft.hours} aria-label="眠った時間（時間）" aria-invalid={!!errors.sleep}
            aria-describedby={described(`${id}-sleep-hint`, errors.sleep && `${id}-sleep-error`)}
            onChange={event => set({ hours: event.target.value })} />
          <span className="lp2-health-unit" aria-hidden="true">時間</span>
          <input id={`${id}-minutes`} type="text" inputMode="numeric" autoComplete="off" maxLength={2} value={draft.minutes} aria-label="眠った時間（分）" aria-invalid={!!errors.sleep}
            aria-describedby={described(`${id}-sleep-hint`, errors.sleep && `${id}-sleep-error`)}
            onChange={event => set({ minutes: event.target.value })} />
          <span className="lp2-health-unit" aria-hidden="true">分</span>
        </div>
        <p id={`${id}-sleep-hint`} className="lp2-hint">布団にいた時間ではなく、眠っていた時間です。分からなければ空欄のままにします（0分とは扱いません）。</p>
        {errors.sleep && <p id={`${id}-sleep-error`} className="lp2-error" role="alert">{errors.sleep}</p>}
      </fieldset>

      {!folded && quality}

      {heldBed ? (
        <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-held-bed`}>
          <legend>布団にいた時間帯</legend>
          <p>この睡眠の記録は、{heldBed}とつながっています。</p>
          {keeping ? (
            <p className="lp2-notice" data-testid={`${id}-held-bed-kept`}>{heldBedUnavailable
              ? "訂正してもこの関連は残ります。就床区間の状態は確認できず、新しい時間は記録しません。睡眠の日付とタイムゾーンは記録済みのままにします。"
              : "訂正してもこの関連は残ります。就床区間は取消済みのまま履歴として残り、時間の記録には戻りません。睡眠の日付とタイムゾーンは、この就床区間に合わせたままにします。"}</p>
          ) : (
            <p className="lp2-notice lp2-warn" data-testid={`${id}-held-bed-unlink`}>
              {heldBedUnavailable ? "関連を外します。就床区間の状態は確認できず、この操作ではその活動を変更しません。" : "関連を外します。就床区間（活動）は取消済みのまま残り、この睡眠の記録とはつながらなくなります。"}
              睡眠の日付とタイムゾーンを変えられます。新しい布団にいた時間帯は、この訂正を保存したあとで改めて訂正して記録します。
            </p>
          )}
          <label className="lp2-chip lp2-health-toggle" htmlFor={`${id}-unlink-bed`}>
            {/* Turning the link back on restores the stored date and zone, which agree with the kept bed. */}
            <input id={`${id}-unlink-bed`} type="checkbox" checked={!draft.keepBed}
              onChange={event => set(event.target.checked ? { keepBed: false } : { keepBed: true, date: initial.date, timezone: initial.timezone })} />
            <span>{heldBedUnavailable ? "状態を確認できない就床区間との関連を外す" : "取消済みの就床区間との関連を外す"}</span>
          </label>
        </fieldset>
      ) : (
        <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked}>
          <legend>布団にいた時間帯（任意）</legend>
          <label className="lp2-chip lp2-health-toggle" htmlFor={`${id}-bed`}>
            <input id={`${id}-bed`} type="checkbox" checked={draft.withBed} onChange={event => set({ withBed: event.target.checked })} />
            <span>布団にいた時間帯も記録する</span>
          </label>
          {draft.withBed && (
            <div className="lp2-stack lp2-stack-tight">
              <div className="lp2-row">
                <Field id={`${id}-start-date`} label="布団に入った日" error={errors.start}>
                  <input id={`${id}-start-date`} type="date" required value={draft.startDate} onChange={event => set({ startDate: event.target.value, startChoice: "", unchangedBed: false })}
                    aria-invalid={!!errors.start} aria-describedby={described(errors.start && `${id}-start-date-error`)} />
                </Field>
                <Field id={`${id}-start-time`} label="布団に入った時刻">
                  <input id={`${id}-start-time`} type="time" required value={draft.startTime} onChange={event => set({ startTime: event.target.value, startChoice: "", unchangedBed: false })}
                    aria-invalid={!!errors.start} aria-describedby={described(errors.start && `${id}-start-date-error`)} />
                </Field>
              </div>
              <RepeatChoice id={`${id}-start-choice`} label="布団に入った時刻" date={draft.startDate} time={draft.startTime} timezone={draft.timezone} value={draft.startChoice} onChange={startChoice => set({ startChoice, unchangedBed: false })} />
              <div className="lp2-row">
                <Field id={`${id}-end-date`} label="布団を出た日" error={errors.end}>
                  <input id={`${id}-end-date`} type="date" required value={draft.endDate} onChange={event => set({ endDate: event.target.value, endChoice: "", unchangedBed: false })}
                    aria-invalid={!!errors.end} aria-describedby={described(errors.end && `${id}-end-date-error`)} />
                </Field>
                <Field id={`${id}-end-time`} label="布団を出た時刻">
                  <input id={`${id}-end-time`} type="time" required value={draft.endTime} onChange={event => set({ endTime: event.target.value, endChoice: "", unchangedBed: false })}
                    aria-invalid={!!errors.end} aria-describedby={described(errors.end && `${id}-end-date-error`)} />
                </Field>
              </div>
              <RepeatChoice id={`${id}-end-choice`} label="布団を出た時刻" date={draft.endDate} time={draft.endTime} timezone={draft.timezone} value={draft.endChoice} onChange={endChoice => set({ endChoice, unchangedBed: false })} />
              <p className="lp2-hint">就床区間として時間の記録にも残ります。眠った時間とは別に数えます。</p>
            </div>
          )}
        </fieldset>
      )}

      <DepthDetails area="sleep" filled={!!initial.quality || !!initial.note.trim()}>
        {folded && quality}
        <Field id={`${id}-note`} label="メモ（任意）">
          <textarea id={`${id}-note`} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })} />
        </Field>
      </DepthDetails>
      <ZoneField id={id} value={draft.timezone} error={errors.timezone} disabled={locked || keeping} onChange={timezone => set({ timezone, startChoice: "", endChoice: "", unchangedBed: false })}
        hint={keeping ? "関連を残す就床区間に合わせて、記録したタイムゾーンのままにします。" : undefined} />
      {errors.content && <p className="lp2-error" role="alert" data-testid={`${id}-content-error`}>{errors.content}</p>}
      {children}
      <FormActions submitLabel={submitLabel} locked={locked} dirty={dirty} cancelLabel={cancelLabel} onCancel={onCancel} />
    </form>
  );
}

/** One hand-recorded measurement: a metric, its exact value, the day and an optional time. */
export function MeasurementForm({ id, initial, submitLabel, locked, saved = false, onSubmit, cancelLabel, onCancel, notice, children }: {
  id: string; initial: MeasurementDraft; submitLabel: string; locked: boolean; saved?: boolean; onSubmit(content: MeasurementContent): void; cancelLabel?: string; onCancel?: () => void; notice?: ReactNode; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<MeasurementErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const set = (patch: Partial<MeasurementDraft>) => setDraft(current => ({ ...current, ...patch }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildMeasurement(draft);
    if (!built.ok) { setErrors(built.errors); focusFirstError(form.current); return; }
    setErrors({});
    onSubmit(built.value);
  };
  const unit = unitText(metricUnits[draft.metric]);
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      {notice}
      <fieldset className="lp2-fieldset" disabled={locked}>
        <legend>測ったもの</legend>
        <div className="lp2-segmented">
          {metrics.map(metric => (
            <label key={metric} htmlFor={`${id}-metric-${metric}`}>
              <input id={`${id}-metric-${metric}`} type="radio" name={`${id}-metric`} checked={draft.metric === metric}
                onChange={() => { set({ metric, value: "" }); setErrors({}); }} />
              <span>{metricLabels[metric]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {draft.metric === "condition" ? (
        <fieldset className="lp2-fieldset" disabled={locked} aria-describedby={described(errors.value && `${id}-value-error`)}>
          <legend>今の体調（1〜5）</legend>
          <div className="lp2-segmented lp2-health-scale">
            {scale.map(value => (
              <label key={value} htmlFor={`${id}-condition-${value}`}>
                <input id={`${id}-condition-${value}`} type="radio" name={`${id}-condition`} checked={draft.value === value} onChange={() => set({ value })} />
                <span>{value} {conditionLabels[Number(value)]}</span>
              </label>
            ))}
          </div>
          {errors.value && <p id={`${id}-value-error`} className="lp2-error" role="alert">{errors.value}</p>}
        </fieldset>
      ) : (
        <Field id={`${id}-value`} label={`${metricLabels[draft.metric]}（${unit}）`} hint={draft.metric === "resting_heart_rate" || draft.metric === "step_count" ? "整数で入力します。" : "小数は3桁まで入力できます。"} error={errors.value}>
          <div className="lp2-health-value">
            <input id={`${id}-value`} type="text" inputMode={draft.metric === "resting_heart_rate" || draft.metric === "step_count" ? "numeric" : "decimal"} autoComplete="off" value={draft.value} disabled={locked}
              onChange={event => set({ value: event.target.value })} aria-invalid={!!errors.value} aria-describedby={described(`${id}-value-hint`, errors.value && `${id}-value-error`)} />
            <span className="lp2-health-unit" aria-hidden="true">{unit}</span>
          </div>
        </Field>
      )}
      <div className="lp2-row">
        <Field id={`${id}-date`} label="測った日" error={errors.date}>
          <input id={`${id}-date`} type="date" required value={draft.date} disabled={locked} onChange={event => set({ date: event.target.value, choice: "" })}
            aria-invalid={!!errors.date} aria-describedby={described(errors.date && `${id}-date-error`)} />
        </Field>
        <Field id={`${id}-time`} label="測った時刻（任意）" error={errors.time}>
          <input id={`${id}-time`} type="time" value={draft.time} disabled={locked} onChange={event => set({ time: event.target.value, choice: "" })}
            aria-invalid={!!errors.time} aria-describedby={described(errors.time && `${id}-time-error`)} />
        </Field>
      </div>
      {draft.time && <RepeatChoice id={`${id}-choice`} label="測った時刻" date={draft.date} time={draft.time} timezone={draft.timezone} value={draft.choice} onChange={choice => set({ choice })} disabled={locked} />}
      <DepthDetails area="sleep" filled={!!initial.note.trim()}>
        <Field id={`${id}-note`} label="計測のメモ（任意）">
          <textarea id={`${id}-note`} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })} />
        </Field>
      </DepthDetails>
      <ZoneField id={id} value={draft.timezone} error={errors.timezone} disabled={locked} onChange={timezone => set({ timezone, choice: "" })} />
      {children}
      <FormActions submitLabel={submitLabel} locked={locked} dirty={dirty} cancelLabel={cancelLabel} onCancel={onCancel} />
    </form>
  );
}
