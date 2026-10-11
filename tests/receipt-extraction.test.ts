import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { receiptDraftSchema, type ReceiptDraft } from "../src/contracts/receipts";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
import { ReceiptService } from "../src/platform/receipts";
import { parseReceiptOutput, receiptOutputSchema, RECEIPT_ITEM_LIMIT_WARNING, RECEIPT_SALVAGE_WARNING, type ReceiptAnalyzer } from "../src/platform/receipt-providers";

const item = { name: "卵", raw_name: "ﾀﾏｺﾞ", amount: 100, category: "groceries", quantity: 1, unit: "パック", uncertain: false };
const draft = { date: "2026-10-08", store: "テスト商店", total: 324, adjustment: 24, items: [item, { ...item, name: "石けん", raw_name: "石けん", amount: 200, category: "household", unit: "個" }], warnings: [] };
const withItem = (overrides: Record<string, unknown>) => ({ ...draft, items: [{ ...item, ...overrides }] });

describe("salvaging model output", () => {
  it("keeps a valid draft unchanged and without a salvage warning", () => {
    expect(parseReceiptOutput(JSON.stringify(draft))).toEqual(draft);
  });
  it("keeps the other fields when one item field is invalid, marking the item uncertain", () => {
    const result = parseReceiptOutput(withItem({ category: "snacks" }));
    expect(result.items[0]).toEqual({ ...item, category: "other", uncertain: true });
    expect(result.total).toBe(324); expect(result.warnings).toEqual([RECEIPT_SALVAGE_WARNING]);
  });
  it("truncates an overlong unit and raw name", () => {
    const result = parseReceiptOutput(withItem({ unit: "パック".repeat(10), raw_name: "x".repeat(250) }));
    expect(result.items[0]).toMatchObject({ unit: "パック".repeat(6) + "パッ", uncertain: true });
    expect(result.items[0].raw_name).toHaveLength(200);
  });
  it("cuts at a code point boundary", () => {
    expect(parseReceiptOutput(withItem({ unit: "a" + "🍙".repeat(10) })).items[0].unit).toBe("a" + "🍙".repeat(9));
  });
  it("uses the printed name when the normalized name is empty, and drops an item with neither", () => {
    const result = parseReceiptOutput({ ...draft, items: [{ ...item, name: "  " }, { ...item, name: "", raw_name: " " }, { ...item, name: 5, raw_name: "" }] });
    expect(result.items).toEqual([{ ...item, name: "ﾀﾏｺﾞ", uncertain: true }]);
    expect(result.warnings).toEqual([RECEIPT_SALVAGE_WARNING]);
  });
  it("turns invalid numbers into unknowns and never invents values", () => {
    const result = parseReceiptOutput({ ...draft, total: 324.5, adjustment: "24", date: "2026-02-30", items: [{ ...item, amount: 1.5, quantity: 0, uncertain: "no" }, { ...item, quantity: 2_000_000 }, { ...item, quantity: "1" }] });
    expect(result).toMatchObject({ date: null, total: null, adjustment: null });
    expect(result.items).toEqual([{ ...item, amount: null, quantity: null, uncertain: true }, { ...item, quantity: null, uncertain: true }, { ...item, quantity: null, uncertain: true }]);
    expect(parseReceiptOutput({ ...draft, total: -1 }).total).toBeNull();
    expect(parseReceiptOutput({ ...draft, total: 1_000_000_001 }).total).toBeNull();
    expect(parseReceiptOutput({ ...draft, store: 42 }).store).toBe("");
    expect(parseReceiptOutput({ ...draft, store: "店".repeat(201) }).store).toHaveLength(200);
  });
  it("treats a null merchant and null values as unknown, not as corrections", () => {
    const result = parseReceiptOutput({ ...draft, store: null, date: null, total: null, adjustment: null, items: [{ ...item, amount: null, quantity: null }] });
    expect(result).toMatchObject({ store: "", date: null, total: null, adjustment: null, warnings: [] });
    expect(result.items[0].uncertain).toBe(false);
  });
  it("drops items beyond 100 with a warning", () => {
    expect(parseReceiptOutput({ ...draft, items: Array.from({ length: 105 }, () => item) })).toMatchObject({ warnings: [RECEIPT_ITEM_LIMIT_WARNING] });
    expect(parseReceiptOutput({ ...draft, items: Array.from({ length: 101 }, () => item) }).items).toHaveLength(100);
  });
  it("fails instead of reshaping items that are not the requested object", () => {
    const { unit: _unit, ...missing } = item;
    for (const items of [["卵"], [null], [{ name: "卵" }], [missing], [{ ...item, price: 5 }]])
      expect(() => parseReceiptOutput({ ...draft, items }), JSON.stringify(items)).toThrow("確認できませんでした");
  });
  it("dedupes, truncates and caps warnings, keeping the salvage note", () => {
    const many = Array.from({ length: 20 }, (_, i) => `注意${i}`);
    const result = parseReceiptOutput({ ...draft, warnings: ["同じ", "同じ", "長".repeat(400), 7, ...many] });
    expect(result.warnings).toHaveLength(12);
    expect(result.warnings.slice(0, 3)).toEqual([RECEIPT_SALVAGE_WARNING, "同じ", "長".repeat(300)]);
    expect(receiptDraftSchema.safeParse(result).success).toBe(true);
    // A repeated warning alone is only deduplicated.
    expect(parseReceiptOutput({ ...draft, warnings: Array(12).fill("要確認") }).warnings).toEqual(["要確認"]);
  });
  it("treats a blank date as unreadable without a correction and cuts long names", () => {
    expect(parseReceiptOutput({ ...draft, date: " " })).toMatchObject({ date: null, warnings: [] });
    const parsed = parseReceiptOutput({ ...draft, items: [{ ...draft.items[0], uncertain: false, name: "卵".repeat(250) }] });
    expect(parsed.items[0]).toMatchObject({ uncertain: true, name: "卵".repeat(200) });
    expect(parsed.warnings).toEqual([RECEIPT_SALVAGE_WARNING]);
  });
  it("still normalizes Japanese dates without a warning and rejects era dates to null", () => {
    expect(parseReceiptOutput({ ...draft, date: "2026年10月7日" })).toMatchObject({ date: "2026-10-07", warnings: [] });
    expect(parseReceiptOutput({ ...draft, date: "令和8年10月7日" })).toMatchObject({ date: null, warnings: [RECEIPT_SALVAGE_WARNING] });
  });
  it("still fails for output that is not a receipt object", () => {
    // Missing keys or non-array lists are not the requested object either; they must not replace an earlier usable draft.
    const { items: _items, ...noItems } = draft;
    for (const value of ["[]", "null", "\"text\"", "42", [draft], { ...draft, command: "delete everything" }, {}, noItems, { ...draft, items: "卵" }, { ...draft, warnings: null }])
      expect(() => parseReceiptOutput(value), JSON.stringify(value)).toThrow("確認できませんでした");
    expect(() => parseReceiptOutput("{")).toThrow("読み取れませんでした");
  });
});

describe("model-facing JSON schema", () => {
  const patterns = (node: unknown): string[] => node === null || typeof node !== "object" ? [] :
    Object.entries(node).flatMap(([key, value]) => key === "pattern" && typeof value === "string" ? [value] : patterns(value));
  it("uses only character classes llama.cpp grammars translate", () => {
    const found = patterns(receiptOutputSchema);
    expect(found).toEqual(["^[0-9]{4}-[0-9]{2}-[0-9]{2}$"]);
    expect(JSON.stringify(receiptOutputSchema)).not.toMatch(/\\\\[dDwWsS]/);
  });
  it("bounds repeated warnings for the model while stored drafts keep their limits", () => {
    const { warnings, items } = receiptOutputSchema.properties as Record<string, { maxItems: number; items: { maxLength?: number } }>;
    expect(warnings.maxItems).toBe(3); expect(warnings.items.maxLength).toBe(120); expect(items.maxItems).toBe(100);
    const stored: ReceiptDraft = { ...draft, items: [], warnings: Array.from({ length: 12 }, (_, i) => `${i}${"長".repeat(298)}`) };
    expect(receiptDraftSchema.safeParse(stored).success).toBe(true);
    expect(receiptDraftSchema.safeParse({ ...stored, warnings: [...stored.warnings, "13"] }).success).toBe(false);
  });
});

describe("stale analysis lock", () => {
  const store = new EmbeddedPostgresStore();
  afterAll(() => store.close());
  // Synthetic 1x1 PNG.
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=", "base64");
  it("uses the running job's provider deadline, not the new request's", async () => {
    let release!: () => void;
    const running = new Promise<void>(r => { release = r; });
    const analyzers: Record<string, ReceiptAnalyzer> = {
      local: { provider: "local", model: "slow", timeoutMs: 540_000, extract: async () => { await running; return structuredClone(draft) as ReceiptDraft; } },
      codex: { provider: "codex", model: "fast", timeoutMs: 120_000, extract: async () => structuredClone(draft) as ReceiptDraft },
    };
    const owner = randomUUID(), receipts = new ReceiptService(store, provider => analyzers[provider]);
    const start = new Date("2026-10-08T03:00:00Z"), at = (seconds: number) => new Date(start.valueOf() + seconds * 1000);
    const { receipt } = await receipts.upload(owner, { name: "r.png", mime: "image/png", bytes, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, start);
    const local = receipts.analyze(owner, { id: receipt.id, receipt_version: 1, provider: "local", external_consent: false }, start);
    const claimed = async () => { for (;;) { const r = (await store.read(owner)).receipts![0]; if (r.job) return r; await new Promise(res => setTimeout(res, 5)); } };
    const job = await claimed();
    const codex = (seconds: number) => receipts.analyze(owner, { id: receipt.id, receipt_version: job.version, provider: "codex", external_consent: true }, at(seconds));
    // 200 s exceeds Codex's 120 s + 30 s window but not the local job's 540 s + 30 s.
    await expect(codex(200)).rejects.toThrow("解析中");
    await expect(codex(569)).rejects.toThrow("解析中");
    expect((await codex(571)).receipt?.status).toBe("draft");
    release();
    expect((await local).discarded).toBe(true);
  }, 30000);
  it("falls back to the longest deadline when the job's provider is no longer configured", async () => {
    let release!: () => void;
    const running = new Promise<void>(r => { release = r; });
    const codex: ReceiptAnalyzer = { provider: "codex", model: "fast", timeoutMs: 120_000, extract: async () => structuredClone(draft) as ReceiptDraft };
    let localAvailable = true;
    const hanging: ReceiptAnalyzer = { provider: "local", model: "slow", timeoutMs: 30_000, extract: async () => { await running; return structuredClone(draft) as ReceiptDraft; } };
    const receipts = new ReceiptService(store, provider => {
      if (provider === "codex") return codex;
      if (!localAvailable) throw new Error("not configured");
      return hanging;
    });
    const owner = randomUUID(), start = new Date("2026-10-08T03:00:00Z");
    const { receipt } = await receipts.upload(owner, { name: "r.png", mime: "image/png", bytes, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, start);
    const local = receipts.analyze(owner, { id: receipt.id, receipt_version: 1, provider: "local", external_consent: false }, start);
    for (;;) { if ((await store.read(owner)).receipts![0].job) break; await new Promise(res => setTimeout(res, 5)); }
    localAvailable = false;
    const codexAt = (seconds: number) => receipts.analyze(owner, { id: receipt.id, receipt_version: 2, provider: "codex", external_consent: true }, new Date(start.valueOf() + seconds * 1000));
    await expect(codexAt(300)).rejects.toThrow("解析中");
    await expect(codexAt(569)).rejects.toThrow("解析中");
    // The fallback is the longest configurable deadline (1800 s + 30 s), not an indefinite lock.
    await expect(codexAt(1829)).rejects.toThrow("解析中");
    expect((await codexAt(1831)).receipt?.status).toBe("draft");
    release();
    expect((await local).discarded).toBe(true);
  }, 30000);
});
