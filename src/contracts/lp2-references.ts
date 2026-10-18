import type { PlanningRecordDto } from "./lp2-planning";
import type { RecordRef } from "../lp2/types";

export interface ReferencePage<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }
export interface ReferencePurchaseDto extends PlanningRecordDto { title: string; purchased_on: string | null }
/** Dates and titles come from the related Purchase, not an inferred payment date. */
export interface ReferenceTransactionDto extends PlanningRecordDto {
  kind: "income" | "expense" | "refund" | "transfer"; amount: number; refund_of: string | null;
  purchase_id: string | null; title: string | null; purchased_on: string | null; account_id: string | null;
}
export interface TransactionReferenceView { transaction: ReferenceTransactionDto; purchase: ReferencePurchaseDto | null; refs: RecordRef[] }
