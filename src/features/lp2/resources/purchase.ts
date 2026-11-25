import type { RecordRef } from "../api";
import type { DiffRow } from "../drafts";
import { domainLabels, domains, formatDate, isLocalDate, type Domain } from "../model";
import { activeLines, formatYen, purchaseAbilities, quantityText, type AllocationFact, type ProductKind, type PurchaseFacts, type PurchaseLineFact } from "./resourceApi";
import { exactPosition, samePosition, stockSummary, type StockBasisState, type StockEffect, type StockPosition } from "./purchaseStock";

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
  /** receive records one receipt even when the quantity is unknown; none changes no stock even with a known quantity. Durable is always none. */
  stockEffect: StockEffect;
  /** The explicit placement of a receipt into an existing Product; null until chosen, never derived from a date. Always null on none. */
  position: StockPosition | null;
}
/** paidTotal: what was actually paid when tax, fees or a discount make it differ from the lines; empty means the line sum. */
export interface PurchaseDraft { title: string; dateKnown: boolean; date: string; lines: LineDraft[]; paidTotal: string }
export interface LineContent {
  origin: string | null; product_id: string | null; name: string; unit: string; product_kind: ProductKind; quantity: number | null; amount: number; domains: Domain[];
  stock_effect: StockEffect; stock_position?: StockPosition;
}
/** inventory_states: the one original state ref of each distinct existing Product that receives; never Product or anchor refs. */
export interface PurchaseContent { title: string; purchased_on: string | null; lines: LineContent[]; inventory_states: RecordRef[]; paid_total: number | null }
export type PurchaseErrors = Record<string, string>;
export type BuiltPurchase = { ok: true; value: PurchaseContent } | { ok: false; errors: PurchaseErrors };

export const maximumLines = 200;
const maximumQuantity = 1_000_000_000;

/** A new line is a new material item that visibly starts as a receipt. */
export const emptyLine = (uid: string, lineDomains: readonly Domain[]): LineDraft =>
  ({ uid, origin: null, productId: "", name: "", unit: "個", kind: "material", quantity: "", quantityUnknown: false, amount: "", domains: domainSet(lineDomains), stockEffect: "receive", position: null });
/**
 * A line pointed at another Product, or at a new item (null). Quantity, amount and Domains stay; a placement
 * decided against the previous Product never carries over. A durable Product is none; leaving a durable
 * kind returns to the visible receive default; otherwise the person's effect stays.
 */
export function withProduct(line: LineDraft, product: ProductChoice | null): LineDraft {
  if (!product) return { ...line, productId: "", position: null };
  const stockEffect = product.kind === "durable" ? "none" : line.kind === "durable" ? "receive" : line.stockEffect;
  return { ...line, productId: product.id, name: product.name, unit: product.unit, kind: product.kind, stockEffect, position: null };
}
/** A new item's kind: durable is always none and has no placement. */
export function withKind(line: LineDraft, kind: ProductKind): LineDraft {
  if (kind === "durable") return { ...line, kind, stockEffect: "none", position: null };
  return { ...line, kind, ...(line.kind === "durable" ? { stockEffect: "receive" as const, position: null } : {}) };
}
/** A changed effect invalidates any placement chosen for the previous effect. */
export const withEffect = (line: LineDraft, stockEffect: StockEffect): LineDraft =>
  line.kind === "durable" ? line : { ...line, stockEffect, position: null };
/** The distinct existing consumable Products some line will receive into, in line order: each needs one stock basis. */
export function receivingProducts(lines: readonly LineDraft[], catalog: ReadonlyMap<string, ProductChoice>): string[] {
  const ids: string[] = [];
  for (const line of lines) {
    const product = line.productId ? catalog.get(line.productId) : undefined;
    if (product && product.kind !== "durable" && line.stockEffect === "receive" && !ids.includes(product.id)) ids.push(product.id);
  }
  return ids;
}
export const emptyPurchaseDraft = (date: string, lineDomains: readonly Domain[]): PurchaseDraft =>
  ({ title: "", dateKnown: true, date, lines: [emptyLine("l0", lineDomains)], paidTotal: "" });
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

/** Why a receipt into an existing Product cannot be sent with the basis as read, or null with its placement. */
function receiptPlacement(line: LineDraft, basis: StockBasisState | undefined, mode: "create" | "correct"): { error: string } | { position: StockPosition; ref: RecordRef } {
  if (!basis || basis.kind === "loading") return { error: "この品目の在庫の状態を読み込んでいます。読み込みが終わってから保存してください。" };
  if (basis.kind === "failed") return { error: "この品目の在庫の状態を読み込めていません。確認の有無が分からないため、読み込み直してから保存してください。" };
  if (!basis.settled) return { error: "読み込んだ後に在庫の状態が変わりました。最新の状態と比べて確認してから保存してください。" };
  if (basis.observations > 0 && mode === "correct") return { error: "残量確認の記録がある品目は、明細と在庫の照合ができるまで訂正では在庫に入れられません。「在庫に入れない」を選んでください。" };
  if (basis.observations > 0 && !line.position) return { error: "残量確認との前後関係を選んでください。購入日からは決めません。" };
  if (basis.observations === 0 && line.position?.kind === "after_observation") return { error: "この品目には残量確認がありません。前後関係を選び直してください。" };
  // Never observed: before the first confirmation is the visible, explained default.
  return { position: exactPosition(line.position ?? { kind: "before_first" }), ref: basis.ref };
}

/**
 * Validated content of a purchase form. A chosen Product sends its own canonical name, unit and kind.
 * stock holds the basis read for each existing receiving Product; every receipt into one sends a placement,
 * and its Product's one original state ref goes once into inventory_states. New items and none lines send neither.
 */
export function buildPurchase(draft: PurchaseDraft, catalog: ReadonlyMap<string, ProductChoice>,
  stock: ReadonlyMap<string, StockBasisState> = new Map(), mode: "create" | "correct" = "create"): BuiltPurchase {
  const errors: PurchaseErrors = {};
  const states = new Map<string, RecordRef>();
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
    // The effect is the person's choice, independent of the quantity; a durable item never receives.
    const kind = product?.kind ?? line.kind, effect: StockEffect = kind === "durable" ? "none" : line.stockEffect;
    let position: StockPosition | undefined;
    if (effect === "receive" && product) {
      const placed = receiptPlacement(line, stock.get(product.id), mode);
      if ("error" in placed) errors[`${line.uid}-stock`] = placed.error;
      else {
        position = placed.position;
        if (!states.has(product.id)) states.set(product.id, placed.ref);
      }
    }
    if (amount === null || (!line.quantityUnknown && quantity === null)) continue;
    lines.push({
      origin: line.origin, product_id: product?.id ?? null,
      name: product?.name ?? line.name.trim(), unit: product?.unit ?? line.unit.trim(), product_kind: kind,
      quantity, amount, domains: domainSet(line.domains), stock_effect: effect, ...(position ? { stock_position: position } : {}),
    });
  }
  if (!errors.lines && !Number.isSafeInteger(lines.reduce((sum, line) => sum + line.amount, 0))) errors.lines = "合計金額が扱える範囲を超えています。";
  const paid = draft.paidTotal.trim() === "" ? null : parseAmount(draft.paidTotal);
  if (draft.paidTotal.trim() !== "" && paid === null) errors.paidTotal = "支払った合計は0以上の整数（円）で入力するか、空欄にしてください。";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { title: draft.title.trim(), purchased_on: draft.dateKnown ? draft.date : null, lines, inventory_states: [...states.values()], paid_total: paid } };
}

const lineInput = (line: LineContent) => ({
  ...(line.product_id ? { product_id: line.product_id } : {}),
  name: line.name, unit: line.unit, product_kind: line.product_kind, quantity: line.quantity, amount: line.amount, domains: line.domains,
  stock_effect: line.stock_effect, ...(line.stock_position ? { stock_position: exactPosition(line.stock_position) } : {}),
});
/** Refs exactly as read: only the fields the Command schema accepts. */
const exactRefs = (refs: readonly RecordRef[]) => refs.map(({ type, id, revision }) => ({ type, id, revision }));
/** inventory_states is sent only when some existing Product receives; it is never mixed with expected_revisions. */
export const purchaseCreatePayload = (key: string, content: PurchaseContent) => ({
  operation_key: key, title: content.title, purchased_on: content.purchased_on, lines: content.lines.map(lineInput),
  ...(content.inventory_states.length ? { inventory_states: exactRefs(content.inventory_states) } : {}),
  ...(content.paid_total !== null ? { paid_total: content.paid_total } : {}),
});
export const purchaseCorrectPayload = (key: string, content: PurchaseContent, id: string, refs: readonly RecordRef[]) =>
  ({ ...purchaseCreatePayload(key, content), purchase_id: id, expected_revisions: exactRefs(refs) });
export const purchaseCancelPayload = (key: string, id: string, refs: readonly RecordRef[]) =>
  ({ operation_key: key, purchase_id: id, expected_revisions: exactRefs(refs) });
/** A refund split over the original expense's line allocations, plus any part outside them (tax, fees) left unallocated. */
export const refundPayload = (key: string, transactionId: string, parts: readonly { allocation_id: string; amount: number }[], refs: readonly RecordRef[], unallocated = 0) =>
  ({ operation_key: key, transaction_id: transactionId, amount: parts.reduce((sum, part) => sum + part.amount, unallocated), allocations: [...parts], expected_revisions: exactRefs(refs) });

/** The stored effect of a line; a durable line is none whatever an older read says. */
const effectOfFact = (line: PurchaseLineFact): StockEffect => line.product_kind === "durable" ? "none" : line.stock_effect;
/**
 * A correction starts from the active lines only; cancelled history never seeds an edit. Each line keeps
 * its stored effect, and a receipt its placement as read from its owned movement (positions by line id),
 * so an unedited line is sent back unchanged. A receipt whose placement was not read stays unchosen.
 */
export function draftFromPurchase(facts: PurchaseFacts, fallbackDate: string, positions: ReadonlyMap<string, StockPosition> = new Map()): PurchaseDraft {
  return {
    title: facts.purchase.title, dateKnown: facts.purchase.purchased_on !== null, date: facts.purchase.purchased_on ?? fallbackDate,
    lines: activeLines(facts).map((line, index) => ({
      uid: `l${index}`, origin: line.id, productId: line.product_id, name: line.name, unit: line.unit, kind: line.product_kind as ProductKind,
      quantity: line.quantity === null ? "" : String(line.quantity), quantityUnknown: line.quantity === null, amount: String(line.amount), domains: domainSet(line.domains),
      stockEffect: effectOfFact(line), position: effectOfFact(line) === "receive" ? positions.get(line.id) ?? null : null,
    })),
    paidTotal: paidTotalOf(facts) === null ? "" : String(paidTotalOf(facts)),
  };
}
/**
 * A new purchase with the content of an earlier one (#212): its title, and each active line's Product, unit, kind,
 * Domains and stock effect, with the earlier quantity and amount to change. Dated today; no line points back at the
 * earlier lines (origin null) and no receipt placement is carried, so it is saved as a purchase of its own.
 */
export function againPurchaseDraft(facts: PurchaseFacts, today: string): PurchaseDraft {
  const seeded = draftFromPurchase(facts, today);
  return { title: seeded.title, dateKnown: true, date: today, lines: seeded.lines.map(line => ({ ...line, origin: null, position: null })), paidTotal: "" };
}
/** The paid total of a purchase when it differs from its active lines (tax, fees, a discount), else null. */
export function paidTotalOf(facts: PurchaseFacts): number | null {
  const expense = purchaseAbilities(facts).expense, lines = activeLines(facts).reduce((sum, line) => sum + line.amount, 0);
  return expense && expense.amount !== lines ? expense.amount : null;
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

/**
 * How much of the expense outside its line allocations (tax, fees left unallocated) is not yet refunded: the expense
 * less its allocations, less what earlier refunds returned beyond their own allocations.
 */
export function unallocatedRefundable(facts: PurchaseFacts): number {
  const expense = purchaseAbilities(facts).expense;
  if (!expense) return 0;
  const live = facts.allocations.filter(item => item.status === "active");
  const allocated = live.filter(item => item.transaction_id === expense.id).reduce((sum, item) => sum + item.amount, 0);
  const refunds = facts.transactions.filter(item => item.status === "active" && item.refund_of === expense.id);
  const refundedOutside = refunds.reduce((sum, refund) => sum + refund.amount - live.filter(item => item.transaction_id === refund.id).reduce((total, item) => total + item.amount, 0), 0);
  return Math.max(0, expense.amount - allocated - refundedOutside);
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
const sameLine = (before: PurchaseLineFact, after: LineContent, position: StockPosition | null) => before.product_id === after.product_id && before.quantity === after.quantity
  && before.amount === after.amount && domainSet(before.domains).join() === after.domains.join()
  && effectOfFact(before) === after.stock_effect && (after.stock_effect === "none" || samePosition(position, after.stock_position));
const stockOfFact = (line: PurchaseLineFact, positions: ReadonlyMap<string, StockPosition>) =>
  stockSummary(effectOfFact(line), effectOfFact(line) === "receive" ? positions.get(line.id) : null);
const stockOfContent = (line: LineContent) => stockSummary(line.stock_effect, line.stock_position);
/**
 * Before/after rows of a correction: purchase fields, the paid total, the Domain split and every line by its
 * origin, including its stock effect and placement (positions: each stored receipt's placement by line id).
 */
export function purchaseDiffRows(facts: PurchaseFacts, after: PurchaseContent, positions: ReadonlyMap<string, StockPosition> = new Map()): DiffRow[] {
  const before = activeLines(facts), expense = purchaseAbilities(facts).expense;
  const afterTotal = after.paid_total ?? after.lines.reduce((sum, line) => sum + line.amount, 0);
  const rows: DiffRow[] = [
    { label: "購入の名前", before: facts.purchase.title, after: after.title, changed: facts.purchase.title !== after.title },
    { label: "購入日", before: purchaseDateText(facts.purchase.purchased_on), after: purchaseDateText(after.purchased_on), changed: facts.purchase.purchased_on !== after.purchased_on },
    { label: after.paid_total === null ? "支払い（明細金額の合計）" : "支払い（支払った合計）", before: expense ? formatYen(expense.amount) : "支払いなし", after: formatYen(afterTotal), changed: expense?.amount !== afterTotal },
    { label: "領域ごとの明細金額", before: domainBreakdown(before), after: domainBreakdown(after.lines), changed: domainBreakdown(before) !== domainBreakdown(after.lines) },
  ];
  before.forEach((line, index) => {
    const next = after.lines.find(item => item.origin === line.id);
    rows.push({
      label: `明細${index + 1}「${line.name}」`, before: `${lineSummary(line)}・${stockOfFact(line, positions)}`,
      after: next ? `${lineSummary(next)}・${stockOfContent(next)}${next.product_id === line.product_id ? "" : next.product_id ? "（別の既存品目）" : "（新しい品目として登録）"}` : "（この明細を削除）",
      changed: !next || !sameLine(line, next, positions.get(line.id) ?? null),
    });
  });
  after.lines.filter(line => !before.some(item => item.id === line.origin)).forEach((line, index) => rows.push({
    label: `追加する明細${index + 1}「${line.name}」`, before: "（なし）", after: `${lineSummary(line)}・${stockOfContent(line)}${line.product_id ? "（既存の品目）" : "（新しい品目として登録）"}`, changed: true,
  }));
  return rows;
}
