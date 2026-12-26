// #231 A08: staged diary extraction for the comparison runner (scripts/eval/compare.mjs). Stage 1 (`events`) lists the
// narrator's events (type, status, mentions) and the `uses` relations; stage 2 (`attributes`) asks for the attributes
// and evidence of one event at a time. With `verify`, each stage's answer is checked (schema: types, statuses, attribute
// names and value formats; grounding: spans inside the text, evidence present, names written in the text) and only the
// failing stage call is retried (the events call, or the attributes call of the one failing event) with the issues as
// feedback, up to `maxRetries`; what still fails afterwards is dropped and counted. The output is
// lifepilot.eval.ie-output/v2, scored as is (the app's C01 contract is not involved). Per document the answer carries a
// `staged` record: calls, retries, latency, tokens and cost per stage, failure reasons by code, and what was dropped.
// Systems: c02-staged-rule / c02-staged-verify-rule (the Phase 1 rule's answer split into the two stages; nothing is
// sent) and, through `stagedModelSystem`, c02-staged-<model system> / c02-staged-verify-<model system> on a Phase 1
// adapter (contract.mjs `invoke`, the same run limits, recordable and replayable like any adapter call). The existing
// c02-* / c03-* systems are untouched.
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { InferenceError, invoke, parseJsonOutput } from "../adapters/contract.mjs";
import { canonicalJson } from "../scenarios/util.mjs";
import { PHASE1_ATTRIBUTES } from "./c02.mjs";
import { BASE_MODEL_SYSTEMS } from "./models.mjs";
import { extract as ruleExtract, RULE_VERSION } from "./rule.mjs";

export const STAGED_VERSION = "1";
export const STAGES = ["events", "attributes"];
export const DEFAULT_MAX_RETRIES = 1;
const OUTPUT_SCHEMA = "lifepilot.eval.ie-output/v2";
const TYPES = Object.keys(PHASE1_ATTRIBUTES);
const STATUSES = ["actual", "planned", "negated"];

/** Stage prompts (versioned like adapters/prompts.mjs: the version and the full text are part of every replay hash). */
export const STAGED_PROMPTS = {
  events: {
    version: "diary-staged-events/v1",
    output_schema: OUTPUT_SCHEMA,
    system: [
      "あなたは日本語の日記から、書き手本人の出来事を列挙する抽出器です（2段階の1段目）。JSON だけを返してください。",
      '形式: {"events":[{"type":"activity|sleep|purchase_item","status":"actual|planned|negated","mentions":[{"start":0,"end":0}]}],"relations":[{"type":"uses","head":0,"tail":1}]}',
      "この段では属性を出さない。mentions は出来事を指す語句の text での文字位置（0 始まり、end は含まない）。",
      "しなかったことは status negated、これからの予定は planned。書き手以外の人がしたこと・買ったことは入れない。同じ出来事を2回書いていても1つにする。",
      "relations: 書き手が買った物を、そのあとの活動で使ったと書いてあれば {\"type\":\"uses\",\"head\":活動の位置,\"tail\":購入の位置}（0 始まり）。なければ空の配列。",
    ].join("\n"),
    prompt: (text, _event = null, feedback = null) => `日記:\n${text}${feedback ? `\n\n前回の出力の問題（直して全体を出し直す）: ${feedback}` : ""}`,
  },
  attributes: {
    version: "diary-staged-attributes/v1",
    output_schema: OUTPUT_SCHEMA,
    system: [
      "あなたは日本語の日記から、指定された1つの出来事の属性を取り出す抽出器です（2段階の2段目）。JSON だけを返してください。",
      '形式: {"events":[{"type":"<指定の type>","status":"<指定の status>","attributes":{...},"evidence":{"<属性>":[{"start":0,"end":0}]}}]}（events は指定の出来事1件だけ）',
      "属性: activity は title, local_date, start, end, end_local_date, duration_minutes。sleep は local_date, start, end, end_local_date。purchase_item は item, quantity, unit, amount, local_date。",
      "値: 日付は YYYY-MM-DD、時刻は HH:MM（24時間）、duration_minutes・quantity・amount（円）は数。",
      "規則: 文に書かれている値だけを出す。書かれていない属性は出さない（推測しない）。訂正があれば後の値を使う。各属性に evidence（text の文字位置、0 始まり、end は含まない）を付ける。",
    ].join("\n"),
    prompt: (text, event = null, feedback = null) => `日記:\n${text}\n\n対象の出来事: ${event}${feedback ? `\n\n前回の出力の問題（直して出し直す）: ${feedback}` : ""}`,
  },
};

const sha256 = text => createHash("sha256").update(text).digest("hex");
/** Hash of a prompt set ({name: {version, output_schema, system, prompt()}}): versions, full system text and the template. */
export function promptSetHash(prompts) {
  return sha256(canonicalJson(Object.fromEntries(Object.entries(prompts).map(([name, prompt]) => [name, { version: prompt.version, output_schema: prompt.output_schema, system: prompt.system, template: prompt.prompt("{text}", "{event}", null) }]))));
}

const add = (counts, key, by = 1) => { counts[key] = (counts[key] ?? 0) + by; };
const points = text => Array.from(text);
const isIndex = value => Number.isInteger(value) && value >= 0;
const validSpan = (span, length) => span !== null && typeof span === "object" && isIndex(span.start) && Number.isInteger(span.end) && span.start < span.end && span.end <= length;
const VALUE_FORMAT = {
  title: value => typeof value === "string" && value.trim() !== "", item: value => typeof value === "string" && value.trim() !== "", unit: value => typeof value === "string" && value.trim() !== "",
  local_date: value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value), end_local_date: value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value),
  start: value => typeof value === "string" && /^\d{2}:\d{2}$/.test(value), end: value => typeof value === "string" && /^\d{2}:\d{2}$/.test(value),
  duration_minutes: value => typeof value === "number" && Number.isFinite(value), quantity: value => typeof value === "number" && Number.isFinite(value), amount: value => typeof value === "number" && Number.isFinite(value),
};
/** Attributes whose value is a name written in the text (grounding: it must occur there, after NFKC). */
const WRITTEN = new Set(["title", "item", "unit"]);
const parse = raw => { try { return typeof raw === "string" ? parseJsonOutput(raw) : null; } catch { return null; } };

/**
 * Checks a stage 1 answer. Returns {fatal, events, relations, issues}: `fatal` when there is no `events` array; `events`
 * are the answer's objects with `valid` (type and status known) and their in-range `mentions`; issues are
 * {code, index?} with codes `schema:*` / `grounding:*`.
 */
export function checkEventsStage(value, text) {
  const length = points(text).length, issues = [];
  if (value === null || typeof value !== "object" || !Array.isArray(value.events)) return { fatal: true, events: [], relations: [], issues: [{ code: "schema:no_events_array" }] };
  const events = value.events.map((event, index) => {
    if (event === null || typeof event !== "object") { issues.push({ code: "schema:invalid_event", index }); return { index, valid: false, raw: event }; }
    let valid = true;
    if (!TYPES.includes(event.type)) { issues.push({ code: "schema:invalid_type", index }); valid = false; }
    if (!STATUSES.includes(event.status)) { issues.push({ code: "schema:invalid_status", index }); valid = false; }
    const given = Array.isArray(event.mentions) ? event.mentions : [];
    const mentions = given.filter(span => validSpan(span, length)).map(({ start, end }) => ({ start, end }));
    if (mentions.length < given.length) issues.push({ code: "grounding:mention_out_of_range", index });
    if (!mentions.length) issues.push({ code: "grounding:no_mention", index });
    return { index, valid, type: event.type, status: event.status, mentions, raw: event };
  });
  const relations = [];
  for (const relation of Array.isArray(value.relations) ? value.relations : []) {
    if (relation && typeof relation === "object" && typeof relation.type === "string" && isIndex(relation.head) && isIndex(relation.tail) && relation.head < events.length && relation.tail < events.length) relations.push({ type: relation.type, head: relation.head, tail: relation.tail });
    else issues.push({ code: "schema:invalid_relation" });
  }
  if (value.relations !== undefined && value.relations !== null && !Array.isArray(value.relations)) issues.push({ code: "schema:invalid_relation" });
  return { fatal: false, events, relations, issues };
}

/**
 * Checks a stage 2 answer for `event` ({type}). Returns {fatal, attributes, evidence, raw, issues}: `attributes` and
 * `evidence` keep only checked values (known names, valid formats, in-range evidence, written names found in the text),
 * `raw` the answer's attributes and evidence as given.
 */
export function checkAttributesStage(value, text, event) {
  const length = points(text).length, normalized = text.normalize("NFKC"), issues = [];
  const answer = value && typeof value === "object" && Array.isArray(value.events) ? value.events[0] : null;
  if (!answer || typeof answer !== "object" || (answer.attributes !== undefined && (answer.attributes === null || typeof answer.attributes !== "object" || Array.isArray(answer.attributes)))) return { fatal: true, attributes: {}, evidence: {}, raw: { attributes: {}, evidence: {} }, issues: [{ code: "schema:no_event_attributes" }] };
  const given = answer.attributes ?? {}, givenEvidence = answer.evidence && typeof answer.evidence === "object" ? answer.evidence : {};
  const attributes = {}, evidence = {};
  for (const [name, attributeValue] of Object.entries(given)) {
    if (attributeValue === null || attributeValue === undefined) continue;
    if (!(PHASE1_ATTRIBUTES[event.type] ?? []).includes(name)) { issues.push({ code: "schema:unknown_attribute", attribute: name }); continue; }
    if (!VALUE_FORMAT[name](attributeValue)) { issues.push({ code: "schema:invalid_value", attribute: name }); continue; }
    const spans = [givenEvidence[name] ?? []].flat();
    const valid = spans.filter(span => validSpan(span, length)).map(({ start, end }) => ({ start, end }));
    if (valid.length < spans.length) issues.push({ code: "grounding:evidence_out_of_range", attribute: name });
    if (!valid.length) { issues.push({ code: "grounding:missing_evidence", attribute: name }); continue; }
    if (WRITTEN.has(name) && !normalized.includes(attributeValue.normalize("NFKC").trim())) { issues.push({ code: "grounding:value_not_in_text", attribute: name }); continue; }
    attributes[name] = attributeValue; evidence[name] = valid;
  }
  return { fatal: false, attributes, evidence, raw: { attributes: given, evidence: givenEvidence }, issues };
}

const feedbackOf = issues => [...new Set(issues.map(issue => `${issue.code}${issue.attribute ? `(${issue.attribute})` : issue.index !== undefined ? `(#${issue.index})` : ""}`))].join(", ");
const stageRecord = () => ({ calls: 0, retries: 0, latency_ms: 0, tokens: { input: 0, output: 0 }, cost_usd: 0, failures: {} });
/** Token and cost totals: null as soon as one call's value is unknown (never reported as 0). */
const addUsage = (target, tokens, cost) => {
  target.tokens = target.tokens && tokens ? { input: target.tokens.input + tokens.input, output: target.tokens.output + tokens.output } : null;
  target.cost_usd = target.cost_usd !== null && cost !== null && cost !== undefined ? target.cost_usd + cost : null;
};

/**
 * Runs the two stages on `model` ({call(stage, request) -> {raw, tokens?, cost_usd?}}) for one item. Returns
 * {output, staged, tokens, cost_usd}. A stage 1 answer without an `events` array after the retries, or a model call
 * that throws (limits, timeouts), fails the document: the error carries `staged`, `tokens` and `cost_usd`.
 */
export async function runStaged(model, item, { verify = false, maxRetries = DEFAULT_MAX_RETRIES } = {}) {
  const text = item.text ?? "";
  const staged = { version: STAGED_VERSION, verify, max_retries: verify ? maxRetries : 0, stages: { events: stageRecord(), attributes: stageRecord() }, retries: 0, failures: {}, dropped: {} };
  const usage = { tokens: { input: 0, output: 0 }, cost_usd: 0 };
  let calls = 0;
  const call = async (stage, request) => {
    const record = staged.stages[stage], started = performance.now();
    try {
      const answer = await model.call(stage, { ...request, text, external_inference: item.external_inference ?? "not-approved" });
      record.calls++; calls++;
      addUsage(record, answer.tokens ?? null, answer.cost_usd ?? null); addUsage(usage, answer.tokens ?? null, answer.cost_usd ?? null);
      return answer;
    } finally { record.latency_ms = Math.round((record.latency_ms + performance.now() - started) * 1000) / 1000; }
  };
  // One stage call with the check and the targeted retries; the last checked answer is returned.
  const attempt = async (stage, request, check) => {
    let feedback = null;
    for (let tries = 0; ; tries++) {
      const checked = check(parse((await call(stage, { ...request, feedback })).raw));
      for (const issue of checked.issues) { add(staged.stages[stage].failures, issue.code); add(staged.failures, issue.code); }
      if (!verify || !checked.issues.length || tries >= maxRetries) return checked;
      staged.stages[stage].retries++; staged.retries++;
      feedback = feedbackOf(checked.issues);
    }
  };
  const fail = error => Object.assign(error, { staged, tokens: calls ? usage.tokens : null, cost_usd: calls ? usage.cost_usd : null });
  try {
    const first = await attempt("events", {}, value => checkEventsStage(value, text));
    if (first.fatal) throw new InferenceError("schema_error", "events stage: the answer has no events array");
    // With verify an event of an unknown type or status is dropped; without it, it goes on as answered.
    const kept = verify ? first.events.filter(event => event.valid) : first.events.filter(event => event.raw !== null && typeof event.raw === "object");
    if (verify) for (const event of first.events) if (!event.valid) add(staged.dropped, "event:invalid");
    const events = [];
    for (const [position, event] of kept.entries()) {
      const described = canonicalJson({ index: position, type: event.type, status: event.status, mentions: event.mentions.map(span => ({ ...span, quote: points(text).slice(span.start, span.end).join("") })) });
      const second = await attempt("attributes", { event: described, index: position, type: event.type, status: event.status, mentions: event.mentions }, value => checkAttributesStage(value, text, event));
      if (second.fatal) add(staged.dropped, "attributes:stage_failed");
      const chosen = verify ? second : second.raw;
      if (verify) for (const issue of second.issues) if (issue.attribute) add(staged.dropped, `attribute:${issue.code.split(":")[1]}`);
      events.push({ type: event.type, status: event.status, attributes: chosen.attributes, evidence: chosen.evidence, mentions: verify ? event.mentions : (Array.isArray(event.raw.mentions) ? event.raw.mentions : []) });
    }
    // Relations point at stage 1 positions: renumbered to the kept events; one to a dropped event is dropped.
    const position = new Map(kept.map((event, at) => [event.index, at]));
    const relations = [];
    for (const relation of first.relations) {
      if (position.has(relation.head) && position.has(relation.tail)) relations.push({ type: relation.type, head: position.get(relation.head), tail: position.get(relation.tail) });
      else add(staged.dropped, "relation:dropped_event");
    }
    return { output: { events, relations }, staged, tokens: calls ? usage.tokens : null, cost_usd: calls ? usage.cost_usd : null };
  } catch (error) {
    throw fail(error instanceof Error ? error : new InferenceError("unavailable", String(error)));
  }
}

/**
 * The Phase 1 rule baseline split into the two stages (deterministic, nothing sent, no tokens): stage 1 answers the
 * rule's events without attributes, stage 2 the attributes of the rule event at the same position.
 */
export function ruleStageModel() {
  const cache = new Map();
  const answer = text => { if (!cache.has(text)) cache.set(text, ruleExtract(text)); return cache.get(text); };
  return {
    id: "rule", model: null,
    async call(stage, request) {
      const rule = answer(request.text);
      if (stage === "events") return { raw: JSON.stringify({ events: rule.events.map(({ type, status, mentions }) => ({ type, status, mentions })), relations: rule.relations }), tokens: null, cost_usd: null };
      const found = rule.events[request.index];
      return { raw: JSON.stringify({ events: found ? [{ type: found.type, status: found.status, attributes: found.attributes, evidence: found.evidence }] : [] }), tokens: null, cost_usd: null };
    },
  };
}

/**
 * A stage model over a Phase 1 adapter: each stage call goes through `invoke` (timeout, retry on rate limits, Zod shape
 * check) after `limits.check()`, and its calls and cost are spent on the limits, also when it failed (as adapterSystem).
 * A loose shape failure (`schema_error` with the raw text) is returned to the staged checks instead of failing the document.
 */
export function adapterStageModel(adapter, { limits = null, invokeOptions = {} } = {}) {
  return {
    id: adapter.descriptor.id, model: adapter.descriptor.model ?? null,
    async call(stage, request) {
      limits?.check();
      const prompt = STAGED_PROMPTS[stage];
      const call = { task: "diary", input: request.text, prompt_version: prompt.version, system: prompt.system, prompt: prompt.prompt(request.text, request.event ?? null, request.feedback ?? null), output_schema: prompt.output_schema, external_inference: request.external_inference };
      try {
        const result = await invoke(adapter, call, invokeOptions);
        limits?.spend({ cost_usd: result.cost_usd, attempts: result.attempts });
        return { raw: result.raw, tokens: result.tokens, cost_usd: result.cost_usd };
      } catch (error) {
        if (error instanceof InferenceError) limits?.spend({ cost_usd: error.cost_usd ?? (error.status !== null && error.status !== undefined ? 0 : null), attempts: error.attempts ?? 0 });
        if (error instanceof InferenceError && error.kind === "schema_error" && error.raw !== null) return { raw: error.raw, tokens: error.tokens ?? null, cost_usd: error.cost_usd ?? null };
        throw error;
      }
    },
  };
}

/** A diary system running `runStaged` on `makeModel()`; the answer's `staged` record is kept by compare.mjs. */
export function stagedSystem({ name, version, kind, note, descriptor = null, makeModel, verify = false, maxRetries = DEFAULT_MAX_RETRIES, prompts = null }) {
  return {
    name, version: `staged-${STAGED_VERSION}+${verify ? `verify-r${maxRetries}+` : ""}${version}`, kind, tasks: ["diary"], note, descriptor, prompts, optIn: true,
    staged: { stages: STAGES, verify, max_retries: verify ? maxRetries : 0 },
    async predict(task, item) {
      const result = await runStaged(makeModel(item), item, { verify, maxRetries });
      return { raw: JSON.stringify(result.output), tokens: result.tokens, cost_usd: result.cost_usd, staged: result.staged };
    },
  };
}

/** The deterministic staged systems (`--staged-max-retries` sets the verify system's retries). */
export function stagedMockSystems({ maxRetries = DEFAULT_MAX_RETRIES } = {}) {
  const model = ruleStageModel();
  return {
    "c02-staged-rule": stagedSystem({ name: "c02-staged-rule", version: RULE_VERSION, kind: "mock", note: "the Phase 1 rule's answer split into event -> attribute stages; not a model", makeModel: () => model }),
    "c02-staged-verify-rule": stagedSystem({ name: "c02-staged-verify-rule", version: RULE_VERSION, kind: "mock", verify: true, maxRetries, note: "c02-staged-rule with the schema/grounding checks and targeted retries; not a model", makeModel: () => model }),
  };
}
export const STAGED_MOCK_SYSTEMS = Object.keys(stagedMockSystems());

/** `c02-staged-<base>` / `c02-staged-verify-<base>` for every Phase 1 model system (openai, claude-cli, codex-cli, replay-store). */
export const STAGED_PREFIX = /^c02-staged-(?:verify-)?/;
export const STAGED_MODEL_SYSTEMS = BASE_MODEL_SYSTEMS.flatMap(base => [`c02-staged-${base}`, `c02-staged-verify-${base}`]);

/**
 * The staged system `name` on the adapter of `base` (an adapterSystem built by models.mjs `modelSystems`: its kind,
 * descriptor and adapter). A replay system runs without limits, as in models.mjs.
 */
export function stagedModelSystem(name, base, { limits = null, maxRetries = DEFAULT_MAX_RETRIES } = {}) {
  const verify = name.startsWith("c02-staged-verify-");
  const stageLimits = base.kind === "replay" ? null : limits;
  return stagedSystem({ name, version: base.adapter.descriptor.version, kind: base.kind, descriptor: base.adapter.descriptor, verify, maxRetries, prompts: STAGED_PROMPTS,
    note: `event -> attribute stages${verify ? " with verify/retry" : ""} on ${base.note ?? base.name}`, makeModel: () => adapterStageModel(base.adapter, { limits: stageLimits }) });
}
