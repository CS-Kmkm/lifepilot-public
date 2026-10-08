import { z } from "zod";
import { dateOnly, instant, uuid, version } from "../modules/application/validation";
import type { Expense } from "./lifestyle";

export const receiptCategory = z.enum(["groceries", "dining", "convenience", "household", "transport", "housing", "leisure", "other"]);
const yen = z.number().int().min(0).max(1_000_000_000);
export const receiptItemSchema = z.object({
  name: z.string().trim().min(1).max(200), raw_name: z.string().max(200),
  amount: z.number().int().min(-1_000_000_000).max(1_000_000_000).nullable(),
  category: receiptCategory, quantity: z.number().positive().max(1_000_000).nullable(),
  unit: z.string().max(20), uncertain: z.boolean(),
}).strict();
export const receiptDraftSchema = z.object({
  date: dateOnly.nullable(), store: z.string().max(200), total: yen.nullable(),
  // Net tax/discount outside the item lines. Unknown must remain null.
  adjustment: z.number().int().min(-1_000_000_000).max(1_000_000_000).nullable(),
  items: z.array(receiptItemSchema).max(100), warnings: z.array(z.string().max(300)).max(12),
}).strict();
export type ReceiptDraft = z.infer<typeof receiptDraftSchema>;
export const emptyReceiptDraft = (): ReceiptDraft => ({ date: null, store: "", total: null, adjustment: null, items: [], warnings: [] });
export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;
export const MAX_RECEIPT_STORAGE = 32 * 1024 * 1024;
export const MAX_RECEIPT_JSON_BYTES = 45 * 1024 * 1024;
export const RECEIPT_RESTORE_BYTES = 50 * 1024 * 1024;
export const receiptOriginalSchema = z.object({
  name: z.string().min(1).max(200), mime: z.enum(["image/jpeg", "image/png", "image/webp"]),
  base64: z.string().min(4).max(MAX_RECEIPT_BYTES * 4 / 3 + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(s => s.length % 4 === 0),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const receiptSchema = z.object({
  id: uuid, version, created_at: instant, status: z.enum(["draft", "processing", "failed", "recorded"]),
  original: receiptOriginalSchema, draft: receiptDraftSchema, extracted: receiptDraftSchema.nullable(),
  attempts: z.number().int().min(0).max(3), error: z.string().max(400).nullable(),
  job: z.object({ id: uuid, started_at: instant, provider: z.enum(["ollama", "codex"]), model: z.string().min(1).max(200) }).strict().nullable(),
  expense_ids: z.array(uuid).max(101),
  history: z.array(z.object({ at: instant, action: z.enum(["analyzed", "edited", "recorded", "linked", "restored"]), draft: receiptDraftSchema.nullable() }).strict()).max(10),
}).strict();
export type Receipt = z.infer<typeof receiptSchema>;
export type ReceiptProvider = "ollama" | "codex";
export type ReceiptSummary = Omit<Receipt, "original" | "extracted" | "history"> & { original: Omit<Receipt["original"], "base64"> };
export function receiptSummary({ original, extracted: _extracted, history: _history, ...receipt }: Receipt): ReceiptSummary {
  const { base64: _base64, ...metadata } = original;
  return { ...receipt, original: metadata };
}
export function receiptHistory(receipt: Receipt, action: Receipt["history"][number]["action"], now: Date) {
  receipt.history = [...receipt.history, { at: now.toISOString(), action, draft: action === "restored" ? null : structuredClone(receipt.draft) }].slice(-10);
}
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
export const receiptStockSchema = z.object({ index: z.number().int().min(0).max(99), product_id: uuid,
  quantity: z.number().positive().max(1_000_000).refine(n => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.000001),
  unit: z.string().min(1).max(20), expiry: dateOnly.nullable(),
}).strict();
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P) => z.object({ kind: z.literal(kind), operation_key: uuid, expected_version: version, payload }).strict();
export const receiptCommands = [
  cmd("receipt.edit", z.object({ id: uuid, receipt_version: version, draft: receiptDraftSchema }).strict()),
  cmd("receipt.delete", z.object({ id: uuid, receipt_version: version }).strict()),
  cmd("receipt.confirm", z.object({ id: uuid, receipt_version: version, draft: receiptDraftSchema,
    category: receiptCategory, use_details: z.boolean(), account_id: uuid.nullable(), link_id: uuid.nullable(),
    duplicate_acknowledged: z.boolean(), stocks: z.array(receiptStockSchema).max(50), confirmed: z.literal(true),
  }).strict()),
] as const;
