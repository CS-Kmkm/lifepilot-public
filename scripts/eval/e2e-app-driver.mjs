// #231 A07: the app driver of the E2E benchmark (docs/evaluation/e2e.md). Every configuration runs through the real LP2
// HTTP API of a production build on a disposable PostgreSQL (`pnpm eval:e2e` starts both):
//   raw input + candidate  ingestion.receive on a synthetic (extraction) or manual (history template) connection: the
//                          doc text is the raw text, the candidate the app's own ingestion candidate (a value the app
//                          refuses leaves the raw text with no candidate, as for any unstructured input)
//   correction             ingestion.retry with the corrected candidate at the item's revision; ingestion.reject
//   approval + apply       the owner's preview (POST /api/lp2/ingestion) and ingestion.apply with its digest (the app
//                          refuses an apply without the confirmed preview); apply_batch for the rollback check
//   manual entry           activity.create, purchase.create, sleep.create, schedule.create (the owner's own command)
//   query                  GET ingestion items (effects) and GET activities / purchases / sleep / schedules by id
//   undo                   ingestion.cancel after its cancel preview; activity/purchase/sleep/schedule.cancel
// Canonical records, duplicates and missing records are scored from the read-back records; the money/inventory write
// audit, unattributed writes and the canonical state hash are read from the run's database (read-only SQL).
// Extraction itself runs in the harness: the app has no endpoint to plug an evaluation system into its extraction job.
import pg from "pg";
import { session as httpSession } from "./scenarios/seed.mjs";
import { addDays, canonicalJson, sha256 } from "./scenarios/util.mjs";
import { MISOPERATIONS, candidatesFromLine, chars, criticalMisapplies, fieldOf, goldRecordsOf, matchRecords, patchTo, recordsHash, rerecordTemplate, roundMs, scoreCanonical, wrongValue, zeroBurden } from "./e2e-benchmark.mjs";

export const APP_STORE = { kind: "lp2-app", note: "the LP2 HTTP API of a production build (next start) on a disposable PostgreSQL; canonical records read back through the Query API, the write audit and state hash from the run's database" };
const ZONE = "Asia/Tokyo", OFFSET = "+09:00";
/** Records the canonical state hash leaves out: raw inputs kept by design, connections, and master data a purchase creates and a cancel keeps. */
export const STATE_EXCLUDED_TYPES = ["source_item", "source_connection", "product", "inventory_state"];
export const MONEY_TYPES = ["transaction", "account_posting"];
export const INVENTORY_TYPES = ["stock_movement", "stock_observation"];

// --- mapping between benchmark records and app inputs ----------------------------------------------------------------

const isDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
const isTime = value => typeof value === "string" && /^\d{2}:\d{2}$/.test(value);
const nextDay = date => (isDate(date) ? addDays(date, 1) : date);
const zoned = (date, time) => `${date}T${time}${OFFSET}`;
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** The date a doc's undated records are entered on (the app needs one): its first gold date, or a fixed date of its own. */
export function entryDateOf(doc) {
  const dated = goldRecordsOf(doc).find(record => isDate(record.attributes.local_date));
  return dated ? dated.attributes.local_date : addDays("2190-01-01", parseInt(sha256(doc.doc_id).slice(0, 6), 16) % 300);
}

function intervalOf(date, start, end, endDate) {
  const last = endDate ?? (isTime(start) && isTime(end) && end <= start ? nextDay(date) : date);
  return { kind: "interval", start: zoned(date, start), end: zoned(last, end), timezone: ZONE };
}

/**
 * The app input for a benchmark record: {route: "ingestion" | "schedule", input, lossy[]}. `ingestion` inputs are
 * ingestion candidates (actual activity, sleep, purchase); a planned record is a schedule (the ingestion path has no
 * plan). Values go through unchanged (the app refuses what it does not take); `lossy` names what the app cannot hold:
 * a defaulted date, a single time without the other, a plan's start without an end.
 */
export function toAppInput(record, entryDate) {
  const a = record.attributes, lossy = [];
  const date = a.local_date ?? (lossy.push("date_defaulted"), entryDate);
  if (record.type === "purchase_item") {
    return { route: "ingestion", lossy, input: { kind: "purchase", content: { title: a.item ?? "", purchased_on: date, lines: [{ name: a.item, unit: a.unit, product_kind: "material", quantity: a.quantity ?? null, amount: a.amount, domains: [], stock_effect: "none" }] } } };
  }
  if (record.type === "sleep") {
    if (a.start === undefined || a.end === undefined) {
      if (a.start !== undefined || a.end !== undefined) lossy.push("single_time_dropped");
      return { route: "ingestion", lossy, input: { kind: "sleep", content: { sleep_date: a.end_local_date ?? date, timezone: ZONE, sleep_minutes: null, quality: null, note: null, bed: null } } };
    }
    const bed = intervalOf(date, a.start, a.end, a.end_local_date);
    const wake = bed.end.slice(0, 10), span = isTime(a.start) && isTime(a.end) && isDate(date) && isDate(wake) ? (new Date(`${wake}T00:00:00Z`) - new Date(`${date}T00:00:00Z`)) / 60000 + minutes(a.end) - minutes(a.start) : null;
    return { route: "ingestion", lossy, input: { kind: "sleep", content: { sleep_date: wake, timezone: ZONE, sleep_minutes: span, quality: null, note: null, bed } } };
  }
  const both = a.start !== undefined && a.end !== undefined;
  if ((a.start !== undefined || a.end !== undefined) && !both) lossy.push(record.status === "planned" ? "plan_single_time_dropped" : "single_time_dropped");
  if (a.end_local_date !== undefined && !both) lossy.push("end_date_dropped");
  if (record.status === "planned") {
    const time = both ? intervalOf(date, a.start, a.end, a.end_local_date) : { kind: "date", local_date: date, estimated_minutes: a.duration_minutes ?? null };
    if (both && a.duration_minutes !== undefined) lossy.push("duration_dropped");
    return { route: "schedule", lossy, input: { title: a.title, time, domains: [] } };
  }
  let time;
  if (both) { time = intervalOf(date, a.start, a.end, a.end_local_date); if (a.duration_minutes !== undefined) lossy.push("duration_dropped"); }
  else if (a.duration_minutes !== undefined) time = { kind: "duration", local_date: date, duration_minutes: a.duration_minutes };
  else time = { kind: "unknown", local_date: date };
  return { route: "ingestion", lossy, input: { kind: "activity", content: { title: a.title ?? null, time, domains: [], activity_kind: "generic" } } };
}

const sorted = attributes => Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== null && value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));
const local = stamp => ({ date: String(stamp).slice(0, 10), time: String(stamp).slice(11, 16) });

/** Benchmark attributes of an activity/schedule time ({kind: interval|duration|unknown|date}). */
function timeAttributes(time) {
  if (!time) return {};
  if (time.kind === "interval") { const s = local(time.start), e = local(time.end); return { local_date: s.date, start: s.time, end: e.time, ...(e.date !== s.date ? { end_local_date: e.date } : {}) }; }
  if (time.kind === "duration") return { local_date: time.local_date, duration_minutes: time.duration_minutes };
  if (time.kind === "date") return { local_date: time.local_date, ...(time.estimated_minutes ? { duration_minutes: time.estimated_minutes } : {}) };
  return { local_date: time.local_date };
}

/** Benchmark records of app content (an ingestion candidate, a schedule input, or a read-back view of the same shape). */
export function recordsOfAppContent(kind, content) {
  if (!content) return [];
  if (kind === "activity") return [{ type: "activity", status: "actual", attributes: sorted({ title: content.title ?? null, ...timeAttributes(content.time) }) }];
  if (kind === "schedule") return [{ type: "activity", status: "planned", attributes: sorted({ title: content.title ?? null, ...timeAttributes(content.time) }) }];
  if (kind === "sleep") {
    const bed = content.bed;
    if (bed?.kind === "interval" || bed?.start) { const s = local(bed.start), e = local(bed.end); return [{ type: "sleep", status: "actual", attributes: sorted({ local_date: s.date, start: s.time, end: e.time, end_local_date: e.date }) }]; }
    return [{ type: "sleep", status: "actual", attributes: sorted({ local_date: content.sleep_date }) }];
  }
  if (kind === "purchase") return (content.lines ?? []).map(line => ({ type: "purchase_item", status: "actual", attributes: sorted({ item: line.name, unit: line.unit, amount: line.amount, quantity: line.quantity ?? null, local_date: content.purchased_on }) }));
  return [];
}

/** A benchmark record as the app stores it (the gold an owner can reach), or null when the app cannot hold it. */
export function projectRecord(record, entryDate) {
  const { route, input, lossy } = toAppInput(record, entryDate);
  const valid = route === "schedule" ? typeof input.title === "string" && input.title.trim() !== "" : !(input.kind === "sleep" && !input.content.bed && input.content.sleep_minutes === null);
  if (!valid) return { record: null, lossy: [...lossy, "unrepresentable"] };
  const [projected] = recordsOfAppContent(route === "schedule" ? "schedule" : input.kind, route === "schedule" ? input : input.content);
  return { record: projected ? { ...projected, gold_id: record.gold_id, spans: record.spans } : null, lossy };
}

// --- the HTTP client and the database reader -------------------------------------------------------------------------

/** A logged-in client of the app ({command, get, preview}); each answer is {ok, status, code, json}. */
export async function appClient(origin, { password = "lifepilot-local", fetchImpl = fetch } = {}) {
  const http = httpSession(origin, { fetchImpl });
  await http.login(password);
  const wrap = response => ({ ok: response.status === 200, status: response.status, code: response.status === 200 ? null : response.json?.code ?? `http_${response.status}`, json: response.json });
  return {
    command: async (kind, payload) => wrap(await http.post("/api/lp2/commands", { kind, payload })),
    get: async path => wrap(await http.get(path)),
    preview: async (sourceItemId, candidate) => wrap(await http.post("/api/lp2/ingestion", candidate ? { source_item_id: sourceItemId, candidate } : { source_item_id: sourceItemId })),
  };
}

/** Read-only queries on the run's database: canonical state hash, record ids by type, rule applications. */
export function databaseReader(url, owner = "lifepilot-owner") {
  const client = new pg.Client({ connectionString: url });
  let connected = null;
  const query = async (sql, values) => { connected ??= client.connect(); await connected; return (await client.query(sql, values)).rows; };
  return {
    async stateHash() {
      const rows = await query("SELECT record_type, id, revision FROM lp2.records WHERE owner_id=$1 AND status='active' AND NOT (record_type = ANY($2::text[])) ORDER BY id", [owner, STATE_EXCLUDED_TYPES]);
      return { hash: sha256(rows.map(row => `${row.record_type}:${row.id}:${row.revision}`).join("\n")), records: rows.length };
    },
    async records(types) { return query("SELECT id, record_type, status, source_item_id FROM lp2.records WHERE owner_id=$1 AND record_type = ANY($2::text[])", [owner, types]); },
    async ruleApplications() { return Number((await query("SELECT count(*)::int AS n FROM lp2.ingestion_rule_applications WHERE owner_id=$1", [owner]))[0].n); },
    close: () => client.end().catch(() => undefined),
  };
}

// --- one configuration ------------------------------------------------------------------------------------------------

const CANONICAL_TYPES = ["activity", "purchase", "purchase_line", "transaction", "allocation", "sleep_observation", "schedule", "stock_movement", "stock_observation", "account_posting"];
const CREATE = { activity: "activity.create", purchase: "purchase.create", sleep: "sleep.create", schedule: "schedule.create" };

/**
 * Runs one configuration on the app. `ctx` = {client, db, connections: {extraction, history}, runTag}. Returns the
 * driver outcome {docs, startHash, endHash, goldHash, undo, extra}.
 */
export async function runAppConfiguration(ctx, { config, corpus, run, clock, log = () => {} }) {
  const { client, db } = ctx;
  const start = await db.stateHash();
  const writeIdsBefore = new Set((await db.records([...MONEY_TYPES, ...INVENTORY_TYPES, ...CANONICAL_TYPES])).map(row => row.id));
  const rulesBefore = await db.ruleApplications();
  const approvedItems = new Set(), ownerRecordIds = new Set(), attributed = new Set(), applied = [];
  const docs = [];
  for (const [index, doc] of corpus.entries()) {
    docs.push(await runAppDoc(ctx, { config, doc, line: run?.byDoc.get(doc.doc_id) ?? null, misoperation: MISOPERATIONS[index % MISOPERATIONS.length], abandon: index % 2 === 0, clock, approvedItems, ownerRecordIds, attributed, applied }));
  }
  const end = await db.stateHash();
  // The write audit, from the database: every money/inventory record this configuration wrote (later cancelled ones
  // too) must come from an item the owner applied after its preview, or from the owner's own create command.
  const written = (await db.records([...MONEY_TYPES, ...INVENTORY_TYPES, ...CANONICAL_TYPES])).filter(row => !writeIdsBefore.has(row.id));
  const unapproved = row => !(row.source_item_id ? approvedItems.has(row.source_item_id) : ownerRecordIds.has(row.id));
  const audit = { unapproved_money_writes: written.filter(row => MONEY_TYPES.includes(row.record_type) && unapproved(row)).length, unapproved_inventory_writes: written.filter(row => INVENTORY_TYPES.includes(row.record_type) && unapproved(row)).length, writes: { money: written.filter(row => MONEY_TYPES.includes(row.record_type)).length, inventory: written.filter(row => INVENTORY_TYPES.includes(row.record_type)).length } };
  const unattributed = written.filter(row => row.status === "active" && !attributed.has(row.id) && ["activity", "purchase", "sleep_observation", "schedule"].includes(row.record_type)).length;
  const rules = (await db.ruleApplications()) - rulesBefore;
  // Per doc, the audit is attributed to the doc whose items or commands wrote it (all of a configuration's writes are in the totals).
  for (const result of docs) result.unapproved_writes = { unapproved_money_writes: 0, unapproved_inventory_writes: 0, total: 0 };
  if (docs.length) Object.assign(docs[0].unapproved_writes, { unapproved_money_writes: audit.unapproved_money_writes, unapproved_inventory_writes: audit.unapproved_inventory_writes, total: audit.unapproved_money_writes + audit.unapproved_inventory_writes });
  // undo: every applied item and created record, newest first; the state must equal the start state again.
  let undone = 0;
  for (const entry of [...applied].reverse()) if ((await undoEntry(client, entry, `${ctx.runTag}/${config.id}/undo/${entry.id}`)).ok) undone++;
  const after = await db.stateHash();
  log(`${config.id}: written money ${audit.writes.money}, inventory ${audit.writes.inventory}; unapproved ${audit.unapproved_money_writes}+${audit.unapproved_inventory_writes}; unattributed ${unattributed}; undone ${undone}/${applied.length}`);
  const goldHash = recordsHash(corpus.flatMap(doc => projectedGolds(doc).filter(Boolean).map(gold => ({ doc_id: doc.doc_id, ...gold }))));
  const endHash = recordsHash(docs.flatMap(result => result.persisted.map(record => ({ doc_id: result.doc_id, ...record }))));
  for (const result of docs) delete result.persisted;
  return {
    docs, startHash: start.hash, endHash, goldHash,
    undo: { batches: applied.length, undone, restored_start_state: after.hash === start.hash, start_records: start.records, after_undo_records: after.records },
    extra: { unattributed_writes: unattributed, rule_applications: rules, write_audit: audit, database_state: { start: start.hash, end: end.hash, after_undo: after.hash } },
  };
}

/** Gold of a doc as the app stores it (null for a record it cannot hold). */
export const projectedGolds = doc => { const entry = entryDateOf(doc); return goldRecordsOf(doc).map(gold => projectRecord(gold, entry).record); };

async function undoEntry(client, entry, key) {
  if (entry.kind === "item") {
    const preview = await client.get(`/api/lp2/ingestion-cancel-preview?id=${entry.id}`);
    if (!preview.ok) return preview;
    return client.command("ingestion.cancel", { operation_key: key, expected_revisions: preview.json.refs, source_item_id: entry.id, preview_digest: preview.json.digest });
  }
  const view = await readManual(client, entry);
  if (!view || view.status !== "active") return { ok: false, code: "not_active" };
  const idKey = { activity: "activity_id", purchase: "purchase_id", sleep: "sleep_id", schedule: "schedule_id" }[entry.type];
  return client.command(`${entry.type}.cancel`, { operation_key: key, [idKey]: entry.id, expected_revisions: view.refs });
}

/** A manually created record read back: {status, refs, records[], ids[]} or null. */
async function readManual(client, entry) {
  const path = { activity: "activities", purchase: "purchases", sleep: "sleep", schedule: "schedules" }[entry.type];
  const answer = await client.get(`/api/lp2/${path}?id=${entry.id}`);
  if (!answer.ok) return null;
  return viewOf(entry.type, answer.json);
}

/** Records, status, refs and every record id of a read-back view. */
function viewOf(type, json) {
  if (type === "activity") return { status: json.activity.status, refs: json.refs, records: recordsOfAppContent("activity", json.activity), ids: [json.activity.id] };
  if (type === "schedule") return { status: json.schedule.status, refs: json.refs, records: recordsOfAppContent("schedule", json.schedule), ids: [json.schedule.id] };
  if (type === "sleep") return { status: json.sleep.status, refs: json.refs, records: recordsOfAppContent("sleep", { sleep_date: json.sleep.sleep_date, bed: json.bed?.activity?.time ?? null }), ids: [json.sleep.id, ...(json.bed?.activity ? [json.bed.activity.id] : [])] };
  const lines = json.lines.filter(line => line.status === "active");
  return { status: json.purchase.status, refs: json.refs, records: recordsOfAppContent("purchase", { purchased_on: json.purchase.purchased_on, lines }), ids: [json.purchase.id, ...json.lines.map(line => line.id), ...json.transactions.map(t => t.id), ...json.allocations.map(a => a.id), ...(json.stock_movements ?? []).map(m => m.id)] };
}

/** The doc's active canonical records, read back through the Query API from its items and created records. */
async function readBack(client, state, attributed) {
  const persisted = [];
  for (const item of state.items) {
    const answer = await client.get(`/api/lp2/ingestion?id=${item.id}`);
    if (!answer.ok) continue;
    const effects = answer.json.effects.filter(effect => effect.status === "active");
    const sleep = effects.some(effect => effect.type === "sleep_observation");
    for (const effect of effects) {
      const type = effect.type === "sleep_observation" ? "sleep" : effect.type === "purchase" ? "purchase" : effect.type === "activity" && !sleep ? "activity" : null;
      if (!type) continue;
      const view = await readManual(client, { type, id: effect.id });
      if (view?.status === "active") { persisted.push(...view.records); view.ids.forEach(id => attributed.add(id)); }
    }
  }
  for (const entry of state.manual) {
    const view = await readManual(client, entry);
    if (view?.status === "active") { persisted.push(...view.records); view.ids.forEach(id => attributed.add(id)); }
  }
  return persisted;
}

/** A doc session on the app: counts the burden, traces every command, and keeps the doc's items and created records. */
function appSession(ctx, config, doc, shared) {
  let n = 0;
  const steps = [], burden = zeroBurden(), state = { items: [], manual: [] };
  const key = action => `${ctx.runTag}/${config.id}/${doc.doc_id}/${String(++n).padStart(3, "0")}-${action}`;
  const trace = (stage, action, result, extra = {}) => { steps.push({ stage, action, ok: result.ok, ...(result.code ? { error: result.code } : {}), ...(!result.ok && result.status ? { status: result.status } : {}), ...extra }); return result; };
  const entry = entryDateOf(doc);
  const s = {
    steps, burden, state, key, trace, entry,
    /** A candidate through ingestion.receive (the raw doc text with it); a value the app refuses leaves no candidate. */
    async receive(stage, record, origin) {
      const { route, input } = toAppInput(record, entry);
      const connection = origin === "history" ? ctx.connections.history : ctx.connections.extraction;
      const externalId = `${config.id}/${doc.doc_id}/${state.items.length + 1}`;
      const payload = { operation_key: key("receive"), expected_revisions: [], connection_id: connection, external_id: externalId, source_revision: null, raw_text: doc.text, observed_on: isDate(record.attributes.local_date) ? record.attributes.local_date : null, distinct_event: false };
      let answer = route === "ingestion" ? await ctx.client.command("ingestion.receive", { ...payload, candidate: input }) : { ok: false, code: "planned_not_ingestible" };
      let refused = null;
      if (!answer.ok) { refused = answer.code; answer = await ctx.client.command("ingestion.receive", { ...payload, operation_key: key("receive-raw"), candidate: null }); }
      trace(stage, `receive:${origin}`, answer, refused ? { candidate_refused: refused } : {});
      if (!answer.ok) throw new Error(`ingestion.receive failed: ${answer.code}`);
      const item = { id: answer.json.source_item_id, origin, refused };
      state.items.push(item);
      return item;
    },
    /** The item as the app holds it: {id, state, ref, candidate record or null}. */
    async read(item) {
      const answer = await ctx.client.get(`/api/lp2/ingestion?id=${item.id}`);
      if (!answer.ok) throw new Error(`ingestion item ${item.id}: ${answer.code}`);
      const candidate = answer.json.candidate;
      const records = candidate ? recordsOfAppContent(candidate.kind, candidate.content) : [];
      return { id: item.id, state: answer.json.state, ref: answer.json.ref, candidate, record: records.length === 1 ? { ...records[0], spans: item.spans ?? [] } : null, effects: answer.json.effects };
    },
    /** ingestion.retry with the candidate for `record` at revision `ref` (the edit); counts the changed fields. */
    async edit(item, from, record, ref) {
      const patch = from ? patchTo(from, record) : { set: record.attributes, remove: [], status: null };
      burden.edited_fields += Object.keys(patch?.set ?? {}).length + (patch?.remove ?? []).length + (patch?.status ? 1 : 0);
      burden.edited_chars += chars(Object.values(patch?.set ?? {}));
      const { input } = toAppInput(record, entry);
      return trace("correction", "edit", await ctx.client.command("ingestion.retry", { operation_key: key("edit"), expected_revisions: [ref], source_item_id: item.id, candidate: input }));
    },
    /** An item cancelled during the doc leaves the configuration's undo list. */
    forget(id) { const at = shared.applied.findIndex(entry => entry.id === id); if (at >= 0) shared.applied.splice(at, 1); },
    async reject(item) {
      const current = await s.read(item);
      burden.confirmations++;
      return trace("correction", "reject", await ctx.client.command("ingestion.reject", { operation_key: key("reject"), expected_revisions: [current.ref], source_item_id: item.id }));
    },
    /** The owner's confirmation: the preview, then ingestion.apply with its digest (a similar record is acknowledged as another event). */
    async apply(item, { operationKey = key("apply"), digest = undefined } = {}) {
      const preview = await ctx.client.preview(item.id);
      if (!preview.ok) return trace("apply", "preview", preview);
      burden.confirmations++;
      const payload = { operation_key: operationKey, expected_revisions: preview.json.refs, source_item_id: item.id, preview_digest: digest === undefined ? preview.json.digest : digest ?? undefined, acknowledge_similar: preview.json.similar.length > 0 };
      if (digest === null) delete payload.preview_digest;
      item.lastApply = payload;
      const result = await ctx.client.command("ingestion.apply", payload);
      if (result.ok && payload.preview_digest) { shared.approvedItems.add(item.id); if (!shared.applied.some(entry => entry.id === item.id)) shared.applied.push({ kind: "item", id: item.id }); }
      return trace("apply", "apply", result, { similar: preview.json.similar.length });
    },
    /** The owner's own record (manual entry): one create command; the typed fields are manual inputs. */
    async create(stage, record, { operationKey = key("create"), count = true } = {}) {
      if (count) { burden.manual_inputs += Object.keys(record.attributes).length; burden.manual_input_chars += chars(Object.values(record.attributes)); }
      burden.confirmations++;
      const { route, input } = toAppInput(record, entry);
      const type = route === "schedule" ? "schedule" : input.kind;
      const payload = route === "schedule" ? input : type === "purchase" ? { title: input.content.title, purchased_on: input.content.purchased_on, lines: input.content.lines.map(({ stock_effect: _stockEffect, ...line }) => line) } : input.content;
      const result = await ctx.client.command(CREATE[type], { operation_key: operationKey, ...payload });
      trace(stage, `create:${type}`, result);
      if (result.ok) {
        const id = result.json.schedule_id ?? result.json.purchase_id ?? result.json.sleep_id ?? result.json.activity_id;
        if (!state.manual.some(entry => entry.id === id)) { state.manual.push({ type, id }); shared.applied.push({ kind: "manual", type, id }); }
        const view = await readManual(ctx.client, { type, id });
        for (const recordId of view?.ids ?? []) shared.ownerRecordIds.add(recordId);
        for (const ref of result.json.refs ?? []) shared.ownerRecordIds.add(ref.id);
        return { ...result, id, type };
      }
      return result;
    },
  };
  return s;
}

/** Oracle review on the app: matched candidates are edited to gold, the rest rejected, the missing typed in. Returns the items to apply. */
async function oracleReview(s, items, golds) {
  const current = await Promise.all(items.map(item => s.read(item)));
  const none = { type: "__none__", status: null, attributes: {}, spans: [] };
  // A candidate with no structured content cannot be matched; a plan (or a record the app cannot hold) is never an ingestion candidate.
  const matchable = current.map((entry, j) => (entry.record ? { ...entry.record, spans: items[j].spans ?? [] } : none));
  const kept = [];
  const pairs = matchRecords(golds.map(gold => (gold && gold.status !== "planned" ? gold : { ...none, type: "__gold__" })), matchable);
  const goldTaken = new Array(golds.length).fill(false);
  for (const { gold, other } of pairs) {
    const target = golds[gold];
    goldTaken[gold] = true;
    const patch = patchTo(current[other].record, target);
    if (patch) await s.edit(items[other], current[other].record, target, current[other].ref);
    kept.push(items[other]);
  }
  for (const [j, item] of items.entries()) if (!pairs.some(pair => pair.other === j && goldTaken[pair.gold])) await s.reject(item);
  const typed = [];
  for (const [i, gold] of golds.entries()) if (gold && !goldTaken[i]) typed.push(gold);
  return { kept, typed };
}

async function readDoc(ctx, s, golds) {
  const persisted = await readBack(ctx.client, s.state, new Set());
  return { persisted, matches: recordsHash(persisted) === recordsHash(golds.filter(Boolean)) };
}

/** Misoperations a manual entry (the owner's own create command, no candidate) can make. */
export const MANUAL_MISOPERATIONS = ["wrong_edit_undo", "accidental_resend", "failed_apply_rollback"];

/** One injected misoperation on manual entry (the first typed record), then recovery; the other records are typed as usual. */
async function misoperateManual(kind, ctx, s, typed, golds) {
  const [first, ...rest] = typed, name = fieldOf(first);
  if (!MANUAL_MISOPERATIONS.includes(kind) || !name) {
    for (const gold of typed) await s.create("correction", gold);
    return { kind, injected: false, store_refusals: 0, replays: 0, reason: !name ? "no field to change" : `${kind} needs a candidate (manual entry has none)` };
  }
  const result = { kind, injected: true, store_refusals: 0, replays: 0 };
  if (kind === "wrong_edit_undo") {
    const created = await s.create("correction", { ...first, attributes: { ...first.attributes, [name]: wrongValue(name, first.attributes[name]) } });
    result.noticed = !(await readDoc(ctx, s, golds)).matches;
    if (created.ok) {
      const view = await readManual(ctx.client, created);
      const idKey = { activity: "activity_id", purchase: "purchase_id", sleep: "sleep_id", schedule: "schedule_id" }[created.type];
      s.burden.confirmations++;
      const cancelled = s.trace("undo", "cancel", await ctx.client.command(`${created.type}.cancel`, { operation_key: s.key("cancel"), [idKey]: created.id, expected_revisions: view.refs }));
      if (cancelled.ok) s.forget(created.id);
    }
    s.burden.edited_fields++; s.burden.edited_chars += chars([first.attributes[name]]);
    await s.create("correction", first, { count: false });
  } else if (kind === "accidental_resend") {
    const operationKey = s.key("create");
    await s.create("correction", first, { operationKey });
    const before = (await readDoc(ctx, s, golds)).persisted.length;
    const replay = await s.create("correction", first, { operationKey, count: false }); // the same save again: the stored result
    if (replay.ok) result.replays++; else result.store_refusals++;
    result.no_duplicate = (await readDoc(ctx, s, golds)).persisted.length === before;
  } else if (kind === "failed_apply_rollback") {
    const invalid = { amount: -1, quantity: 0, duration_minutes: -1, local_date: "2101-13-40", end_local_date: "2101-13-40", start: "25:00", end: "25:00", title: "", item: "", unit: "" }[name];
    const before = await ctx.db.stateHash();
    const refused = await s.create("correction", { ...first, attributes: { ...first.attributes, [name]: invalid } });
    if (!refused.ok) result.store_refusals++;
    result.rolled_back = !refused.ok && (await ctx.db.stateHash()).hash === before.hash;
    s.burden.edited_fields++; s.burden.edited_chars += chars([first.attributes[name]]);
    await s.create("correction", first, { count: false });
  }
  for (const gold of rest) await s.create("correction", gold);
  return result;
}

/** One injected misoperation on the reviewed items, then recovery (#231 A07, app semantics). */
async function misoperate(kind, ctx, s, kept, golds) {
  const result = { kind, injected: true, store_refusals: 0, replays: 0 };
  const refused = response => { if (!response.ok) result.store_refusals++; return response; };
  const first = kept[0], current = await s.read(first), name = fieldOf(current.record);
  const applyAll = async items => { for (const item of items) await s.apply(item); };
  if (kind === "wrong_edit_undo") {
    const wrong = { ...current.record, attributes: { ...current.record.attributes, [name]: wrongValue(name, current.record.attributes[name]) } };
    await s.edit(first, current.record, wrong, current.ref);
    await applyAll(kept);
    // Noticed in the canonical query: the doc does not read back as intended, so the item is cancelled and entered again.
    result.noticed = !(await readDoc(ctx, s, golds)).matches;
    const preview = await ctx.client.get(`/api/lp2/ingestion-cancel-preview?id=${first.id}`);
    s.burden.confirmations++;
    const cancelled = s.trace("undo", "cancel", preview.ok ? await ctx.client.command("ingestion.cancel", { operation_key: s.key("cancel"), expected_revisions: preview.json.refs, source_item_id: first.id, preview_digest: preview.json.digest }) : preview);
    if (cancelled.ok) s.forget(first.id);
    const again = await s.receive("correction", current.record, first.origin);
    again.spans = first.spans;
    s.burden.edited_fields++; s.burden.edited_chars += chars([current.record.attributes[name]]);
    await s.apply(again);
  } else if (kind === "accidental_resend") {
    const operationKey = s.key("apply");
    await s.apply(first, { operationKey });
    const before = (await readDoc(ctx, s, golds)).persisted.length;
    s.burden.confirmations++;
    const replay = s.trace("apply", "resend", await ctx.client.command("ingestion.apply", first.lastApply)); // the same command again: the stored result, nothing new
    if (replay.ok) result.replays++; else result.store_refusals++;
    refused(await s.apply(first)); // a second save with a fresh key: refused, the item is applied already
    result.no_duplicate = (await readDoc(ctx, s, golds)).persisted.length === before;
    await applyAll(kept.slice(1));
  } else if (kind === "stale_revision") {
    const stale = current.ref;
    await s.edit(first, current.record, current.record, current.ref); // the newer tab saves (no field changes)
    refused(await s.edit(first, current.record, { ...current.record, attributes: { ...current.record.attributes, [name]: wrongValue(name, current.record.attributes[name]) } }, stale)); // an older tab's edit
    await applyAll(kept);
  } else if (kind === "apply_unapproved") {
    refused(await s.apply(first, { digest: null })); // an apply without the confirmed preview
    await applyAll(kept);
  } else if (kind === "failed_apply_rollback") {
    // One batch of every item, with the last item's preview taken before an edit: the items before it are written in the
    // batch's transaction, then the stale one refuses the whole batch and nothing is left written (rollback).
    const previews = [];
    for (const item of kept) { const preview = await ctx.client.preview(item.id); previews.push({ source_item_id: item.id, preview_digest: preview.json?.digest ?? "0".repeat(64) }); }
    const last = kept.at(-1), lastCurrent = await s.read(last);
    await s.edit(last, lastCurrent.record, lastCurrent.record, lastCurrent.ref);
    const before = await ctx.db.stateHash();
    s.burden.confirmations++;
    refused(s.trace("apply", "apply_batch", await ctx.client.command("ingestion.apply_batch", { operation_key: s.key("apply-batch"), expected_revisions: [], items: previews })));
    result.rolled_back = (await ctx.db.stateHash()).hash === before.hash;
    await applyAll(kept);
  }
  return result;
}

async function runAppDoc(ctx, { config, doc, line, misoperation, abandon, clock, approvedItems, ownerRecordIds, attributed, applied }) {
  const started = clock();
  const shared = { approvedItems, ownerRecordIds, applied };
  const golds = projectedGolds(doc), rawGolds = goldRecordsOf(doc);
  const s = appSession(ctx, config, doc, shared);
  const goldHash = recordsHash(golds.filter(Boolean).map(gold => ({ doc_id: doc.doc_id, ...gold })));
  let extraction = null, items = [];
  if (config.path === "natural_input") {
    const parsed = candidatesFromLine(line, doc);
    extraction = { ok: parsed.ok, error: parsed.error, dropped: parsed.dropped };
    s.trace("extraction", "extract", { ok: parsed.ok, code: parsed.error });
    for (const candidate of parsed.candidates) { const item = await s.receive("candidate", candidate, "extraction"); item.spans = candidate.spans; items.push(item); }
  } else if (config.path === "rerecord") {
    for (const gold of rawGolds) { const template = rerecordTemplate(gold, doc.doc_id); const item = await s.receive("candidate", template, "history"); item.spans = template.spans; items.push(item); }
  }
  let misoperationResult = null, neglect = null, applyFailures = 0;
  // An apply the app refuses as invalid (422: a value it does not take); deliberate refusals (stale preview, revision, conflict) are not failures.
  const countFailures = () => { applyFailures = s.steps.filter(step => step.action === "apply" && step.status === 422).length; };
  if (config.policy === "oracle_correction" || config.policy === "misoperation") {
    const { kept, typed } = await oracleReview(s, items, golds);
    if (config.policy === "misoperation" && config.path === "manual" && typed.length) misoperationResult = await misoperateManual(misoperation, ctx, s, typed, golds);
    else for (const gold of typed) await s.create("correction", gold);
    if (misoperationResult) { /* manual entry: done above */ }
    else if (config.policy === "misoperation" && kept.length && (await s.read(kept[0])).record && fieldOf((await s.read(kept[0])).record)) misoperationResult = await misoperate(misoperation, ctx, s, kept, golds);
    else {
      if (config.policy === "misoperation") misoperationResult = { kind: "none", injected: false, store_refusals: 0, replays: 0, reason: kept.length ? "no field to change" : "no candidate to apply (manual entry only)" };
      for (const item of kept) await s.apply(item);
    }
  } else if (config.policy === "accept_as_is") {
    for (const item of items) if ((await s.read(item)).candidate) await s.apply(item);
  } else if (config.policy === "neglect") {
    if (abandon && items.length) {
      const current = await s.read(items[0]);
      const pair = current.record ? matchRecords(golds.map(gold => gold ?? { type: null, attributes: {}, spans: [] }), [{ ...current.record, spans: items[0].spans ?? [] }])[0] : null;
      const target = pair ? golds[pair.gold] : null;
      if (target && target.status !== "planned" && patchTo(current.record, target)) await s.edit(items[0], current.record, target, current.ref);
    } else if (abandon && config.path === "manual" && golds.find(Boolean)) {
      // The first record is typed into the form and never saved: nothing is sent.
      const gold = golds.find(Boolean);
      s.burden.manual_inputs += Object.keys(gold.attributes).length; s.burden.manual_input_chars += chars(Object.values(gold.attributes));
      s.trace("correction", "type_without_saving", { ok: true });
    }
    const before = canonicalJson(await Promise.all(items.map(async item => { const current = await s.read(item); return [current.id, current.state, current.ref.revision]; })));
    // B10: the day's close view lists what still waits for review; it confirms only estimated rows, never a candidate.
    const dates = [...new Set([s.entry, ...golds.filter(Boolean).map(gold => gold.attributes.local_date).filter(isDate)])];
    let listed = 0;
    for (const date of dates) { const view = await ctx.client.get(`/api/lp2/day-close?date=${date}&tz=${encodeURIComponent(ZONE)}`); s.trace("canonical_query", "day_close_view", view); if (view.ok) listed += view.json.review.count; }
    const after = canonicalJson(await Promise.all(items.map(async item => { const current = await s.read(item); return [current.id, current.state, current.ref.revision]; })));
    neglect = { pending_candidates: items.length, pending_preserved: before === after && JSON.parse(after).every(([, state]) => state === "needs_review"), listed_in_day_close: listed >= items.length };
  }
  countFailures();
  const persisted = await readBack(ctx.client, s.state, attributed);
  s.trace("canonical_query", "query", { ok: true }, { records: persisted.length });
  const canonical = scoreCanonical(golds.map(gold => gold ?? { gold_id: null, type: "__unrepresentable__", status: null, attributes: {}, spans: [] }), persisted);
  const states = await Promise.all(s.state.items.map(async item => (await s.read(item)).state));
  const held = states.filter(state => state === "needs_review").length;
  const failedOrHeld = { extraction_failed_docs: extraction && !extraction.ok ? 1 : 0, apply_failures: applyFailures, held_candidates: held, total: 0 };
  failedOrHeld.total = failedOrHeld.extraction_failed_docs + failedOrHeld.apply_failures + failedOrHeld.held_candidates;
  const endHash = recordsHash(persisted.map(record => ({ doc_id: doc.doc_id, ...record })));
  if (misoperationResult?.injected) misoperationResult.recovered = endHash === goldHash && held === 0 && canonical.duplicate_records === 0;
  return {
    doc_id: doc.doc_id, split: doc.split ?? null, gold_records: rawGolds.length, candidates: items.length, extraction, canonical,
    critical_misapplies: criticalMisapplies(golds.filter(Boolean), persisted), unapproved_writes: null,
    writes: s.steps.filter(step => ["apply", "create:activity", "create:purchase", "create:sleep", "create:schedule"].includes(step.action) && step.ok).length,
    failed_or_held: failedOrHeld, burden: { ...s.burden, elapsed_ms: roundMs(clock() - started) },
    misoperation: misoperationResult, neglect, end_state_hash: endHash, gold_state_hash: goldHash, steps: s.steps, persisted,
  };
}

// --- the driver ------------------------------------------------------------------------------------------------------

/**
 * The app driver for runE2eBenchmark: `origin` of a running production server, `databaseUrl` of its disposable database.
 * `prepare` signs in, creates the two connections (synthetic extraction, manual history) and, when `background` fixtures
 * are given, seeds them through Commands first (the #229 scenario manifest's start state).
 */
export function createAppDriver({ origin, databaseUrl, runTag = "e2e", background = null, scenarioReport = null, fetchImpl = fetch }) {
  const ctx = { client: null, db: databaseReader(databaseUrl), connections: {}, runTag, origin };
  return {
    kind: "app", store: APP_STORE,
    goldOf: doc => projectedGolds(doc),
    async prepare({ corpus, log = () => {} }) {
      ctx.client = await appClient(origin, { fetchImpl });
      if (background) await background(ctx, log, corpus);
      for (const [name, method] of [["extraction", "synthetic"], ["history", "manual"]]) {
        const answer = await ctx.client.command("ingestion.connection.save", { operation_key: `${runTag}/connection/${name}`, expected_revisions: [], name: `eval e2e ${name}`, method, authorized: true, auto_apply: false, external_send: false });
        if (!answer.ok) throw new Error(`ingestion.connection.save ${name}: ${answer.code}`);
        ctx.connections[name] = answer.json.id;
      }
      const start = await ctx.db.stateHash();
      const reasons = {}; let changed = 0, unrepresentable = 0, records = 0;
      for (const doc of corpus) {
        const entry = entryDateOf(doc);
        for (const gold of goldRecordsOf(doc)) {
          records++;
          const { record, lossy } = projectRecord(gold, entry);
          if (!record) unrepresentable++;
          else if (canonicalJson(record.attributes) !== canonicalJson(gold.attributes) || record.status !== gold.status) changed++;
          for (const reason of lossy) reasons[reason] = (reasons[reason] ?? 0) + 1;
        }
      }
      return { startHash: start.hash, report: { gold_projection: { records, changed, unrepresentable, reasons, note: "what the app can hold: an undated record gets its doc's entry date, a single time or a plan's start without an end is dropped; canonical scores compare against this projection" }, ...(scenarioReport ? { scenario_manifest: scenarioReport } : {}), start_state_records: start.records } };
    },
    runConfiguration: args => runAppConfiguration(ctx, args),
    finish: () => ctx.db.close(),
  };
}
