import { z } from "zod";
import { domains } from "../lp2/types";

export const structuredSearchQuery = z.object({
  q: z.string().trim().max(200).default(""), type: z.string().max(50).optional(),
  status: z.enum(["all", "active", "cancelled", "deleted"]).default("active"),
  certainty: z.enum(["unknown", "estimated", "observed", "user_confirmed"]).optional(),
  domain: z.enum([...domains, "unclassified"]).optional(), context: z.uuid().optional(),
  from: z.string().max(10).optional(), to: z.string().max(10).optional(), tz: z.string().max(64).default("Asia/Tokyo"),
  undated: z.boolean().default(true), limit: z.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/).optional(),
}).strict();
export interface SearchItem {
  type: string; id: string; revision: number; title: string; snippet: string; date: string | null;
  status: string; certainty: string; domains: string[]; source_item_id: string | null;
  activity_id: string | null; material_title: string | null; href: string | null;
  /** The record's own kind inside its family (Food kind, money kind, movement kind); null when it has none. */
  subtype: string | null;
  /** Exact JPY integer as a decimal string for money records; null otherwise. */
  amount: string | null;
}
export interface SearchPage { items: SearchItem[]; has_more: boolean; next_cursor: string | null; limit: number }
export interface ReviewGoal { id: string; title: string; state: string; goal_kind: string; target_quantity: number | null; measure_unit: string | null; value: number | null; recorded_on: string | null; progress_id: string | null }
export const reviewQuery = z.object({ anchor: z.string().max(10), period: z.enum(["week", "month"]), tz: z.string().max(64).default("Asia/Tokyo") }).strict();
/** Facts of the specialist families inside the review period. Undated facts are counted apart, never inside the period. */
export interface ReviewFamilies {
  food: { counts: Record<"cooking" | "intake" | "plan", number>; plans_carried_out: number; undated_actuals: number };
  /** products is capped at 50; product_total is the full number of products used in the period. */
  household_consumption: { count: number; product_total: number; products: { product_id: string; name: string; unit: string; known_quantity: string; unknown_count: number; count: number }[] };
  /** open_bills is capped at 30; open_bill_total is the full number of outstanding bills due by the period end. */
  money: { income: string; spending: string; undated_transactions: number; open_bills: { id: string; title: string; due_on: string | null; outstanding_amount: string }[]; open_bill_total: number };
  /** Coverage of every data type overlapping the period, capped at 50. A failed or partial source never means zero records. */
  coverage: { data_type: string; from_date: string; to_date: string; state: string }[];
  coverage_total: number;
}
/** Japanese names of the searchable record types, for filters and result labels. */
export const recordTypeLabels: Record<string, string> = {
  activity: "活動", schedule: "予定", task: "タスク", routine: "繰返し", context: "文脈", goal: "目標", goal_progress: "目標の進捗", goal_milestone: "目標の節目",
  procedure: "手続き", procedure_step: "手続きの手順", purchase: "購入", purchase_line: "購入明細", product: "品目", stock_movement: "在庫の出入り", stock_observation: "残量確認", inventory_state: "在庫の状態",
  account: "口座", transaction: "収入・支出", allocation: "購入の配分", account_posting: "口座の入出金", transaction_domain_allocation: "用途配分", finance_budget: "予算", finance_contract: "契約", finance_bill: "請求", bill_match: "支払照合",
  owned_item: "所有物", outfit: "組合せ", wear: "着用", care: "手入れ", work_session: "仕事", learning_session: "学習", learning_material: "教材", exercise_menu: "運動メニュー", exercise_entry: "運動",
  sleep_observation: "睡眠", health_measurement: "計測", household_chore: "家事", household_consumption: "家事の実消費", food_entry: "食事",
  source_connection: "取得元", source_item: "取得した項目", coverage: "取得範囲",
};
export const recordSubtypeLabels: Record<string, string> = {
  recipe: "レシピ", preset: "定番", plan: "献立", cooking: "調理", intake: "摂取", income: "収入", expense: "支出", refund: "返金", transfer: "振替",
  receive: "入庫", use: "使用", discard: "廃棄", return: "返品", generic: "活動", bed_interval: "就床",
};
