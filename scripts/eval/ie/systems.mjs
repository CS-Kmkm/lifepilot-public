// Systems under test for the IE runner (#229 A05). Each writes lifepilot.eval.ie-prediction/v1 lines. A system sees only
// `{task, doc_id, text}`; `oracle` alone is given the gold (an upper-bound check of the scorer, labelled as such).
// A06 adds model adapters with the same `predict` contract.
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { RULE_VERSION, extract } from "./rule.mjs";

export const PREDICTION_SCHEMA = "lifepilot.eval.ie-prediction/v1";
export const TASKS = ["diary", "receipt", "massive"];

const RECEIPT_FIELDS = ["store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount"];

/** The gold re-expressed as each task's output format (what a perfect system would answer). */
export function goldOutput(task, item) {
  if (task === "diary") return { events: item.gold.events.map(({ type, status, attributes, evidence, mentions }) => ({ type, status, attributes, evidence, mentions })) };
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
};

/** Input a system may see: never the gold, except for systems that declare `needsGold` (oracle). */
export const visibleInput = (system, item) => (system.needsGold ? item : { task: item.task, doc_id: item.doc_id, text: item.text ?? null });

/** Runs `system` over `items`; a throwing system yields a typed error line, never a skipped doc. */
export async function predictAll(system, task, items) {
  const lines = [];
  for (const item of items) {
    const started = performance.now();
    let raw = null, error = null;
    try { raw = await system.predict(task, visibleInput(system, { ...item, task })); }
    catch (caught) { error = { kind: caught?.kind ?? "system_error", message: String(caught?.message ?? caught) }; }
    lines.push({ schema: PREDICTION_SCHEMA, doc_id: item.doc_id, task, system: { name: system.name, version: system.version, kind: system.kind }, raw, error, latency_ms: Math.round((performance.now() - started) * 1000) / 1000, cost_usd: null, tokens: null });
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
