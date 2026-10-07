import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { runMorningJob } from "@/platform/notifications";
import { spending } from "@/contracts/lifestyle";
import type { Command, AppState } from "@/contracts/domain";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-life-tests-".repeat(3) });
const now = new Date("2026-10-03T01:00:00Z");
afterAll(() => store.close());
function fixture() {
  const owner = randomUUID();
  const snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: Record<string, unknown>, version?: number) => service.execute(owner, {
    kind, payload, operation_key: randomUUID(), expected_version: version ?? (await snapshot()).state.revision,
  }, now);
  return { owner, snapshot, send };
}
const productFields = { name: "卵", unit: "個", quantity: 2, expiry: "2026-10-05", threshold: 1 };
const mealFields = { date: "2026-10-03", slot: "lunch", title: "卵ごはん", source: "home", status: "planned", tags: [], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
const expenseFields = { date: "2026-10-03", title: "昼食", amount: 800, category: "dining", store: "定食屋", status: "paid" };

describe("everyday records on SQL", () => {
  it("purchases, eats and corrects atomically; same request replay never spends or consumes twice", async () => {
    const f = fixture(); const product = await f.send("product.save", productFields);
    const shopping = await f.send("shopping.add", { product_id: product.id, quantity: 10 });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(2);
    const purchase: Command = { kind: "shopping.purchase", payload: { id: shopping.id, date: "2026-10-03", amount: 238, category: "groceries", store: "スーパー" }, operation_key: randomUUID(), expected_version: (await f.snapshot()).state.revision };
    const receipts = await Promise.all([service.execute(f.owner, purchase, now), service.execute(f.owner, purchase, now)]);
    expect(receipts[0]).toEqual(receipts[1]);
    let life = (await f.snapshot()).state.lifestyle;
    expect(life.products[0].quantity).toBe(12); expect(life.expenses).toHaveLength(1); expect(spending(life, "2026-10").food).toBe(238);
    const meal = await f.send("meal.save", { ...mealFields, consumption: [{ product_id: product.id, quantity: 2 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    await f.send("meal.confirm", { id: meal.id });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(10);
    await f.send("meal.save", { ...mealFields, id: meal.id, status: "eaten", title: "卵焼き", consumption: [{ product_id: product.id, quantity: 3 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(9);
    await f.send("meal.revert", { id: meal.id });
    await f.send("shopping.revert", { id: shopping.id });
    life = (await f.snapshot()).state.lifestyle;
    expect(life.products[0].quantity).toBe(2); expect(life.expenses).toHaveLength(0); expect(life.meals[0].status).toBe("planned");
    const bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
  }, 30000);

  it("rejects a partial multi-product consumption and stale writes without changing any data", async () => {
    const f = fixture(); const p1 = await f.send("product.save", productFields); const p2 = await f.send("product.save", { ...productFields, name: "牛乳", quantity: 0 });
    const before = await f.snapshot();
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p1.id, quantity: 1 }, { product_id: p2.id, quantity: 1 }] })).rejects.toMatchObject({ code: "stock_conflict" });
    expect(await f.snapshot()).toEqual(before);
    await f.send("budget.save", { month: "2026-10", total: 10000, food: 3000 });
    await expect(f.send("budget.save", { month: "2026-10", total: 1, food: null }, before.state.revision)).rejects.toMatchObject({ code: "version_conflict" });
    expect((await f.snapshot()).state.lifestyle.budgets).toEqual([{ month: "2026-10", total: 10000, food: 3000 }]);
  }, 30000);

  it("keeps an open form valid across unrelated captures and tasks, but not across record changes, restore or clear", async () => {
    const f = fixture();
    const credential = await service.execute(f.owner, { kind: "credential.create", operation_key: randomUUID(), payload: { label: "iPhone" } }, now);
    const opened = (await f.snapshot()).state.revision;
    await service.capture(credential.token!, { kind: "capture.add", operation_key: randomUUID(), payload: { raw_text: "牛乳を買う" } }, now);
    await service.execute(f.owner, { kind: "task.add", operation_key: randomUUID(), payload: { title: "申請する" } }, now);
    const saved = await f.send("expense.save", expenseFields, opened);
    // A second new record from the same screen needs no prior version; an edit of what the screen showed does.
    await f.send("expense.save", { ...expenseFields, title: "夕食" }, opened);
    await expect(f.send("expense.save", { ...expenseFields, id: saved.id, amount: 900 }, opened)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.send("expense.save", expenseFields, saved.revision + 10)).rejects.toMatchObject({ code: "version_conflict" });
    // Consuming or listing an existing product depends on its unit and observations as the screen showed them.
    const product = await f.send("product.save", productFields, opened);
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: product.id, quantity: 1 }] }, opened)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.send("shopping.add", { product_id: product.id, quantity: 1 }, opened)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.send("meal.save", { ...mealFields, consumption: [{ product_id: product.id, quantity: 1 }] }, opened)).rejects.toMatchObject({ code: "version_conflict" });
    await f.send("meal.save", mealFields, opened);
    expect((await f.snapshot()).state.lifestyle.expenses.map(e => e.amount)).toEqual([800, 800]);
    const bundle = await service.exportData(f.owner, now), beforeRestore = (await f.snapshot()).state.revision;
    await service.restore(f.owner, bundle, randomUUID(), beforeRestore, now);
    await expect(f.send("budget.save", { month: "2026-10", total: 1, food: null }, beforeRestore)).rejects.toMatchObject({ code: "version_conflict" });
    const beforeClear = (await f.snapshot()).state.revision;
    await f.send("data.clear", { confirmation: "DELETE" }, beforeClear);
    await expect(f.send("budget.save", { month: "2026-10", total: 1, food: null }, beforeClear)).rejects.toMatchObject({ code: "version_conflict" });
    expect((await f.snapshot()).state.lifestyle.budgets).toHaveLength(0);
  }, 30000);

  it.each(["restore", "clear"] as const)("rejects every independent create opened before %s and accepts fresh creates", async boundary => {
    const f = fixture();
    const earlier = await service.exportData(f.owner, now);
    const original: Command = { kind: "expense.save", payload: expenseFields, operation_key: randomUUID(), expected_version: (await f.snapshot()).state.revision };
    const receipt = await service.execute(f.owner, original, now);
    const opened = (await f.snapshot()).state.revision;
    const commands = [
      { kind: "product.save", payload: productFields },
      { kind: "expense.save", payload: expenseFields },
      { kind: "meal.save", payload: mealFields },
      { kind: "meal.save", payload: { ...mealFields, status: "eaten" } },
    ];
    if (boundary === "restore") await service.restore(f.owner, earlier, randomUUID(), opened, now);
    else await f.send("data.clear", { confirmation: "DELETE" }, opened);
    const afterReset = await f.snapshot();
    // Restore retains receipts; clear removes them, so a stale retry must not recreate cleared data.
    if (boundary === "restore") expect(await service.execute(f.owner, original, now)).toEqual(receipt);
    else await expect(service.execute(f.owner, original, now)).rejects.toMatchObject({ code: "version_conflict" });
    expect(await f.snapshot()).toEqual(afterReset);
    for (const command of commands) {
      await expect(f.send(command.kind, command.payload, opened)).rejects.toMatchObject({ code: "version_conflict" });
      expect(await f.snapshot()).toEqual(afterReset);
    }
    const fresh = afterReset.state.revision;
    await service.execute(f.owner, { kind: "task.add", operation_key: randomUUID(), payload: { title: "別の操作" } }, now);
    for (const command of commands) await f.send(command.kind, command.payload, fresh);
    const life = (await f.snapshot()).state.lifestyle;
    expect(life.products).toHaveLength(1);
    expect(life.expenses).toHaveLength(1);
    expect(life.meals).toHaveLength(2);
  }, 30000);

  it("rejects a planned meal using a product whose unit changed after the form opened", async () => {
    const f = fixture();
    const product = await f.send("product.save", { ...productFields, name: "小麦粉", unit: "kg", quantity: 1 });
    const opened = (await f.snapshot()).state.revision;
    await f.send("product.save", { ...productFields, id: product.id, name: "小麦粉", unit: "g", quantity: 1000 });
    const before = await f.snapshot();
    await expect(f.send("meal.save", { ...mealFields, consumption: [{ product_id: product.id, quantity: 0.1 }] }, opened)).rejects.toMatchObject({ code: "version_conflict" });
    expect(await f.snapshot()).toEqual(before);
    const meal = await f.send("meal.save", { ...mealFields, consumption: [{ product_id: product.id, quantity: 100 }] });
    await f.send("meal.confirm", { id: meal.id });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(900);
  }, 30000);

  it("keeps an open edit valid across routine materialisation and the morning job", async () => {
    const owner = "lifepilot-owner", later = new Date("2026-10-04T23:30:00Z"); // Monday 08:30 in Tokyo.
    const send = (kind: string, payload: Record<string, unknown>, at: Date, expected_version?: number) =>
      service.execute(owner, { kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) }, at);
    const expense = await send("expense.save", expenseFields, now, (await service.snapshot(owner, now)).state.revision);
    await send("routine.add", { title: "ゴミ出し", kind: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], interval_days: 1, anchor_on: "2026-10-03" }, now);
    await send("settings.update", { timezone: "Asia/Tokyo", notification_settings: { enabled: true, send_time: "08:30", timezone: "Asia/Tokyo", channel: "local_preview", webhook_url: null } }, now, (await service.snapshot(owner, now)).state.revision);
    const opened = (await service.snapshot(owner, now)).state.revision;
    await runMorningJob(later, store);
    const afterJob = await store.read(owner);
    expect(afterJob.notification_deliveries).toHaveLength(1);
    expect(afterJob.tasks.some(t => t.routine_id && t.intended_on === "2026-10-05")).toBe(true);
    expect(afterJob.revision).toBeGreaterThan(opened);
    await send("expense.save", { ...expenseFields, id: expense.id, amount: 900 }, later, opened);
    expect((await store.read(owner)).lifestyle.expenses[0].amount).toBe(900);
  }, 30000);

  it("keeps unknown stock and nutrition distinct from zero and rejects future actuals", async () => {
    const f = fixture(); const p = await f.send("product.save", { ...productFields, quantity: null, expiry: null });
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await f.send("shopping.purchase", { id: s.id, date: "2026-10-03", amount: 0, category: "groceries", store: "" });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBeNull();
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] })).rejects.toMatchObject({ code: "unknown_stock" });
    await f.send("meal.save", { ...mealFields, status: "eaten" });
    expect((await f.snapshot()).state.lifestyle.meals[0].nutrition.kcal).toBeNull();
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", date: "2026-10-04" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("expense.save", { ...expenseFields, status: "paid", date: "2026-10-04" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("meal.save", { ...mealFields, nutrition: { kcal: 10, protein_g: null, vegetable_g: null, basis: "" } })).rejects.toMatchObject({ code: "invalid_input" });
  }, 30000);

  it("excludes planned expenses from totals and updates budgets, corrections and deletions", async () => {
    const f = fixture(); const obligation = await f.send("expense.save", { ...expenseFields, status: "planned" });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 0, food: 0, planned: 800 });
    const expense = await f.send("payment.record", { plan_id: obligation.id, amount: 800, actual: { ...expenseFields, kind: "expense", currency: "JPY", source: "synthetic", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "dining", amount: 800 }] } });
    await f.send("expense.save", { ...expenseFields, id: expense.id, status: "paid", amount: 900 });
    await f.send("expense.save", { ...expenseFields, status: "paid", category: "transport", amount: 300 });
    await f.send("expense.save", { ...expenseFields, status: "paid", date: "2026-09-30", amount: 200 });
    await f.send("budget.save", { month: "2026-10", total: 1000, food: 0 });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 1200, food: 900, planned: 0 });
    await f.send("payment.unmatch", { id: (await f.snapshot()).state.lifestyle.payment_matches![0].id });
    await f.send("payment.plan.cancel", { id: obligation.id });
    await f.send("expense.delete", { id: expense.id });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 300, food: 0 });
    expect((await f.snapshot()).state.lifestyle.budgets[0].food).toBe(0);
  }, 30000);

  it("preserves old database and hash-valid M0 exports, roundtrips new records and rejects tampered links", async () => {
    const f = fixture();
    await store.transact(f.owner, state => { delete (state as Partial<AppState>).lifestyle; delete state.lifestyle_revision; delete state.data_reset_revision; state.revision = 5; });
    expect((await f.snapshot()).state.lifestyle.meals).toEqual([]);
    expect((await store.read(f.owner)).lifestyle_revision).toBe(5);
    await expect(f.send("expense.save", expenseFields, 4)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.send("budget.save", { month: "2026-10", total: 1, food: null }, 4)).rejects.toMatchObject({ code: "version_conflict" });
    await f.send("budget.save", { month: "2026-10", total: 1, food: null }, 5);
    const old = await service.exportData(f.owner, now);
    delete (old.state as Partial<typeof old.state>).lifestyle;
    old.manifest.sha256 = digest(old.state);
    await expect(service.restore(randomUUID(), old, randomUUID(), 0, now)).resolves.toBeDefined();
    const p = await f.send("product.save", productFields);
    await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    await f.send("expense.save", { ...expenseFields, status: "paid" });
    const bundle = await service.exportData(f.owner, now), target = randomUUID();
    expect(bundle.state).not.toHaveProperty("lifestyle_revision");
    expect(bundle.state).not.toHaveProperty("data_reset_revision");
    // A portable marker, even if supplied by a hash-valid backup, cannot override local boundaries.
    const withMarkers = structuredClone(bundle);
    withMarkers.state.lifestyle_revision = 900;
    withMarkers.state.data_reset_revision = 900;
    withMarkers.manifest.sha256 = digest(withMarkers.state);
    const imported = await service.restore(target, withMarkers, randomUUID(), 0, now);
    const local = await service.snapshot(target, now);
    await expect(service.execute(target, { kind: "expense.save", payload: expenseFields, operation_key: randomUUID(), expected_version: 0 }, now)).rejects.toMatchObject({ code: "version_conflict" });
    expect(local.state.lifestyle_revision).toBe(imported.revision);
    expect(local.state.data_reset_revision).toBe(imported.revision);
    expect(local.state.lifestyle).toEqual(bundle.state.lifestyle);
    await service.execute(target, { kind: "expense.save", payload: expenseFields, operation_key: randomUUID(), expected_version: local.state.revision }, now);
    const bad = structuredClone(bundle); bad.state.lifestyle.meals[0].consumption[0].product_id = randomUUID(); bad.manifest.sha256 = digest(bad.state);
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    const badBalance = structuredClone(bundle); badBalance.state.lifestyle.products[0].quantity = 900; badBalance.manifest.sha256 = digest(badBalance.state);
    await expect(service.restore(randomUUID(), badBalance, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await f.send("meal.delete", { id: bundle.state.lifestyle.meals[0].id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.meals).toHaveLength(0);
  }, 30000);

  it("reopens ordinary completed and skipped tasks while preserving routine boundaries", async () => {
    const f = fixture();
    const t = await service.execute(f.owner, { kind: "task.add", operation_key: randomUUID(), payload: { title: "来週の申請", intended_on: "2026-10-10", deadline: { kind: "date", value: "2026-10-11" } } }, now);
    await f.send("task.complete", { id: t.id }, 1); await f.send("task.reopen", { id: t.id }, 2);
    expect((await f.snapshot()).state.tasks[0]).toMatchObject({ state: "unscheduled", completed_at: null, intended_on: "2026-10-10" });
    await f.send("task.skip", { id: t.id }, 3); await f.send("task.reopen", { id: t.id }, 4);
    expect((await f.snapshot()).state.tasks[0].state).toBe("unscheduled");
  }, 30000);

  it("protects subsequent stock observations and linked purchases during corrections", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    const m = await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 8 });
    await expect(f.send("meal.revert", { id: m.id })).rejects.toMatchObject({ code: "stock_dependency" });
    await f.send("meal.save", { ...mealFields, id: m.id, status: "eaten", title: "訂正", consumption: [{ product_id: p.id, quantity: 1 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(8);
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 2 });
    await f.send("shopping.purchase", { id: s.id, date: "2026-10-03", amount: 200, category: "groceries", store: "店" });
    const expense = (await f.snapshot()).state.lifestyle.expenses[0];
    await expect(f.send("expense.delete", { id: expense.id })).rejects.toMatchObject({ code: "purchase_link" });
    await f.send("shopping.add", { product_id: p.id, quantity: 3 });
    await expect(f.send("shopping.revert", { id: s.id })).rejects.toMatchObject({ code: "purchase_dependency" });
  }, 30000);

  it("reconciles tombstoned actuals on restore without resurrecting purchase or consumption effects", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 10 });
    const buy = { id: s.id, date: "2026-10-03", amount: 238, category: "groceries", store: "店" };
    await f.send("shopping.purchase", buy);
    const oldPurchase = await service.exportData(f.owner, now);
    await f.send("shopping.revert", { id: s.id });
    await service.restore(f.owner, oldPurchase, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(2);
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
    await f.send("shopping.purchase", buy);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    const repurchase = await service.exportData(f.owner, now);
    await service.restore(f.owner, repurchase, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    const m = await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    const oldMeal = await service.exportData(f.owner, now);
    await f.send("meal.delete", { id: m.id });
    await service.restore(f.owner, oldMeal, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    expect((await f.snapshot()).state.lifestyle.meals).toHaveLength(0);
  }, 30000);

  it("allows explicit correction after an observation while retaining its quantity and provenance", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    const m = await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 1, name: "卵（訂正）" });
    expect((await f.snapshot()).state.lifestyle.stock_events.filter(e => e.kind === "adjust")).toHaveLength(1);
    await f.send("product.save", { ...productFields, id: p.id, quantity: 1, observe_stock: true });
    await expect(f.send("meal.revert", { id: m.id })).rejects.toMatchObject({ code: "stock_dependency" });
    await f.send("meal.save", { ...mealFields, id: m.id, status: "eaten", preserve_observed_stock: true, consumption: [{ product_id: p.id, quantity: 2 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(1);
    let bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
    await f.send("meal.save", { ...mealFields, id: m.id, status: "eaten", preserve_observed_stock: true, consumption: [{ product_id: p.id, quantity: 3 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(1);
    await f.send("meal.delete", { id: m.id, preserve_observed_stock: true });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(1);
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await f.send("shopping.purchase", { id: s.id, date: "2026-10-03", amount: 100, category: "groceries", store: "店" });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 5, observe_stock: true });
    await f.send("shopping.revert", { id: s.id, preserve_observed_stock: true });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(5);
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
    bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
  }, 30000);

  it("rejects hash-valid backups whose actual quantities or movement provenance disagree", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    const original = await service.exportData(f.owner, now);
    for (const change of [
      (state: typeof original.state) => { state.lifestyle.meals[0].consumption[0].quantity = 100; },
      (state: typeof original.state) => { state.lifestyle.meals[0].status = "planned"; },
      (state: typeof original.state) => { state.lifestyle.stock_events[1].ref = randomUUID(); },
      (state: typeof original.state) => { state.lifestyle.stock_events[1].kind = "discard"; },
    ]) {
      const bad = structuredClone(original); change(bad.state); bad.manifest.sha256 = digest(bad.state);
      await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    }
  }, 30000);

  it("takes the purchase expiry for coarse empty stock and restores the prior expiry on revert unless edited later", async () => {
    const f = fixture(); const product = async () => (await f.snapshot()).state.lifestyle.products[0];
    const buy = (id: string | undefined, expiry?: string) => f.send("shopping.purchase", { id, date: "2026-10-03", amount: 100, category: "groceries", store: "店", ...(expiry ? { expiry } : {}) });
    const p = await f.send("product.save", { ...productFields, quantity: null, quantity_level: "none", expiry: "2026-09-30" });
    let s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await buy(s.id, "2026-10-20");
    expect(await product()).toMatchObject({ expiry: "2026-10-20", expiry_uncertain: false });
    expect((await f.snapshot()).state.lifestyle.stock_events.at(-1)).toMatchObject({ kind: "purchase", expiry_before: "2026-09-30", expiry_uncertain_before: false, expiry_after: "2026-10-20", expiry_uncertain_after: false });
    await f.send("shopping.revert", { id: s.id });
    // Reverting the immediately preceding purchase returns to the confirmed coarse level instead of "unknown".
    expect(await product()).toMatchObject({ quantity: null, quantity_level: "none", expiry: "2026-09-30", expiry_uncertain: false });
    expect((await f.snapshot()).state.lifestyle.stock_events.at(-1)).toMatchObject({ kind: "reverse", quantity_level: "none" });
    await expect(service.restore(randomUUID(), await service.exportData(f.owner, now), randomUUID(), 0, now)).resolves.toBeDefined();
    // Backups written before this rule recorded "unknown"; they stay valid and restore to the confirmed level.
    const legacy = await service.exportData(f.owner, now), legacyOwner = randomUUID();
    legacy.state.lifestyle.stock_events.at(-1)!.quantity_level = "unknown"; legacy.state.lifestyle.products[0].quantity_level = "unknown"; legacy.manifest.sha256 = digest(legacy.state);
    await service.restore(legacyOwner, legacy, randomUUID(), 0, now);
    expect((await service.snapshot(legacyOwner, now)).state.lifestyle.products[0]).toMatchObject({ quantity: null, quantity_level: "none" });
    // A purchase without a date marks uncertainty; revert restores the earlier certainty, also when preserving a later observation.
    await f.send("product.save", { ...productFields, id: p.id, quantity: null, quantity_level: "unknown", expiry: "2026-09-30" });
    await buy(s.id); expect(await product()).toMatchObject({ expiry: "2026-09-30", expiry_uncertain: true });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 3, expiry: "2026-09-30", expiry_uncertain: true });
    await f.send("shopping.revert", { id: s.id, preserve_observed_stock: true });
    expect(await product()).toMatchObject({ quantity: 3, expiry: "2026-09-30", expiry_uncertain: false });
    // A later manual expiry edit wins over the purchase snapshot.
    await buy(s.id, "2026-10-01"); expect(await product()).toMatchObject({ quantity: 4, expiry: "2026-09-30", expiry_uncertain: false });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 4, expiry: "2026-10-25" });
    await f.send("shopping.revert", { id: s.id });
    expect(await product()).toMatchObject({ quantity: 3, expiry: "2026-10-25", expiry_uncertain: false });
    // Legacy purchase events without snapshots revert stock but leave expiry untouched.
    await f.send("product.save", { ...productFields, id: p.id, quantity: 0, expiry: "2026-09-30" });
    await buy(s.id, "2026-10-20");
    await store.transact(f.owner, state => { const e = state.lifestyle.stock_events.at(-1)!; delete e.expiry_before; delete e.expiry_uncertain_before; delete e.expiry_after; delete e.expiry_uncertain_after; });
    await f.send("shopping.revert", { id: s.id });
    expect(await product()).toMatchObject({ quantity: 0, expiry: "2026-10-20", expiry_uncertain: false });
    // A later item still purchased with the same expiry pair keeps its dated stock when the earlier purchase is reverted.
    const tofu = await f.send("product.save", { ...productFields, name: "豆腐", quantity: 0, expiry: null }), tofuNow = async () => (await f.snapshot()).state.lifestyle.products.find(x => x.id === tofu.id);
    const first = await f.send("shopping.add", { product_id: tofu.id, quantity: 1 }); await buy(first.id, "2026-10-10");
    const second = await f.send("shopping.add", { product_id: tofu.id, quantity: 1 }); await buy(second.id, "2026-10-10");
    await f.send("shopping.revert", { id: first.id });
    expect(await tofuNow()).toMatchObject({ quantity: 1, expiry: "2026-10-10", expiry_uncertain: false });
    // Documented residual: restore is one step, so reverting the later purchase too leaves the earlier purchase's expiry (same or different date) on empty stock.
    await f.send("shopping.delete", { id: first.id }); await f.send("shopping.revert", { id: second.id });
    expect(await tofuNow()).toMatchObject({ quantity: 0, expiry: "2026-10-10", expiry_uncertain: false });
    // Restoring an older backup whose purchase was reverted since undoes that purchase's expiry with its stock.
    const rice = await f.send("product.save", { ...productFields, name: "米", quantity: 0, expiry: "2026-09-01" }), riceNow = async () => (await f.snapshot()).state.lifestyle.products.find(x => x.id === rice.id);
    const bag = await f.send("shopping.add", { product_id: rice.id, quantity: 1 }); await buy(bag.id, "2027-03-01");
    const purchased = await service.exportData(f.owner, now);
    await f.send("shopping.revert", { id: bag.id });
    await service.restore(f.owner, purchased, randomUUID(), (await f.snapshot()).state.revision, now);
    expect(await riceNow()).toMatchObject({ quantity: 0, expiry: "2026-09-01", expiry_uncertain: false });
    // A purchase already reverted in the backup keeps a later manual expiry that happens to equal its old expiry.
    await buy(bag.id, "2026-10-01"); await f.send("shopping.revert", { id: bag.id });
    await f.send("product.save", { ...productFields, id: rice.id, name: "米", quantity: 0, expiry: "2026-10-01" });
    const edited = await service.exportData(f.owner, now);
    await f.send("shopping.delete", { id: bag.id });
    await service.restore(f.owner, edited, randomUUID(), (await f.snapshot()).state.revision, now);
    expect(await riceNow()).toMatchObject({ quantity: 0, expiry: "2026-10-01", expiry_uncertain: false });
    // Two removed purchases: once the newer one stops at a manual edit, the older one does not roll back either.
    await f.send("product.save", { ...productFields, id: rice.id, name: "米", quantity: 0, expiry: "2026-09-01" });
    const older = await f.send("shopping.add", { product_id: rice.id, quantity: 1 }); await buy(older.id, "2026-10-10");
    const newer = await f.send("shopping.add", { product_id: rice.id, quantity: 1 }); await buy(newer.id, "2026-10-05");
    await f.send("product.save", { ...productFields, id: rice.id, name: "米", quantity: 2, expiry: "2026-10-10" });
    const twoPurchases = await service.exportData(f.owner, now);
    await f.send("shopping.revert", { id: newer.id }); await f.send("shopping.delete", { id: newer.id }); await f.send("shopping.revert", { id: older.id });
    await service.restore(f.owner, twoPurchases, randomUUID(), (await f.snapshot()).state.revision, now);
    expect(await riceNow()).toMatchObject({ expiry: "2026-10-10", expiry_uncertain: false });
    // Export and restore keep the snapshots; malformed or misplaced snapshots are invalid backups.
    s = await f.send("shopping.add", { product_id: (await f.send("product.save", { ...productFields, name: "牛乳", quantity: 0, expiry: null })).id, quantity: 2 });
    await buy(s.id, "2026-10-12");
    const bundle = await service.exportData(f.owner, now), target = randomUUID();
    expect(bundle.state.lifestyle.stock_events.at(-1)).toMatchObject({ expiry_before: null, expiry_uncertain_before: true, expiry_after: "2026-10-12", expiry_uncertain_after: false });
    await service.restore(target, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle.stock_events).toEqual(bundle.state.lifestyle.stock_events);
    for (const change of [
      (state: typeof bundle.state) => { (state.lifestyle.stock_events.at(-1) as unknown as Record<string, unknown>).expiry_after = "2026-13-40"; },
      (state: typeof bundle.state) => { (state.lifestyle.stock_events.at(-1) as unknown as Record<string, unknown>).expiry_uncertain_before = "yes"; },
      (state: typeof bundle.state) => { delete state.lifestyle.stock_events.at(-1)!.expiry_after; },
      (state: typeof bundle.state) => { Object.assign(state.lifestyle.stock_events[0], { expiry_before: null, expiry_uncertain_before: true, expiry_after: null, expiry_uncertain_after: true }); },
    ]) {
      const bad = structuredClone(bundle); change(bad.state); bad.manifest.sha256 = digest(bad.state);
      await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    }
  }, 30000);
});
