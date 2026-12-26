// #231 A08: what keeps the eval:compare improvement loop honest (docs/evaluation/compare.md).
//   - an append-only iteration ledger (.ai/eval-runs/compare-iterations.jsonl): the trial number and the no-improvement
//     streak are derived from earlier records of the same experiment, never taken from the command line; an experiment
//     whose last record is a stop, or that reached its trial limit, refuses to run again; its limits are fixed by its
//     first record;
//   - the one-variable check: the configuration variables of the baseline and the candidate are compared and exactly one
//     may differ, unless the variable is declared explicitly (recorded as an override);
//   - pinned test-split input hashes (compare-test-pins.json): a --final-test run on another corpus is refused.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "./scenarios/util.mjs";

export const LEDGER_SCHEMA = "lifepilot.eval.compare-iteration/v1";
export const PINS_SCHEMA = "lifepilot.eval.compare-test-pins/v1";
export const PINS_PATH = join(dirname(fileURLToPath(import.meta.url)), "compare-test-pins.json");
export const DEFAULT_EXPERIMENT = "diary-ie";
/** Settings fixed by an experiment's first record: a later trial may not change them (no raising the limit mid-way). */
export const FIXED_SETTINGS = ["metric", "min_improvement", "max_trials", "patience", "splits", "data_kinds", "seed"];

const sha256 = text => createHash("sha256").update(text).digest("hex");

// --- ledger ---------------------------------------------------------------------------------------------------------

/** Every record of the ledger (none when the file does not exist). A line that does not parse is an error, never skipped. */
export function readLedger(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(line => line.trim()).map((line, at) => {
    let record;
    try { record = JSON.parse(line); } catch { throw new Error(`${path}:${at + 1}: not JSON (the ledger is append-only; repair it by hand)`); }
    if (record?.schema !== LEDGER_SCHEMA) throw new Error(`${path}:${at + 1}: schema is not ${LEDGER_SCHEMA}`);
    return record;
  });
}

/**
 * The state of `experiment` from the ledger: {trial (the next one), noImprovementStreak, previous, fixed, refusal}.
 * `refusal` is a message when the experiment may not run another trial: its last record is a stop, its trial limit is
 * reached, or `settings` change one of FIXED_SETTINGS of its first record.
 */
export function experimentState(records, experiment, settings) {
  const own = records.filter(record => record.experiment === experiment);
  const previous = own.at(-1) ?? null, first = own[0] ?? null;
  const fixed = first ? Object.fromEntries(FIXED_SETTINGS.map(name => [name, first.settings?.[name] ?? null])) : Object.fromEntries(FIXED_SETTINGS.map(name => [name, settings[name] ?? null]));
  const state = { experiment, trial: own.length + 1, noImprovementStreak: previous?.decision === "adopt" || !previous ? 0 : previous.no_improvement_streak ?? 0, previous, fixed, refusal: null };
  const changed = first ? FIXED_SETTINGS.filter(name => canonicalJson(settings[name] ?? null) !== canonicalJson(fixed[name])) : [];
  if (previous?.decision === "stop") state.refusal = `experiment ${experiment} stopped at trial ${previous.trial} (${previous.stop_reason}): start a new --experiment instead`;
  else if (first && own.length >= fixed.max_trials) state.refusal = `trial_limit_reached: experiment ${experiment} has ${own.length} of ${fixed.max_trials} trials`;
  else if (changed.length) state.refusal = `experiment ${experiment} fixed ${changed.map(name => `${name}=${JSON.stringify(fixed[name])}`).join(", ")} in its first trial; start a new --experiment to change them`;
  return state;
}

/** Appends one record (the run's iteration decision) to the ledger. */
export function appendLedger(path, record) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ schema: LEDGER_SCHEMA, ...record })}\n`);
}

// --- one-variable check ---------------------------------------------------------------------------------------------

/**
 * The configuration variables of a system: architecture (single call, c02 extractor, c03 resolver, staged), backend
 * (the rule/mock it runs, or the adapter and model), verify and max_retries (staged), prompt (hash of what it sends;
 * compared only when the architecture is the same and both send one, since another architecture always sends other
 * prompts and a rule/mock sends none) and
 * temperature.
 */
export function systemVariables(system, { promptHash = null, temperature = null } = {}) {
  const descriptor = system.descriptor ?? null;
  const architecture = system.staged ? "staged" : /^c03-/.test(system.name) ? "c03" : /^c02-/.test(system.name) ? "c02" : "single";
  const backend = descriptor ? `${system.kind === "replay" ? "replay:" : ""}${descriptor.id}:${descriptor.model ?? "unknown"}` : `mock:${system.name.replace(/^c0[23]-(staged-(verify-)?)?/, "") || system.name}`;
  return { architecture, backend, verify: system.staged ? Boolean(system.staged.verify) : null, max_retries: system.staged ? system.staged.max_retries ?? 0 : null, prompt: promptHash, temperature };
}

/**
 * Which variables differ between baseline and candidate, and whether the run may record it as a 1-variable change.
 * Exactly one differing variable: it is the changed variable (a declared one must name it). None: refused (nothing
 * changed). More than one: refused unless `declared` is given, which is then recorded as an override with the list.
 */
export function variableCheck(baseline, candidate, declared = null) {
  // Dependent variables count only when what they depend on is equal: the prompt follows the architecture and exists
  // only when both backends send one (a rule/mock backend has none, so swapping it for a model is the backend change),
  // and the retry limit exists only when both verify.
  const applies = name => (name === "prompt" ? baseline.architecture === candidate.architecture && baseline.prompt != null && candidate.prompt != null : name === "max_retries" ? baseline.verify === true && candidate.verify === true : true);
  const differing = Object.keys(baseline).filter(name => applies(name) && canonicalJson(baseline[name]) !== canonicalJson(candidate[name]));
  if (!differing.length) return { ok: false, differing, changed_variable: null, status: "no_difference", error: "baseline and candidate have the same configuration: nothing to compare" };
  if (differing.length === 1) {
    if (declared && declared !== differing[0]) return { ok: false, differing, changed_variable: null, status: "declared_mismatch", error: `--changed-variable ${declared}, but only ${differing[0]} differs` };
    return { ok: true, differing, changed_variable: differing[0], status: "single", error: null };
  }
  if (!declared) return { ok: false, differing, changed_variable: null, status: "multiple", error: `baseline and candidate differ in ${differing.join(", ")}: a 1-variable experiment changes one; name the variable under test with --changed-variable (recorded as an override)` };
  return { ok: true, differing, changed_variable: declared, status: "declared_override", error: null };
}

// --- pinned test hashes ---------------------------------------------------------------------------------------------

/** Hash of the docs a system sees: doc ids, splits and texts in doc id order (gold is not part of it). compare.mjs inputHash. */
export function splitHash(items) {
  return sha256(canonicalJson([...items].map(item => ({ doc_id: item.doc_id, split: item.split ?? item.gold?.split ?? null, text: item.text ?? null })).sort((a, b) => (a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0))));
}

export function readPins(path = PINS_PATH) {
  const pins = JSON.parse(readFileSync(path, "utf8"));
  if (pins.schema !== PINS_SCHEMA || !Array.isArray(pins.pins)) throw new Error(`${path}: not ${PINS_SCHEMA}`);
  return pins.pins;
}

/**
 * Checks a final test's docs against the pins: for every (seed, split, data kind) the run scores, the hash of its docs
 * must equal the pinned one, and a pin must exist. Returns {ok, checked[], errors[]}.
 */
export function checkTestPins(items, { seed, splits, dataKinds, pins }) {
  const checked = [], errors = [];
  for (const split of splits) for (const kind of dataKinds) {
    const own = items.filter(item => (item.split ?? item.gold?.split) === split && item.gold?.data_kind === kind);
    const hash = splitHash(own), pin = pins.find(entry => entry.seed === seed && entry.split === split && entry.data_kind === kind);
    const entry = { seed, split, data_kind: kind, docs: own.length, input_hash: hash, pinned: pin?.input_hash ?? null, matches: pin ? pin.input_hash === hash && pin.docs === own.length : false };
    checked.push(entry);
    if (!own.length) errors.push(`${split}/${kind}: no docs (data unavailable); a final test scores only pinned, available data kinds (--data-kind)`);
    else if (!pin) errors.push(`${split}/${kind} seed ${seed}: no pinned input_hash in compare-test-pins.json (a new pin is a reviewed commit, never written by the run)`);
    else if (!entry.matches) errors.push(`${split}/${kind} seed ${seed}: input_hash ${hash} (${own.length} docs) differs from the pinned ${pin.input_hash} (${pin.docs} docs): the held-out set changed`);
  }
  return { ok: !errors.length, checked, errors };
}
