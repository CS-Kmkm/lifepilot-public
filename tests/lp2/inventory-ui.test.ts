import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { InventoryDetailDto, InventoryImpact, InventoryItemDto, InventoryMovementDto, InventoryObservationDto, InventoryPage, InventoryProjection } from "@/contracts/lp2-inventory";
import { inventoryReasons } from "@/contracts/lp2-inventory";
import { classify, commandBody, isDomainRefusal, type CommandResult } from "@/features/lp2/api";
import { emptyInventoryFilter, inventoryFilterQuery, readInventoryFilter, type InventoryFilter } from "@/features/lp2/inventory/filter";
import { allMovements, allObservations, checkMovement, checkObservation, checkProduct, checkQuantity, currentStockText, emptyMovementDraft, emptyObservationDraft, impactRows, impactUrl, inventoryDetailUrl,
  inventoryHref, inventoryLimit, inventoryListHref, inventoryListUrl, movementCancelPayload, movementDraftOf, movementRecordPayload, movementReplacePayload, movementsUrl, nextStep, observationCancelPayload,
  observationCorrectPayload, observationDraftOf, observationRecordPayload, observationsUrl, openingText, positionText, productCreatePayload, reasonSentences, recordedChangeText, resultId, staleCodes,
  stateRevisionOf, type MovementContent, type MovementDraft, type ObservationContent, type ObservationDraft, type ProductDraft } from "@/features/lp2/inventory/inventoryApi";
import { destinationLabel, readViewState, safeReturn, viewIdentity } from "@/features/lp2/model";
import { Lp2InventoryService } from "@/lp2/inventory";
import { Lp2ProductService } from "@/lp2/products";
import { Lp2Service } from "@/lp2/service";
import { EmbeddedLp2Store } from "@/lp2/store";
import { createSession } from "@/platform/auth/session";

// The Stock workspace's own builders against the actual authenticated routes and embedded store: every read
// uses the exact URL the page fetches and every write the exact Command body the page sends, so these flows
// prove what the screens compute and show, not a hand-written equivalent.
const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as getInventory } from "@/app/api/lp2/inventory/route";
import { GET as getMovements } from "@/app/api/lp2/inventory-movements/route";
import { GET as getObservations } from "@/app/api/lp2/inventory-observations/route";
import { GET as getImpact } from "@/app/api/lp2/inventory-impact/route";

const origin = "http://localhost:3000";
const config = { password: "synthetic-local", secret: "synthetic-inventory-ui-session-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), inventory = new Lp2InventoryService(store), products = new Lp2ProductService(store), purchases = new Lp2Service(store);
const tag = randomUUID().slice(0, 8);
const day = "2026-10-20";
const key = () => randomUUID();
const handlers: Record<string, (request: Request) => Promise<Response>> = {
  "/api/lp2/inventory": getInventory, "/api/lp2/inventory-movements": getMovements, "/api/lp2/inventory-observations": getObservations, "/api/lp2/inventory-impact": getImpact,
};
/** A Query exactly as the page asks it (the builders return /api/lp2/... URLs). */
async function answer(url: string) { return handlers[new URL(url, origin).pathname](new Request(`${origin}${url}`)); }
async function read<T>(url: string): Promise<T> {
  const response = await answer(url);
  expect(response.status, `${url}: ${await response.clone().text()}`).toBe(200);
  return response.json();
}
/** The exact bytes useCommand sends. */
const post = (kind: string, payload: object) => POST(new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: commandBody(kind, payload) }));
async function send<T = CommandResult>(kind: string, payload: object): Promise<T> {
  const response = await post(kind, payload);
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(200);
  return response.json();
}

const ok = <T>(checked: { ok: true; value: T } | { ok: false; errors: unknown }): T => { if (!checked.ok) throw new Error(JSON.stringify(checked.errors)); return checked.value; };
async function createProduct(name: string, patch: Partial<ProductDraft> = {}) {
  const content = ok(checkProduct({ name, unit: "個", kind: "material", tracking: "tracked", domains: ["food"], ...patch }));
  const id = resultId(await send("product.create", productCreatePayload(key(), content)), "product_id");
  expect(id).not.toBeNull();
  return id!;
}
const detailOf = (id: string) => read<InventoryDetailDto>(inventoryDetailUrl(id));
const movementsOf = (id: string, filter = allMovements) => read<InventoryPage<InventoryMovementDto>>(movementsUrl(id, filter));
const observationsOf = (id: string, filter = allObservations) => read<InventoryPage<InventoryObservationDto>>(observationsUrl(id, filter));
const observationDraft = (patch: Partial<ObservationDraft>): ObservationDraft => ({ ...emptyObservationDraft(day, []), ...patch });
const movementDraft = (patch: Partial<MovementDraft>): MovementDraft => ({ ...emptyMovementDraft(day, []), ...patch });
/** Preview, then confirm with that preview's refs and acknowledgement, as ObservationRecordPanel does. */
async function observe(id: string, patch: Partial<ObservationDraft>) {
  const content = ok(checkObservation(observationDraft(patch)));
  const impact = await read<InventoryImpact>(impactUrl({ action: "observation.record_current", product_id: id, value: content.value }));
  const result = await send<{ observation_id: string }>("inventory.observation.record_current", observationRecordPayload(key(), id, impact, content, true));
  return { impact, id: result.observation_id };
}
/** MovementRecordPanel: the detail's refs plus the chosen anchor's ref as read in the anchor list. */
async function record(id: string, patch: Partial<MovementDraft>) {
  const content = ok(checkMovement(movementDraft(patch)));
  const detail = await detailOf(id);
  const anchor = content.position.kind === "after_observation" ? (await observationsOf(id)).items.find(item => item.id === (content.position as { observation_id: string }).observation_id)!.ref : null;
  const result = await send<{ movement_ids: string[] }>("inventory.movement.record", movementRecordPayload(key(), id, anchor ? [...detail.refs, anchor] : detail.refs, content));
  return result.movement_ids[0];
}
async function replace(movement: InventoryMovementDto, patch: Partial<MovementDraft>) {
  const content: MovementContent = ok(checkMovement({ ...movementDraftOf(movement), ...patch }));
  const proof = movement.return_proof?.purchase_line_id ?? null;
  const impact = await read<InventoryImpact>(impactUrl({ action: "movement.replace", movement_id: movement.id, replacement: { movement_kind: content.movement_kind, quantity: content.quantity, position: content.position, proof_id: proof } }));
  const result = await send<{ movement_id: string; replaced_movement_id: string }>("inventory.movement.replace", movementReplacePayload(key(), movement.id, impact, content, proof));
  return { impact, result };
}
const text = (projection: InventoryProjection) => currentStockText(projection, "個");

beforeAll(async () => { await store.initialize(); }, 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
  context.runtime = { store, inventory, products, service: purchases };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("typed input is refused, never rounded or reinterpreted", () => {
  it("accepts only exact positive decimals for movements and exact 0 only for a measurement", () => {
    expect(checkQuantity("3", false)).toEqual({ ok: true, text: "3" });
    expect(checkQuantity(" １．５０ ", false)).toEqual({ ok: true, text: "1.5" });
    expect(checkQuantity("0.000001", false)).toEqual({ ok: true, text: "0.000001" });
    expect(checkQuantity("1000000000", false)).toEqual({ ok: true, text: "1000000000" });
    expect(checkQuantity("0", true)).toEqual({ ok: true, text: "0" });
    for (const refused of ["", "0", "0.000", "-1", "+1", "−2", "1e3", "Infinity", "NaN", "1.1234567", "1000000000.5", "1000000001", "99999999999", "1,000", "0x10", "1/2"]) {
      expect(checkQuantity(refused, false).ok, refused).toBe(false);
    }
  });
  it("requires explicit placement, an anchor for after-a-confirmation, and keeps unknown amount/date explicit", () => {
    expect(checkMovement(movementDraft({ kind: "use", quantity: "2" }))).toMatchObject({ ok: false, errors: { position: expect.any(String) } });
    expect(checkMovement(movementDraft({ kind: "use", quantity: "2", position: "after_observation" }))).toMatchObject({ ok: false, errors: { anchor: expect.any(String) } });
    expect(checkMovement(movementDraft({ kind: "use", quantity: "0", position: "unresolved" }))).toMatchObject({ ok: false, errors: { quantity: expect.any(String) } });
    expect(ok(checkMovement(movementDraft({ kind: "discard", quantityUnknown: true, quantity: "junk", dateMode: "unknown", position: "unresolved", domains: ["household", "food"] }))))
      .toEqual({ movement_kind: "discard", quantity: null, position: { kind: "unresolved" }, occurred_on: null, domains: ["food", "household"] });
  });
  it("keeps level none apart from a measured 0 and refuses an unchosen kind or tracking intent", () => {
    expect(ok(checkObservation(observationDraft({ valueKind: "exact", quantity: "0" }))).value).toEqual({ kind: "exact", quantity: "0" });
    expect(ok(checkObservation(observationDraft({ valueKind: "level", level: "none" }))).value).toEqual({ kind: "level", level: "none" });
    expect(checkObservation(observationDraft({}))).toMatchObject({ ok: false, errors: { valueKind: expect.any(String) } });
    expect(checkProduct({ name: " 米 ", unit: "袋", kind: "", tracking: "", domains: [] })).toMatchObject({ ok: false, errors: { kind: expect.any(String), tracking: expect.any(String) } });
    expect(ok(checkProduct({ name: " 米 ", unit: " 袋 ", kind: "prepared", tracking: "catalog_only", domains: [] }))).toEqual({ name: "米", unit: "袋", product_kind: "prepared", tracking: "catalog_only", domains: [] });
  });
  it("words every reason distinctly and never calls level none a number", () => {
    const sentences = reasonSentences({ reasons: [...inventoryReasons] } as InventoryProjection);
    expect(new Set(sentences).size).toBe(inventoryReasons.length);
    const projection = (current: InventoryProjection["current"]) => ({ current } as InventoryProjection);
    expect(text(projection({ status: "exact", quantity: "0", level: null, computed_quantity: null }))).toBe("0個");
    expect(text(projection({ status: "level", quantity: null, level: "none", computed_quantity: null }))).not.toMatch(/0/);
  });
  it("treats every stale refusal as a settling domain refusal of the same operation", () => {
    for (const code of staleCodes) expect(isDomainRefusal(classify(409, { code, message: "x" })), code).toBe(true);
  });
});

describe("list conditions, return targets and view identity", () => {
  const id = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
  const get = (query: string) => { const params = new URLSearchParams(query); return (name: string) => params.get(name); };
  it("sends only the keys the list Query accepts and never mixes a detail id with conditions", () => {
    expect(inventoryListUrl(emptyInventoryFilter, [])).toBe(`/api/lp2/inventory?tracking=tracked&limit=${inventoryLimit}`);
    const url = new URL(inventoryListUrl({ q: "米", kind: "prepared", tracking: "all", classified: "unclassified" }, ["household", "food"]), origin);
    expect([...url.searchParams.keys()].sort()).toEqual(["classified", "domains", "kind", "limit", "q", "tracking"]);
    expect(url.searchParams.get("domains")).toBe("food,household");
    expect(inventoryDetailUrl(id)).toBe(`/api/lp2/inventory?id=${id}`);
  });
  it("drops unknown conditions with a notice and keeps defaults implicit", () => {
    expect(readInventoryFilter(get("tracking=bogus&kind=durable&q=%20%20"))).toEqual({ filter: emptyInventoryFilter, notices: [expect.any(String)] });
    const filter: InventoryFilter = { q: "米", kind: "material", tracking: "catalog_only", classified: "classified" };
    expect(readInventoryFilter(get(new URLSearchParams(inventoryFilterQuery(filter) as Record<string, string>).toString())).filter).toEqual(filter);
    expect(inventoryFilterQuery(emptyInventoryFilter)).toEqual({ q: undefined, kind: undefined, tracking: undefined, classified: undefined });
  });
  it("keeps one flat, validated return on a Product detail and the list's own conditions", () => {
    const now = new Date("2026-10-20T03:00:00Z");
    const { state } = readViewState(get("tz=Asia%2FTokyo"), now);
    const list = inventoryListHref(state, { q: "米", kind: "", tracking: "all", classified: "" });
    const detail = inventoryHref(id, state, list);
    const back = new URL(safeReturn(detail, now)!, origin).searchParams.get("return")!;
    expect(new URL(back, origin).searchParams.get("q")).toBe("米");
    expect(new URL(back, origin).searchParams.get("tracking")).toBe("all");
    // Another detail as return, or a nested chain, is never kept.
    expect(new URL(safeReturn(inventoryHref(id, state, inventoryHref(other, state, list)), now)!, origin).searchParams.has("return")).toBe(false);
    expect(safeReturn(`/manage/inventory/${id}?return=https://evil.example/`, now)).not.toContain("evil");
    expect(viewIdentity(new URL(`/manage/inventory?tracking=tracked&tz=Asia%2FTokyo&status=cancelled`, origin), now)).toBe(viewIdentity(new URL("/manage/inventory?tz=Asia%2FTokyo", origin), now));
    expect(destinationLabel(`/manage/inventory/${id}`)).toBe("在庫の品目");
  });
});

describe("Stock flows through the routes with the workspace's own builders", () => {
  it("creates a Product without money, confirms 10, uses 3 after it, and replaces that use with 2 (7 → 8) keeping both instances", async () => {
    const id = await createProduct(`米 ${tag}`);
    let detail = await detailOf(id);
    expect(detail.state.tracking).toBe("tracked");
    expect(detail).toMatchObject({ movement_count: 0, observation_count: 0, active_receipt_count: 0 });
    expect(nextStep(detail.projection).observe).toBe(true);

    const first = await observe(id, { valueKind: "exact", quantity: "10" });
    expect(first.impact.after.current).toMatchObject({ status: "exact", quantity: "10" });
    const useId = await record(id, { kind: "use", quantity: "3", position: "after_observation", anchorId: first.id });
    detail = await detailOf(id);
    expect(text(detail.projection)).toBe("7個");

    const used = (await movementsOf(id)).items.find(item => item.id === useId)!;
    expect(positionText(used.position)).toContain("1回目の残量確認の後");
    const { impact, result } = await replace(used, { quantity: "2" });
    expect(impactRows(impact, "個").find(row => row.label === "今の在庫")).toMatchObject({ before: "7個", after: "8個", changed: true });
    detail = await detailOf(id);
    expect(text(detail.projection)).toBe("8個");

    const history = (await movementsOf(id)).items;
    expect(history.find(item => item.id === useId)).toMatchObject({ status: "cancelled", superseded_by_id: result.movement_id, placement: null });
    expect(history.find(item => item.id === result.movement_id)).toMatchObject({ status: "active", supersedes_id: useId, quantity: "2", position: { observation_id: first.id } });
    expect((await movementsOf(id, { ...allMovements, status: "cancelled" })).items.map(item => item.id)).toEqual([useId]);
  });

  it("says unknown, stale and conflicting states honestly, and no-observation use is recorded change, not a balance", async () => {
    const plain = await createProduct(`未確認 ${tag}`);
    await record(plain, { kind: "use", quantity: "2", position: "before_first" });
    const unobserved = (await detailOf(plain)).projection;
    expect(unobserved.current.status).toBe("not_observed");
    expect(text(unobserved)).toBe("不明（残量の確認がありません）");
    expect(recordedChangeText(unobserved, "個")).toBe("−2個");
    expect(openingText(unobserved)).toMatch(/分かりません/);

    const vague = await createProduct(`数量不明 ${tag}`);
    const base = await observe(vague, { valueKind: "exact", quantity: "5" });
    await record(vague, { kind: "use", quantityUnknown: true, position: "after_observation", anchorId: base.id });
    const unknown = (await detailOf(vague)).projection;
    expect(unknown.current.quantity).toBeNull();
    expect(unknown.reasons).toContain("post_base_unknown_quantity");
    expect(text(unknown)).toMatch(/^不明/);

    const empty = await createProduct(`なし ${tag}`);
    const none = await observe(empty, { valueKind: "level", level: "none" });
    await record(empty, { kind: "use", quantity: "1", position: "after_observation", anchorId: none.id });
    const conflict = (await detailOf(empty)).projection;
    expect(conflict.reasons).toContain("absence_conflict");
    expect(conflict.current.quantity).toBeNull();
    expect(text(conflict)).toMatch(/^不明/);
  });

  it("a covering confirmation absorbs an unresolved use, its replacement is not subtracted twice, and cancelling it falls back without moving anchors", async () => {
    const id = await createProduct(`覆う ${tag}`);
    const first = await observe(id, { valueKind: "exact", quantity: "10" });
    const loose = await record(id, { kind: "use", quantity: "3", position: "unresolved" });
    expect((await detailOf(id)).projection.reasons).toContain("unresolved_placement");

    const second = await observe(id, { valueKind: "exact", quantity: "6" });
    let projection = (await detailOf(id)).projection;
    expect(text(projection)).toBe("6個");
    expect(projection.reasons).toEqual([]);

    const covered = (await movementsOf(id)).items.find(item => item.id === loose)!;
    expect(covered.placement).toBe("covered");
    const { result } = await replace(covered, { quantity: "1" });
    projection = (await detailOf(id)).projection;
    expect(text(projection)).toBe("6個");
    const anchored = await record(id, { kind: "use", quantity: "1", position: "after_observation", anchorId: second.id });
    expect(text((await detailOf(id)).projection)).toBe("5個");

    const target = (await observationsOf(id)).items.find(item => item.id === second.id)!;
    const impact = await read<InventoryImpact>(impactUrl({ action: "observation.cancel", observation_id: target.id }));
    expect(impact.after.base?.observation_id).toBe(first.id);
    await send("inventory.observation.cancel", observationCancelPayload(key(), target.id, impact));
    projection = (await detailOf(id)).projection;
    expect(projection.base?.observation_id).toBe(first.id);
    expect(projection.reasons).toContain("unresolved_placement");
    const after = (await movementsOf(id)).items;
    expect(after.find(item => item.id === anchored)!.position).toMatchObject({ kind: "after_observation", observation_id: second.id, observation_status: "cancelled" });
    expect(positionText(after.find(item => item.id === anchored)!.position)).toContain("取消済み");
    expect(after.find(item => item.id === result.movement_id)!.position.kind).toBe("unresolved");
    // The cancelled confirmation stays in the history as a boundary.
    expect((await observationsOf(id)).items.find(item => item.id === second.id)).toMatchObject({ status: "cancelled", is_base: false });
  });

  it("a corrected confirmation keeps its frontier and does not absorb later facts", async () => {
    const id = await createProduct(`訂正 ${tag}`);
    const first = await observe(id, { valueKind: "exact", quantity: "10" });
    await record(id, { kind: "use", quantity: "2", position: "after_observation", anchorId: first.id });
    const observation = (await observationsOf(id)).items[0];
    const content: ObservationContent = ok(checkObservation({ ...observationDraftOf(observation), quantity: "12" }));
    const impact = await read<InventoryImpact>(impactUrl({ action: "observation.correct", observation_id: observation.id, value: content.value }));
    expect(impact.after.post_base.count).toBe(1);
    await send("inventory.observation.correct", observationCorrectPayload(key(), observation.id, impact, content));
    const detail = await detailOf(id);
    expect(text(detail.projection)).toBe("10個");
    expect((await observationsOf(id)).items[0]).toMatchObject({ id: observation.id, sequence: 1, value: { kind: "exact", quantity: "12" } });
  });

  it("refuses a confirmation whose basis changed after the preview, as a settling refusal, and a fresh preview carries the newer basis", async () => {
    const id = await createProduct(`変化 ${tag}`);
    const content = ok(checkObservation(observationDraft({ valueKind: "exact", quantity: "4" })));
    const stale = await read<InventoryImpact>(impactUrl({ action: "observation.record_current", product_id: id, value: content.value }));
    await record(id, { kind: "receive", quantity: "1", position: "before_first" });
    const response = await post("inventory.observation.record_current", observationRecordPayload(key(), id, stale, content, true));
    const body = await response.json();
    expect(staleCodes.has(body.code), JSON.stringify(body)).toBe(true);
    expect(isDomainRefusal(classify(response.status, body))).toBe(true);
    expect((await detailOf(id)).observation_count).toBe(0);
    const fresh = await read<InventoryImpact>(impactUrl({ action: "observation.record_current", product_id: id, value: content.value }));
    expect(fresh.acknowledgement).not.toBe(stale.acknowledgement);
    expect(stateRevisionOf(fresh.refs)!).toBeGreaterThan(stateRevisionOf(stale.refs)!);
    await send("inventory.observation.record_current", observationRecordPayload(key(), id, fresh, content, true));
    expect(text((await detailOf(id)).projection)).toBe("4個");
  });

  it("keeps a purchase-owned receipt under its purchase: no generic cancel succeeds and the receipt stays", async () => {
    const title = `購入 ${tag}`;
    const created = await send<{ purchase_id: string }>("purchase.create", { operation_key: key(), title, purchased_on: day, lines: [{ name: `牛乳 ${tag}`, unit: "本", product_kind: "material", quantity: 2, amount: 400, domains: ["food"] }] });
    const facts = await purchases.getPurchase("lifepilot-owner", created.purchase_id);
    const productId = facts.lines[0].product_id;
    const receipt = (await movementsOf(productId)).items.find(item => item.receipt)!;
    expect(receipt.receipt).toMatchObject({ purchase_id: created.purchase_id, title, status: "active" });
    const preview = await answer(impactUrl({ action: "movement.cancel", movement_id: receipt.id }));
    if (preview.status === 200) {
      const refused = await post("inventory.movement.cancel", movementCancelPayload(key(), receipt.id, await preview.json()));
      expect(refused.status).toBeGreaterThanOrEqual(400);
    } else expect(preview.status).toBeGreaterThanOrEqual(400);
    expect((await movementsOf(productId)).items.find(item => item.id === receipt.id)).toMatchObject({ status: "active" });
    expect((await detailOf(productId)).active_receipt_count).toBe(1);
  });

  it("reaches every Product and every fact with complete cursors; same names, catalog-only, Domains, unclassified and undated stay truthful", async () => {
    const group = `束${tag}`;
    const ids: string[] = [];
    for (let n = 0; n < inventoryLimit; n++) ids.push(await createProduct(`${group} ${String(n).padStart(3, "0")}`));
    const twinA = await createProduct(`${group} 同名`, { unit: "袋" }), twinB = await createProduct(`${group} 同名`, { unit: "kg", domains: [] });
    const catalog = await createProduct(`${group} 登録のみ`, { tracking: "catalog_only", domains: [] });

    const filter: InventoryFilter = { ...emptyInventoryFilter, q: group };
    const url = inventoryListUrl(filter, []);
    const firstPage = await read<InventoryPage<InventoryItemDto>>(url);
    expect(firstPage).toMatchObject({ total_count: inventoryLimit + 2, has_more: true });
    expect(firstPage.items).toHaveLength(inventoryLimit);
    const rest = await read<InventoryPage<InventoryItemDto>>(`${url}&cursor=${encodeURIComponent(firstPage.next_cursor!)}`);
    expect(rest.has_more).toBe(false);
    const listed = [...firstPage.items, ...rest.items].map(item => item.product.id);
    expect(new Set(listed).size).toBe(inventoryLimit + 2);
    expect(listed).toEqual(expect.arrayContaining([...ids, twinA, twinB]));
    expect(listed).not.toContain(catalog);
    // Same name is not identity: both twins are separate rows with their own unit.
    expect([...firstPage.items, ...rest.items].filter(item => item.product.name === `${group} 同名`).map(item => item.product.unit).sort()).toEqual(["kg", "袋"]);

    const catalogOnly = await read<InventoryPage<InventoryItemDto>>(inventoryListUrl({ ...filter, tracking: "catalog_only" }, []));
    expect(catalogOnly.items.map(item => item.product.id)).toEqual([catalog]);
    const unclassified = await read<InventoryPage<InventoryItemDto>>(inventoryListUrl({ ...filter, tracking: "all", classified: "unclassified" }, []));
    expect(unclassified.items.map(item => item.product.id).sort()).toEqual([twinB, catalog].sort());

    // The first real fact starts tracking a catalog-only Product.
    await record(catalog, { kind: "receive", quantity: "1", dateMode: "unknown", position: "before_first" });
    expect((await detailOf(catalog)).state.tracking).toBe("tracked");

    // A Domain filter selects Products; it never changes their all-Domain arithmetic.
    await record(twinA, { kind: "receive", quantity: "5", position: "before_first", domains: ["household"] });
    await record(twinA, { kind: "use", quantity: "1", position: "before_first", domains: ["food"] });
    const household = await read<InventoryPage<InventoryItemDto>>(inventoryListUrl(filter, ["household"]));
    const row = household.items.find(item => item.product.id === twinA)!;
    expect(row.projection).toEqual((await detailOf(twinA)).projection);
    expect(recordedChangeText(row.projection, "袋")).toBe("+4袋");

    // Both histories past one page, and undated facts discoverable.
    const many = ids[0];
    for (const size of [inventoryLimit, 1]) {
      const detail = await detailOf(many);
      const content = ok(checkMovement(movementDraft({ kind: "receive", quantity: "1", position: "before_first" })));
      const payload = movementRecordPayload(key(), many, detail.refs, content);
      await send("inventory.movement.record", { ...payload, movements: Array.from({ length: size }, () => payload.movements[0]) });
    }
    await record(many, { kind: "use", quantity: "1", dateMode: "unknown", position: "unresolved" });
    const all = await movementsOf(many);
    expect(all).toMatchObject({ total_count: inventoryLimit + 2, has_more: true });
    const next = await read<InventoryPage<InventoryMovementDto>>(`${movementsUrl(many, allMovements)}&cursor=${encodeURIComponent(all.next_cursor!)}`);
    expect(new Set([...all.items, ...next.items].map(item => item.id)).size).toBe(inventoryLimit + 2);
    expect((await movementsOf(many, { ...allMovements, dated: "undated" })).items).toHaveLength(1);
    expect((await observationsOf(many)).total_count).toBe(0);
  }, 120000);
});
