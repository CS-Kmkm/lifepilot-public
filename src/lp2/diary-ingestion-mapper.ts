import { createHash } from "node:crypto";
import { ingestionCandidate, type IngestionCandidate } from "../contracts/lp2-ingestion";
import type { DiaryEventType, DiaryExcludedEvent, DiaryMappedItem, DiaryMapping, DiarySpan, DiaryWarning } from "../contracts/lp2-diary-ingestion";
import { assessDiaryFactuality, type DiaryEventEligibility } from "./diary-factuality";
import type { DiaryEventResolution, DiaryResolution, ResolvedAttribute } from "./diary-resolution";
import { canonical } from "./kernel";
import { canonicalTimezone } from "./time";

/**
 * #230 C05: a pure, deterministic map from a resolved (C03) and assessed (C04) diary extraction to ingestion candidates.
 * Nothing here reads the clock, the database or the model; the model's values reach a candidate only through C03's
 * verified, kept or resolved attributes, and a field the text does not give is never filled in. An event C04 rules out is
 * excluded; an event it allows becomes a candidate when every required field is known, otherwise a manual-only item.
 * A purchase never receives stock, a payment is never linked to an expense or account, and a stock change never becomes
 * either: those choices stay with the owner.
 */
type Event = DiaryResolution["extraction"]["output"]["events"][number];
type Draft = { candidate: unknown; missing: string[]; reason: string | null; warnings: DiaryWarning[] };

const usableStatuses = new Set<ResolvedAttribute["status"]>(["verified", "kept", "resolved"]);
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Evidence spans without repeats, ordered by (start, end, quote): the order a model happened to list them never counts. */
export function sortedUniqueSpans(spans: readonly DiarySpan[]): DiarySpan[] {
  const unique = new Map(spans.map(s => [canonical([s.start, s.end, s.quote]), { start: s.start, end: s.end, quote: s.quote }]));
  return [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end || compareText(a.quote, b.quote));
}
/**
 * The source item identity of one diary event: its source, type and evidence, never the model's local ID. The ordinal
 * separates only events of the same type on exactly the same evidence, in extraction order.
 */
export function diaryEventFingerprint(sourceId: string, type: string, evidence: readonly DiarySpan[], ordinal = 0): string {
  const digest = createHash("sha256").update(canonical({ type, evidence: sortedUniqueSpans(evidence), ordinal })).digest("hex").slice(0, 24);
  return `diary:${sourceId.toLowerCase()}:${digest}`;
}
/** Fingerprints of every event of an extraction, keyed by the model's local ID. */
export function diaryEventFingerprints(sourceId: string, events: readonly Event[]): Map<string, string> {
  const seen = new Map<string, number>(), result = new Map<string, string>();
  for (const event of events) {
    const identity = canonical({ type: event.classification.type, evidence: sortedUniqueSpans(event.evidence) });
    const ordinal = seen.get(identity) ?? 0;
    seen.set(identity, ordinal + 1);
    result.set(event.id, diaryEventFingerprint(sourceId, event.classification.type, event.evidence, ordinal));
  }
  return result;
}

/** One event's values: only verified, kept or resolved attributes count; any other attribute is reported by name. */
function reader(resolution: DiaryEventResolution) {
  const byName = new Map(resolution.attributes.map(a => [a.name, a]));
  const unresolved = resolution.attributes.filter(a => a.status === "needs_confirmation").map(a => a.name);
  const value = (name: string) => { const a = byName.get(name); return a && usableStatuses.has(a.status) ? a.value : null; };
  const text = (name: string) => { const v = value(name); return typeof v === "string" && v.trim() ? v.trim() : null; };
  const number = (name: string) => { const v = value(name); return typeof v === "number" && Number.isFinite(v) ? v : null; };
  type DerivedOf<D, N> = D extends { name: infer M } ? (N extends M ? D : never) : never;
  const derived = <N extends DiaryEventResolution["derived"][number]["name"]>(name: N) => resolution.derived.find(d => d.name === name) as DerivedOf<DiaryEventResolution["derived"][number], N> | undefined;
  return { text, number, derived, unresolved, has: (name: string) => byName.has(name) };
}
type Reader = ReturnType<typeof reader>;
const required = (missing: string[], name: string, value: unknown) => { if (value === null || value === undefined) missing.push(name); };
const unresolvedWarning = (r: Reader, names: string[]): DiaryWarning[] => {
  const list = r.unresolved.filter(n => names.includes(n));
  return list.length ? [{ code: "values_need_confirmation", detail: `確認が必要な値: ${list.join(", ")}` }] : [];
};

function activity(r: Reader, resolution: DiaryEventResolution, timezone: string): Draft {
  const missing: string[] = [], warnings = unresolvedWarning(r, ["title", "local_date", "start", "end", "end_local_date", "duration_minutes"]);
  const title = r.text("title"), date = r.text("local_date");
  required(missing, "title", title); required(missing, "local_date", date);
  if (resolution.checks.length) { missing.push("time"); warnings.push({ code: "time_check", detail: `時刻の確認: ${resolution.checks.join(", ")}` }); }
  const start = r.derived("start_at"), end = r.derived("end_at"), duration = r.number("duration_minutes");
  let time: unknown = null;
  if (start && end) time = { kind: "interval", start: start.value, end: end.value, timezone };
  else if (duration !== null && date) time = { kind: "duration", local_date: date, duration_minutes: duration };
  else if (date) {
    time = { kind: "unknown", local_date: date };
    if (r.text("start") || r.text("end")) warnings.push({ code: "time_not_recorded", detail: "開始・終了の片方だけでは区間にしません。時刻は詳細で入力してください。" });
  }
  return { candidate: missing.length ? null : { kind: "activity", content: { title, time, domains: [], activity_kind: "generic" } }, missing, reason: null, warnings };
}

const mealTitles: Record<string, string> = { breakfast: "朝食", lunch: "昼食", dinner: "夕食", snack: "間食" };
function meal(r: Reader): Draft {
  const missing: string[] = [], warnings = unresolvedWarning(r, ["title", "item", "quantity", "unit", "meal_slot", "local_date"]);
  const item = r.text("item"), slot = r.text("meal_slot"), title = r.text("title") ?? item ?? (slot ? mealTitles[slot] ?? null : null), date = r.text("local_date");
  required(missing, "title", title); required(missing, "local_date", date);
  // Always an intake (never a plan), and only as an external item: no Product, no stock movement.
  const items = item ? [{ kind: "external", description: item, quantity: r.number("quantity"), unit: r.text("unit") }] : [];
  return { candidate: missing.length ? null : { kind: "food", content: { kind: "intake", title, occurred_on: date, note: "", items } }, missing, reason: null, warnings };
}

function purchase(r: Reader, resolution: DiaryEventResolution): Draft {
  const missing: string[] = [], warnings = unresolvedWarning(r, ["item", "quantity", "unit", "amount", "store", "local_date"]);
  const item = r.text("item"), unit = r.text("unit"), amount = r.number("amount"), date = r.text("local_date"), store = r.text("store");
  required(missing, "item", item); required(missing, "amount", amount !== null && amount > 0 ? amount : null); required(missing, "local_date", date);
  // A Product's unit is part of what it is: an unwritten unit is asked for, never assumed.
  required(missing, "unit", unit);
  if (resolution.derived.some(d => d.name === "tax_basis" && d.value === "excluded")) warnings.push({ code: "tax_excluded_amount", detail: "税抜の金額です。支払った総額は確認してください。" });
  // stock_effect none: a diary purchase is acquisition evidence only and never receives stock by itself.
  const line = { name: item, unit, product_kind: "material", quantity: r.number("quantity"), amount, domains: [], stock_effect: "none" };
  return { candidate: missing.length ? null : { kind: "purchase", content: { title: store ? `${item}（${store}）` : item, purchased_on: date, lines: [line] } }, missing, reason: null, warnings };
}

function payment(r: Reader): Draft {
  const missing: string[] = [], warnings = unresolvedWarning(r, ["amount", "payee", "method", "local_date"]);
  const amount = r.number("amount"), payee = r.text("payee"), method = r.text("method");
  required(missing, "amount", amount !== null && amount > 0 ? amount : null);
  // No expense or account is chosen here: Lp2IngestionService previews this as a conflict until the owner links both.
  const candidate = { kind: "payment", amount, paid_on: r.text("local_date"), transaction_id: null, account_id: null, ...(payee ? { counterparty: payee } : {}), ...(method ? { method } : {}) };
  return { candidate: missing.length ? null : candidate, missing, reason: null, warnings };
}

function sleep(r: Reader, resolution: DiaryEventResolution, timezone: string): Draft {
  const missing: string[] = [], warnings = unresolvedWarning(r, ["local_date", "start", "end", "end_local_date", "duration_minutes"]);
  if (resolution.checks.length) { warnings.push({ code: "time_check", detail: `時刻の確認: ${resolution.checks.join(", ")}` }); return { candidate: null, missing: ["time"], reason: null, warnings }; }
  const start = r.derived("start_at"), end = r.derived("end_at"), wake = r.derived("end_local_date")?.value ?? r.text("end_local_date");
  const interval = r.derived("duration_minutes");
  if (start && end && wake && interval?.basis === "interval" && interval.value <= 1440) {
    return { candidate: { kind: "sleep", content: { sleep_date: wake, timezone, sleep_minutes: interval.value, quality: null, note: null, bed: { kind: "interval", start: start.value, end: end.value, timezone } } }, missing, reason: null, warnings };
  }
  const minutes = r.number("duration_minutes"), date = wake ?? r.text("local_date");
  required(missing, "duration_minutes", minutes !== null && minutes <= 1440 ? minutes : null); required(missing, "local_date", date);
  if (!wake && date) warnings.push({ code: "sleep_date_from_local_date", detail: "起床日が書かれていないため、出来事の日付を睡眠日にしています。確認してください。" });
  return { candidate: missing.length ? null : { kind: "sleep", content: { sleep_date: date, timezone, sleep_minutes: minutes, quality: null, note: null, bed: null } }, missing, reason: null, warnings };
}

/** Metrics and the units a diary writes for them; anything else stays manual. Strings are compared after NFKC and lowercasing. */
const metrics: { metric: string; names: string[]; unit: string; units: string[] }[] = [
  { metric: "body_weight", names: ["体重", "weight", "body_weight"], unit: "kg", units: ["kg", "キログラム"] },
  { metric: "body_temperature", names: ["体温", "body_temperature", "temperature"], unit: "celsius", units: ["°c", "度", "celsius"] },
  { metric: "resting_heart_rate", names: ["安静時心拍数", "安静時心拍", "resting_heart_rate"], unit: "bpm", units: ["bpm", "拍/分"] },
  { metric: "step_count", names: ["歩数", "steps", "step_count"], unit: "steps", units: ["歩", "steps"] },
];
const fold = (v: string) => v.normalize("NFKC").trim().toLowerCase();
function measurement(r: Reader, timezone: string): Draft {
  const missing: string[] = [], warnings = unresolvedWarning(r, ["metric", "value", "unit", "local_date"]);
  const name = r.text("metric"), value = r.number("value"), unit = r.text("unit"), date = r.text("local_date");
  required(missing, "metric", name); required(missing, "value", value); required(missing, "local_date", date);
  const known = name ? metrics.find(m => m.names.includes(fold(name))) : undefined;
  if (name && !known) return { candidate: null, missing, reason: "measurement_metric_unsupported", warnings };
  required(missing, "unit", unit && known?.units.includes(fold(unit)) ? unit : null);
  return { candidate: missing.length ? null : { kind: "measurement", content: { measured_on: date, timezone, metric: known!.metric, value, unit: known!.unit } }, missing, reason: null, warnings };
}

function draft(type: DiaryEventType, r: Reader, resolution: DiaryEventResolution, timezone: string): Draft {
  switch (type) {
    case "activity": return activity(r, resolution, timezone);
    case "meal": return meal(r);
    case "purchase": return purchase(r, resolution);
    case "payment": return payment(r);
    case "sleep": return sleep(r, resolution, timezone);
    case "measurement": return measurement(r, timezone);
    // Inventory is changed only by the owner's own movement or observation; a diary never adds a purchase or payment for it.
    case "stock_change": return { candidate: null, missing: [], reason: "stock_change_requires_manual_inventory_action", warnings: [] };
    default: return { candidate: null, missing: [], reason: "unsupported_event", warnings: [] };
  }
}

const relationWarnings: Record<Event["relations"][number]["type"], (target: string) => DiaryWarning> = {
  paid_for: target => ({ code: "paid_for_purchase", detail: `この支払いは購入 ${target} の代金です。新しい支出を作らず、その購入の支出に結び付けてください。` }),
  stock_from: target => ({ code: "stock_from_purchase", detail: `在庫の増減は購入 ${target} の品物です。在庫は在庫の画面で記録してください。` }),
  uses: target => ({ code: "uses_purchase", detail: `購入 ${target} の品物を使っています。` }),
  fulfills: target => ({ code: "fulfills_plan", detail: `予定 ${target} を実施した記録です。` }),
  corrects: target => ({ code: "corrects_earlier_mention", detail: `言い直す前の記述 ${target} は記録しません。` }),
};

/** C04 then C05: every event of the resolution, in extraction order, as a candidate, a manual-only item or an exclusion. */
export function mapDiaryResolutionToCandidates(resolution: DiaryResolution): DiaryMapping {
  const { source, output } = resolution.extraction;
  const timezone = canonicalTimezone(source.timezone);
  const assessment = assessDiaryFactuality(resolution);
  const eligibility = new Map<string, DiaryEventEligibility>(assessment.events.map(e => [e.event_id, e]));
  const resolved = new Map(resolution.events.map(e => [e.event_id, e]));
  const fingerprints = diaryEventFingerprints(source.id, output.events);
  const fp = (id: string) => fingerprints.get(id)!;
  // A recordable payment's paid_for is shown on the purchase too, so neither side is recorded as a second expense.
  // A payment that did not occur or is only planned is excluded and pays for nothing.
  const paidBy = new Map<string, string[]>();
  for (const event of output.events) if (event.classification.type === "payment" && eligibility.get(event.id)?.recordable === true)
    for (const rel of event.relations) if (rel.type === "paid_for") paidBy.set(rel.target_id, [...(paidBy.get(rel.target_id) ?? []), event.id]);
  const result: DiaryMapping = { candidates: [], manual_only: [], excluded: [] };
  for (const event of output.events) {
    const type = event.classification.type, check = eligibility.get(event.id)!, fingerprint = fp(event.id);
    if (!check.recordable) { result.excluded.push({ fingerprint, event_id: event.id, classification: type, reasons: [...check.exclusion_reasons] } satisfies DiaryExcludedEvent); continue; }
    const r = reader(resolved.get(event.id)!), d = draft(type, r, resolved.get(event.id)!, timezone);
    const related = new Set<string>(), warnings: DiaryWarning[] = [...check.warnings.map(w => ({ code: w.code, detail: w.detail })), ...d.warnings];
    for (const rel of event.relations) { related.add(fp(rel.target_id)); warnings.push(relationWarnings[rel.type](fp(rel.target_id))); }
    for (const payer of paidBy.get(event.id) ?? []) { related.add(fp(payer)); warnings.push({ code: "paid_by_payment", detail: `支払い ${fp(payer)} がこの購入の代金です。支出は1つだけ記録してください。` }); }
    const spans = sortedUniqueSpans(event.evidence);
    const item: DiaryMappedItem = { fingerprint, event_id: event.id, classification: type, candidate: null, reason: d.reason, missing_fields: d.missing, evidence_spans: spans,
      evidence_text: spans.map(s => s.quote).join("\n"), observed_on: r.text("local_date"), warnings, related_fingerprints: [...related].sort(compareText) };
    if (d.candidate) {
      const parsed = ingestionCandidate.safeParse(d.candidate);
      if (parsed.success) { result.candidates.push({ ...item, candidate: parsed.data as IngestionCandidate }); continue; }
      item.reason = "candidate_schema_invalid";
      item.warnings.push({ code: "candidate_schema_invalid", detail: parsed.error.issues.slice(0, 3).map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
    } else if (!item.reason) item.reason = "missing_required_fields";
    result.manual_only.push(item);
  }
  return result;
}
