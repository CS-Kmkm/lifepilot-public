// Client-safe receipt types and arithmetic. Keep zod and Node APIs out of this module: the browser bundle imports it.
import type { Expense } from "./lifestyle";

export const RECEIPT_CATEGORIES = ["groceries", "dining", "convenience", "household", "transport", "housing", "leisure", "other"] as const;
export type ReceiptCategory = typeof RECEIPT_CATEGORIES[number];
export const RECEIPT_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ReceiptMime = typeof RECEIPT_MIME_TYPES[number];
export interface ReceiptItem { name: string; raw_name: string; amount: number | null; category: ReceiptCategory; quantity: number | null; unit: string; uncertain: boolean; }
export interface ReceiptDraft {
  date: string | null; store: string; total: number | null;
  /** Net tax/discount outside the item lines. Unknown must remain null. */
  adjustment: number | null;
  items: ReceiptItem[]; warnings: string[];
}
export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;
export const MAX_RECEIPT_STORAGE = 32 * 1024 * 1024;
export const MAX_RECEIPT_JSON_BYTES = 45 * 1024 * 1024;
export const RECEIPT_RESTORE_BYTES = 50 * 1024 * 1024;
export const emptyReceiptDraft = (): ReceiptDraft => ({ date: null, store: "", total: null, adjustment: null, items: [], warnings: [] });
/** Length of the base64 text a portable backup holds for an original of this many bytes. */
export const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);

/** Known line amounts are facts; receipt-level tax and discounts never invent line prices. */
export function receiptAllocationStatus(draft: ReceiptDraft) {
  const known = draft.items.reduce((sum, item) => sum + Math.max(item.amount ?? 0, 0), 0);
  const residual = draft.total === null ? null : draft.total - known;
  const problem = draft.total === null ? "missing_total" : !Number.isInteger(draft.total) || draft.total < 0 || draft.items.some(item => item.amount !== null && !Number.isInteger(item.amount)) ? "invalid_amount" : residual! < 0 ? "negative_residual" : null;
  return { known, residual, problem };
}
export function receiptAmounts(draft: ReceiptDraft): number[] | null {
  if (receiptAllocationStatus(draft).problem) return null;
  return draft.items.map(item => Math.max(item.amount ?? 0, 0));
}
export function receiptAllocations(draft: ReceiptDraft, fallback: Expense["category"], details = true) {
  const amounts = details ? receiptAmounts(draft) : null;
  if (!amounts) return [{ category: fallback, amount: draft.total ?? 0 }];
  const totals = new Map<Expense["category"], number>();
  draft.items.forEach((item, i) => totals.set(item.category, (totals.get(item.category) ?? 0) + amounts[i]));
  const residual = receiptAllocationStatus(draft).residual!;
  if (residual > 0) totals.set("other", (totals.get("other") ?? 0) + residual);
  return [...totals].filter(([, amount]) => amount > 0).map(([category, amount]) => ({ category, amount }));
}
export function duplicateExpenses(expenses: Expense[], draft: ReceiptDraft) {
  return expenses.filter(e => (e.kind ?? "expense") === "expense" && e.status === "paid" && e.date === draft.date && e.amount === draft.total);
}
/** True when the transaction is one part of a receipt purchase split into several transactions; a whole receipt cannot be linked to it. */
export function partOfSplitReceipt(expenses: Expense[], expense: Expense) {
  // `split` is fixed when recorded, so it still holds after the other parts are reverted or the amount is corrected.
  return !!expense.receipt && (!!expense.receipt.split || expenses.some(e => e.id !== expense.id && e.receipt?.id === expense.receipt!.id));
}
/** A purchase recorded earlier from a receipt, possibly split into several transactions. */
export interface ReceiptPurchase { receipt_id: string; store: string; amount: number; transactions: number; }
type RecordedReceipt = { id: string; status: string; draft: Pick<ReceiptDraft, "date" | "store" | "total">; expense_ids: string[] };
/**
 * Earlier receipt purchases with the same date and total. Stock purchases split one receipt into several
 * transactions, so single-amount matching alone misses them. Each transaction keeps the receipt's printed date and
 * total, which survive deleting the receipt, re-shooting it (a different image hash), and later edits, cancellation
 * or reverts of some of the transactions.
 */
export function duplicateReceiptPurchases(expenses: Expense[], receipts: RecordedReceipt[], draft: ReceiptDraft, self: string): ReceiptPurchase[] {
  if (!draft.date || draft.total === null) return [];
  // A transaction already offered by duplicateExpenses can be linked there; it is not listed twice.
  const single = new Set(duplicateExpenses(expenses, draft).map(e => e.id));
  const groups = new Map<string, Expense[]>();
  for (const e of expenses) if (e.receipt && e.receipt.id !== self && e.receipt.date === draft.date && e.receipt.total === draft.total) groups.set(e.receipt.id, [...groups.get(e.receipt.id) ?? [], e]);
  const found: ReceiptPurchase[] = [];
  // Only a receipt recorded as one transaction is represented by that transaction; a split group stays listed.
  for (const [receipt_id, rows] of groups) if (!(rows.length === 1 && !rows[0].receipt!.split && single.has(rows[0].id))) found.push({ receipt_id, store: rows[0].store, amount: draft.total, transactions: rows.length });
  // Recorded receipts still in state also cover purchases linked to an existing transaction.
  for (const r of receipts) {
    if (r.id === self || r.status !== "recorded" || r.draft.date !== draft.date || r.draft.total !== draft.total) continue;
    if (groups.has(r.id) || r.expense_ids.some(id => single.has(id))) continue;
    found.push({ receipt_id: r.id, store: r.draft.store, amount: r.draft.total, transactions: r.expense_ids.length });
  }
  return found;
}
/** Total purchased quantity of one product across its receipt lines, compared with the shopping-list quantity. */
export function purchasedQuantity(lines: { quantity: number | null }[]): number | null {
  if (lines.some(line => line.quantity === null)) return null;
  return Math.round(lines.reduce((sum, line) => sum + line.quantity!, 0) * 1000) / 1000;
}
const integerIn = (n: number | null, min: number, max: number) => n === null || (Number.isInteger(n) && n >= min && n <= max);
/**
 * Lightweight browser-side check that mirrors receiptDraftSchema closely enough to point at the affected row.
 * The server still validates with the full schema.
 */
export function receiptDraftProblem(draft: ReceiptDraft): { row: number | null } | null {
  for (const [index, item] of draft.items.entries()) {
    if (!item.name.trim() || item.name.length > 200 || !integerIn(item.amount, -1_000_000_000, 1_000_000_000)
      || (item.quantity !== null && !(item.quantity > 0 && item.quantity <= 1_000_000)) || item.unit.length > 20) return { row: index };
  }
  const parsedDate = draft.date === null ? null : new Date(`${draft.date}T00:00:00Z`);
  const validDate = parsedDate === null || (/^\d{4}-\d{2}-\d{2}$/.test(draft.date!) && Number.isFinite(parsedDate.valueOf()) && parsedDate.toISOString().slice(0, 10) === draft.date);
  if (!validDate || draft.store.length > 200 || !integerIn(draft.total, 0, 1_000_000_000) || !integerIn(draft.adjustment, -1_000_000_000, 1_000_000_000) || draft.items.length > 100) return { row: null };
  return null;
}
