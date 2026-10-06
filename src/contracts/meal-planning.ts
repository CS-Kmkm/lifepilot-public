import type { Meal, Product, ShoppingItem, Expense, Cooking } from "./lifestyle";
import type { WorkSchedule } from "./workdays";
export type FoodGroup = "fish" | "meat" | "soy" | "vegetables";
export interface TemplateIngredient { product_id: string; unit: string; quantity: number | null; }
export interface MealTemplate {
  id: string; version: number; name: string; source: Meal["source"]; mode: "direct" | "batch" | "prepared";
  ingredients: TemplateIngredient[] | null; yield_servings: number | null; preparation_minutes: number | null;
  cost: { amount: number; currency: "JPY"; scope: string; servings: number; basis: string } | null;
  food_groups: FoodGroup[] | null; equipment: string[] | null; confirmed_at: string;
}
export interface MealDemand { id: string; date: string; slot: Meal["slot"]; servings: number; serving_context: NonNullable<Meal["serving_context"]>; source: string; }
export interface PlanningPreferences {
  version: number; confirmed_at: string; recent_days: number | null; maximum_minutes: number | null; maximum_cost: number | null;
  avoided_products: string[]; available_equipment: string[] | null; required_equipment: string[];
  required_groups: FoodGroup[]; forbidden_groups: FoodGroup[]; group_intentions: { group: FoodGroup; intent: "increase" | "decrease" | "maintain" | "protect" }[];
  freshness_days: number | null; period_budget: { month: string; ceiling: number } | null; demands: MealDemand[];
}
export interface MealTradeoff { id: string; version: number; name: string; baseline_id: string; alternate_id: string; minimum_saved_minutes: number; maximum_extra_cost: number; priority: number; enabled: boolean; confirmed_at: string; }
export interface ReplenishmentRule { id: string; version: number; product_id: string; unit: string; reorder_point: number; target_quantity: number; confirmed_at: string; }
export interface MealPlanningInput {
  /** Owner IANA timezone at generation; recorded instants are compared by this local date. */
  timezone: string;
  templates: MealTemplate[]; products: Product[]; meals: Meal[]; expenses: Expense[]; shopping: ShoppingItem[]; cooking: Cooking[];
  preferences: PlanningPreferences | null; tradeoffs: MealTradeoff[]; replenishment_rules: ReplenishmentRule[]; preparations: MealPreparation[]; work_schedule: WorkSchedule;
}
export interface MealCandidate {
  template_id: string; template_version: number; status: "recommended" | "confirm" | "excluded"; reasons: string[]; unknowns: string[];
  closest_expiry: string | null; recent_template_meals: number; recent_group_meals: number; history_unlinked: number; group_preference: number;
  tradeoff: { rule_id: string; rule_version: number; baseline_minutes: number; alternate_minutes: number; baseline_cost: number; alternate_cost: number; saved_minutes: number; extra_cost: number; scope: string; servings: number; baseline_basis: string; alternate_basis: string } | null;
}
export interface ReplenishmentCandidate { product_id: string; unit: string; Q: number | null; D: number | null; R: number | null; S: number | null; T: number | null; quantity: number | null; existing_id: string | null; existing_quantity: number | null; reasons: string[]; demand_ids: string[]; }
export interface MealProposal {
  id: string; version: number; rule_version: "meal-candidates-v1"; input_revision: number; generated_at: string; expires_at: string; date: string;
  start: string; end: string; inputs: MealPlanningInput; candidates: MealCandidate[]; replenishment: ReplenishmentCandidate[];
  status: "pending" | "adopted" | "rejected"; adopted_meal_ids: string[];
}
export interface MealPreparation { id: string; version: number; template_id: string; template_version: number; title: string; meal_ids: string[]; demand_ids: string[]; consumption: { product_id: string; quantity: number; unit: string }[]; quantity: number; preparation_minutes: number; prepare_on: string; storage_basis: string; eat_through: string; status: "pending" | "fulfilled"; cooking_id: string | null; output_id: string | null; }
export interface TemplateSnapshot { name: string; version: number; food_groups: FoodGroup[] | null; confirmed_at: string; ingredients: TemplateIngredient[] | null; yield_servings: number | null; mode: MealTemplate["mode"]; }
