import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { digest, validateExport } from "@/modules/application/lifecycle";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { isActiveProduct, needsReplenishment, needsStockCheck, productImpacts } from "@/contracts/lifestyle";
import type { Command, ExportBundle } from "@/contracts/domain";

const now = new Date("2026-10-05T01:00:00Z");
const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "product-lifecycle-synthetic-secret-".repeat(3) });
afterAll(() => store.close());
function fixture() {
  const owner = randomUUID();
  const read = async () => (await service.snapshot(owner, now)).state;
  const command = (kind: string, payload: Record<string, unknown>, expected_version: number): Command => ({ kind, payload, operation_key: randomUUID(), expected_version });
  const send = async (kind: string, payload: Record<string, unknown>, version?: number) => service.execute(owner, command(kind, payload, version ?? (await read()).revision), now);
  return { owner, read, send, command };
}
const product = { name: "合成の米", unit: "g", quantity: 500, threshold: 100, expiry: "2026-10-06" };
const meal = { date: "2026-10-05", slot: "lunch", title: "合成の昼食", source: "home", status: "eaten", consumption: [], tags: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
const cooking = { date: "2026-10-05", title: "合成の調理", quantity: 3, consumption: [], output: { name: "合成のごはん", unit: "食", expiry: "2026-10-06" } };
const purchase = { date: "2026-10-05", amount: 300, category: "groceries", store: "合成店" };
const rehash = (bundle: ExportBundle) => { bundle.manifest.sha256 = digest(bundle.state); return bundle; };

describe("product retirement and safe permanent deletion on SQL", () => {
  it("retirement/resume changes only usage/version and retains inventory facts, relations and history", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    await f.send("meal.save", { ...meal, consumption: [{ product_id: raw.id, quantity: 100 }] });
    const shopping = await f.send("shopping.add", { product_id: raw.id, quantity: 100 });
    await f.send("shopping.purchase", { ...purchase, id: shopping.id });
    await f.send("cooking.save", { ...cooking, consumption: [{ product_id: raw.id, quantity: 100 }] });
    const before = (await f.read()).lifestyle;
    await f.send("product.retire", { id: raw.id });
    const retired = (await f.read()).lifestyle, old = before.products[0];
    expect(retired.products[0]).toEqual({ ...old, usage_state: "retired", version: old.version + 1 });
    expect(retired.stock_events).toEqual(before.stock_events); expect(retired.meals).toEqual(before.meals);
    expect(retired.shopping).toEqual(before.shopping); expect(retired.expenses).toEqual(before.expenses); expect(retired.cooking).toEqual(before.cooking);
    await expect(f.send("product.retire", { id: raw.id })).rejects.toMatchObject({ code: "invalid_transition" });
    await f.send("product.resume", { id: raw.id });
    expect((await f.read()).lifestyle.products[0]).toEqual({ ...old, usage_state: "active", version: old.version + 2 });
    await expect(f.send("product.resume", { id: raw.id })).rejects.toMatchObject({ code: "invalid_transition" });
  }, 30000);

  it("excludes retired products from replenishment/checks and rejects new shopping, purchase, planned/actual meal and cooking use", async () => {
    const f = fixture(); const raw = await f.send("product.save", { ...product, quantity: 0 });
    const shopping = await f.send("shopping.add", { product_id: raw.id, quantity: 100 });
    await f.send("product.retire", { id: raw.id });
    const before = await f.read(), retired = before.lifestyle.products[0];
    expect(isActiveProduct(retired)).toBe(false); expect(needsReplenishment(retired)).toBe(false);
    expect(needsStockCheck({ ...retired, quantity: null, quantity_level: "unknown" })).toBe(false);
    for (const request of [
      ["shopping.add", { product_id: raw.id, quantity: 1 }],
      ["shopping.purchase", { ...purchase, id: shopping.id }],
      ["meal.save", { ...meal, status: "planned", consumption: [{ product_id: raw.id, quantity: 1 }] }],
      ["meal.save", { ...meal, consumption: [{ product_id: raw.id, quantity: 1 }] }],
      ["cooking.save", { ...cooking, consumption: [{ product_id: raw.id, quantity: 1 }] }],
    ] as const) await expect(f.send(request[0], request[1])).rejects.toMatchObject({ code: "product_retired" });
    expect(await f.read()).toEqual(before);
  }, 30000);

  it("preserves retired consumption in historical meal/cooking edits and permits explicit removal/correction", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    const fields = { ...meal, consumption: [{ product_id: raw.id, quantity: 100 }] };
    const eaten = await f.send("meal.save", fields);
    const preparedFields = { ...cooking, consumption: [{ product_id: raw.id, quantity: 100 }] };
    const prepared = await f.send("cooking.save", preparedFields);
    const planned = await f.send("meal.save", { ...fields, status: "planned" });
    await f.send("product.retire", { id: raw.id });
    const before = (await f.read()).lifestyle;
    await f.send("meal.save", { ...fields, id: eaten.id, title: "昼食の訂正" });
    await f.send("meal.save", { ...fields, id: planned.id, status: "planned", title: "予定の訂正" });
    await f.send("cooking.save", { ...preparedFields, id: prepared.id, title: "調理名の訂正" });
    const after = (await f.read()).lifestyle;
    expect(after.stock_events).toEqual(before.stock_events); expect(after.products[0]).toEqual(before.products[0]);
    expect(after.meals.every(item => item.consumption[0].product_id === raw.id)).toBe(true);
    await expect(f.send("meal.confirm", { id: planned.id })).rejects.toMatchObject({ code: "product_retired" });
    await expect(f.send("meal.save", { ...fields, id: planned.id })).rejects.toMatchObject({ code: "product_retired" });
    await expect(f.send("meal.save", { ...fields, id: eaten.id, consumption: [{ product_id: raw.id, quantity: 150 }] })).rejects.toMatchObject({ code: "product_retired" });
    await f.send("meal.save", { ...fields, id: eaten.id, consumption: [] });
    expect((await f.read()).lifestyle.products[0].quantity).toBe(before.products[0].quantity! + 100);
    await f.send("cooking.delete", { id: prepared.id });
    await f.send("meal.delete", { id: planned.id });
    expect((await f.read()).lifestyle.products[0].quantity).toBe(500);
  }, 30000);

  it("named impacts refuse referenced live purge, including planned meals, purchases and prepared outputs", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    await f.send("meal.save", { ...meal, status: "planned", consumption: [{ product_id: raw.id, quantity: 100 }] });
    const shopping = await f.send("shopping.add", { product_id: raw.id, quantity: 100 });
    await f.send("shopping.purchase", { ...purchase, id: shopping.id });
    const prepared = await f.send("cooking.save", { ...cooking, consumption: [{ product_id: raw.id, quantity: 100 }] });
    await f.send("product.retire", { id: raw.id });
    const before = await f.read();
    expect(productImpacts(before.lifestyle, raw.id!)).toEqual(expect.arrayContaining([expect.stringContaining("合成の昼食"), expect.stringContaining("購入済み"), expect.stringContaining("購入支出"), expect.stringContaining("合成の調理")]));
    await expect(f.send("product.purge", { id: raw.id, confirmation: "PURGE" })).rejects.toMatchObject({ code: "product_dependency", message: expect.stringContaining("合成の昼食") });
    const output = before.lifestyle.cooking!.find(item => item.id === prepared.id)!.output_id;
    await expect(f.send("product.purge", { id: output, confirmation: "PURGE" })).rejects.toMatchObject({ code: "product_dependency", message: expect.stringContaining("合成の調理") });
    expect(await f.read()).toEqual(before);
  }, 30000);

  it("unreferenced purge removes product/name/all stock history, records tombstone and replays without recreation", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    const backup = await service.exportData(f.owner, now);
    await f.send("product.discard", { id: raw.id, quantity: 10 });
    const revision = (await f.read()).revision;
    await expect(f.send("product.purge", { id: raw.id }, revision)).rejects.toMatchObject({ code: "invalid_input" });
    const request = f.command("product.purge", { id: raw.id, confirmation: "PURGE" }, revision);
    const results = await Promise.all([service.execute(f.owner, request, now), service.execute(f.owner, request, now)]);
    expect(results[0]).toEqual(results[1]);
    const state = await f.read(); expect(state.lifestyle.products).toEqual([]); expect(state.lifestyle.stock_events).toEqual([]); expect(state.deleted_ids).toContain(raw.id);
    expect(JSON.stringify(state)).not.toContain(product.name);
    await expect(service.execute(f.owner, { ...request, payload: { ...request.payload, id: randomUUID() } }, now)).rejects.toMatchObject({ code: "idempotency_conflict" });
    await service.restore(f.owner, backup, randomUUID(), state.revision, now);
    expect((await f.read()).lifestyle.products).toEqual([]); expect((await f.read()).lifestyle.stock_events).toEqual([]);
  }, 30000);

  it("owner separation, SQL retirement/purchase and purge/reference races use the owner revision boundary", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    const other = fixture(); await expect(other.send("product.retire", { id: raw.id })).rejects.toMatchObject({ code: "not_found" });
    const revision = (await f.read()).revision;
    const race = await Promise.allSettled([
      service.execute(f.owner, f.command("product.purge", { id: raw.id, confirmation: "PURGE" }, revision), now),
      service.execute(f.owner, f.command("meal.save", { ...meal, status: "planned", consumption: [{ product_id: raw.id, quantity: 1 }] }, revision), now),
    ]);
    expect(race.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(race.find(value => value.status === "rejected")).toMatchObject({ reason: { code: "version_conflict" } });
    const q = await f.send("product.save", { ...product, name: "新しい商品" });
    const shopping = await f.send("shopping.add", { product_id: q.id, quantity: 10 });
    const current = (await f.read()).revision;
    const purchaseRace = await Promise.allSettled([
      service.execute(f.owner, f.command("product.retire", { id: q.id }, current), now),
      service.execute(f.owner, f.command("shopping.purchase", { ...purchase, id: shopping.id }, current), now),
    ]);
    expect(purchaseRace.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(purchaseRace.find(value => value.status === "rejected")).toMatchObject({ reason: { code: "version_conflict" } });
  }, 30000);

  it("retirement confirmation replay is stable, stale edits reject, and legacy hashes normalize after verification", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    const request = f.command("product.retire", { id: raw.id }, (await f.read()).revision);
    const first = await service.execute(f.owner, request, now); await expect(service.execute(f.owner, request, now)).resolves.toEqual(first);
    expect((await f.read()).lifestyle.products[0].version).toBe(2);
    await expect(f.send("product.resume", { id: raw.id }, request.expected_version)).rejects.toMatchObject({ code: "version_conflict" });
    const bundle = await service.exportData(f.owner, now);
    expect(validateExport(bundle).state.lifestyle.products[0].usage_state).toBe("retired");
    const legacy = structuredClone(bundle); delete legacy.state.lifestyle.products[0].usage_state; rehash(legacy);
    expect(validateExport(legacy).state.lifestyle.products[0].usage_state).toBe("active");
    const tampered = structuredClone(legacy); tampered.state.lifestyle.products[0].usage_state = "active";
    expect(() => validateExport(tampered)).toThrow("ハッシュ");
    const invalid = structuredClone(bundle); (invalid.state.lifestyle.products[0] as unknown as { usage_state: string }).usage_state = "other"; rehash(invalid);
    expect(() => validateExport(invalid)).toThrow("形式");
    await service.restore(otherOwner(), bundle, randomUUID(), 0, now);
  }, 30000);

  it("old-backup product tombstones detach surviving meal/shopping references but preserve independent paid Expense", async () => {
    const f = fixture(); const raw = await f.send("product.save", { ...product, quantity: 0 });
    const shopping = await f.send("shopping.add", { product_id: raw.id, quantity: 100 });
    await f.send("shopping.purchase", { ...purchase, id: shopping.id });
    await f.send("meal.save", { ...meal, consumption: [{ product_id: raw.id, quantity: 50 }] });
    const old = await service.exportData(f.owner, now), clean = structuredClone(old);
    // A valid later portable state with links corrected; the expense is already independent.
    clean.state.lifestyle.shopping = []; clean.state.lifestyle.meals[0].consumption = [];
    clean.state.lifestyle.expenses[0].shopping_id = null;
    clean.state.lifestyle.stock_events = clean.state.lifestyle.stock_events.filter(event => event.kind === "adjust");
    clean.state.lifestyle.products[0].quantity = 0; rehash(clean);
    const target = fixture(); await service.restore(target.owner, clean, randomUUID(), 0, now);
    await target.send("product.purge", { id: raw.id, confirmation: "PURGE" });
    await service.restore(target.owner, old, randomUUID(), (await target.read()).revision, now);
    const restored = (await target.read()).lifestyle;
    expect(restored.products).toEqual([]); expect(restored.stock_events).toEqual([]); expect(restored.shopping).toEqual([]);
    expect(restored.meals[0]).toMatchObject({ id: old.state.lifestyle.meals[0].id, title: meal.title, status: "eaten", consumption: [], version: old.state.lifestyle.meals[0].version + 1 });
    expect(restored.expenses[0]).toMatchObject({ amount: purchase.amount, status: "paid", shopping_id: null, version: old.state.lifestyle.expenses[0].version + 1 });
    expect(restored.expenses[0].id).toBe(old.state.lifestyle.expenses[0].id);
    await expect(service.restore(otherOwner(), await service.exportData(target.owner, now), randomUUID(), 0, now)).resolves.toBeDefined();
  }, 30000);

  it("restore rejects surviving cooking references to purged products and preserves prior cooking tombstone compensation", async () => {
    const f = fixture(); const raw = await f.send("product.save", product);
    const prepared = await f.send("cooking.save", { ...cooking, consumption: [{ product_id: raw.id, quantity: 100 }] });
    const old = await service.exportData(f.owner, now);
    const independent = fixture();
    const clean = structuredClone(old); clean.state.lifestyle.cooking = []; clean.state.lifestyle.products = clean.state.lifestyle.products.filter(item => item.id === raw.id);
    clean.state.lifestyle.products[0].quantity = 500; clean.state.lifestyle.stock_events = clean.state.lifestyle.stock_events.filter(event => event.product_id === raw.id && event.kind === "adjust"); rehash(clean);
    await service.restore(independent.owner, clean, randomUUID(), 0, now); await independent.send("product.purge", { id: raw.id, confirmation: "PURGE" });
    const before = await independent.read();
    await expect(service.restore(independent.owner, old, randomUUID(), before.revision, now)).rejects.toMatchObject({ code: "invalid_backup", message: expect.stringContaining("調理「合成の調理」") });
    expect(await independent.read()).toEqual(before);
    // The official cooking correction deletes both its record and output; those tombstones still win.
    await f.send("cooking.delete", { id: prepared.id }); await f.send("product.purge", { id: raw.id, confirmation: "PURGE" });
    await service.restore(f.owner, old, randomUUID(), (await f.read()).revision, now);
    expect((await f.read()).lifestyle.products).toEqual([]); expect((await f.read()).lifestyle.cooking).toEqual([]); expect((await f.read()).lifestyle.stock_events).toEqual([]);
  }, 30000);
});
function otherOwner() { return randomUUID(); }
