import { z } from "zod";
import type { StockPosition, InventoryImpact } from "./lp2-inventory";
import { recordChoreInput } from "./lp2-household";
import { expectedRevisions, operationKey, uuid } from "../lp2/kernel";
import { movementQuantity, stockPositionInput } from "../lp2/inventory-store";
import type { RecordRef } from "../lp2/types";

export const householdConsumptionInput = z.strictObject({ product_id: uuid, quantity: movementQuantity.nullable(), position: stockPositionInput });
export const recordHouseholdConsumptionInput = recordChoreInput.extend({ consumptions: householdConsumptionInput.array().min(1).max(100) });
export const previewHouseholdConsumptionInput = recordHouseholdConsumptionInput.omit({ operation_key: true, expected_revisions: true });
export const cancelHouseholdConsumptionInput = z.strictObject({ operation_key: operationKey, consumption_id: uuid, expected_revisions: expectedRevisions, impact_acknowledgement: z.string().regex(/^[0-9a-f]{32}$/) });
export interface HouseholdConsumption {
  id: string; ref: RecordRef; status: "active" | "cancelled";
  chore_id: string; task_id: string; activity_id: string | null;
  product_id: string; product_name: string; unit: string; quantity: string | null; position: StockPosition; occurred_on: string;
  movement_id: string; movement_ref: RecordRef;
  /** Current source states explain why a physical fact remains after reopening/cancellation. */
  sources: { chore: { title: string; status: string }; task: { title: string; status: string; state: string }; activity: { title: string | null; status: string } | null };
}
export interface HouseholdConsumptionPreview { refs: RecordRef[]; movement_count: number; effects: { product_id: string; quantity: string | null; position: StockPosition }[] }
export interface HouseholdConsumptionCancelPreview extends Omit<InventoryImpact, "refs" | "acknowledgement"> { refs: RecordRef[]; acknowledgement: string; consumption_id: string }
export interface HouseholdConsumptionPage { items: HouseholdConsumption[]; total_count: number; has_more: boolean; next_cursor: string | null }
