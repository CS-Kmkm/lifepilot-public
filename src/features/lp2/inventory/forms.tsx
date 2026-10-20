"use client";

import { useEffect, useRef, type ReactNode } from "react";
import type { RecordRef } from "../api";
import { DomainPicker, Field } from "../fields";
import { useLoad } from "../hooks";
import { domainText } from "../model";
import { allObservations, levelLabels, movementKindHints, movementKindLabels, movementKinds, observationLabel, observationLevels, observationsUrl, valueKindLabels, type InventoryObservationDto, type InventoryPage, type MovementDraft, type MovementField, type ObservationDraft, type ObservationField } from "./inventoryApi";
import { PageMore, usePages } from "./parts";

const valueKinds = ["exact", "level", "unknown"] as const;
const described = (...ids: (string | false | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;
function FieldsetError({ id, text }: { id: string; text?: string }) {
  return text ? <p id={id} className="lp2-error" role="alert">{text}</p> : null;
}

/** An explicit amount: a typed exact decimal, or an explicitly unknown amount (movements only). */
function QuantityInput({ id, label, unit, value, unknown, onValue, onUnknown, error, hint, disabled }: {
  id: string; label: string; unit: string; value: string; unknown: boolean | null; onValue(next: string): void; onUnknown?(next: boolean): void; error?: string; hint?: string; disabled: boolean;
}) {
  return (
    <div className="lp2-stack lp2-stack-tight">
      <Field id={id} label={`${label}（${unit}）`} hint={hint} error={error}>
        <div className="lp2-stock-amount">
          <input id={id} type="text" inputMode="decimal" autoComplete="off" spellCheck={false} value={unknown ? "" : value} disabled={disabled || unknown === true}
            onChange={event => onValue(event.target.value)} aria-invalid={!!error} aria-describedby={described(hint && `${id}-hint`, error && `${id}-error`)} />
          <span aria-hidden="true">{unit}</span>
        </div>
      </Field>
      {unknown !== null && onUnknown && (
        <label className="lp2-stock-check" htmlFor={`${id}-unknown`}>
          <input id={`${id}-unknown`} type="checkbox" checked={unknown} disabled={disabled} onChange={event => onUnknown(event.target.checked)} />
          <span>数量が分からない</span>
        </label>
      )}
    </div>
  );
}

function DateChoice({ id, legend, unknownLabel, mode, date, onChange, error, disabled }: {
  id: string; legend: string; unknownLabel: string; mode: "known" | "unknown"; date: string; onChange(next: { dateMode: "known" | "unknown"; date: string }): void; error?: string; disabled: boolean;
}) {
  return (
    <fieldset className="lp2-fieldset" disabled={disabled} aria-describedby={described(`${id}-hint`, error && `${id}-error`)}>
      <legend>{legend}</legend>
      <div className="lp2-segmented">
        <label htmlFor={`${id}-known`}><input id={`${id}-known`} type="radio" name={`${id}-mode`} checked={mode === "known"} onChange={() => onChange({ dateMode: "known", date })} /><span>日付を記録する</span></label>
        <label htmlFor={`${id}-unknown`}><input id={`${id}-unknown`} type="radio" name={`${id}-mode`} checked={mode === "unknown"} onChange={() => onChange({ dateMode: "unknown", date })} /><span>{unknownLabel}</span></label>
      </div>
      {mode === "known" && (
        <div className="lp2-stock-date">
          <label htmlFor={`${id}-date`} className="lp2-visually-hidden">{legend}</label>
          <input id={`${id}-date`} type="date" value={date} onChange={event => onChange({ dateMode: "known", date: event.target.value })} aria-invalid={!!error} aria-describedby={described(`${id}-hint`, error && `${id}-error`)} />
        </div>
      )}
      <p id={`${id}-hint`} className="lp2-hint">日付は記録として表示するだけです。残量確認との前後は日付からは決めません。</p>
      <FieldsetError id={`${id}-error`} text={error} />
    </fieldset>
  );
}

/**
 * Observations of the Product, cancelled ones included (they remain valid historical anchors), newest
 * first by logical order. Refs of every loaded option are reported so a new movement sends the exact
 * anchor version it was decided against. Reloaded whenever the Product's inventory state changes.
 */
function AnchorOptions({ productId, stateRevision, unit, value, onChange, onRefs, disabledFrom, fallback, error, disabled }: {
  productId: string; stateRevision: number; unit: string; value: string; onChange(id: string): void; onRefs(refs: Map<string, RecordRef>): void;
  /** In a correction: anchors introduced at or after this cohort would move a covered event later, which the server refuses. */
  disabledFrom: number | null; fallback: { id: string; label: string } | null; error?: string; disabled: boolean;
}) {
  const url = observationsUrl(productId, allObservations);
  const { current, reload, dataKey } = useLoad<InventoryPage<InventoryObservationDto>>(url);
  const seen = useRef(stateRevision);
  useEffect(() => { if (seen.current !== stateRevision) { seen.current = stateRevision; reload(); } }, [stateRevision, reload]);
  if (current === null) return <p role="status" className="lp2-muted">残量確認の一覧を読み込んでいます…</p>;
  if (current.kind !== "ok") return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>残量確認の一覧を読み込めませんでした。入力はそのまま残っています。</p>
      <div><button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button></div>
    </div>
  );
  return <AnchorSelect key={dataKey ?? url} first={current.data} url={url} {...{ unit, value, onChange, onRefs, disabledFrom, fallback, error, disabled, reload }} />;
}
function AnchorSelect({ first, url, unit, value, onChange, onRefs, disabledFrom, fallback, error, disabled, reload }: {
  first: InventoryPage<InventoryObservationDto>; url: string; unit: string; value: string; onChange(id: string): void; onRefs(refs: Map<string, RecordRef>): void;
  disabledFrom: number | null; fallback: { id: string; label: string } | null; error?: string; disabled: boolean; reload(): void;
}) {
  const pages = usePages(first, url, item => [item.id, item.revision]);
  const items = pages.items;
  useEffect(() => { onRefs(new Map(items.map(item => [item.id, item.ref]))); }, [items, onRefs]);
  const listed = items.some(item => item.id === value);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <Field id="stock-anchor" label="どの残量確認の後ですか" error={error}>
        <select id="stock-anchor" value={value} disabled={disabled} onChange={event => onChange(event.target.value)} aria-invalid={!!error} aria-describedby={described("stock-anchor-hint", error && "stock-anchor-error")}>
          <option value="">選んでください</option>
          {fallback && !listed && <option value={fallback.id}>{fallback.label}</option>}
          {items.map(item => {
            const later = disabledFrom !== null && item.introduction_revision >= disabledFrom;
            return <option key={item.id} value={item.id} disabled={later}>{observationLabel(item, unit)}{item.is_base ? "・今の基準" : ""}{later ? "・この記録より後の確認のため選べません" : ""}</option>;
          })}
        </select>
      </Field>
      <p id="stock-anchor-hint" className="lp2-hint">「○回目の確認の後」は、その確認から次の確認までの間に起きたことを表します。後から確認を記録しても、それより後ろへは移りません。取消済みの確認も、過去の区切りとして選べます。</p>
      <PageMore pages={pages} total={first.total_count} noun="件の確認" id="stock-anchor-pages" onReload={reload} />
    </div>
  );
}

export interface MovementFieldsProps {
  id: string; draft: MovementDraft; onChange(next: MovementDraft): void; errors: Partial<Record<MovementField, string>>; disabled: boolean;
  productId: string; stateRevision: number; unit: string; observationCount: number; onAnchorRefs(refs: Map<string, RecordRef>): void;
  /** Correction only: the original's cohort, its own anchor label, and whether a kept return proof fixes the kind. */
  coverage?: number | null; anchorFallback?: { id: string; label: string } | null; kindFixed?: ReactNode;
}
/** Kind, exact or unknown amount, optional date, explicit causal placement and confirmed Domains of one actual movement. */
export function MovementFields({ id, draft, onChange, errors, disabled, productId, stateRevision, unit, observationCount, onAnchorRefs, coverage = null, anchorFallback = null, kindFixed }: MovementFieldsProps) {
  const set = (patch: Partial<MovementDraft>) => onChange({ ...draft, ...patch });
  const canAnchor = observationCount > 0;
  return (
    <div className="lp2-stack">
      <fieldset className="lp2-fieldset" disabled={disabled || !!kindFixed} aria-describedby={described(errors.kind && `${id}-kind-error`)}>
        <legend>何がありましたか</legend>
        <div className="lp2-segmented lp2-stock-kinds">
          {movementKinds.map(kind => (
            <label key={kind} htmlFor={`${id}-kind-${kind}`}>
              <input id={`${id}-kind-${kind}`} type="radio" name={`${id}-kind`} checked={draft.kind === kind} onChange={() => set({ kind })} />
              <span>{movementKindLabels[kind]}<small>{movementKindHints[kind]}</small></span>
            </label>
          ))}
        </div>
        {kindFixed}
        <FieldsetError id={`${id}-kind-error`} text={errors.kind} />
      </fieldset>
      <QuantityInput id={`${id}-quantity`} label="数量" unit={unit} value={draft.quantity} unknown={draft.quantityUnknown} disabled={disabled} error={errors.quantity}
        hint="0より大きい数を、丸めずに記録します（小数は6桁まで）。" onValue={quantity => set({ quantity })} onUnknown={quantityUnknown => set({ quantityUnknown })} />
      {draft.quantityUnknown && <p className="lp2-hint">量は不明として残します。0としては数えず、今の在庫は分からない状態になることがあります。</p>}
      <DateChoice id={`${id}-date`} legend="起きた日" unknownLabel="日付は分からない" mode={draft.dateMode} date={draft.date} disabled={disabled} error={errors.date}
        onChange={patch => set(patch)} />
      <fieldset className="lp2-fieldset" disabled={disabled} aria-describedby={described(`${id}-position-hint`, errors.position && `${id}-position-error`)}>
        <legend>残量確認との前後</legend>
        <p id={`${id}-position-hint`} className="lp2-hint">今の在庫は、どの残量確認の前後に起きたかで計算します。分からないときは無理に選ばず「前後は分からない」を選んでください。</p>
        <div className="lp2-stock-options">
          <label htmlFor={`${id}-position-before`}>
            <input id={`${id}-position-before`} type="radio" name={`${id}-position`} checked={draft.position === "before_first"} onChange={() => set({ position: "before_first" })} />
            <span>最初の残量確認より前<small>初めて残りを確かめる前に起きたこと</small></span>
          </label>
          <label htmlFor={`${id}-position-after`}>
            <input id={`${id}-position-after`} type="radio" name={`${id}-position`} checked={draft.position === "after_observation"} disabled={!canAnchor} onChange={() => set({ position: "after_observation" })} />
            <span>ある残量確認の後<small>{canAnchor ? "選んだ確認から次の確認までの間に起きたこと" : "まだ残量確認がないため選べません"}</small></span>
          </label>
          <label htmlFor={`${id}-position-unresolved`}>
            <input id={`${id}-position-unresolved`} type="radio" name={`${id}-position`} checked={draft.position === "unresolved"} onChange={() => set({ position: "unresolved" })} />
            <span>前後は分からない<small>前後が決まるまで、今の量は計算しません</small></span>
          </label>
        </div>
        <FieldsetError id={`${id}-position-error`} text={errors.position} />
      </fieldset>
      {draft.position === "after_observation" && canAnchor && (
        <AnchorOptions productId={productId} stateRevision={stateRevision} unit={unit} value={draft.anchorId} onChange={anchorId => set({ anchorId })} onRefs={onAnchorRefs}
          disabledFrom={coverage} fallback={anchorFallback} error={errors.anchor} disabled={disabled} />
      )}
      <details className="lp2-stock-disclosure lp2-stock-domains">
        <summary><span>領域（任意）: <span className="lp2-stock-domain-summary">{draft.domains.length ? domainText(draft.domains) : "未選択"}</span></span></summary>
        <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={disabled} />
      </details>
    </div>
  );
}

/** How much is left now: an exact amount (0 included), a level, or explicitly unknown; optional date and Domains. */
export function ObservationFields({ id, draft, onChange, errors, disabled, unit }: { id: string; draft: ObservationDraft; onChange(next: ObservationDraft): void; errors: Partial<Record<ObservationField, string>>; disabled: boolean; unit: string }) {
  const set = (patch: Partial<ObservationDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack">
      <fieldset className="lp2-fieldset" disabled={disabled} aria-describedby={described(errors.valueKind && `${id}-kind-error`)}>
        <legend>今どのくらい残っていますか</legend>
        <div className="lp2-segmented">
          {valueKinds.map(kind => (
            <label key={kind} htmlFor={`${id}-kind-${kind}`}>
              <input id={`${id}-kind-${kind}`} type="radio" name={`${id}-kind`} checked={draft.valueKind === kind} onChange={() => set({ valueKind: kind })} />
              <span>{valueKindLabels[kind]}</span>
            </label>
          ))}
        </div>
        <FieldsetError id={`${id}-kind-error`} text={errors.valueKind} />
      </fieldset>
      {draft.valueKind === "exact" && (
        <QuantityInput id={`${id}-quantity`} label="残っている数量" unit={unit} value={draft.quantity} unknown={null} disabled={disabled} error={errors.quantity}
          hint="すっかりなくなったときは 0 と入力できます（小数は6桁まで）。" onValue={quantity => set({ quantity })} />
      )}
      {draft.valueKind === "level" && (
        <fieldset className="lp2-fieldset" disabled={disabled} aria-describedby={described(`${id}-level-hint`, errors.level && `${id}-level-error`)}>
          <legend>おおよその量</legend>
          <div className="lp2-segmented">
            {observationLevels.map(level => (
              <label key={level} htmlFor={`${id}-level-${level}`}>
                <input id={`${id}-level-${level}`} type="radio" name={`${id}-level`} checked={draft.level === level} onChange={() => set({ level })} />
                <span>{levelLabels[level]}</span>
              </label>
            ))}
          </div>
          <p id={`${id}-level-hint`} className="lp2-hint">「ない」は数の0とは別の記録です。数で数えたときは「数で確認」を選んでください。</p>
          <FieldsetError id={`${id}-level-error`} text={errors.level} />
        </fieldset>
      )}
      {draft.valueKind === "unknown" && <p className="lp2-hint">確かめたけれど量を判断できなかった、という記録として残します。</p>}
      <DateChoice id={`${id}-date`} legend="確認した日" unknownLabel="日付は記録しない" mode={draft.dateMode} date={draft.date} disabled={disabled} error={errors.date} onChange={patch => set(patch)} />
      <details className="lp2-stock-disclosure lp2-stock-domains">
        <summary><span>領域（任意）: <span className="lp2-stock-domain-summary">{draft.domains.length ? domainText(draft.domains) : "未選択"}</span></span></summary>
        <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={disabled} />
      </details>
    </div>
  );
}
