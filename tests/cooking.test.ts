import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import type { AppState, Command, ExportBundle } from "@/contracts/domain";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-cooking-tests-".repeat(3) });
const now = new Date("2026-10-04T01:00:00Z");
afterAll(() => store.close());
function fixture() {
  const owner = randomUUID();
  const snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: Record<string, unknown>, version?: number) => service.execute(owner, {
    kind, payload, operation_key: randomUUID(), expected_version: version ?? (await snapshot()).state.revision,
  }, now);
  return { owner, snapshot, send, life: async () => (await snapshot()).state.lifestyle };
}
const ingredient = { name: "米", unit: "g", quantity: 500, expiry: "2026-10-20", threshold: 100 };
const cooked = { date: "2026-10-04", title: "ごはん", consumption: [], quantity: 3, output: { name: "炊いたごはん", unit: "食", expiry: "2026-10-06" } };
const meal = { date: "2026-10-04", title: "昼ごはん", slot: "lunch", source: "home", status: "eaten", tags: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" }, consumption: [] };
const purchase = { date: "2026-10-04", amount: 100, category: "groceries", store: "合成店" };
const rehash = (bundle: ExportBundle) => { bundle.manifest.sha256 = digest(bundle.state); return bundle; };

describe("cooking, prepared inventory and nearest expiry on SQL", () => {
  it("separates preparation from eating, partial portions, disposal and its correction", async () => {
    const f = fixture(), raw = await f.send("product.save", ingredient);
    const preparation = await f.send("cooking.save", { ...cooked, consumption: [{ product_id: raw.id, quantity: 200 }] });
    let life = await f.life(); const output = life.cooking![0].output_id;
    expect(life.meals).toEqual([]); expect(life.expenses).toEqual([]);
    expect(life.products.map(p => [p.unit, p.quantity])).toEqual([["g", 300], ["食", 3]]);
    const first = await f.send("meal.save", { ...meal, consumption: [{ product_id: output, quantity: 0.5 }] });
    const second = await f.send("meal.save", { ...meal, consumption: [{ product_id: output, quantity: 1 }] });
    await f.send("product.discard", { id: output, quantity: 0.5 });
    life = await f.life(); expect(life.products.map(p => p.quantity)).toEqual([300, 1]);
    const discarded = life.stock_events.find(e => e.kind === "discard")!;
    await f.send("product.discard.revert", { id: discarded.id });
    await expect(f.send("product.discard.revert", { id: discarded.id })).rejects.toMatchObject({ code: "invalid_transition" });
    await f.send("meal.delete", { id: first.id }); await f.send("meal.delete", { id: second.id });
    await f.send("cooking.delete", { id: preparation.id });
    life = await f.life(); expect(life.cooking).toEqual([]); expect(life.products.map(p => p.quantity)).toEqual([500]);
    expect(life.stock_events.every(e => e.unit === "g")).toBe(true);
  }, 30000);

  it("replays the same confirmation once and rejects competing stale confirmations or insufficient ingredients atomically", async () => {
    const f = fixture(), raw = await f.send("product.save", ingredient);
    const command: Command = { kind: "cooking.save", payload: { ...cooked, consumption: [{ product_id: raw.id, quantity: 200 }] }, operation_key: randomUUID(), expected_version: (await f.snapshot()).state.revision };
    const results = await Promise.all([service.execute(f.owner, command, now), service.execute(f.owner, command, now)]);
    expect(results[0]).toEqual(results[1]); expect((await f.life()).cooking).toHaveLength(1);
    await expect(service.execute(f.owner, { ...command, operation_key: randomUUID() }, now)).rejects.toMatchObject({ code: "version_conflict" });
    const next = await f.send("product.save", { ...ingredient, name: "卵", unit: "個", quantity: 1 });
    const before = await f.snapshot();
    await expect(f.send("cooking.save", { ...cooked, consumption: [{ product_id: raw.id, quantity: 100 }, { product_id: next.id, quantity: 2 }] })).rejects.toMatchObject({ code: "stock_conflict" });
    expect(await f.snapshot()).toEqual(before);
    await expect(f.send("cooking.save", { ...cooked, date: "2026-10-05" })).rejects.toMatchObject({ code: "invalid_input" });
  }, 30000);

  it("corrects preparation without double consuming and protects meals, planned references and units", async () => {
    const f = fixture(), raw = await f.send("product.save", ingredient);
    const fields = { ...cooked, consumption: [{ product_id: raw.id, quantity: 200 }] };
    const preparation = await f.send("cooking.save", fields);
    await f.send("cooking.save", { ...fields, id: preparation.id, quantity: 4, consumption: [{ product_id: raw.id, quantity: 250 }] });
    const output = (await f.life()).cooking![0].output_id;
    expect((await f.life()).products.map(p => p.quantity)).toEqual([250, 4]);
    await f.send("meal.save", { ...meal, status: "planned", consumption: [{ product_id: output, quantity: 1 }] });
    const before = await f.snapshot();
    await expect(f.send("cooking.save", { ...fields, id: preparation.id })).rejects.toMatchObject({ code: "cooking_dependency" });
    await expect(f.send("cooking.delete", { id: preparation.id })).rejects.toMatchObject({ code: "cooking_dependency" });
    await expect(f.send("shopping.add", { product_id: output, quantity: 1 })).rejects.toMatchObject({ code: "cooking_link" });
    await expect(f.send("product.save", { ...ingredient, id: raw.id, unit: "kg" })).rejects.toMatchObject({ code: "unit_conflict" });
    await expect(f.send("meal.save", { ...meal, consumption: [{ product_id: output, quantity: 1 }, { product_id: raw.id, quantity: 1 }] })).rejects.toMatchObject({ code: "cooking_link" });
    expect(await f.snapshot()).toEqual(before);
    const confirmed = (await f.life()).products.map(p => p.confirmed_at);
    await f.send("cooking.save", { ...fields, id: preparation.id, quantity: 4, title: "ごはん（訂正）", consumption: [{ product_id: raw.id, quantity: 250 }] });
    expect((await f.life()).products.map(p => p.quantity)).toEqual([250, 4]);
    expect((await f.life()).products.map(p => p.confirmed_at)).toEqual(confirmed);
  }, 30000);

  it("records explicit cooking from level/unknown ingredients without converting them to zero", async () => {
    const f = fixture(), raw = await f.send("product.save", { ...ingredient, quantity: null, quantity_level: "low" });
    expect((await f.life()).products[0]).toMatchObject({ quantity: null, quantity_level: "low" });
    await f.send("cooking.save", { ...cooked, consumption: [{ product_id: raw.id, quantity: 100 }] });
    expect((await f.life()).products[0]).toMatchObject({ quantity: null, quantity_level: "unknown" });
    const bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
    await expect(f.send("product.save", { ...ingredient, quantity_level: "low" })).rejects.toMatchObject({ code: "invalid_input" });
    const none = await f.send("product.save", { ...ingredient, quantity: null, quantity_level: "none" });
    await expect(f.send("cooking.save", { ...cooked, consumption: [{ product_id: none.id, quantity: 1 }] })).rejects.toMatchObject({ code: "unknown_stock" });
  }, 30000);

  it("preserves later observations only after explicit confirmation, including prepared stock and disposal", async () => {
    const f = fixture(), raw = await f.send("product.save", ingredient);
    const fields = { ...cooked, consumption: [{ product_id: raw.id, quantity: 200 }] };
    const p = await f.send("cooking.save", fields), output = (await f.life()).products[1];
    await f.send("product.save", { ...ingredient, id: raw.id, quantity: 100, observe_stock: true });
    await f.send("product.save", { id: output.id, name: output.name, unit: output.unit, quantity: 2, expiry: output.expiry, threshold: 0, observe_stock: true });
    const before = await f.snapshot();
    await expect(f.send("cooking.save", { ...fields, id: p.id, quantity: 4 })).rejects.toMatchObject({ code: "stock_dependency" });
    expect(await f.snapshot()).toEqual(before);
    await f.send("cooking.save", { ...fields, id: p.id, quantity: 4, preserve_observed_stock: true });
    expect((await f.life()).products.map(p => p.quantity)).toEqual([100, 2]);
    const bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
    await f.send("product.discard", { id: output.id, quantity: 0.5 });
    const event = (await f.life()).stock_events.find(e => e.kind === "discard")!;
    await f.send("product.save", { id: output.id, name: output.name, unit: output.unit, quantity: 1, expiry: output.expiry, threshold: 0, observe_stock: true });
    await expect(f.send("product.discard.revert", { id: event.id })).rejects.toMatchObject({ code: "stock_dependency" });
    await f.send("product.discard.revert", { id: event.id, preserve_observed_stock: true });
    expect((await f.life()).products[1].quantity).toBe(1);
    await f.send("cooking.delete", { id: p.id, preserve_observed_stock: true });
    expect((await f.life()).products.map(p => p.quantity)).toEqual([100]);
  }, 30000);

  it("retains the nearest known purchase expiry, flags unknown portions, and replaces expiry only for known empty stock", async () => {
    const f = fixture(), raw = await f.send("product.save", ingredient);
    const buy = async (expiry?: string | null) => {
      const item = await f.send("shopping.add", { product_id: raw.id, quantity: 100 });
      await f.send("shopping.purchase", { ...purchase, id: item.id, ...(expiry === undefined ? {} : { expiry }) }); return item;
    };
    await buy("2026-10-25"); expect((await f.life()).products[0].expiry).toBe("2026-10-20");
    const earlier = await buy("2026-10-10"); expect((await f.life()).products[0].expiry).toBe("2026-10-10");
    // Reverting an unedited purchase restores the expiry recorded just before it.
    await f.send("shopping.revert", { id: earlier.id }); expect((await f.life()).products[0].expiry).toBe("2026-10-20");
    await f.send("shopping.delete", { id: earlier.id });
    await buy(); expect((await f.life()).products[0]).toMatchObject({ expiry: "2026-10-20", expiry_uncertain: true });
    await f.send("product.save", { ...ingredient, id: raw.id, quantity: 0, expiry: null });
    await buy("2026-10-30"); expect((await f.life()).products[0]).toMatchObject({ expiry: "2026-10-30", expiry_uncertain: false });
  }, 30000);

  it("migrates old DB and hash-valid old JSON, restores cooking without executing it and clears it", async () => {
    const f = fixture();
    await store.transact(f.owner, state => { delete state.lifestyle.cooking; });
    expect((await f.life()).cooking).toEqual([]);
    const raw = await f.send("product.save", ingredient), old = await service.exportData(f.owner, now);
    delete old.state.lifestyle.cooking;
    for (const p of old.state.lifestyle.products) { delete p.kind; delete p.quantity_level; delete p.expiry_uncertain; }
    for (const e of old.state.lifestyle.stock_events) { delete e.quantity_level; delete e.unit; }
    await expect(service.restore(randomUUID(), rehash(old), randomUUID(), 0, now)).resolves.toBeDefined();
    await f.send("cooking.save", { ...cooked, consumption: [{ product_id: raw.id, quantity: 100 }] });
    const bundle = await service.exportData(f.owner, now), target = randomUUID();
    expect(bundle.state).not.toHaveProperty("operations"); expect(bundle.state).not.toHaveProperty("credentials");
    await service.restore(target, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    await f.send("data.clear", { confirmation: "DELETE" }); expect((await f.life()).cooking).toEqual([]); expect((await f.life()).products).toEqual([]);
  }, 30000);

  it("reconciles deleted preparations when restoring older backups and rejects forged cooking provenance", async () => {
    const f = fixture(), raw = await f.send("product.save", ingredient);
    const p = await f.send("cooking.save", { ...cooked, consumption: [{ product_id: raw.id, quantity: 100 }] });
    const bundle = await service.exportData(f.owner, now);
    const changes: ((state: AppState["lifestyle"]) => void)[] = [
      life => { life.cooking![0].quantity = 4; }, life => { life.cooking![0].consumption[0].quantity = 99; },
      life => { life.products[1].kind = "ingredient"; }, life => { life.stock_events.find(e => e.kind === "produce")!.ref = randomUUID(); },
      life => { life.products[0].quantity_level = "low"; },
    ];
    for (const change of changes) {
      const bad = structuredClone(bundle); change(bad.state.lifestyle);
      await expect(service.restore(randomUUID(), rehash(bad), randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    }
    await f.send("cooking.delete", { id: p.id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.life()).cooking).toEqual([]); expect((await f.life()).products.map(p => p.quantity)).toEqual([500]);
  }, 30000);
});
