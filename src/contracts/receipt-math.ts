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

/** Apportion explicitly known receipt-level tax/discount using largest remainder, in integer yen. */
export function receiptAmounts(draft: ReceiptDraft): number[] | null {
  if (draft.total === null || !draft.items.length || draft.adjustment === null || draft.items.some(i => i.amount === null)) return null;
  const sum = draft.items.reduce((s, i) => s + i.amount!, 0);
  if (sum + draft.adjustment !== draft.total || sum <= 0 || draft.items.some(i => i.amount! < 0)) return null;
  const weights = draft.items.map(i => i.amount! / sum * draft.total!);
  const amounts = weights.map(Math.floor);
  const remainder = draft.total - amounts.reduce((s, n) => s + n, 0);
  const order = weights.map((n, i) => ({ i, fraction: n - amounts[i] })).sort((a, b) => b.fraction - a.fraction || a.i - b.i);
  for (let i = 0; i < remainder; i++) amounts[order[i].i]++;
  return amounts;
}
export function receiptAllocations(draft: ReceiptDraft, fallback: Expense["category"], details = true) {
  const amounts = details ? receiptAmounts(draft) : null;
  if (!amounts) return [{ category: fallback, amount: draft.total ?? 0 }];
  const totals = new Map<Expense["category"], number>();
  draft.items.forEach((item, i) => totals.set(item.category, (totals.get(item.category) ?? 0) + amounts[i]));
  return [...totals].map(([category, amount]) => ({ category, amount }));
}
export function duplicateExpenses(expenses: Expense[], draft: ReceiptDraft) {
  return expenses.filter(e => (e.kind ?? "expense") === "expense" && e.status === "paid" && e.date === draft.date && e.amount === draft.total);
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
