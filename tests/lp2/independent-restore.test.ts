import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoodContent } from "../../src/contracts/lp2-food";
import type { IngestionCandidate } from "../../src/contracts/lp2-ingestion";
import { defaultSettings } from "../../src/contracts/lp2-settings";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { Lp2HealthService } from "../../src/lp2/health";
import { Lp2LearningService } from "../../src/lp2/learning";
import { Lp2OwnedItemService } from "../../src/lp2/owned-items";
import { Lp2WardrobeService } from "../../src/lp2/wardrobe";
import { Lp2WorkService } from "../../src/lp2/work";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { Lp2HouseholdConsumptionService } from "../../src/lp2/household-consumption";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductLifecycleService } from "../../src/lp2/product-lifecycle";
import { Lp2ProductService } from "../../src/lp2/products";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2PurchaseReconciliationService } from "../../src/lp2/purchase-reconciliation";
import { exportLp2, restoreLp2, type Lp2Export } from "../../src/lp2/recovery";
import { Lp2Service } from "../../src/lp2/service";
import { Lp2SettingsService } from "../../src/lp2/settings";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";

const key = () => randomUUID(), date = "2026-10-20", before = { kind: "before_first" as const };
/**
 * One owner with every family added by the remaining delivery, exported and restored into an independent empty database
 * (a separate PostgreSQL database when configured, else a separate embedded instance). IDs, relationships, operations and
 * immutable histories are identical; only permissions and automation restore stopped. A non-empty target is refused.
 */
describe("independent fresh-database restoration of all seven domains and new families", () => {
  const sourceUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL, targetUrl = process.env.LIFEPILOT_LP2_RESTORE_DATABASE_URL;
  const actual = !!sourceUrl && !!targetUrl;
  let source: Lp2Store, target: Lp2Store;
  beforeAll(async () => {
    source = actual ? new PgLp2Store(new Pool({ connectionString: sourceUrl, max: 5 })) : new EmbeddedLp2Store();
    target = actual ? new PgLp2Store(new Pool({ connectionString: targetUrl, max: 5 })) : new EmbeddedLp2Store();
    await source.initialize(); await target.initialize();
  }, 180000);
  afterAll(async () => { await source?.close(); await target?.close(); });

  it(`restores every family with identical IDs, links and operations (${actual ? "separate PostgreSQL databases" : "separate embedded instances"})`, async () => {
    const owner = key(), products = new Lp2ProductService(source), inventory = new Lp2InventoryService(source), purchases = new Lp2Service(source), food = new Lp2FoodService(source), finance = new Lp2FinanceService(source);
    const observe = async (product: string, quantity: number) => { const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: product, value: { kind: "exact", quantity } }); return inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: product, covers_all_recorded_actuals: true, value: { kind: "exact", quantity }, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement }); };
    const record = async (content: FoodContent) => food.record(owner, { ...content, operation_key: key(), expected_revisions: (await food.preview(owner, content)).refs });
    // Food: recipe, plan, cooking 3, intake 1.
    const material = (await products.createProduct(owner, { operation_key: key(), name: "米", unit: "合", product_kind: "material", domains: ["food"] })).product_id;
    const meal = (await products.createProduct(owner, { operation_key: key(), name: "ご飯", unit: "食", product_kind: "prepared", domains: ["food"] })).product_id;
    const recipe = await record({ kind: "recipe", title: "ご飯", occurred_on: null, ingredients: [{ product_id: material, quantity: 2, position: before }], outputs: [{ product_id: meal, quantity: 3, position: before }] });
    const plan = await record({ kind: "plan", title: "夕食", occurred_on: date, recipe_id: recipe.entry_id, recipe_revision: 1, ingredients: [{ product_id: material, quantity: 2, position: before }], outputs: [{ product_id: meal, quantity: 3, position: before }] });
    const cooked = await record({ kind: "cooking", title: "ご飯", occurred_on: date, plan_id: plan.entry_id, recipe_id: recipe.entry_id, recipe_revision: 1, ingredients: [{ product_id: material, quantity: 2, position: before }], outputs: [{ product_id: meal, quantity: 3, position: before }] });
    await record({ kind: "intake", title: "夕食", occurred_on: date, items: [{ kind: "stock", product_id: meal, quantity: 1, position: before, cooking_id: cooked.entry_id }] });
    // #92: a cooking and an intake holding their time in one Activity, on a far-future synthetic day.
    const timedOn = "2093-05-14", timed = { action: "create" as const, value: { title: "作り置き", time: { kind: "duration", local_date: timedOn, duration_minutes: 30 }, domains: [] } };
    const timedCooking: FoodContent = { kind: "cooking", title: "作り置き", occurred_on: timedOn, outputs: [{ product_id: meal, quantity: 2, position: before }] };
    const timedCooked = await food.record(owner, { ...timedCooking, activity: timed, operation_key: key(), expected_revisions: (await food.preview(owner, { ...timedCooking, activity: timed })).refs });
    const timedIntake: FoodContent = { kind: "intake", title: "作り置きを食べる", occurred_on: timedOn, items: [{ kind: "stock", product_id: meal, quantity: 1, position: before, cooking_id: timedCooked.entry_id }] };
    const attach = { action: "existing" as const, activity: { type: "activity", id: timedCooked.activity_id!, revision: 1 } };
    const timedEaten = await food.record(owner, { ...timedIntake, activity: attach, operation_key: key(), expected_revisions: (await food.preview(owner, { ...timedIntake, activity: attach })).refs });
    // Household actual consumption.
    const household = new Lp2HouseholdService(source), consumption = new Lp2HouseholdConsumptionService(source);
    const chore = await household.createChore(owner, { operation_key: key(), name: "掃除" }), soap = await products.createProduct(owner, { operation_key: key(), name: "洗剤", unit: "ml", product_kind: "material", domains: ["household"] });
    const soapRef = (await inventory.getInventory(owner, soap.product_id)).product.ref as RecordRef & { type: "product" };
    const chores = { chore_id: chore.chore_id, completed_on: date, target: { kind: "ad_hoc" as const, task: { title: "掃除" } }, activity: { action: "create" as const, value: { title: "掃除した", time: { kind: "duration", local_date: date, duration_minutes: 20 }, domains: [] } }, products: [soapRef], consumptions: [{ product_id: soap.product_id, quantity: 2, position: { kind: "unresolved" as const } }] };
    await consumption.record(owner, { ...chores, operation_key: key(), expected_revisions: (await consumption.preview(owner, chores)).refs });
    // Observed, refunded purchase reconciled.
    const bought = await purchases.createPurchase(owner, { operation_key: key(), title: "スーパー", purchased_on: date, lines: [{ name: "卵", unit: "個", product_kind: "material", quantity: 10, amount: 300, domains: ["food"] }] });
    let facts = await purchases.getPurchase(owner, bought.purchase_id); await observe(facts.lines[0].product_id, 10);
    await purchases.refund(owner, { operation_key: key(), transaction_id: bought.transaction_id, amount: 50, allocations: [{ allocation_id: facts.allocations[0].id, amount: 50 }], expected_revisions: facts.refs });
    facts = await purchases.getPurchase(owner, bought.purchase_id);
    const recon = new Lp2PurchaseReconciliationService(source), content = { action: "correct" as const, purchase_id: bought.purchase_id, basis_refs: facts.refs, title: "スーパー", purchased_on: date, removed_line_ids: [], lines: [{ product_id: facts.lines[0].product_id, replaces_line_id: facts.lines[0].id, quantity: 12, amount: 360, domains: ["food" as const], stock_effect: "receive" as const }] };
    const rp = await recon.preview(owner, content); await recon.reconcile(owner, { operation_key: key(), content, expected_revisions: rp.refs, impact_acknowledgement: rp.acknowledgement });
    // Finance: account, posting, income with allocation, budget, contract, bill and match.
    const account = await finance.saveAccount(owner, { operation_key: key(), name: "口座", initial_amount: 10000, initial_on: "2026-10-01", expected_revisions: [] });
    const postRefs = await source.read(owner, tx => finance.postRefsInTransaction(tx, owner, bought.transaction_id, [account.id]));
    await finance.postTransaction(owner, { operation_key: key(), transaction_id: bought.transaction_id, postings: [{ account_id: account.id, direction: "out", amount: 300, paid_on: date }], expected_revisions: postRefs });
    await finance.createTransaction(owner, { operation_key: key(), kind: "income", title: "給与", occurred_on: date, amount: 1000, postings: [{ account_id: account.id, direction: "in", amount: 1000, paid_on: date }], allocations: [{ domain: "work", category: "給与", amount: 1000 }], expected_revisions: (await finance.query(owner, { kind: "accounts", id: account.id })).refs });
    await finance.saveBudget(owner, { operation_key: key(), title: "食費", from: "2026-10-01", to: "2026-10-31", amount: 30000, category: null, domain: "food", expected_revisions: [] });
    const contract = await finance.saveContract(owner, { operation_key: key(), title: "電気", state: "active", expected_revisions: [] });
    const bill = await finance.saveBill(owner, { operation_key: key(), title: "電気10月", contract_id: contract.id, amount: 200, due_on: "2026-10-31", state: "open", expected_revisions: (await finance.query(owner, { kind: "contracts", id: contract.id })).refs });
    // As the editor does: the bill's own refs without its contract, plus the chosen expense's refs.
    const matchRefs = [...(await finance.query(owner, { kind: "bills", id: bill.id })).refs.filter(r => r.type !== "finance_contract"), ...(await finance.query(owner, { kind: "transactions", id: bought.transaction_id })).refs];
    await finance.matchBill(owner, { operation_key: key(), bill_id: bill.id, transaction_id: bought.transaction_id, amount: 200, expected_revisions: [...new Map(matchRefs.map(r => [r.id, r])).values()] });
    // Product lifecycle merge.
    const lifecycle = new Lp2ProductLifecycleService(source), alias = (await products.createProduct(owner, { operation_key: key(), name: "こめ", unit: "合", product_kind: "material", domains: ["food"] })).product_id;
    const merge = { action: "merge" as const, source_id: alias, target_id: material }, mp = await lifecycle.preview(owner, merge);
    await lifecycle.apply(owner, { operation_key: key(), content: merge, expected_revisions: mp.refs, impact_acknowledgement: mp.acknowledgement });
    // Ingestion: confirmed receipt, rule, automatic event with evidence, changed version linked.
    const ingestion = new Lp2IngestionService(source), connection = (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "合成", method: "synthetic", authorized: true, auto_apply: true, external_send: false })).id;
    const milk = (await products.createProduct(owner, { operation_key: key(), name: "牛乳", unit: "本", product_kind: "material", domains: ["food"] })).product_id;
    const candidate = (day: string, amount: number): IngestionCandidate => ({ kind: "purchase", content: { title: "牛乳", purchased_on: day, lines: [{ product_id: milk, name: "牛乳", unit: "本", product_kind: "material", quantity: 1, amount, domains: ["food"], stock_effect: "none" }] } });
    const receive = (external: string, revision: string, c: IngestionCandidate) => ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: connection, external_id: external, source_revision: revision, raw_text: `${external}/${revision}`, observed_on: date, candidate: c });
    const first = await receive("m1", "1", candidate("2026-10-20", 200)), fp = await ingestion.preview(owner, { source_item_id: first.id });
    await ingestion.apply(owner, { operation_key: key(), source_item_id: first.id, expected_revisions: fp.refs, preview_digest: fp.digest, acknowledge_similar: false });
    const settingsService = new Lp2SettingsService(source);
    await ingestion.saveRule(owner, { operation_key: key(), expected_revisions: [], connection_id: connection, product_ids: [milk], max_amount: 300, max_quantity: 2, valid_from: "2026-10-01", valid_to: "2026-10-31", enabled: true });
    expect((await receive("m2", "1", candidate("2026-10-21", 210))).state).toBe("applied");
    const changed = await receive("m1", "2", candidate("2026-10-20", 220)), cp = await ingestion.preview(owner, { source_item_id: changed.id });
    await ingestion.link(owner, { operation_key: key(), source_item_id: changed.id, expected_revisions: cp.refs, preview_digest: cp.digest });
    // Settings with external AI permission granted before export.
    const settingsInput = { operation_key: key(), expected_revision: 0, config: { ...defaultSettings(), pinned_domains: ["food" as const], search_work: false, external_ai_health: true, external_ai_work: true } };
    const savedSettings = await settingsService.save(owner, settingsInput);

    // Existing specialist facts must travel in the same bundle as the remaining delivery.
    const activities = new Lp2ActivityService(source), health = new Lp2HealthService(source), exercise = new Lp2ExerciseService(source);
    const work = new Lp2WorkService(source), learning = new Lp2LearningService(source), owned = new Lp2OwnedItemService(source), wardrobe = new Lp2WardrobeService(source);
    const sleep = await health.createSleep(owner, { operation_key: key(), sleep_date: date, timezone: "Asia/Tokyo", sleep_minutes: 420, quality: null, note: "復元する睡眠", bed: null });
    const movement = await exercise.createSession(owner, { operation_key: key(), title: "散歩", items: [{ name: "歩く", sets: null, reps: null, distance_m: "1000.000", load_kg: null }], time: { kind: "duration", local_date: date, duration_minutes: 20 }, domains: ["exercise"] });
    const worked = await work.record(owner, { operation_key: key(), project: null, task: null, content: "復元する仕事", result_note: null, activity: { title: "仕事", domains: [], time: { kind: "duration", local_date: date, duration_minutes: 30 } } });
    const materialBook = await learning.createMaterial(owner, { operation_key: key(), title: "復元する教材", url: null, note: null, unit_kind: "page", unit_label: null, total_quantity: 100, purchases: [] });
    const learned = await learning.record(owner, { operation_key: key(), material: materialBook.refs[0], context: null, task: null, goal: null, content: "教材の第2章", understanding_note: null, progress_value: 12, activity: { title: "学習", domains: [], time: { kind: "duration", local_date: date, duration_minutes: 45 } } });
    const jacket = await owned.createOwnedItem(owner, { operation_key: key(), name: "復元する上着" });
    const jacketRef = (await owned.getOwnedItem(owner, jacket.owned_item_id)).refs[0];
    const worn = await wardrobe.createWear(owner, { operation_key: key(), worn_on: date, timezone: "Asia/Tokyo", selection: { kind: "items", items: [jacketRef] }, expected_revisions: [jacketRef] });

    // #97: a background work schedule travels with its occupancy and still reserves no time after restore.
    const plans = new Lp2ScheduleService(source);
    const backdrop = await plans.createSchedule(owner, { operation_key: key(), title: "勤務", time: { kind: "interval", start: `${date}T09:00:00+09:00`, end: `${date}T18:00:00+09:00`, timezone: "Asia/Tokyo" }, domains: ["work"], occupancy: "background" });
    const bundle = await exportLp2(source, owner);
    expect(bundle.tables.schedules.find(row => row.id === backdrop.schedule_id)?.occupancy).toBe("background");
    for (const table of ["sleep_observations", "exercise_entries", "wears", "work_sessions", "learning_sessions", "learning_materials"] as const) expect(bundle.tables[table].length, table).toBeGreaterThan(0);
    for (const table of ["food_versions", "household_consumptions", "purchase_line_replacements", "account_postings", "bill_matches", "transaction_domain_allocations", "product_lifecycle", "product_lifecycle_history", "ingestion_effects", "ingestion_rule_applications", "ingestion_links", "source_rules", "owner_settings"] as const) expect(bundle.tables[table].length, table).toBeGreaterThan(0);
    await restoreLp2(target, owner, bundle, owner);
    const copy = await exportLp2(target, owner);
    const stopped = (b: Lp2Export) => ({ ...b.tables,
      source_connections: b.tables.source_connections.map(c => ({ ...c, authorized: false, auto_apply: false, external_send: false })),
      source_rules: b.tables.source_rules.map(r => ({ ...r, enabled: false })),
      owner_settings: b.tables.owner_settings.map(s => ({ ...s, config: { ...s.config, external_ai_health: false, external_ai_work: false } })) });
    expect(copy.tables).toEqual(stopped(bundle));
    expect(copy.tables.operations.map(o => o.operation_key)).toEqual(bundle.tables.operations.map(o => o.operation_key));
    expect(copy.tables.source_connections.every(c => !c.authorized && !c.auto_apply && !c.external_send)).toBe(true);
    expect(copy.tables.source_rules.every(r => !r.enabled)).toBe(true);
    expect(copy.tables.owner_settings[0].config).toMatchObject({ pinned_domains: ["food"], search_work: false, external_ai_health: false, external_ai_work: false });
    // The journal restored with its results: the same operation replays its stored answer instead of writing again.
    expect(await new Lp2SettingsService(target).save(owner, settingsInput)).toEqual(savedSettings);
    expect(await new Lp2InventoryService(target).getInventory(owner, material)).toEqual(await inventory.getInventory(owner, material));
    expect(await new Lp2HealthService(target).getSleep(owner, sleep.sleep_id)).toEqual(await health.getSleep(owner, sleep.sleep_id));
    expect(await new Lp2ExerciseService(target).getEntry(owner, movement.entry_id)).toEqual(await exercise.getEntry(owner, movement.entry_id));
    expect(await new Lp2WorkService(target).getWork(owner, worked.work_id)).toEqual(await work.getWork(owner, worked.work_id));
    expect(await new Lp2LearningService(target).getLearning(owner, learned.learning_id)).toEqual(await learning.getLearning(owner, learned.learning_id));
    expect(await new Lp2WardrobeService(target).getWear(owner, worn.wear_id)).toEqual(await wardrobe.getWear(owner, worn.wear_id));
    expect(await new Lp2FoodService(target).get(owner, cooked.entry_id)).toEqual(await food.get(owner, cooked.entry_id));
    for (const id of [timedCooked.entry_id, timedEaten.entry_id]) expect(await new Lp2FoodService(target).get(owner, id)).toEqual(await food.get(owner, id));
    expect((await food.get(owner, timedEaten.entry_id)).activity?.ref.id).toBe(timedCooked.activity_id);
    const timedView = await activities.getActivity(owner, timedCooked.activity_id!);
    expect(timedView.foods.map(f => f.id).sort()).toEqual([timedCooked.entry_id, timedEaten.entry_id].sort());
    expect(await new Lp2ActivityService(target).getActivity(owner, timedCooked.activity_id!)).toEqual(timedView);
    expect(await new Lp2HouseholdService(target).getChore(owner, chore.chore_id, date)).toEqual(await household.getChore(owner, chore.chore_id, date));
    const period = { from: date, to: date, tz: "Asia/Tokyo" };
    expect(await new Lp2ActivityService(target).timeSummary(owner, period)).toEqual(await activities.timeSummary(owner, period));
    expect(await new Lp2ScheduleService(target).getSchedule(owner, backdrop.schedule_id)).toEqual(await plans.getSchedule(owner, backdrop.schedule_id));
    expect((await new Lp2ActivityService(target).timeSummary(owner, period)).plan.excluded.background).toBe(1);
    await expect(restoreLp2(target, owner, bundle, owner)).rejects.toMatchObject({ code: "restore_target_not_empty" });
  }, 300000);
});
