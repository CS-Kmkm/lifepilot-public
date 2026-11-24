// Adapters (#229 A06): mock (deterministic), replay (recorded outputs, hash-checked) and an OpenAI-compatible endpoint
// (off by default). Each is {descriptor, call(request, {signal}) -> {raw, tokens}} for `invoke` (contract.mjs).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { canonicalJson } from "../scenarios/util.mjs";
import { InferenceError } from "./contract.mjs";

export const REPLAY_SCHEMA = "lifepilot.eval.replay/v1";
const sha256 = text => createHash("sha256").update(text).digest("hex");

/** A deterministic adapter around `fn(request) -> raw text` (no tokens, no cost, nothing sent anywhere). */
export function mockAdapter(id, fn, { version = "1", output_schema = "lifepilot.eval.ie-output/v2" } = {}) {
  return { descriptor: { id, version, model: null, modalities: ["text"], output_schema, timeout_ms: 10_000, retries: 0, cost: null, destination: "none" }, call: async request => ({ raw: await fn(request), tokens: null }) };
}

/**
 * The hash a recording is keyed by: adapter id, version and model, the task, the prompt version and the full prompt text
 * and output schema (so an edited prompt never replays an old answer, even without a version bump), and the input.
 * Request parameters fixed inside an adapter (temperature, response format) belong to its version.
 */
export function requestHash(descriptor, request) {
  const prompt = sha256(canonicalJson({ system: request.system ?? null, prompt: request.prompt ?? null, output_schema: request.output_schema ?? null }));
  return sha256(canonicalJson({ adapter: descriptor.id, version: descriptor.version, model: descriptor.model, task: request.task, prompt_version: request.prompt_version ?? null, prompt_sha256: prompt, input: request.input }));
}

/** Wraps an adapter so every successful call is appended to `entries` as a replay record. */
export function recording(adapter, entries) {
  return {
    descriptor: adapter.descriptor,
    async call(request, options) {
      const result = await adapter.call(request, options);
      entries.push({ schema: REPLAY_SCHEMA, request_sha256: requestHash(adapter.descriptor, request), adapter: { id: adapter.descriptor.id, version: adapter.descriptor.version, model: adapter.descriptor.model }, task: request.task, prompt_version: request.prompt_version ?? null, output: result.raw, output_sha256: sha256(result.raw), tokens: result.tokens ?? null, recorded_at: new Date().toISOString() });
      return result;
    },
  };
}

export function writeReplayStore(path, entries) {
  writeFileSync(path, entries.map(entry => `${canonicalJson(entry)}\n`).join(""));
}

/**
 * Replays recorded outputs of `descriptor` (the recorded adapter's id/version/model): nothing is sent. A request with no
 * recording is `unavailable`; a recording whose output hash does not match is `stale`, and so is every request when the
 * recording was made by another version than `currentVersion` (the adapter as it is now).
 */
export function replayAdapter(path, descriptor, { currentVersion = descriptor.version } = {}) {
  if (!existsSync(path)) throw new InferenceError("unconfigured", `replay store ${path} does not exist`);
  const byHash = new Map();
  readFileSync(path, "utf8").split("\n").filter(line => line.trim()).forEach((line, index) => {
    let entry;
    try { entry = JSON.parse(line); } catch { throw new Error(`${path}:${index + 1}: not JSON`); }
    if (entry.schema !== REPLAY_SCHEMA || typeof entry.request_sha256 !== "string" || typeof entry.output !== "string") throw new Error(`${path}:${index + 1}: not a ${REPLAY_SCHEMA} record`);
    byHash.set(entry.request_sha256, entry);
  });
  return {
    descriptor: { ...descriptor, id: `replay.${descriptor.id}`.slice(0, 64), destination: "none", cost: descriptor.cost, retries: 0 },
    async call(request) {
      if (descriptor.version !== currentVersion) throw new InferenceError("stale", `recorded with adapter version ${descriptor.version}, current is ${currentVersion}`);
      const entry = byHash.get(requestHash(descriptor, request));
      if (!entry) throw new InferenceError("unavailable", "no recording for this request (input, prompt or adapter changed)");
      if (entry.adapter?.version !== descriptor.version || sha256(entry.output) !== entry.output_sha256) throw new InferenceError("stale", "the recording's version or output does not match its hash");
      return { raw: entry.output, tokens: entry.tokens ?? null };
    },
  };
}

/** The descriptor recorded in a replay store's first line (so `--replay-store` needs no other configuration). */
export function recordedDescriptor(path, base) {
  const first = readFileSync(path, "utf8").split("\n").find(line => line.trim());
  if (!first) throw new InferenceError("unconfigured", `replay store ${path} is empty`);
  const { adapter } = JSON.parse(first);
  return { ...base, id: adapter.id, version: adapter.version, model: adapter.model };
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export const isLoopback = url => LOOPBACK.has(new URL(url).hostname);

/** Evaluation credentials only: LIFEPILOT_EVAL_OPENAI_*. Production variables (OPENAI_API_KEY, LIFEPILOT_*) are never read. */
export function openAiConfig(env = process.env) {
  const baseUrl = env.LIFEPILOT_EVAL_OPENAI_BASE_URL?.trim() || null, model = env.LIFEPILOT_EVAL_OPENAI_MODEL?.trim() || null;
  const price = name => { const value = Number(env[name]); return env[name] !== undefined && env[name] !== "" && Number.isFinite(value) && value >= 0 ? value : null; };
  const input = price("LIFEPILOT_EVAL_PRICE_INPUT_PER_MTOK"), output = price("LIFEPILOT_EVAL_PRICE_OUTPUT_PER_MTOK");
  return { configured: Boolean(baseUrl && model), baseUrl, model, apiKey: env.LIFEPILOT_EVAL_OPENAI_API_KEY || null, cost: input !== null && output !== null ? { input_per_mtok: input, output_per_mtok: output } : null };
}

/**
 * HTTP status -> kind. 401/403 refused; 404 unconfigured (wrong endpoint or model name); 408 timeout; 429 rate limited;
 * 5xx unavailable; any other 4xx (400, 413, 422: the endpoint rejects the request as sent) refused, with the status kept.
 */
const statusKind = status => (status === 401 || status === 403 ? "refused" : status === 404 ? "unconfigured" : status === 429 ? "rate_limited" : status === 408 ? "timeout" : status >= 500 ? "unavailable" : "refused");
const notSent = error => Object.assign(error, { sent: false });

/**
 * Chat completions on an OpenAI-compatible endpoint (a local server or a configured service), JSON response format.
 * Off by default: `unconfigured` without base URL and model. A non-loopback endpoint needs `allowExternal`; data whose
 * usage forbids external inference is refused for it (`request.external_inference === "not-approved"`).
 */
export function openAiAdapter(config, { allowExternal = false, version = "1", timeoutMs = 60_000, retries = 2, fetchImpl = fetch } = {}) {
  const destination = config.baseUrl ? (isLoopback(config.baseUrl) ? "loopback" : "external") : "none";
  const descriptor = { id: "openai-compatible", version, model: config.model, modalities: ["text"], output_schema: "lifepilot.eval.ie-output/v2", timeout_ms: timeoutMs, retries, cost: config.cost, destination };
  return {
    descriptor,
    async call(request, { signal } = {}) {
      if (!config.configured) throw notSent(new InferenceError("unconfigured", "set LIFEPILOT_EVAL_OPENAI_BASE_URL and LIFEPILOT_EVAL_OPENAI_MODEL to evaluate a model"));
      if (destination === "external" && !allowExternal) throw notSent(new InferenceError("refused", "the endpoint is not on this machine: pass --allow-external to send evaluation data to it"));
      if (destination === "external" && request.external_inference !== "allowed") throw notSent(new InferenceError("refused", "this data is not approved for external inference"));
      let response;
      try {
        response = await fetchImpl(new URL("chat/completions", config.baseUrl.endsWith("/") ? config.baseUrl : `${config.baseUrl}/`), {
          // A redirect is never followed: a loopback endpoint must not forward the data elsewhere (3xx -> refused).
          method: "POST", signal, redirect: "manual",
          headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
          body: JSON.stringify({ model: config.model, temperature: 0, response_format: { type: "json_object" }, messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }] }),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new InferenceError("unavailable", `request failed: ${error?.name ?? "error"}`);
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        if (response.status >= 300 && response.status < 400 || response.type === "opaqueredirect") throw new InferenceError("refused", `HTTP ${response.status}: redirects are not followed`, { status: response.status });
        const retryAfter = Number(response.headers.get("retry-after"));
        throw new InferenceError(statusKind(response.status), `HTTP ${response.status}`, { status: response.status, retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null });
      }
      const body = await response.json().catch(() => null);
      const choice = body?.choices?.[0];
      if (choice?.finish_reason === "content_filter" || typeof choice?.message?.refusal === "string") throw new InferenceError("refused", "the model refused");
      if (typeof choice?.message?.content !== "string") throw new InferenceError("schema_error", "no text in the response");
      const usage = body.usage;
      return { raw: choice.message.content, tokens: Number.isInteger(usage?.prompt_tokens) && Number.isInteger(usage?.completion_tokens) ? { input: usage.prompt_tokens, output: usage.completion_tokens } : null };
    },
  };
}
