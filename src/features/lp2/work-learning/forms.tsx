"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import type { RecordDraft } from "../drafts";
import { DomainPicker, Field, TimeFields } from "../fields";
import { domainLabels, domains, type Domain } from "../model";
import { useUnsaved } from "../Shell";
import { DepthDetails } from "../settings/SettingsContext";
import { ActivityPicker, ContextPicker, GoalPicker, MaterialPicker, PickField, PurchaseLinePicker, SelectField, TaskPicker } from "./parts";
import {
  buildContext, buildMaterial, contextKindLabels, contextKinds, quantityText, totalText, unitKindLabels, unitKinds, unitWord,
  type ActivityDraft, type ContextContent, type ContextDraft, type ContextErrors, type ContextKind, type Family, type LearningFields, type MaterialContent,
  type MaterialDraft, type MaterialErrors, type Picked, type PickedActivity, type PickedMaterial, type Progress, type SessionErrors, type SourceMode, type UnitKind, type WorkFields,
} from "./sessions";

const described = (id: string, hint?: boolean, error?: string) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
/** After errors render, focus the first field that needs attention. */
export function focusInvalid(root: HTMLElement | null) { requestAnimationFrame(() => root?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus()); }

/**
 * Optional fields behind one disclosure. It opens by itself when one of them needs attention and
 * starts open when they already hold values; otherwise only the person opens or closes it.
 */
export function Disclosure({ summary, filled, attention, children }: { summary: ReactNode; filled: boolean; attention: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(filled);
  return (
    <details className="lp2-plan-more" open={open || attention} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** Domains of a session's Activity: its own Domain is always kept, any other is the person's choice. */
function SessionDomains({ id, family, value, onChange, disabled }: { id: string; family: Family; value: Domain[]; onChange(next: Domain[]): void; disabled?: boolean }) {
  const toggle = (domain: Domain, on: boolean) => onChange(domains.filter(item => item === family || (item === domain ? on : value.includes(item))));
  return (
    <fieldset className="lp2-fieldset" disabled={disabled}>
      <legend>活動の領域</legend>
      <div className="lp2-chips">
        {domains.map(domain => (
          <label key={domain} className="lp2-chip" htmlFor={`${id}-${domain}`}>
            <input id={`${id}-${domain}`} type="checkbox" checked={domain === family || value.includes(domain)} disabled={domain === family} onChange={event => toggle(domain, event.target.checked)} />
            <span>{domainLabels[domain]}</span>
          </label>
        ))}
      </div>
      <p className="lp2-hint">「{domainLabels[family]}」は必ず含めます。時間は活動として一度だけ数え、領域ごとの時間を足し合わせることはしません。</p>
    </fieldset>
  );
}

/** The canonical Activity's title, time and Domains, for a new session or a replacement. */
export function ActivityRecordFields({ id, family, record, onChange, errors, disabled, compact = false }: { id: string; family: Family; record: RecordDraft; onChange(next: RecordDraft): void; errors: SessionErrors["record"]; disabled?: boolean; compact?: boolean }) {
  const fieldErrors = errors ?? {};
  const title = (
    <Field id={`${id}-title`} label="活動のタイトル" hint={compact ? "空欄なら、今回の内容の先頭を全体の表示名に使います。同じ活動を共有する記録と時間の一覧に出る名前です。" : "同じ活動を共有する記録と時間の一覧に出る名前です。"} error={fieldErrors.title}>
      <input id={`${id}-title`} type="text" required={!compact} maxLength={500} autoComplete="off" value={record.title} disabled={disabled}
        onChange={event => onChange({ ...record, title: event.target.value })} aria-invalid={!!fieldErrors.title} aria-describedby={described(`${id}-title`, true, fieldErrors.title)} />
    </Field>
  );
  const extraDomains = <SessionDomains id={`${id}-domains`} family={family} value={record.domains} onChange={next => onChange({ ...record, domains: next })} disabled={disabled} />;
  return (
    <div className="lp2-stack">
      {!compact && title}
      <TimeFields id={`${id}-time`} draft={record.time} onChange={time => onChange({ ...record, time })} modes={["duration", "interval", "unknown"]} errors={fieldErrors} disabled={disabled} />
      {/* 差分だけ (#218): the other Domains behind 「詳しく入力」 when the form is not compact already. */}
      {compact ? <Disclosure summary="活動のタイトル・ほかの領域（任意）" filled={!!record.title || record.domains.some(domain => domain !== family)} attention={!!fieldErrors.title}><div className="lp2-stack">{title}{extraDomains}</div></Disclosure>
        : <DepthDetails area={family} filled={record.domains.some(domain => domain !== family)}>{extraDomains}</DepthDetails>}
    </div>
  );
}

/** Where a new session's time comes from: a new Activity, or one already recorded (kept as it is). */
export function SourceFields({ id, family, mode, record, attach, onMode, onRecord, onAttach, errors, tz, period, disabled, compact = false }: {
  id: string; family: Family; mode: SourceMode; record: RecordDraft; attach: PickedActivity | null; onMode(mode: SourceMode): void; onRecord(next: RecordDraft): void; onAttach(next: PickedActivity | null): void;
  errors: SessionErrors; tz: string; period: { from: string; to: string }; disabled?: boolean; compact?: boolean;
}) {
  return (
    <div className="lp2-stack">
      <fieldset className="lp2-fieldset" disabled={disabled}>
        <legend>時間の記録</legend>
        <div className="lp2-segmented">
          <label htmlFor={`${id}-mode-new`}><input id={`${id}-mode-new`} type="radio" name={`${id}-mode`} checked={mode === "new"} onChange={() => onMode("new")} /><span>新しく活動として記録する</span></label>
          <label htmlFor={`${id}-mode-attach`}><input id={`${id}-mode-attach`} type="radio" name={`${id}-mode`} checked={mode === "attach"} onChange={() => onMode("attach")} /><span>記録済みの活動に付ける</span></label>
        </div>
      </fieldset>
      {mode === "new" ? <ActivityRecordFields id={`${id}-activity`} family={family} record={record} onChange={onRecord} errors={errors.record} disabled={disabled} compact={compact} /> : (
        <div className="lp2-stack lp2-stack-tight">
          <PickField id={`${id}-attach`} label="記録済みの活動" value={attach} onChange={next => onAttach(next as PickedActivity | null)} disabled={disabled}
            hint={`活動のタイトル・時間・元の資料はそのままで、領域「${domainLabels[family]}」だけを加えます。仕事と学習を同じ活動に付けても、時間は一度だけ数えます。`}>
            {pick => <ActivityPicker id={`${id}-attach-picker`} tz={tz} initial={period} chosen={new Set(attach ? [attach.ref.id] : [])} onPick={pick} disabled={disabled} />}
          </PickField>
          {errors.activity && <p id={`${id}-attach-error`} role="alert" className="lp2-error">{errors.activity}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * How a correction treats the shared Activity: keep it (default) or replace its title, time and Domains
 * as a whole. The replacement starts from the Activity as read, so untouched values are sent unchanged.
 */
export function ActivityChangeFields({ id, family, draft, onChange, errors, disabled, shared }: { id: string; family: Family; draft: ActivityDraft; onChange(next: ActivityDraft): void; errors: SessionErrors; disabled?: boolean; shared: string }) {
  return (
    <div className="lp2-stack">
      <fieldset className="lp2-fieldset" disabled={disabled}>
        <legend>活動（時間）の扱い</legend>
        <div className="lp2-segmented">
          <label htmlFor={`${id}-keep`}><input id={`${id}-keep`} type="radio" name={`${id}-action`} checked={draft.action === "keep"} onChange={() => onChange({ ...draft, action: "keep" })} /><span>活動はそのまま</span></label>
          <label htmlFor={`${id}-replace`}><input id={`${id}-replace`} type="radio" name={`${id}-action`} checked={draft.action === "replace"} onChange={() => onChange({ ...draft, action: "replace" })} /><span>活動のタイトル・時間・領域も訂正する</span></label>
        </div>
        <p className="lp2-hint">{shared}</p>
      </fieldset>
      {draft.action === "replace" && <ActivityRecordFields id={`${id}-record`} family={family} record={draft.record} onChange={record => onChange({ ...draft, record })} errors={errors.record} disabled={disabled} />}
    </div>
  );
}

function ContentField({ id, label, hint, value, onChange, error, disabled }: { id: string; label: string; hint?: string; value: string; onChange(next: string): void; error?: string; disabled?: boolean }) {
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <textarea id={id} required value={value} disabled={disabled} rows={3} onChange={event => onChange(event.target.value)} aria-invalid={!!error} aria-describedby={described(id, !!hint, error)} />
    </Field>
  );
}
function NoteField({ id, label, value, onChange, error, disabled }: { id: string; label: string; value: string; onChange(next: string): void; error?: string; disabled?: boolean }) {
  return (
    <Field id={id} label={label} error={error}>
      <textarea id={id} value={value} disabled={disabled} rows={3} onChange={event => onChange(event.target.value)} aria-invalid={!!error} aria-describedby={described(id, false, error)} />
    </Field>
  );
}

/** What a work session holds: content, an optional result note, an optional Project and Task. */
export function WorkFieldsEditor({ id, fields, onChange, errors, disabled }: { id: string; fields: WorkFields; onChange(next: WorkFields): void; errors: SessionErrors; disabled?: boolean }) {
  const set = (patch: Partial<WorkFields>) => onChange({ ...fields, ...patch });
  const optional = [fields.resultNote.trim() && "成果メモ", fields.project && "プロジェクト", fields.task && "タスク"].filter(Boolean);
  return (
    <div className="lp2-stack">
      <ContentField id={`${id}-content`} label="仕事の内容" value={fields.content} onChange={content => set({ content })} error={errors.content} disabled={disabled} />
      <Disclosure filled={optional.length > 0} attention={!!errors.note} summary={<>成果メモ・プロジェクト・タスク（任意）{optional.length > 0 && <span className="lp2-meta">（{optional.join("・")}を入力済み）</span>}</>}>
        <div className="lp2-stack">
          <NoteField id={`${id}-result`} label="成果メモ（任意）" value={fields.resultNote} onChange={resultNote => set({ resultNote })} error={errors.note} disabled={disabled} />
          <PickField id={`${id}-project`} label="プロジェクト" hint="種類が「プロジェクト」の文脈から選べます。タスクがなくても記録できます。" value={fields.project} onChange={project => set({ project })} disabled={disabled}>
            {pick => <ContextPicker id={`${id}-project-picker`} kind="project" chosen={new Set(fields.project ? [fields.project.ref.id] : [])} onPick={pick} disabled={disabled} />}
          </PickField>
          <PickField id={`${id}-task`} label="タスク" hint="結んでもタスクを完了にはしません。" value={fields.task} onChange={task => set({ task })} disabled={disabled}>
            {pick => <TaskPicker id={`${id}-task-picker`} chosen={new Set(fields.task ? [fields.task.ref.id] : [])} onPick={pick} disabled={disabled} />}
          </PickField>
        </div>
      </Disclosure>
    </div>
  );
}

/**
 * What a learning session holds. The progress is an absolute reached amount of the material, in the
 * unit of the snapshot it is recorded against (kept, or the material as read now); never a percentage
 * typed here and never derived from time.
 */
export function LearningFieldsEditor({ id, fields, onChange, errors, disabled, basis, keptNote }: {
  id: string; fields: LearningFields; onChange(next: LearningFields): void; errors: SessionErrors; disabled?: boolean;
  basis: { kind: UnitKind; label: string | null; total: number | null } | null; keptNote?: ReactNode;
}) {
  const set = (patch: Partial<LearningFields>) => onChange({ ...fields, ...patch });
  const optional = [fields.understandingNote.trim() && "理解メモ", fields.context && "文脈", fields.task && "タスク", fields.goal && "目標"].filter(Boolean);
  const progressHint = basis === null ? "教材を選ぶと、到達量を記録できます。"
    : basis.kind === "unknown" ? "この教材は単位不明のため、数値の進捗は記録できません。"
      : `その時点で到達した量（増えた分ではなく、通算の位置）を${unitWord(basis.kind, basis.label) || "単位"}で入力します。総量: ${totalText(basis.kind, basis.label, basis.total)}。空欄なら進捗の数値は記録しません。`;
  return (
    <div className="lp2-stack">
      <ContentField id={`${id}-content`} label="学習の内容" value={fields.content} onChange={content => set({ content })} error={errors.content} disabled={disabled} />
      <PickField id={`${id}-material`} label="教材" hint="教材を外すと、記録時点の教材の内容と進捗の数値も消えます。" value={fields.material}
        onChange={material => set({ material: material as PickedMaterial | null, ...(material?.ref.id !== fields.material?.ref.id ? { progress: "" } : {}) })} disabled={disabled}>
        {pick => <MaterialPicker id={`${id}-material-picker`} chosen={new Set(fields.material ? [fields.material.ref.id] : [])} onPick={pick} disabled={disabled} />}
      </PickField>
      {keptNote}
      <p className="lp2-hint">教材や進捗の単位を変えると、到達量の入力を空欄に戻します。新しい教材・単位で入力し直してください。</p>
      <Field id={`${id}-progress`} label={`進捗の到達量（任意${basis && basis.kind !== "unknown" ? `・${unitWord(basis.kind, basis.label)}` : ""}）`} hint={progressHint} error={errors.progress}>
        <input id={`${id}-progress`} type="text" inputMode="decimal" autoComplete="off" value={fields.progress} disabled={disabled || basis === null || basis.kind === "unknown"}
          onChange={event => set({ progress: event.target.value })} aria-invalid={!!errors.progress} aria-describedby={described(`${id}-progress`, true, errors.progress)} />
      </Field>
      <Disclosure filled={optional.length > 0} attention={!!errors.note} summary={<>理解メモ・文脈・タスク・目標（任意）{optional.length > 0 && <span className="lp2-meta">（{optional.join("・")}を入力済み）</span>}</>}>
        <div className="lp2-stack">
          <NoteField id={`${id}-understanding`} label="理解メモ（任意）" value={fields.understandingNote} onChange={understandingNote => set({ understandingNote })} error={errors.note} disabled={disabled} />
          <PickField id={`${id}-context`} label="文脈" hint="試験・テーマ・プロジェクトなど、学習のまとまりです。" value={fields.context} onChange={context => set({ context })} disabled={disabled}>
            {pick => <ContextPicker id={`${id}-context-picker`} chosen={new Set(fields.context ? [fields.context.ref.id] : [])} onPick={pick} disabled={disabled} />}
          </PickField>
          <PickField id={`${id}-task`} label="タスク" hint="結んでもタスクを完了にはしません。" value={fields.task} onChange={task => set({ task })} disabled={disabled}>
            {pick => <TaskPicker id={`${id}-task-picker`} chosen={new Set(fields.task ? [fields.task.ref.id] : [])} onPick={pick} disabled={disabled} />}
          </PickField>
          <PickField id={`${id}-goal`} label="目標" hint="結んでも目標の進捗や達成は変わりません。" value={fields.goal} onChange={goal => set({ goal })} disabled={disabled}>
            {pick => <GoalPicker id={`${id}-goal-picker`} chosen={new Set(fields.goal ? [fields.goal.ref.id] : [])} onPick={pick} disabled={disabled} />}
          </PickField>
        </div>
      </Disclosure>
    </div>
  );
}

/** The snapshot choice of a learning correction: explicit, and refreshing is the only choice for another material. */
export function RefreshFields({ id, value, onChange, materialChanged, kept, error, disabled }: { id: string; value: "" | "keep" | "refresh"; onChange(next: "keep" | "refresh"): void; materialChanged: boolean; kept: Progress | null; error?: string; disabled?: boolean }) {
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={disabled} tabIndex={error ? -1 : undefined} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined}>
      <legend>教材の単位・総量（記録時点の内容）</legend>
      <label className="lp2-plan-check" htmlFor={`${id}-keep`}>
        <input id={`${id}-keep`} type="radio" name={id} checked={value === "keep"} disabled={materialChanged || kept === null} onChange={() => onChange("keep")} />
        <span>記録時点のまま残す{kept ? `（${kept.material_title}・${totalText(kept.unit_kind, kept.unit_label, kept.total_quantity)}）` : ""}</span>
      </label>
      <label className="lp2-plan-check" htmlFor={`${id}-refresh`}>
        <input id={`${id}-refresh`} type="radio" name={id} checked={value === "refresh"} onChange={() => onChange("refresh")} />
        <span>今の教材の内容で記録し直す</span>
      </label>
      <p className="lp2-hint">{materialChanged ? "別の教材に変えるときは、今の教材の内容で記録し直します。" : "教材を後から訂正しても、記録した進捗の意味は変わりません。今の内容に合わせるときだけ記録し直してください。"}</p>
      {error && <p id={`${id}-error`} role="alert" className="lp2-error">{error}</p>}
    </fieldset>
  );
}

// ---------- Material ----------

/** A new material. Input stays here across refusals, expiry and refetches; dirty against initial until saved. */
export function MaterialForm({ id, initial, submitLabel, locked, saved = false, tz, period, onSubmit, children }: {
  id: string; initial: MaterialDraft; submitLabel: string; locked: boolean; saved?: boolean; tz: string; period: { from: string; to: string };
  onSubmit(content: MaterialContent, purchases: Picked[]): void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<MaterialErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildMaterial(draft);
    if (!built.ok) { setErrors(built.errors); focusInvalid(form.current); return; }
    setErrors({});
    onSubmit(built.value, draft.purchases);
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <MaterialFields id={id} draft={draft} onChange={setDraft} errors={errors} locked={locked} tz={tz} period={period} filled={!!(initial.url || initial.note || initial.purchases.length)} />
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
      </div>
    </form>
  );
}

/** The fields of one material, controlled by its owner (a new material, or a correction that can be compared again). */
export function MaterialFields({ id, draft, onChange, errors, locked, tz, period, filled }: {
  id: string; draft: MaterialDraft; onChange(next: MaterialDraft): void; errors: MaterialErrors; locked: boolean; tz: string; period: { from: string; to: string }; filled: boolean;
}) {
  const set = (patch: Partial<MaterialDraft>) => onChange({ ...draft, ...patch });
  const removePurchase = (lineId: string) => set({ purchases: draft.purchases.filter(pick => pick.ref.id !== lineId) });
  return (
    <div className="lp2-stack">
      <Field id={`${id}-title`} label="教材名" error={errors.title}>
        <input id={`${id}-title`} type="text" required maxLength={500} autoComplete="off" value={draft.title} disabled={locked} onChange={event => set({ title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={described(`${id}-title`, false, errors.title)} />
      </Field>
      <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked}>
        <legend>進み具合の単位</legend>
        <div className="lp2-segmented">
          {unitKinds.map(kind => (
            <label key={kind} htmlFor={`${id}-unit-${kind}`}><input id={`${id}-unit-${kind}`} type="radio" name={`${id}-unit`} checked={draft.unitKind === kind} onChange={() => set({ unitKind: kind })} /><span>{unitKindLabels[kind]}</span></label>
          ))}
        </div>
        {draft.unitKind === "custom" && (
          <Field id={`${id}-unit-label`} label="単位名" hint="例: 問、レッスン、動画。ページ・章・回は上から選んでください。" error={errors.unitLabel}>
            <input id={`${id}-unit-label`} type="text" required maxLength={100} autoComplete="off" value={draft.unitLabel} onChange={event => set({ unitLabel: event.target.value })} aria-invalid={!!errors.unitLabel} aria-describedby={described(`${id}-unit-label`, true, errors.unitLabel)} />
          </Field>
        )}
        {draft.unitKind === "unknown" ? <p className="lp2-hint">単位が分からない教材では、総量も進捗の数値も記録しません。内容とメモは記録できます。</p> : (
          <div className="lp2-stack lp2-stack-tight">
            <label className="lp2-plan-check" htmlFor={`${id}-total-unknown`}>
              <input id={`${id}-total-unknown`} type="checkbox" checked={draft.totalUnknown} onChange={event => set({ totalUnknown: event.target.checked })} />
              <span>総量は不明</span>
            </label>
            {!draft.totalUnknown && (
              <Field id={`${id}-total`} label={`総量（${unitWord(draft.unitKind, draft.unitLabel.trim() || null) || "単位"}）`} hint="0も記録できます。0や不明のときは割合を出しません。" error={errors.total}>
                <input id={`${id}-total`} type="text" inputMode="decimal" autoComplete="off" value={draft.total} onChange={event => set({ total: event.target.value })} aria-invalid={!!errors.total} aria-describedby={described(`${id}-total`, true, errors.total)} />
              </Field>
            )}
          </div>
        )}
      </fieldset>
      <Disclosure filled={filled} attention={!!(errors.url || errors.note || errors.purchases)}
        summary={<>URL・メモ・購入明細（任意）{draft.purchases.length > 0 && <span className="lp2-meta">（購入明細{draft.purchases.length}件）</span>}</>}>
        <div className="lp2-stack">
          <Field id={`${id}-url`} label="URL（任意）" hint="http:// か https:// で始まるURLです。" error={errors.url}>
            <input id={`${id}-url`} type="url" inputMode="url" maxLength={2000} autoComplete="off" spellCheck={false} value={draft.url} disabled={locked} onChange={event => set({ url: event.target.value })} aria-invalid={!!errors.url} aria-describedby={described(`${id}-url`, true, errors.url)} />
          </Field>
          <NoteField id={`${id}-note`} label="メモ（任意）" value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={locked} />
          <div className="lp2-wl-pick" role="group" aria-labelledby={`${id}-purchases-label`}>
            <p id={`${id}-purchases-label`} className="lp2-wl-pick-label">購入明細（{draft.purchases.length}件・100件まで）</p>
            <p className="lp2-hint">この教材を買った購入の明細を結びます。金額は購入の記録のまま参照し、ここに写しません。</p>
            {draft.purchases.length ? (
              <ul className="lp2-plan-items" data-testid={`${id}-purchases`}>
                {draft.purchases.map(pick => (
                  <li key={pick.ref.id} className="lp2-plan-item" data-cancelled={pick.status !== "active" || undefined}>
                    <span className="lp2-plan-item-main"><span className="lp2-plan-item-title">{pick.title}</span>{pick.detail && <span className="lp2-meta">{pick.detail}</span>}{pick.status !== "active" && <span className="lp2-meta">取消済み（履歴として残せます）</span>}</span>
                    <button type="button" className="lp2-button lp2-quiet" onClick={() => removePurchase(pick.ref.id)} disabled={locked} aria-label={`購入明細「${pick.title}」を外す`}>外す</button>
                  </li>
                ))}
              </ul>
            ) : <p className="lp2-muted">結んでいません</p>}
            {errors.purchases && <p role="alert" className="lp2-error">{errors.purchases}</p>}
            <details className="lp2-plan-more">
              <summary>購入明細を加える</summary>
              <PurchaseLinePicker id={`${id}-purchase-picker`} tz={tz} initial={period} chosen={new Set(draft.purchases.map(pick => pick.ref.id))} disabled={locked || draft.purchases.length >= 100}
                onPick={pick => set({ purchases: [...draft.purchases, pick] })} />
            </details>
          </div>
        </div>
      </Disclosure>
    </div>
  );
}

// ---------- Context ----------

/** A new Context. Input stays here across refusals, expiry and refetches; dirty against initial until saved. */
export function ContextForm({ id, initial, submitLabel, locked, saved = false, onSubmit, children }: {
  id: string; initial: ContextDraft; submitLabel: string; locked: boolean; saved?: boolean; onSubmit(content: ContextContent): void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<ContextErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildContext(draft);
    if (!built.ok) { setErrors(built.errors); focusInvalid(form.current); return; }
    setErrors({});
    onSubmit(built.value);
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <ContextFields id={id} draft={draft} onChange={setDraft} errors={errors} locked={locked} filled={!!initial.note || initial.domains.length > 0} />
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
      </div>
    </form>
  );
}

/** The fields of one Context, controlled by its owner. */
export function ContextFields({ id, draft, onChange, errors, locked, filled, kindHint }: { id: string; draft: ContextDraft; onChange(next: ContextDraft): void; errors: ContextErrors; locked: boolean; filled: boolean; kindHint?: string }) {
  const set = (patch: Partial<ContextDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack">
      <Field id={`${id}-name`} label="名前" error={errors.name}>
        <input id={`${id}-name`} type="text" required maxLength={500} autoComplete="off" value={draft.name} disabled={locked} onChange={event => set({ name: event.target.value })} aria-invalid={!!errors.name} aria-describedby={described(`${id}-name`, false, errors.name)} />
      </Field>
      <SelectField id={`${id}-kind`} label="種類" value={draft.kind} disabled={locked} options={contextKinds.map(kind => [kind, contextKindLabels[kind]] as [string, string])} onChange={kind => set({ kind: kind as ContextKind })} />
      {kindHint && <p className="lp2-hint">{kindHint}</p>}
      <Disclosure filled={filled} attention={!!errors.note} summary="領域・メモ（任意）">
        <div className="lp2-stack">
          <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={next => set({ domains: next })} disabled={locked} />
          <NoteField id={`${id}-note`} label="メモ（任意）" value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={locked} />
        </div>
      </Disclosure>
    </div>
  );
}

/** A kept snapshot for display beside the progress field. */
export const keptText = (kept: Progress) => `記録時点の教材「${kept.material_title}」（${totalText(kept.unit_kind, kept.unit_label, kept.total_quantity)}）${kept.value === null ? "" : `・到達 ${quantityText(kept.value)}${unitWord(kept.unit_kind, kept.unit_label)}`}`;
