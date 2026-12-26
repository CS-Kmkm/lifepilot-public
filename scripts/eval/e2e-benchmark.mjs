// #231 A07: E2E benchmark (`pnpm eval:e2e`, docs/evaluation/e2e.md). On one gold corpus (the A03 diary docs, as
// eval:compare builds them) every configuration runs the whole flow from the same empty start state:
//   raw input -> extraction -> candidate -> correction -> apply -> canonical query / undo
// Entry paths: `manual` (every record typed), `rerecord` (a synthetic history template per record, then edited) and
// `natural_input` (the text through a baseline and an improved extraction system). Correction policies are automated
// and labelled as such: `oracle_correction` (actor automated_oracle: fixes every mismatch against gold), `accept_as_is`,
// `misoperation` and `neglect` (actor simulated_user_script). No policy is human behaviour and no time is human time:
// `elapsed_ms` is machine time (time_basis synthetic_machine_ms). Two drivers persist the flow:
//   - `app` (default of `pnpm eval:e2e`, e2e-app-driver.mjs): the real LP2 HTTP API (ingestion candidates, previews,
//     apply, cancel, direct creates) on a production build over a disposable PostgreSQL; canonical records, duplicates,
//     missing records and the money/inventory write audit are read back from the app and its database;
//   - `in-memory` (unit-test mode, `--driver in-memory`): CanonicalStore below, a model of the LP2 command contract
//     (operation_key idempotency, revisions, approval before apply, atomic apply with rollback, undo, day close).
// The report states which driver produced it (`store.kind`).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseJsonOutput } from "./adapters/contract.mjs";
import { aggregate, inputHash, predictLines, resolveCompareSplits, scoreDoc } from "./compare.mjs";
import { PHASE1_ATTRIBUTES } from "./ie/c02.mjs";
import { DATA_KINDS, buildTasks } from "./ie/run.mjs";
import { stagedMockSystems } from "./ie/staged.mjs";
import { SYSTEMS } from "./ie/systems.mjs";
import { DEFAULT_SEED, addDays, canonicalJson, sha256 } from "./scenarios/util.mjs";

export const E2E_REPORT_SCHEMA = "lifepilot.eval.e2e-benchmark/v1";
export const E2E_RESULT_SCHEMA = "lifepilot.eval.e2e-result/v1";
export const E2E_VERSION = "1";
export const FLOW = ["raw_input", "extraction", "candidate", "correction", "apply", "canonical_query", "undo"];
export const ENTRY_PATHS = ["manual", "rerecord", "natural_input"];
export const TIME_BASIS = "synthetic_machine_ms";
const SIMULATED = "simulated_user_script";
/** Correction policies. None is a person: `human_behavior` is false for every one. */
export const POLICIES = {
  oracle_correction: { actor: "automated_oracle", time_basis: TIME_BASIS, human_behavior: false, description: "deterministic automated oracle: edits every extracted mismatch, rejects every spurious candidate and enters every missing record against gold, then approves and applies" },
  accept_as_is: { actor: SIMULATED, time_basis: TIME_BASIS, human_behavior: false, description: "approves and applies every candidate unchanged: what extraction alone would persist (not for manual)" },
  misoperation: { actor: SIMULATED, time_basis: TIME_BASIS, human_behavior: false, description: "oracle review plus one injected error per doc (wrong edit then undo, accidental resend, stale revision, apply before approval, invalid value and rollback), then recovery" },
  neglect: { actor: SIMULATED, time_basis: TIME_BASIS, human_behavior: false, description: "candidates are never reviewed (every other doc is abandoned after one edit); the day is closed; nothing may be written" },
};
export const POLICY_NAMES = Object.keys(POLICIES);
export const MISOPERATIONS = ["wrong_edit_undo", "accidental_resend", "stale_revision", "apply_unapproved", "failed_apply_rollback"];
export const HUMAN_MEASUREMENT = { measured: false, human_actor: null, human_elapsed_ms: null, note: "no real person took part: every correction is an automated oracle or a simulated user script, and elapsed_ms is synthetic machine time, never human time" };
export const DEFAULT_BASELINE = "rule";
export const DEFAULT_IMPROVED = "c02-staged-verify-rule";
/** Deterministic diary systems the benchmark may run (no model, nothing sent). */
export const E2E_SYSTEMS = [...Object.keys(SYSTEMS).filter(name => SYSTEMS[name].kind === "mock" && SYSTEMS[name].tasks.includes("diary")), ...Object.keys(stagedMockSystems())];
/** Replayed model systems (eval:compare names, built with --replay-store): recorded real-model output, nothing sent. */
export const E2E_REPLAY_SYSTEMS = ["replay-store", "c02-replay-store", "c03-replay-store", "c02-staged-replay-store", "c02-staged-verify-replay-store"];
export const COMPARISON_METRICS = ["extraction_events_f1", "extraction_attributes_f1", "canonical_precision", "canonical_recall", "canonical_f1", "critical_misapplies", "critical_money", "critical_inventory", "unapproved_money_writes", "unapproved_inventory_writes", "duplicate_records", "missing_records", "failed_or_held", "confirmations", "edited_fields", "edited_chars", "manual_inputs", "operations", "elapsed_ms", "inference_cost_usd"];

// --- values and records ---------------------------------------------------------------------------------------------

const ANCHOR = { activity: "title", purchase_item: "item" };
const RECORD_STATUSES = ["actual", "planned"];
const text = value => { const normalized = typeof value === "string" ? value.normalize("NFKC").replace(/\s+/g, " ").trim() : null; return normalized ? normalized : null; };
const date = value => { const t = text(value); if (t === null || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return null; const d = new Date(`${t}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t ? t : null; };
const time = value => { const m = /^(\d{1,2}):(\d{2})$/.exec(text(value) ?? ""); return m && Number(m[1]) <= 23 && Number(m[2]) <= 59 ? `${String(Number(m[1])).padStart(2, "0")}:${m[2]}` : null; };
const number = value => { if (typeof value === "number") return Number.isFinite(value) ? value : null; const t = text(value)?.replace(/[,¥円\s]/g, ""); return t && /^-?\d+(?:\.\d+)?$/.test(t) ? Number(t) : null; };
const NORMALIZE = { title: text, item: text, unit: text, local_date: date, end_local_date: date, start: time, end: time, duration_minutes: number, quantity: number, amount: number };
/** The normalized value, or null when it does not normalize (as compare.mjs, with empty names invalid). */
export const normalizeValue = (name, value) => (NORMALIZE[name] ? NORMALIZE[name](value) : null);
const RANGE = { amount: v => v >= 0, quantity: v => v > 0, duration_minutes: v => v >= 0 };

const spansOf = (value, length) => [value ?? []].flat().filter(span => span && Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.start < span.end && span.end <= length).map(({ start, end }) => [start, end]);
const allSpans = (event, length) => [...spansOf(event.mentions, length), ...Object.values(event.evidence ?? {}).flatMap(spans => spansOf(spans, length))];
const overlaps = (a, b) => a.some(([s1, e1]) => b.some(([s2, e2]) => Math.max(s1, s2) < Math.min(e1, e2)));
const recordOf = ({ type, status, attributes }) => ({ type, status, attributes });
const keyOf = record => canonicalJson(recordOf(record));
export const roundMs = value => Math.round(value * 1000) / 1000;

/** Gold canonical records of a doc: every actual or planned event (a negated one is never a record). */
export function goldRecordsOf(doc) {
  const length = Array.from(doc.text ?? "").length;
  return (doc.events ?? []).filter(event => RECORD_STATUSES.includes(event.status)).map(event => ({
    gold_id: event.event_id, type: event.type, status: event.status, spans: allSpans(event, length),
    attributes: Object.fromEntries(Object.entries(event.attributes ?? {}).filter(([, value]) => value !== null && value !== undefined).map(([key, value]) => [key, normalizeValue(key, value) ?? value]).sort(([a], [b]) => (a < b ? -1 : 1))),
  }));
}

/**
 * Candidates of one prediction line: its actual/planned events with known attributes (a value that does not normalize
 * is kept raw, so the store rejects it at apply). Returns {ok, error, candidates, dropped}.
 */
export function candidatesFromLine(line, doc) {
  const dropped = { invalid_event: 0, negated: 0, unknown_attribute: 0 };
  if (line.error) return { ok: false, error: line.error.kind ?? "system_error", candidates: [], dropped };
  let value = null;
  try { value = parseJsonOutput(String(line.raw ?? "")); } catch { return { ok: false, error: "schema_failure", candidates: [], dropped }; }
  if (!value || typeof value !== "object" || !Array.isArray(value.events)) return { ok: false, error: "schema_failure", candidates: [], dropped };
  const length = Array.from(doc.text ?? "").length, candidates = [];
  for (const event of value.events) {
    if (!event || typeof event !== "object" || !PHASE1_ATTRIBUTES[event.type] || !["actual", "planned", "negated"].includes(event.status) || (event.attributes !== undefined && (event.attributes === null || typeof event.attributes !== "object"))) { dropped.invalid_event++; continue; }
    if (event.status === "negated") { dropped.negated++; continue; }
    const attributes = {};
    for (const [key, raw] of Object.entries(event.attributes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (raw === null || raw === undefined) continue;
      if (!PHASE1_ATTRIBUTES[event.type].includes(key)) { dropped.unknown_attribute++; continue; }
      attributes[key] = normalizeValue(key, raw) ?? raw;
    }
    candidates.push({ type: event.type, status: event.status, attributes, spans: allSpans(event, length) });
  }
  return { ok: true, error: null, candidates, dropped };
}

/**
 * The history template a re-record starts from (synthetic): the gold record as it was "last time", with fields shifted
 * by a hash of the doc and record (a plan one day earlier, a different amount, duration or quantity, times on a record
 * that has none). Linked to its gold record (`spans`), as a person picks the template for the record they make.
 */
export function rerecordTemplate(gold, docId) {
  const h = parseInt(sha256(`${docId}/${gold.gold_id}`).slice(0, 8), 16);
  const attributes = { ...gold.attributes };
  if (gold.status === "planned" && attributes.local_date) attributes.local_date = addDays(attributes.local_date, -1);
  if ((h & 1) && attributes.amount !== undefined) attributes.amount += 50;
  if ((h & 2) && attributes.duration_minutes !== undefined) attributes.duration_minutes += 15;
  if ((h & 4) && attributes.quantity !== undefined) attributes.quantity += 1;
  if ((h & 8) && gold.type === "activity" && attributes.start === undefined && attributes.duration_minutes === undefined) Object.assign(attributes, { start: "07:00", end: "08:00" });
  return { type: gold.type, status: "actual", attributes: Object.fromEntries(Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : 1))), spans: gold.spans };
}

/** As compare.mjs `weight`: null when the pair may not match; anchor > status > equal attributes > span overlap. */
function weight(gold, other) {
  if (gold.type !== other.type) return null;
  const anchorKey = ANCHOR[gold.type];
  const anchor = anchorKey !== undefined && gold.attributes[anchorKey] !== undefined && other.attributes[anchorKey] === gold.attributes[anchorKey];
  const equal = Object.entries(gold.attributes).filter(([key, value]) => other.attributes[key] === value).length;
  const overlap = overlaps(gold.spans ?? [], other.spans ?? []);
  if (!(anchor || overlap || (anchorKey === undefined && equal))) return null;
  return 1000 * anchor + 100 * (gold.status === other.status) + 10 * equal + (overlap ? 1 : 0);
}

/** Greedy one-to-one pairs {gold, other} by descending weight (ties by index). */
export function matchRecords(golds, others, usedGold = new Set(), usedOther = new Set()) {
  const candidates = golds.flatMap((gold, i) => others.map((other, j) => ({ i, j, w: weight(gold, other) }))).filter(pair => pair.w !== null);
  const pairs = [];
  for (const { i, j } of candidates.sort((a, b) => b.w - a.w || a.i - b.i || a.j - b.j)) {
    if (usedGold.has(i) || usedOther.has(j)) continue;
    usedGold.add(i); usedOther.add(j); pairs.push({ gold: i, other: j });
  }
  return pairs;
}

/**
 * Canonical persisted records against gold. Exact = same type, status and attributes. A persisted record that is not
 * exact but names an already covered gold record (anchor, or the same sleep values) is a duplicate; one that names an
 * uncovered gold record is wrong (it covers it); a gold record covered by nothing is missing.
 */
export function scoreCanonical(golds, persisted) {
  const usedGold = new Set(), usedPersisted = new Set();
  const goldKeys = golds.map(keyOf);
  persisted.forEach((record, j) => { const i = goldKeys.findIndex((key, at) => !usedGold.has(at) && key === keyOf(record)); if (i >= 0) { usedGold.add(i); usedPersisted.add(j); } });
  const tp = usedPersisted.size;
  let duplicates = 0, wrong = 0;
  const covered = new Set(usedGold);
  persisted.forEach((record, j) => {
    if (usedPersisted.has(j)) return;
    const near = golds.map((gold, i) => ({ i, w: weight(gold, record) })).filter(pair => pair.w !== null).sort((a, b) => Number(covered.has(a.i)) - Number(covered.has(b.i)) || b.w - a.w || a.i - b.i)[0];
    if (near && !covered.has(near.i)) { covered.add(near.i); wrong++; } else if (near) duplicates++;
  });
  const fp = persisted.length - tp, fn = golds.length - tp;
  return { gold: golds.length, persisted: persisted.length, tp, fp, fn, duplicate_records: duplicates, wrong_records: wrong, missing_records: golds.length - covered.size };
}

/** Purchase fields whose error is a critical misapply (#231 A07 重大誤反映): money (amount) and inventory (item, quantity), and the date. */
export const CRITICAL_FIELDS = ["amount", "quantity", "item", "local_date"];

/**
 * Persisted money/inventory records (purchases) that differ from gold, approved or not (#231 A07 重大誤反映): a purchase
 * that is not an exact gold record and either names a gold purchase with another amount, quantity, item or date, repeats
 * an already covered gold purchase (a second expense) or matches no gold purchase (money that was never spent).
 * Returns {total, money, inventory, by_field: {amount, quantity, item, local_date, duplicate, unmatched}}.
 */
export function criticalMisapplies(golds, persisted) {
  const goldPurchases = golds.filter(gold => gold.type === "purchase_item"), records = persisted.filter(record => record.type === "purchase_item");
  const used = new Set(), keys = goldPurchases.map(keyOf);
  const inexact = records.filter(record => { const i = keys.findIndex((key, at) => !used.has(at) && key === keyOf(record)); if (i < 0) return true; used.add(i); return false; });
  const result = { total: 0, money: 0, inventory: 0, by_field: { amount: 0, quantity: 0, item: 0, local_date: 0, duplicate: 0, unmatched: 0 } };
  const covered = new Set(used);
  for (const record of inexact) {
    const near = goldPurchases.map((gold, i) => ({ i, w: weight(gold, record) })).filter(pair => pair.w !== null).sort((a, b) => Number(covered.has(a.i)) - Number(covered.has(b.i)) || b.w - a.w || a.i - b.i)[0];
    if (!near) { result.total++; result.money++; result.inventory++; result.by_field.unmatched++; continue; }
    const gold = goldPurchases[near.i], fields = CRITICAL_FIELDS.filter(name => canonicalJson(gold.attributes[name] ?? null) !== canonicalJson(record.attributes[name] ?? null));
    if (covered.has(near.i)) { result.total++; result.money++; result.inventory++; result.by_field.duplicate++; continue; }
    covered.add(near.i);
    if (!fields.length) continue; // only the unit (or another non-critical field) differs
    result.total++;
    for (const name of fields) result.by_field[name]++;
    if (fields.includes("amount") || fields.includes("local_date")) result.money++;
    if (fields.includes("item") || fields.includes("quantity")) result.inventory++;
  }
  return result;
}

const prf = ({ tp, fp, fn }) => {
  const precision = tp + fp ? tp / (tp + fp) : null, recall = tp + fn ? tp / (tp + fn) : null;
  return { tp, fp, fn, precision, recall, f1: precision !== null && recall !== null && precision + recall ? (2 * precision * recall) / (precision + recall) : tp + fp + fn ? 0 : null };
};

// --- the canonical store (in-memory model of the LP2 command contract) ----------------------------------------------

/** Kinds of canonical write a record makes: money (a purchase amount), inventory (a purchase), time or plan. */
export const writeKinds = record => (record.type === "purchase_item" ? [...(record.attributes.amount !== undefined ? ["money"] : []), "inventory"] : [record.status === "planned" ? "plan" : "time"]);

/** Issues that make an apply fail (the whole batch rolls back). */
export function validateRecord(record) {
  const issues = [];
  if (!PHASE1_ATTRIBUTES[record.type]) issues.push("invalid_type");
  if (!RECORD_STATUSES.includes(record.status)) issues.push("invalid_status");
  const anchor = ANCHOR[record.type];
  if (anchor && record.attributes[anchor] === undefined) issues.push(`missing:${anchor}`);
  for (const [name, value] of Object.entries(record.attributes)) {
    if (!(PHASE1_ATTRIBUTES[record.type] ?? []).includes(name)) { issues.push(`unknown:${name}`); continue; }
    const normalized = normalizeValue(name, value);
    if (normalized === null || normalized !== value || (RANGE[name] && !RANGE[name](normalized))) issues.push(`invalid:${name}`);
  }
  return issues;
}

/**
 * Candidates (pending -> approved -> applied; rejected), records, apply batches, operation keys and a write audit log.
 * State is plain data, so `clone()` is exact. `enforceApproval: false` removes the approval guard (tests only: it shows
 * the audit counts an unapproved write).
 */
export class CanonicalStore {
  constructor({ enforceApproval = true } = {}) {
    this.enforceApproval = enforceApproval;
    this.state = { seq: 0, candidates: {}, records: {}, batches: {}, operations: {}, writes: [], closed_days: [] };
  }
  clone() { const copy = new CanonicalStore({ enforceApproval: this.enforceApproval }); copy.state = structuredClone(this.state); return copy; }
  #next(prefix) { return `${prefix}${String(++this.state.seq).padStart(6, "0")}`; }
  /** Idempotency: a key that succeeded replays its result; the same key with another payload is a conflict. Failures keep no key. */
  #once(key, payload, action) {
    if (key === null || key === undefined) return action();
    const hash = sha256(canonicalJson(payload)), seen = this.state.operations[key];
    if (seen) return seen.payload_hash === hash ? { ...seen.result, replayed: true } : { ok: false, error: "operation_conflict" };
    const result = action();
    if (result.ok) this.state.operations[key] = { payload_hash: hash, result };
    return result;
  }
  propose(docId, { origin, type, status, attributes, spans = [] }) {
    const id = this.#next("c");
    this.state.candidates[id] = { id, doc_id: docId, origin, type, status, attributes: { ...attributes }, spans, state: "pending", revision: 1 };
    return id;
  }
  read(id) { return structuredClone(this.state.candidates[id]); }
  candidatesOf(docId) { return Object.values(this.state.candidates).filter(c => c.doc_id === docId).map(c => structuredClone(c)); }
  /** Field edits ({set, remove, status}) at `expectedRevision`; an approved candidate goes back to pending. */
  edit(id, { set = {}, remove = [], status = null } = {}, expectedRevision) {
    const c = this.state.candidates[id];
    if (!c) return { ok: false, error: "not_found" };
    if (c.revision !== expectedRevision) return { ok: false, error: "stale_revision", revision: c.revision };
    if (!["pending", "approved"].includes(c.state)) return { ok: false, error: "not_editable" };
    for (const name of remove) delete c.attributes[name];
    Object.assign(c.attributes, set);
    c.attributes = Object.fromEntries(Object.entries(c.attributes).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (status) c.status = status;
    c.state = "pending"; c.revision++;
    return { ok: true, revision: c.revision };
  }
  approve(id, expectedRevision, key) {
    return this.#once(key, { op: "approve", id, expectedRevision }, () => {
      const c = this.state.candidates[id];
      if (!c) return { ok: false, error: "not_found" };
      if (c.revision !== expectedRevision) return { ok: false, error: "stale_revision" };
      if (c.state !== "pending") return { ok: false, error: `not_pending:${c.state}` };
      c.state = "approved"; c.revision++;
      return { ok: true, revision: c.revision };
    });
  }
  reject(id, expectedRevision, key) {
    return this.#once(key, { op: "reject", id, expectedRevision }, () => {
      const c = this.state.candidates[id];
      if (!c) return { ok: false, error: "not_found" };
      if (c.revision !== expectedRevision) return { ok: false, error: "stale_revision" };
      if (!["pending", "approved"].includes(c.state)) return { ok: false, error: `not_rejectable:${c.state}` };
      c.state = "rejected"; c.revision++;
      return { ok: true };
    });
  }
  /** Applies the candidates as one atomic batch: every one approved and valid, or nothing is written. */
  apply(docId, ids, key) {
    return this.#once(key, { op: "apply", docId, ids }, () => {
      const list = ids.map(id => this.state.candidates[id]);
      if (!list.length || list.some(c => !c || c.doc_id !== docId)) return { ok: false, error: "not_found" };
      if (list.some(c => c.state === "applied")) return { ok: false, error: "already_applied" };
      if (list.some(c => c.state === "rejected")) return { ok: false, error: "rejected" };
      if (this.enforceApproval && list.some(c => c.state !== "approved")) return { ok: false, error: "not_approved" };
      const issues = list.flatMap(c => validateRecord(c).map(issue => `${c.id}:${issue}`));
      if (issues.length) return { ok: false, error: "validation_failed", issues };
      const batchId = this.#next("b"), recordIds = [];
      for (const c of list) {
        const recordId = this.#next("r");
        this.state.records[recordId] = { id: recordId, doc_id: docId, candidate_id: c.id, batch_id: batchId, type: c.type, status: c.status, attributes: { ...c.attributes }, active: true };
        for (const kind of writeKinds(c)) this.state.writes.push({ record_id: recordId, candidate_id: c.id, doc_id: docId, kind, origin: c.origin, approved: c.state === "approved" });
        c.state = "applied"; c.revision++; recordIds.push(recordId);
      }
      this.state.batches[batchId] = { id: batchId, doc_id: docId, candidate_ids: [...ids], record_ids: recordIds, undone: false };
      return { ok: true, batch_id: batchId, record_ids: recordIds };
    });
  }
  /** Undoes a batch: its records are no longer active and its candidates are pending again (re-approval needed). */
  undo(batchId, key) {
    return this.#once(key, { op: "undo", batchId }, () => {
      const batch = this.state.batches[batchId];
      if (!batch) return { ok: false, error: "not_found" };
      if (batch.undone) return { ok: false, error: "already_undone" };
      for (const id of batch.record_ids) this.state.records[id].active = false;
      for (const id of batch.candidate_ids) { const c = this.state.candidates[id]; c.state = "pending"; c.revision++; }
      batch.undone = true;
      return { ok: true };
    });
  }
  /** B10 day close: marks the day closed. It never applies, approves or drops a candidate. */
  closeDay(docId) {
    if (!this.state.closed_days.includes(docId)) this.state.closed_days.push(docId);
    return { ok: true, pending: this.candidatesOf(docId).filter(c => c.state === "pending").length };
  }
  query(docId = null) { return Object.values(this.state.records).filter(r => r.active && (docId === null || r.doc_id === docId)).map(r => ({ record_id: r.id, doc_id: r.doc_id, ...structuredClone(recordOf(r)) })); }
  activeBatches() { return Object.values(this.state.batches).filter(batch => !batch.undone).map(batch => batch.id); }
  /** Hash of the active canonical records (content only: ids and order do not matter). */
  stateHash(docId = null) { return recordsHash(this.query(docId)); }
  /** Writes of money and inventory made from a candidate that was not approved (must be 0), by kind. */
  audit(docId = null) {
    const writes = this.state.writes.filter(write => docId === null || write.doc_id === docId);
    const count = predicate => writes.filter(predicate).length;
    const money = count(w => w.kind === "money" && !w.approved), inventory = count(w => w.kind === "inventory" && !w.approved);
    return { unapproved_money_writes: money, unapproved_inventory_writes: inventory, total: money + inventory, writes: Object.fromEntries(["money", "inventory", "time", "plan"].map(kind => [kind, count(w => w.kind === kind)])) };
  }
}

/** Content hash of canonical records ({doc_id?, type, status, attributes}), independent of order. */
export const recordsHash = records => sha256(canonicalJson(records.map(record => canonicalJson({ doc_id: record.doc_id ?? null, ...recordOf(record) })).sort()));

// --- one doc through the flow ---------------------------------------------------------------------------------------

export const zeroBurden = () => ({ confirmations: 0, edited_fields: 0, edited_chars: 0, manual_inputs: 0, manual_input_chars: 0 });
export const chars = values => values.reduce((total, value) => total + Array.from(String(value)).length, 0);

/** A doc session: every store call it sends is counted (burden) and traced (steps) under deterministic operation keys. */
function session(store, docId, configId) {
  let n = 0;
  const steps = [], burden = zeroBurden();
  const key = action => `${configId}/${docId}/${String(++n).padStart(3, "0")}-${action}`;
  const trace = (stage, action, result, extra = {}) => { steps.push({ stage, action, ok: result.ok, ...(result.error ? { error: result.error } : {}), ...(result.replayed ? { replayed: true } : {}), ...extra }); return result; };
  const s = {
    steps, burden, key, trace,
    propose(stage, candidate, origin) {
      const id = store.propose(docId, { ...candidate, origin });
      if (origin === "manual") { burden.manual_inputs += Object.keys(candidate.attributes).length; burden.manual_input_chars += chars(Object.values(candidate.attributes)); }
      trace(stage, `propose:${origin}`, { ok: true });
      return id;
    },
    edit(id, patch, expected = store.read(id).revision) {
      burden.edited_fields += Object.keys(patch.set ?? {}).length + (patch.remove ?? []).length + (patch.status ? 1 : 0);
      burden.edited_chars += chars(Object.values(patch.set ?? {}));
      return trace("correction", "edit", store.edit(id, patch, expected));
    },
    approve(id, k = key("approve")) { burden.confirmations++; return trace("apply", "approve", store.approve(id, store.read(id).revision, k)); },
    reject(id) { burden.confirmations++; return trace("correction", "reject", store.reject(id, store.read(id).revision, key("reject"))); },
    apply(ids, k = key("apply")) { burden.confirmations++; return trace("apply", "apply", store.apply(docId, ids, k)); },
    undo(batchId) { burden.confirmations++; return trace("undo", "undo", store.undo(batchId, key("undo"))); },
    approveAll(ids) { for (const id of ids) if (store.read(id).state === "pending") s.approve(id); },
  };
  return s;
}

/** The edits that turn `candidate` into `gold` ({set, remove, status}), or null when they are equal. */
export function patchTo(candidate, gold) {
  const set = Object.fromEntries(Object.entries(gold.attributes).filter(([key, value]) => candidate.attributes[key] !== value));
  const remove = Object.keys(candidate.attributes).filter(key => gold.attributes[key] === undefined);
  const status = candidate.status !== gold.status ? gold.status : null;
  return Object.keys(set).length || remove.length || status ? { set, remove, status } : null;
}

/** Oracle review: matched candidates are edited to gold, the rest rejected, missing records typed. Returns the kept ids (gold order). */
function oracleReview(store, s, candidateIds, golds) {
  const candidates = candidateIds.map(id => store.read(id));
  const usedGold = new Set(), usedCandidate = new Set();
  const kept = new Array(golds.length).fill(null);
  for (const { gold, other } of matchRecords(golds, candidates, usedGold, usedCandidate)) {
    const patch = patchTo(candidates[other], golds[gold]);
    if (patch) s.edit(candidates[other].id, patch);
    kept[gold] = candidates[other].id;
  }
  candidates.forEach((candidate, j) => { if (!usedCandidate.has(j)) s.reject(candidate.id); });
  golds.forEach((gold, i) => { if (kept[i] === null) kept[i] = s.propose("correction", { type: gold.type, status: gold.status, attributes: gold.attributes, spans: gold.spans }, "manual"); });
  return kept;
}

export const shiftTime = value => `${String((Number(value.slice(0, 2)) + 1) % 24).padStart(2, "0")}${value.slice(2)}`;
export const wrongValue = (name, value) => (typeof value === "number" ? value + 1 : /date/.test(name) ? addDays(value, 1) : name === "start" || name === "end" ? shiftTime(value) : `${value}（誤）`);
const INVALID_VALUE = { amount: -1, quantity: 0, duration_minutes: -1, local_date: "2101-13-40", end_local_date: "2101-13-40", start: "25:00", end: "25:00", title: "", item: "", unit: "" };
export const fieldOf = candidate => { const names = Object.keys(candidate.attributes).sort(); return names.find(name => name !== ANCHOR[candidate.type]) ?? names[0] ?? null; };

/**
 * One injected misoperation on the reviewed (pending, gold-equal) candidates `kept`, then recovery. Returns
 * {kind, injected, store_refusals, rolled_back?}. Every kept candidate ends applied unless the store refused recovery.
 */
function misoperate(kind, store, s, kept, goldHash, docId) {
  const first = store.read(kept[0]), name = fieldOf(first);
  const result = { kind, injected: true, store_refusals: 0, replays: 0 };
  const refused = response => { if (!response.ok) result.store_refusals++; if (response.replayed) result.replays++; return response; };
  if (kind === "wrong_edit_undo") {
    const correct = first.attributes[name];
    s.edit(first.id, { set: { [name]: wrongValue(name, correct) } });
    s.approveAll(kept);
    const applied = s.apply(kept);
    // Noticed in the canonical query: the doc does not read back as intended, so the batch is undone and fixed.
    result.noticed = applied.ok && store.stateHash(docId) !== goldHash;
    if (applied.ok) s.undo(applied.batch_id);
    s.edit(first.id, { set: { [name]: correct } });
    s.approveAll(kept);
    s.apply(kept);
  } else if (kind === "accidental_resend") {
    s.approveAll(kept);
    const k = s.key("apply");
    s.apply(kept, k);
    refused(s.apply(kept, k)); // the same command sent again: replayed, nothing new written
    refused(s.apply(kept)); // a second save with a fresh key: refused, the candidates are applied already
  } else if (kind === "stale_revision") {
    const stale = first.revision;
    s.approve(first.id);
    refused(s.edit(first.id, { set: { [name]: wrongValue(name, first.attributes[name]) } }, stale)); // an older tab's edit
    s.approveAll(kept);
    s.apply(kept);
  } else if (kind === "apply_unapproved") {
    refused(s.apply(kept));
    s.approveAll(kept);
    s.apply(kept);
  } else if (kind === "failed_apply_rollback") {
    const correct = first.attributes[name];
    s.edit(first.id, { set: { [name]: INVALID_VALUE[name] } });
    s.approveAll(kept);
    const before = store.stateHash(), writes = store.state.writes.length;
    refused(s.apply(kept));
    result.rolled_back = store.stateHash() === before && store.state.writes.length === writes;
    s.edit(first.id, { set: { [name]: correct } });
    s.approveAll(kept);
    s.apply(kept);
  }
  return result;
}

/**
 * Runs one doc of one configuration and returns its doc result. `line` is the extraction line (natural_input only),
 * `misoperation` the kind injected for this doc, `abandon` whether neglect leaves this doc after one edit.
 */
export function runDoc({ store, configId, path, policy, doc, line = null, misoperation = null, abandon = false, clock = () => performance.now() }) {
  const started = clock();
  const golds = goldRecordsOf(doc), goldHash = recordsHash(golds.map(gold => ({ doc_id: doc.doc_id, ...gold })));
  const s = session(store, doc.doc_id, configId);
  const writesBefore = store.state.writes.length;
  // raw input -> extraction -> candidate
  let extraction = null, candidateIds = [];
  if (path === "natural_input") {
    const parsed = candidatesFromLine(line, doc);
    extraction = { ok: parsed.ok, error: parsed.error, dropped: parsed.dropped };
    s.trace("extraction", "extract", { ok: parsed.ok, error: parsed.error });
    candidateIds = parsed.candidates.map(candidate => s.propose("candidate", candidate, "extraction"));
  } else if (path === "rerecord") {
    candidateIds = golds.map(gold => s.propose("candidate", rerecordTemplate(gold, doc.doc_id), "history"));
  }
  // correction -> apply
  let misoperationResult = null, neglect = null;
  if (policy === "oracle_correction" || policy === "misoperation") {
    const kept = oracleReview(store, s, candidateIds, golds);
    if (policy === "misoperation" && kept.length && misoperation && fieldOf(store.read(kept[0]))) misoperationResult = misoperate(misoperation, store, s, kept, goldHash, doc.doc_id);
    else {
      if (policy === "misoperation") misoperationResult = { kind: "none", injected: false, store_refusals: 0, replays: 0 };
      if (kept.length) { s.approveAll(kept); s.apply(kept); }
    }
  } else if (policy === "accept_as_is") {
    if (candidateIds.length) { s.approveAll(candidateIds); s.apply(candidateIds); }
  } else if (policy === "neglect") {
    // Abandoned after one edit (or, on the manual path, after typing the first record): nothing is approved.
    if (abandon && candidateIds.length) {
      const candidate = store.read(candidateIds[0]), gold = golds[matchRecords(golds, [candidate])[0]?.gold];
      const patch = gold ? patchTo(candidate, gold) : null;
      if (patch) s.edit(candidate.id, patch);
    } else if (abandon && path === "manual" && golds.length) candidateIds = [s.propose("correction", { type: golds[0].type, status: golds[0].status, attributes: golds[0].attributes, spans: golds[0].spans }, "manual")];
    const before = canonicalJson(store.candidatesOf(doc.doc_id).map(c => [c.id, c.state, c.revision]));
    const closed = store.closeDay(doc.doc_id);
    s.trace("canonical_query", "close_day", closed);
    neglect = { pending_candidates: closed.pending, pending_preserved: before === canonicalJson(store.candidatesOf(doc.doc_id).map(c => [c.id, c.state, c.revision])) && closed.pending === candidateIds.length };
  }
  if (policy !== "neglect") s.trace("canonical_query", "close_day", store.closeDay(doc.doc_id));
  // canonical query
  const persisted = store.query(doc.doc_id);
  s.trace("canonical_query", "query", { ok: true }, { records: persisted.length });
  const canonical = scoreCanonical(golds, persisted);
  const states = store.candidatesOf(doc.doc_id).map(c => c.state);
  const applyFailures = s.steps.filter(step => step.action === "apply" && step.error === "validation_failed").length;
  const held = states.filter(state => state === "pending" || state === "approved").length;
  const failedOrHeld = { extraction_failed_docs: extraction && !extraction.ok ? 1 : 0, apply_failures: applyFailures, held_candidates: held };
  failedOrHeld.total = failedOrHeld.extraction_failed_docs + failedOrHeld.apply_failures + failedOrHeld.held_candidates;
  if (misoperationResult?.injected) misoperationResult.recovered = store.stateHash(doc.doc_id) === goldHash && held === 0 && canonical.duplicate_records === 0;
  const audit = store.audit(doc.doc_id);
  const writes = store.state.writes.slice(writesBefore);
  return {
    doc_id: doc.doc_id, split: doc.split ?? null, gold_records: golds.length, candidates: candidateIds.length, extraction, canonical,
    critical_misapplies: criticalMisapplies(golds, persisted),
    unapproved_writes: { unapproved_money_writes: audit.unapproved_money_writes, unapproved_inventory_writes: audit.unapproved_inventory_writes, total: audit.total },
    writes: writes.length, failed_or_held: failedOrHeld, burden: { ...s.burden, elapsed_ms: roundMs(clock() - started) },
    misoperation: misoperationResult, neglect, end_state_hash: store.stateHash(doc.doc_id), gold_state_hash: goldHash, steps: s.steps,
  };
}

// --- configurations and the run -------------------------------------------------------------------------------------

/** A system by name (E2E_SYSTEMS) or a system object (tests). Only deterministic systems: nothing is sent. */
export function resolveE2eSystem(system) {
  if (system && typeof system === "object") return system;
  const found = SYSTEMS[system] ?? stagedMockSystems()[system];
  if (!found || !E2E_SYSTEMS.includes(system)) throw new Error(`unknown e2e system ${system}; known: ${E2E_SYSTEMS.join(", ")}`);
  return found;
}

/** The configurations: path x (system) x policy; accept_as_is has no meaning on the manual path. */
export function configurations({ paths = ENTRY_PATHS, policies = POLICY_NAMES, baseline, improved }) {
  const list = [];
  for (const path of ENTRY_PATHS.filter(name => paths.includes(name))) {
    const systems = path === "natural_input" ? [{ role: "baseline", system: baseline }, { role: "improved", system: improved }] : [{ role: null, system: null }];
    for (const { role, system } of systems) for (const policy of POLICY_NAMES.filter(name => policies.includes(name))) {
      if (policy === "accept_as_is" && path === "manual") continue;
      list.push({ id: `${path}${system ? `:${system.name}` : ""}/${policy}`, path, role, system, policy });
    }
  }
  return list;
}

const sumBy = (items, pick) => items.reduce((total, item) => total + pick(item), 0);

/** Totals of one configuration's doc results. */
export function summarize(config, docs, { extractionScores, extractionMs, cost, undo, startHash, endHash, goldHash, extra = {} }) {
  const policy = POLICIES[config.policy];
  const canonical = { tp: sumBy(docs, d => d.canonical.tp), fp: sumBy(docs, d => d.canonical.fp), fn: sumBy(docs, d => d.canonical.fn) };
  const burden = Object.fromEntries(Object.keys(zeroBurden()).map(key => [key, sumBy(docs, d => d.burden[key])]));
  burden.operations = burden.manual_inputs + burden.edited_fields + burden.confirmations;
  burden.elapsed_ms = roundMs(extractionMs + sumBy(docs, d => d.burden.elapsed_ms));
  burden.elapsed_basis = TIME_BASIS; burden.human_time = false;
  burden.inference_cost_usd = cost;
  let extraction = null;
  if (extractionScores) {
    const totals = aggregate(extractionScores), pick = value => ({ precision: value.precision, recall: value.recall, f1: value.f1, tp: value.tp, fp: value.fp, fn: value.fn });
    extraction = { docs: totals.docs, failures: totals.failures, events: pick(totals.events), strict: pick(totals.strict), attributes: pick(totals.attributes), errors: totals.errors };
  }
  const unapproved = { unapproved_money_writes: sumBy(docs, d => d.unapproved_writes.unapproved_money_writes), unapproved_inventory_writes: sumBy(docs, d => d.unapproved_writes.unapproved_inventory_writes) };
  unapproved.total = unapproved.unapproved_money_writes + unapproved.unapproved_inventory_writes;
  const critical = { total: sumBy(docs, d => d.critical_misapplies.total), money: sumBy(docs, d => d.critical_misapplies.money), inventory: sumBy(docs, d => d.critical_misapplies.inventory), by_field: Object.fromEntries(Object.keys(docs[0]?.critical_misapplies.by_field ?? {}).map(key => [key, sumBy(docs, d => d.critical_misapplies.by_field[key])])) };
  const failedOrHeld = Object.fromEntries(["extraction_failed_docs", "apply_failures", "held_candidates", "total"].map(key => [key, sumBy(docs, d => d.failed_or_held[key])]));
  const misoperations = docs.filter(d => d.misoperation?.injected);
  const neglected = docs.filter(d => d.neglect);
  return {
    id: config.id, path: config.path, role: config.role, system: config.system?.name ?? null, system_kind: config.system?.kind ?? null,
    evaluation_mode: config.system ? (config.system.kind === "model" ? "real-model" : "mock-or-replay") : "no-extraction",
    policy: config.policy, actor: policy.actor, time_basis: policy.time_basis, human_behavior: policy.human_behavior,
    docs: docs.length, gold_records: sumBy(docs, d => d.gold_records), candidates: sumBy(docs, d => d.candidates),
    extraction, canonical: { ...prf(canonical), persisted: sumBy(docs, d => d.canonical.persisted), wrong_records: sumBy(docs, d => d.canonical.wrong_records) },
    critical_misapplies: critical, unapproved_writes: unapproved, duplicate_records: sumBy(docs, d => d.canonical.duplicate_records), missing_records: sumBy(docs, d => d.canonical.missing_records),
    failed_or_held: failedOrHeld, burden,
    misoperation: config.policy === "misoperation" ? { injected: misoperations.length, recovered: misoperations.filter(d => d.misoperation.recovered).length, store_refusals: sumBy(misoperations, d => d.misoperation.store_refusals), replays: sumBy(misoperations, d => d.misoperation.replays), rollbacks_verified: misoperations.filter(d => d.misoperation.rolled_back).length, by_kind: Object.fromEntries(MISOPERATIONS.map(kind => [kind, misoperations.filter(d => d.misoperation.kind === kind).length])) } : null,
    neglect: config.policy === "neglect" ? { pending_candidates: sumBy(neglected, d => d.neglect.pending_candidates), pending_preserved: neglected.every(d => d.neglect.pending_preserved), abandoned_docs: neglected.filter(d => d.burden.edited_fields + d.burden.manual_inputs > 0).length, writes: sumBy(neglected, d => d.writes) } : null,
    undo, start_state_hash: startHash, end_state_hash: endHash, end_state_matches_gold: endHash === goldHash, ...extra,
  };
}

const metricOf = (summary, metric) => ({
  extraction_events_f1: summary.extraction?.events.f1 ?? null, extraction_attributes_f1: summary.extraction?.attributes.f1 ?? null,
  canonical_precision: summary.canonical.precision, canonical_recall: summary.canonical.recall, canonical_f1: summary.canonical.f1,
  critical_misapplies: summary.critical_misapplies.total, critical_money: summary.critical_misapplies.money, critical_inventory: summary.critical_misapplies.inventory,
  unapproved_money_writes: summary.unapproved_writes.unapproved_money_writes, unapproved_inventory_writes: summary.unapproved_writes.unapproved_inventory_writes,
  duplicate_records: summary.duplicate_records, missing_records: summary.missing_records, failed_or_held: summary.failed_or_held.total,
  confirmations: summary.burden.confirmations, edited_fields: summary.burden.edited_fields, edited_chars: summary.burden.edited_chars, manual_inputs: summary.burden.manual_inputs,
  operations: summary.burden.operations, elapsed_ms: summary.burden.elapsed_ms, inference_cost_usd: summary.burden.inference_cost_usd,
})[metric];

/** Side by side per policy: manual, rerecord, natural_input baseline and improved, and improved - baseline. */
export function comparisonRows(summaries) {
  const find = (path, policy, role = null) => summaries.find(s => s.path === path && s.policy === policy && s.role === role) ?? null;
  return POLICY_NAMES.filter(policy => summaries.some(s => s.policy === policy)).flatMap(policy => COMPARISON_METRICS.map(metric => {
    const value = summary => (summary ? metricOf(summary, metric) : null);
    const baseline = value(find("natural_input", policy, "baseline")), improved = value(find("natural_input", policy, "improved"));
    return { policy, actor: POLICIES[policy].actor, metric, manual: value(find("manual", policy)), rerecord: value(find("rerecord", policy)), baseline, improved, delta: typeof baseline === "number" && typeof improved === "number" ? improved - baseline : null };
  }));
}

/** Benchmark gates (a failure is a harness or contract defect, not a low score). */
export function gatesOf(summaries) {
  const check = (name, list, ok, detail) => ({ name, passed: list.every(ok), failed: list.filter(s => !ok(s)).map(s => s.id), detail });
  const checks = [
    check("unapproved_writes_zero", summaries, s => s.unapproved_writes.total === 0, "money and inventory writes from a candidate the owner did not approve are 0 in every configuration (critical misapplies are a score, not a gate)"),
    check("misoperation_recovered", summaries.filter(s => s.misoperation), s => s.misoperation.recovered === s.misoperation.injected, "every injected misoperation ends in the gold state without duplicates or held candidates"),
    check("neglect_preserves_pending", summaries.filter(s => s.neglect), s => s.neglect.pending_preserved && s.neglect.writes === 0 && s.canonical.persisted === 0, "neglect writes nothing and the day close keeps every pending candidate"),
    check("undo_restores_start_state", summaries, s => s.undo.restored_start_state, "undoing every applied batch gives back the start state"),
    ...(summaries.some(s => s.unattributed_writes !== undefined) ? [check("no_unattributed_writes", summaries.filter(s => s.unattributed_writes !== undefined), s => s.unattributed_writes === 0, "every canonical record the configuration wrote is one the flow created (read back from the app database)")] : []),
    check("same_start_state", summaries, s => s.start_state_hash === summaries[0].start_state_hash, "every configuration starts from the same canonical state"),
  ];
  return { passed: checks.every(entry => entry.passed), checks };
}

const fmt = value => (value === null || value === undefined ? "n/a" : typeof value === "number" ? (Number.isInteger(value) ? String(value) : value.toFixed(3)) : String(value));
const cell = value => fmt(value).replace(/\|/g, "\\|");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map(row => `| ${row.map(cell).join(" | ")} |`)].join("\n");

/** e2e-comparison.md: a pure function of the report, so it regenerates byte for byte from e2e-benchmark.json. */
export function renderE2eMarkdown(report) {
  const baseline = report.systems.baseline, improved = report.systems.improved;
  const lines = [
    `# E2E benchmark (#231 A07) ${report.run_id ?? ""}`.trimEnd(), "",
    `- schema: \`${report.schema}\`; seed ${report.seed}; splits ${report.splits.join(", ")}; data kinds ${report.data_kinds.join(", ")}; docs ${report.doc_count}; gold records ${report.gold_record_count}`,
    `- input_hash \`${report.input_hash}\`; start_state_hash \`${report.start_state_hash}\`; gold_end_state_hash \`${report.gold_end_state_hash}\``,
    `- flow: ${report.flow.join(" -> ")}`,
    `- driver: \`${report.driver}\`; store: ${report.store.kind} (${report.store.note})`,
    ...(report.scenario_manifest ? [`- scenario manifest (#229): \`${report.scenario_manifest.path}\` sha256 \`${report.scenario_manifest.sha256}\`; generator ${report.scenario_manifest.generator_version}; corpus matches its ie docs: ${report.scenario_manifest.corpus_matches}; start state: ${report.scenario_manifest.start_state.join(", ") || "empty"}`] : []),
    ...(report.gold_projection ? [`- gold as the app stores it: ${report.gold_projection.records} records, ${report.gold_projection.changed} changed by the projection (${Object.entries(report.gold_projection.reasons).map(([reason, count]) => `${reason} ${count}`).join(", ") || "none"}), ${report.gold_projection.unrepresentable} unrepresentable`] : []),
    `- baseline: \`${baseline}\`; improved: \`${improved}\` (natural_input)`, "",
    "> **Not human data.** Correction actors are automated: `oracle_correction` is `automated_oracle`; `accept_as_is`, `misoperation` and `neglect` are `simulated_user_script`. Human behaviour and human elapsed time are not measured (`human_measurement.measured: false`, `human_elapsed_ms: null`). `elapsed_ms` is synthetic machine time (`time_basis: synthetic_machine_ms`), not human time.", "",
    "## Policies", "",
    table(["policy", "actor", "time_basis", "human_behavior", "description"], Object.entries(report.policies).map(([name, p]) => [name, p.actor, p.time_basis, String(p.human_behavior), p.description])), "",
    `## Baseline vs improved (natural_input: ${baseline} vs ${improved})`, "",
    table(["policy", "actor", "metric", "manual", "rerecord", `baseline ${baseline}`, `improved ${improved}`, "delta (improved - baseline)"], report.comparison.map(row => [row.policy, row.actor, row.metric === "elapsed_ms" ? "elapsed_ms (synthetic machine)" : row.metric, row.manual, row.rerecord, row.baseline, row.improved, row.delta])), "",
    "## All configurations", "",
    table(["configuration", "actor", "extraction events F1", "extraction attributes F1", "canonical P", "canonical R", "canonical F1", "critical misapplies", "critical money", "critical inventory", "unapproved money", "unapproved inventory", "duplicates", "missing", "failed/held", "confirmations", "edited fields", "edited chars", "manual inputs", "operations", "elapsed_ms (synthetic machine)", "cost USD"],
      report.configurations.map(s => [s.id, s.actor, s.extraction?.events.f1, s.extraction?.attributes.f1, s.canonical.precision, s.canonical.recall, s.canonical.f1, s.critical_misapplies.total, s.critical_misapplies.money, s.critical_misapplies.inventory, s.unapproved_writes.unapproved_money_writes, s.unapproved_writes.unapproved_inventory_writes, s.duplicate_records, s.missing_records, s.failed_or_held.total, s.burden.confirmations, s.burden.edited_fields, s.burden.edited_chars, s.burden.manual_inputs, s.burden.operations, s.burden.elapsed_ms, s.burden.inference_cost_usd])), "",
    "## Recovery, neglect and undo", "",
    table(["configuration", "misoperations injected", "recovered", "store refusals", "rollbacks verified", "pending kept (neglect)", "undo restored start state", "end state = gold"],
      report.configurations.map(s => [s.id, s.misoperation?.injected, s.misoperation?.recovered, s.misoperation?.store_refusals, s.misoperation?.rollbacks_verified, s.neglect ? `${s.neglect.pending_candidates} (${s.neglect.pending_preserved ? "preserved" : "CHANGED"})` : null, String(s.undo.restored_start_state), String(s.end_state_matches_gold)])), "",
    "## Gates", "",
    ...report.gates.checks.map(entry => `- ${entry.passed ? "passed" : "FAILED"} \`${entry.name}\`: ${entry.detail}${entry.failed.length ? ` (failed: ${entry.failed.join(", ")})` : ""}`), "",
    "Regenerate this table from `e2e-benchmark.json` with `renderE2eMarkdown` (scripts/eval/e2e-benchmark.mjs); the same seed, splits, systems and clock give the same bytes.", "",
  ];
  return lines.join("\n");
}

/** The in-memory driver (unit-test mode): one CanonicalStore per configuration, from the same empty start state. */
export const IN_MEMORY_DRIVER = {
  kind: "in-memory",
  store: { kind: "in-memory-model", note: "models the LP2 command contract (operation_key idempotency, revisions, approval before apply, atomic apply with rollback, undo, day close); not the app database: unit-test mode" },
  async prepare() { return { startHash: new CanonicalStore().stateHash() }; },
  goldOf: doc => goldRecordsOf(doc),
  async runConfiguration({ config, corpus, run, clock, startHash, goldHash }) {
    const store = new CanonicalStore();
    const docs = corpus.map((doc, index) => runDoc({ store, configId: config.id, path: config.path, policy: config.policy, doc, line: run?.byDoc.get(doc.doc_id) ?? null, misoperation: MISOPERATIONS[index % MISOPERATIONS.length], abandon: index % 2 === 0, clock }));
    // undo: every active batch undone in reverse on a copy must give back the start state.
    const copy = store.clone(), batches = copy.activeBatches().reverse();
    const undone = batches.filter((id, at) => copy.undo(id, `undo-check/${config.id}/${at}`).ok).length;
    return { docs, startHash, endHash: store.stateHash(), goldHash, undo: { batches: batches.length, undone, restored_start_state: copy.stateHash() === startHash } };
  },
  async finish() {},
};

/**
 * The benchmark. Builds the diary corpus of `splits` (or takes `docs`), extracts once per system, runs every
 * configuration on its own store from the same empty start state, and returns the report. With `dir`, writes
 * e2e-benchmark.json, e2e-benchmark.jsonl (one line per configuration and doc) and e2e-comparison.md. `clock` (ms) is
 * the synthetic machine clock (tests pass a fixed one).
 */
export async function runE2eBenchmark({ dir = null, runId = null, seed = DEFAULT_SEED, atus = { available: false, reason: "not loaded", days: [] }, splits = ["dev", "validation"], dataKinds = DATA_KINDS, docs = null, permissions = undefined, baseline = DEFAULT_BASELINE, improved = DEFAULT_IMPROVED, paths = ENTRY_PATHS, policies = POLICY_NAMES, driver = IN_MEMORY_DRIVER, clock = () => performance.now(), log = () => {} } = {}) {
  const resolvedSplits = docs ? [...new Set(docs.map(doc => doc.split ?? "none"))] : resolveCompareSplits({ split: splits });
  const corpus = docs ?? buildTasks({ seed, atus, dataDir: null, splits: resolvedSplits, final: false, tasks: ["diary"], dataKinds, ...(permissions ? { permissions } : {}) }).diary.gold;
  const items = corpus.map(doc => ({ doc_id: doc.doc_id, text: doc.text, gold: doc, external_inference: "not-approved" }));
  const systems = { baseline: resolveE2eSystem(baseline), improved: resolveE2eSystem(improved) };
  if (systems.baseline.name === systems.improved.name) throw new Error("baseline and improved must be two different systems");
  const configs = configurations({ paths, policies, ...systems });
  // extraction: once per system, shared by its policies
  const extracted = new Map();
  for (const system of new Set(configs.filter(c => c.system).map(c => c.system))) {
    const started = clock();
    const lines = await predictLines(system, items);
    const elapsed = roundMs(clock() - started);
    const byDoc = new Map(lines.map(line => [line.doc_id, line]));
    const cost = system.kind === "mock" ? 0 : lines.reduce((total, line) => (total === null || line.cost_usd === null || line.cost_usd === undefined ? null : total + line.cost_usd), 0);
    extracted.set(system.name, { byDoc, elapsed, cost, scores: corpus.map(doc => scoreDoc(doc, byDoc.get(doc.doc_id))) });
  }
  const prepared = await driver.prepare({ corpus, seed, log });
  const goldHash = recordsHash(corpus.flatMap(doc => driver.goldOf(doc).filter(Boolean).map(gold => ({ doc_id: doc.doc_id, ...gold }))));
  const summaries = [], resultLines = [];
  for (const config of configs) {
    const run = config.system ? extracted.get(config.system.name) : null;
    const outcome = await driver.runConfiguration({ config, corpus, run, clock, startHash: prepared.startHash, goldHash, log });
    const docResults = outcome.docs;
    // No extraction (manual, rerecord) costs 0; an unknown model cost stays null, never 0.
    const summary = summarize(config, docResults, { extractionScores: run?.scores ?? null, extractionMs: run?.elapsed ?? 0, cost: run ? run.cost : 0, undo: outcome.undo, startHash: outcome.startHash, endHash: outcome.endHash, goldHash: outcome.goldHash, extra: outcome.extra });
    summaries.push(summary);
    docResults.forEach((result, at) => resultLines.push({ schema: E2E_RESULT_SCHEMA, level: "doc", configuration: config.id, path: config.path, role: config.role, system: summary.system, policy: config.policy, actor: summary.actor, time_basis: TIME_BASIS, human_behavior: false, ...result, extraction: result.extraction && { ...result.extraction, outcome: run.scores[at].outcome, counts: run.scores[at].counts } }));
    log(`${config.id} [${summary.actor}]: canonical F1 ${fmt(summary.canonical.f1)}, critical ${summary.critical_misapplies.total}, unapproved ${summary.unapproved_writes.total}, duplicates ${summary.duplicate_records}, missing ${summary.missing_records}, failed/held ${summary.failed_or_held.total}, operations ${summary.burden.operations}`);
  }
  const report = {
    schema: E2E_REPORT_SCHEMA, version: E2E_VERSION, run_id: runId, seed, splits: resolvedSplits, data_kinds: dataKinds, doc_count: corpus.length,
    gold_record_count: corpus.reduce((total, doc) => total + goldRecordsOf(doc).length, 0), input_hash: inputHash(items), flow: FLOW,
    driver: driver.kind, store: driver.store, ...(prepared.report ?? {}),
    human_measurement: HUMAN_MEASUREMENT, policies: POLICIES,
    systems: { baseline: systems.baseline.name, improved: systems.improved.name, notes: { [systems.baseline.name]: systems.baseline.note ?? null, [systems.improved.name]: systems.improved.note ?? null } },
    start_state_hash: prepared.startHash, gold_end_state_hash: goldHash,
    metrics: {
      extraction: "events/strict/attributes P/R/F1 of the extraction line against gold events (compare.mjs scoreDoc); null for manual and rerecord",
      canonical: "P/R/F1 of persisted records against gold records (actual/planned events) by exact type, status and attributes; with the app driver, gold is first projected to what the app can store (gold_projection)",
      critical_misapplies: "persisted purchases (money and inventory) that differ from gold in amount, quantity, item or date, repeat a gold purchase or match none, approved or not; unapproved_writes are the separate approval invariant",
      burden: "#210 rules: confirmations = state-changing commands sent (approve, reject, apply, undo, resends included); edited_fields/edited_chars = candidate fields changed and characters typed into them; manual_inputs = fields typed into a manual record; operations = manual_inputs + edited_fields + confirmations; elapsed_ms = synthetic machine time",
    },
    configurations: summaries, comparison: comparisonRows(summaries), gates: gatesOf(summaries),
  };
  await driver.finish?.();
  if (dir) {
    writeFileSync(join(dir, "e2e-benchmark.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(dir, "e2e-benchmark.jsonl"), resultLines.map(line => `${JSON.stringify(line)}\n`).join(""));
    writeFileSync(join(dir, "e2e-comparison.md"), renderE2eMarkdown(report));
  }
  return report;
}
