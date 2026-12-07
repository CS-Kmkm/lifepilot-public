import { z } from "zod";
import { canonicalTimezone, zoneNamePattern } from "../lp2/time";

export const diaryExtractionVersion = "lifepilot.diary-extraction/v1";

const label = z.string().min(1).max(500);
const version = z.string().min(1).max(200);
const localId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const offset = z.number().int().min(0).max(200_000);
const span = z.strictObject({ start: offset, end: offset, quote: z.string().min(1).max(200_000) });
const evidence = z.array(span).max(20);
const requiredEvidence = evidence.min(1);

export const diarySource = z.strictObject({
  id: z.uuid(),
  revision: version,
  observed_at: z.iso.datetime({ offset: true }),
  timezone: z.string().regex(new RegExp(zoneNamePattern)).refine(value => {
    try { canonicalTimezone(value); return true; } catch { return false; }
  }, "Expected an IANA time zone"),
});

const attributeName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const value = z.union([label, z.number(), z.boolean()]);
const attribute = z.discriminatedUnion("certainty", [
  z.strictObject({ name: attributeName, certainty: z.literal("explicit"), value, evidence: requiredEvidence }),
  z.strictObject({ name: attributeName, certainty: z.literal("inferred"), value, evidence: requiredEvidence }),
  z.strictObject({ name: attributeName, certainty: z.literal("unknown"), value: z.null(), evidence }),
]);

const relation = z.strictObject({
  // Edges run from the containing event to the target: use -> purchase,
  // actual -> plan, replacement -> superseded mention, payment or stock change -> purchase.
  type: z.enum(["uses", "fulfills", "corrects", "paid_for", "stock_from"]),
  target_id: localId,
  evidence: requiredEvidence,
});

const event = z.strictObject({
  id: localId,
  classification: z.discriminatedUnion("type", [
    z.strictObject({ type: z.enum(["activity", "meal", "purchase", "payment", "stock_change", "sleep", "measurement"]) }),
    z.strictObject({ type: z.literal("unsupported"), label, reason: label }),
  ]),
  factuality: z.enum(["occurred", "planned", "not_occurred", "uncertain"]),
  actor: z.enum(["author", "other", "unknown"]),
  qualifiers: z.array(z.enum(["conditional", "reported", "corrected", "superseded"])).max(4),
  evidence: requiredEvidence,
  attributes: z.array(attribute).max(50),
  relations: z.array(relation).max(50),
});

/** Structured model output. IDs are local to this response. The caller supplies all source and version metadata. */
export const diaryExtractionOutput = z.strictObject({ events: z.array(event).max(1_000) });

const diaryExtraction = z.strictObject({
  schema: z.literal(diaryExtractionVersion),
  source: diarySource,
  inference: z.strictObject({ model: label, model_version: version, prompt_version: version }),
  output: diaryExtractionOutput,
});
export type DiaryExtraction = z.infer<typeof diaryExtraction>;
/** The issue message of an event that names one qualifier more than once. */
export const duplicateQualifierMessage = "Duplicate qualifier";

/** Attach trusted source and inference metadata to untrusted model output and validate its references.
 * The caller must read the metadata and raw text from the same stored source revision.
 * Offsets are half-open Unicode code point positions, as in the Phase 1 Python scorer.
 * Exact quotes establish location. They cannot establish that the model interpreted a quote correctly.
 */
export function validateDiaryExtraction(
  output: unknown,
  { source, rawText }: { source: DiaryExtraction["source"]; rawText: string },
  inference: DiaryExtraction["inference"],
) {
  const codeUnits = [0];
  let position = 0;
  for (const character of rawText) {
    position += character.length;
    codeUnits.push(position);
  }
  return diaryExtraction.superRefine(({ output }, ctx) => {
    const issue = (path: PropertyKey[], message: string) => ctx.addIssue({ code: "custom", path: ["output", "events", ...path], message });
    const checkSpans = (spans: z.infer<typeof evidence>, path: PropertyKey[]) => {
      spans.forEach(({ start, end, quote }, index) => {
        if (end <= start || end >= codeUnits.length || rawText.slice(codeUnits[start], codeUnits[end]) !== quote) {
          issue([...path, index], "Evidence must match an exact span of the source");
        }
      });
    };
    const byId = new Map<string, z.infer<typeof event>>();
    const superseded = new Set<string>();
    output.events.forEach((item, index) => {
      if (byId.has(item.id)) issue([index, "id"], "Duplicate event ID");
      byId.set(item.id, item);
    });
    output.events.forEach((item, index) => {
      // Checked here rather than in the output schema, so the JSON Schema sent to the model stays unchanged.
      if (new Set(item.qualifiers).size !== item.qualifiers.length) issue([index, "qualifiers"], duplicateQualifierMessage);
      checkSpans(item.evidence, [index, "evidence"]);
      const names = new Set<string>();
      item.attributes.forEach(({ name, evidence }, attributeIndex) => {
        if (names.has(name)) issue([index, "attributes", attributeIndex, "name"], "Duplicate attribute");
        names.add(name);
        checkSpans(evidence, [index, "attributes", attributeIndex, "evidence"]);
      });
      const seenRelations = new Set<string>();
      let corrects = false;
      item.relations.forEach(({ type, target_id, evidence }, relationIndex) => {
        const path = [index, "relations", relationIndex];
        const target = byId.get(target_id);
        if (!target || target_id === item.id) issue([...path, "target_id"], "Relation must name another event in this source");
        else if (!compatibleRelation(type, item, target)) issue([...path, "type"], "Relation does not match the events it connects");
        else if (type === "corrects") { corrects = true; superseded.add(target_id); }
        const key = `${type}:${target_id}`;
        if (seenRelations.has(key)) issue(path, "Duplicate relation");
        seenRelations.add(key);
        checkSpans(evidence, [...path, "evidence"]);
      });
      if (item.qualifiers.includes("corrected") && !corrects) issue([index, "qualifiers"], "A correction must identify the earlier event");
    });
    output.events.forEach((item, index) => {
      if (item.qualifiers.includes("superseded") && !superseded.has(item.id)) issue([index, "qualifiers"], "A superseded event needs a replacement");
    });
  }).safeParse({ schema: diaryExtractionVersion, source, inference, output });
}

type Event = z.infer<typeof event>;
/** The same kind of event; two unsupported events are the same kind only under the same label. */
function sameClassification(event: Event, target: Event): boolean {
  const [a, b] = [event.classification, target.classification];
  if (a.type === "unsupported" || b.type === "unsupported") return a.type === "unsupported" && b.type === "unsupported" && a.label === b.label;
  return a.type === b.type;
}
function compatibleRelation(type: z.infer<typeof relation>["type"], event: Event, target: Event): boolean {
  switch (type) {
    case "uses": return ["activity", "meal"].includes(event.classification.type) && target.classification.type === "purchase";
    case "paid_for": return event.classification.type === "payment" && target.classification.type === "purchase";
    case "stock_from": return event.classification.type === "stock_change" && target.classification.type === "purchase";
    case "fulfills": return sameClassification(event, target) && event.factuality === "occurred" && target.factuality === "planned";
    case "corrects": return event.qualifiers.includes("corrected") && !event.qualifiers.includes("superseded") && target.qualifiers.includes("superseded");
  }
}
