import { Lp2SettingsService } from "../../src/lp2/settings";
import { Lp2AiContextService } from "../../src/lp2/ai-context";
import { Lp2PurchaseReconciliationService } from "../../src/lp2/purchase-reconciliation";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2HouseholdConsumptionService } from "../../src/lp2/household-consumption";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2InventoryService } from '@/lp2/inventory';
import { Lp2HouseholdService } from "@/lp2/household";
import { Lp2HealthService } from "@/lp2/health";
import { Lp2ExerciseService } from "@/lp2/exercise";
import { Lp2WorkService } from "@/lp2/work";
import { Lp2LearningService } from "@/lp2/learning";
import { Lp2GoalService } from "@/lp2/goals";
import { Lp2ProcedureService } from "@/lp2/procedures";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2OwnedItemService } from "@/lp2/owned-items";
import { Lp2WardrobeService } from "@/lp2/wardrobe";
import { Lp2ProductService } from "@/lp2/products";
import { Lp2Service } from "@/lp2/service";
import { Lp2ActivityService } from "@/lp2/activity";
import { Lp2ScheduleService } from "@/lp2/schedule";
import { Lp2ContextService } from "@/lp2/contexts";
import { Lp2TaskService } from "@/lp2/tasks";
import { exportLp2, restoreLp2 } from "@/lp2/recovery";
import { createSession } from "@/platform/auth/session";
import type { Lp2Services } from "@/lp2/commands";
import type { RecordRef } from "@/lp2/types";
import type { CareDto, OwnedItemDto, WardrobePage, WearDto } from "@/contracts/lp2-wardrobe";
import type { ProductDto, ProductPage } from "@/contracts/lp2-products";
import { classify, commandOutcome } from "@/features/lp2/api";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as itemGet } from "@/app/api/lp2/owned-items/route";
import { GET as outfitGet } from "@/app/api/lp2/outfits/route";
import { GET as wearGet } from "@/app/api/lp2/wear/route";
import { GET as careGet } from "@/app/api/lp2/care/route";
import { GET as productGet } from "@/app/api/lp2/products/route";

const origin = "http://localhost:3000", owner = "lifepilot-owner", day = "2026-10-17", timezone = "Asia/Tokyo", key = () => randomUUID();
const config = { password: "synthetic-local", secret: "synthetic-wardrobe-http-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), ownedItems = new Lp2OwnedItemService(store), wardrobe = new Lp2WardrobeService(store), products = new Lp2ProductService(store), service = new Lp2Service(store), tasks = new Lp2TaskService(store), activities = new Lp2ActivityService(store);
const services: Lp2Services = { aiContext: new Lp2AiContextService(store), purchaseReconciliation: new Lp2PurchaseReconciliationService(store), ingestion: new Lp2IngestionService(store), settings: new Lp2SettingsService(store), householdConsumption: new Lp2HouseholdConsumptionService(store), food: new Lp2FoodService(store), finance: new Lp2FinanceService(store),products, inventory: new Lp2InventoryService(store), household: new Lp2HouseholdService(store), health: new Lp2HealthService(store), exercise: new Lp2ExerciseService(store), work: new Lp2WorkService(store), learning: new Lp2LearningService(store), goals: new Lp2GoalService(store), procedures: new Lp2ProcedureService(store), ownedItems, wardrobe, service, tasks, activities, schedules: new Lp2ScheduleService(store), contexts: new Lp2ContextService(store) };
const routes = [[itemGet, "owned-items"], [outfitGet, "outfits"], [wearGet, "wear"], [careGet, "care"], [productGet, "products"]] as const;
type Handler = (request: Request) => Promise<Response>;
type ItemView = Awaited<ReturnType<Lp2OwnedItemService["getOwnedItem"]>>;
type OutfitView = Awaited<ReturnType<Lp2WardrobeService["getOutfit"]>>;
type WearView = Awaited<ReturnType<Lp2WardrobeService["getWear"]>>;
type CareView = Awaited<ReturnType<Lp2WardrobeService["getCare"]>>;
type ItemResult = Awaited<ReturnType<Lp2OwnedItemService["createOwnedItem"]>>;
type OutfitResult = Awaited<ReturnType<Lp2WardrobeService["createOutfit"]>>;
type WearResult = Awaited<ReturnType<Lp2WardrobeService["createWear"]>>;
type CareResult = Awaited<ReturnType<Lp2WardrobeService["createCare"]>>;
const ref = ({ type, id, revision }: RecordRef): RecordRef => ({ type, id, revision });
const itemFields = (item: OwnedItemDto) => ({ name: item.name, note: item.note, item_kind: item.item_kind, possession: item.possession, disposed_on: item.disposed_on, acquired_on: item.acquired_on, location: item.location, purchase_line: item.purchase_proof ? ref(item.purchase_proof.line) : null, clothing: item.clothing, images: item.images, domains: item.domains });
const request = (kind: string, payload: object, from = origin) => new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify({ kind, payload }) });
async function command<T>(kind: string, payload: object): Promise<T> {
  const response = await POST(request(kind, payload));
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function query<T>(handler: Handler, path: string): Promise<T> {
  const response = await handler(new Request(`${origin}/api/lp2/${path}`));
  expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
const item = (id: string) => query<ItemView>(itemGet, `owned-items?id=${id}`);
const outfit = (id: string) => query<OutfitView>(outfitGet, `outfits?id=${id}`);
const wear = (id: string) => query<WearView>(wearGet, `wear?id=${id}`);
const care = (id: string) => query<CareView>(careGet, `care?id=${id}`);
const counts = (scope = owner) => store.read(scope, async tx => {
  const result: Record<string, number> = {};
  for (const table of ["records", "owned_items", "outfits", "wears", "wear_items", "care_records", "activities", "tasks", "transactions", "allocations", "stock_movements", "operations"]) result[table] = Number((await tx.query<{ n: string }>(`SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [scope])).rows[0].n);
  return result;
});
beforeAll(() => store.initialize(), 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config); context.runtime = { store, ...services };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("wardrobe authenticated HTTP stories against the actual typed store", () => {
  it("enforces auth, origin and owner isolation and rejects ambiguous queries without journal writes", async () => {
    const before = await counts(); context.cookie = undefined;
    for (const [get, path] of routes) expect((await get(new Request(`${origin}/api/lp2/${path}`))).status).toBe(401);
    expect((await POST(request("owned_item.create", { operation_key: key(), name: "非公開" }))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request("owned_item.create", { operation_key: key(), name: "外部" }, "https://foreign.example"))).status).toBe(403);
    expect((await POST(request("owned_item.create", { operation_key: key(), name: "偽装", owner_id: "foreign" }))).status).toBe(422);
    expect((await POST(new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ kind: "owned_item.create", payload: { operation_key: key(), name: "偽装" }, owner: "foreign" }) }))).status).toBe(422);
    for (const [get, path] of routes) for (const params of ["owner_id=foreign", "unexpected=1", "limit=1&limit=2", "limit=wrong", `id=${key()}&limit=2`]) expect((await get(new Request(`${origin}/api/lp2/${path}?${params}`))).status, path + params).toBe(422);
    expect((await careGet(new Request(`${origin}/api/lp2/care?undated=true&from=${day}`))).status).toBe(422);
    expect((await wearGet(new Request(`${origin}/api/lp2/wear?from=2026-02-30`))).status).toBe(422);
    expect(await counts()).toEqual(before);
    const foreign = await ownedItems.createOwnedItem("another-owner", { operation_key: key(), name: "別の人の服" });
    expect((await itemGet(new Request(`${origin}/api/lp2/owned-items?id=${foreign.owned_item_id}`))).status).toBe(404);
    const saved = await counts();
    expect((await POST(request("outfit.create", { operation_key: key(), name: "誤参照", items: foreign.refs, expected_revisions: foreign.refs }))).status).toBe(404);
    expect(await counts()).toEqual(saved);
  });

  it("creates existing clothing from its name without inventing dates, images, purchases or time", async () => {
    const before = await counts(), input = { operation_key: key(), name: "  白いシャツ  " };
    const made = await command<ItemResult>("owned_item.create", input);
    expect(await command<ItemResult>("owned_item.create", { ...input, name: "白いシャツ" })).toEqual(made);
    const view = await item(made.owned_item_id);
    expect(view.item).toMatchObject({ name: "白いシャツ", item_kind: "clothing", possession: "owned", acquired_on: null, disposed_on: null, purchase_proof: null, images: [], source_item_id: null, domains: ["wardrobe"], clothing: { category: null, colors: null, size: null, material: null, purpose: null, seasons: [] }, age: { as_of: null, acquired_age_days: null, purchase_age_days: null } });
    expect(view.item).not.toHaveProperty("amount"); expect(JSON.stringify(view)).not.toContain("owner_id");
    const after = await counts();
    for (const table of ["activities", "transactions", "stock_movements", "wears", "care_records", "tasks"]) expect(after[table]).toBe(before[table]);
    expect(after.operations - before.operations).toBe(1);
    expect((await POST(request("owned_item.create", { ...input, name: "別の服" }))).status).toBe(409);
  });

  it("keeps durable money canonical through physical items, Outfit, Wear and Care, then restores cancelled history", async () => {
    const purchase = await command<Awaited<ReturnType<Lp2Service["createPurchase"]>>>("purchase.create", { operation_key: key(), title: "上下セット", purchased_on: "2026-09-01", lines: [{ name: "服のセット", unit: "組", product_kind: "durable", quantity: 1, amount: 6000, domains: ["household"] }] });
    const line = purchase.refs.find(r => r.type === "purchase_line")!, transaction = purchase.refs.find(r => r.type === "transaction")!;
    const task = await command<Awaited<ReturnType<Lp2TaskService["createTask"]>>>("task.create", { operation_key: key(), title: "服を手入れする" });
    const activity = await command<Awaited<ReturnType<Lp2ActivityService["createActivity"]>>>("activity.create", { operation_key: key(), title: "手入れした時間", domains: ["household"], time: { kind: "duration", local_date: day, duration_minutes: 15 } });
    const taskBefore = await tasks.getTask(owner, task.task_id), activityBefore = await activities.getActivity(owner, activity.activity_id), moneyBefore = await service.getPurchase(owner, purchase.purchase_id), baseline = await counts();
    const a = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "上着", purchase_line: line, expected_revisions: [line] });
    const b = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "ズボン", purchase_line: line, expected_revisions: [line] });
    const av = await item(a.owned_item_id), bv = await item(b.owned_item_id), members = [ref(av.item), ref(bv.item)];
    expect(av.item.purchase_proof?.line.id).toBe(line.id); expect(bv.item.purchase_proof?.line.id).toBe(line.id);
    const o = await command<OutfitResult>("outfit.create", { operation_key: key(), name: "仕事着", items: members, expected_revisions: members });
    expect((await counts()).wears).toBe(baseline.wears);
    const ov = await outfit(o.outfit_id), wearInput = { operation_key: key(), worn_on: day, timezone, selection: { kind: "outfit", outfit: ref(ov.outfit), items: members }, expected_revisions: ov.refs };
    const w = await command<WearResult>("wear.create", wearInput);
    expect(await command<WearResult>("wear.create", wearInput)).toEqual(w);
    expect((await wear(w.wear_id)).wear.activity).toBeNull();
    const c = await command<CareResult>("care.create", { operation_key: key(), owned_item: members[0], kind: "repair", timezone, task: task.refs[0], activity: activity.refs[0], transaction, expected_revisions: [members[0], task.refs[0], activity.refs[0], transaction] });
    expect((await care(c.care_id)).care).toMatchObject({ performed_on: null, task: { id: task.task_id }, activity: { id: activity.activity_id }, transaction: { id: transaction.id } });
    await command<ItemResult>("owned_item.correct", { operation_key: key(), owned_item_id: a.owned_item_id, ...itemFields(av.item), name: "補修した上着", expected_revisions: av.refs });
    await command<OutfitResult>("outfit.correct", { operation_key: key(), outfit_id: o.outfit_id, name: "改名した組合せ", note: "", expected_revisions: (await outfit(o.outfit_id)).refs });
    const snapshot = await wear(w.wear_id);
    expect(snapshot.wear.items.find(row => row.owned_item_id === a.owned_item_id)).toMatchObject({ item_name: "上着", item_revision: 1, current: { name: "補修した上着", revision: 2 } });
    await command<WearResult>("wear.correct", { operation_key: key(), wear_id: w.wear_id, worn_on: "2026-10-16", timezone, note: "日付を訂正", activity: null, include_unavailable: false, selection: { action: "keep" }, expected_revisions: snapshot.refs });
    expect((await wear(w.wear_id)).wear.items).toEqual(snapshot.wear.items);
    const cv = await care(c.care_id);
    await command<CareResult>("care.correct", { operation_key: key(), care_id: c.care_id, owned_item: ref(cv.care.owned_item), kind: "repair", performed_on: day, timezone, note: "日付を確認", task: ref(cv.care.task!), activity: ref(cv.care.activity!), transaction: ref(cv.care.transaction!), include_unavailable: false, expected_revisions: cv.refs });
    const cancelCare = { operation_key: key(), care_id: c.care_id, expected_revisions: (await care(c.care_id)).refs };
    const cancelled = await command<CareResult>("care.cancel", cancelCare); expect(await command<CareResult>("care.cancel", cancelCare)).toEqual(cancelled);
    await command<WearResult>("wear.cancel", { operation_key: key(), wear_id: w.wear_id, expected_revisions: (await wear(w.wear_id)).refs });
    await command<OutfitResult>("outfit.cancel", { operation_key: key(), outfit_id: o.outfit_id, expected_revisions: (await outfit(o.outfit_id)).refs });
    await command<ItemResult>("owned_item.cancel", { operation_key: key(), owned_item_id: a.owned_item_id, expected_revisions: (await item(a.owned_item_id)).refs });
    expect(await tasks.getTask(owner, task.task_id)).toEqual(taskBefore); expect(await activities.getActivity(owner, activity.activity_id)).toEqual(activityBefore); expect(await service.getPurchase(owner, purchase.purchase_id)).toEqual(moneyBefore);
    const after = await counts(); for (const table of ["activities", "tasks", "transactions", "allocations", "stock_movements"]) expect(after[table]).toBe(baseline[table]);
    expect((await service.summary(owner)).total).toBe(6000);
    expect((await query<WardrobePage<WearDto>>(wearGet, "wear?status=cancelled")).items.some(row => row.id === w.wear_id)).toBe(true);
    expect((await query<WardrobePage<CareDto>>(careGet, `care?status=cancelled&from=${day}&to=${day}`)).items.some(row => row.id === c.care_id)).toBe(true);
    const finalWear = await wear(w.wear_id), finalCare = await care(c.care_id), bundle = await exportLp2(store, owner), target = key();
    await restoreLp2(store, target, bundle, owner);
    expect(await wardrobe.getWear(target, w.wear_id)).toEqual(finalWear); expect(await wardrobe.getCare(target, c.care_id)).toEqual(finalCare);
    expect(await wardrobe.createWear(target, wearInput)).toEqual(w);
    expect((await ownedItems.getOwnedItem(target, a.owned_item_id)).item).toMatchObject({ status: "cancelled", purchase_proof: { product: { product_kind: "durable" }, line: { id: line.id } } });
    const corrupt = structuredClone(bundle); corrupt.tables.wears.find(row => row.id === w.wear_id)!.activity_id = a.owned_item_id;
    const empty = key(); await expect(restoreLp2(store, empty, corrupt, owner)).rejects.toMatchObject({ status: 422 }); expect((await counts(empty)).records).toBe(0);
  }, 60000);

  it("rejects stale and incomplete decision sets before changing Wear snapshots, Outfit membership or the journal", async () => {
    const a = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "A" }), b = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "B" });
    const ar = ref((await item(a.owned_item_id)).item), br = ref((await item(b.owned_item_id)).item);
    const o = await command<OutfitResult>("outfit.create", { operation_key: key(), name: "確認する組合せ", items: [ar, br], expected_revisions: [ar, br] }), ov = await outfit(o.outfit_id);
    const before = await counts();
    expect((await POST(request("wear.create", { operation_key: key(), worn_on: day, timezone, selection: { kind: "outfit", outfit: ref(ov.outfit), items: [ar] }, expected_revisions: [ref(ov.outfit), ar] }))).status).toBe(409);
    expect((await POST(request("outfit.set_items", { operation_key: key(), outfit_id: o.outfit_id, items: [ar], expected_revisions: [ref(ov.outfit), ar] }))).status).toBe(409);
    expect(await counts()).toEqual(before); expect((await outfit(o.outfit_id)).outfit.items).toHaveLength(2);
    await command<OutfitResult>("outfit.set_items", { operation_key: key(), outfit_id: o.outfit_id, items: [ar], expected_revisions: ov.refs });
    const av = await item(a.owned_item_id);
    await command<ItemResult>("owned_item.correct", { operation_key: key(), owned_item_id: a.owned_item_id, ...itemFields(av.item), note: "明示的な訂正", expected_revisions: av.refs });
    const saved = await counts();
    expect((await POST(request("wear.create", { operation_key: key(), worn_on: day, timezone, selection: { kind: "items", items: [ar] }, expected_revisions: [ar] }))).status).toBe(409);
    expect((await POST(request("care.create", { operation_key: key(), owned_item: ar, kind: "wash", timezone, expected_revisions: [ar] }))).status).toBe(409);
    expect(await counts()).toEqual(saved);
  });

  it("settles real wardrobe selection and acquisition refusals without converting them to unknown outcomes", async () => {
    const refusal = async (kind: string, payload: object, code: string) => {
      const before = (await exportLp2(store, owner)).tables;
      const response = await POST(request(kind, payload)), body = await response.json();
      expect(response.status).toBe(409); expect(body).toMatchObject({ code });
      expect(commandOutcome(classify(response.status, body))).toMatchObject({ kind: "rejected", status: 409, code });
      expect((await exportLp2(store, owner)).tables).toEqual(before);
    };
    const a = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "選択A" }), b = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "選択B" });
    let av = await item(a.owned_item_id); const br = ref((await item(b.owned_item_id)).item);
    const o = await command<OutfitResult>("outfit.create", { operation_key: key(), name: "現在の組合せ", items: [ref(av.item), br], expected_revisions: [ref(av.item), br] }), ov = await outfit(o.outfit_id);
    await refusal("owned_item.correct", { operation_key: key(), owned_item_id: av.item.id, ...itemFields(av.item), item_kind: "durable", clothing: null, expected_revisions: av.refs }, "active_outfit_item");
    await refusal("wear.create", { operation_key: key(), worn_on: day, timezone, selection: { kind: "outfit", outfit: ref(ov.outfit), items: [ref(av.item)] }, expected_revisions: [ref(ov.outfit), ref(av.item)] }, "outfit_selection_conflict");
    await command<ItemResult>("owned_item.correct", { operation_key: key(), owned_item_id: av.item.id, ...itemFields(av.item), possession: "lent", expected_revisions: av.refs });
    av = await item(a.owned_item_id);
    await refusal("wear.create", { operation_key: key(), worn_on: day, timezone, selection: { kind: "items", items: [ref(av.item)] }, expected_revisions: [ref(av.item)] }, "unavailable_item");
    const bv = await item(b.owned_item_id); await command<ItemResult>("owned_item.cancel", { operation_key: key(), owned_item_id: b.owned_item_id, expected_revisions: bv.refs });
    const cancelled = ref((await item(b.owned_item_id)).item);
    await refusal("care.create", { operation_key: key(), owned_item: cancelled, kind: "wash", timezone, expected_revisions: [cancelled] }, "wardrobe_conflict");
    const purchase = await command<Awaited<ReturnType<Lp2Service["createPurchase"]>>>("purchase.create", { operation_key: key(), title: "消耗品", purchased_on: day, lines: [{ name: "洗剤", product_kind: "material", unit: "本", quantity: 1, amount: 300, domains: [] }] });
    const line = purchase.refs.find(value => value.type === "purchase_line")!;
    await refusal("owned_item.create", { operation_key: key(), name: "誤った取得元", purchase_line: line, expected_revisions: [line] }, "invalid_acquisition_proof");
  }, 60000);

  it("settles a proof-protecting purchase correction refusal without changing the item, purchase or journal", async () => {
    const lines = [{ name: "取得元付きのコート", product_kind: "durable", unit: "点", quantity: 1, amount: 6000, domains: ["wardrobe"] }];
    const purchase = await command<Awaited<ReturnType<Lp2Service["createPurchase"]>>>("purchase.create", { operation_key: key(), title: "購入", purchased_on: day, lines });
    const line = purchase.refs.find(value => value.type === "purchase_line")!;
    const created = await command<ItemResult>("owned_item.create", { operation_key: key(), name: "コート", purchase_line: line, expected_revisions: [line] });
    const proof = await item(created.owned_item_id), before = (await exportLp2(store, owner)).tables;
    const linked = await query<WardrobePage<OwnedItemDto>>(itemGet, `owned-items?purchase_line_id=${line.id}`);
    expect(linked.items.map(row => row.id)).toEqual([created.owned_item_id]);
    const payload = { operation_key: key(), purchase_id: purchase.purchase_id, title: "訂正した購入", purchased_on: "2026-10-01", lines, expected_revisions: (await service.getPurchase(owner, purchase.purchase_id)).refs };
    const response = await POST(request("purchase.correct", payload));
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ code: "acquisition_proof_conflict" });
    expect((await exportLp2(store, owner)).tables).toEqual(before); expect(await item(created.owned_item_id)).toEqual(proof);
    await command<ItemResult>("owned_item.correct", { operation_key: key(), owned_item_id: created.owned_item_id, ...itemFields(proof.item), purchase_line: null, expected_revisions: proof.refs });
    const corrected = await command<Awaited<ReturnType<Lp2Service["correctPurchase"]>>>("purchase.correct", payload);
    expect(corrected.purchase_id).toBe(purchase.purchase_id);
    expect((await service.getPurchase(owner, purchase.purchase_id)).purchase.purchased_on).toBe("2026-10-01");
  });
  it("paginates the canonical durable Product catalog read-only and refuses changed cursor conditions", async () => {
    const prefix = `catalog-${key()}`;
    const p = await command<Awaited<ReturnType<Lp2Service["createPurchase"]>>>("purchase.create", { operation_key: key(), title: "カタログ確認", purchased_on: null, lines: [0, 1, 2].map(n => ({ name: `${prefix}-${n}`, unit: "個", product_kind: "durable", quantity: 1, amount: 0, domains: [] })) });
    const before = await counts();
    const first = await query<ProductPage>(productGet, `products?kind=durable&q=${prefix}&limit=1`);
    expect(first).toMatchObject({ total: 3, has_more: true }); expect(first.items).toHaveLength(1);
    const second = await query<ProductPage>(productGet, `products?kind=durable&q=${prefix}&limit=1&cursor=${first.next_cursor}`);
    const third = await query<ProductPage>(productGet, `products?kind=durable&q=${prefix}&limit=1&cursor=${second.next_cursor}`);
    expect(third).toMatchObject({ total: 3, has_more: false });
    expect(new Set([...first.items, ...second.items, ...third.items].map(row => row.id))).toEqual(new Set(p.refs.filter(r => r.type === "product").map(r => r.id)));
    const detail = await query<ProductDto>(productGet, `products?id=${first.items[0].id}`); expect(detail.ref).toEqual(first.items[0].ref);
    expect((await productGet(new Request(`${origin}/api/lp2/products?kind=material&q=${prefix}&limit=1&cursor=${first.next_cursor}`))).status).toBe(422);
    expect(await counts()).toEqual(before);
  });
});
