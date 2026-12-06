// #230 C02 in the IE evaluation: the app's diary extractor (src/lp2/diary-extraction.ts, C01 output) run as an eval:ie
// system and scored by the Phase 1 diary scorer through an explicit, lossy mapping to lifepilot.eval.ie-output/v2.
// What the mapping cannot carry (meals, payments, stock changes, measurements, unsupported events, uncertain events,
// other people's events, conditional/reported/superseded mentions, unknown attributes, attributes outside the Phase 1
// vocabulary, relations other than `uses`) is counted per document in the prediction line's `c02` field, never
// silently lost. Systems: c02-oracle (gold -> C01 answer: the mapping's upper bound, needs gold), c02-rule (the Phase 1
// rule baseline's answer -> C01: the pipeline on a deterministic model), short-text-rule (the app's non-AI short-text
// format, src/features/lp2/ingestion/adapters.ts) and, in models.mjs, c02-<model system> for real or replayed models.
// `stage: "c03"` adds the C03 resolver after the extractor (c03.mjs: its mock systems and the per-document counts).
import { createHash } from "node:crypto";
import { InferenceError, invoke } from "../adapters/contract.mjs";
import { importAppTs } from "../ts/import.mjs";
import { extract as ruleExtract, RULE_VERSION } from "./rule.mjs";

export const C02_VERSION = "1";
/** The prompt version of src/lp2/diary-extraction.ts (a test keeps them equal), part of every C02 system version. */
export const C02_PROMPT_VERSION = "diary-extraction/v2";
/**
 * #230 C03 (re-exported by c03.mjs): the stage version and the resolver version of src/lp2/diary-resolution.ts (a test
 * keeps them equal), part of every C03 system version. Kept here because c03.mjs imports this module.
 */
export const C03_VERSION = "1";
export const C03_RESOLVER_VERSION = "diary-resolution/v1";
const extractor = () => importAppTs("src/lp2/diary-extraction.ts");
const c03 = () => import("./c03.mjs");
const shortText = () => importAppTs("src/features/lp2/ingestion/adapters.ts");

/**
 * Fixed so a run is reproducible. C02 does not use it; C03 anchors relative dates on it only in a document without a
 * written date, where 00:00 local counts as late night (deictic words such as 「昨日」 then need confirmation).
 */
export const EVAL_OBSERVED_AT = "2026-12-03T00:00:00+09:00";
/** A stable UUID-shaped source id for a document (the eval has no stored source). */
export function evalSource(docId) {
  const hex = createHash("sha256").update(`lifepilot.eval.c02:${docId}`).digest("hex");
  return { id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`, revision: "1", observed_at: EVAL_OBSERVED_AT, timezone: "Asia/Tokyo" };
}

const TYPE = { activity: "activity", sleep: "sleep", purchase: "purchase_item" };
const STATUS = { occurred: "actual", planned: "planned", not_occurred: "negated" };
/** The Phase 1 scorer's vocabulary (evaluation/src/lpeval/ie/diary.py ALLOWED). */
export const PHASE1_ATTRIBUTES = {
  activity: ["title", "local_date", "start", "end", "end_local_date", "duration_minutes"],
  sleep: ["local_date", "start", "end", "end_local_date"],
  purchase_item: ["item", "quantity", "unit", "amount", "local_date"],
};
const DROPPED_QUALIFIERS = ["superseded", "conditional", "reported"];
const add = (counts, key, by = 1) => { counts[key] = (counts[key] ?? 0) + by; };

/**
 * C01 output -> ie-output/v2. Returns {output, dropped}: `dropped` counts what was not carried, by reason
 * (`event:<why>`, `attribute:unknown`, `attribute:<type>.<name>`, `relation:<type>`), plus `inferred_values` kept.
 */
export function toIeOutput(c01) {
  const dropped = {};
  const index = new Map(), events = [];
  for (const event of c01.events) {
    const type = TYPE[event.classification.type], status = STATUS[event.factuality];
    const qualifier = event.qualifiers.find(value => DROPPED_QUALIFIERS.includes(value));
    const why = !type ? `type_${event.classification.type}` : event.actor !== "author" ? `actor_${event.actor}` : !status ? `factuality_${event.factuality}` : qualifier ? `qualifier_${qualifier}` : null;
    if (why) { add(dropped, `event:${why}`); continue; }
    const attributes = {}, evidence = {};
    for (const attribute of event.attributes) {
      if (attribute.certainty === "unknown") { add(dropped, "attribute:unknown"); continue; }
      if (!PHASE1_ATTRIBUTES[type].includes(attribute.name)) { add(dropped, `attribute:${type}.${attribute.name}`); continue; }
      if (attribute.certainty === "inferred") add(dropped, "inferred_values");
      attributes[attribute.name] = attribute.value;
      evidence[attribute.name] = attribute.evidence.map(({ start, end }) => ({ start, end }));
    }
    index.set(event.id, events.length);
    events.push({ type, status, attributes, evidence, mentions: event.evidence.map(({ start, end }) => ({ start, end })) });
  }
  const relations = [];
  for (const event of c01.events) {
    for (const relation of event.relations) {
      const head = index.get(event.id), tail = index.get(relation.target_id);
      if (relation.type === "uses" && head !== undefined && tail !== undefined) relations.push({ type: "uses", head, tail });
      else add(dropped, `relation:${relation.type}${head === undefined || tail === undefined ? "_unmapped_event" : ""}`);
    }
  }
  return { output: { events, relations }, dropped };
}

/**
 * ie-output/v2 -> a C01 answer for `text` (what a model following the C02 prompt returns): code point spans with their
 * quotes. Used to put deterministic systems (gold, the Phase 1 rule) through the whole C02 pipeline.
 */
export function fromIeOutput(text, output) {
  const points = Array.from(text);
  const span = ({ start, end }) => ({ start, end, quote: points.slice(start, end).join("") });
  const valid = list => (list ?? []).filter(({ start, end }) => Number.isInteger(start) && Number.isInteger(end) && end > start && end <= points.length).map(span);
  const back = { purchase_item: "purchase", activity: "activity", sleep: "sleep" };
  const factuality = { actual: "occurred", planned: "planned", negated: "not_occurred" };
  const events = output.events.map((event, at) => {
    const own = valid(event.mentions);
    const fromAttributes = Object.values(event.evidence ?? {}).flatMap(valid);
    const evidence = own.length ? own : fromAttributes.length ? [fromAttributes[0]] : [span({ start: 0, end: points.length })];
    return {
      id: `e${at + 1}`, classification: { type: back[event.type] ?? "activity" }, factuality: factuality[event.status] ?? "uncertain", actor: "author", qualifiers: [], evidence,
      attributes: Object.entries(event.attributes ?? {}).filter(([, value]) => value !== null && value !== undefined).map(([name, value]) => {
        const spans = valid(event.evidence?.[name]);
        return { name, certainty: "explicit", value, evidence: spans.length ? spans : evidence };
      }),
      relations: [],
    };
  });
  for (const relation of output.relations ?? []) {
    const head = events[relation.head], tail = events[relation.tail];
    if (head && tail) head.relations.push({ type: relation.type, target_id: tail.id, evidence: head.evidence });
  }
  return { events };
}

/** The C01 model port (`complete`) over a Phase 1 adapter, with the run limits and the item's external-inference permission. */
export function adapterModel(adapter, { limits = null, externalInference, invokeOptions = {}, usage }) {
  return {
    model: adapter.descriptor.model ?? adapter.descriptor.id, model_version: `${adapter.descriptor.id}@${adapter.descriptor.version}`,
    async complete(request, { signal } = {}) {
      limits?.check();
      try {
        const result = await invoke(adapter, { ...request, external_inference: externalInference }, { ...invokeOptions, signal });
        limits?.spend({ cost_usd: result.cost_usd, attempts: result.attempts });
        usage.add(result.tokens, result.cost_usd);
        return { raw: result.raw, tokens: result.tokens };
      } catch (error) {
        if (error instanceof InferenceError) {
          limits?.spend({ cost_usd: error.cost_usd ?? (error.status !== null && error.status !== undefined ? 0 : null), attempts: error.attempts ?? 0 });
          // A loose shape failure still goes to the extractor, which applies the strict contract and reports it.
          if (error.kind === "schema_error" && error.raw !== null) { usage.add(error.tokens ?? null, error.cost_usd ?? null); return { raw: error.raw, tokens: error.tokens ?? null }; }
        }
        throw error;
      }
    },
  };
}

/** Token and cost totals across a document's chunks; null as soon as one call's value is unknown. */
function usageTotals() {
  let tokens = { input: 0, output: 0 }, cost = 0, calls = 0;
  return {
    add(callTokens, callCost) {
      calls++;
      tokens = tokens && callTokens ? { input: tokens.input + callTokens.input, output: tokens.output + callTokens.output } : null;
      cost = cost !== null && callCost !== null && callCost !== undefined ? cost + callCost : null;
    },
    get value() { return { tokens: calls ? tokens : null, cost_usd: calls ? cost : null }; },
  };
}

/** The per-document C02 record on a prediction line. */
function summary(run, dropped) {
  const issues = {};
  for (const issue of run.status === "extracted" ? run.issues : []) add(issues, issue.code);
  return { version: C02_VERSION, status: run.status, chunks: run.chunks.length, events: run.status === "extracted" ? run.extraction.output.events.length : 0, issues, dropped: dropped ?? {}, error: run.status === "failed" ? { kind: run.error.kind, chunk: run.chunk, detail: run.detail } : null };
}

/**
 * An eval:ie diary system running the C02 extractor on `makeModel(item, usage)`. A failed run is the prediction's typed
 * error (scored as a failure, in the denominator); its `c02` record stays on the line. With `stage: "c03"` the extraction
 * goes through the C03 resolver before the mapping (same model calls, so the same replay store), and the resolver's
 * counts go to `c02.c03`.
 */
export function c02System({ name, version, kind, note, needsGold = false, descriptor = null, makeModel, chunkCodePoints, stage = "c02" }) {
  return {
    name, version: `${stage === "c03" ? `c03-${C03_VERSION}+${C03_RESOLVER_VERSION}+` : ""}c02-${C02_VERSION}+${C02_PROMPT_VERSION}+${version}`, kind, tasks: ["diary"], note, needsGold, descriptor,
    async predict(task, item) {
      const { runDiaryExtraction, diaryExtractionPromptVersion } = await extractor();
      const usage = usageTotals();
      const run = await runDiaryExtraction({ source: evalSource(item.doc_id), rawText: item.text ?? "" }, makeModel(item, usage), chunkCodePoints ? { chunkCodePoints } : {});
      if (run.status === "failed") throw Object.assign(new InferenceError(run.error.kind, `${run.error.kind}${run.chunk === null ? "" : ` in chunk ${run.chunk}`}: ${run.detail}`), { c02: summary(run), ...usage.value });
      if (stage !== "c03") {
        const { output, dropped } = toIeOutput(run.extraction.output);
        return { raw: JSON.stringify(output), ...usage.value, c02: { ...summary(run, dropped), prompt_version: diaryExtractionPromptVersion } };
      }
      const { resolver, summarizeC03 } = await c03();
      const { resolveDiaryExtraction, resolvedOutput } = await resolver();
      let resolution;
      // A resolver failure (it rejects an extraction its own validation refuses) keeps the C02 record and the usage.
      try { resolution = resolveDiaryExtraction(run.extraction, item.text ?? ""); } catch (error) { throw Object.assign(error, { kind: "resolver_error", c02: { ...summary(run), prompt_version: diaryExtractionPromptVersion }, ...usage.value }); }
      const { output, dropped } = toIeOutput(resolvedOutput(resolution));
      return { raw: JSON.stringify(output), ...usage.value, c02: { ...summary(run, dropped), prompt_version: diaryExtractionPromptVersion, c03: summarizeC03(resolution) } };
    },
  };
}

/** The diary gold as ie-output/v2 (as systems.mjs goldOutput, kept here so this module does not import systems.mjs). */
export function diaryGoldOutput(doc) {
  const index = id => doc.events.findIndex(event => event.event_id === id);
  return { events: doc.events.map(({ type, status, attributes, evidence, mentions }) => ({ type, status, attributes, evidence, mentions })), relations: (doc.relations ?? []).map(({ type, head, tail }) => ({ type, head: index(head), tail: index(tail) })) };
}

/** A deterministic C01 "model" answering `answer(item)` (nothing is sent). */
export const fixedModel = (id, answer) => (item, usage) => ({ model: id, model_version: "1", async complete() { usage.add(null, null); return { raw: JSON.stringify(answer(item)), tokens: null }; } });

/** Opt-in (`--system c02-oracle,c02-rule,short-text-rule`): a default eval:ie run is unchanged. */
export const C02_MOCK_SYSTEMS = {
  "c02-oracle": { ...c02System({ name: "c02-oracle", version: "1", kind: "mock", needsGold: true, note: "gold re-expressed as a C01 answer and run through the C02 pipeline and mapping: the mapping's upper bound; not a model", makeModel: fixedModel("oracle", item => fromIeOutput(item.text, diaryGoldOutput(item.gold))) }), optIn: true },
  "c02-rule": { ...c02System({ name: "c02-rule", version: RULE_VERSION, kind: "mock", note: "the Phase 1 rule baseline's answer as a C01 answer through the C02 pipeline and mapping", makeModel: fixedModel("rule", item => fromIeOutput(item.text, ruleExtract(item.text))) }), optIn: true },
};

/**
 * The app's non-AI fallback for short text (`shortTextCandidate`: "<name> <yen>円 [<quantity><unit>]") on the whole
 * document, mapped to one purchase item. It is not a diary extractor; it shows what the fallback recovers from diaries.
 */
export const shortTextRule = {
  name: "short-text-rule", version: "1", kind: "mock", tasks: ["diary"], optIn: true, note: "src/features/lp2/ingestion/adapters.ts shortTextCandidate on the whole text (the app's non-AI fallback)",
  async predict(task, item) {
    const { shortTextCandidate } = await shortText();
    const text = item.text ?? "", candidate = shortTextCandidate(text, null);
    if (!candidate) return JSON.stringify({ events: [] });
    const line = candidate.content.lines[0], points = Array.from(text);
    const find = quote => { const at = text.indexOf(quote); if (at < 0) return []; const start = Array.from(text.slice(0, at)).length; return [{ start, end: Math.min(points.length, start + Array.from(quote).length) }]; };
    const attributes = { item: line.name, amount: line.amount, ...(line.quantity !== null ? { quantity: line.quantity, unit: line.unit } : {}) };
    const evidence = { item: find(line.name), amount: find(`${line.amount}円`), ...(line.quantity !== null ? { quantity: find(String(line.quantity)), unit: find(line.unit) } : {}) };
    return JSON.stringify({ events: [{ type: "purchase_item", status: "actual", attributes, evidence, mentions: find(line.name) }], relations: [] });
  },
};
