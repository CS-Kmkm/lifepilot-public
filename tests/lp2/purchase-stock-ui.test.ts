import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { domains } from "@/lp2/types";
import type { InventoryObservationDto, InventoryPage } from "@/contracts/lp2-inventory";
import { DomainError } from "@/contracts/domain";
import {
  buildPurchase, draftFromPurchase, emptyLine, productsOfLines, purchaseCorrectPayload, purchaseCreatePayload, purchaseDiffRows, receivingProducts, withEffect, withKind, withProduct,
  type LineDraft, type ProductChoice, type PurchaseContent, type PurchaseDraft,
} from "@/features/lp2/resources/purchase";
import {
  appendHistory, basisDrift, historyOf, observationsUrl, observationText, stockSummary, type StockBasis, type StockBasisState, type StockPosition,
} from "@/features/lp2/resources/purchaseStock";
import type { PurchaseFacts } from "@/features/lp2/resources/resourceApi";
import { Lp2InventoryService } from "@/lp2/inventory";
import { Lp2Service } from "@/lp2/service";
import { EmbeddedLp2Store } from "@/lp2/store";

// Purchase stock decisions: receive/none independent of quantity, one original state ref per existing
// receiving Product, explicit placement (cancelled anchors included) and the correction limits. The pure
// part builds payloads from hand-made bases; the service part reads real inventory DTOs and sends the
// built payloads to the real Commands of an embedded database.

const ids = { rice: randomUUID(), twin: randomUUID(), coat: randomUUID(), state: randomUUID(), twinState: randomUUID(), anchor: randomUUID() };
const rice: ProductChoice = { id: ids.rice, name: "米", unit: "袋", kind: "material" };
const twin: ProductChoice = { id: ids.twin, name: "米", unit: "袋", kind: "material" };
const coat: ProductChoice = { id: ids.coat, name: "コート", unit: "着", kind: "durable" };
const catalog = new Map([rice, twin, coat].map(item => [item.id, item]));
const ready = (id: string, revision: number, observations: number, settled = true): StockBasisState =>
  ({ kind: "ready", ref: { type: "inventory_state", id, revision }, observations, settled });
const draftOf = (lines: Partial<LineDraft>[]): PurchaseDraft =>
  ({ title: "店", dateKnown: true, date: "2026-10-20", paidTotal: "", lines: lines.map((line, index) => ({ ...emptyLine(`l${index}`, []), name: "品", quantity: "1", amount: "100", ...line })) });
/** A line on an existing Product as the form makes it; its uid comes from its place in draftOf. */
function onExisting(product: ProductChoice, patch: Partial<LineDraft> = {}): Partial<LineDraft> {
  const { uid: _uid, ...line } = withProduct(emptyLine("x", []), product);
  return { ...line, quantity: "1", amount: "100", ...patch };
}
/** The payload as the Command route receives it: the exact JSON body. */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
/** The purchase Query returns database strings; validate their closed Domain set for the UI DTO. */
function purchaseFacts(value: Awaited<ReturnType<Lp2Service["getPurchase"]>>): PurchaseFacts {
  return wire({ ...value, lines: value.lines.map(line => ({ ...line, domains: z.array(z.enum(domains)).parse(line.domains) })) });
}
function built(draft: PurchaseDraft, stock: ReadonlyMap<string, StockBasisState> = new Map(), mode: "create" | "correct" = "create", choices = catalog): PurchaseContent {
  const result = buildPurchase(draft, choices, stock, mode);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.value;
}

describe("purchase stock payloads (pure)", () => {
  it("a new item receives even with an unknown quantity, and none changes nothing even with a known quantity; neither sends a position or state ref", () => {
    const content = built(draftOf([{ name: "牛乳", quantityUnknown: true, quantity: "" }, { name: "電池", quantity: "4", stockEffect: "none" }]));
    const payload = wire(purchaseCreatePayload("k", content));
    expect(payload.lines).toEqual([
      { name: "牛乳", unit: "個", product_kind: "material", quantity: null, amount: 100, domains: [], stock_effect: "receive" },
      { name: "電池", unit: "個", product_kind: "material", quantity: 4, amount: 100, domains: [], stock_effect: "none" },
    ]);
    expect(payload).not.toHaveProperty("inventory_states");
  });

  it("a durable item is always none: its kind forces none, and the effect cannot be switched to receive", () => {
    const durable = withKind(emptyLine("l0", []), "durable");
    expect(durable).toMatchObject({ stockEffect: "none", position: null });
    expect(withEffect(durable, "receive")).toBe(durable);
    // Leaving the durable kind returns to the visible receive default.
    expect(withKind(durable, "material").stockEffect).toBe("receive");
    const chosen = withProduct(emptyLine("l1", []), coat);
    const payload = wire(purchaseCreatePayload("k", built(draftOf([{ ...chosen, quantity: "2", amount: "100" }, { ...durable, name: "靴", quantity: "1", amount: "100", stockEffect: "receive" }]))));
    expect(payload.lines.map(line => line.stock_effect)).toEqual(["none", "none"]);
    expect(payload.lines[0]).toEqual({ product_id: coat.id, name: "コート", unit: "着", product_kind: "durable", quantity: 2, amount: 100, domains: [], stock_effect: "none" });
    expect(payload).not.toHaveProperty("inventory_states");
  });

  it("two receive lines of one existing Product share one original state ref; a same-name Product stays a distinct id and a none line adds no ref", () => {
    const draft = draftOf([onExisting(rice), onExisting(rice, { quantityUnknown: true, quantity: "" }), onExisting(twin, { stockEffect: "none" })]);
    expect(receivingProducts(draft.lines, catalog)).toEqual([rice.id]);
    const payload = wire(purchaseCreatePayload("k", built(draft, new Map([[rice.id, ready(ids.state, 7, 0)]]))));
    expect(payload.inventory_states).toEqual([{ type: "inventory_state", id: ids.state, revision: 7 }]);
    expect(payload.lines.map(line => [line.product_id, line.stock_effect, line.stock_position ?? null])).toEqual([
      [rice.id, "receive", { kind: "before_first" }], [rice.id, "receive", { kind: "before_first" }], [twin.id, "none", null],
    ]);
    // Mixed receive + none of one Product: still exactly one ref.
    const mixed = wire(purchaseCreatePayload("k", built(draftOf([onExisting(rice), onExisting(rice, { stockEffect: "none" })]), new Map([[rice.id, ready(ids.state, 7, 0)]]))));
    expect(mixed.inventory_states).toEqual([{ type: "inventory_state", id: ids.state, revision: 7 }]);
    expect(mixed.lines[1]).not.toHaveProperty("stock_position");
    // none-only on an existing Product: no context at all.
    const noneOnly = wire(purchaseCreatePayload("k", built(draftOf([onExisting(rice, { stockEffect: "none" })]))));
    expect(noneOnly).not.toHaveProperty("inventory_states");
    expect(noneOnly.lines[0]).not.toHaveProperty("stock_position");
  });

  it("an observed Product needs an explicit placement; a cancelled anchor or unresolved is accepted, nothing is defaulted from a date", () => {
    const stock = new Map([[rice.id, ready(ids.state, 3, 2)]]);
    const missing = buildPurchase(draftOf([onExisting(rice)]), catalog, stock);
    expect(missing).toEqual({ ok: false, errors: { "l0-stock": expect.stringContaining("前後関係を選んでください") } });
    const after: StockPosition = { kind: "after_observation", observation_id: ids.anchor };
    const payload = wire(purchaseCreatePayload("k", built(draftOf([onExisting(rice, { position: after }), onExisting(rice, { position: { kind: "unresolved" } })]), stock)));
    expect(payload.lines.map(line => line.stock_position)).toEqual([after, { kind: "unresolved" }]);
    expect(payload.inventory_states).toHaveLength(1);
    // A never-observed Product cannot be placed after a confirmation it does not have.
    expect(buildPurchase(draftOf([onExisting(rice, { position: after })]), catalog, new Map([[rice.id, ready(ids.state, 3, 0)]])).ok).toBe(false);
  });

  it("a loading, failed or not yet re-confirmed basis blocks the save instead of counting as no confirmations", () => {
    for (const state of [undefined, { kind: "loading" } as const, { kind: "failed" } as const, ready(ids.state, 3, 0, false)]) {
      const result = buildPurchase(draftOf([onExisting(rice)]), catalog, new Map(state ? [[rice.id, state]] : []));
      expect(result.ok, JSON.stringify(state)).toBe(false);
      expect(Object.keys((result as { errors: object }).errors)).toEqual(["l0-stock"]);
    }
  });

  it("changing the Product or the effect drops the placement but keeps the typed quantity, amount and Domains", () => {
    const line: LineDraft = { ...onExisting(rice, { quantity: "3", amount: "450", domains: ["food"], position: { kind: "unresolved" } }) } as LineDraft;
    expect(withProduct(line, twin)).toMatchObject({ productId: twin.id, quantity: "3", amount: "450", domains: ["food"], stockEffect: "receive", position: null });
    expect(withProduct(line, null)).toMatchObject({ productId: "", quantity: "3", position: null });
    expect(withEffect(line, "none")).toMatchObject({ stockEffect: "none", position: null, quantity: "3" });
  });

  it("history pages append in order, a changed total is drift, and every page asks for cancelled confirmations too", () => {
    const observation = (sequence: number, status = "active"): InventoryObservationDto => ({
      id: `o${sequence}`, type: "stock_observation", product_id: rice.id, status, certainty: "user_confirmed", source_item_id: null, revision: 1, ref: { type: "stock_observation", id: `o${sequence}`, revision: 1 },
      sequence, value: { kind: "exact", quantity: "2.500000" }, observed_on: null, introduction_revision: sequence, covered_through_revision: sequence - 1, domains: [], is_base: false,
    });
    const page = (items: InventoryObservationDto[], total: number, more: boolean): InventoryPage<InventoryObservationDto> => ({ items, total_count: total, has_more: more, next_cursor: more ? "c2" : null });
    const first = historyOf(page([observation(3), observation(2)], 3, true));
    expect(first.cursor).toBe("c2");
    const next = appendHistory(first, page([observation(1, "cancelled")], 3, false));
    expect(next).toEqual({ history: { items: [observation(3), observation(2), observation(1, "cancelled")], total: 3, cursor: null }, drift: false });
    expect(appendHistory(first, page([observation(1)], 4, false)).drift).toBe(true);
    expect(observationText(observation(1, "cancelled"), "袋")).toBe("1回目の確認・日付不明・2.5袋（取消済み）");
    const url = new URL(observationsUrl(rice.id, "c2"), "http://x");
    expect(Object.fromEntries(url.searchParams)).toEqual({ product_id: rice.id, status: "all", limit: "100", cursor: "c2" });
    expect(stockSummary("receive", null)).toBe("在庫に入れる");
    expect(stockSummary("none", { kind: "unresolved" })).toBe("在庫に入れない");
  });
});

describe("purchase stock decisions against the real Commands (embedded database)", () => {
  let store: EmbeddedLp2Store, service: Lp2Service, inventory: Lp2InventoryService;
  beforeAll(async () => { store = new EmbeddedLp2Store(); await store.initialize(); service = new Lp2Service(store); inventory = new Lp2InventoryService(store); }, 120_000);
  afterAll(async () => { await store?.close(); });

  const observe = async (owner: string, productId: string, quantity: number) => {
    const value = { kind: "exact", quantity } as const;
    const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: productId, value });
    return (await inventory.recordCurrentObservation(owner, { operation_key: randomUUID(), product_id: productId, covers_all_recorded_actuals: true, value, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement })).observation_id;
  };
  it("carries a paid total from the form to the Command and back into a correction draft", async () => {
    const owner = randomUUID(), draft = { ...draftOf([{ amount: "800", stockEffect: "none" }, { amount: "200", stockEffect: "none" }]), paidTotal: "950" };
    expect(buildPurchase({ ...draft, paidTotal: "九百" }, catalog)).toMatchObject({ ok: false, errors: { paidTotal: expect.any(String) } });
    const content = built(draft);
    expect(content.paid_total).toBe(950);
    const result = await service.createPurchase(owner, wire(purchaseCreatePayload(randomUUID(), content)));
    const facts = await service.getPurchase(owner, result.purchase_id) as unknown as PurchaseFacts;
    expect(facts.transactions[0].amount).toBe(950);
    // A correction starts from the paid total as stored, so an untouched form keeps the discount.
    const again = draftFromPurchase(facts, "2026-10-20");
    expect(again.paidTotal).toBe("950");
    expect(purchaseCorrectPayload(randomUUID(), built(again, new Map(), "correct", new Map(productsOfLines(facts.lines).map(item => [item.id, item]))), result.purchase_id, facts.refs)).toMatchObject({ paid_total: 950 });
    // Without a difference, the draft leaves the field empty and the payload omits it.
    const plain = await service.createPurchase(owner, wire(purchaseCreatePayload(randomUUID(), built(draftOf([{ amount: "300", stockEffect: "none" }])))));
    const plainFacts = await service.getPurchase(owner, plain.purchase_id) as unknown as PurchaseFacts, plainDraft = draftFromPurchase(plainFacts, "2026-10-20");
    expect(plainDraft.paidTotal).toBe("");
    expect(purchaseCreatePayload("k", built(plainDraft, new Map(), "correct", new Map(productsOfLines(plainFacts.lines).map(item => [item.id, item]))))).not.toHaveProperty("paid_total");
  });
  const cancelObservation = async (owner: string, id: string) => {
    const impact = await inventory.previewImpact(owner, { action: "observation.cancel", observation_id: id });
    await inventory.cancelObservation(owner, { operation_key: randomUUID(), observation_id: id, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  };
  /** What the form reads for a Product: its detail and the first page of all confirmations. */
  const basisOf = async (owner: string, productId: string): Promise<StockBasis> => wire({
    detail: await inventory.getInventory(owner, productId),
    history: historyOf(await inventory.listObservations(owner, { product_id: productId, status: "all", limit: 100 })),
  });
  const stateOf = (basis: StockBasis): StockBasisState => ({ kind: "ready", ref: basis.detail.state.ref, observations: basis.detail.observation_count, settled: !basisDrift(basis) });
  /** A Product made the ordinary way: a purchase line that received it. */
  const productOf = async (owner: string, name: string): Promise<ProductChoice> => {
    const created = await service.createPurchase(owner, { operation_key: randomUUID(), title: "用意", purchased_on: null, lines: [{ name, unit: "袋", product_kind: "material", quantity: 1, amount: 0, domains: [] }] });
    return productsOfLines(purchaseFacts(await service.getPurchase(owner, created.purchase_id)).lines)[0];
  };
  const codeOf = async (work: () => Promise<unknown>) => {
    try { await work(); } catch (error) { if (error instanceof DomainError) return error.code; throw error; }
    throw new Error("expected a refusal");
  };

  it("one ref and one state bump for two receipts; after a cancelled anchor adds the amount, before-first stays historical, none adds nothing; a stale basis refuses and the same key replays", async () => {
    const owner = randomUUID(), flour = await productOf(owner, "小麦粉"), choices = new Map([[flour.id, flour]]);
    await observe(owner, flour.id, 5);
    const cancelled = await observe(owner, flour.id, 9);
    await cancelObservation(owner, cancelled);
    const basis = await basisOf(owner, flour.id);
    expect(basis.detail.observation_count).toBe(2);
    expect(basis.history.items.map(item => [item.id, item.status])).toContainEqual([cancelled, "cancelled"]);
    const draft = draftOf([
      onExisting(flour, { quantity: "3", amount: "300", position: { kind: "after_observation", observation_id: cancelled } }),
      onExisting(flour, { quantity: "4", amount: "400", position: { kind: "before_first" } }),
      onExisting(flour, { quantity: "10", amount: "50", stockEffect: "none" }),
    ]);
    const payload = wire(purchaseCreatePayload(randomUUID(), built(draft, new Map([[flour.id, stateOf(basis)]]), "create", choices)));
    expect(payload.inventory_states).toEqual([basis.detail.state.ref]);
    const result = await service.createPurchase(owner, payload);
    expect(result.inventory_refs).toEqual([{ ...basis.detail.state.ref, revision: basis.detail.state.ref.revision + 1 }]);
    const facts = await service.getPurchase(owner, result.purchase_id);
    expect(facts.transactions).toEqual([expect.objectContaining({ kind: "expense", amount: 750 })]);
    expect(facts.stock_movements.map(item => item.quantity).sort()).toEqual([3, 4]);
    const after = await inventory.getInventory(owner, flour.id);
    expect(after.projection.current.status).toBe("exact");
    expect(Number(after.projection.current.quantity)).toBe(8);
    expect(after.projection.historical_count).toBe(1);

    // A concurrent confirmation after the form's decision: the old basis is refused and nothing is stored.
    const stale = await basisOf(owner, flour.id);
    const second = wire(purchaseCreatePayload(randomUUID(), built(draftOf([onExisting(flour, { position: { kind: "unresolved" }, quantityUnknown: true, quantity: "" })]), new Map([[flour.id, stateOf(stale)]]), "create", choices)));
    await observe(owner, flour.id, 1);
    const counted = (await inventory.getInventory(owner, flour.id)).movement_count;
    expect(await codeOf(() => service.createPurchase(owner, second))).toBe("revision_conflict");
    expect((await inventory.getInventory(owner, flour.id)).movement_count).toBe(counted);
    // After an explicit recheck the same typed line and position are sent with the new basis.
    const rechecked = await basisOf(owner, flour.id);
    const retried = await service.createPurchase(owner, wire(purchaseCreatePayload(randomUUID(), built(draftOf([onExisting(flour, { position: { kind: "unresolved" }, quantityUnknown: true, quantity: "" })]), new Map([[flour.id, stateOf(rechecked)]]), "create", choices))));
    expect((await service.getPurchase(owner, retried.purchase_id)).stock_movements).toEqual([expect.objectContaining({ quantity: null })]);
    const unresolved = await inventory.getInventory(owner, flour.id);
    expect(unresolved.projection.current.status).toBe("unknown");
    expect(unresolved.projection.unresolved_count).toBe(1);
    // The first body again returns the original result although stock changed since.
    expect(await service.createPurchase(owner, payload)).toEqual(result);
  }, 120_000);

  it("more than 100 confirmations: the second page is reachable and its oldest confirmation is a valid anchor", async () => {
    const owner = randomUUID(), salt = await productOf(owner, "塩"), choices = new Map([[salt.id, salt]]);
    for (let n = 1; n <= 101; n++) await observe(owner, salt.id, n);
    const basis = await basisOf(owner, salt.id);
    expect(basis.history.items).toHaveLength(100);
    expect(basis.history.cursor).not.toBeNull();
    const next = appendHistory(basis.history, wire(await inventory.listObservations(owner, { product_id: salt.id, status: "all", limit: 100, cursor: basis.history.cursor! })));
    expect(next.drift).toBe(false);
    expect(next.history.items).toHaveLength(101);
    const oldest = next.history.items.at(-1)!;
    expect(oldest.sequence).toBe(1);
    const payload = wire(purchaseCreatePayload(randomUUID(), built(draftOf([onExisting(salt, { position: { kind: "after_observation", observation_id: oldest.id } })]), new Map([[salt.id, stateOf(basis)]]), "create", choices)));
    const result = await service.createPurchase(owner, payload);
    const movement = (await service.getPurchase(owner, result.purchase_id)).stock_movements[0];
    expect((await inventory.getMovement(owner, movement.id)).movement.position).toMatchObject({ kind: "after_observation", observation_id: oldest.id });
  }, 240_000);

  it("correction: a none-only line on an observed Product changes money only; turning it into a receipt is refused; an unobserved receipt keeps its stored placement", async () => {
    const owner = randomUUID(), sugar = await productOf(owner, "砂糖"), oil = await productOf(owner, "油");
    await observe(owner, sugar.id, 2);
    const choices = new Map([[sugar.id, sugar], [oil.id, oil]]);
    const oilBasis = await basisOf(owner, oil.id);
    const created = await service.createPurchase(owner, wire(purchaseCreatePayload(randomUUID(), built(draftOf([
      onExisting(sugar, { stockEffect: "none", amount: "200" }), onExisting(oil, { amount: "300", position: { kind: "unresolved" } }),
    ]), new Map([[oil.id, stateOf(oilBasis)]]), "create", choices))));
    const facts = purchaseFacts(await service.getPurchase(owner, created.purchase_id));
    const oilLine = facts.lines.find(line => line.product_id === oil.id)!, sugarLine = facts.lines.find(line => line.product_id === sugar.id)!;
    const receipt = facts.stock_movements.find(item => item.purchase_line_id === oilLine.id)!;
    const positions = new Map<string, StockPosition>([[oilLine.id, { kind: (await inventory.getMovement(owner, receipt.id)).movement.position.kind } as StockPosition]]);
    expect(positions.get(oilLine.id)).toEqual({ kind: "unresolved" });

    // The correction draft keeps each stored effect and the receipt's placement.
    const draft = draftFromPurchase(facts, "2026-10-20", positions);
    expect(draft.lines.map(line => [line.productId, line.stockEffect, line.position])).toEqual(expect.arrayContaining([[sugar.id, "none", null], [oil.id, "receive", { kind: "unresolved" }]]));
    const stock = new Map([[sugar.id, stateOf(await basisOf(owner, sugar.id))], [oil.id, stateOf(await basisOf(owner, oil.id))]]);
    const edited = { ...draft, lines: draft.lines.map(line => line.productId === sugar.id ? { ...line, amount: "250" } : line) };
    const content = built(edited, stock, "correct", choices);
    const rows = purchaseDiffRows(facts, content, positions);
    expect(rows.find(row => row.label.includes("油"))).toMatchObject({ changed: false, after: expect.stringContaining("残量確認との前後は未確定") });
    expect(rows.find(row => row.label.includes("砂糖"))).toMatchObject({ changed: true });
    const payload = wire(purchaseCorrectPayload(randomUUID(), content, facts.purchase.id, facts.refs));
    expect(payload.expected_revisions).toEqual(facts.refs.map(({ type, id, revision }) => ({ type, id, revision })));
    // Only the receiving Product's state ref, apart from the purchase refs; the observed none-only Product adds none.
    expect(payload.inventory_states).toEqual([(await basisOf(owner, oil.id)).detail.state.ref]);
    expect(payload.lines.find(line => line.product_id === sugar.id)).not.toHaveProperty("stock_position");
    const corrected = await service.correctPurchase(owner, payload);
    const after = await service.getPurchase(owner, corrected.purchase_id);
    const newReceipt = after.stock_movements.find(item => item.status === "active")!;
    expect((await inventory.getMovement(owner, newReceipt.id)).movement.position.kind).toBe("unresolved");
    expect(after.transactions.filter(item => item.status === "active")).toEqual([expect.objectContaining({ amount: 550 })]);

    // Turning the observed none line into a receipt: the form refuses it, and so does the Command.
    const again = purchaseFacts(after);
    const turned = draftFromPurchase(again, "2026-10-20", new Map([[again.lines.find(line => line.status === "active" && line.product_id === oil.id)!.id, { kind: "unresolved" }]]));
    const receiving = { ...turned, lines: turned.lines.map(line => line.productId === sugar.id ? { ...withEffect(line, "receive"), position: { kind: "before_first" } as StockPosition } : line) };
    const freshStock = new Map([[sugar.id, stateOf(await basisOf(owner, sugar.id))], [oil.id, stateOf(await basisOf(owner, oil.id))]]);
    const refusedInForm = buildPurchase(receiving, choices, freshStock, "correct");
    expect(refusedInForm.ok).toBe(false);
    expect(Object.values((refusedInForm as { errors: Record<string, string> }).errors).join()).toContain("訂正では在庫に入れられません");
    const create = built(receiving, freshStock, "create", choices);
    expect(await codeOf(() => service.correctPurchase(owner, wire(purchaseCorrectPayload(randomUUID(), create, again.purchase.id, again.refs))))).toBe("inventory_reconciliation_required");
    expect(sugarLine.stock_effect).toBe("none");
  }, 120_000);
});
