import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { emptyNutritionTargets, type Meal } from "@/contracts/lifestyle";
import { nutritionInputs, parseNutritionInputs, nutritionRange, summarizeNutrition, validNutritionAnchor } from "@/contracts/nutrition";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-nutrition-".repeat(3) });
const now = new Date("2026-10-04T01:00:00Z");
afterAll(() => store.close());
const meal = { date: "2026-10-04", slot: "lunch", title: "合成の栄養記録", source: "home", status: "eaten", tags: ["soy"], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
function fixture() {
  const owner = randomUUID(), snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: object, version?: number, key = randomUUID()) => service.execute(owner, { kind, payload, operation_key: key, expected_version: version ?? (await snapshot()).state.revision }, now);
  return { owner, snapshot, send };
}
const nutrient = (summary: ReturnType<typeof summarizeNutrition>, key: string) => summary.values.find(v => v.key === key)!;

describe("nutrition periods and missingness", () => {
  it("rejects ambiguous nonempty nutrient text before JSON can erase a recorded value or create zero", () => {
    const values = nutritionInputs({ ...emptyNutritionTargets(), fat_g: 12 });
    for (const text of ["abc", "1,000", " ", " 5", "5 ", "0x0", "0b0", "0o0", "0x10", "NaN", "Infinity", "-1", "10001", "1e-400", `0.${"0".repeat(330)}1`])
      expect(parseNutritionInputs({ ...values, fat_g: text })).toMatchObject({ ok: false, nutrient: { key: "fat_g" } });
    for (const text of [".5", "1.", "1e2", "1e+2", "1e-2", "-0", "0e10", "0e-400", "5e-324"])
      expect(parseNutritionInputs({ ...values, fat_g: text })).toMatchObject({ ok: true, values: { fat_g: Number(text) } });
    expect(parseNutritionInputs({ ...values, fat_g: "", protein_g: "0", carbohydrate_g: "2.5" })).toEqual({ ok: true, values: { ...emptyNutritionTargets(), protein_g: 0, carbohydrate_g: 2.5 } });
  });
  it("uses inclusive local calendar dates for day, Monday week, leap month and supported boundaries", () => {
    expect(nutritionRange("2026-10-04", "day")).toEqual({ start: "2026-10-04", end: "2026-10-04", days: 1 });
    expect(nutritionRange("2026-10-04", "week")).toEqual({ start: "2026-09-28", end: "2026-10-04", days: 7 });
    expect(nutritionRange("2026-01-01", "week")).toEqual({ start: "2025-12-29", end: "2026-01-04", days: 7 });
    expect(nutritionRange("2024-02-15", "month")).toEqual({ start: "2024-02-01", end: "2024-02-29", days: 29 });
    expect(nutritionRange("0001-01-01", "month").end).toBe("0001-01-31");
    expect(nutritionRange("9999-12-31", "week").end).toBe("9999-12-31");
    expect(() => nutritionRange("2026-02-30", "day")).toThrow();
    expect(validNutritionAnchor("2026-13-01")).toBe(false); expect(validNutritionAnchor("2026-02-30")).toBe(false);
    expect(validNutritionAnchor("0000-01-01")).toBe(false); expect(validNutritionAnchor("2024-02-29")).toBe(true);
  });
  it("excludes plans, preserves zero, counts missing nutrients and unrecorded days without inventing meals", () => {
    const entries = [
      { ...meal, id: randomUUID(), version: 1, nutrition: { ...meal.nutrition, fat_g: 0, carbohydrate_g: 15, basis: "合成表示" } },
      { ...meal, id: randomUUID(), version: 1 },
      { ...meal, id: randomUUID(), version: 1, status: "planned", nutrition: { ...meal.nutrition, fat_g: 100, basis: "予定値" } },
      { ...meal, id: randomUUID(), version: 1, date: "2026-09-27", nutrition: { ...meal.nutrition, fat_g: 100, basis: "期間外" } },
    ] as Meal[];
    const summary = summarizeNutrition(entries, nutritionRange("2026-10-04", "week"), { ...emptyNutritionTargets(), fat_g: 20 });
    expect(summary).toMatchObject({ planned: 1, unrecordedDays: 6 });
    expect(summary.eaten).toHaveLength(2);
    expect(nutrient(summary, "fat_g")).toMatchObject({ total: 0, recorded: 1, missing: 1, target: 140 });
    expect(nutrient(summary, "protein_g")).toMatchObject({ total: null, recorded: 0, missing: 2, target: null });
    const empty = summarizeNutrition([], nutritionRange("2026-10-04", "day"));
    expect(nutrient(empty, "fat_g").total).toBeNull(); expect(empty.unrecordedDays).toBe(1);
  });
});

describe("nutrition persistence on SQL", () => {
  it("records optional fat/carbs, requires a basis even for zero, and corrects or deletes observed totals", async () => {
    const f = fixture();
    await expect(f.send("meal.save", { ...meal, nutrition: { ...meal.nutrition, fat_g: 0 } })).rejects.toMatchObject({ code: "invalid_input" });
    const m = await f.send("meal.save", { ...meal, nutrition: { ...meal.nutrition, fat_g: 0, carbohydrate_g: 30, basis: "合成商品表示" } });
    let life = (await f.snapshot()).state.lifestyle;
    expect(nutrient(summarizeNutrition(life.meals, nutritionRange(meal.date, "day")), "fat_g").total).toBe(0);
    await f.send("meal.save", { ...meal, id: m.id, nutrition: { ...meal.nutrition, fat_g: 10.5, carbohydrate_g: null, basis: "合成の訂正" } });
    life = (await f.snapshot()).state.lifestyle;
    expect(nutrient(summarizeNutrition(life.meals, nutritionRange(meal.date, "day")), "fat_g").total).toBe(10.5);
    expect(life.meals[0].nutrition.carbohydrate_g).toBeNull();
    await f.send("meal.revert", { id: m.id });
    expect(summarizeNutrition((await f.snapshot()).state.lifestyle.meals, nutritionRange(meal.date, "day")).eaten).toHaveLength(0);
    await f.send("meal.delete", { id: m.id });
    expect((await f.snapshot()).state.lifestyle.meals).toHaveLength(0);
  }, 30000);
  it("preserves new fields omitted by an older editor and rejects erasing their nutrition basis", async () => {
    const f = fixture();
    const m = await f.send("meal.save", { ...meal, nutrition: { ...meal.nutrition, fat_g: 2, carbohydrate_g: 3, basis: "合成表示" } });
    await f.send("meal.save", { ...meal, id: m.id, title: "名前だけ訂正", nutrition: { ...meal.nutrition, basis: "合成表示" } });
    expect((await f.snapshot()).state.lifestyle.meals[0].nutrition).toMatchObject({ fat_g: 2, carbohydrate_g: 3 });
    await expect(f.send("meal.save", { ...meal, id: m.id })).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("saves and clears user targets with replay, stale conflict, export/restore and all-data deletion", async () => {
    const f = fixture(), initial = (await f.snapshot()).state.revision, key = randomUUID();
    const targets = { ...emptyNutritionTargets(), fat_g: 50, carbohydrate_g: 0 };
    const first = await f.send("nutrition.targets.save", targets, initial, key);
    expect(await f.send("nutrition.targets.save", targets, initial, key)).toEqual(first);
    await expect(f.send("nutrition.targets.save", emptyNutritionTargets(), initial)).rejects.toMatchObject({ code: "version_conflict" });
    const bundle = await service.exportData(f.owner, now), destination = randomUUID();
    await service.restore(destination, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(destination, now)).state.lifestyle.nutrition_targets).toEqual(targets);
    expect(JSON.stringify(bundle)).not.toContain("credentialSecret");
    await f.send("nutrition.targets.save", emptyNutritionTargets());
    expect((await f.snapshot()).state.lifestyle.nutrition_targets).toEqual(emptyNutritionTargets());
    await f.send("nutrition.targets.save", targets);
    await f.send("data.clear", { confirmation: "DELETE" });
    expect((await f.snapshot()).state.lifestyle.nutrition_targets).toEqual(emptyNutritionTargets());
  });
  it("migrates old DB and JSON only after hash validation; rejects invalid restored nutrient values", async () => {
    const f = fixture(); await f.send("meal.save", meal);
    await store.transact(f.owner, state => { delete state.lifestyle.nutrition_targets; delete state.lifestyle.meals[0].nutrition.fat_g; delete state.lifestyle.meals[0].nutrition.carbohydrate_g; });
    let life = (await f.snapshot()).state.lifestyle;
    expect(life.meals[0].nutrition).toMatchObject({ fat_g: null, carbohydrate_g: null });
    const old = await service.exportData(f.owner, now);
    delete old.state.lifestyle.nutrition_targets; delete old.state.lifestyle.meals[0].nutrition.fat_g; delete old.state.lifestyle.meals[0].nutrition.carbohydrate_g;
    old.manifest.sha256 = digest(old.state);
    const destination = randomUUID(); await service.restore(destination, old, randomUUID(), 0, now);
    life = (await service.snapshot(destination, now)).state.lifestyle;
    expect(life.nutrition_targets).toEqual(emptyNutritionTargets()); expect(life.meals[0].nutrition.fat_g).toBeNull();
    const bad = structuredClone(old); bad.state.lifestyle.meals[0].nutrition.fat_g = -1; bad.manifest.sha256 = digest(bad.state);
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    const changed = structuredClone(old); changed.state.lifestyle.nutrition_targets = emptyNutritionTargets();
    await expect(service.restore(randomUUID(), changed, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
  });
});
