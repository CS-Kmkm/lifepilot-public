import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { emptyState } from "../src/contracts/domain";
import type { ReceiptDraft } from "../src/contracts/receipt-math";
import { convertReceiptQuantity, receiptSuggestions, type ReceiptMapping } from "../src/contracts/receipt-suggestions";
import { learnReceiptMappings, receiptMappingTombstones } from "../src/modules/application/receipt-mappings";
import { ApplicationService } from "../src/modules/application";
import { ReceiptService } from "../src/platform/receipts";
import { EmbeddedPostgresStore } from "../src/platform/database/store";

const now = new Date("2026-10-08T03:00:00Z");
const product = { id: randomUUID(), version: 1, name: "牛乳500ml", unit: "ml", quantity: 0, expiry: null, threshold: 0, confirmed_at: now.toISOString() };
const draft: ReceiptDraft = { date: "2026-10-08", store: "テスト店", total: 200, adjustment: 0, warnings: [], items: [{ name: "牛乳500ml", raw_name: "牛乳５００ｍｌ", amount: 200, category: "groceries", quantity: 0.5, unit: "L", uncertain: false }] };
const mapping: ReceiptMapping = { id: randomUUID(), version: 1, store: draft.store, name: "店内牛乳500ml", raw_name: "店内牛乳", source_unit: "本", product_id: product.id, unit: "ml", factor: 500, confirmed_at: now.toISOString() };

describe("conservative receipt inventory proposals", () => {
  it("normalizes width and case but retains pack sizes and digits", () => {
    expect(receiptSuggestions(draft, [{ ...product, name: " 牛乳５００ＭＬ " }])[0][0].quantity).toBe(500);
    expect(receiptSuggestions(draft, [{ ...product, name: "牛乳1000ml" }])[0]).toEqual([]);
  });
  it("converts only explicit matching units or compatible physical units", () => {
    expect(convertReceiptQuantity(2, "kg", "g")).toBe(2000);
    expect(convertReceiptQuantity(2, "袋", "個")).toBeNull();
    expect(convertReceiptQuantity(null, "個", "個")).toBeNull();
    expect(convertReceiptQuantity(1, "", "個")).toBeNull();
    expect(convertReceiptQuantity(1, "g", "ml")).toBeNull();
    expect(convertReceiptQuantity(0.1, "g", "kg")).toBeNull();
  });
  it("uses confirmed mappings only for identical store, source unit and pack-sensitive names", () => {
    const mapped = { ...draft, items: [{ ...draft.items[0], name: mapping.name, raw_name: mapping.raw_name, quantity: 2, unit: "本" }] };
    expect(receiptSuggestions(mapped, [product], [mapping])[0][0].quantity).toBe(1000);
    expect(receiptSuggestions({ ...mapped, store: "別店" }, [product], [mapping])[0]).toEqual([]);
    expect(receiptSuggestions({ ...mapped, items: [{ ...mapped.items[0], unit: "パック" }] }, [product], [mapping])[0]).toEqual([]);
    expect(receiptSuggestions({ ...mapped, items: [{ ...mapped.items[0], name: "店内牛乳1000ml" }] }, [product], [mapping])[0]).toEqual([]);
  });
  it("keeps ambiguity and unknown quantities explicit; shopping plans never fill purchase quantities", () => {
    const p2 = { ...product, id: randomUUID() };
    const rows = receiptSuggestions({ ...draft, items: [{ ...draft.items[0], quantity: null }] }, [p2, product], [], [{ id: randomUUID(), version: 1, product_id: product.id, quantity: 10, status: "needed", expense_id: null }]);
    expect(rows[0]).toHaveLength(2); expect(rows[0].every(s => s.quantity === null)).toBe(true);
    expect(rows).toEqual(receiptSuggestions({ ...draft, items: [{ ...draft.items[0], quantity: null }] }, [product, p2], [], [{ id: randomUUID(), version: 1, product_id: product.id, quantity: 10, status: "needed", expense_id: null }]));
  });
  it("never proposes or learns adjustments, unknown/zero/negative amounts", () => {
    for (const amount of [null, 0, -10]) expect(receiptSuggestions({ ...draft, items: [{ ...draft.items[0], amount }] }, [product])[0]).toEqual([]);
    const state = emptyState(); state.lifestyle.products.push(product);
    learnReceiptMappings(state, { ...draft, items: [{ ...draft.items[0], name: "値引", amount: -10 }] }, [{ index: 0, product_id: product.id, quantity: 1, unit: "ml", expiry: null }], now);
    expect(state.receipt_mappings).toEqual([]);
  });
  it("never learns a quantity ratio from an unknown source quantity or unit", () => {
    const state = emptyState(); state.lifestyle.products.push(product);
    learnReceiptMappings(state, { ...draft, items: [{ ...draft.items[0], quantity: null, unit: "" }] }, [{ index: 0, product_id: product.id, quantity: 500, unit: "ml", expiry: null }], now);
    expect(state.receipt_mappings![0].factor).toBeNull();
    expect(receiptSuggestions({ ...draft, items: [{ ...draft.items[0], quantity: null, unit: "" }] }, [product], state.receipt_mappings)[0][0].quantity).toBeNull();
  });
  it("removes mappings for deleted IDs and deleted products", () => {
    const state = emptyState(); state.lifestyle.products.push(product); state.receipt_mappings = [mapping];
    receiptMappingTombstones(state, new Set([product.id])); expect(state.receipt_mappings).toEqual([]);
  });
  it("invalidates and tombstones learned conversions when an inventory unit changes", () => {
    const state = emptyState(); state.lifestyle.products.push({ ...product, unit: "本" }); state.receipt_mappings = [mapping];
    receiptMappingTombstones(state, new Set()); expect(state.receipt_mappings).toEqual([]); expect(state.deleted_ids).toContain(mapping.id);
  });
  it("does not learn last-row-wins mappings from conflicting reviews of identical receipt lines", () => {
    const state = emptyState(); const other = { ...product, id: randomUUID() }; state.lifestyle.products.push(product, other);
    const conflicting = { ...draft, items: [draft.items[0], draft.items[0]] };
    learnReceiptMappings(state, conflicting, [{ index: 0, product_id: product.id, quantity: 500, unit: "ml", expiry: null }, { index: 1, product_id: other.id, quantity: 500, unit: "ml", expiry: null }], now);
    expect(state.receipt_mappings).toEqual([]);
  });
  it("allows positive discounted merchandise and warns for review", () => {
    const discounted = { ...draft, items: [{ ...draft.items[0], name: "トマト（値引）" }] };
    const p = { ...product, name: "トマト（値引）" };
    const result = receiptSuggestions(discounted, [p]);
    expect(result[0]).toHaveLength(1); expect(result[0][0].evidence.some(e => e.includes("実際の商品行"))).toBe(true);
    const state = emptyState(); state.lifestyle.products.push(p);
    learnReceiptMappings(state, discounted, [{ index: 0, product_id: p.id, quantity: 500, unit: "ml", expiry: null }], now);
    expect(state.receipt_mappings).toHaveLength(1);
  });
  it("skips new learning at the mapping cap while updating existing mappings", () => {
    const state = emptyState(); state.lifestyle.products.push(product);
    state.receipt_mappings = Array.from({ length: 10000 }, (_, i) => ({ ...mapping, id: randomUUID(), name: `商品${i}` }));
    const stock = [{ index: 0, product_id: product.id, quantity: 500, unit: "ml", expiry: null }];
    expect(() => learnReceiptMappings(state, draft, stock, now)).not.toThrow(); expect(state.receipt_mappings).toHaveLength(10000);
    const existing = state.receipt_mappings[0];
    learnReceiptMappings(state, { ...draft, items: [{ ...draft.items[0], name: existing.name, raw_name: existing.raw_name, unit: existing.source_unit }] }, stock, now);
    expect(state.receipt_mappings[0].version).toBe(2); expect(state.receipt_mappings).toHaveLength(10000);
  });
  it("indexes a synthetic 10000-product and 10000-mapping set for many-item proposals", () => {
    const products = Array.from({ length: 10000 }, (_, i) => ({ ...product, id: `${i}`, name: `商品${i}` }));
    const mappings = products.map((p, i) => ({ ...mapping, id: `${i}`, product_id: p.id, name: `表記${i}` }));
    const items = Array.from({ length: 300 }, (_, i) => ({ ...draft.items[0], name: `商品${i}` }));
    const rows = receiptSuggestions({ ...draft, items }, products, mappings);
    expect(rows).toHaveLength(300); expect(rows.every(r => r.length === 1)).toBe(true);
  });
});

const store = new EmbeddedPostgresStore();
const app = new ApplicationService(store, { credentialSecret: "synthetic-receipt-inventory-secret-123456789" });
afterAll(() => store.close());
it("learns atomically with purchases, permits correction, preserves export and tombstones across restore and clear", async () => {
  const owner = randomUUID();
  const run = async (kind: string, payload: Record<string, unknown>) => app.execute(owner, { kind, payload, operation_key: randomUUID(), expected_version: (await store.read(owner)).revision }, now);
  const p = await run("product.save", { name: product.name, unit: "ml", quantity: 0, expiry: null, threshold: 0 });
  const receipts = new ReceiptService(store, () => { throw new Error("No external analysis needed"); });
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=", "base64");
  const uploaded = await receipts.upload(owner, { name: "synthetic.png", mime: "image/png", bytes: image, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now);
  const payload = { id: uploaded.receipt.id, receipt_version: 1, draft: { ...draft, items: [{ ...draft.items[0], name: "トマト（値引）" }] }, category: "groceries", use_details: true, account_id: null, link_id: null, duplicate_acknowledged: false, confirmed: true, stocks: [{ index: 0, product_id: p.id, quantity: 500, unit: "ml", expiry: null }] };
  await expect(run("receipt.confirm", { ...payload, stocks: [...payload.stocks, { index: 9, product_id: p.id, quantity: 1, unit: "ml", expiry: null }] })).rejects.toThrow();
  expect((await store.read(owner)).receipt_mappings).toEqual([]);
  await run("receipt.confirm", payload);
  let state = await store.read(owner); expect(state.receipt_mappings).toHaveLength(1); expect(state.receipt_mappings![0].factor).toBe(1000); expect(state.lifestyle.products[0].quantity).toBe(500);
  const id = state.receipt_mappings![0].id;
  await run("receipt.mapping.edit", { id, product_id: p.id, unit: "ml", factor: null });
  expect((await store.read(owner)).receipt_mappings![0].factor).toBeNull();
  const exported = await app.exportData(owner, now);
  expect(exported.state.receipt_mappings![0].id).toBe(id);
  await run("receipt.mapping.delete", { id });
  state = await store.read(owner);
  await app.restore(owner, exported, randomUUID(), state.revision, now);
  expect((await store.read(owner)).receipt_mappings).toEqual([]);
  await run("data.clear", { confirmation: "DELETE" }); expect((await store.read(owner)).receipt_mappings).toEqual([]);
}, 30000);
