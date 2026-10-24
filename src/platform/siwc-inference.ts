import { assistantOutputSchema } from "../contracts/assistant";
import { DomainError } from "../contracts/domain";
import { z } from "zod";
import type { SiwcSession } from "./siwc";

const unavailable = () => new DomainError("assistant_provider", "ChatGPTの応答を取得できませんでした。自動再送はしません。", 503);
/** HTTP/SSE Responses transport; only a completed, validated JSON candidate succeeds. */
export async function siwcInfer(session: SiwcSession, model: string, instructions: string, context: unknown, fetcher: typeof fetch = fetch) {
  if (session.expires_at <= Date.now() + 120_000) throw new DomainError("assistant_auth", "ChatGPTへ接続し直してください。", 401);
  const input = JSON.stringify(context);
  if (Buffer.byteLength(input) > 64 * 1024) throw unavailable();
  const response = await fetcher("https://api.openai.com/v1/responses", { method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ model, instructions: `${instructions}\nReturn only a JSON object with reply, next_step, reason, actions matching this schema: ${JSON.stringify(z.toJSONSchema(assistantOutputSchema,{ io: "input" }))}`,
      input: [{ role: "user", content: input }], store: false, stream: true }),
  });
  if (!response.ok) { await response.body?.cancel(); throw response.status === 401 ? new DomainError("assistant_auth", "ChatGPTへ接続し直してください。", 401) : response.status === 429 ? new DomainError("assistant_quota","ChatGPT側の使用量・利用上限を確認してください。",429) : unavailable(); }
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) { await response.body?.cancel(); throw unavailable(); }
  const reader = response.body?.getReader(); if (!reader) throw unavailable();
  const decoder = new TextDecoder(); let buffer = "", last = "", heldCr = false, size = 0, completed = false, answer = "";
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength; if (size > 2 * 1024 * 1024) throw unavailable();
      // Normalize CRLF in the new text only; an incomplete CR at a chunk edge is held back for the next chunk.
      // The buffer is searched only when the new text completes a frame: rescanning (and so flattening) the whole
      // buffer per chunk made a large frame arriving in small chunks quadratic.
      let text = decoder.decode(part.value, { stream: true });
      if (heldCr) text = `\r${text}`;
      heldCr = text.endsWith("\r"); if (heldCr) text = text.slice(0, -1);
      text = text.replace(/\r\n/g, "\n");
      const framed = `${last}${text}`.includes("\n\n");
      buffer += text; if (text) last = text.at(-1)!;
      if (!framed) continue;
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
        if (!data || data === "[DONE]") continue;
        const event = JSON.parse(data);
        if (["error", "response.failed", "response.incomplete"].includes(event.type)) {
          const code=event.response?.error?.code??event.error?.code??event.code;
          if(["subscription_sharing_usage_limit_exceeded","subscription_sharing_usage_unavailable"].includes(code))throw new DomainError("assistant_quota","ChatGPT側の使用量・利用上限を確認してください。",429);
          throw unavailable();
        }
        if (event.type === "response.completed") {
          if (completed || event.response?.status !== "completed" || !Array.isArray(event.response.output)) throw unavailable();
          const items = event.response.output;
          if (items.some((i: { type: string }) => !["message", "reasoning"].includes(i.type))) throw unavailable();
          answer = items.filter((i: { type: string }) => i.type === "message").flatMap((i: { content: { type: string; text?: string }[] }) => {
            if (!Array.isArray(i.content) || i.content.some(p => p.type !== "output_text")) throw unavailable();
            return i.content.map(p => p.text);
          }).join("");
          completed = true;
        }
      }
      last = buffer.at(-1) ?? "";
    }
    if (!completed || buffer.trim() || Buffer.byteLength(answer) > 64 * 1024) throw unavailable();
    return assistantOutputSchema.parse(JSON.parse(answer));
  } catch (error) { throw error instanceof DomainError ? error : unavailable(); }
  finally { await reader.cancel().catch(() => {}); }
}
