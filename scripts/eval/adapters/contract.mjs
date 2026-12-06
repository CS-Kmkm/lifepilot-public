// Model adapter contract (#229 A06): descriptor, typed errors and `invoke` (timeout, retry, cancel, stale, structured
// output validated with Zod). The app-facing copy of the error kinds is src/contracts/lp2-inference.ts (a test keeps them
// equal). Nothing here logs prompts, raw outputs or credentials.
import { z } from "zod";

/** Typed failures. The first seven are the issue's list; `unavailable` covers network errors and 5xx. */
export const ERROR_KINDS = ["unconfigured", "refused", "timeout", "schema_error", "rate_limited", "cancelled", "stale", "unavailable"];
// Retried automatically inside one invoke. The app contract's `retryableInferenceErrors` also lists `timeout`: a person
// may try again later, but one invoke does not repeat a call that already used its whole time limit.
export const RETRYABLE = new Set(["rate_limited", "unavailable"]);

export class InferenceError extends Error {
  /** `kind` is one of ERROR_KINDS; `retryAfterMs` is honoured (capped) for rate limits; `raw` keeps an unvalidated output. */
  constructor(kind, message, { retryAfterMs = null, raw = null, status = null } = {}) {
    super(message);
    if (!ERROR_KINDS.includes(kind)) throw new Error(`unknown inference error kind ${kind}`);
    this.kind = kind; this.retryAfterMs = retryAfterMs; this.raw = raw; this.status = status;
  }
}

export const descriptorSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  version: z.string().min(1).max(64),
  model: z.string().min(1).max(200).nullable(),
  modalities: z.array(z.enum(["text", "image", "audio"])).min(1),
  output_schema: z.string().min(1),
  timeout_ms: z.number().int().positive().max(600_000),
  retries: z.number().int().min(0).max(5),
  /** USD per million tokens; null = unknown (the result's cost is then null, never 0). */
  cost: z.strictObject({ input_per_mtok: z.number().nonnegative(), output_per_mtok: z.number().nonnegative() }).nullable(),
  /** Where the input goes: nowhere (mock/replay), a loopback endpoint, or an external one. */
  destination: z.enum(["none", "loopback", "external"]),
});

export const tokensSchema = z.strictObject({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() }).nullable();

/** The adapter-side answer of one call: text output and usage. */
const callResultSchema = z.object({ raw: z.string(), tokens: tokensSchema.optional().default(null) });

/** Vision review rubric (A04): the score keys and finding criteria a vision output must use. */
export const VISION_RUBRIC = ["主操作の明瞭さ", "視覚階層", "整列", "余白", "文字の可読性", "状態・根拠の表示", "一貫性"];

/** Structured outputs, validated loosely: the scorer decides what an output is worth. */
const diaryEvents = z.array(z.object({ type: z.string(), status: z.string(), attributes: z.record(z.string(), z.unknown()).optional() }));
/**
 * Structured outputs, validated loosely (the scorer does the rest). Diary: ie-output/v1 (events) and v2 (#240: plus the
 * optional `relations` [{type, head, tail}], head/tail = indexes into `events`). Both stay accepted.
 */
export const OUTPUT_SCHEMAS = {
  "lifepilot.eval.ie-output/v1": z.object({ events: diaryEvents }),
  "lifepilot.eval.ie-output/v2": z.object({ events: diaryEvents, relations: z.array(z.object({ type: z.string(), head: z.number().int().nonnegative(), tail: z.number().int().nonnegative() })).nullable().optional() }),
  "lifepilot.eval.slot-output/v1": z.object({ slots: z.array(z.object({ type: z.string(), value: z.unknown() })) }),
  // #230 C02: the app extractor's C01 answer, checked loosely here; src/lp2/diary-extraction.ts applies the strict contract.
  "lifepilot.diary-extraction-output/v1": z.object({ events: z.array(z.unknown()) }),
  // Vision review of one screenshot (#240): a 1-5 score per rubric item and findings with a box in image pixels.
  "lifepilot.eval.vision-output/v1": z.object({
    // Exactly the rubric items (src: scripts/eval/vision.mjs RUBRIC): a missing or renamed item is a schema error.
    scores: z.strictObject(Object.fromEntries(VISION_RUBRIC.map(item => [item, z.number().int().min(1).max(5)]))),
    findings: z.array(z.object({ criterion: z.enum(VISION_RUBRIC), severity: z.enum(["high", "medium", "low"]), box: z.object({ x: z.number().nonnegative(), y: z.number().nonnegative(), width: z.number().positive(), height: z.number().positive() }), evidence: z.string().min(1) })),
  }),
};

/** JSON of a text output: the whole text or the first fenced ```json block (as the scorers parse it). */
export function parseJsonOutput(raw) {
  const text = raw.trim();
  try { return JSON.parse(text); } catch { /* try a fenced block */ }
  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ } }
  throw new InferenceError("schema_error", "output is not JSON", { raw });
}

export const costOf = (cost, tokens) => (cost && tokens ? (tokens.input * cost.input_per_mtok + tokens.output * cost.output_per_mtok) / 1e6 : null);

/** A wait that ends early when `signal` aborts; its listener is removed either way (no leak across retries). */
async function abortableSleep(sleep, ms, signal) {
  if (!signal) return sleep(ms);
  let onAbort;
  try {
    await Promise.race([sleep(ms), new Promise(resolve => { onAbort = resolve; if (signal.aborted) resolve(); else signal.addEventListener("abort", onAbort, { once: true }); })]);
  } finally { signal.removeEventListener("abort", onAbort); }
}

/**
 * One inference with the adapter's limits. `adapter = {descriptor, call(request, {signal}) -> {raw, tokens}}`.
 * request = {task, input, output_schema?, deadline?}. Returns {raw, output, tokens, cost_usd, latency_ms, attempts, adapter}
 * or throws InferenceError with `attempts` (calls made; 0 when nothing was sent), `latency_ms`, and for schema errors
 * `raw`, `tokens` and `cost_usd` (the call happened and may have cost money).
 */
export async function invoke(adapter, request, { signal = null, timeoutMs = null, retries = null, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = () => Date.now(), maxBackoffMs = 30_000 } = {}) {
  const descriptor = descriptorSchema.parse(adapter.descriptor);
  const schemaName = request.output_schema ?? descriptor.output_schema;
  const schema = OUTPUT_SCHEMAS[schemaName];
  if (!schema) throw new Error(`unknown output schema ${schemaName}`);
  const limit = timeoutMs ?? descriptor.timeout_ms, tries = 1 + (retries ?? descriptor.retries);
  const started = now();
  const meta = { id: descriptor.id, version: descriptor.version, model: descriptor.model };
  let sent = 0;
  const finish = error => Object.assign(error, { attempts: sent, latency_ms: now() - started, adapter: meta });
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw finish(new InferenceError("cancelled", "cancelled before the call"));
    const controller = new AbortController();
    const onAbort = () => controller.abort("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort("timeout"), limit);
    let error;
    try {
      sent++;
      const result = callResultSchema.parse(await Promise.race([
        adapter.call(request, { signal: controller.signal }),
        new Promise((_, reject) => controller.signal.addEventListener("abort", () => reject(new InferenceError(controller.signal.reason === "timeout" ? "timeout" : "cancelled", controller.signal.reason === "timeout" ? `no answer within ${limit} ms` : "cancelled by the caller")), { once: true })),
      ]));
      const cost = costOf(descriptor.cost, result.tokens);
      // An answer that arrives after the request's deadline is stale: it is not used, whatever it says.
      if (request.deadline && now() > Date.parse(request.deadline)) throw Object.assign(new InferenceError("stale", "answered after the request deadline"), { tokens: result.tokens, cost_usd: cost });
      let parsed;
      try { parsed = schema.safeParse(parseJsonOutput(result.raw)); } catch (caught) { parsed = { success: false, error: caught }; }
      if (!parsed.success) throw Object.assign(new InferenceError("schema_error", `output does not match ${schemaName}`, { raw: result.raw }), { tokens: result.tokens, cost_usd: cost });
      return { raw: result.raw, output: parsed.data, tokens: result.tokens, cost_usd: cost, latency_ms: now() - started, attempts: sent, adapter: meta };
    } catch (caught) {
      error = caught instanceof InferenceError ? caught
        : caught instanceof z.ZodError ? new InferenceError("schema_error", "adapter returned no text output")
          : new InferenceError("unavailable", String(caught?.message ?? caught));
      // A refusal decided before anything was sent (external endpoint, unapproved data) is not a call.
      if (error.sent === false) sent--;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (!RETRYABLE.has(error.kind) || attempt >= tries || signal?.aborted) throw finish(error);
    await abortableSleep(sleep, Math.min(maxBackoffMs, error.retryAfterMs ?? 1000 * 2 ** (attempt - 1)), signal);
  }
}

/**
 * Run limits for an improving agent. `requests` counts calls made (retries included; refusals before sending are not),
 * `cost_usd` is null as soon as one call's cost is unknown (never reported as 0). A cost limit needs known prices
 * (the CLI refuses it otherwise). `check()` throws `cancelled` once a limit is reached.
 */
export function budget({ maxRequests = null, maxCostUsd = null, timeLimitMs = null, now = () => Date.now() } = {}) {
  const started = now();
  let known = 0;
  const state = { max_requests: maxRequests, max_cost_usd: maxCostUsd, time_limit_ms: timeLimitMs, requests: 0, cost_usd: 0, cost_unknown: 0, stopped: null };
  return {
    state,
    check() {
      if (!state.stopped && maxRequests !== null && state.requests >= maxRequests) state.stopped = `max requests ${maxRequests}`;
      if (!state.stopped && maxCostUsd !== null && (state.cost_unknown > 0 || known >= maxCostUsd)) state.stopped = state.cost_unknown > 0 ? `max cost ${maxCostUsd} USD: a call's cost is unknown` : `max cost ${maxCostUsd} USD`;
      if (!state.stopped && timeLimitMs !== null && now() - started >= timeLimitMs) state.stopped = `time limit ${timeLimitMs} ms`;
      if (state.stopped) throw new InferenceError("cancelled", `run limit reached: ${state.stopped}`);
    },
    spend({ cost_usd = null, attempts = 1 } = {}) {
      if (attempts <= 0) return;
      state.requests += attempts;
      if (cost_usd === null) state.cost_unknown++; else known += cost_usd;
      state.cost_usd = state.cost_unknown > 0 ? null : known;
    },
  };
}

/**
 * The existing PC worker (#182) as seen by this contract, for a future adapter: its failure and stop reasons mapped to
 * the typed kinds. The worker's permissions, purposes, expiry and daily limit are untouched; no evaluation goes through it.
 */
export const WORKER_FAILURE_KINDS = { no_answer: "timeout", invalid_answer: "schema_error", tool_use: "refused", codex_error: "unavailable" };
export const WORKER_STOP_KINDS = { revision_conflict: "stale", source_stopped: "cancelled" };
export function fromWorkerFailure({ failure_reason = null, stop_reason = null } = {}) {
  const kind = (failure_reason && WORKER_FAILURE_KINDS[failure_reason]) ?? (stop_reason && WORKER_STOP_KINDS[stop_reason]);
  if (!kind) throw new Error(`unknown worker outcome ${failure_reason ?? stop_reason}`);
  return new InferenceError(kind, `worker ${failure_reason ?? stop_reason}`);
}
