import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { validateLifestyle } from "@/modules/application/lifestyle";
import { digest } from "@/modules/application/lifecycle";
import { emptyLifestyle, type Product, type StockEvent } from "@/contracts/lifestyle";
import { EmbeddedPostgresStore } from "@/platform/database/store";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-cooking-audit-secret".repeat(2) });
const now = new Date("2026-10-05T00:00:00Z");
afterAll(() => store.close());
function fixture() {
  const owner = randomUUID();
  const state = async () => (await service.snapshot(owner, now)).state;
  const send = async (kind: string, payload: object) => service.execute(owner, { kind, payload, operation_key: randomUUID(), expected_version: (await state()).revision }, now);
  const restore = async (bundle: unknown) => service.restore(owner, bundle, randomUUID(), (await state()).revision, now);
  return { owner, send, state, restore, life: async () => (await state()).lifestyle };
}
const raw = { name: "原材料", unit: "g", quantity: 500, expiry: null, threshold: 0 };
const preparation = { date: "2026-10-05", title: "調理", consumption: [], quantity: 3, output: { name: "調理済み", unit: "食", expiry: null } };
const meal = { date: "2026-10-05", slot: "lunch", title: "食事の事実", source: "home", status: "eaten", tags: [], nutrition: { kcal: 300, protein_g: null, vegetable_g: null, basis: "合成表示" }, consumption: [] };

describe("cooking audit regressions on SQL", () => {
  it("detaches surviving planned/eaten meal consumption from old tombstoned outputs while preserving facts", async () => {
    const f = fixture(), input = await f.send("product.save", raw);
    const p = await f.send("cooking.save", { ...preparation, consumption: [{ product_id: input.id, quantity: 100 }] });
    const output = (await f.life()).cooking![0].output_id;
    const eaten = await f.send("meal.save", { ...meal, consumption: [{ product_id: output, quantity: 1 }] });
    const planned = await f.send("meal.save", { ...meal, title: "保存済み予定", status: "planned", consumption: [{ product_id: output, quantity: 1 }] });
    const bundle = await service.exportData(f.owner, now);
    await f.send("meal.save", { ...meal, id: eaten.id, consumption: [] });
    await f.send("meal.save", { ...meal, id: planned.id, title: "保存済み予定", status: "planned", consumption: [] });
    await f.send("cooking.delete", { id: p.id });
    await f.restore(bundle);
    const life = await f.life();
    expect(life.products).toHaveLength(1); expect(life.products[0].quantity).toBe(500); expect(life.cooking).toEqual([]);
    for (const old of bundle.state.lifestyle.meals) expect(life.meals.find(m => m.id === old.id)).toEqual({ ...old, version: old.version + 1, consumption: [] });
    expect(life.stock_events.every(event => event.product_id !== output)).toBe(true);
    expect(life.stock_events.filter(event => event.ref === p.id).map(event => event.kind)).toEqual(["consume", "reverse"]);
    expect(life.stock_events.at(-1)).toMatchObject({ at: now.toISOString(), context: "cooking", correction_origin: "restore_deleted_cooking", delta: 100 });
    const corrected = await service.exportData(f.owner, now), target = randomUUID();
    await service.restore(target, corrected, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle).toEqual(corrected.state.lifestyle);
  }, 30000);

  it.each(["numeric", "coarse", "numeric_observed", "coarse_observed", "neutral_coarse"] as const)("live delete and deleted-backup restore agree for %s", async scenario => {
    const f = fixture(), coarse = scenario.includes("coarse"), observed = scenario.includes("observed") || scenario === "neutral_coarse";
    const input = await f.send("product.save", { ...raw, quantity: coarse ? null : 500, quantity_level: coarse ? "low" : "unknown" });
    const fields = { ...preparation, consumption: [{ product_id: input.id, quantity: 100 }] };
    const p = await f.send("cooking.save", fields);
    if (observed) await f.send("product.save", { ...raw, id: input.id, quantity: coarse ? null : 350, quantity_level: coarse ? "enough" : "unknown", observe_stock: true });
    if (scenario === "neutral_coarse") await f.send("cooking.save", { ...fields, id: p.id, consumption: [{ product_id: input.id, quantity: 150 }], preserve_observed_stock: true });
    const bundle = await service.exportData(f.owner, now);
    await f.send("cooking.delete", { id: p.id, preserve_observed_stock: observed });
    const live = (await f.life()).products[0];
    await f.restore(bundle); const restored = (await f.life()).products[0];
    expect(restored).toMatchObject({ quantity: live.quantity, quantity_level: live.quantity_level, unit: live.unit });
    expect(restored.quantity).toBe(coarse ? null : observed ? 350 : 500);
    // An unobserved deletion exactly cancels the cooking consumption and returns to the confirmed level.
    expect(restored.quantity_level).toBe(coarse ? observed ? "enough" : "low" : "unknown");
    const events = (await f.life()).stock_events.filter(event => event.correction_origin === "restore_deleted_cooking");
    expect(events).toHaveLength(1); expect(events[0].delta).toBe(observed ? 0 : 100);
    const corrected = await service.exportData(f.owner, now);
    await f.restore(corrected); expect((await f.life()).stock_events.filter(event => event.correction_origin)).toHaveLength(1);
    await f.restore(bundle); expect((await f.life()).stock_events.filter(event => event.correction_origin)).toHaveLength(1);
  }, 30000);

  it("keeps ingredient compensation evidence for live correction-deletion and validates restore correction markers", async () => {
    const f = fixture(), input = await f.send("product.save", raw);
    const p = await f.send("cooking.save", { ...preparation, consumption: [{ product_id: input.id, quantity: 100 }] });
    const old = await service.exportData(f.owner, now);
    await f.send("cooking.delete", { id: p.id });
    const live = await f.life();
    expect(live.stock_events.filter(event => event.ref === p.id)).toMatchObject([{ kind: "consume", delta: -100, context: "cooking" }, { kind: "reverse", delta: 100, context: "cooking" }]);
    expect(live.stock_events.every(event => event.product_id === input.id)).toBe(true);
    await f.restore(old); const corrected = await service.exportData(f.owner, now);
    for (const mutation of ["kind", "context", "ref"] as const) {
      const bad = structuredClone(corrected), event = bad.state.lifestyle.stock_events.find(event => event.correction_origin)!;
      if (mutation === "kind") event.kind = "discard_reverse";
      if (mutation === "context") event.context = "meal";
      if (mutation === "ref") event.ref = randomUUID();
      bad.manifest.sha256 = digest(bad.state);
      await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    }
  }, 30000);

  it("requires missing expiry to remain uncertain in Commands, old stored state and hash-valid backups", async () => {
    const f = fixture(), input = await f.send("product.save", { ...raw, expiry_uncertain: false });
    expect((await f.life()).products[0].expiry_uncertain).toBe(true);
    await store.transact(f.owner, state => { state.lifestyle.products[0].expiry_uncertain = false; });
    expect((await f.life()).products[0].expiry_uncertain).toBe(true);
    const backup = await service.exportData(f.owner, now);
    backup.state.lifestyle.products[0].expiry_uncertain = false;
    await expect(service.restore(randomUUID(), backup, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    backup.manifest.sha256 = digest(backup.state);
    await service.restore(f.owner, backup, randomUUID(), (await f.state()).revision, now);
    expect((await f.life()).products[0].expiry_uncertain).toBe(true);
    const shopping = await f.send("shopping.add", { product_id: input.id, quantity: 100 });
    await f.send("shopping.purchase", { id: shopping.id, date: "2026-10-05", amount: 100, category: "groceries", store: "合成", expiry: "2026-10-20" });
    expect((await f.life()).products[0]).toMatchObject({ expiry: "2026-10-20", expiry_uncertain: true });
  }, 30000);

  it("changes an unused output unit explicitly and refuses unit/deletion changes with an unreversed discard", async () => {
    const f = fixture(), input = await f.send("product.save", raw);
    const fields = { ...preparation, consumption: [{ product_id: input.id, quantity: 100 }] };
    const p = await f.send("cooking.save", fields);
    await f.send("cooking.save", { ...fields, id: p.id, quantity: 300, output: { ...preparation.output, unit: "g" } });
    let life = await f.life(); const output = life.products[1];
    expect(output).toMatchObject({ quantity: 300, unit: "g" }); expect(life.products[0].quantity).toBe(400);
    expect(life.stock_events.filter(event => event.product_id === output.id).map(event => [event.kind, event.unit])).toEqual([["adjust", "食"], ["produce", "食"], ["reverse", "食"], ["produce", "g"]]);
    await f.send("product.discard", { id: output.id, quantity: 20 }); const before = await f.state();
    await expect(f.send("cooking.save", { ...fields, id: p.id, output: preparation.output })).rejects.toMatchObject({ code: "cooking_dependency" });
    await expect(f.send("cooking.delete", { id: p.id })).rejects.toMatchObject({ code: "cooking_dependency" });
    expect(await f.state()).toEqual(before);
    const discard = (await f.life()).stock_events.find(event => event.kind === "discard")!;
    await f.send("product.discard.revert", { id: discard.id });
    await f.send("cooking.delete", { id: p.id }); life = await f.life(); expect(life.products).toHaveLength(1); expect(life.products[0].quantity).toBe(500);
  }, 30000);

  it("validates a large discard/compensation history using bounded indexes and rejects duplicate reversals", () => {
    const life = emptyLifestyle();
    const product: Product = { ...raw, id: randomUUID(), version: 1, confirmed_at: now.toISOString(), kind: "ingredient", quantity_level: "unknown", expiry_uncertain: true };
    life.products = [product];
    life.stock_events = [{ id: randomUUID(), product_id: product.id, kind: "adjust", delta: null, balance: 500, ref: null, at: now.toISOString(), quantity_level: "unknown" }];
    for (let i = 0; i < 10000; i++) {
      const discard: StockEvent = { id: randomUUID(), product_id: product.id, kind: "discard", delta: -1, balance: 499, ref: null, at: now.toISOString(), quantity_level: "unknown" };
      life.stock_events.push(discard, { ...discard, id: randomUUID(), kind: "discard_reverse", delta: 1, balance: 500, ref: discard.id });
    }
    expect(() => validateLifestyle(life)).not.toThrow();
    life.stock_events.push({ ...life.stock_events.at(-1)!, id: randomUUID() });
    expect(() => validateLifestyle(life)).toThrow();
  });
});
