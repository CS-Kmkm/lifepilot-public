import { emptyNutritionTargets, type Meal, type NutritionTargets } from "./lifestyle";
import { dateEpoch, weekday } from "../modules/rules/time";

export const nutrients = [
  { key: "kcal", label: "エネルギー", unit: "kcal", max: 100000 },
  { key: "protein_g", label: "たんぱく質", unit: "g", max: 10000 },
  { key: "fat_g", label: "脂質", unit: "g", max: 10000 },
  { key: "carbohydrate_g", label: "炭水化物", unit: "g", max: 10000 },
  { key: "vegetable_g", label: "野菜量", unit: "g", max: 100000 },
] as const;
export type NutrientKey = (typeof nutrients)[number]["key"];
export function nutritionInputs(values?: Partial<NutritionTargets>): Record<NutrientKey, string> {
  return Object.fromEntries(nutrients.map(n => [n.key, String(values?.[n.key] ?? "")])) as Record<NutrientKey, string>;
}
export function parseNutritionInputs(values: Readonly<Record<NutrientKey, string>>): { ok: true; values: NutritionTargets } | { ok: false; nutrient: (typeof nutrients)[number] } {
  const parsed = emptyNutritionTargets();
  for (const n of nutrients) {
    const text = values[n.key];
    if (text === "") { parsed[n.key] = null; continue; }
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return { ok: false, nutrient: n };
    const amount = Number(text);
    if (!Number.isFinite(amount) || amount < 0 || amount > n.max) return { ok: false, nutrient: n };
    if (amount === 0 && /[1-9]/.test(text.split(/[eE]/)[0])) return { ok: false, nutrient: n };
    parsed[n.key] = amount;
  }
  return { ok: true, values: parsed };
}
export const foodGroups = { fish: "魚", meat: "肉", soy: "大豆", vegetables: "野菜" } as const;
export type NutritionPeriod = "day" | "week" | "month";
export function validNutritionAnchor(value: string): boolean {
  try { dateEpoch(value); return value >= "0001-01-01" && value <= "9999-12-31"; } catch { return false; }
}
export function nutritionRange(anchor: string, period: NutritionPeriod) {
  dateEpoch(anchor);
  let start = anchor, end = anchor;
  if (period === "week") {
    const offset = (weekday(anchor) + 6) % 7;
    const boundedDay = (days: number) => new Date(Math.max(dateEpoch("0001-01-01"), Math.min(dateEpoch("9999-12-31"), dateEpoch(anchor) + days * 86400000))).toISOString().slice(0, 10);
    start = boundedDay(-offset); end = boundedDay(6 - offset);
  } else if (period === "month") {
    start = `${anchor.slice(0, 7)}-01`;
    const last = new Date(dateEpoch(start)); last.setUTCMonth(last.getUTCMonth() + 1, 0);
    end = last.toISOString().slice(0, 10);
  }
  return { start, end, days: Math.round((dateEpoch(end) - dateEpoch(start)) / 86400000) + 1 };
}
export function summarizeNutrition(meals: Meal[], range: ReturnType<typeof nutritionRange>, targets?: NutritionTargets) {
  const entries = meals.filter(m => m.date >= range.start && m.date <= range.end);
  const eaten = entries.filter(m => m.status === "eaten");
  const values = nutrients.map(n => {
    const recorded = eaten.filter(m => m.nutrition[n.key] != null);
    const total = recorded.length ? Math.round(recorded.reduce((sum, m) => sum + m.nutrition[n.key]!, 0) * 1000) / 1000 : null;
    const daily = targets?.[n.key];
    return { ...n, total, recorded: recorded.length, missing: eaten.length - recorded.length, target: daily == null ? null : daily * range.days };
  });
  return { entries, eaten, planned: entries.length - eaten.length, unrecordedDays: range.days - new Set(eaten.map(m => m.date)).size, values };
}
