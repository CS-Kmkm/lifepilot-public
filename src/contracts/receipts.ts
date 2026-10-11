import { z } from "zod";
import { dateOnly, instant, uuid, version } from "../modules/application/validation";
import { MAX_RECEIPT_BYTES, RECEIPT_CATEGORIES, RECEIPT_MIME_TYPES, type ReceiptDraft } from "./receipt-math";
export * from "./receipt-math";

export const receiptCategory = z.enum(RECEIPT_CATEGORIES);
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
// The browser uses the zod-free ReceiptDraft type; keep both definitions identical.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const draftTypesMatch: Same<z.infer<typeof receiptDraftSchema>, ReceiptDraft> = true;
void draftTypesMatch;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const originalFields = { name: z.string().min(1).max(200), mime: z.enum(RECEIPT_MIME_TYPES), sha256 };
/** Application state keeps only metadata; the bytes live in separate original storage keyed by owner and sha256. */
export const receiptOriginalSchema = z.object({ ...originalFields, size: z.number().int().min(1).max(MAX_RECEIPT_BYTES) }).strict();
/** Portable backups embed the bytes. Backups from the first pilot have no size; it is derived from the bytes. */
export const receiptPortableOriginalSchema = z.object({
  ...originalFields, size: z.number().int().min(1).max(MAX_RECEIPT_BYTES).optional(),
  base64: z.string().min(4).max(MAX_RECEIPT_BYTES * 4 / 3 + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(s => s.length % 4 === 0),
}).strict();
const receiptFields = {
  id: uuid, version, created_at: instant, status: z.enum(["draft", "processing", "failed", "recorded"]),
  draft: receiptDraftSchema, extracted: receiptDraftSchema.nullable(),
  attempts: z.number().int().min(0).max(3), error: z.string().max(400).nullable(),
  job: z.object({ id: uuid, started_at: instant, provider: z.enum(["local", "codex"]), model: z.string().min(1).max(200), phase: z.enum(["queued", "generating"]).optional() }).strict().nullable(),
  expense_ids: z.array(uuid).max(101),
  history: z.array(z.object({ at: instant, action: z.enum(["analyzed", "edited", "recorded", "linked", "restored"]), draft: receiptDraftSchema.nullable() }).strict()).max(10),
};
export const receiptSchema = z.object({ ...receiptFields, original: receiptOriginalSchema }).strict();
export const receiptPortableSchema = z.object({ ...receiptFields, original: receiptPortableOriginalSchema }).strict();
export type Receipt = z.infer<typeof receiptSchema>;
export type PortableReceipt = z.infer<typeof receiptPortableSchema>;
export type ReceiptProvider = "local" | "codex";
/** `edited`: the current draft is a saved correction, which a new analysis would replace. */
export type ReceiptSummary = Omit<Receipt, "extracted" | "history"> & { edited: boolean };
export function receiptSummary({ extracted: _extracted, history, ...receipt }: Receipt): ReceiptSummary {
  return { ...structuredClone(receipt), edited: history.at(-1)?.action === "edited" };
}
export function receiptHistory(receipt: Receipt, action: Receipt["history"][number]["action"], now: Date) {
  receipt.history = [...receipt.history, { at: now.toISOString(), action, draft: action === "restored" ? null : structuredClone(receipt.draft) }].slice(-10);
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
    duplicate_acknowledged: z.boolean(), stocks: z.array(receiptStockSchema).max(100),
    // Products whose shopping-list quantity the user agreed to replace with this receipt's purchased quantity.
    plan_updates: z.array(uuid).max(100).default([]), confirmed: z.literal(true),
  }).strict()),
] as const;
