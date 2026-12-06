// #230 C03 in the IE evaluation: the deterministic diary resolver (src/lp2/diary-resolution.ts) run after the C02
// extractor and scored through the same lossy mapping to lifepilot.eval.ie-output/v2 (c02.mjs toIeOutput) applied to
// `resolvedOutput`: resolved relative dates become inferred values, values needing confirmation become unknown (dropped),
// and derived values (cross-midnight end dates, durations, zoned instants, normalized quantities) never reach the output.
// Per document the resolver's counts go to the prediction line's `c02.c03`. Systems: c03-oracle (gold -> C01 -> C02 ->
// C03), c03-rule (the Phase 1 rule's answer), c02-oracle-masked / c03-oracle-masked (gold with every relative date masked
// to unknown, as the C02 prompt asks a model to answer: through C02 alone, the control, and through C03, which must
// restore them) and, in models.mjs, c03-<model system> on the same adapter calls (and replay store) as c02-<model system>.
// This module imports c02.mjs; c02.mjs imports it only lazily (at predict time) and holds the two C03 version constants
// (re-exported here), so neither module ever runs against the other half-evaluated.
import { importAppTs } from "../ts/import.mjs";
import { C03_RESOLVER_VERSION, C03_VERSION, c02System, diaryGoldOutput, fixedModel, fromIeOutput } from "./c02.mjs";
import { extract as ruleExtract, RULE_VERSION } from "./rule.mjs";

export { C03_RESOLVER_VERSION, C03_VERSION };
export const resolver = () => importAppTs("src/lp2/diary-resolution.ts");

const add = (counts, key, by = 1) => { counts[key] = (counts[key] ?? 0) + by; };

/** The per-document C03 record (under the line's `c02`): attribute statuses, rules, confirmation reasons, derived values and event checks, all counted. */
export function summarizeC03(resolution) {
  const statuses = {}, rules = {}, reasons = {}, derived = {}, checks = {};
  for (const event of resolution.events) {
    for (const attribute of event.attributes) {
      add(statuses, attribute.status);
      if (attribute.rule) add(rules, attribute.rule);
      for (const reason of attribute.reasons) add(reasons, reason);
    }
    for (const value of event.derived) add(derived, value.name);
    for (const check of event.checks) add(checks, check);
  }
  return { version: resolution.resolver_version, statuses, rules, reasons, derived, checks };
}

/**
 * Relative date words of the resolver's lexicon (deictic and anaphoric), as a model following the C02 prompt leaves
 * them: an unknown value with the expression as evidence. A quote matches after the resolver's normalisation (NFKC,
 * trailing particles) with an optional time-of-day suffix (「翌朝の」, 「次の日の」, 「明日の夜」).
 */
export const RELATIVE_DATE_WORDS = new Set([
  "今日", "きょう", "本日", "今朝", "けさ", "今夜", "今晩", "昨日", "きのう", "昨夜", "昨晩", "ゆうべ", "一昨日", "おととい", "おとつい",
  "明日", "あした", "あす", "明朝", "明晩", "明後日", "あさって",
  "翌日", "次の日", "翌朝", "次の朝", "翌晩", "翌々日", "前日", "前の日", "前夜", "当日", "同日", "その日",
]);
export function isRelativeDateQuote(quote) {
  const norm = quote.normalize("NFKC").trim().replace(/[のはにもでへ、,。\s]+$/u, "");
  if (RELATIVE_DATE_WORDS.has(norm)) return true;
  const base = /^(.*?)(?:の?(?:朝|昼|夕方|夕|夜|晩|午前|午後|中))$/u.exec(norm)?.[1];
  return base !== undefined && RELATIVE_DATE_WORDS.has(base);
}

const DATE_ATTRIBUTES = ["local_date", "end_local_date"];
/**
 * A C01 answer with every date attribute whose evidence is only relative words masked to
 * `{certainty: "unknown", value: null, evidence}`. Returns {answer, masked} (the number of masked attributes).
 */
export function maskRelativeDates(c01) {
  let masked = 0;
  const events = c01.events.map(event => ({
    ...event,
    attributes: event.attributes.map(attribute => {
      if (!DATE_ATTRIBUTES.includes(attribute.name) || attribute.certainty === "unknown" || !attribute.evidence.length || !attribute.evidence.every(span => isRelativeDateQuote(span.quote))) return attribute;
      masked++;
      return { name: attribute.name, certainty: "unknown", value: null, evidence: attribute.evidence };
    }),
  }));
  return { answer: { ...c01, events }, masked };
}

const goldAnswer = item => fromIeOutput(item.text, diaryGoldOutput(item.gold));
const maskedGold = item => maskRelativeDates(goldAnswer(item)).answer;

/** Opt-in (`--system c03-oracle,c03-rule,c02-oracle-masked,c03-oracle-masked`): a default eval:ie run is unchanged. */
export const C03_MOCK_SYSTEMS = {
  "c03-oracle": { ...c02System({ name: "c03-oracle", version: "1", kind: "mock", needsGold: true, stage: "c03", note: "gold as a C01 answer through the C02 pipeline, the C03 resolver and the mapping: the resolver must keep every gold value; not a model", makeModel: fixedModel("oracle", goldAnswer) }), optIn: true },
  "c03-rule": { ...c02System({ name: "c03-rule", version: RULE_VERSION, kind: "mock", stage: "c03", note: "the Phase 1 rule baseline's answer as a C01 answer through the C02 pipeline, the C03 resolver and the mapping", makeModel: fixedModel("rule", item => fromIeOutput(item.text, ruleExtract(item.text))) }), optIn: true },
  "c02-oracle-masked": { ...c02System({ name: "c02-oracle-masked", version: "1", kind: "mock", needsGold: true, note: "gold as a C01 answer with relative dates masked to unknown, through C02 only: the control of c03-oracle-masked; not a model", makeModel: fixedModel("oracle-masked", maskedGold) }), optIn: true },
  "c03-oracle-masked": { ...c02System({ name: "c03-oracle-masked", version: "1", kind: "mock", needsGold: true, stage: "c03", note: "gold as a C01 answer with relative dates masked to unknown, through C02 and the C03 resolver, which must restore them; not a model", makeModel: fixedModel("oracle-masked", maskedGold) }), optIn: true },
};
