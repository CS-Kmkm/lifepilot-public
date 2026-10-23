import type { InventoryProjection, StockPosition } from "./lp2-inventory";
import type { Domain, RecordRef } from "../lp2/types";

export const foodKinds = ["recipe", "preset", "plan", "cooking", "intake"] as const;
export type FoodKind = typeof foodKinds[number];
export interface FoodStockInput { product_id: string; quantity: number | null; position: StockPosition }
export type FoodIntakeInput = ({ kind: "stock"; cooking_id?: string | null } & FoodStockInput) | { kind: "external"; description: string; quantity: number | null; unit: string | null };
export interface FoodNutrition {
  basis_quantity: number; basis_unit: string; source: string; certainty: "label" | "estimated" | "measured";
  energy_kcal: number | null; protein_g: number | null; fat_g: number | null; carbohydrate_g: number | null;
}
export interface FoodContent {
  kind: FoodKind; title: string; occurred_on: string | null; note?: string;
  ingredients?: FoodStockInput[]; outputs?: FoodStockInput[]; items?: FoodIntakeInput[];
  recipe_id?: string | null; recipe_revision?: number | null; plan_id?: string | null; nutrition?: FoodNutrition | null;
}
export type FoodPartRole = "ingredient" | "output" | "stock_intake" | "external";
export interface FoodPartView { role: FoodPartRole; product_id: string | null; description: string; quantity: string | null; unit: string | null; cooking_id: string | null; movement_id: string | null }
/** A linked Food entry as it stands now, for source navigation. */
export interface FoodLink { id: string; kind: FoodKind; title: string; occurred_on: string | null; status: "active" | "cancelled" }
/** One immutable content version; cancellation adds the last version without owned movements. */
export interface FoodVersion { revision: number; title: string; occurred_on: string | null; note: string; recipe: { id: string; revision: number; title: string } | null; plan_id: string | null; activity_id: string | null; parts: FoodPartView[]; nutrition: boolean }
export type FoodActivityTime = { kind: "interval"; start: string; end: string; timezone: string; minutes: number } | { kind: "duration"; local_date: string; duration_minutes: number } | { kind: "unknown"; local_date: string };
/** The Activity that holds a cooking's or intake's time, as it stands now; the food record never copies its time. */
export interface FoodActivity { ref: RecordRef; status: string; title: string | null; time: FoodActivityTime; domains: Domain[] }
export interface FoodEntry extends Required<Omit<FoodContent, "recipe_id">> {
  parts: FoodPartView[];
  id: string; recipe_snapshot: { id: string; revision: number; title: string } | null;
  schedule_ref: RecordRef | null; status: "active" | "cancelled"; ref: RecordRef;
  decision_refs: RecordRef[]; movement_ids: string[];
  /** Explicitly allocated consumption only. Shared Product stock is always shown separately. */
  allocation: { produced: string | null; consumed: string | null; remaining: string | null } | null;
  /** The plan this cooking or intake carried out, and for a plan the active records that carried it out. */
  plan: FoodLink | null; fulfilled_by: FoodLink[];
  /** Active intakes that explicitly ate from this cooking; they block its cancellation. */
  allocated_intakes: FoodLink[];
  /** The Activity the current version references (cooking and intake only), or null. Its ref is one of the decision refs. */
  activity: FoodActivity | null;
}
export interface FoodEntryHistory { entry_id: string; versions: FoodVersion[] }
export interface FoodStockImpact {
  product_id: string; name: string; unit: string;
  before: InventoryProjection; after: InventoryProjection;
  changes: { base: boolean; current: boolean; unresolved_count: number; post_base_count: number };
}
export interface FoodPreview {
  refs: RecordRef[];
  consequences: { movement_count: number; dependent_ids: string[]; requires_reconciliation: boolean };
  /** Exact before/after projections of every affected Product; present when the change reaches recorded observations or later uses. */
  impacts: FoodStockImpact[];
  /** Send back unchanged with the Command; null when no reviewed impact is required. */
  acknowledgement: string | null;
  /** A refusal that no acknowledgement can resolve, with the records to change first. */
  blocking: { message: string; records: FoodLink[] } | null;
}
export interface FoodShoppingLine {
  product_id: string; name: string; unit: string;
  /** Sum of the known planned quantities; plans with an unknown quantity are counted separately. */
  planned_known: string; planned_unknown_count: number;
  current: InventoryProjection["current"];
  /** Known shortage only when the current stock and every planned quantity are exact. */
  shortage: string | null;
  plans: FoodLink[];
}
export interface FoodShoppingProposal { from: string; to: string; lines: FoodShoppingLine[]; plan_count: number; unplanned_ingredient_plans: number }
export interface FoodPage { items: FoodEntry[]; total_count: number; has_more: boolean; next_cursor: string | null }
/** activity_id: the Activity the saved version references, or null. */
export interface FoodResult { entry_id: string; activity_id: string | null; refs: RecordRef[]; inventory_refs: RecordRef[] }
export interface FoodNutrientSummary { known_sum: string; known_count: number; unknown_count: number }
export interface FoodNutritionSummary { recorded_intakes: number; nutrients: Record<"energy_kcal" | "protein_g" | "fat_g" | "carbohydrate_g", FoodNutrientSummary> }
