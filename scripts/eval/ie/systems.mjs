// Systems under test for the IE runner (#229 A05). Each writes lifepilot.eval.ie-prediction/v1 lines. A system sees only
// `{task, doc_id, text}`; `oracle` alone is given the gold (an upper-bound check of the scorer, labelled as such).
// Model adapters (A06) plug in through `adapterSystem`: `predict` may return a string or {raw, tokens, cost_usd}.
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { InferenceError, invoke } from "../adapters/contract.mjs";
import { PROMPTS } from "../adapters/prompts.mjs";
import { RULE_VERSION, extract } from "./rule.mjs";
import { C02_MOCK_SYSTEMS, shortTextRule } from "./c02.mjs";
import { C03_MOCK_SYSTEMS } from "./c03.mjs";

export const PREDICTION_SCHEMA = "lifepilot.eval.ie-prediction/v1";
export const TASKS = ["diary", "receipt", "massive"];

const RECEIPT_FIELDS = ["store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount"];

/** The gold re-expressed as each task's output format (what a perfect system would answer). */
export function goldOutput(task, item) {
  if (task === "diary") {
    const events = item.gold.events.map(({ type, status, attributes, evidence, mentions }) => ({ type, status, attributes, evidence, mentions }));
    // Gold relations name event ids; the output format names 0-based indexes into `events` (#240).
    const index = id => item.gold.events.findIndex(event => event.event_id === id);
    return item.gold.relations ? { events, relations: item.gold.relations.map(({ type, head, tail }) => ({ type, head: index(head), tail: index(tail) })) } : { events };
  }
  if (task === "receipt") {
    const gold = item.gold;
    return { ...Object.fromEntries(RECEIPT_FIELDS.map(field => [field, gold.header[field].value])), line_items: gold.line_items.map(line => ({ item_name: line.item_name.value, item_price: line.item_price.value, item_quantity: line.item_quantity.value })) };
  }
  if (task === "massive") return { slots: item.gold.slots.map(({ type, value }) => ({ type, value })) };
  throw new Error(`unknown task ${task}`);
}

const EMPTY = { diary: { events: [] }, receipt: { line_items: [] }, massive: { slots: [] } };

export const SYSTEMS = {
  oracle: { name: "oracle", version: "1", kind: "mock", tasks: TASKS, needsGold: true, note: "gold re-serialised: checks that the scorer gives 1.0; not a model", predict: (task, item) => JSON.stringify(goldOutput(task, item)) },
  empty: { name: "empty", version: "1", kind: "mock", tasks: TASKS, note: "always the empty output: the floor every metric must handle", predict: task => JSON.stringify(EMPTY[task]) },
  rule: { name: "rule", version: RULE_VERSION, kind: "mock", tasks: ["diary"], note: "regex baseline written from dev wording only", predict: (task, item) => JSON.stringify(extract(item.text)) },
  // #230 C02, opt-in (c02.mjs): the app extractor on deterministic answers, and the app's non-AI short-text fallback.
  ...C02_MOCK_SYSTEMS,
  "short-text-rule": shortTextRule,
  // #230 C03, opt-in (c03.mjs): the deterministic resolver after the extractor, and the masked relative-date pair.
  ...C03_MOCK_SYSTEMS,
};
/** The systems a run uses when --system is not given (opt-in systems run only when named). */
export const DEFAULT_SYSTEMS = Object.keys(SYSTEMS).filter(name => !SYSTEMS[name].optIn);

/** Input a system may see: never the gold, except for systems that declare `needsGold` (oracle). */
export const visibleInput = (system, item) => (system.needsGold ? item : { task: item.task, doc_id: item.doc_id, text: item.text ?? null, external_inference: item.external_inference ?? "not-approved" });

/**
 * A system backed by a model adapter (contract.mjs): text tasks only (receipts need images: Phase 4). Each call checks
 * the run limits first. An output that fails the Zod validation is still passed on as raw text, because the scorer is
 * the authority on what it is worth (valid events in it can still match), and the prediction line records the failed
 * validation (`validation.kind = schema_error`), counted per result in the report. Every other typed failure becomes
 * the prediction's error. Calls made and their cost are spent on the limits, also when the call failed. Nothing about
 * the input is logged. `kind` is `model` for a live endpoint and `replay` for a replay store.
 */
export function adapterSystem({ name, adapter, limits = null, note = null, kind = "model", invokeOptions = {} }) {
  const tasks = adapter.descriptor.modalities.includes("text") ? Object.keys(PROMPTS) : [];
  return {
    name, version: `${adapter.descriptor.version}+${Object.values(PROMPTS).map(prompt => prompt.version).join(",")}`, kind, tasks, note, descriptor: adapter.descriptor, adapter,
    async predict(task, item) {
      limits?.check();
      const prompt = PROMPTS[task];
      const request = { task, input: item.text, prompt_version: prompt.version, system: prompt.system, prompt: prompt.prompt(item.text), output_schema: prompt.output_schema, external_inference: item.external_inference };
      try {
        const result = await invoke(adapter, request, invokeOptions);
        limits?.spend({ cost_usd: result.cost_usd, attempts: result.attempts });
        return { raw: result.raw, tokens: result.tokens, cost_usd: result.cost_usd };
      } catch (error) {
        // An HTTP error answer (status set, no usage) costs nothing; only a call that may have been billed without usage
        // data (timeout, network failure, an answer without tokens) leaves the cost unknown.
        if (error instanceof InferenceError) limits?.spend({ cost_usd: error.cost_usd ?? (error.status !== null && error.status !== undefined ? 0 : null), attempts: error.attempts ?? 0 });
        if (error instanceof InferenceError && error.kind === "schema_error" && error.raw !== null) return { raw: error.raw, tokens: error.tokens ?? null, cost_usd: error.cost_usd ?? null, validation: { kind: "schema_error", message: error.message } };
        throw error;
      }
    },
  };
}

/** Runs `system` over `items`; a throwing system yields a typed error line, never a skipped doc. */
export async function predictAll(system, task, items) {
  const lines = [];
  for (const item of items) {
    const started = performance.now();
    let raw = null, error = null, tokens = null, cost = null, validation = null, c02 = null;
    try {
      const answer = await system.predict(task, visibleInput(system, { ...item, task }));
      if (answer !== null && typeof answer === "object") ({ raw, tokens = null, cost_usd: cost = null, validation = null, c02 = null } = answer); else raw = answer;
    } catch (caught) {
      error = { kind: caught?.kind ?? "system_error", message: String(caught?.message ?? caught) };
      // A C02 run that failed after some calls keeps their usage on the line (the limits counted them already).
      if (caught?.c02) ({ c02, tokens = null, cost_usd: cost = null } = caught);
    }
    // `c02` (#230 C02): the extractor's per-document record (status, issues, what the mapping to ie-output dropped).
    lines.push({ schema: PREDICTION_SCHEMA, doc_id: item.doc_id, task, system: { name: system.name, version: system.version, kind: system.kind }, raw, error, latency_ms: Math.round((performance.now() - started) * 1000) / 1000, cost_usd: cost, tokens, ...(validation ? { validation } : {}), ...(c02 ? { c02 } : {}) });
  }
  return lines;
}

/** Names a replayed system may carry: they become file names (`replay-<name>`), so no path characters. */
const SYSTEM_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * A replay file (lifepilot.eval.ie-prediction/v1 JSONL) grouped by task. Malformed lines, a missing or unsafe system
 * name, and two systems for one task are input errors.
 */
export function readReplay(path) {
  const byTask = {};
  readFileSync(path, "utf8").split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let record;
    try { record = JSON.parse(line); } catch { throw new Error(`${path}:${index + 1}: not JSON`); }
    if (record.schema !== PREDICTION_SCHEMA || !TASKS.includes(record.task) || typeof record.doc_id !== "string") throw new Error(`${path}:${index + 1}: not a ${PREDICTION_SCHEMA} line with a known task and a doc_id`);
    if (!record.system || typeof record.system !== "object" || typeof record.system.name !== "string" || !SYSTEM_NAME.test(record.system.name)) throw new Error(`${path}:${index + 1}: system.name must match ${SYSTEM_NAME}`);
    const first = byTask[record.task]?.[0];
    if (first && first.system.name !== record.system.name) throw new Error(`${path}:${index + 1}: a second system (${record.system.name}) for task ${record.task}`);
    (byTask[record.task] ??= []).push(record);
  });
  return byTask;
}
