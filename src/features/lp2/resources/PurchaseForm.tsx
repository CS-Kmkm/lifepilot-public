"use client";

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { DomainPicker, Field } from "../fields";
import { useLoad } from "../hooks";
import { domainText, todayIn, type Domain } from "../model";
import { confirmDiscard, useUnsaved } from "../Shell";
import { buildPurchase, emptyLine, enteredTotal, maximumLines, type LineDraft, type ProductChoice, type PurchaseContent, type PurchaseDraft, type PurchaseErrors } from "./purchase";
import { formatYen, productKindLabels, productKinds, resourceLimit, resourcesUrl, type ProductKind, type ResourceView } from "./resourceApi";
import "./resources.css";

/**
 * Existing Products a line may reuse, from the current recorded stock (bounded by the Query's
 * limit, disclosed in the note). extra adds Products the form already uses, so a correction keeps
 * each line's own Product even when it is beyond the listed cap. A failed read only hides the
 * choice; new items can still be entered. now is the shown page's clock (useView): the read stays
 * one URL across midnight, so the kept list (and the Products chosen from it) never drops out.
 */
export function useProductCatalog(tz: string, now: Date, extra: readonly ProductChoice[], enabled = true) {
  const today = todayIn(tz, now);
  const { outcome, current, reload } = useLoad<ResourceView>(enabled ? resourcesUrl({ from: today, to: today, tz, domains: [] }, resourceLimit) : null);
  const listed = useMemo(() => current?.kind === "ok" ? current.data.inventory : null, [current]);
  const choices = useMemo(() => {
    const byId = new Map<string, ProductChoice>();
    for (const item of listed?.items ?? []) byId.set(item.product_id, { id: item.product_id, name: item.name, unit: item.unit, kind: item.product_kind });
    for (const item of extra) if (!byId.has(item.id)) byId.set(item.id, item);
    return [...byId.values()];
  }, [listed, extra]);
  let note: ReactNode;
  if (!enabled) note = null;
  else if (listed) note = <p className="lp2-hint" data-testid="catalog-note">{listed.has_more
    ? `記録した品目${listed.total}件のうち${listed.items.length}件から選べます。一覧にない品目は、新しい品目として登録されます。`
    : `記録した品目${listed.total}件から選べます。`}</p>;
  else if (outcome === null) note = <p role="status" className="lp2-hint">記録した品目を読み込んでいます…</p>;
  else note = (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>記録した品目を読み込めませんでした。新しい品目としては入力できます。既存の品目を使う場合は、読み込み直してください。</p>
      <button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button>
    </div>
  );
  return { choices, note };
}

/** Option text that tells same-name Products apart: they are separate items, never merged by name. */
function optionText(product: ProductChoice, all: readonly ProductChoice[]) {
  const twins = all.filter(item => item.name === product.name && item.unit === product.unit && item.kind === product.kind);
  const base = `${product.name}（${product.unit}・${productKindLabels[product.kind] ?? "種類不明"}）`;
  return twins.length > 1 ? `${base} 別の品目 #${product.id.slice(0, 8)}` : base;
}
const describedBy = (...ids: (string | false | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;

/**
 * One line. Required fields (item, quantity or "unknown", amount) are always open; the optional
 * Domains and a new item's kind sit behind disclosures whose summary names the current choice, so
 * a prefilled or chosen value is never hidden. The draft lives in the form, so opening or closing
 * a disclosure never changes input.
 */
function LineFields({ index, line, count, prefix, catalog, errors, locked, onChange, onRemove }: {
  index: number; line: LineDraft; count: number; prefix: string; catalog: readonly ProductChoice[]; errors: PurchaseErrors; locked: boolean;
  onChange(next: LineDraft): void; onRemove(): void;
}) {
  const id = `${prefix}-${line.uid}`;
  const set = (patch: Partial<LineDraft>) => onChange({ ...line, ...patch });
  const chosen = line.productId ? catalog.find(item => item.id === line.productId) ?? null : null;
  const choose = (productId: string) => {
    const product = catalog.find(item => item.id === productId);
    set(product ? { productId, name: product.name, unit: product.unit, kind: product.kind } : { productId: "" });
  };
  const sameName = !line.productId && line.name.trim() !== "" && catalog.some(item => item.name === line.name.trim());
  const error = (field: string) => errors[`${line.uid}-${field}`];
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-line" disabled={locked} data-testid="purchase-line">
      <legend>明細{index + 1}</legend>
      <Field id={`${id}-product`} label="品目" error={error("product")}>
        <select id={`${id}-product`} value={line.productId} onChange={event => choose(event.target.value)} aria-invalid={!!error("product")} aria-describedby={describedBy(`${prefix}-lines-help`, error("product") && `${id}-product-error`)}>
          <option value="">新しい品目として登録する</option>
          {catalog.map(product => <option key={product.id} value={product.id}>{optionText(product, catalog)}</option>)}
        </select>
      </Field>
      {chosen ? (
        <p data-testid="line-product">{chosen.name}・単位 {chosen.unit}・{productKindLabels[chosen.kind]}</p>
      ) : (
        <>
          <Field id={`${id}-name`} label="品名" error={error("name")}>
            <input id={`${id}-name`} type="text" maxLength={500} autoComplete="off" value={line.name} onChange={event => set({ name: event.target.value })}
              aria-invalid={!!error("name")} aria-describedby={describedBy(error("name") && `${id}-name-error`, sameName && `${id}-same`)} />
          </Field>
          {sameName && <p id={`${id}-same`} role="status" className="lp2-notice">同じ名前の品目が記録にあります。同じ物なら「品目」の一覧から選んでください。選ばずに保存すると、別の品目として登録します。</p>}
        </>
      )}
      <div className="lp2-line-figures">
        <Field id={`${id}-quantity`} label={`数量${chosen ? `（${chosen.unit}）` : line.unit.trim() ? `（${line.unit.trim()}）` : ""}`} error={error("quantity")}>
          <input id={`${id}-quantity`} type="text" inputMode="decimal" autoComplete="off" value={line.quantity} disabled={line.quantityUnknown} onChange={event => set({ quantity: event.target.value })}
            aria-invalid={!!error("quantity")} aria-describedby={describedBy(error("quantity") && `${id}-quantity-error`, line.quantityUnknown && `${id}-unknown-hint`)} />
        </Field>
        {!chosen && (
          <Field id={`${id}-unit`} label="単位" error={error("unit")}>
            <input id={`${id}-unit`} type="text" maxLength={100} autoComplete="off" value={line.unit} onChange={event => set({ unit: event.target.value })}
              aria-invalid={!!error("unit")} aria-describedby={describedBy(error("unit") && `${id}-unit-error`)} />
          </Field>
        )}
        <div className="lp2-line-wide">
          <label className="lp2-chip" htmlFor={`${id}-unknown`}>
            <input id={`${id}-unknown`} type="checkbox" checked={line.quantityUnknown} onChange={event => set({ quantityUnknown: event.target.checked })} />
            <span>数量が分からない</span>
          </label>
          {line.quantityUnknown && <p id={`${id}-unknown-hint`} className="lp2-hint">0ではなく「不明」として残し、在庫の数量には足しません。</p>}
        </div>
        <Field id={`${id}-amount`} label="金額（円）" error={error("amount")}>
          <input id={`${id}-amount`} type="text" inputMode="numeric" autoComplete="off" value={line.amount} onChange={event => set({ amount: event.target.value })}
            aria-invalid={!!error("amount")} aria-describedby={describedBy(error("amount") && `${id}-amount-error`)} />
        </Field>
      </div>
      {!chosen && (
        <details className="lp2-disclosure">
          <summary data-testid="line-kind-toggle">種類: <span className="lp2-disclosure-value">{productKindLabels[line.kind]}</span></summary>
          <Field id={`${id}-kind`} label="種類" hint="調理済みの料理・惣菜は、食材とは別の品目として扱います。">
            <select id={`${id}-kind`} value={line.kind} onChange={event => set({ kind: event.target.value as ProductKind })} aria-describedby={`${id}-kind-hint`}>
              {productKinds.map(kind => <option key={kind} value={kind}>{productKindLabels[kind]}</option>)}
            </select>
          </Field>
        </details>
      )}
      <details className="lp2-disclosure">
        <summary data-testid="line-domains-toggle">領域: <span className="lp2-disclosure-value">{line.domains.length ? domainText(line.domains) : "未選択（任意）"}</span></summary>
        <DomainPicker id={`${id}-domains`} value={line.domains} onChange={next => set({ domains: next })} disabled={locked} />
      </details>
      {count > 1 && <div className="lp2-actions"><button type="button" className="lp2-button lp2-quiet" onClick={onRemove}>明細{index + 1}を削除</button></div>}
    </fieldset>
  );
}

/**
 * Title, known or unknown date and line items of one purchase. Input stays here across refusals,
 * session expiry and unknown outcomes; the parent decides what is sent. Input that differs from
 * initial counts as unsaved until saved is set.
 */
export function PurchaseForm({ id, initial, catalog, catalogNote, newLineDomains, submitLabel, locked, saved = false, onSubmit, cancelLabel, onCancel, children }: {
  id: string; initial: PurchaseDraft; catalog: readonly ProductChoice[]; catalogNote?: ReactNode; newLineDomains: readonly Domain[];
  submitLabel: string; locked: boolean; saved?: boolean; onSubmit(content: PurchaseContent): void; cancelLabel?: string; onCancel?: () => void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<PurchaseErrors>({});
  const next = useRef(initial.lines.length);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog]);
  const preview = enteredTotal(draft.lines);
  const setLine = (uid: string, line: LineDraft) => setDraft(current => ({ ...current, lines: current.lines.map(item => item.uid === uid ? line : item) }));
  const addLine = () => {
    if (draft.lines.length >= maximumLines) return;
    const uid = `l${next.current++}`;
    setDraft(current => ({ ...current, lines: [...current.lines, emptyLine(uid, newLineDomains)] }));
    requestAnimationFrame(() => document.getElementById(`${id}-${uid}-product`)?.focus());
  };
  const removeLine = (uid: string, index: number) => {
    const rest = draft.lines.filter(item => item.uid !== uid);
    setDraft(current => ({ ...current, lines: current.lines.filter(item => item.uid !== uid) }));
    // Focus stays in the list: on the line that took the removed one's place, else the last line.
    const target = rest[Math.min(index, rest.length - 1)];
    requestAnimationFrame(() => (target ? document.getElementById(`${id}-${target.uid}-product`) : document.getElementById(`${id}-add`))?.focus());
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildPurchase(draft, catalogById);
    if (!built.ok) {
      setErrors(built.errors);
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
      return;
    }
    setErrors({});
    onSubmit(built.value);
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      <Field id={`${id}-title`} label="購入の名前（店名など）" error={errors.title}>
        <input id={`${id}-title`} type="text" maxLength={500} autoComplete="off" value={draft.title} disabled={locked} onChange={event => setDraft({ ...draft, title: event.target.value })}
          aria-invalid={!!errors.title} aria-describedby={errors.title ? `${id}-title-error` : undefined} />
      </Field>
      <fieldset className="lp2-fieldset" disabled={locked}>
        <legend>購入日</legend>
        <div className="lp2-segmented">
          <label htmlFor={`${id}-date-known`}><input id={`${id}-date-known`} type="radio" name={`${id}-date-mode`} checked={draft.dateKnown} onChange={() => setDraft({ ...draft, dateKnown: true })} /><span>日付が分かる</span></label>
          <label htmlFor={`${id}-date-unknown`}><input id={`${id}-date-unknown`} type="radio" name={`${id}-date-mode`} checked={!draft.dateKnown} onChange={() => setDraft({ ...draft, dateKnown: false })} /><span>購入日が分からない</span></label>
        </div>
        {draft.dateKnown ? (
          <Field id={`${id}-date`} label="日付" error={errors.date}>
            <input id={`${id}-date`} type="date" value={draft.date} onChange={event => setDraft({ ...draft, date: event.target.value })} aria-invalid={!!errors.date} aria-describedby={errors.date ? `${id}-date-error` : undefined} />
          </Field>
        ) : <p className="lp2-hint">購入日の分からない購入として、期間ごとの支出とは別に表示します。</p>}
      </fieldset>
      <section className="lp2-stack" aria-labelledby={`${id}-lines-title`}>
        <h2 id={`${id}-lines-title`}>明細</h2>
        <p id={`${id}-lines-help`} className="lp2-hint">品目は記録済みの一覧から選ぶか、新しい品目として登録します。名前が同じでも、選ばない限り別の品目です。</p>
        {catalogNote}
        {errors.lines && <p role="alert" className="lp2-error">{errors.lines}</p>}
        {draft.lines.map((line, index) => (
          <LineFields key={line.uid} index={index} line={line} count={draft.lines.length} prefix={id} catalog={catalog} errors={errors} locked={locked}
            onChange={changed => setLine(line.uid, changed)} onRemove={() => removeLine(line.uid, index)} />
        ))}
        <div className="lp2-actions">
          <button id={`${id}-add`} type="button" className="lp2-button" onClick={addLine} disabled={locked || draft.lines.length >= maximumLines}>明細を追加</button>
        </div>
      </section>
      <div className="lp2-purchase-footer">
        <p role="status" data-testid="purchase-total-preview">
          {preview.total === null ? "入力した金額の合計が扱える範囲を超えています。"
            : `入力した金額の合計: ${formatYen(preview.total)}${preview.unreadable ? `（金額を確認できない明細が${preview.unreadable}行あります）` : ""}`}
        </p>
        {children}
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
          {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
        </div>
      </div>
    </form>
  );
}
