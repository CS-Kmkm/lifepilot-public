import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
import { ReceiptService } from "../src/platform/receipts";
import { createReceiptAnalyzer, MAX_RECEIPT_OUTPUT_TOKENS, RECEIPT_PROMPT, receiptTimeoutMs, type ReceiptExtractionOptions } from "../src/platform/receipt-providers";
import { emptyReceiptDraft, receiptSchema } from "../src/contracts/receipts";

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=", "base64");
const waitUntil = async <T,>(read: () => Promise<T>, accepts: (value: T) => boolean) => {
  for (let i = 0; i < 200; i++) { const value = await read(); if (accepts(value)) return value; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error("fixture did not reach expected state");
};
describe("receipt analysis jobs", () => {
  const store = new EmbeddedPostgresStore(); afterAll(() => store.close());
  it("cancels by job and version, consumes the attempt, and discards a late result", async () => {
    let release!: () => void, extraction: ReceiptExtractionOptions | undefined;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const service = new ReceiptService(store, () => ({ provider: "local", model: "fixture", timeoutMs: 30_000, extract: async (_image, options) => {
      extraction = options; await options?.onProgress?.("generating"); await blocked; return emptyReceiptDraft();
    } }));
    const owner = randomUUID(), now = new Date();
    const uploaded = await service.upload(owner, { name: "fixture.png", mime: "image/png", bytes, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now);
    const analysis = service.analyze(owner, { id: uploaded.receipt.id, receipt_version: 1, provider: "local", external_consent: false }, now);
    const claimed = await waitUntil(() => service.progress(owner, uploaded.receipt.id), result => result.receipt.job?.phase === "generating");
    expect(claimed.receipt.version).toBe(2); expect(claimed.revision).toBe(uploaded.revision + 1);
    await expect(service.cancel(owner, { id: uploaded.receipt.id, receipt_version: 1, job_id: claimed.receipt.job!.id })).rejects.toThrow("最新");
    const cancelled = await service.cancel(owner, { id: uploaded.receipt.id, receipt_version: 2, job_id: claimed.receipt.job!.id });
    expect(cancelled.receipt).toMatchObject({ version: 3, attempts: 1, job: null, status: "draft" });
    expect(extraction?.signal?.aborted).toBe(true); release(); expect((await analysis).discarded).toBe(true);
    const { phase: _phase, ...legacyJob } = claimed.receipt.job!;
    const { edited: _edited, ...row } = claimed.receipt;
    expect(receiptSchema.safeParse({ ...row, job: legacyJob, extracted: null, history: [] }).success).toBe(true);
  }, 30000);
  it("aborts running inference after another command invalidates its job", async () => {
    let release!: () => void, signal: AbortSignal | undefined;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const service = new ReceiptService(store, () => ({ provider: "local", model: "fixture", timeoutMs: 30_000, extract: async (_image, options) => { signal = options?.signal; await blocked; return emptyReceiptDraft(); } }));
    const owner = randomUUID(), now = new Date();
    const { receipt } = await service.upload(owner, { name: "fixture.png", mime: "image/png", bytes, operation_key: randomUUID(), expected_revision: (await store.read(owner)).revision }, now);
    const analysis = service.analyze(owner, { id: receipt.id, receipt_version: 1, provider: "local", external_consent: false }, now);
    await waitUntil(() => service.progress(owner, receipt.id), value => !!value.receipt.job);
    await store.transact(owner, state => { state.receipts![0].job = null; state.receipts![0].version++; });
    await waitUntil(async () => signal?.aborted, Boolean); release(); expect((await analysis).discarded).toBe(true);
  }, 30000);
  it("does not send a cancelled queued local job to inference", async () => {
    let release!: () => void, posts = 0;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const fetcher: typeof fetch = async (_url, init) => {
      if (init?.method === "GET") return Response.json({ modalities: { vision: true } });
      posts++; await blocked;
      return Response.json({ choices: [{ message: { content: JSON.stringify(emptyReceiptDraft()) } }] });
    };
    const analyzer = createReceiptAnalyzer("local", { LIFEPILOT_RECEIPT_LOCAL_MODEL: "fixture" }, fetcher);
    const first = analyzer.extract({ mime: "image/png", bytes });
    await waitUntil(async () => posts, value => value === 1);
    const abort = new AbortController(), second = analyzer.extract({ mime: "image/png", bytes }, { signal: abort.signal });
    const rejected = expect(second).rejects.toThrow("中止");
    abort.abort(); await rejected; expect(posts).toBe(1); release(); await first;
  });
});
it("projects a 100-item synthetic stream within the expanded output/deadline bounds", () => {
  const row = { name: "国産たまご10個", raw_name: "国産たまご10個", amount: 298, category: "groceries", quantity: 1, unit: "パック", uncertain: false };
  const output = JSON.stringify({ ...emptyReceiptDraft(), items: Array.from({ length: 100 }, () => row) });
  // Character-count proxy is a reproducible estimate, not measured tokenizer output or hardware speed.
  expect(output.length).toBeLessThan(MAX_RECEIPT_OUTPUT_TOKENS);
  // Assumed 15 output tokens/s and 120 s prompt processing: full output ceiling fits the configurable max.
  expect(MAX_RECEIPT_OUTPUT_TOKENS / 15 + 120).toBeLessThan(receiptTimeoutMs({ LIFEPILOT_RECEIPT_TIMEOUT_SECONDS: "1800" }) / 1000);
  expect(receiptTimeoutMs({})).toBe(900_000);
  for (const phrase of ["内税/税込", "外税/税抜", "negative discount row", "never both", "Point usage may be payment"]) expect(RECEIPT_PROMPT).toContain(phrase);
});
