import { createServer, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { once } from "node:events";
import { expect, it } from "vitest";
import { emptyReceiptDraft, type ReceiptDraft } from "../src/contracts/receipts";
import { createReceiptAnalyzer, MAX_RECEIPT_OUTPUT_TOKENS } from "../src/platform/receipt-providers";

// Deterministic synthetic output. This measures the HTTP/SSE/parser path, never model inference or OCR quality.
const fixture: ReceiptDraft = {
  ...emptyReceiptDraft(), date: "2026-10-11", store: "合成100品目商店", total: 29_800, adjustment: 0,
  items: Array.from({ length: 100 }, (_, index) => ({
    name: `合成商品${index + 1} 国産たまご10個`, raw_name: `ｺﾞｳｾｲ${index + 1} ﾀﾏｺﾞ10ｺ`,
    amount: 298, category: "groceries", quantity: 1, unit: "パック", uncertain: false,
  })),
};

it("extracts 100 synthetic rows over a paced local HTTP stream and records transport timing", async () => {
  const output = JSON.stringify(fixture), chunkCharacters = 128, delayMs = 2;
  let requestedBudget: number | undefined, chunks = 0, responseBytes = 0;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const responses = new Set<ServerResponse>();
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith("/props")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ modalities: { vision: true } })); return;
    }
    if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    let body = ""; for await (const chunk of request) body += chunk;
    requestedBudget = (JSON.parse(body) as { max_tokens: number }).max_tokens;
    response.writeHead(200, { "Content-Type": "text/event-stream" }); response.flushHeaders();
    responses.add(response); let offset = 0;
    const write = (value: string) => { responseBytes += Buffer.byteLength(value); response.write(value); };
    const timer = setInterval(() => {
      const content = output.slice(offset, offset + chunkCharacters); offset += chunkCharacters; chunks++;
      write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
      if (offset < output.length) return;
      clearInterval(timer); timers.delete(timer);
      write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      response.end();
    }, delayMs);
    timers.add(timer);
    response.once("close", () => { clearInterval(timer); timers.delete(timer); responses.delete(response); });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing fixture address");
  try {
    const analyzer = createReceiptAnalyzer("local", {
      LIFEPILOT_RECEIPT_LOCAL_MODEL: "synthetic-http-fixture",
      LIFEPILOT_RECEIPT_LOCAL_URL: `http://127.0.0.1:${address.port}`,
    });
    const started = performance.now();
    const draft = await analyzer.extract({ mime: "image/png", bytes: Buffer.from("synthetic image input") });
    const elapsedMs = performance.now() - started;
    expect(draft).toEqual(fixture); expect(draft.items).toHaveLength(100);
    expect(requestedBudget).toBe(24_576); expect(requestedBudget).toBe(MAX_RECEIPT_OUTPUT_TOKENS);
    expect(chunks).toBe(Math.ceil(output.length / chunkCharacters)); expect(elapsedMs).toBeGreaterThan(0);
    console.info("receipt-many-items-synthetic-timing", JSON.stringify({
      kind: "synthetic HTTP/SSE transport and parse only", rows: draft.items.length,
      output_budget_tokens: requestedBudget, output_utf8_bytes: Buffer.byteLength(output),
      sse_utf8_bytes: responseBytes, chunks, requested_chunk_delay_ms: delayMs,
      elapsed_ms: Math.round(elapsedMs * 100) / 100,
      real_model_performance: false, timeout_guarantee: false,
    }));
  } finally {
    for (const timer of timers) clearInterval(timer);
    for (const response of responses) response.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}, 10_000);
