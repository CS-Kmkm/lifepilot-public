// #231 A08: automated IE comparison (`pnpm eval:compare`, docs/evaluation/compare.md). Runs several diary systems (rule,
// single-call structured output, staged event -> attribute, staged with verify/retry) on the same corpus and splits,
// scores them with an in-process matcher (an approximation of the Python diary scorer, used to rank systems against each
// other; `eval:ie` stays the authority for reported scores), classifies every mismatch into an error taxonomy, pins a
// reproducible manifest per system and records one 1-variable iteration decision. Selection runs use dev + validation
// only; the held-out test split runs only with --final-test, aggregates only, under a separate manifest record that is
// never used for selection. Run limits (--max-requests, --max-cost-usd, --time-limit-s) are used as given, never raised.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseJsonOutput } from "./adapters/contract.mjs";
import { PROMPTS } from "./adapters/prompts.mjs";
import { canonicalJson } from "./scenarios/util.mjs";
import { C02_PROMPT_VERSION, C03_RESOLVER_VERSION, PHASE1_ATTRIBUTES } from "./ie/c02.mjs";
import { MODEL_SYSTEMS, modelSystems } from "./ie/models.mjs";
import { DATA_KINDS, buildTasks } from "./ie/run.mjs";
import { SYSTEMS, visibleInput } from "./ie/systems.mjs";
import { checkTestPins, readPins, splitHash } from "./compare-iterations.mjs";
import { DEFAULT_MAX_RETRIES, STAGED_MODEL_SYSTEMS, STAGED_PREFIX, promptSetHash, stagedMockSystems, stagedModelSystem } from "./ie/staged.mjs";

export const COMPARE_MANIFEST_SCHEMA = "lifepilot.eval.compare-manifest/v1";
export const COMPARE_REPORT_SCHEMA = "lifepilot.eval.compare-report/v1";
export const COMPARE_RESULT_SCHEMA = "lifepilot.eval.compare-result/v1";
export const COMPARE_VERSION = "1";
export const SELECTION_SPLITS = ["dev", "validation"];
export const HELD_OUT_SPLITS = ["test", "challenge"];
export const ERROR_CATEGORIES = ["type", "attribute", "negation", "date", "duplicate", "schema_failure", "missing", "spurious"];
export const DECISIONS = ["adopt", "reject", "stop"];
export const STOP_REASONS = ["no_improvement", "budget_exceeded", "trial_limit_reached", "quality_gate_failed"];
export const METRICS = ["attributes_f1", "events_f1", "strict_f1", "exact_rate"];
export const DEFAULT_COMPARE_SYSTEMS = ["rule", "c02-rule", "c02-staged-rule", "c02-staged-verify-rule"];
const OUTPUT_SCHEMA = "lifepilot.eval.ie-output/v2";

const sha256 = text => createHash("sha256").update(text).digest("hex");

/**
 * Splits of a comparison. Without `finalTest`: dev and validation only (model/prompt selection); a held-out split is an
 * error. With `finalTest`: test (default) or challenge only, never mixed with a selection split.
 */
export function resolveCompareSplits({ split = null, finalTest = false } = {}) {
  const known = [...SELECTION_SPLITS, ...HELD_OUT_SPLITS];
  const wanted = split === null ? (finalTest ? ["test"] : SELECTION_SPLITS) : [split].flat().flatMap(value => String(value).split(",")).filter(Boolean);
  const unknown = wanted.filter(value => !known.includes(value));
  if (unknown.length) throw new Error(`unknown split ${unknown.join(", ")}; known: ${known.join(", ")}`);
  if (!finalTest) {
    const held = wanted.filter(value => HELD_OUT_SPLITS.includes(value));
    if (held.length) throw new Error(`${held.join(", ")} is held out from model/prompt selection: compare it only with --final-test (aggregates only, separate manifest record)`);
  } else {
    const selection = wanted.filter(value => SELECTION_SPLITS.includes(value));
    if (selection.length) throw new Error(`--final-test scores only ${HELD_OUT_SPLITS.join(", ")}; ${selection.join(", ")} belongs to a selection run`);
  }
  if (!wanted.length) throw new Error("--split needs a split");
  return wanted;
}

/** Hash of the corpus every system sees: doc ids, splits and texts in doc id order (gold is not part of it). */
export const inputHash = splitHash;

/**
 * Hash of the prompts a system sends: its own prompt set (staged systems), the Phase 1 diary prompt (single-call model
 * systems), or the C02 prompt / C03 resolver versions (their text lives in src/lp2). null for a system without a prompt.
 */
export function promptHash(system) {
  if (system.prompts) return promptSetHash(system.prompts);
  if (system.kind === "mock") return null;
  if (/^c0[23]-/.test(system.name)) return sha256(canonicalJson({ c02_prompt_version: C02_PROMPT_VERSION, c03_resolver_version: system.name.startsWith("c03-") ? C03_RESOLVER_VERSION : null }));
  return promptSetHash({ diary: PROMPTS.diary });
}

/** Mock and replay systems are never reported as real-model performance. */
export const evaluationMode = system => (system.kind === "model" ? "real-model" : "mock-or-replay");

// --- scoring --------------------------------------------------------------------------------------------------------

const TYPES = Object.keys(PHASE1_ATTRIBUTES);
const STATUSES = ["actual", "planned", "negated"];
const DATE_ATTRIBUTES = new Set(["local_date", "end_local_date"]);
const ANCHOR = { activity: "title", purchase_item: "item" };
const INVALID = Symbol("invalid");
// As evaluation/src/lpeval/ie/common.py norm_text / norm_date / norm_time / norm_number.
const normText = value => (typeof value === "string" ? value.normalize("NFKC").replace(/\s+/g, " ").trim() : null);
const NORMALIZE = {
  title: normText,
  local_date: value => { const text = normText(value); if (text === null || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null; const date = new Date(`${text}T00:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null; },
  start: value => { const m = /^(\d{1,2}):(\d{2})$/.exec(normText(value) ?? ""); return m && Number(m[1]) <= 23 && Number(m[2]) <= 59 ? `${String(Number(m[1])).padStart(2, "0")}:${m[2]}` : null; },
  duration_minutes: value => {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const text = normText(value)?.replace(/[,¥円\s]/g, "");
    return text !== undefined && /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
  },
};
Object.assign(NORMALIZE, { item: NORMALIZE.title, unit: NORMALIZE.title, end_local_date: NORMALIZE.local_date, end: NORMALIZE.start, quantity: NORMALIZE.duration_minutes, amount: NORMALIZE.duration_minutes });
const normalized = (name, value) => (NORMALIZE[name] ? NORMALIZE[name](value) : value);

const spansOf = (value, length) => [value ?? []].flat().filter(span => span && Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.start < span.end && span.end <= length).map(({ start, end }) => [start, end]);
const overlaps = (a, b) => a.some(([s1, e1]) => b.some(([s2, e2]) => Math.max(s1, s2) < Math.min(e1, e2)));
const allSpans = (event, length) => [...spansOf(event.mentions, length), ...Object.values(event.evidence ?? {}).flatMap(spans => spansOf(spans, length))];

/** As the Python scorer's `_weight`: null when the pair may not match; anchor > status > equal attributes > overlap. */
function weight(gold, pred, { anyType = false } = {}) {
  if (!anyType && pred.type !== gold.type) return null;
  const equal = Object.entries(gold.attributes).filter(([key, value]) => pred.attributes[key] !== undefined && pred.attributes[key] !== INVALID && pred.attributes[key] === value).length;
  const anchorKey = ANCHOR[gold.type], hasAnchor = anchorKey !== undefined && gold.attributes[anchorKey] !== undefined;
  const anchor = hasAnchor && pred.attributes[ANCHOR[pred.type] ?? anchorKey] === gold.attributes[anchorKey];
  const overlap = overlaps(pred.spans, gold.spans);
  if (!(anchor || overlap || (!hasAnchor && equal && !anyType))) return null;
  return 1000 * anchor + 100 * (pred.status === gold.status) + 10 * equal + (overlap ? 1 : 0);
}

/** One-to-one pairs by descending weight (ties by gold then prediction index): a greedy stand-in for the scorer's assignment. */
function assign(candidates, usedGold = new Set(), usedPred = new Set()) {
  const pairs = [];
  for (const { i, j, w } of [...candidates].sort((a, b) => b.w - a.w || a.i - b.i || a.j - b.j)) {
    if (usedGold.has(i) || usedPred.has(j)) continue;
    usedGold.add(i); usedPred.add(j); pairs.push({ i, j, w });
  }
  return pairs;
}

const zero = () => ({ tp: 0, fp: 0, fn: 0 });
const outcomeOf = error => (error.kind === "schema_error" ? "schema_failure" : "system_error");

/**
 * Scores one prediction line against one diary-gold doc. Returns {doc_id, split, outcome, counts, errors, burden}:
 * counts of events (type match), strict (and status), attributes and exact events; errors {category, ...} in
 * ERROR_CATEGORIES; burden = estimated fields a person fixes and events (or the document) they review.
 */
export function scoreDoc(doc, line) {
  const length = Array.from(doc.text ?? "").length;
  const counts = { events: zero(), strict: zero(), attributes: zero(), exact: { events: 0, exact: 0 } };
  const errors = [], touched = new Set();
  const burden = { fields_to_fix: 0, review_actions: 0 };
  const error = (category, fields, cost = 1, touch = null) => { errors.push({ category, ...fields }); burden.fields_to_fix += cost; if (touch) touched.add(touch); };
  const gold = (doc.events ?? []).map((event, i) => ({ i, event_id: event.event_id, type: event.type, status: event.status, attributes: Object.fromEntries(Object.entries(event.attributes ?? {}).filter(([, value]) => value !== null && value !== undefined).map(([key, value]) => [key, normalized(key, value)])), spans: allSpans(event, length) }));
  counts.exact.events = gold.length;
  let outcome = "ok", message = null, predicted = [];
  if (line.error) { outcome = outcomeOf(line.error); message = line.error.message ?? line.error.kind; }
  else {
    let value = null;
    try { value = parseJsonOutput(String(line.raw ?? "")); } catch { outcome = "schema_failure"; message = "output is not JSON"; }
    if (outcome === "ok" && (value === null || typeof value !== "object" || !Array.isArray(value.events))) { outcome = "schema_failure"; message = "output must be an object with an `events` array"; }
    if (outcome === "ok") {
      value.events.forEach((event, j) => {
        if (!event || typeof event !== "object" || !TYPES.includes(event.type) || !STATUSES.includes(event.status) || (event.attributes !== undefined && (event.attributes === null || typeof event.attributes !== "object"))) {
          counts.events.fp++; counts.strict.fp++;
          error("schema_failure", { reason: "invalid_event", index: j }, 1, `p${j}`);
          return;
        }
        const attributes = {};
        for (const [key, raw] of Object.entries(event.attributes ?? {})) {
          if (raw === null || raw === undefined) continue;
          if (!PHASE1_ATTRIBUTES[event.type].includes(key)) { counts.attributes.fp++; error("schema_failure", { reason: "unknown_attribute", index: j, attribute: key }, 1, `p${j}`); continue; }
          const value_ = normalized(key, raw);
          // A value that does not normalise is wrong wherever it lands; it is counted once, as a schema failure.
          if (value_ === null) error("schema_failure", { reason: "invalid_value", index: j, attribute: key }, 1, `p${j}`);
          attributes[key] = value_ === null ? INVALID : value_;
        }
        predicted.push({ j, type: event.type, status: event.status, attributes, spans: allSpans(event, length) });
      });
    }
  }
  if (outcome !== "ok") {
    // A failed document: everything in it is entered by hand (one review of the document).
    if (outcome === "schema_failure") errors.push({ category: "schema_failure", reason: line.error ? line.error.kind : "document", message });
    for (const event of gold) {
      counts.events.fn++; counts.strict.fn++; counts.attributes.fn += Object.keys(event.attributes).length;
      burden.fields_to_fix += 1 + Object.keys(event.attributes).length;
    }
    burden.review_actions = 1;
    return { doc_id: doc.doc_id, split: doc.split, outcome, message, counts, errors, burden };
  }
  const compareAttributes = (g, p, where) => {
    let exact = true;
    for (const key of [...new Set([...Object.keys(g?.attributes ?? {}), ...Object.keys(p?.attributes ?? {})])].sort()) {
      const inGold = g && g.attributes[key] !== undefined, inPred = p && p.attributes[key] !== undefined;
      const category = DATE_ATTRIBUTES.has(key) ? "date" : "attribute";
      if (inGold && inPred && p.attributes[key] !== INVALID && p.attributes[key] === g.attributes[key]) { counts.attributes.tp++; continue; }
      exact = false;
      if (!g || !p) { if (inGold) counts.attributes.fn++; else counts.attributes.fp++; continue; }
      if (inPred && p.attributes[key] === INVALID) { if (inGold) counts.attributes.fn++; counts.attributes.fp++; continue; }
      if (inGold && inPred) { counts.attributes.fp++; counts.attributes.fn++; error(category, { kind: "wrong", attribute: key, ...where, gold: g.attributes[key], predicted: p.attributes[key] === INVALID ? "<invalid>" : p.attributes[key] }, 1, `g${g.i}`); }
      else if (inGold) { counts.attributes.fn++; error(category, { kind: "missing", attribute: key, ...where, gold: g.attributes[key] }, 1, `g${g.i}`); }
      else { counts.attributes.fp++; error(category, { kind: "unsupported", attribute: key, ...where, predicted: p.attributes[key] === INVALID ? "<invalid>" : p.attributes[key] }, 1, `g${g.i}`); }
    }
    return exact;
  };
  const weights = gold.map(g => predicted.map(p => weight(g, p)));
  const pairs = assign(gold.flatMap((g, i) => predicted.map((p, j) => ({ i, j, w: weights[i][j] }))).filter(pair => pair.w !== null));
  const matchedGold = new Set(pairs.map(pair => pair.i)), matchedPred = new Set(pairs.map(pair => pair.j));
  for (const { i, j } of pairs) {
    const g = gold[i], p = predicted[j], where = { event_id: g.event_id, type: g.type };
    counts.events.tp++;
    const statusOk = g.status === p.status;
    if (statusOk) counts.strict.tp++; else { counts.strict.fp++; counts.strict.fn++; }
    if (!statusOk) error(g.status === "negated" || p.status === "negated" ? "negation" : "attribute", { kind: "status", attribute: "status", ...where, gold: g.status, predicted: p.status }, 1, `g${i}`);
    if (compareAttributes(g, p, where) && statusOk) counts.exact.exact++;
  }
  // Left over: a gold event and a prediction on the same words with another type are one `type` error.
  const typePairs = assign(gold.flatMap((g, i) => (matchedGold.has(i) ? [] : predicted.map((p, j) => ({ i, j, w: matchedPred.has(j) || p.type === g.type ? null : weight(g, p, { anyType: true }) })))).filter(pair => pair.w !== null), new Set(matchedGold), new Set(matchedPred));
  for (const { i, j } of typePairs) {
    const g = gold[i], p = predicted[j];
    counts.events.fn++; counts.events.fp++; counts.strict.fn++; counts.strict.fp++;
    counts.attributes.fn += Object.keys(g.attributes).length; counts.attributes.fp += Object.keys(p.attributes).length;
    error("type", { event_id: g.event_id, gold: g.type, predicted: p.type, index: p.j }, 1 + Object.keys(g.attributes).length, `g${i}`);
    matchedGold.add(i); matchedPred.add(j);
  }
  predicted.forEach((p, j) => {
    if (matchedPred.has(j)) return;
    counts.events.fp++; counts.strict.fp++; counts.attributes.fp += Object.keys(p.attributes).length;
    const duplicate = pairs.some(pair => weights[pair.i][j] !== null);
    const otherPerson = !duplicate && (doc.distractors ?? []).some(d => d.type === p.type && (overlaps(p.spans, spansOf(d.span, length)) || (ANCHOR[d.type] && p.attributes[ANCHOR[d.type]] === normalized("title", d.anchor))));
    error(duplicate ? "duplicate" : "spurious", { type: p.type, status: p.status, index: p.j, ...(otherPerson ? { other_person: true } : {}) }, 1, `p${p.j}`);
  });
  gold.forEach((g, i) => {
    if (matchedGold.has(i)) return;
    counts.events.fn++; counts.strict.fn++;
    compareAttributes(g, null, {});
    error("missing", { event_id: g.event_id, type: g.type, status: g.status }, 1 + Object.keys(g.attributes).length, `g${i}`);
  });
  burden.review_actions = touched.size;
  return { doc_id: doc.doc_id, split: doc.split, outcome, message, counts, errors, burden };
}

const prf = ({ tp, fp, fn }) => {
  const precision = tp + fp ? tp / (tp + fp) : null, recall = tp + fn ? tp / (tp + fn) : null;
  return { tp, fp, fn, precision, recall, f1: precision !== null && recall !== null && precision + recall ? (2 * precision * recall) / (precision + recall) : tp + fp + fn ? 0 : null };
};

/** Totals of scored docs: P/R/F1, exact rate, failures by outcome, errors by category (all keys present), burden. */
export function aggregate(scores) {
  const sum = (field, key) => scores.reduce((total, score) => total + score.counts[field][key], 0);
  const errors = Object.fromEntries(ERROR_CATEGORIES.map(category => [category, 0]));
  const outcomes = {};
  for (const score of scores) { outcomes[score.outcome] = (outcomes[score.outcome] ?? 0) + 1; for (const entry of score.errors) errors[entry.category]++; }
  const exactEvents = scores.reduce((total, score) => total + score.counts.exact.events, 0), exact = scores.reduce((total, score) => total + score.counts.exact.exact, 0);
  const counts = field => ({ tp: sum(field, "tp"), fp: sum(field, "fp"), fn: sum(field, "fn") });
  const events = prf(counts("events")), strict = prf(counts("strict")), attributes = prf(counts("attributes"));
  return {
    docs: scores.length, failures: scores.filter(score => score.outcome !== "ok").length, outcomes,
    events, strict, attributes, exact: { events: exactEvents, exact, rate: exactEvents ? exact / exactEvents : null },
    metrics: { events_f1: events.f1, strict_f1: strict.f1, attributes_f1: attributes.f1, exact_rate: exactEvents ? exact / exactEvents : null },
    errors, other_person: scores.reduce((total, score) => total + score.errors.filter(entry => entry.other_person).length, 0),
    estimated_correction_burden: { fields_to_fix: scores.reduce((total, score) => total + score.burden.fields_to_fix, 0), review_actions: scores.reduce((total, score) => total + score.burden.review_actions, 0) },
  };
}

/** Per-stage totals of the `staged` records on prediction lines (null when the system is not staged). */
export function stagedTotals(lines) {
  const records = lines.map(line => line.staged).filter(Boolean);
  if (!records.length) return null;
  const add = (target, source) => { for (const [key, value] of Object.entries(source ?? {})) target[key] = (target[key] ?? 0) + value; };
  const totals = { docs: records.length, retries: 0, failures: {}, dropped: {}, stages: {} };
  for (const record of records) {
    totals.retries += record.retries; add(totals.failures, record.failures); add(totals.dropped, record.dropped);
    for (const [stage, value] of Object.entries(record.stages)) {
      const target = totals.stages[stage] ??= { calls: 0, retries: 0, latency_ms: 0, tokens: { input: 0, output: 0 }, cost_usd: 0, failures: {} };
      target.calls += value.calls; target.retries += value.retries; target.latency_ms = Math.round((target.latency_ms + value.latency_ms) * 1000) / 1000;
      target.tokens = target.tokens && value.tokens ? { input: target.tokens.input + value.tokens.input, output: target.tokens.output + value.tokens.output } : null;
      target.cost_usd = target.cost_usd !== null && value.cost_usd !== null ? target.cost_usd + value.cost_usd : null;
      add(target.failures, value.failures);
    }
  }
  return totals;
}

/** Runs one system over the items: a prediction line per doc (as systems.mjs predictAll, keeping the `staged` record). */
export async function predictLines(system, items) {
  const lines = [];
  for (const item of items) {
    const started = performance.now();
    let raw = null, error = null, tokens = null, cost = null, staged = null;
    try {
      const answer = await system.predict("diary", visibleInput(system, { ...item, task: "diary" }));
      if (answer !== null && typeof answer === "object") ({ raw, tokens = null, cost_usd: cost = null, staged = null } = answer); else raw = answer;
    } catch (caught) {
      error = { kind: caught?.kind ?? "system_error", message: String(caught?.message ?? caught) };
      ({ tokens = null, cost_usd: cost = null, staged = null } = caught ?? {});
    }
    lines.push({ doc_id: item.doc_id, split: item.gold?.split ?? null, raw, error, latency_ms: Math.round((performance.now() - started) * 1000) / 1000, tokens, cost_usd: cost, ...(staged ? { staged } : {}) });
  }
  return lines;
}

/** Token and cost totals of a system: 0 for a mock (no model), null for a model as soon as one line's value is unknown. */
function usageOf(system, lines) {
  if (system.kind === "mock") return { tokens: { input: 0, output: 0, total: 0 }, estimated_cost_usd: 0 };
  let tokens = { input: 0, output: 0 }, cost = 0;
  for (const line of lines) {
    tokens = tokens && line.tokens ? { input: tokens.input + line.tokens.input, output: tokens.output + line.tokens.output } : null;
    cost = cost !== null && line.cost_usd !== null && line.cost_usd !== undefined ? cost + line.cost_usd : null;
  }
  return { tokens: tokens ? { ...tokens, total: tokens.input + tokens.output } : null, estimated_cost_usd: cost };
}

/**
 * The model's sampling seed: no adapter sends one (openai-compatible sends model, temperature 0 and response_format; a
 * subscription CLI exposes no seed), so it is null with the reason, never the corpus seed.
 */
export function modelSeedOf(system) {
  if (system.kind === "mock") return { model_seed: null, model_seed_status: "not_applicable" };
  const id = system.descriptor?.id ?? "";
  return { model_seed: null, model_seed_status: /cli/.test(id) ? "unsupported" : "not_sent" };
}

/** openai-compatible sends temperature 0 (adapters.mjs); a subscription CLI does not expose it. */
export const manifestTemperature = system => (system.descriptor && /(^|\.)openai-compatible$/.test(system.descriptor.id) ? 0 : null);

/** The pinned manifest entry of one system (lifepilot.eval.compare-manifest/v1 `systems[]`). */
export function manifestEntry(system, { seed, splits, items, aggregate: totals, lines, elapsedMs, limits }) {
  const descriptor = system.descriptor ?? null;
  return {
    name: system.name, version: system.version ?? null, kind: system.kind, evaluation_mode: evaluationMode(system),
    model: descriptor?.model ?? null,
    temperature: manifestTemperature(system),
    // `seed` / `corpus_seed` generate the diary corpus; `model_seed` is the sampling seed sent to the model (none is).
    seed, corpus_seed: seed, ...modelSeedOf(system), splits, prompt_hash: promptHash(system), schema: OUTPUT_SCHEMA, input_hash: inputHash(items),
    inference_config: {
      adapter: descriptor ? { id: descriptor.id, version: descriptor.version, destination: descriptor.destination, timeout_ms: descriptor.timeout_ms, retries: descriptor.retries, cost: descriptor.cost } : null,
      staged: system.staged ?? null,
      limits: limits ? { max_requests: limits.state.max_requests, max_cost_usd: limits.state.max_cost_usd, time_limit_ms: limits.state.time_limit_ms } : null,
    },
    doc_count: items.length, failure_count: totals.failures, elapsed_ms: elapsedMs, ...usageOf(system, lines),
    estimated_correction_burden: totals.estimated_correction_burden,
  };
}

/**
 * The 1-variable iteration decision for `candidate` against `baseline` (aggregates with `metrics`, `failures`, `errors`).
 * Order: budget (a run limit stopped calls) -> quality gate (candidate failures, schema failures or negation errors above
 * the baseline's; an unevaluated side fails it) -> adopt (metric delta > 0 and >= minImprovement) -> otherwise the
 * no-improvement streak grows: stop at `patience` (no_improvement), at `maxTrials` (trial_limit_reached), else reject.
 */
export function decideIteration({ hypothesis = null, changedVariable = null, baselineSystem, candidateSystem, baseline, candidate, metric = "attributes_f1", minImprovement = 0, trial = 1, maxTrials = 5, patience = 2, noImprovementStreak = 0, limitsState = null }) {
  const record = { hypothesis, changed_variable: changedVariable, baseline_system: baselineSystem, candidate_system: candidateSystem, metric, min_improvement: minImprovement, trial, max_trials: maxTrials, patience,
    baseline_value: baseline?.metrics?.[metric] ?? null, candidate_value: candidate?.metrics?.[metric] ?? null, delta: null, quality_gate: { passed: true, failed: [] }, decision: null, reason: null, stop_reason: null, no_improvement_streak: noImprovementStreak };
  const stop = (reason, detail) => Object.assign(record, { decision: "stop", stop_reason: reason, reason: detail });
  if (limitsState?.stopped) return stop("budget_exceeded", `run limit reached: ${limitsState.stopped} (limits are never raised automatically)`);
  const failed = [];
  if (!baseline || !candidate) failed.push(`${!baseline ? baselineSystem : candidateSystem} unevaluated`);
  else {
    if (candidate.failures > baseline.failures) failed.push(`failures ${candidate.failures} > ${baseline.failures}`);
    if (candidate.errors.schema_failure > baseline.errors.schema_failure) failed.push(`schema_failure ${candidate.errors.schema_failure} > ${baseline.errors.schema_failure}`);
    if (candidate.errors.negation > baseline.errors.negation) failed.push(`negation ${candidate.errors.negation} > ${baseline.errors.negation}`);
  }
  record.quality_gate = { passed: !failed.length, failed };
  if (failed.length) return stop("quality_gate_failed", failed.join("; "));
  if (record.baseline_value === null || record.candidate_value === null) return stop("quality_gate_failed", `${metric} is not defined for both systems`);
  record.delta = record.candidate_value - record.baseline_value;
  if (record.delta > 0 && record.delta >= minImprovement) return Object.assign(record, { decision: "adopt", reason: `${metric} +${record.delta.toFixed(4)}`, no_improvement_streak: 0 });
  record.no_improvement_streak = noImprovementStreak + 1;
  if (record.no_improvement_streak >= patience) return stop("no_improvement", `${metric} delta ${record.delta.toFixed(4)} < ${minImprovement}; ${record.no_improvement_streak} trial(s) without improvement (patience ${patience})`);
  if (trial >= maxTrials) return stop("trial_limit_reached", `trial ${trial} of ${maxTrials}`);
  return Object.assign(record, { decision: "reject", reason: `${metric} delta ${record.delta.toFixed(4)} < ${minImprovement}` });
}

const escape = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const fmt = value => (value === null || value === undefined ? "n/a" : typeof value === "number" ? (Number.isInteger(value) ? String(value) : value.toFixed(3)) : String(value));

/** A self-contained HTML view of the report (no script, every value escaped). */
export function renderCompareHtml(report) {
  const head = ["system", "mode", "docs", "failures", "events F1", "strict F1", "attributes F1", "exact", ...ERROR_CATEGORIES, "fields to fix", "reviews", "tokens", "cost USD", "elapsed ms"];
  const rows = report.systems.map(entry => {
    const m = entry.manifest, a = entry.aggregate;
    return [entry.name, m.evaluation_mode, m.doc_count, m.failure_count, a.metrics.events_f1, a.metrics.strict_f1, a.metrics.attributes_f1, a.metrics.exact_rate, ...ERROR_CATEGORIES.map(category => a.errors[category]), m.estimated_correction_burden.fields_to_fix, m.estimated_correction_burden.review_actions, m.tokens?.total, m.estimated_cost_usd, m.elapsed_ms];
  });
  const table = (header, body) => `<table><thead><tr>${header.map(cell => `<th>${escape(cell)}</th>`).join("")}</tr></thead><tbody>${body.map(row => `<tr>${row.map(cell => `<td>${escape(fmt(cell))}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  const iteration = report.iteration ? table(["field", "value"], Object.entries(report.iteration).filter(([key]) => key !== "quality_gate").map(([key, value]) => [key, value]).concat([["quality_gate", report.iteration.quality_gate.passed ? "passed" : report.iteration.quality_gate.failed.join("; ")]])) : `<p>${escape(report.final_test ? "final test: not used for selection" : "no --baseline/--candidate: no iteration decision")}</p>`;
  const unevaluated = report.unevaluated.length ? `<ul>${report.unevaluated.map(entry => `<li>${escape(entry.name)}: ${escape(entry.reason)}</li>`).join("")}</ul>` : "<p>none</p>";
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>eval:compare ${escape(report.run_id)}</title>
<style>body{font-family:system-ui,sans-serif;margin:1.5rem;color:#1f2328}table{border-collapse:collapse;margin:.5rem 0 1.5rem;font-size:.85rem}th,td{border:1px solid #d0d7de;padding:.25rem .5rem;text-align:right}th:first-child,td:first-child{text-align:left}th{background:#f6f8fa}.note{color:#57606a}</style></head>
<body><h1>IE comparison ${escape(report.run_id)}</h1>
<p>splits: ${escape(report.splits.join(", "))}; docs: ${escape(report.doc_count)}; input_hash: <code>${escape(report.input_hash)}</code>; ${escape(report.final_test ? "final test (aggregates only, never used for selection)" : "selection run (dev/validation)")}</p>
<p class="note">${escape(report.scoring)}</p>
<h2>Systems</h2>${table(head, rows)}
<h2>Iteration</h2>${iteration}
<h2>Unevaluated</h2>${unevaluated}
<h2>Limits</h2><p>${escape(report.limits ? JSON.stringify(report.limits) : "none")}</p>
</body></html>
`;
}

/**
 * The comparison: builds the diary corpus of `splits` once, runs every system on the same items, scores, writes
 * compare-results.jsonl, compare-report.json, compare-report.html and the manifest (compare-manifest.json, or
 * compare-manifest.final-test.json for a final test) into `dir`, and returns the report. A final test keeps no
 * per-document lines and records no iteration decision.
 */
export async function runCompare({ dir, runId = null, seed, atus, splits, finalTest = false, dataKinds = DATA_KINDS, systems, unevaluated = [], limits = null, iteration = null, pins = undefined, permissions = undefined, log = () => {} }) {
  const resolvedSplits = resolveCompareSplits({ split: splits, finalTest });
  const built = buildTasks({ seed, atus, dataDir: null, splits: resolvedSplits, final: finalTest, tasks: ["diary"], dataKinds, ...(permissions ? { permissions } : {}) }).diary;
  const items = built.items;
  // A final test scores only the pinned held-out set: a changed generator or corpus is refused before any system runs.
  const testPins = finalTest ? checkTestPins(items, { seed, splits: resolvedSplits, dataKinds, pins: pins ?? readPins() }) : null;
  if (testPins && !testPins.ok) throw new Error(`final test refused: ${testPins.errors.join("; ")}`);
  const docs = new Map(built.gold.map(doc => [doc.doc_id, doc]));
  const results = [], resultLines = [];
  for (const system of systems) {
    const started = performance.now();
    const lines = await predictLines(system, items);
    const elapsedMs = Math.round(performance.now() - started);
    const scores = lines.map(line => scoreDoc(docs.get(line.doc_id), line));
    const totals = aggregate(scores);
    const bySplit = Object.fromEntries(resolvedSplits.map(split => [split, aggregate(scores.filter(score => score.split === split))]));
    const manifest = manifestEntry(system, { seed, splits: resolvedSplits, items, aggregate: totals, lines, elapsedMs, limits });
    const staged = stagedTotals(lines);
    results.push({ name: system.name, note: system.note ?? null, manifest, aggregate: totals, by_split: finalTest ? null : bySplit, ...(staged ? { staged } : {}) });
    log(`${system.name} [${manifest.evaluation_mode}]: attributes F1 ${fmt(totals.metrics.attributes_f1)}, events F1 ${fmt(totals.metrics.events_f1)}, failures ${totals.failures}/${totals.docs}, errors ${ERROR_CATEGORIES.map(category => `${category} ${totals.errors[category]}`).join(", ")}`);
    if (finalTest) resultLines.push({ schema: COMPARE_RESULT_SCHEMA, level: "system", system: system.name, evaluation_mode: manifest.evaluation_mode, aggregate: totals });
    else lines.forEach((line, at) => resultLines.push({ schema: COMPARE_RESULT_SCHEMA, level: "doc", system: system.name, evaluation_mode: manifest.evaluation_mode, doc_id: line.doc_id, split: line.split, outcome: scores[at].outcome, message: scores[at].message, latency_ms: line.latency_ms, tokens: line.tokens, cost_usd: line.cost_usd, counts: scores[at].counts, errors: scores[at].errors, burden: scores[at].burden, ...(line.staged ? { staged: line.staged } : {}) }));
  }
  let decision = null;
  if (iteration && !finalTest) {
    const find = name => results.find(result => result.name === name)?.aggregate ?? null;
    decision = decideIteration({ ...iteration, baseline: find(iteration.baselineSystem), candidate: find(iteration.candidateSystem), limitsState: limits?.state ?? null });
  }
  const access = finalTest
    ? { mode: "final-test", selection_use: "forbidden", details: "aggregates only: no per-document lines, no iteration decision", record: "compare-manifest.final-test.json" }
    : { mode: "selection", selection_use: "allowed", details: "per-document lines in compare-results.jsonl", record: "compare-manifest.json" };
  // The decision with its experiment context (hypothesis, changed variable and its check, ledger trial) is part of the manifest.
  const iterationRecord = decision ? { experiment: iteration.experiment ?? null, ...decision, variable_check: iteration.variableCheck ?? null, ledger: iteration.ledger ?? null } : null;
  const manifest = { schema: COMPARE_MANIFEST_SCHEMA, version: COMPARE_VERSION, run_id: runId, seed, splits, data_kinds: dataKinds, input_hash: inputHash(items), doc_count: items.length, access, ...(testPins ? { test_pins: testPins.checked } : {}), systems: results.map(result => result.manifest), unevaluated, iteration: iterationRecord };
  const report = {
    schema: COMPARE_REPORT_SCHEMA, version: COMPARE_VERSION, run_id: runId, seed, final_test: finalTest, splits, data_kinds: dataKinds, input_hash: manifest.input_hash, doc_count: items.length, access,
    scoring: "in-process matcher approximating the Python diary scorer (greedy one-to-one matching, simplified normalisation): for ranking systems against each other; eval:ie scores are the reported ones",
    error_categories: ERROR_CATEGORIES, systems: results, unevaluated, iteration: iterationRecord, ...(testPins ? { test_pins: testPins.checked } : {}), limits: limits ? { ...limits.state } : null,
    notes: [
      "evaluation_mode mock-or-replay is never real-model performance; a real model that is not configured is listed in `unevaluated`",
      "the diary corpus is generated from the seed in the same repository the improving agent reads: independence is not claimed",
    ],
  };
  writeFileSync(join(dir, "compare-results.jsonl"), resultLines.map(line => `${JSON.stringify(line)}\n`).join(""));
  writeFileSync(join(dir, "compare-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(dir, "compare-report.html"), renderCompareHtml(report));
  writeFileSync(join(dir, access.record), `${JSON.stringify(manifest, null, 2)}\n`);
  return report;
}

/** Every system name eval:compare accepts (diary-capable mock systems, staged systems, model systems). */
export const COMPARE_SYSTEMS = [...Object.keys(SYSTEMS).filter(name => SYSTEMS[name].tasks.includes("diary")), ...Object.keys(stagedMockSystems()), ...MODEL_SYSTEMS, ...STAGED_MODEL_SYSTEMS];

/**
 * Builds the named systems. Model systems go through models.mjs `modelSystems` once (its configuration checks,
 * unevaluated reasons and --record store); a staged model system wraps the adapter of its base system. Returns
 * {systems, unevaluated, warnings, finish}. Throws for an unknown name.
 */
export function compareSystems(names, options = {}, { env = process.env, limits = null, fetchImpl = fetch, maxRetries = DEFAULT_MAX_RETRIES } = {}) {
  const unknown = names.filter(name => !COMPARE_SYSTEMS.includes(name));
  if (unknown.length) throw new Error(`unknown system ${unknown.join(", ")}`);
  const mocks = stagedMockSystems({ maxRetries });
  const direct = names.filter(name => MODEL_SYSTEMS.includes(name)), staged = names.filter(name => STAGED_MODEL_SYSTEMS.includes(name));
  const bases = [...new Set([...direct, ...staged.map(name => name.replace(STAGED_PREFIX, ""))])];
  const built = bases.length ? modelSystems(bases, options, { env, limits, fetchImpl }) : { systems: [], unevaluated: [], warnings: [], finish: () => null };
  const systems = [], unevaluated = [];
  for (const name of names) {
    if (SYSTEMS[name]) { systems.push(SYSTEMS[name]); continue; }
    if (mocks[name]) { systems.push(mocks[name]); continue; }
    const base = STAGED_MODEL_SYSTEMS.includes(name) ? name.replace(STAGED_PREFIX, "") : name;
    const system = built.systems.find(candidate => candidate.name === base);
    const missing = built.unevaluated.find(candidate => candidate.name === base);
    if (!system) { unevaluated.push({ name, evaluation_mode: "unevaluated", reason: missing?.reason ?? "not built" }); continue; }
    systems.push(base === name ? system : stagedModelSystem(name, system, { limits, maxRetries }));
  }
  return { systems, unevaluated, warnings: built.warnings, finish: built.finish };
}
