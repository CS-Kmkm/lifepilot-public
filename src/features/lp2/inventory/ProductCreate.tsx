"use client";

import { useRef, useState, type FormEvent } from "react";
import { CommandStatus, DomainPicker, Field } from "../fields";
import { useCommand } from "../hooks";
import { confirmDiscard, useUnsaved } from "../Shell";
import { productKindLabels } from "../resources/resourceApi";
import { checkProduct, emptyProductDraft, productCreatePayload, resultId, type ProductDraft, type ProductField } from "./inventoryApi";
import { FocusHeading } from "./parts";

const kinds = ["material", "prepared"] as const;
const trackingHints = {
  tracked: "入出庫や残量確認を記録して、今の在庫を確かめます。",
  catalog_only: "名前と単位だけを登録します。あとで入出庫や残量確認を記録すると、在庫の管理を始めます。",
} as const;

/**
 * A standalone Product: name, unit, kind, explicit tracking intent and confirmed Domains. Nothing about
 * money, a purchase or an amount is created; real stock facts are recorded on the Product afterwards.
 */
export function ProductCreatePanel({ onDone, onClose }: { onDone(productId: string | null, name: string): void; onClose(): void }) {
  const command = useCommand();
  const [draft, setDraft] = useState<ProductDraft>(emptyProductDraft);
  const [errors, setErrors] = useState<Partial<Record<ProductField, string>>>({});
  const form = useRef<HTMLFormElement>(null);
  const done = command.phase.kind === "done";
  const dirty = !done && JSON.stringify(draft) !== JSON.stringify(emptyProductDraft);
  useUnsaved(dirty);
  const set = (patch: Partial<ProductDraft>) => {
    if (command.locked) return;
    setDraft(current => ({ ...current, ...patch }));
    if (command.phase.kind === "rejected" || command.phase.kind === "auth") command.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (command.locked || done) return;
    const checked = checkProduct(draft);
    if (!checked.ok) {
      setErrors(checked.errors);
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true'], fieldset[data-invalid='true'] input")?.focus());
      return;
    }
    setErrors({});
    const content = checked.value;
    void command.send("product.create", key => productCreatePayload(key, content), result => onDone(resultId(result, "product_id"), content.name));
  };
  return (
    <section className="lp2-card lp2-stack lp2-stock-panel" aria-labelledby="stock-create-title" data-testid="stock-create">
      <FocusHeading id="stock-create-title">品目を登録</FocusHeading>
      <p className="lp2-muted">買った記録がなくても、家にある物を品目として登録できます。金額や支払いは作りません。</p>
      <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
        <div className="lp2-row">
          <Field id="stock-create-name" label="品名" error={errors.name}>
            <input id="stock-create-name" type="text" autoComplete="off" value={draft.name} disabled={command.locked || done} maxLength={500}
              onChange={event => set({ name: event.target.value })} aria-invalid={!!errors.name} aria-describedby={errors.name ? "stock-create-name-error" : undefined} />
          </Field>
          <Field id="stock-create-unit" label="単位" hint="個・本・g など。登録した後は変えられません。" error={errors.unit}>
            <input id="stock-create-unit" type="text" autoComplete="off" value={draft.unit} disabled={command.locked || done} maxLength={100}
              onChange={event => set({ unit: event.target.value })} aria-invalid={!!errors.unit} aria-describedby={["stock-create-unit-hint", errors.unit && "stock-create-unit-error"].filter(Boolean).join(" ")} />
          </Field>
        </div>
        <fieldset className="lp2-fieldset" disabled={command.locked || done} data-invalid={errors.kind ? "true" : undefined} aria-describedby={errors.kind ? "stock-create-kind-error" : undefined}>
          <legend>どんな物ですか</legend>
          <div className="lp2-segmented">
            {kinds.map(kind => (
              <label key={kind} htmlFor={`stock-create-kind-${kind}`}>
                <input id={`stock-create-kind-${kind}`} type="radio" name="stock-create-kind" checked={draft.kind === kind} onChange={() => set({ kind })} />
                <span>{productKindLabels[kind]}</span>
              </label>
            ))}
          </div>
          {errors.kind && <p id="stock-create-kind-error" className="lp2-error" role="alert">{errors.kind}</p>}
        </fieldset>
        <fieldset className="lp2-fieldset" disabled={command.locked || done} data-invalid={errors.tracking ? "true" : undefined} aria-describedby={errors.tracking ? "stock-create-tracking-error" : undefined}>
          <legend>在庫の管理</legend>
          <div className="lp2-stock-options">
            {(["tracked", "catalog_only"] as const).map(tracking => (
              <label key={tracking} htmlFor={`stock-create-tracking-${tracking}`}>
                <input id={`stock-create-tracking-${tracking}`} type="radio" name="stock-create-tracking" checked={draft.tracking === tracking} onChange={() => set({ tracking })} />
                <span>{tracking === "tracked" ? "在庫を管理する" : "品目の登録だけにする"}<small>{trackingHints[tracking]}</small></span>
              </label>
            ))}
          </div>
          {errors.tracking && <p id="stock-create-tracking-error" className="lp2-error" role="alert">{errors.tracking}</p>}
        </fieldset>
        <DomainPicker id="stock-create-domains" value={draft.domains} onChange={domains => set({ domains })} disabled={command.locked || done} />
        <p className="lp2-hint">領域を選ばないときは未分類として登録します。種類と単位は、記録の意味を変えないよう登録後は変えられません。</p>
        <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={command.locked || done}>この内容で登録</button>
          <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) onClose(); }}>やめる</button>
        </div>
      </form>
    </section>
  );
}
