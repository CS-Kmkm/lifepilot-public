// Explicit test-only local provider. Never use this fixture to assess model quality.
import { createServer } from "node:http";
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) { body += chunk; if (body.length > 5 * 1024 * 1024) { response.writeHead(413).end(); return; } }
  response.setHeader("Content-Type", "application/json");
  if (request.url === "/api/show") { response.end(JSON.stringify({ capabilities: ["vision"] })); return; }
  if (request.url !== "/api/chat") { response.writeHead(404).end(); return; }
  const input = JSON.parse(body);
  if (!input.messages?.[1]?.images?.[0]) { response.writeHead(400).end(); return; }
  response.end(JSON.stringify({ message: { content: JSON.stringify({ date: "2026-10-01", store: "合成テスト商店", total: 324, adjustment: 24,
    items: [{ name: "卵", raw_name: "ﾀﾏｺﾞ", amount: 100, category: "groceries", quantity: 1, unit: "パック", uncertain: false }, { name: "石けん", raw_name: "石けん", amount: 200, category: "household", quantity: 1, unit: "個", uncertain: true }], warnings: [] }) } }));
});
server.listen(11439, "127.0.0.1", () => console.log("Synthetic receipt provider on 127.0.0.1:11439"));
