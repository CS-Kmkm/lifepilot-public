// Explicit test-only OpenAI-compatible local provider (llama-server shape). Never use this fixture to assess model quality.
import { createServer } from "node:http";
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) { body += chunk; if (body.length > 5 * 1024 * 1024) { response.writeHead(413).end(); return; } }
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  if (path === "/props") { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ modalities: { vision: true } })); return; }
  if (path !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
  const input = JSON.parse(body);
  const image = input.messages?.[1]?.content?.find?.(part => part.type === "image_url")?.image_url?.url;
  if (!image?.startsWith("data:image/") || input.response_format?.type !== "json_schema") { response.writeHead(400).end(); return; }
  const content = JSON.stringify({ date: "2026-10-01", store: "合成テスト商店", total: 324, adjustment: 24,
    items: [{ name: "卵", raw_name: "ﾀﾏｺﾞ", amount: 100, category: "groceries", quantity: 1, unit: "パック", uncertain: false }, { name: "石けん", raw_name: "石けん", amount: 200, category: "household", quantity: 1, unit: "個", uncertain: true }], warnings: [] });
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const delay = Math.max(0, Math.min(60_000, Number(process.env.LIFEPILOT_TEST_RECEIPT_DELAY_MS) || 0));
  if (delay) {
    const disconnected = await new Promise(resolve => {
      const closed = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => { response.off("close", closed); resolve(false); }, delay);
      response.once("close", closed);
    });
    if (disconnected) return;
  }
  for (const part of [content.slice(0, 40), content.slice(40)]) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part }, finish_reason: null }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
});
const port = Number(process.env.LIFEPILOT_TEST_RECEIPT_PORT || 11439);
server.listen(port, "127.0.0.1", () => console.log(`Synthetic receipt provider on 127.0.0.1:${port}`));
