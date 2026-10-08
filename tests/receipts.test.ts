import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "../src/modules/application";
import { ReceiptService } from "../src/platform/receipts";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
import { makeExport, digest } from "../src/modules/application/lifecycle";
import { receiptAmounts, receiptDraftSchema, type ReceiptDraft, type Receipt } from "../src/contracts/receipts";
import { validateReceiptStorage } from "../src/modules/application/receipts";
import { createReceiptAnalyzer, parseReceiptOutput, type ReceiptAnalyzer } from "../src/platform/receipt-providers";

// Synthetic 1x1 PNG; these tests assert transaction behavior, not OCR quality.
const image = { name: "synthetic.png", mime: "image/png", base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=" };
const draft: ReceiptDraft = { date: "2026-10-08", store: "テスト商店", total: 324, adjustment: 24,
  items: [{ name: "卵", raw_name: "ﾀﾏｺﾞ", amount: 100, category: "groceries", quantity: 1, unit: "パック", uncertain: false }, { name: "石けん", raw_name: "石けん", amount: 200, category: "household", quantity: 1, unit: "個", uncertain: false }], warnings: [] };
const now = new Date("2026-10-08T03:00:00Z"), secret = "synthetic-receipt-test-secret-123456789";
const store = new EmbeddedPostgresStore();
const app = new ApplicationService(store, { credentialSecret: secret });
afterAll(() => store.close());
const analyzer = (): ReceiptAnalyzer => ({ provider: "ollama", model: "synthetic", extract: async () => structuredClone(draft) });
function fixture(extract = analyzer) { return { owner: randomUUID(), receipts: new ReceiptService(store, extract) }; }
async function upload(owner: string, receipts: ReceiptService) { return receipts.upload(owner, { original: image, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now); }
async function command(owner: string, kind: string, payload: Record<string, unknown>) { return app.execute(owner, { kind, payload, operation_key: randomUUID(), expected_version: (await store.read(owner)).revision }, now); }
function confirmation(id: string, receipt_version: number, overrides = {}) { return { id, receipt_version, draft: structuredClone(draft), category: "other", use_details: true, account_id: null, link_id: null, duplicate_acknowledged: false, stocks: [], confirmed: true, ...overrides }; }

describe("receipt workflow in PostgreSQL", () => {
  it("stores the private original once, extracts without ledger writes, then atomically confirms one categorized total", async () => {
    const { owner, receipts } = fixture(); const uploaded = await upload(owner, receipts);
    expect((await upload(owner, receipts)).receipt.id).toBe(uploaded.receipt.id);
    expect(uploaded.receipt.original).not.toHaveProperty("base64");
    const output = await receipts.analyze(owner, { id: uploaded.receipt.id, receipt_version: 1, provider: "ollama", external_consent: false }, now);
    expect(output.receipt?.draft.total).toBe(324); expect((await store.read(owner)).lifestyle.expenses).toHaveLength(0);
    const value = { kind: "receipt.confirm", payload: confirmation(uploaded.receipt.id, output.receipt!.version), operation_key: randomUUID(), expected_version: (await store.read(owner)).revision };
    const [a, b] = await Promise.all([app.execute(owner, value, now), app.execute(owner, value, now)]); expect(a).toEqual(b);
    const state = await store.read(owner); expect(state.lifestyle.expenses).toHaveLength(1);
    expect(state.lifestyle.expenses[0].allocations).toEqual([{ category: "groceries", amount: 108 }, { category: "household", amount: 216 }]);
    expect((await app.snapshot(owner, now)).state.receipts![0].original).not.toHaveProperty("base64");
    expect((await receipts.original(owner, uploaded.receipt.id)).bytes.toString("base64")).toBe(image.base64);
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
    const request = receipts.analyze(owner, { id: r.receipt.id, receipt_version: 1, provider: "ollama", external_consent: false }, now);
    await waiting;
    if (action === "edit") await command(owner, "receipt.edit", { id: r.receipt.id, receipt_version: 2, draft: { ...draft, store: "本人の訂正" } });
    if (action === "delete") await command(owner, "receipt.delete", { id: r.receipt.id, receipt_version: 2 });
    if (action === "restore") { const state = await store.read(owner); await app.restore(owner, makeExport(state, now), randomUUID(), state.revision, now); }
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
    expect((await receipts.original(owner, r.receipt.id)).bytes.toString("base64")).toBe(image.base64);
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
  it("accepts a 3 MiB binary fixture and exports/restores 30 MiB of originals within the pilot cap", async () => {
    const { owner, receipts } = fixture();
    // Header-valid bytes measure storage/parser limits, not image decoding or OCR accuracy.
    const bytes = Buffer.alloc(3 * 1024 * 1024); Buffer.from(image.base64, "base64").copy(bytes);
    for (let i = 0; i < 10; i++) {
      bytes[bytes.length - 1] = i;
      await receipts.upload(owner, { original: { ...image, base64: bytes.toString("base64") }, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now);
    }
    const snapshot = await app.snapshot(owner, now);
    expect(snapshot.state.receipts).toHaveLength(10);
    expect(JSON.stringify(snapshot)).not.toContain(image.base64.slice(0, 50));
    expect(snapshot.state.receipts![0]).not.toHaveProperty("history");
    const bundle = await app.exportData(owner, now);
    expect(Buffer.byteLength(JSON.stringify({ bundle, operation_key: randomUUID(), expected_revision: snapshot.state.revision }))).toBeLessThan(50 * 1024 * 1024);
    await app.restore(owner, bundle, randomUUID(), snapshot.state.revision, now);
    bytes[bytes.length - 1] = 11;
    await expect(receipts.upload(owner, { original: { ...image, base64: bytes.toString("base64") }, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now)).rejects.toThrow("保管上限");
  }, 60000);
  it("deletion wins over old backups; image hashes, attempts and portable originals are checked", async () => {
    const { owner, receipts } = fixture(() => ({ ...analyzer(), extract: async () => { throw new Error("secret provider payload"); } }));
    const r = await upload(owner, receipts);
    const backup = await app.exportData(owner, now);
    for (let i = 0; i < 3; i++) {
      const current = (await store.read(owner)).receipts![0];
      const result = await receipts.analyze(owner, { id: current.id, receipt_version: current.version, provider: "ollama", external_consent: false }, now);
      expect(result.receipt?.status).toBe("failed"); expect(result.receipt?.error).not.toContain("secret");
    }
    const state = await store.read(owner);
    await expect(receipts.analyze(owner, { id: r.receipt.id, receipt_version: state.receipts![0].version, provider: "ollama", external_consent: false }, now)).rejects.toThrow("3回");
    await command(owner, "receipt.delete", { id: r.receipt.id, receipt_version: state.receipts![0].version });
    await app.restore(owner, backup, randomUUID(), (await store.read(owner)).revision, now);
    expect((await store.read(owner)).receipts).toHaveLength(0);
    const corrupt = structuredClone(backup); corrupt.state.receipts![0].original.sha256 = "0".repeat(64); corrupt.manifest.sha256 = digest(corrupt.state);
    await expect(app.restore(owner, corrupt, randomUUID(), (await store.read(owner)).revision, now)).rejects.toThrow("ハッシュ");
  });
});

describe("extraction boundaries", () => {
  it("bounds serialized receipt metadata and history as well as images", () => {
    const largeItem = { ...draft.items[0], name: "字".repeat(200), raw_name: "字".repeat(200) };
    const largeDraft = { ...draft, items: Array.from({ length: 100 }, () => largeItem) };
    const record = { draft: largeDraft, extracted: largeDraft, history: Array.from({ length: 10 }, () => ({ at: now.toISOString(), action: "edited", draft: largeDraft })) } as Receipt;
    expect(() => validateReceiptStorage(Array.from({ length: 40 }, () => record))).toThrow("保管上限");
  });
  it("keeps unknowns unknown and apportions known tax without losing yen", () => {
    expect(receiptAmounts(draft)).toEqual([108, 216]);
    expect(receiptAmounts({ ...draft, adjustment: null })).toBeNull();
    expect(receiptAmounts({ ...draft, total: 325 })).toBeNull();
    expect(receiptAmounts({ ...draft, total: 301, adjustment: 1 })).toEqual([100, 201]);
    expect(() => parseReceiptOutput({ ...draft, date: "2026-02-30" })).toThrow();
    expect(() => parseReceiptOutput({ ...draft, command: "delete everything" })).toThrow();
    expect(receiptDraftSchema.safeParse({ ...draft, total: null }).success).toBe(true);
  });
  it("rejects remote endpoints, redirects and cloud model aliases before sending images", async () => {
    expect(() => createReceiptAnalyzer("ollama", { LIFEPILOT_RECEIPT_OLLAMA_MODEL: "vision", LIFEPILOT_RECEIPT_OLLAMA_URL: "https://example.com" })).toThrow();
    const requests: string[] = [];
    const fake = (async (url: URL | RequestInfo) => { requests.push(String(url)); return Response.json({ capabilities: ["vision"], remote_host: "https://ollama.com" }); }) as typeof fetch;
    const a = createReceiptAnalyzer("ollama", { LIFEPILOT_RECEIPT_OLLAMA_MODEL: "alias" }, fake);
    await expect(a.extract({ ...image, mime: "image/png", sha256: createHash("sha256").update(Buffer.from(image.base64, "base64")).digest("hex") })).rejects.toThrow("クラウド");
    expect(requests).toHaveLength(1); expect(requests[0]).toContain("/api/show");
  });
});
