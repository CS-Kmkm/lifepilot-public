import { z } from "zod";
import { domains, type RecordRef } from "../lp2/types";
import { quantityToScaled } from "../lp2/quantities";
import type { InventoryProjection } from "./lp2-inventory";
const ref = z.object({ type: z.string().min(1).max(64), id: z.uuid(), revision: z.number().int().positive() }).strict();
const position = z.discriminatedUnion("kind", [z.object({ kind: z.literal("before_first") }).strict(), z.object({ kind: z.literal("unresolved") }).strict(), z.object({ kind: z.literal("after_observation"), observation_id: z.uuid() }).strict()]);
export const reconciliationLine = z.object({ product_id: z.uuid(), replaces_line_id: z.uuid().nullable(), quantity: z.number().positive().refine(v => quantityToScaled(v) !== null).nullable(), amount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), domains: z.array(z.enum(domains)).max(7), stock_effect: z.enum(["receive", "none"]), stock_position: position.optional() }).strict();
const common = { purchase_id: z.uuid(), basis_refs: z.array(ref).max(2000), removed_line_ids: z.array(z.uuid()).max(200) };
export const reconciliationContent = z.discriminatedUnion("action", [
  z.object({ ...common, action: z.literal("correct"), title: z.string().trim().min(1).max(500).refine(v => !v.includes("\0")), purchased_on: z.iso.date().nullable(), lines: z.array(reconciliationLine).min(1).max(200), paid_total: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional() }).strict(),
  z.object({ ...common, action: z.literal("cancel") }).strict(),
]);
export const reconciliationCommand = z.object({ operation_key: z.string().min(1).max(200), content: reconciliationContent, expected_revisions: z.array(ref).max(3000), impact_acknowledgement: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type PurchaseReconciliationContent = z.infer<typeof reconciliationContent>;
export type PurchaseReconciliationLine = z.infer<typeof reconciliationLine>;
export interface PurchaseReconciliationPreview {
  refs: RecordRef[]; acknowledgement: string;
  /** Expense before/after; refunded, posted and bill-matched amounts are unchanged and stay within the new expense. */
  money: { before: number; after: number; refunded: number; posted: number; matched: number };
  /** Refund allocations moved onto the replacement lines, and refunds cancelled together with a cancelled Purchase. */
  refunds: { moved: number; cancelled: number; cancelled_amount: number };
  inventory: { product_id: string; name: string; unit: string; before: InventoryProjection; after: InventoryProjection }[];
  mapping: { old_line_id: string | null; new_index: number | null; product_id: string; preserve_cohort: boolean }[];
  warning: string;
}
