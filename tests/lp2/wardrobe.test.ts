import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OwnedItemDto } from "../../src/contracts/lp2-wardrobe";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { registerRecord } from "../../src/lp2/kernel";
import { Lp2OwnedItemService } from "../../src/lp2/owned-items";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";
import { Lp2WardrobeService } from "../../src/lp2/wardrobe";
import { validateWardrobeRecovery } from "../../src/lp2/wardrobe-schema";

const key = () => randomUUID(), day = "2026-10-17", zone = "Asia/Tokyo";
const ref = (row: RecordRef) => ({ type: row.type, id: row.id, revision: row.revision });
const fields = (item: OwnedItemDto) => ({ name: item.name, note: item.note, item_kind: item.item_kind, possession: item.possession, disposed_on: item.disposed_on, acquired_on: item.acquired_on, location: item.location, purchase_line: item.purchase_proof ? ref(item.purchase_proof.line) : null, clothing: item.clothing, images: item.images, domains: item.domains });
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, owned: Lp2OwnedItemService, wardrobe: Lp2WardrobeService;
    beforeAll(async () => { store = factory(); await store.initialize(); owned = new Lp2OwnedItemService(store); wardrobe = new Lp2WardrobeService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const make = (owner: string, name = "白いシャツ") => owned.createOwnedItem(owner, { operation_key: key(), name });
    const itemRef = async (owner: string, id: string) => ref((await owned.getOwnedItem(owner, id)).item);
    const editItem = async (owner: string, id: string, changes: object = {}) => { const view = await owned.getOwnedItem(owner, id); return owned.correctOwnedItem(owner, { operation_key: key(), owned_item_id: id, ...fields(view.item), ...changes, expected_revisions: view.refs }); };
    const count = (owner: string, table: string) => store.read(owner, async tx => Number((await tx.query<{ count: string }>(`SELECT count(*) FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].count));
    const createWear = async (owner: string, id: string, extra: object = {}) => { const item = await itemRef(owner, id); return wardrobe.createWear(owner, { operation_key: key(), worn_on: day, timezone: zone, selection: { kind: "items", items: [item] }, expected_revisions: [item], ...extra }); };

    it("registers name-only existing clothing, source-free unknown attributes and immutable replay", async () => {
      const owner = key(), input = { operation_key: key(), name: "  白いシャツ  " }, created = await owned.createOwnedItem(owner, input);
      expect(await owned.createOwnedItem(owner, input)).toEqual(created);
      expect(await owned.createOwnedItem(owner, { ...input, name: "白いシャツ" })).toEqual(created);
      await expect(owned.createOwnedItem(owner, { ...input, name: "別の服" })).rejects.toMatchObject({ code: "operation_conflict" });
      const view = await owned.getOwnedItem(owner, created.owned_item_id);
      expect(view.item).toMatchObject({ name: "白いシャツ", item_kind: "clothing", possession: "owned", acquired_on: null, disposed_on: null, location: null, purchase_proof: null, images: [], domains: ["wardrobe"], clothing: { category: null, colors: null, size: null, material: null, purpose: null, seasons: [] }, age: { as_of: null, acquired_age_days: null, purchase_age_days: null } });
      for (const table of ["activities", "transactions", "stock_movements", "wears"]) expect(await count(owner, table)).toBe(0);
    });

    it("rejects invalid full replacements, dates, owner injection, typed refs and images atomically", async () => {
      const owner = key(), item = await make(owner), before = await count(owner, "operations"), view = await owned.getOwnedItem(owner, item.owned_item_id);
      for (const bad of [{ operation_key: key(), name: "X", owner_id: "foreign" }, { operation_key: key(), name: "X", acquired_on: "2026-02-30" }, { operation_key: key(), name: "X", possession: "owned", disposed_on: day }, { operation_key: key(), name: "X", images: ["file:///tmp/x"] }, { operation_key: key(), name: "X", images: Array(11).fill("https://example.com/x") }, { operation_key: key(), name: "X", item_kind: "other", clothing: view.item.clothing }, { operation_key: key(), name: "X", purchase_line: { ...ref(view.item), type: "product" } }]) await expect(owned.createOwnedItem(owner, bad)).rejects.toMatchObject({ status: 422 });
      const replacement = { operation_key: key(), owned_item_id: item.owned_item_id, ...fields(view.item), expected_revisions: view.refs };
      for (const field of ["note", "clothing", "images", "acquired_on", "disposed_on", "purchase_line", "location", "domains"]) { const bad = { ...replacement } as Record<string, unknown>; delete bad[field]; await expect(owned.correctOwnedItem(owner, bad)).rejects.toMatchObject({ code: "invalid_input" }); }
      expect(await count(owner, "operations")).toBe(before);
      for (const url of ["HTTPS://example.com/photo.jpg", " https://example.com/photo.jpg", "https://example.com/photo.jpg "]) await expect(owned.createOwnedItem(owner, { operation_key: key(), name: "画像", images: [url] })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(owned.getOwnedItem(key(), item.owned_item_id)).rejects.toMatchObject({ code: "not_found" });
    });

    it("separates physical disposal from cancellation and preserves explicit domains and optional typed attributes", async () => {
      const owner = key(), item = await make(owner);
      await editItem(owner, item.owned_item_id, { possession: "disposed", disposed_on: day, acquired_on: "2026-10-01", domains: ["work"], location: "衣装箱", clothing: { category: "シャツ", colors: "白", size: null, material: null, purpose: "仕事", seasons: ["summer", "spring"] }, images: ["https://example.com/shirt.jpg"] });
      const view = await owned.getOwnedItem(owner, item.owned_item_id, { as_of: day });
      expect(view.item).toMatchObject({ status: "active", possession: "disposed", disposed_on: day, domains: ["wardrobe", "work"], age: { acquired_age_days: 16, purchase_age_days: null } });
      expect((await owned.listOwnedItems(owner, { possession: "disposed", season: "spring", purpose: "仕事", location: "衣装箱" })).total_count).toBe(1);
      await owned.cancelOwnedItem(owner, { operation_key: key(), owned_item_id: item.owned_item_id, expected_revisions: view.refs });
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item).toMatchObject({ status: "cancelled", possession: "disposed", disposed_on: day });
      expect((await owned.listOwnedItems(owner, { status: "cancelled" })).total_count).toBe(1);
      await expect(owned.correctOwnedItem(owner, { operation_key: key(), owned_item_id: item.owned_item_id, ...fields(view.item), expected_revisions: view.refs })).rejects.toMatchObject({ code: "wardrobe_conflict" });
    });

    it("links multiple physical items to one durable line without allocating or duplicating its money or stock", async () => {
      const owner = key(), purchaseService = new Lp2Service(store), purchase = await purchaseService.createPurchase(owner, { operation_key: key(), title: "服のセット", purchased_on: "2026-09-01", lines: [{ name: "上下セット", unit: "セット", product_kind: "durable", quantity: 1, amount: 6000, domains: ["household"] }] });
      const line = purchase.refs.find(row => row.type === "purchase_line")!;
      for (const name of ["上着", "ズボン"]) await owned.createOwnedItem(owner, { operation_key: key(), name, purchase_line: line, expected_revisions: [line], acquired_on: "2026-10-01" });
      expect(await count(owner, "stock_movements")).toBe(0); expect(await count(owner, "transactions")).toBe(1);
      expect((await purchaseService.summary(owner)).total).toBe(6000);
      const items = await owned.listOwnedItems(owner, { as_of: day }); expect(items.total_count).toBe(2);
      for (const item of items.items) { expect(item.domains).toEqual(["wardrobe"]); expect(item.age).toMatchObject({ acquired_age_days: 16, purchase_age_days: 46 }); expect(item.purchase_proof?.purchase.title).toBe("服のセット"); expect(item).not.toHaveProperty("amount"); }
      await purchaseService.cancelPurchase(owner, { operation_key: key(), purchase_id: purchase.purchase_id, expected_revisions: (await purchaseService.getPurchase(owner, purchase.purchase_id)).refs });
      const retained = await owned.getOwnedItem(owner, items.items[0].id, { as_of: day }); expect(retained.item.purchase_proof?.line.status).toBe("cancelled"); expect(retained.item.age.purchase_age_days).toBe(46);
      await editItem(owner, retained.item.id, { note: "取得元は保持" });
      const next = { operation_key: key(), name: "追加", purchase_line: ref(retained.item.purchase_proof!.line), expected_revisions: [ref(retained.item.purchase_proof!.line)] };
      await expect(owned.createOwnedItem(owner, next)).rejects.toMatchObject({ code: "invalid_acquisition_proof" });
    });

    it("keeps outfits separate from wear, snapshots names/revisions and preserves them on explicit keep corrections", async () => {
      const owner = key(), item = await make(owner), ir = await itemRef(owner, item.owned_item_id), outfit = await wardrobe.createOutfit(owner, { operation_key: key(), name: "仕事着", items: [ir], expected_revisions: [ir] });
      expect(await count(owner, "wears")).toBe(0); expect(await count(owner, "activities")).toBe(0);
      const ov = await wardrobe.getOutfit(owner, outfit.outfit_id), input = { operation_key: key(), worn_on: day, timezone: zone, selection: { kind: "outfit", outfit: ref(ov.outfit), items: [ir] }, expected_revisions: ov.refs }, wear = await wardrobe.createWear(owner, input);
      expect(await wardrobe.createWear(owner, input)).toEqual(wear);
      await editItem(owner, item.owned_item_id, { name: "名前を変えたシャツ" });
      await wardrobe.correctOutfit(owner, { operation_key: key(), outfit_id: outfit.outfit_id, name: "変更後", note: "", expected_revisions: (await wardrobe.getOutfit(owner, outfit.outfit_id)).refs });
      const wv = await wardrobe.getWear(owner, wear.wear_id);
      expect(wv.wear.items[0]).toMatchObject({ item_name: "白いシャツ", item_revision: 1, current: { name: "名前を変えたシャツ", revision: 2 } });
      await wardrobe.correctWear(owner, { operation_key: key(), wear_id: wear.wear_id, worn_on: "2026-10-16", timezone: zone, note: "日付訂正", activity: null, include_unavailable: false, selection: { action: "keep" }, expected_revisions: wv.refs });
      expect((await wardrobe.getWear(owner, wear.wear_id)).wear.items).toEqual(wv.wear.items);
      await expect(wardrobe.correctWear(owner, { operation_key: key(), wear_id: wear.wear_id, worn_on: day, timezone: zone, note: "", activity: null, include_unavailable: false, expected_revisions: (await wardrobe.getWear(owner, wear.wear_id)).refs })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.wear_items SET item_name='silent' WHERE owner_id=$1 AND wear_id=$2", [owner, wear.wear_id]))).rejects.toMatchObject({ code: "23514" });
    });

    it("requires full old/new outfit decision refs including removed, disposed and cancelled members", async () => {
      const owner = key(), a = await make(owner, "A"), b = await make(owner, "B"), c = await make(owner, "C"), ar = await itemRef(owner, a.owned_item_id), br = await itemRef(owner, b.owned_item_id);
      const outfit = await wardrobe.createOutfit(owner, { operation_key: key(), name: "組合せ", items: [ar, br], expected_revisions: [ar, br] });
      await editItem(owner, a.owned_item_id, { possession: "disposed", disposed_on: day });
      await owned.cancelOwnedItem(owner, { operation_key: key(), owned_item_id: b.owned_item_id, expected_revisions: (await owned.getOwnedItem(owner, b.owned_item_id)).refs });
      const ov = await wardrobe.getOutfit(owner, outfit.outfit_id), cr = await itemRef(owner, c.owned_item_id), input = { operation_key: key(), outfit_id: outfit.outfit_id, items: [cr], expected_revisions: [ref(ov.outfit), cr] };
      expect(ov.outfit.items.every(item => !item.available)).toBe(true);
      await expect(wardrobe.setOutfitItems(owner, input)).rejects.toMatchObject({ code: "revision_conflict" });
      expect((await wardrobe.getOutfit(owner, outfit.outfit_id)).outfit.items).toHaveLength(2);
      await wardrobe.setOutfitItems(owner, { ...input, expected_revisions: [...ov.refs, cr] });
      expect((await wardrobe.getOutfit(owner, outfit.outfit_id)).outfit.items.map(item => item.name)).toEqual(["C"]);
      await expect(wardrobe.setOutfitItems(owner, { operation_key: key(), outfit_id: outfit.outfit_id, items: [ar], expected_revisions: [...(await wardrobe.getOutfit(owner, outfit.outfit_id)).refs, ar] })).rejects.toMatchObject({ code: "revision_conflict" });
    });

    it("permits disposed/lent historical wear only with explicit opt-in and rejects cancelled/new nonclothing selections", async () => {
      const owner = key(), item = await make(owner);
      await editItem(owner, item.owned_item_id, { possession: "disposed", disposed_on: day });
      await expect(createWear(owner, item.owned_item_id)).rejects.toMatchObject({ code: "unavailable_item" });
      const wear = await createWear(owner, item.owned_item_id, { include_unavailable: true, worn_on: "2026-10-01" });
      const iv = await owned.getOwnedItem(owner, item.owned_item_id); await owned.cancelOwnedItem(owner, { operation_key: key(), owned_item_id: item.owned_item_id, expected_revisions: iv.refs });
      await expect(createWear(owner, item.owned_item_id, { include_unavailable: true })).rejects.toMatchObject({ code: "wardrobe_conflict" });
      const wv = await wardrobe.getWear(owner, wear.wear_id);
      await wardrobe.correctWear(owner, { operation_key: key(), wear_id: wear.wear_id, worn_on: "2026-10-02", timezone: zone, note: "当時の実績", activity: null, include_unavailable: false, selection: { action: "keep" }, expected_revisions: wv.refs });
      expect((await wardrobe.getWear(owner, wear.wear_id)).wear.items[0].current.status).toBe("cancelled");
    });

    it("keeps classification restrictions active-only so cancelled outfit/history never blocks later changes", async () => {
      const owner = key(), item = await make(owner), ir = await itemRef(owner, item.owned_item_id), outfit = await wardrobe.createOutfit(owner, { operation_key: key(), name: "一式", items: [ir], expected_revisions: [ir] }), wear = await createWear(owner, item.owned_item_id);
      await expect(editItem(owner, item.owned_item_id, { item_kind: "other", clothing: null })).rejects.toMatchObject({ code: "active_outfit_item" });
      await wardrobe.cancelOutfit(owner, { operation_key: key(), outfit_id: outfit.outfit_id, expected_revisions: (await wardrobe.getOutfit(owner, outfit.outfit_id)).refs });
      await editItem(owner, item.owned_item_id, { item_kind: "other", clothing: null, domains: ["household"] });
      expect((await wardrobe.getWear(owner, wear.wear_id)).wear.items[0]).toMatchObject({ item_name: "白いシャツ", current: { item_kind: "other", available: false } });
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item.domains).toEqual(["household"]);
      const bundle = await exportLp2(store, owner); expect(() => validateWardrobeRecovery(bundle.tables)).not.toThrow();
      await restoreLp2(store, key(), bundle, owner);
    });

    it("replaces wear snapshots only explicitly, guards old and new targets and leaves cancelled Activity evidence unchanged", async () => {
      const owner = key(), a = await make(owner, "旧い服"), b = await make(owner, "新しい服"), activityService = new Lp2ActivityService(store);
      const activity = await activityService.createActivity(owner, { operation_key: key(), title: "外出", domains: [], time: { kind: "duration", local_date: day, duration_minutes: 30 } }), ar = activity.refs[0];
      const oldItem = await itemRef(owner, a.owned_item_id), wear = await createWear(owner, a.owned_item_id, { activity: ar, expected_revisions: [oldItem, ar] });
      await activityService.cancelActivity(owner, { operation_key: key(), activity_id: activity.activity_id, expected_revisions: (await activityService.getActivity(owner, activity.activity_id)).refs });
      const unchangedActivity = await activityService.getActivity(owner, activity.activity_id), view = await wardrobe.getWear(owner, wear.wear_id), next = await itemRef(owner, b.owned_item_id), currentActivity = ref(view.wear.activity!);
      const replace = { operation_key: key(), wear_id: wear.wear_id, worn_on: day, timezone: zone, note: "選び直し", activity: currentActivity, include_unavailable: false, selection: { action: "replace", selection: { kind: "items", items: [next] } }, expected_revisions: [ref(view.wear), next, currentActivity] };
      await expect(wardrobe.correctWear(owner, replace)).rejects.toMatchObject({ code: "revision_conflict" });
      expect((await wardrobe.getWear(owner, wear.wear_id)).wear.items[0].item_name).toBe("旧い服");
      await wardrobe.correctWear(owner, { ...replace, expected_revisions: [...view.refs, next] });
      expect((await wardrobe.getWear(owner, wear.wear_id)).wear.items[0]).toMatchObject({ owned_item_id: b.owned_item_id, item_name: "新しい服", item_revision: 1 });
      await wardrobe.cancelWear(owner, { operation_key: key(), wear_id: wear.wear_id, expected_revisions: (await wardrobe.getWear(owner, wear.wear_id)).refs });
      expect(await activityService.getActivity(owner, activity.activity_id)).toEqual(unchangedActivity);
      await expect(createWear(owner, b.owned_item_id, { activity: currentActivity, expected_revisions: [next, currentActivity] })).rejects.toMatchObject({ code: "wardrobe_conflict" });
    });

    it("rejects foreign-owner and stale targets, enforces same-owner FKs and checks lent historical care explicitly", async () => {
      const owner = key(), item = await make(owner), foreign = await make(key()), foreignRef = foreign.refs[0], ir = await itemRef(owner, item.owned_item_id), before = await count(owner, "operations");
      await expect(wardrobe.createOutfit(owner, { operation_key: key(), name: "別所有者", items: [foreignRef], expected_revisions: [foreignRef] })).rejects.toMatchObject({ code: "not_found" });
      expect(await count(owner, "operations")).toBe(before);
      const outfit = await wardrobe.createOutfit(owner, { operation_key: key(), name: "空の組合せ" });
      await expect(store.transact(owner, tx => tx.query("INSERT INTO lp2.outfit_items(owner_id,outfit_id,owned_item_id) VALUES($1,$2,$3)", [owner, outfit.outfit_id, foreign.owned_item_id]))).rejects.toMatchObject({ code: "23503" });
      await editItem(owner, item.owned_item_id, { possession: "lent" });
      await expect(wardrobe.createCare(owner, { operation_key: key(), owned_item: ir, kind: "wash", timezone: zone, expected_revisions: [ir] })).rejects.toMatchObject({ code: "revision_conflict" });
      const latest = await itemRef(owner, item.owned_item_id), careInput = { operation_key: key(), owned_item: latest, kind: "wash", timezone: zone, expected_revisions: [latest] };
      await expect(wardrobe.createCare(owner, careInput)).rejects.toMatchObject({ code: "unavailable_item" });
      const care = await wardrobe.createCare(owner, { ...careInput, include_unavailable: true });
      expect(await wardrobe.createCare(owner, { ...careInput, include_unavailable: true })).toEqual(care);
      expect((await wardrobe.getCare(owner, care.care_id)).care.owned_item.care_eligible).toBe(false);
      await expect(createWear(owner, item.owned_item_id)).rejects.toMatchObject({ code: "unavailable_item" });
      await createWear(owner, item.owned_item_id, { include_unavailable: true });
      for (const table of ["activities", "tasks", "transactions"]) expect(await count(owner, table)).toBe(0);
    });

    it("records unknown-date care with evidence links while preserving Task, Activity and payment facts", async () => {
      const owner = key(), item = await make(owner), ir = await itemRef(owner, item.owned_item_id), tasks = new Lp2TaskService(store), activityService = new Lp2ActivityService(store), purchaseService = new Lp2Service(store);
      const task = await tasks.createTask(owner, { operation_key: key(), title: "手入れする" }), activity = await activityService.createActivity(owner, { operation_key: key(), title: "手入れ", domains: ["household"], time: { kind: "duration", local_date: day, duration_minutes: 15 } }), purchase = await purchaseService.createPurchase(owner, { operation_key: key(), title: "補修材", purchased_on: day, lines: [{ name: "糸", unit: "個", product_kind: "material", quantity: null, amount: 100, domains: ["household"] }] });
      const tr = task.refs[0], ar = activity.refs[0], xr = purchase.refs.find(r => r.type === "transaction")!, taskBefore = await tasks.getTask(owner, task.task_id), activityBefore = await activityService.getActivity(owner, activity.activity_id), moneyBefore = await purchaseService.getPurchase(owner, purchase.purchase_id);
      const care = await wardrobe.createCare(owner, { operation_key: key(), owned_item: ir, kind: "repair", timezone: zone, task: tr, activity: ar, transaction: xr, expected_revisions: [ir, tr, ar, xr] });
      expect((await wardrobe.getCare(owner, care.care_id)).care).toMatchObject({ performed_on: null, task: { id: task.task_id }, activity: { id: activity.activity_id }, transaction: { id: xr.id } });
      expect(await tasks.getTask(owner, task.task_id)).toEqual(taskBefore); expect(await activityService.getActivity(owner, activity.activity_id)).toEqual(activityBefore); expect(await purchaseService.getPurchase(owner, purchase.purchase_id)).toEqual(moneyBefore);
      const cv = await wardrobe.getCare(owner, care.care_id);
      await wardrobe.cancelCare(owner, { operation_key: key(), care_id: care.care_id, expected_revisions: cv.refs });
      expect((await wardrobe.listCare(owner, { status: "cancelled", undated: true })).total_count).toBe(1);
      expect(await tasks.getTask(owner, task.task_id)).toEqual(taskBefore); expect(await activityService.getActivity(owner, activity.activity_id)).toEqual(activityBefore);
    });

    it("requires union refs on care replacement and allows retained cancelled evidence to remain or be removed", async () => {
      const owner = key(), item = await make(owner), other = await make(owner, "別の服"), ir = await itemRef(owner, item.owned_item_id), care = await wardrobe.createCare(owner, { operation_key: key(), owned_item: ir, kind: "wash", timezone: zone, expected_revisions: [ir] });
      await owned.cancelOwnedItem(owner, { operation_key: key(), owned_item_id: item.owned_item_id, expected_revisions: (await owned.getOwnedItem(owner, item.owned_item_id)).refs });
      const view = await wardrobe.getCare(owner, care.care_id), replacement = { operation_key: key(), care_id: care.care_id, owned_item: ref(view.care.owned_item), kind: "wash", performed_on: day, timezone: zone, note: "日付のみ", task: null, activity: null, transaction: null, include_unavailable: false, expected_revisions: view.refs };
      await wardrobe.correctCare(owner, replacement);
      const current = await wardrobe.getCare(owner, care.care_id), next = await itemRef(owner, other.owned_item_id);
      await expect(wardrobe.correctCare(owner, { ...replacement, operation_key: key(), owned_item: next, expected_revisions: [ref(current.care), next] })).rejects.toMatchObject({ code: "revision_conflict" });
      await wardrobe.correctCare(owner, { ...replacement, operation_key: key(), owned_item: next, expected_revisions: [...current.refs, next] });
      expect((await wardrobe.getCare(owner, care.care_id)).care.owned_item.name).toBe("別の服");
    });

    it("pages more than thirty real records with full counts and rejects changed-owner/filter/family cursors", async () => {
      const owner = key(); for (let n = 0; n < 35; n++) await make(owner, `服${n}`);
      const first = await owned.listOwnedItems(owner); expect(first).toMatchObject({ total_count: 35, has_more: true }); expect(first.items).toHaveLength(30);
      const second = await owned.listOwnedItems(owner, { cursor: first.next_cursor }); expect(second).toMatchObject({ total_count: 35, has_more: false }); expect(second.items).toHaveLength(5); expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(35);
      for (const changed of [{ status: "all" }, { item_kind: "clothing" }, { q: "服" }, { as_of: day }]) await expect(owned.listOwnedItems(owner, { cursor: first.next_cursor, ...changed })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(owned.listOwnedItems(key(), { cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" }); await expect(wardrobe.listOutfits(owner, { cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      for (const bad of [{ possession: "missing" }, { season: "rain" }, { limit: 101 }, { state: "owned" }]) await expect(owned.listOwnedItems(owner, bad)).rejects.toMatchObject({ code: "invalid_input" });
    });

    it("bounds full-page enrichment queries for 100 records with 50 shared members while preserving fields, history and refs", async () => {
      const owner = key(), purchaseService = new Lp2Service(store), purchase = await purchaseService.createPurchase(owner, { operation_key: key(), title: "取得元", purchased_on: "2026-09-01", lines: [{ name: "耐久品セット", unit: "組", product_kind: "durable", quantity: 1, amount: 1000, domains: [] }] }), line = purchase.refs.find(row => row.type === "purchase_line")!;
      const template = await owned.createOwnedItem(owner, { operation_key: key(), name: "当時の服", acquired_on: "2026-10-01", purchase_line: line, expected_revisions: [line], clothing: { category: "上着", colors: "白", size: "M", material: "綿", purpose: "仕事", seasons: ["winter", "spring"] }, images: ["https://example.com/front.jpg", "https://example.com/back.jpg"] });
      const extraItemIds = Array.from({ length: 104 }, key);
      // Fixture rows use the real typed tables and copy command-created canonical facts.
      await store.transact(owner, async tx => {
        await tx.query("INSERT INTO lp2.records(owner_id,id,record_type,revision,status,certainty) SELECT $1,id,'owned_item',1,'active','user_confirmed' FROM unnest($2::uuid[]) AS seed(id)", [owner, extraItemIds]);
        await tx.query("INSERT INTO lp2.owned_items(owner_id,id,name,note,item_kind,possession,disposed_on,acquired_on,location,purchase_line_id) SELECT t.owner_id,s.id,'服'||s.n::text,t.note,t.item_kind,t.possession,t.disposed_on,t.acquired_on,t.location,t.purchase_line_id FROM lp2.owned_items t CROSS JOIN unnest($3::uuid[]) WITH ORDINALITY AS s(id,n) WHERE t.owner_id=$1 AND t.id=$2", [owner, template.owned_item_id, extraItemIds]);
        await tx.query("INSERT INTO lp2.clothing_details(owner_id,id,category,colors,size,material,purpose) SELECT t.owner_id,s.id,t.category,t.colors,t.size,t.material,t.purpose FROM lp2.clothing_details t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.id=$2", [owner, template.owned_item_id, extraItemIds]);
        await tx.query("INSERT INTO lp2.clothing_seasons(owner_id,owned_item_id,season) SELECT t.owner_id,s.id,t.season FROM lp2.clothing_seasons t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.owned_item_id=$2", [owner, template.owned_item_id, extraItemIds]);
        await tx.query("INSERT INTO lp2.owned_item_images(owner_id,owned_item_id,position,url) SELECT t.owner_id,s.id,t.position,t.url FROM lp2.owned_item_images t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.owned_item_id=$2", [owner, template.owned_item_id, extraItemIds]);
        await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) SELECT $1,id,'wardrobe','user',true FROM unnest($2::uuid[]) AS s(id)", [owner, extraItemIds]);
      });
      const itemIds = [template.owned_item_id, ...extraItemIds], shared = itemIds.slice(0, 50).map(id => ({ type: "owned_item", id, revision: 1 }));
      const activity = await new Lp2ActivityService(store).createActivity(owner, { operation_key: key(), title: "着用と手入れの証拠", domains: [], time: { kind: "duration", local_date: day, duration_minutes: 10 } }), activityRef = activity.refs[0], task = await new Lp2TaskService(store).createTask(owner, { operation_key: key(), title: "手入れの予定" });
      const outfit = await wardrobe.createOutfit(owner, { operation_key: key(), name: "共有50点", note: "構成メモ", items: shared, expected_revisions: shared }), outfitRef = outfit.refs.find(row => row.type === "outfit")!;
      const wear = await wardrobe.createWear(owner, { operation_key: key(), worn_on: day, timezone: zone, note: "当時の記録", activity: activityRef, selection: { kind: "outfit", outfit: outfitRef, items: shared }, expected_revisions: [...outfit.refs, activityRef] });
      const durable = await owned.createOwnedItem(owner, { operation_key: key(), name: "机", item_kind: "durable" }), durableRef = durable.refs[0], transactionRef = purchase.refs.find(row => row.type === "transaction")!, care = await wardrobe.createCare(owner, { operation_key: key(), owned_item: durableRef, kind: "repair", timezone: zone, task: task.refs[0], activity: activityRef, transaction: transactionRef, expected_revisions: [durableRef, task.refs[0], activityRef, transactionRef] });
      const outfitIds = Array.from({ length: 104 }, key), wearIds = Array.from({ length: 104 }, key), careIds = Array.from({ length: 104 }, key);
      await store.transact(owner, async tx => {
        for (const [kind, ids] of [["outfit", outfitIds], ["wear", wearIds], ["care", careIds]] as const) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type,revision,status,certainty) SELECT $1,id,$3,1,'active','user_confirmed' FROM unnest($2::uuid[]) AS s(id)", [owner, ids, kind]);
        await tx.query("INSERT INTO lp2.outfits(owner_id,id,name,note) SELECT t.owner_id,s.id,t.name,t.note FROM lp2.outfits t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.id=$2", [owner, outfit.outfit_id, outfitIds]);
        await tx.query("INSERT INTO lp2.outfit_items(owner_id,outfit_id,owned_item_id) SELECT t.owner_id,s.id,t.owned_item_id FROM lp2.outfit_items t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.outfit_id=$2", [owner, outfit.outfit_id, outfitIds]);
        await tx.query("INSERT INTO lp2.wears(owner_id,id,worn_on,timezone,note,outfit_id,activity_id) SELECT t.owner_id,s.id,t.worn_on,t.timezone,t.note,t.outfit_id,t.activity_id FROM lp2.wears t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.id=$2", [owner, wear.wear_id, wearIds]);
        await tx.query("INSERT INTO lp2.wear_items(owner_id,wear_id,owned_item_id,item_name,item_revision) SELECT t.owner_id,s.id,t.owned_item_id,t.item_name,t.item_revision FROM lp2.wear_items t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.wear_id=$2", [owner, wear.wear_id, wearIds]);
        await tx.query("INSERT INTO lp2.care_records(owner_id,id,owned_item_id,kind,performed_on,timezone,note,task_id,activity_id,transaction_id) SELECT t.owner_id,s.id,t.owned_item_id,t.kind,t.performed_on,t.timezone,t.note,t.task_id,t.activity_id,t.transaction_id FROM lp2.care_records t CROSS JOIN unnest($3::uuid[]) AS s(id) WHERE t.owner_id=$1 AND t.id=$2", [owner, care.care_id, careIds]);
      });
      await editItem(owner, template.owned_item_id, { name: "現在の服", possession: "disposed", disposed_on: day });
      await owned.cancelOwnedItem(owner, { operation_key: key(), owned_item_id: extraItemIds[0], expected_revisions: (await owned.getOwnedItem(owner, extraItemIds[0])).refs });
      await wardrobe.cancelOutfit(owner, { operation_key: key(), outfit_id: outfit.outfit_id, expected_revisions: (await wardrobe.getOutfit(owner, outfit.outfit_id)).refs });
      await wardrobe.cancelWear(owner, { operation_key: key(), wear_id: wear.wear_id, expected_revisions: (await wardrobe.getWear(owner, wear.wear_id)).refs });
      await wardrobe.cancelCare(owner, { operation_key: key(), care_id: care.care_id, expected_revisions: (await wardrobe.getCare(owner, care.care_id)).refs });

      let statements: { sql: string; values?: unknown[] }[] = [];
      const measured: Lp2Store = { initialize: () => store.initialize(), close: async () => {}, transact: (owner, work) => store.transact(owner, work), query: (owner, sql, values) => store.query(owner, sql, values), read: (owner, work) => store.read(owner, tx => work({ query: <T extends object>(sql: string, values?: unknown[]) => { statements.push({ sql, values }); return tx.query<T>(sql, values); } } satisfies SqlConnection)) };
      const measuredOwned = new Lp2OwnedItemService(measured), measuredWardrobe = new Lp2WardrobeService(measured), timings: { family: string; query_count: number; elapsed_ms: number }[] = [];
      const measure = async <T>(family: string, work: () => Promise<T>, page = true) => {
        statements = []; const start = performance.now(), result = await work();
        timings.push({ family, query_count: statements.length, elapsed_ms: Math.round((performance.now() - start) * 100) / 100 });
        expect(statements.length).toBeLessThanOrEqual(8);
        for (const statement of statements) expect(statement.values?.[0]).toBe(owner);
        if (page) for (const statement of statements.slice(2)) { expect(statement.sql).toContain("ANY($2::uuid[])"); expect(Array.isArray(statement.values?.[1])).toBe(true); expect((statement.values![1] as unknown[]).length).toBeLessThanOrEqual(100); }
        return result;
      };
      const ownedFirst = await measure("owned100", () => measuredOwned.listOwnedItems(owner, { status: "all", as_of: day, limit: 100 })), ownedSecond = await measure("owned6", () => measuredOwned.listOwnedItems(owner, { status: "all", as_of: day, limit: 100, cursor: ownedFirst.next_cursor }));
      expect(ownedFirst.total_count).toBe(106); expect(ownedSecond.total_count).toBe(106); expect(ownedFirst.items).toHaveLength(100); expect(ownedSecond.items).toHaveLength(6);
      const allOwned = [...ownedFirst.items, ...ownedSecond.items]; expect(new Set(allOwned.map(row => row.id)).size).toBe(106);
      for (const item of allOwned.filter(row => row.item_kind === "clothing")) { expect(item.clothing).toMatchObject({ category: "上着", colors: "白", size: "M", material: "綿", purpose: "仕事", seasons: ["spring", "winter"] }); expect(item.images).toEqual(["https://example.com/front.jpg", "https://example.com/back.jpg"]); expect(item.purchase_proof?.line.id).toBe(line.id); expect(item.purchase_proof?.purchase.title).toBe("取得元"); expect(item.age).toMatchObject({ acquired_age_days: 16, purchase_age_days: 46 }); }
      const outfitFirst = await measure("outfit100x50", () => measuredWardrobe.listOutfits(owner, { status: "all", limit: 100 })), outfitSecond = await measure("outfit5x50", () => measuredWardrobe.listOutfits(owner, { status: "all", limit: 100, cursor: outfitFirst.next_cursor }));
      expect(outfitFirst.total_count).toBe(105); expect(outfitSecond.total_count).toBe(105); expect(new Set([...outfitFirst.items, ...outfitSecond.items].map(row => row.id)).size).toBe(105);
      for (const row of [...outfitFirst.items, ...outfitSecond.items]) { expect(row.items).toHaveLength(50); expect(row.note).toBe("構成メモ"); expect(row.items.find(item => item.id === template.owned_item_id)).toMatchObject({ name: "現在の服", possession: "disposed", available: false }); expect(row.items.find(item => item.id === extraItemIds[0])).toMatchObject({ status: "cancelled", available: false }); }
      const wearFirst = await measure("wear100x50", () => measuredWardrobe.listWears(owner, { status: "all", limit: 100 })), wearSecond = await measure("wear5x50", () => measuredWardrobe.listWears(owner, { status: "all", limit: 100, cursor: wearFirst.next_cursor }));
      expect(wearFirst.total_count).toBe(105); expect(wearSecond.total_count).toBe(105); expect(new Set([...wearFirst.items, ...wearSecond.items].map(row => row.id)).size).toBe(105);
      for (const row of [...wearFirst.items, ...wearSecond.items]) { expect(row.items).toHaveLength(50); expect(row.activity).toMatchObject(activityRef); expect(row).toMatchObject({ worn_on: day, timezone: zone, outfit_id: outfit.outfit_id, note: "当時の記録" }); expect(row.items.find(item => item.owned_item_id === template.owned_item_id)).toMatchObject({ item_name: "当時の服", item_revision: 1, current: { name: "現在の服", revision: 2, available: false } }); }
      const careFirst = await measure("care100", () => measuredWardrobe.listCare(owner, { status: "all", limit: 100 })), careSecond = await measure("care5", () => measuredWardrobe.listCare(owner, { status: "all", limit: 100, cursor: careFirst.next_cursor }));
      expect(careFirst.total_count).toBe(105); expect(careSecond.total_count).toBe(105); expect(new Set([...careFirst.items, ...careSecond.items].map(row => row.id)).size).toBe(105);
      for (const row of [...careFirst.items, ...careSecond.items]) { expect(row.owned_item).toMatchObject({ id: durable.owned_item_id, item_kind: "durable", available: false, care_eligible: true }); expect(row.task).toMatchObject(task.refs[0]); expect(row.activity).toMatchObject(activityRef); expect(row.transaction).toMatchObject(transactionRef); expect(row.performed_on).toBeNull(); }
      const detail = await measure("outfit_detail_refs50", () => measuredWardrobe.getOutfit(owner, outfit.outfit_id), false); expect(detail.refs).toHaveLength(51); expect(detail.refs.find(row => row.id === template.owned_item_id)?.revision).toBe(2);
      for (const family of ["owned", "outfit", "wear", "care"]) { const measurements = timings.filter(row => row.family.startsWith(family) && !row.family.includes("detail")); expect(measurements[0].query_count).toBe(measurements[1].query_count); }
      expect((await wardrobe.listOutfits(owner, { status: "cancelled" })).items[0].id).toBe(outfit.outfit_id); expect((await wardrobe.listWears(owner, { status: "cancelled" })).items[0].id).toBe(wear.wear_id); expect((await wardrobe.listCare(owner, { status: "cancelled" })).items[0].id).toBe(care.care_id);
      console.info("Wardrobe bounded page query measurements", { store: name, service_queries_exclude_transaction_setup: true, measurements: timings });
    }, 120000);

    it("uses explicit as_of with unknown/future ages and ISO dates regardless of DateStyle", async () => {
      const owner = key(), item = await make(owner); await editItem(owner, item.owned_item_id, { acquired_on: "2026-12-01" });
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item.age).toMatchObject({ as_of: null, acquired_age_days: null, acquired_future: null });
      expect((await owned.getOwnedItem(owner, item.owned_item_id, { as_of: day })).item.age).toMatchObject({ acquired_age_days: null, acquired_future: true });
      const style: Lp2Store = { initialize: () => store.initialize(), transact: (owner, work) => store.transact(owner, work), query: (owner, sql, values) => store.query(owner, sql, values), close: async () => {}, read: (owner, work) => store.read(owner, async tx => { await tx.query("SET LOCAL DateStyle='SQL, DMY'"); return work(tx); }) };
      expect((await new Lp2OwnedItemService(style).getOwnedItem(owner, item.owned_item_id, { as_of: "2026-12-02" })).item).toMatchObject({ acquired_on: "2026-12-01", age: { acquired_age_days: 1 } });
      await expect(createWear(owner, item.owned_item_id, { timezone: "Imaginary/Zone" })).rejects.toMatchObject({ status: 422 });
      const wear = await createWear(owner, item.owned_item_id);
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.wears SET timezone='invalid zone' WHERE owner_id=$1 AND id=$2", [owner, wear.wear_id]))).rejects.toMatchObject({ code: "23514" });
      expect((await wardrobe.getWear(owner, wear.wear_id)).wear.timezone).toBe(zone);
    });

    it("rolls back canonical rows and operation replay when creation fails after registry insertion", async () => {
      const owner = key();
      const broken: Lp2Store = { ...store, initialize: () => store.initialize(), close: async () => {}, query: (owner, sql, values) => store.query(owner, sql, values), read: (owner, work) => store.read(owner, work), transact: (owner, work) => store.transact(owner, tx => work({ query: <T extends object>(sql: string, values?: unknown[]) => { if (sql.startsWith("INSERT INTO lp2.clothing_details")) throw new Error("injected failure"); return tx.query<T>(sql, values); } })) };
      await expect(new Lp2OwnedItemService(broken).createOwnedItem(owner, { operation_key: key(), name: "途中で失敗" })).rejects.toThrow("injected failure");
      for (const table of ["records", "owned_items", "clothing_details", "operations", "domain_assignments"]) expect(await count(owner, table)).toBe(0);
    });

    it("preserves typed identities, snapshots, source provenance and original operation replay in restore", async () => {
      const owner = key(), input = { operation_key: key(), name: "出典の服" }, item = await owned.createOwnedItem(owner, input), wear = await createWear(owner, item.owned_item_id), ir = await itemRef(owner, item.owned_item_id), care = await wardrobe.createCare(owner, { operation_key: key(), owned_item: ir, kind: "cleaning", timezone: zone, expected_revisions: [ir] });
      await store.transact(owner, async tx => { const connection = await registerRecord(tx, owner, "source_connection"), source = await registerRecord(tx, owner, "source_item"); await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name,authorized,auto_apply,external_send) VALUES($1,$2,'manual',false,false,false)", [owner, connection]); await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,external_id,source_revision,content_hash,raw_text,state) VALUES($1,$2,$3,NULL,NULL,'hash','source evidence','applied')", [owner, source, connection]); await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, item.owned_item_id, source]); });
      await editItem(owner, item.owned_item_id, { name: "現在の名前", possession: "disposed", disposed_on: day, images: ["https://example.com/source.jpg"] });
      await wardrobe.cancelCare(owner, { operation_key: key(), care_id: care.care_id, expected_revisions: (await wardrobe.getCare(owner, care.care_id)).refs });
      const bundle = await exportLp2(store, owner), target = key(); await restoreLp2(store, target, bundle, owner);
      expect(await owned.createOwnedItem(target, input)).toEqual(item);
      expect((await wardrobe.getWear(target, wear.wear_id)).wear.items[0]).toMatchObject({ item_name: "出典の服", item_revision: 1, current: { name: "現在の名前", possession: "disposed" } });
      expect((await owned.getOwnedItem(target, item.owned_item_id)).item.source_item_id).toBe((await owned.getOwnedItem(owner, item.owned_item_id)).item.source_item_id);
      expect((await wardrobe.listCare(target, { status: "cancelled" })).total_count).toBe(1);
      for (const corrupt of [(b: typeof bundle) => { b.tables.wear_items[0].owner_id = key(); }, (b: typeof bundle) => { b.tables.wear_items[0].item_revision = 2147483647; }, (b: typeof bundle) => { b.tables.owned_items[0].possession = "owned"; }, (b: typeof bundle) => { b.tables.clothing_details = []; }, (b: typeof bundle) => { b.tables.wears[0].activity_id = item.owned_item_id; }]) { const bad = structuredClone(bundle); corrupt(bad); const empty = key(); await expect(restoreLp2(store, empty, bad, owner)).rejects.toMatchObject({ status: 422 }); expect(await count(empty, "records")).toBe(0); }
      for (const url of ["HTTPS://example.com/source.jpg", " https://example.com/source.jpg", "https://example.com/source.jpg "]) { const bad = structuredClone(bundle); bad.tables.owned_item_images[0].url = url; const empty = key(); await expect(restoreLp2(store, empty, bad, owner)).rejects.toMatchObject({ status: 422 }); expect(await count(empty, "records")).toBe(0); }
      const badZone = structuredClone(bundle); badZone.tables.care_records[0].timezone = "Imaginary/Zone"; await expect(restoreLp2(store, key(), badZone, owner)).rejects.toMatchObject({ status: 422 });
    });
    it("removes a registered image reference by correction, keeps the rest in order and leaves no trace in export or restore", async () => {
      const owner = key(), [a, b, c] = ["front", "side", "back"].map(name => `https://example.com/${key()}/${name}.jpg`);
      const item = await owned.createOwnedItem(owner, { operation_key: key(), name: "画像の服", images: [a, b, c] });
      // Removing the middle reference keeps the others in their order.
      await editItem(owner, item.owned_item_id, { images: [a, c] });
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item).toMatchObject({ images: [a, c], revision: 2 });
      expect((await exportLp2(store, owner)).tables.owned_item_images).toMatchObject([{ owned_item_id: item.owned_item_id, position: 0, url: a }, { owned_item_id: item.owned_item_id, position: 1, url: c }]);
      await editItem(owner, item.owned_item_id, { images: [] });
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item).toMatchObject({ images: [], revision: 3, status: "active" });
      const bundle = await exportLp2(store, owner);
      expect(bundle.tables.owned_item_images).toEqual([]);
      // No table of the export, operation results included, keeps any removed URL.
      for (const url of [a, b, c]) expect(JSON.stringify(bundle)).not.toContain(url);
      const target = key(); await restoreLp2(store, target, bundle, owner);
      expect((await owned.getOwnedItem(target, item.owned_item_id)).item.images).toEqual([]);
    });
  });
}
suite("wardrobe embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("wardrobe real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
