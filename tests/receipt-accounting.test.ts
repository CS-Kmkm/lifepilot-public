import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { receiptAmounts, receiptAllocations, receiptAllocationStatus, type ReceiptDraft } from "../src/contracts/receipt-math";
import { ApplicationService } from "../src/modules/application";
import { ReceiptService } from "../src/platform/receipts";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
const item = (amount: number | null, category: "groceries" | "other" = "groceries") => ({ name: "item", raw_name: "item", amount, category, quantity: null, unit: "", uncertain: false });
const draft = (items: ReceiptDraft["items"], total = 350): ReceiptDraft => ({ date: "2026-10-08", store: "synthetic", total, adjustment: null, items, warnings: [] });
describe("partial receipt allocation", () => {
  it("keeps known prices and unknown lines separate, with exact residual totals", () => {
    const d = draft([item(100), item(null), item(200, "other")]);
    expect(receiptAmounts(d)).toEqual([100, 0, 200]);
    expect(receiptAllocations(d, "household")).toEqual([{ category: "groceries", amount: 100 }, { category: "other", amount: 250 }]);
    expect(receiptAllocationStatus(d)).toEqual({ known: 300, residual: 50, problem: null });
  });
  it("rejects discounts that make the unclassified remainder negative until explicitly corrected", () => {
    expect(receiptAmounts(draft([item(400), item(-50)]))).toBeNull();
    expect(receiptAmounts(draft([item(350)]))).toEqual([350]);
    expect(receiptAmounts(draft([item(null), item(-10)]))).toEqual([0, 0]);
    expect(receiptAllocations(draft([]), "groceries")).toEqual([{ category: "other", amount: 350 }]);
  });
});
const store = new EmbeddedPostgresStore();
const app = new ApplicationService(store, { credentialSecret: "synthetic-expiry-secret-123456789" });
const now = new Date("2026-10-08T03:00:00Z");
afterAll(() => store.close());
async function fixture(quantity = 0, expiry: string | null = null) {
  const owner = randomUUID();
  const send = async (kind: string, payload: Record<string, unknown>) => app.execute(owner, { kind, payload, operation_key: randomUUID(), expected_version: (await store.read(owner)).revision }, now);
  const p = await send("product.save", { name: "item", unit: "個", quantity, expiry, threshold: 0 });
  const purchase = async (date: string | null) => { const s = await send("shopping.add", { product_id: p.id, quantity: 1 }); await send("shopping.purchase", { id: s.id, date: "2026-10-08", amount: 100, category: "groceries", store: "synthetic", expiry: date }); return s.id!; };
  return { owner, send, p, purchase, product: async () => (await store.read(owner)).lifestyle.products[0] };
}
describe("purchase expiry cancellation", () => {
  it.each([[0, 1, "2026-10-15", "2026-10-20"], [1, 0, "2026-10-15", "2026-10-20"], [0, 1, "2026-10-20", "2026-10-15"], [1, 0, "2026-10-20", "2026-10-15"]] as const)("restores zero-stock baseline in cancellation order %j", async (first, second, a, b) => {
    const f = await fixture(0, "2026-10-09"), ids = [await f.purchase(a), await f.purchase(b)];
    await f.send("shopping.revert", { id: ids[first] });
    expect((await f.product()).expiry).toBe(first === 0 ? b : a);
    await f.send("shopping.delete", { id: ids[first] });
    await f.send("shopping.revert", { id: ids[second] });
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: "2026-10-09", expiry_uncertain: false });
  });
  it.each([[0, 1], [1, 0]] as const)("does not mistake an earlier rollback for a manual baseline after a third purchase: %j %j", async (first, second) => {
    const f = await fixture(0, "2026-10-09"), a = await f.purchase("2026-10-15"), b = await f.purchase("2026-10-20");
    await f.send("shopping.revert", { id: a }); await f.send("shopping.delete", { id: a });
    const c = await f.purchase("2026-10-25"), remaining = [b, c];
    const backup = await app.exportData(f.owner, now);
    expect(backup.state.lifestyle.stock_events.find(e => e.kind === "reverse" && e.ref === a)).toMatchObject({ expiry_before: "2026-10-15", expiry_after: "2026-10-20" });
    await app.restore(f.owner, backup, randomUUID(), (await store.read(f.owner)).revision, now);
    await f.send("shopping.revert", { id: remaining[first] }); await f.send("shopping.delete", { id: remaining[first] });
    expect((await f.product()).expiry).toBe(first === 0 ? "2026-10-25" : "2026-10-20");
    await f.send("shopping.revert", { id: remaining[second] });
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: "2026-10-09", expiry_uncertain: false });
  });
  it("preserves an explicit manual expiry edit after rollback and before a third purchase", async () => {
    const f = await fixture(0, "2026-10-09"), a = await f.purchase("2026-10-15"), b = await f.purchase("2026-10-20");
    await f.send("shopping.revert", { id: a }); await f.send("shopping.delete", { id: a });
    await f.send("product.save", { id: f.p.id, name: "item", unit: "個", quantity: 1, expiry: "2026-11-01", threshold: 0 });
    const c = await f.purchase("2026-11-05");
    await f.send("shopping.revert", { id: c }); await f.send("shopping.delete", { id: c });
    await f.send("shopping.revert", { id: b });
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: "2026-11-01", expiry_uncertain: false });
  });
  it.each([[0, 1, "both"], [1, 0, "both"], [0, 1, "older"], [1, 0, "older"], [0, 1, "newer"], [1, 0, "newer"]] as const)("rolls legacy/mixed cancelled chains back to baseline: %j %j %s", async (first, second, mode) => {
    const f = await fixture(0, "2026-10-09"), ids = [await f.purchase("2026-10-15"), await f.purchase("2026-10-20")];
    await store.transact(f.owner, state => {
      const purchases = state.lifestyle.stock_events.filter(e => e.kind === "purchase");
      for (const [index, event] of purchases.entries()) if (mode === "both" || mode === "older" && index === 0 || mode === "newer" && index === 1) {
        delete event.purchase_expiry; delete event.purchase_expiry_replaced;
      }
    });
    await f.send("shopping.revert", { id: ids[first] });
    expect(await f.product()).toMatchObject(first === 1
      ? { quantity: 1, expiry: "2026-10-15", expiry_uncertain: false }
      : mode === "older"
        ? { quantity: 1, expiry: "2026-10-20", expiry_uncertain: false }
        : { quantity: 1, expiry: "2026-10-15", expiry_uncertain: true });
    await f.send("shopping.delete", { id: ids[first] });
    await f.send("shopping.revert", { id: ids[second] });
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: "2026-10-09", expiry_uncertain: false });
  });
  it.each([[0, 1], [1, 0]] as const)("preserves a manual expiry baseline between purchases in cancellation order %j %j", async (first, second) => {
    const f = await fixture(0, "2026-10-09"), a = await f.purchase("2026-10-15");
    await f.send("product.save", { id: f.p.id, name: "item", unit: "個", quantity: 1, expiry: "2026-11-01", threshold: 0 });
    const b = await f.purchase("2026-11-05"), ids = [a, b];
    await f.send("shopping.revert", { id: ids[first] });
    expect(await f.product()).toMatchObject({ quantity: 1, expiry: "2026-11-01", expiry_uncertain: false });
    await f.send("shopping.delete", { id: ids[first] });
    await f.send("shopping.revert", { id: ids[second] });
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: "2026-11-01", expiry_uncertain: false });
  });
  it("starts a new expiry baseline after a purchase replaces discarded stock", async () => {
    const f = await fixture(); await f.purchase("2026-10-15");
    await f.send("product.save", { id: f.p.id, name: "item", unit: "個", quantity: 1, expiry: "2026-10-10", threshold: 0 });
    await f.send("product.discard", { id: f.p.id, quantity: 1 });
    const b = await f.purchase("2026-10-20"); await f.purchase("2026-10-25");
    await f.send("shopping.revert", { id: b });
    expect(await f.product()).toMatchObject({ quantity: 1, expiry: "2026-10-25", expiry_uncertain: false });
  });
  it("stops legacy chain rollback at a manual expiry baseline between purchases", async () => {
    const f = await fixture(), a = await f.purchase("2026-10-15");
    await f.send("product.save", { id: f.p.id, name: "item", unit: "個", quantity: 1, expiry: "2026-11-01", threshold: 0 });
    const b = await f.purchase("2026-11-05");
    await store.transact(f.owner, state => { for (const event of state.lifestyle.stock_events) if (event.kind === "purchase") { delete event.purchase_expiry; delete event.purchase_expiry_replaced; } });
    await f.send("shopping.revert", { id: a }); await f.send("shopping.delete", { id: a });
    await f.send("shopping.revert", { id: b });
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: "2026-11-01", expiry_uncertain: false });
  });
  it("retains pre-purchase stock expiry and later manual changes", async () => {
    const f = await fixture(2, "2026-10-10"), id = await f.purchase("2026-10-09");
    await f.send("shopping.revert", { id }); expect((await f.product()).expiry).toBe("2026-10-10");
    await f.send("shopping.delete", { id }); const newer = await f.purchase("2026-10-08");
    await f.send("product.save", { id: f.p.id, name: "item", unit: "個", quantity: (await f.product()).quantity, expiry: "2026-11-01", threshold: 0 });
    await f.send("shopping.revert", { id: newer }); expect((await f.product()).expiry).toBe("2026-11-01");
  });
  it("round-trips incoming expiry evidence and batch tombstones through restore", async () => {
    const f = await fixture(), a = await f.purchase("2026-10-12"), b = await f.purchase(null);
    const backup = await app.exportData(f.owner, now);
    await f.send("shopping.revert", { id: a }); await f.send("shopping.delete", { id: a });
    await f.send("shopping.revert", { id: b }); await f.send("shopping.delete", { id: b });
    await app.restore(f.owner, backup, randomUUID(), (await store.read(f.owner)).revision, now);
    expect(await f.product()).toMatchObject({ quantity: 0, expiry: null, expiry_uncertain: true });
  });
});

it("records a known inventory line at its exact price while leaving unknown items in the residual", async () => {
  const f = await fixture();
  const receipts = new ReceiptService(store);
  const upload = await receipts.upload(f.owner, { name: "synthetic.png", mime: "image/png", bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=", "base64"), operation_key: randomUUID(), expected_revision: (await store.read(f.owner)).revision }, now);
  const d = draft([item(100), item(null)], 150);
  const confirmation = { id: upload.receipt.id, receipt_version: 1, draft: d, category: "groceries", use_details: true, account_id: null, link_id: null, duplicate_acknowledged: false, confirmed: true };
  await expect(f.send("receipt.confirm", { ...confirmation, stocks: [{ index: 1, product_id: f.p.id, quantity: 1, unit: "個", expiry: null }] })).rejects.toThrow("金額");
  await f.send("receipt.confirm", { ...confirmation, stocks: [{ index: 0, product_id: f.p.id, quantity: 1, unit: "個", expiry: null }] });
  const life = (await store.read(f.owner)).lifestyle;
  expect(life.products[0].quantity).toBe(1);
  expect(life.expenses.map(e => [e.amount, e.category])).toEqual([[100, "groceries"], [50, "other"]]);
});
