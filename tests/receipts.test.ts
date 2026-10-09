import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "../src/modules/application";
import { ReceiptService } from "../src/platform/receipts";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
import { digest } from "../src/modules/application/lifecycle";
import { duplicateExpenses, duplicateReceiptPurchases, partOfSplitReceipt, planLine, receiptAmounts, receiptDraftSchema, type ReceiptDraft, type Receipt } from "../src/contracts/receipts";
import type { Expense } from "../src/contracts/lifestyle";
import { validateReceiptStorage } from "../src/modules/application/receipts";
import { createReceiptAnalyzer, parseReceiptOutput, type ReceiptAnalyzer } from "../src/platform/receipt-providers";

// Synthetic 1x1 PNG; these tests assert transaction behavior, not OCR quality.
const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=";
const image = { name: "synthetic.png", mime: "image/png", bytes: Buffer.from(imageBase64, "base64") };
const draft: ReceiptDraft = { date: "2026-10-08", store: "テスト商店", total: 324, adjustment: 24,
  items: [{ name: "卵", raw_name: "ﾀﾏｺﾞ", amount: 100, category: "groceries", quantity: 1, unit: "パック", uncertain: false }, { name: "石けん", raw_name: "石けん", amount: 200, category: "household", quantity: 1, unit: "個", uncertain: false }], warnings: [] };
const now = new Date("2026-10-08T03:00:00Z"), secret = "synthetic-receipt-test-secret-123456789";
const store = new EmbeddedPostgresStore();
const app = new ApplicationService(store, { credentialSecret: secret });
afterAll(() => store.close());
const analyzer = (): ReceiptAnalyzer => ({ provider: "local", model: "synthetic", timeoutMs: 120_000, extract: async () => structuredClone(draft) });
function fixture(extract = analyzer) { return { owner: randomUUID(), receipts: new ReceiptService(store, extract) }; }
async function upload(owner: string, receipts: ReceiptService, original = image) { return receipts.upload(owner, { ...original, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now); }
async function originalBase64(receipts: ReceiptService, owner: string, id: string) { return Buffer.from((await receipts.original(owner, id)).bytes).toString("base64"); }
async function command(owner: string, kind: string, payload: Record<string, unknown>) { return app.execute(owner, { kind, payload, operation_key: randomUUID(), expected_version: (await store.read(owner)).revision }, now); }
function confirmation(id: string, receipt_version: number, overrides = {}) { return { id, receipt_version, draft: structuredClone(draft), category: "other", use_details: true, account_id: null, link_id: null, duplicate_acknowledged: false, stocks: [], confirmed: true, ...overrides }; }

describe("receipt workflow in PostgreSQL", () => {
  it("stores the private original once, extracts without ledger writes, then atomically confirms one categorized total", async () => {
    const { owner, receipts } = fixture(); const uploaded = await upload(owner, receipts);
    expect((await upload(owner, receipts)).receipt.id).toBe(uploaded.receipt.id);
    expect(uploaded.receipt.original).not.toHaveProperty("base64");
    const output = await receipts.analyze(owner, { id: uploaded.receipt.id, receipt_version: 1, provider: "local", external_consent: false }, now);
    expect(output.receipt?.draft.total).toBe(324); expect((await store.read(owner)).lifestyle.expenses).toHaveLength(0);
    const value = { kind: "receipt.confirm", payload: confirmation(uploaded.receipt.id, output.receipt!.version), operation_key: randomUUID(), expected_version: (await store.read(owner)).revision };
    const [a, b] = await Promise.all([app.execute(owner, value, now), app.execute(owner, value, now)]); expect(a).toEqual(b);
    const state = await store.read(owner); expect(state.lifestyle.expenses).toHaveLength(1);
    expect(state.lifestyle.expenses[0].allocations).toEqual([{ category: "groceries", amount: 108 }, { category: "household", amount: 216 }]);
    expect((await app.snapshot(owner, now)).state.receipts![0].original).not.toHaveProperty("base64");
    expect(await originalBase64(receipts, owner, uploaded.receipt.id)).toBe(imageBase64);
    await expect(receipts.original("another-owner", uploaded.receipt.id)).rejects.toThrow();
    await expect(command(owner, "receipt.confirm", confirmation(uploaded.receipt.id, state.receipts![0].version))).rejects.toThrow("登録済み");
  }, 30000);
  it("records only the confirmed total when details are unknown, and links probable duplicates without another payment", async () => {
    const { owner, receipts } = fixture(); const first = await upload(owner, receipts);
    await command(owner, "receipt.confirm", confirmation(first.receipt.id, 1, { use_details: false, draft: { ...draft, items: [], adjustment: null } }));
    const original = (await store.read(owner)).lifestyle.expenses[0];
    // Removing the original and uploading again exercises the separate expense-duplicate guard.
    await command(owner, "receipt.delete", { id: first.receipt.id, receipt_version: 2 });
    const second = await upload(owner, receipts);
    await expect(command(owner, "receipt.confirm", confirmation(second.receipt.id, 1))).rejects.toThrow("同じ日付");
    await command(owner, "receipt.confirm", confirmation(second.receipt.id, 1, { link_id: original.id }));
    expect((await store.read(owner)).lifestyle.expenses).toEqual([original]);
  });
  it("records selected stock and category remainders once, and rolls back invalid multi-line purchases", async () => {
    const { owner, receipts } = fixture();
    const product = await command(owner, "product.save", { name: "卵", unit: "パック", quantity: 0, expiry: null, threshold: 0 });
    const uploaded = await upload(owner, receipts);
    const stocks = [{ index: 0, product_id: product.id, quantity: 1, unit: "パック", expiry: null }];
    await expect(command(owner, "receipt.confirm", confirmation(uploaded.receipt.id, 1, { stocks: [...stocks, { index: 1, product_id: randomUUID(), quantity: 1, unit: "個", expiry: null }] }))).rejects.toThrow();
    expect((await store.read(owner)).lifestyle.products[0].quantity).toBe(0); expect((await store.read(owner)).lifestyle.expenses).toHaveLength(0);
    await command(owner, "receipt.confirm", confirmation(uploaded.receipt.id, 1, { stocks }));
    const state = await store.read(owner); expect(state.lifestyle.products[0].quantity).toBe(1);
    expect(state.lifestyle.expenses.reduce((s, e) => s + e.amount, 0)).toBe(324); expect(state.lifestyle.shopping[0].status).toBe("purchased");
    const bundle = await app.exportData(owner, now);
    await app.restore(owner, bundle, randomUUID(), state.revision, now);
    await command(owner, "shopping.revert", { id: state.lifestyle.shopping[0].id });
    expect((await store.read(owner)).lifestyle.products[0].quantity).toBe(0);
  });
  it.each(["edit", "delete", "restore", "clear"])("discards a late analysis result after %s", async action => {
    let resolve!: (draft: ReceiptDraft) => void, started!: () => void;
    const waiting = new Promise<void>(r => { started = r; });
    const { owner, receipts } = fixture(() => ({ ...analyzer(), extract: () => { started(); return new Promise(r => { resolve = r; }); } }));
    const r = await upload(owner, receipts);
    const request = receipts.analyze(owner, { id: r.receipt.id, receipt_version: 1, provider: "local", external_consent: false }, now);
    await waiting;
    if (action === "edit") await command(owner, "receipt.edit", { id: r.receipt.id, receipt_version: 2, draft: { ...draft, store: "本人の訂正" } });
    if (action === "delete") await command(owner, "receipt.delete", { id: r.receipt.id, receipt_version: 2 });
    if (action === "restore") { const state = await store.read(owner); await app.restore(owner, await app.exportData(owner, now), randomUUID(), state.revision, now); }
    if (action === "clear") await command(owner, "data.clear", { confirmation: "DELETE" });
    resolve(draft); expect((await request).discarded).toBe(true);
    if (action === "edit") expect((await store.read(owner)).receipts![0].draft.store).toBe("本人の訂正");
    if (action === "clear") expect((await store.read(owner)).receipts).toEqual([]);
  });
  it("clears originals completely and permits an explicit later backup restore, like other app records", async () => {
    const { owner, receipts } = fixture(); const r = await upload(owner, receipts), backup = await app.exportData(owner, now);
    await command(owner, "data.clear", { confirmation: "DELETE" });
    expect((await store.read(owner)).receipts).toEqual([]);
    await expect(receipts.original(owner, r.receipt.id)).rejects.toThrow("見つかりません");
    await app.restore(owner, backup, randomUUID(), (await store.read(owner)).revision, now);
    expect(await originalBase64(receipts, owner, r.receipt.id)).toBe(imageBase64);
  });
  it("commits two selected products and no duplicate payment", async () => {
    const { owner, receipts } = fixture();
    const egg = await command(owner, "product.save", { name: "卵", unit: "パック", quantity: 0, expiry: null, threshold: 0 });
    const soap = await command(owner, "product.save", { name: "石けん", unit: "個", quantity: 0, expiry: null, threshold: 0 });
    const r = await upload(owner, receipts);
    await command(owner, "receipt.confirm", confirmation(r.receipt.id, 1, { stocks: [{ index: 0, product_id: egg.id, quantity: 1, unit: "パック", expiry: null }, { index: 1, product_id: soap.id, quantity: 1, unit: "個", expiry: null }] }));
    const state = await store.read(owner);
    expect(state.lifestyle.products.map(p => p.quantity)).toEqual([1, 1]);
    expect(state.lifestyle.shopping.map(s => s.status)).toEqual(["purchased", "purchased"]);
    expect(state.lifestyle.expenses.map(e => e.amount).sort((a, b) => a - b)).toEqual([108, 216]);
    expect(state.receipts![0].expense_ids).toHaveLength(2);
  });
  it("recognizes a purchase split by stock lines when the same receipt is shot again, before and after deleting the original", async () => {
    const { owner, receipts } = fixture();
    const egg = await command(owner, "product.save", { name: "卵", unit: "パック", quantity: 0, expiry: null, threshold: 0 });
    const first = await upload(owner, receipts);
    await command(owner, "receipt.confirm", confirmation(first.receipt.id, 1, { stocks: [{ index: 0, product_id: egg.id, quantity: 1, unit: "パック", expiry: null }] }));
    const split = (await store.read(owner)).lifestyle.expenses;
    expect(split.map(e => e.amount).sort((a, b) => a - b)).toEqual([108, 216]);
    expect(split.every(e => e.receipt?.id === first.receipt.id && e.receipt.total === 324 && e.receipt.split)).toBe(true);
    // A re-shot or re-compressed photo has a different hash, and no single 324-yen transaction exists.
    const reshot = await upload(owner, receipts, { ...image, name: "reshot.png", bytes: Buffer.concat([image.bytes, Buffer.from([1])]) });
    await expect(command(owner, "receipt.confirm", confirmation(reshot.receipt.id, 1))).rejects.toThrow("登録済みレシート");
    await command(owner, "receipt.delete", { id: reshot.receipt.id, receipt_version: 1 });
    await command(owner, "receipt.delete", { id: first.receipt.id, receipt_version: 2 });
    // Reverting the stock purchase leaves only the 216-yen remainder, which still carries the receipt's date and total.
    await command(owner, "shopping.revert", { id: (await store.read(owner)).lifestyle.shopping[0].id });
    expect((await store.read(owner)).lifestyle.expenses.map(e => e.amount)).toEqual([216]);
    const again = await upload(owner, receipts, { ...image, name: "again.png", bytes: Buffer.concat([image.bytes, Buffer.from([2])]) });
    await expect(command(owner, "receipt.confirm", confirmation(again.receipt.id, 1))).rejects.toThrow("登録済みレシート");
    await command(owner, "receipt.confirm", confirmation(again.receipt.id, 1, { duplicate_acknowledged: true }));
    expect((await store.read(owner)).lifestyle.expenses).toHaveLength(2);
  });
  it("stocks several receipt lines of one product as separate lots, and changes a different planned quantity only when approved", async () => {
    const { owner, receipts } = fixture();
    const egg = await command(owner, "product.save", { name: "卵", unit: "パック", quantity: 0, expiry: null, threshold: 0 });
    const plan = await command(owner, "shopping.add", { product_id: egg.id, quantity: 3 });
    const r = await upload(owner, receipts);
    const twoEggs = { ...draft, items: [draft.items[0], { ...draft.items[1], name: "卵（特売）", category: "groceries" as const, unit: "パック" }] };
    const stocks = [{ index: 0, product_id: egg.id, quantity: 1, unit: "パック", expiry: "2026-10-20" }, { index: 1, product_id: egg.id, quantity: 2, unit: "パック", expiry: "2026-10-15" }];
    // Neither line has the planned 3 packs; the plan would become the first line's 1 pack, so approval is required.
    await expect(command(owner, "receipt.confirm", confirmation(r.receipt.id, 1, { draft: twoEggs, stocks }))).rejects.toThrow("購入実績に合わせるか");
    expect((await store.read(owner)).lifestyle.shopping[0]).toMatchObject({ id: plan.id, status: "needed", quantity: 3 });
    await command(owner, "receipt.confirm", confirmation(r.receipt.id, 1, { draft: twoEggs, stocks, plan_updates: [egg.id] }));
    const life = (await store.read(owner)).lifestyle;
    expect(life.products[0]).toMatchObject({ quantity: 3, expiry: "2026-10-15" });
    expect(life.shopping.map(s => [s.status, s.quantity])).toEqual([["purchased", 1], ["purchased", 2]]);
    expect(life.shopping[0].id).toBe(plan.id);
    expect(life.expenses.map(e => e.amount)).toEqual([108, 216]);
    expect(life.expenses.every(e => e.receipt?.id === r.receipt.id)).toBe(true);
  });
  it("fulfils a plan with the line of the planned quantity without changing it", async () => {
    const { owner, receipts } = fixture();
    const egg = await command(owner, "product.save", { name: "卵", unit: "パック", quantity: 0, expiry: null, threshold: 0 });
    const plan = await command(owner, "shopping.add", { product_id: egg.id, quantity: 2 });
    const r = await upload(owner, receipts);
    const twoEggs = { ...draft, items: [draft.items[0], { ...draft.items[1], name: "卵（特売）", category: "groceries" as const, unit: "パック" }] };
    await command(owner, "receipt.confirm", confirmation(r.receipt.id, 1, { draft: twoEggs, stocks: [{ index: 0, product_id: egg.id, quantity: 1, unit: "パック", expiry: null }, { index: 1, product_id: egg.id, quantity: 2, unit: "パック", expiry: null }] }));
    const life = (await store.read(owner)).lifestyle;
    expect(life.shopping.find(s => s.id === plan.id)).toMatchObject({ status: "purchased", quantity: 2 });
    expect(life.products[0].quantity).toBe(3);
  });
  it("still rejects one receipt line feeding two products", async () => {
    const { owner, receipts } = fixture();
    const egg = await command(owner, "product.save", { name: "卵", unit: "パック", quantity: 0, expiry: null, threshold: 0 });
    const r = await upload(owner, receipts);
    await expect(command(owner, "receipt.confirm", confirmation(r.receipt.id, 1, { stocks: [{ index: 0, product_id: egg.id, quantity: 1, unit: "パック", expiry: null }, { index: 0, product_id: egg.id, quantity: 1, unit: "パック", expiry: null }] }))).rejects.toThrow("同じ品目");
  });
  it("keeps 30 MiB of incompressible originals out of the state row and exports/restores them within the pilot cap", async () => {
    const { owner, receipts } = fixture();
    // Random bytes behave like camera JPEGs: PostgreSQL cannot compress them, unlike zero-filled fixtures.
    const signature = Buffer.from(imageBase64, "base64").subarray(0, 8);
    const originals = Array.from({ length: 10 }, () => Buffer.concat([signature, randomBytes(3 * 1024 * 1024 - 8)]));
    for (const bytes of originals) await upload(owner, receipts, { ...image, bytes });
    const stored = JSON.stringify(await store.read(owner));
    // Routine snapshots and commands read and rewrite only this row, so it must stay small however many images exist.
    expect(Buffer.byteLength(stored)).toBeLessThan(64 * 1024);
    expect(stored).not.toContain(originals[0].subarray(8, 64).toString("base64").slice(4, 40));
    const snapshot = await app.snapshot(owner, now);
    expect(snapshot.state.receipts).toHaveLength(10);
    expect(snapshot.state.receipts![0]).not.toHaveProperty("history");
    const bundle = await app.exportData(owner, now);
    expect(bundle.state.receipts![0].original.base64).toBe(originals[0].toString("base64"));
    expect(Buffer.byteLength(JSON.stringify({ bundle, operation_key: randomUUID(), expected_revision: snapshot.state.revision }))).toBeLessThan(50 * 1024 * 1024);
    await app.restore(owner, bundle, randomUUID(), snapshot.state.revision, now);
    const restored = await store.read(owner);
    expect(await originalBase64(receipts, owner, restored.receipts![9].id)).toBe(originals[9].toString("base64"));
    await expect(upload(owner, receipts, { ...image, bytes: Buffer.concat([signature, randomBytes(3 * 1024 * 1024 - 8)]) })).rejects.toThrow("保管上限");
  }, 120000);
  it("migrates pilot-era originals kept in the state row before read-only image and export paths use them", async () => {
    const { owner, receipts } = fixture();
    const r = await upload(owner, receipts), sha = (await store.read(owner)).receipts![0].original.sha256;
    // Recreate the first pilot's layout: bytes inside the row (no size), none in original storage.
    const saved = (await store.read(owner)).receipts![0];
    await store.transact(owner, state => { state.receipts = []; });
    expect((await store.readOriginals(owner, [sha])).size).toBe(0);
    const { size: _size, ...legacy } = saved.original;
    await store.transact(owner, state => { state.receipts = [{ ...saved, original: { ...legacy, base64: imageBase64 } as unknown as typeof saved.original }]; });
    expect(await originalBase64(receipts, owner, r.receipt.id)).toBe(imageBase64);
    expect((await app.exportData(owner, now)).state.receipts![0].original.base64).toBe(imageBase64);
    expect(JSON.stringify(await store.read(owner))).not.toContain(imageBase64);
    expect((await store.readOriginals(owner, [sha])).size).toBe(1);
  });
  it("removes originals with their receipt and on full clear", async () => {
    const { owner, receipts } = fixture();
    const first = await upload(owner, receipts), sha = (await store.read(owner)).receipts![0].original.sha256;
    expect((await store.readOriginals(owner, [sha])).size).toBe(1);
    await command(owner, "receipt.delete", { id: first.receipt.id, receipt_version: 1 });
    expect((await store.readOriginals(owner, [sha])).size).toBe(0);
    await upload(owner, receipts);
    expect((await store.readOriginals(owner, [sha])).size).toBe(1);
    await command(owner, "data.clear", { confirmation: "DELETE" });
    expect((await store.readOriginals(owner, [sha])).size).toBe(0);
  });
  it("deletion wins over old backups; image hashes, attempts and portable originals are checked", async () => {
    const { owner, receipts } = fixture(() => ({ ...analyzer(), extract: async () => { throw new Error("secret provider payload"); } }));
    const r = await upload(owner, receipts);
    const backup = await app.exportData(owner, now);
    for (let i = 0; i < 3; i++) {
      const current = (await store.read(owner)).receipts![0];
      const result = await receipts.analyze(owner, { id: current.id, receipt_version: current.version, provider: "local", external_consent: false }, now);
      expect(result.receipt?.status).toBe("failed"); expect(result.receipt?.error).not.toContain("secret");
    }
    const state = await store.read(owner);
    await expect(receipts.analyze(owner, { id: r.receipt.id, receipt_version: state.receipts![0].version, provider: "local", external_consent: false }, now)).rejects.toThrow("3回");
    await command(owner, "receipt.delete", { id: r.receipt.id, receipt_version: state.receipts![0].version });
    await app.restore(owner, backup, randomUUID(), (await store.read(owner)).revision, now);
    expect((await store.read(owner)).receipts).toHaveLength(0);
    const corrupt = structuredClone(backup); corrupt.state.receipts![0].original.sha256 = "0".repeat(64); corrupt.manifest.sha256 = digest(corrupt.state);
    await expect(app.restore(owner, corrupt, randomUUID(), (await store.read(owner)).revision, now)).rejects.toThrow("ハッシュ");
  });
});

describe("receipt purchase matching", () => {
  const receiptId = randomUUID(), provenance = { id: receiptId, date: "2026-10-08", total: 324 };
  const expense = (amount: number, extra: Partial<Expense> = {}): Expense => ({ id: randomUUID(), version: 1, date: "2026-10-08", title: "t", amount, category: "groceries", store: "テスト商店", status: "paid", shopping_id: null, receipt: provenance, ...extra });
  it("keeps a split purchase listed even when one part was edited to the receipt total, and refuses linking to that part", () => {
    const edited = expense(324), rest = expense(216);
    expect(duplicateExpenses([edited, rest], draft)).toEqual([edited]);
    expect(duplicateReceiptPurchases([edited, rest], [], draft, randomUUID())).toEqual([{ receipt_id: receiptId, store: "テスト商店", amount: 324, transactions: 2 }]);
    expect(partOfSplitReceipt([edited, rest], edited)).toBe(true);
    // A receipt recorded as one transaction is offered for linking instead of being listed twice.
    // A recorded split stays a part after the other parts are reverted and the remainder is corrected to the total.
    const remainder = expense(324, { receipt: { ...provenance, split: true } });
    expect(duplicateReceiptPurchases([remainder], [], draft, randomUUID())).toHaveLength(1);
    expect(partOfSplitReceipt([remainder], remainder)).toBe(true);
    const whole = expense(324);
    expect(duplicateReceiptPurchases([whole], [], draft, randomUUID())).toEqual([]);
    expect(partOfSplitReceipt([whole], whole)).toBe(false);
  });
  it("matches provenance after a part was cancelled or its amount changed", () => {
    expect(duplicateReceiptPurchases([expense(100, { status: "cancelled" }), expense(200)], [], draft, randomUUID())).toHaveLength(1);
    expect(duplicateReceiptPurchases([expense(200)], [], { ...draft, total: 325 }, randomUUID())).toEqual([]);
  });
  it("fulfils a plan with the planned quantity, else the earliest receipt line regardless of selection order", () => {
    expect(planLine([{ index: 1, quantity: 2 }, { index: 0, quantity: 1 }], 1).index).toBe(0);
    expect(planLine([{ index: 1, quantity: 2 }, { index: 0, quantity: 1 }], 3).index).toBe(0);
    expect(planLine([{ index: 0, quantity: 1 }, { index: 1, quantity: 2 }], 2).index).toBe(1);
  });
});

describe("extraction boundaries", () => {
  it("bounds serialized receipt metadata and history as well as images", () => {
    const largeItem = { ...draft.items[0], name: "字".repeat(200), raw_name: "字".repeat(200) };
    const largeDraft = { ...draft, items: Array.from({ length: 100 }, () => largeItem) };
    const record = { original: { name: "a.png", mime: "image/png", sha256: "0".repeat(64), size: 1 }, draft: largeDraft, extracted: largeDraft, history: Array.from({ length: 10 }, () => ({ at: now.toISOString(), action: "edited", draft: largeDraft })) } as Receipt;
    expect(() => validateReceiptStorage(Array.from({ length: 40 }, () => record))).toThrow("保管上限");
  });
  it("keeps unknowns unknown and apportions known tax without losing yen", () => {
    expect(receiptAmounts(draft)).toEqual([108, 216]);
    expect(receiptAmounts({ ...draft, adjustment: null })).toBeNull();
    expect(receiptAmounts({ ...draft, total: 325 })).toBeNull();
    expect(receiptAmounts({ ...draft, total: 301, adjustment: 1 })).toEqual([100, 201]);
    expect(parseReceiptOutput({ ...draft, date: "2026-02-30" }).date).toBeNull();
    // Small local models write Japanese dates despite the schema; only unambiguous Gregorian forms are normalized.
    expect(parseReceiptOutput({ ...draft, date: "2026年10月7日", warnings: ["要確認", "要確認"] })).toMatchObject({ date: "2026-10-07", warnings: ["要確認"] });
    expect(parseReceiptOutput({ ...draft, date: "2026/10/07" }).date).toBe("2026-10-07");
    expect(parseReceiptOutput({ ...draft, date: "令和8年10月7日" }).date).toBeNull();
    expect(parseReceiptOutput({ ...draft, date: "2026年2月30日" }).date).toBeNull();
    expect(() => parseReceiptOutput({ ...draft, command: "delete everything" })).toThrow();
    expect(receiptDraftSchema.safeParse({ ...draft, total: null }).success).toBe(true);
  });
  const localEnv = { LIFEPILOT_RECEIPT_LOCAL_MODEL: "vision" };
  const sse = (chunks: string[], finish = "stop") => new Response(new ReadableStream({ start(controller) {
    const encoder = new TextEncoder();
    for (const text of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`));
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`));
    controller.close();
  } }), { headers: { "Content-Type": "text/event-stream" } });
  const props = (vision: boolean) => Response.json({ modalities: { vision } });
  it("rejects remote endpoints and text-only local models before sending images", async () => {
    expect(() => createReceiptAnalyzer("local", { ...localEnv, LIFEPILOT_RECEIPT_LOCAL_URL: "https://example.com" })).toThrow();
    expect(() => createReceiptAnalyzer("local", { ...localEnv, LIFEPILOT_RECEIPT_LOCAL_URL: "http://192.168.0.2:8080" })).toThrow();
    expect(() => createReceiptAnalyzer("local", { LIFEPILOT_RECEIPT_LOCAL_MODEL: "model:cloud" })).toThrow();
    const requests: string[] = [];
    const fake = (async (url: URL | RequestInfo) => { requests.push(String(url)); return props(false); }) as typeof fetch;
    await expect(createReceiptAnalyzer("local", localEnv, fake).extract(image)).rejects.toThrow("画像対応");
    expect(requests).toEqual(["http://127.0.0.1:8080/props?model=vision"]);
  });
  it("checks LM Studio model types and fails closed when vision support cannot be confirmed", async () => {
    const run = async (lmStudio: () => Response) => {
      const requests: string[] = [];
      const fake = (async (url: URL | RequestInfo) => {
        requests.push(new URL(String(url)).pathname);
        if (String(url).includes("/props")) return new Response("not found", { status: 404 });
        if (String(url).includes("/api/v0/models/")) return lmStudio();
        return sse([JSON.stringify(draft)]);
      }) as typeof fetch;
      const result = await createReceiptAnalyzer("local", localEnv, fake).extract(image).then(() => "sent", (e: Error) => e.message);
      return { result, requests };
    };
    expect(await run(() => Response.json({ type: "llm" }))).toMatchObject({ requests: ["/props", "/api/v0/models/vision"] });
    expect((await run(() => Response.json({ type: "llm" }))).result).toContain("画像対応");
    expect((await run(() => new Response("", { status: 404 }))).result).toContain("確認できない");
    expect(await run(() => Response.json({ type: "vlm" }))).toEqual({ result: "sent", requests: ["/props", "/api/v0/models/vision", "/v1/chat/completions"] });
  });
  it("streams an OpenAI-compatible completion with a JSON schema and an inline image", async () => {
    let body: { stream: boolean; response_format: { type: string }; messages: { content: unknown }[] } | null = null;
    const fake = (async (url: URL | RequestInfo, init?: RequestInit) => {
      if (String(url).includes("/props")) return props(true);
      body = JSON.parse(String(init!.body));
      const json = JSON.stringify(draft);
      return sse([json.slice(0, 20), json.slice(20)]);
    }) as typeof fetch;
    expect(await createReceiptAnalyzer("local", localEnv, fake).extract(image)).toEqual(draft);
    expect(body!.stream).toBe(true); expect(body!.response_format.type).toBe("json_schema");
    expect(JSON.stringify(body!.messages[1].content)).toContain(`data:image/png;base64,${imageBase64}`);
  });
  it("bounds the generated text, not the per-token event overhead of a long stream", async () => {
    // ~3000 single-character events with llama-server-sized metadata exceed 512 KiB of raw SSE but carry a small draft.
    const json = JSON.stringify(draft), padding = "x".repeat(250);
    const fake = (async (url: URL | RequestInfo) => {
      if (String(url).includes("/props")) return props(true);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({ start(controller) {
        for (const character of json.padEnd(3000, " ")) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: padding, choices: [{ delta: { content: character }, finish_reason: null }] })}\n\n`));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')); controller.close();
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    expect(await createReceiptAnalyzer("local", localEnv, fake).extract(image)).toEqual(draft);
  });
  it("cancels the stream when generated text exceeds the cap", async () => {
    let cancelled = false;
    const fake = (async (url: URL | RequestInfo) => {
      if (String(url).includes("/props")) return props(true);
      // "字" is 3 bytes in UTF-8: 300 Ki characters stay under a 512 Ki JavaScript length but exceed 512 KiB of UTF-8.
      const event = new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "字".repeat(1024) } }] })}

`);
      let sent = 0;
      return new Response(new ReadableStream({ pull(controller) { if (sent++ < 300) controller.enqueue(event); }, cancel() { cancelled = true; } }), { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    await expect(createReceiptAnalyzer("local", localEnv, fake).extract(image)).rejects.toThrow("大きすぎ");
    expect(cancelled).toBe(true);
  });
  it("reports truncated output instead of a partial draft", async () => {
    const fake = (async (url: URL | RequestInfo) => String(url).includes("/props") ? props(true) : sse(['{"date":'], "length")) as typeof fetch;
    await expect(createReceiptAnalyzer("local", localEnv, fake).extract(image)).rejects.toThrow("途切れ");
  });
  it("runs one local inference at a time", async () => {
    let active = 0, peak = 0;
    const fake = (async (url: URL | RequestInfo) => {
      if (String(url).includes("/props")) return props(true);
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 30)); active--;
      return sse([JSON.stringify(draft)]);
    }) as typeof fetch;
    const analyzer = createReceiptAnalyzer("local", localEnv, fake);
    await Promise.all([analyzer.extract(image), analyzer.extract(image), analyzer.extract(image)]);
    expect(peak).toBe(1);
  });
  it("does not let keep-alive events extend the idle limit", async () => {
    const fake = (async (url: URL | RequestInfo, init?: RequestInit) => {
      if (String(url).includes("/props")) return props(true);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"{"}}]}\n\n'));
        const beat = setInterval(() => controller.enqueue(encoder.encode(": keep-alive\n\n")), 10);
        init!.signal!.addEventListener("abort", () => { clearInterval(beat); controller.error(init!.signal!.reason); });
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    await expect(createReceiptAnalyzer("local", localEnv, fake, { idleMs: 60 }).extract(image)).rejects.toThrow("止まった");
  });
  it("abandons generation that stops producing tokens", async () => {
    const fake = (async (url: URL | RequestInfo, init?: RequestInit) => {
      if (String(url).includes("/props")) return props(true);
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"{"}}]}\n\n'));
        init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason));
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    await expect(createReceiptAnalyzer("local", localEnv, fake, { idleMs: 50 }).extract(image)).rejects.toThrow("止まった");
  });
  it("bounds the local deadline", () => {
    expect(() => createReceiptAnalyzer("local", { ...localEnv, LIFEPILOT_RECEIPT_TIMEOUT_SECONDS: "5" })).toThrow("30〜540");
    expect(createReceiptAnalyzer("local", { ...localEnv, LIFEPILOT_RECEIPT_TIMEOUT_SECONDS: "540" }).timeoutMs).toBe(540_000);
  });
});
