import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FoodContent as FoodContract } from "@/contracts/lp2-food";
import { createSession } from "@/platform/auth/session";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2FoodService } from "@/lp2/food";
import { Lp2InventoryService } from "@/lp2/inventory";
import { Lp2ProductService } from "@/lp2/products";
import { Lp2ProductLifecycleService } from "@/lp2/product-lifecycle";
import { blankStock, contentOf, emptyFood, foodCommandContent, foodProductBasis, selectStockProduct, type FoodContent, type FoodEntry } from "@/features/lp2/food/model";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST as previewHttp } from "@/app/api/lp2/food-preview/route";
import { POST as commandHttp } from "@/app/api/lp2/commands/route";

const key = () => randomUUID(), date = "2026-10-21", owner = "lifepilot-owner", origin = "http://localhost:3000";
const store = new EmbeddedLp2Store(), food = new Lp2FoodService(store), inventory = new Lp2InventoryService(store), products = new Lp2ProductService(store), lifecycle = new Lp2ProductLifecycleService(store);
const config = { password: "synthetic-food-review", secret: "synthetic-food-review-secret-".repeat(3), localDevelopment: true };
const request = (body: unknown) => new Request(`${origin}/api/lp2/food-preview`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
beforeAll(() => store.initialize(), 120000);
beforeEach(() => { vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret); context.cookie = createSession(config); context.runtime = { food }; });
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });
const createProduct = async (scope: string, kind: "material" | "prepared" = "material", unit = "kg") => products.getProduct(scope, (await products.createProduct(scope, { operation_key: key(), name: key(), unit, product_kind: kind, domains: ["food"] })).product_id);
const record = async (scope: string, content: FoodContract) => food.record(scope, { ...content, operation_key: key(), expected_revisions: (await food.preview(scope, content)).refs });

describe("Food Product selection basis through the UI draft and HTTP boundary", () => {
  it.each(["ingredients", "outputs", "items"] as const)("refuses a stale %s Product on create and correction, preserving quantity until explicit rebase", async role => {
    for (const correction of [false, true]) {
      const chosen = await createProduct(owner, role === "outputs" ? "prepared" : "material");
      const draft: FoodContent = { ...emptyFood(date, role === "items" ? "intake" : "recipe"), title: `unit-${key()}` };
      let entry: FoodEntry | undefined;
      if (correction) {
        const initial = { ...draft, items: role === "items" ? [{ kind: "external" as const, description: "元の食事", quantity: null, unit: null }] : [] };
        const made = await record(owner, initial);
        entry = await food.get(owner, made.entry_id) as FoodEntry;
      }
      const selected = selectStockProduct({ ...blankStock(), quantity: 1 }, chosen);
      if (role === "items") draft.items = [{ ...selected, kind: "stock" }]; else draft[role] = [selected];
      const change = { action: "correct" as const, product_id: chosen.id, name: chosen.name, unit: "g" };
      const impact = await lifecycle.preview(owner, change);
      await lifecycle.apply(owner, { operation_key: key(), content: change, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
      const basis = () => [...(entry ? [entry.ref] : []), ...foodProductBasis(draft)];
      const payload = () => ({ ...foodCommandContent(draft), action: correction ? "correct" : "record", ...(entry ? { entry_id: entry.id } : {}), basis_refs: basis() });
      const refused = await previewHttp(request(payload()));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "revision_conflict" });
      expect(selected.product_basis).toMatchObject({ unit: "kg", ref: chosen.ref });
      expect(selected.quantity).toBe(1);
      // The explicit comparison action replaces only selection evidence; it neither converts nor discards input.
      const accepted = selectStockProduct(selected, await products.getProduct(owner, chosen.id));
      expect(accepted.quantity).toBe(1); expect(accepted.position).toEqual(selected.position);
      if (role === "ingredients") {
        draft.ingredients = [selected, accepted];
        expect((await previewHttp(request(payload()))).status).toBe(409);
      }
      if (role === "items") draft.items = [{ ...accepted, kind: "stock" }]; else draft[role] = [accepted];
      const reviewed = await previewHttp(request(payload()));
      expect(reviewed.status).toBe(200);
      const preview = await reviewed.json();
      const saved = await commandHttp(request({ kind: correction ? "food.correct" : "food.record", payload: { ...foodCommandContent(draft), operation_key: key(), expected_revisions: preview.refs, ...(entry ? { entry_id: entry.id, impact_acknowledgement: preview.acknowledgement } : {}) } }));
      expect(saved.status).toBe(200);
      const result = await saved.json(), actual = await food.get(owner, result.entry_id);
      expect(actual.parts.find(part => part.product_id === chosen.id)).toMatchObject({ quantity: "1", unit: "g" });
      expect(foodCommandContent(draft)[role][0]).not.toHaveProperty("product_basis");
      if (entry) expect(contentOf(actual as FoodEntry)[role][0]).toHaveProperty("product_basis");
    }
  });
  it("accepts more than ten selected Product bases without weakening revision checks", async () => {
    const draft = { ...emptyFood(date, "recipe"), title: "多数の材料" };
    for (let index = 0; index < 12; index++) draft.ingredients.push(selectStockProduct({ ...blankStock(), quantity: 1 }, await createProduct(owner)));
    const response = await previewHttp(request({ ...foodCommandContent(draft), basis_refs: foodProductBasis(draft) }));
    expect(response.status).toBe(200);
    expect(foodProductBasis(draft)).toHaveLength(12);
  });
});

it("includes every matching plan beyond 200, preserving fulfilled, undated, unknown and cancelled semantics", async () => {
  const scope = key(), rice = await createProduct(scope, "material", "個"), unknownStock = await createProduct(scope, "material", "個");
  const observation = await inventory.previewImpact(scope, { action: "observation.record_current", product_id: rice.id, value: { kind: "exact", quantity: 2 } });
  await inventory.recordCurrentObservation(scope, { operation_key: key(), product_id: rice.id, value: { kind: "exact", quantity: 2 }, covers_all_recorded_actuals: true, expected_revisions: observation.refs, impact_acknowledgement: observation.acknowledgement });
  const ingredient = (product_id: string, quantity: number | null) => ({ product_id, quantity, position: { kind: "unresolved" as const } });
  // The public writer builds real, constrained plans; no test-only source helper supplies the aggregate.
  for (let index = 0; index < 205; index++) await record(scope, { kind: "plan", title: `献立${index}`, occurred_on: date, ingredients: [ingredient(rice.id, 1)] });
  await record(scope, { kind: "plan", title: "翌日の固有食材", occurred_on: "2026-10-22", ingredients: [ingredient(unknownStock.id, 4)] });
  await record(scope, { kind: "plan", title: "数量不明", occurred_on: "2026-10-23", ingredients: [ingredient(rice.id, null)] });
  await record(scope, { kind: "plan", title: "材料なし", occurred_on: date });
  const fulfilled = await record(scope, { kind: "plan", title: "実施済み", occurred_on: date, ingredients: [ingredient(rice.id, 99)] });
  await record(scope, { kind: "intake", title: "実施", occurred_on: null, plan_id: fulfilled.entry_id, items: [{ kind: "external", description: "外食", quantity: null, unit: null }] });
  const cancelled = await record(scope, { kind: "plan", title: "取消", occurred_on: date, ingredients: [ingredient(rice.id, 99)] });
  const cancel = await food.preview(scope, { action: "cancel", entry_id: cancelled.entry_id });
  await food.cancel(scope, { operation_key: key(), entry_id: cancelled.entry_id, expected_revisions: cancel.refs });
  const exact = await food.shopping(scope, { from: date, to: "2026-10-22" });
  expect(exact.plan_count).toBe(207); expect(exact.unplanned_ingredient_plans).toBe(1);
  expect(exact.lines.find(line => line.product_id === rice.id)).toMatchObject({ planned_known: "205", planned_unknown_count: 0, shortage: "203" });
  expect(exact.lines.find(line => line.product_id === unknownStock.id)).toMatchObject({ planned_known: "4", shortage: null, current: { status: "not_observed" } });
  const all = await food.shopping(scope, { from: date, to: "2026-10-23" });
  expect(all.plan_count).toBe(208);
  expect(all.lines.find(line => line.product_id === rice.id)).toMatchObject({ planned_known: "205", planned_unknown_count: 1, shortage: null });
}, 120000);
