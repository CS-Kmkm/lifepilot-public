import type { RecordRef } from "../api";
import type { DiffRow } from "../drafts";
import { domainLabels, domains, formatDate, isLocalDate, type Domain } from "../model";
import { activeLines, formatYen, purchaseAbilities, quantityText, type AllocationFact, type ProductKind, type PurchaseFacts, type PurchaseLineFact } from "./resourceApi";

// Purchase form drafts and the exact purchase.* / transaction.refund payloads built from them. Pure.
// Input is checked exactly as the Command schema checks it (src/lp2/service.ts): nothing is rounded.

/** An existing Product a line can reuse by its id; its canonical name, unit and kind are sent unchanged. */
export interface ProductChoice { id: string; name: string; unit: string; kind: ProductKind }
export interface LineDraft {
  /** Stable React key of the row within one form. */
  uid: string;
  /** The active line this row was seeded from in a correction; null for a row added now. */
  origin: string | null;
  /** "" means an explicit new item; otherwise the chosen Product id. */
  productId: string;
  name: string; unit: string; kind: ProductKind;
  quantity: string; quantityUnknown: boolean; amount: string; domains: Domain[];
  /** A line seeded from a no-receipt ("none") line keeps that stock effect; a correction never turns it into a receipt. */
  stockEffect?: "none";
}
export interface PurchaseDraft { title: string; dateKnown: boolean; date: string; lines: LineDraft[] }
export interface LineContent { origin: string | null; product_id: string | null; name: string; unit: string; product_kind: ProductKind; quantity: number | null; amount: number; domains: Domain[]; stock_effect?: "none" }
export interface PurchaseContent { title: string; purchased_on: string | null; lines: LineContent[] }
export type PurchaseErrors = Record<string, string>;
export type BuiltPurchase = { ok: true; value: PurchaseContent } | { ok: false; errors: PurchaseErrors };

export const maximumLines = 200;
const maximumQuantity = 1_000_000_000;

export const emptyLine = (uid: string, lineDomains: readonly Domain[]): LineDraft =>
  ({ uid, origin: null, productId: "", name: "", unit: "個", kind: "material", quantity: "", quantityUnknown: false, amount: "", domains: domainSet(lineDomains) });
export const emptyPurchaseDraft = (date: string, lineDomains: readonly Domain[]): PurchaseDraft =>
  ({ title: "", dateKnown: true, date, lines: [emptyLine("l0", lineDomains)] });
/** A Domain set in the fixed Domain order: the order a list was written in is not a fact. */
export const domainSet = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));

/** Trimmed text as the Command stores it, or the reason it is refused (length counted as the server counts it). */
function checkText(value: string, max: number, label: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return `${label}を入力してください。`;
  if (trimmed.length > max || trimmed.includes("\u0000")) return `${label}は${max}文字以内で入力してください。`;
  return null;
}
/** A positive decimal with at most 6 fractional digits up to 1,000,000,000; anything else is refused, not rounded. */
export function parseQuantity(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value > 0 && value <= maximumQuantity ? value : null;
}
/** Whole yen written as plain digits, 0 or more, within the safe integer range. */
export function parseAmount(text: string): number | null {
  const trimmed = text.trim();
  if (!/^(0|[1-9]\d{0,15})$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}
/** Sum of the amounts typed so far, for a preview only; null when it leaves the safe integer range. */
export function enteredTotal(lines: readonly LineDraft[]): { total: number | null; unreadable: number } {
  let total = 0, unreadable = 0;
  for (const line of lines) {
    const amount = parseAmount(line.amount);
    if (amount === null) unreadable++;
    else total += amount;
  }
  return { total: Number.isSafeInteger(total) ? total : null, unreadable };
}

/** Validated content of a purchase form. A chosen Product sends its own canonical name, unit and kind. */
export function buildPurchase(draft: PurchaseDraft, catalog: ReadonlyMap<string, ProductChoice>): BuiltPurchase {
  const errors: PurchaseErrors = {};
  const title = checkText(draft.title, 500, "購入の名前");
  if (title) errors.title = title;
  if (draft.dateKnown && !isLocalDate(draft.date)) errors.date = "購入日を入力するか、「購入日が分からない」を選んでください。";
  if (!draft.lines.length) errors.lines = "明細を1行以上入力してください。";
  if (draft.lines.length > maximumLines) errors.lines = `明細は${maximumLines}行までです。`;
  const lines: LineContent[] = [];
  for (const line of draft.lines) {
    const product = line.productId ? catalog.get(line.productId) ?? null : null;
    if (line.productId && !product) errors[`${line.uid}-product`] = "選んだ品目を確認できません。一覧から選び直すか、新しい品目にしてください。";
    if (!line.productId) {
      const name = checkText(line.name, 500, "品名"), unit = checkText(line.unit, 100, "単位");
      if (name) errors[`${line.uid}-name`] = name;
      if (unit) errors[`${line.uid}-unit`] = unit;
    }
    const quantity = line.quantityUnknown ? null : parseQuantity(line.quantity);
    if (!line.quantityUnknown && quantity === null) errors[`${line.uid}-quantity`] = "数量は0より大きい数（小数は6桁まで）で入力するか、「数量が分からない」を選んでください。";
    const amount = parseAmount(line.amount);
    if (amount === null) errors[`${line.uid}-amount`] = "金額は0以上の整数（円）で入力してください。";
    if (amount === null || (!line.quantityUnknown && quantity === null)) continue;
    lines.push({
      origin: line.origin, product_id: product?.id ?? null,
      name: product?.name ?? line.name.trim(), unit: product?.unit ?? line.unit.trim(), product_kind: product?.kind ?? line.kind,
      quantity, amount, domains: domainSet(line.domains), ...(line.stockEffect === "none" ? { stock_effect: "none" as const } : {}),
    });
  }
  if (!errors.lines && !Number.isSafeInteger(lines.reduce((sum, line) => sum + line.amount, 0))) errors.lines = "合計金額が扱える範囲を超えています。";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { title: draft.title.trim(), purchased_on: draft.dateKnown ? draft.date : null, lines } };
}

const lineInput = (line: LineContent) => ({
  ...(line.product_id ? { product_id: line.product_id } : {}),
  name: line.name, unit: line.unit, product_kind: line.product_kind, quantity: line.quantity, amount: line.amount, domains: line.domains,
  ...(line.stock_effect ? { stock_effect: line.stock_effect } : {}),
});
/** Refs exactly as read: only the fields the Command schema accepts. */
const exactRefs = (refs: readonly RecordRef[]) => refs.map(({ type, id, revision }) => ({ type, id, revision }));
export const purchaseCreatePayload = (key: string, content: PurchaseContent) =>
  ({ operation_key: key, title: content.title, purchased_on: content.purchased_on, lines: content.lines.map(lineInput) });
export const purchaseCorrectPayload = (key: string, content: PurchaseContent, id: string, refs: readonly RecordRef[]) =>
  ({ ...purchaseCreatePayload(key, content), purchase_id: id, expected_revisions: exactRefs(refs) });
export const purchaseCancelPayload = (key: string, id: string, refs: readonly RecordRef[]) =>
  ({ operation_key: key, purchase_id: id, expected_revisions: exactRefs(refs) });
/** A refund split over the original expense's line allocations; its amount is exactly their sum. */
export const refundPayload = (key: string, transactionId: string, parts: readonly { allocation_id: string; amount: number }[], refs: readonly RecordRef[]) =>
  ({ operation_key: key, transaction_id: transactionId, amount: parts.reduce((sum, part) => sum + part.amount, 0), allocations: [...parts], expected_revisions: exactRefs(refs) });

/** A correction starts from the active lines only; cancelled history never seeds an edit. */
export function draftFromPurchase(facts: PurchaseFacts, fallbackDate: string): PurchaseDraft {
  return {
    title: facts.purchase.title, dateKnown: facts.purchase.purchased_on !== null, date: facts.purchase.purchased_on ?? fallbackDate,
    lines: activeLines(facts).map((line, index) => ({
      uid: `l${index}`, origin: line.id, productId: line.product_id, name: line.name, unit: line.unit, kind: line.product_kind as ProductKind,
      quantity: line.quantity === null ? "" : String(line.quantity), quantityUnknown: line.quantity === null, amount: String(line.amount), domains: domainSet(line.domains),
      ...(line.stock_effect === "none" && line.product_kind !== "durable" ? { stockEffect: "none" as const } : {}),
    })),
  };
}
/** The Products of the active lines, so a correction can keep each line's own Product even beyond the listed cap. */
export const productsOfLines = (lines: readonly PurchaseLineFact[]): ProductChoice[] =>
  lines.map(line => ({ id: line.product_id, name: line.name, unit: line.unit, kind: line.product_kind as ProductKind }));

/** Each original expense allocation with the line it pays for and how much of it is not yet refunded. */
export function refundTargets(facts: PurchaseFacts): { allocation: AllocationFact; line: PurchaseLineFact | null; remaining: number }[] {
  const expense = purchaseAbilities(facts).expense;
  if (!expense) return [];
  const live = facts.allocations.filter(item => item.status === "active");
  return live.filter(item => item.transaction_id === expense.id && item.refund_of_allocation_id === null).map(allocation => ({
    allocation,
    line: facts.lines.find(line => line.id === allocation.purchase_line_id) ?? null,
    remaining: allocation.amount - live.filter(item => item.refund_of_allocation_id === allocation.id).reduce((sum, item) => sum + item.amount, 0),
  }));
}
/** How much of the expense is not yet refunded, from the active refunds of this purchase. */
export function refundableTotal(facts: PurchaseFacts): number {
  const expense = purchaseAbilities(facts).expense;
  if (!expense) return 0;
  return expense.amount - facts.transactions.filter(item => item.status === "active" && item.refund_of === expense.id).reduce((sum, item) => sum + item.amount, 0);
}

export const purchaseDateText = (date: string | null) => date === null ? "購入日不明" : formatDate(date);
type LineFacts = { name: string; unit: string; quantity: number | null; amount: number; domains: readonly Domain[] };
const domainNames = (values: readonly Domain[]) => values.length ? domainSet(values).map(domain => domainLabels[domain]).join("＋") : "未分類";
export const lineSummary = (line: LineFacts) => `${line.name}・${quantityText(line.quantity, line.unit)}・${formatYen(line.amount)}・${domainNames(line.domains)}`;
/**
 * Entered line amounts grouped by their Domain set: a line in two Domains is one group, never split or
 * counted twice. A preview of the form only; saved totals are always read back from the server.
 */
export function domainBreakdown(lines: readonly LineFacts[]): string {
  const groups = new Map<string, number>();
  for (const line of lines) groups.set(domainNames(line.domains), (groups.get(domainNames(line.domains)) ?? 0) + line.amount);
  return groups.size ? [...groups].map(([name, amount]) => `${name} ${formatYen(amount)}`).join("・") : "明細なし";
}
const sameLine = (before: PurchaseLineFact, after: LineContent) => before.product_id === after.product_id && before.quantity === after.quantity
  && before.amount === after.amount && domainSet(before.domains).join() === after.domains.join();
/** Before/after rows of a correction: purchase fields, the paid total, the Domain split and every line by its origin. */
export function purchaseDiffRows(facts: PurchaseFacts, after: PurchaseContent): DiffRow[] {
  const before = activeLines(facts), expense = purchaseAbilities(facts).expense;
  const afterTotal = after.lines.reduce((sum, line) => sum + line.amount, 0);
  const rows: DiffRow[] = [
    { label: "購入の名前", before: facts.purchase.title, after: after.title, changed: facts.purchase.title !== after.title },
    { label: "購入日", before: purchaseDateText(facts.purchase.purchased_on), after: purchaseDateText(after.purchased_on), changed: facts.purchase.purchased_on !== after.purchased_on },
    { label: "支払い（明細金額の合計）", before: expense ? formatYen(expense.amount) : "支払いなし", after: formatYen(afterTotal), changed: expense?.amount !== afterTotal },
    { label: "領域ごとの明細金額", before: domainBreakdown(before), after: domainBreakdown(after.lines), changed: domainBreakdown(before) !== domainBreakdown(after.lines) },
  ];
  before.forEach((line, index) => {
    const next = after.lines.find(item => item.origin === line.id);
    rows.push({
      label: `明細${index + 1}「${line.name}」`, before: lineSummary(line),
      after: next ? `${lineSummary(next)}${next.product_id === line.product_id ? "" : next.product_id ? "（別の既存品目）" : "（新しい品目として登録）"}` : "（この明細を削除）",
      changed: !next || !sameLine(line, next),
    });
  });
  after.lines.filter(line => !before.some(item => item.id === line.origin)).forEach((line, index) => rows.push({
    label: `追加する明細${index + 1}「${line.name}」`, before: "（なし）", after: `${lineSummary(line)}${line.product_id ? "（既存の品目）" : "（新しい品目として登録）"}`, changed: true,
  }));
  return rows;
}
