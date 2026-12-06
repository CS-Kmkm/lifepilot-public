"use client";

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { DomainPicker, Field } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { domainText, type Domain } from "../model";
import { confirmDiscard, useUnsaved } from "../Shell";
import {
  buildPurchase, emptyLine, enteredTotal, maximumLines, parseAmount, receivingProducts, withEffect, withKind, withProduct,
  type LineDraft, type ProductChoice, type PurchaseContent, type PurchaseDraft, type PurchaseErrors,
} from "./purchase";
import { stockRefusalCodes } from "./purchaseStock";
import { LineStock, usePurchaseStock, type PurchaseStock } from "./PurchaseStockContext";
import { formatYen, productKindLabels, productKinds, type ProductKind } from "./resourceApi";
import "./resources.css";

export { useProductCatalog } from "./ProductCatalog";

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
function LineFields({ index, line, count, prefix, catalog, errors, locked, stock, shared, mode, refused, onChange, onRemove }: {
  index: number; line: LineDraft; count: number; prefix: string; catalog: readonly ProductChoice[]; errors: PurchaseErrors; locked: boolean;
  stock: PurchaseStock; shared: number; mode: "create" | "correct"; refused: boolean;
  onChange(next: LineDraft): void; onRemove(): void;
}) {
  const id = `${prefix}-${line.uid}`;
  const set = (patch: Partial<LineDraft>) => onChange({ ...line, ...patch });
  const chosen = line.productId ? catalog.find(item => item.id === line.productId) ?? null : null;
  const durable = (chosen?.kind ?? line.kind) === "durable";
  const choose = (productId: string) => onChange(withProduct(line, catalog.find(item => item.id === productId) ?? null));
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
            aria-invalid={!!error("quantity")} aria-describedby={describedBy(error("quantity") && `${id}-quantity-error`, (line.quantityUnknown || durable) && `${id}-unknown-hint`)} />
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
          {durable ? <p id={`${id}-unknown-hint`} className="lp2-hint">{line.quantityUnknown ? "購入数量は0ではなく「不明」として残します。" : "所有物の購入数量として残します。"}</p>
            : line.quantityUnknown && <p id={`${id}-unknown-hint`} className="lp2-hint">数量は0ではなく「不明」として残します。</p>}
        </div>
        <Field id={`${id}-amount`} label="金額（円）" hint="この明細全体の金額です。1個あたりの単価ではありません。" error={error("amount")}>
          <input id={`${id}-amount`} type="text" inputMode="numeric" autoComplete="off" value={line.amount} onChange={event => set({ amount: event.target.value })}
            aria-invalid={!!error("amount")} aria-describedby={describedBy(`${id}-amount-hint`, error("amount") && `${id}-amount-error`)} />
        </Field>
      </div>
      <LineStock id={id} line={line} product={chosen} durable={durable} stock={stock} shared={shared} mode={mode} refused={refused} error={error("stock")}
        onChange={change => onChange(change.stockEffect ? withEffect(line, change.stockEffect) : { ...line, position: change.position ?? null })} />
      {!chosen && (
        <details className="lp2-disclosure">
          <summary data-testid="line-kind-toggle">種類: <span className="lp2-disclosure-value">{productKindLabels[line.kind]}</span></summary>
          <Field id={`${id}-kind`} label="種類" hint="調理済みの料理・惣菜は食材と分け、衣服・耐久品は所有物として扱います。">
            <select id={`${id}-kind`} value={line.kind} onChange={event => onChange(withKind(line, event.target.value as ProductKind))} aria-describedby={`${id}-kind-hint`}>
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
 * initial counts as unsaved until saved is set. The stock basis of each existing receiving Product is
 * read and held here for the whole draft; refusal is the code of the last refused save, if any.
 */
/** How the entered paid total relates to the line sum, for the running total. */
function paidNote(paidTotal: string, lines: number): string {
  const paid = paidTotal.trim() === "" ? null : parseAmount(paidTotal);
  if (paid === null || paid === lines) return "";
  return paid > lines ? `／支払った合計 ${formatYen(paid)}（${formatYen(paid - lines)}は明細に配分しません）` : `／支払った合計 ${formatYen(paid)}（値引き ${formatYen(lines - paid)}を明細の金額の比で配分）`;
}
export function PurchaseForm({ id, initial, catalog, catalogNote, newLineDomains, submitLabel, continueLabel, locked, saved = false, mode = "create", refusal = null, onSubmit, cancelLabel, onCancel, children }: {
  id: string; initial: PurchaseDraft; catalog: readonly ProductChoice[]; catalogNote?: ReactNode; newLineDomains: readonly Domain[];
  submitLabel: string; locked: boolean; saved?: boolean; mode?: "create" | "correct"; refusal?: string | null;
  /** A second button that saves and stays on the form for the next purchase (#211); onSubmit then gets next = true. */
  continueLabel?: string;
  onSubmit(content: PurchaseContent, next: boolean): void; cancelLabel?: string; onCancel?: () => void; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<PurchaseErrors>({});
  const next = useRef(initial.lines.length);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog]);
  const receiving = useMemo(() => receivingProducts(draft.lines, catalogById), [draft.lines, catalogById]);
  const stock = usePurchaseStock(receiving);
  const refused = refusal !== null && stockRefusalCodes.has(refusal) && receiving.length > 0;
  // Saving waits for each basis being read; a failed read stays a visible refusal on its line instead.
  const stockLoading = [...stock.bases.values()].some(state => state.kind === "loading");
  const sharedBy = (line: LineDraft) => draft.lines.filter(item => item.productId && item.productId === line.productId && item.stockEffect === "receive").length;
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
  const submit = (stay: boolean) => {
    if (locked) return;
    const built = buildPurchase(draft, catalogById, stock.bases, mode);
    if (!built.ok) {
      setErrors(built.errors);
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
      return;
    }
    setErrors({});
    onSubmit(built.value, stay);
  };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={(event: FormEvent) => { event.preventDefault(); submit(false); }} noValidate>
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
        {/* The product choice stays described by this text (aria-describedby reads it while the panel is closed). */}
        <HeadingHelp id={`${id}-lines-title`} title="明細" name="明細" topic="品目の選び方" testId="purchase-lines-help">
          <p id={`${id}-lines-help`}>品目は記録済みの一覧から選ぶか、新しい品目として登録します。名前が同じでも、選ばない限り別の品目です。在庫に入れるかは数量とは別に明細ごとに選びます。</p>
        </HeadingHelp>
        {catalogNote}
        {errors.lines && <p role="alert" className="lp2-error">{errors.lines}</p>}
        {draft.lines.map((line, index) => (
          <LineFields key={line.uid} index={index} line={line} count={draft.lines.length} prefix={id} catalog={catalog} errors={errors} locked={locked}
            stock={stock} shared={sharedBy(line)} mode={mode} refused={refused} onChange={changed => setLine(line.uid, changed)} onRemove={() => removeLine(line.uid, index)} />
        ))}
        <div className="lp2-actions">
          <button id={`${id}-add`} type="button" className="lp2-button" onClick={addLine} disabled={locked || draft.lines.length >= maximumLines}>明細を追加</button>
        </div>
      </section>
      <details className="lp2-disclosure" open={draft.paidTotal !== "" || !!errors.paidTotal}>
        <summary>税・手数料・値引きがあるとき</summary>
        <Field id={`${id}-paid-total`} label="支払った合計（円・任意）" error={errors.paidTotal}
          hint="明細の合計と違うときだけ入力します。多い分（税・手数料）は明細に配分しない金額として残し、少ない分（値引き）は明細の金額の比で配分します。割り切れない1円未満の端数は配分しません。空欄なら明細の合計です。">
          <input id={`${id}-paid-total`} type="text" inputMode="numeric" autoComplete="off" value={draft.paidTotal} disabled={locked}
            onChange={event => setDraft({ ...draft, paidTotal: event.target.value })} aria-invalid={!!errors.paidTotal}
            aria-describedby={`${id}-paid-total-hint${errors.paidTotal ? ` ${id}-paid-total-error` : ""}`} />
        </Field>
      </details>
      <div className="lp2-purchase-footer">
        <p role="status" data-testid="purchase-total-preview">
          {preview.total === null ? "入力した金額の合計が扱える範囲を超えています。"
            : `入力した金額の合計: ${formatYen(preview.total)}${preview.unreadable ? `（金額を確認できない明細が${preview.unreadable}行あります）` : ""}${paidNote(draft.paidTotal, preview.total)}`}
        </p>
        {stockLoading && !locked && <p role="status" className="lp2-hint">品目の在庫の状態を読み込んでいます…</p>}
        {children}
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={locked || stockLoading}>{submitLabel}</button>
          {continueLabel && <button type="button" className="lp2-button" disabled={locked || stockLoading} onClick={() => submit(true)}>{continueLabel}</button>}
          {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>}
        </div>
      </div>
    </form>
  );
}
