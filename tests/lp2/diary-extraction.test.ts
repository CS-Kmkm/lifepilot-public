import { describe, expect, it } from "vitest";
import { z } from "zod";
import { diaryExtractionOutput, diaryExtractionVersion, duplicateQualifierMessage, validateDiaryExtraction, type DiaryExtraction } from "../../src/contracts/lp2-diary-extraction";

const raw = "🧹 掃除した。牛乳を買って飲んだ。走らなかった。";
const span = (quote: string) => {
  const start = Array.from(raw.slice(0, raw.indexOf(quote))).length;
  return { start, end: start + Array.from(quote).length, quote };
};
const fixture = (): DiaryExtraction => ({
  schema: diaryExtractionVersion,
  source: { id: "d4ea3854-798f-42a9-8c02-459e0909d6ee", revision: "2", observed_at: "2026-11-26T08:00:00+09:00", timezone: "Asia/Tokyo" },
  inference: { model: "fixture", model_version: "1", prompt_version: "diary/1" },
  output: {
    events: [
      { id: "a", classification: { type: "activity" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [span("掃除した")], attributes: [{ name: "title", certainty: "explicit", value: "掃除", evidence: [span("掃除")] }], relations: [] },
      { id: "b", classification: { type: "purchase" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [span("牛乳を買って")], attributes: [{ name: "amount", certainty: "unknown", value: null, evidence: [] }], relations: [] },
      { id: "c", classification: { type: "meal" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [span("飲んだ")], attributes: [], relations: [{ type: "uses", target_id: "b", evidence: [span("牛乳を買って飲んだ")] }] },
      { id: "d", classification: { type: "activity" }, factuality: "not_occurred", actor: "author", qualifiers: [],
        evidence: [span("走らなかった。")], attributes: [], relations: [] },
    ],
  },
});

const validate = ({ source, output, inference }: DiaryExtraction, rawText = raw) => validateDiaryExtraction(output, { source, rawText }, inference);

describe("diary extraction contract", () => {
  it("keeps multiple related events and factuality with Unicode code point spans", () => {
    const result = fixture();
    expect(result.output.events[0].evidence[0].start).toBe(2);
    expect(validate(result)).toMatchObject({ success: true, data: result });
    expect(z.toJSONSchema(diaryExtractionOutput)).toMatchObject({
      type: "object", required: ["events"], additionalProperties: false,
    });
  });

  it("rejects forged or out-of-range evidence, repeated IDs and attributes, and dangling or self relations", () => {
    const result = fixture();
    const [activity, purchase, meal] = result.output.events;
    activity.evidence[0].quote = "掃除しない";
    activity.attributes.push(activity.attributes[0]);
    purchase.id = activity.id;
    meal.relations.push({ type: "uses", target_id: meal.id, evidence: [{ start: 0, end: 200_000, quote: raw }] });
    const parsed = validate(result);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.map(issue => issue.path.slice(2).join("."))).toEqual([
      "1.id", "0.evidence.0", "0.attributes.1.name", "2.relations.0.target_id", "2.relations.1.target_id", "2.relations.1.evidence.0",
    ]);
  });

  it("requires evidence for known values and rejects source authority fields in an adapter result", () => {
    const result = fixture();
    const { source, output, inference } = result;
    expect(validateDiaryExtraction({ ...output, source }, { source, rawText: raw }, inference).success).toBe(false);
    const event = output.events[0];
    const attributes = [{ name: "minutes", certainty: "inferred", value: 30, evidence: [] }];
    expect(diaryExtractionOutput.safeParse({ events: [{ ...event, attributes }] }).success).toBe(false);
    result.source.timezone = "Invalid/Zone";
    expect(validate(result).success).toBe(false);
  });

  it("rejects UTF-16 positions after a supplementary code point", () => {
    const result = fixture();
    const evidence = result.output.events[0].evidence[0];
    evidence.start += 1;
    evidence.end += 1;
    expect(validate(result).success).toBe(false);
  });

  it("rejects an end just beyond the source even when the rest of the quote matches", () => {
    const result = fixture();
    result.output.events[3].evidence[0].end += 1;
    expect(validate(result).success).toBe(false);
  });

  it("accepts a span that is exactly one supplementary code point and rejects an empty span", () => {
    const result = fixture();
    result.output.events[0].evidence.push({ start: 0, end: 1, quote: "🧹" });
    expect(validate(result).success).toBe(true);
    result.output.events[0].evidence[1] = { start: 1, end: 1, quote: "" };
    expect(validate(result).success).toBe(false);
  });

  it("links a planned and an actual unsupported event only under the same label", () => {
    const result = fixture();
    const [planned, done] = [result.output.events[0], result.output.events[3]];
    planned.factuality = "planned";
    done.factuality = "occurred";
    planned.classification = { type: "unsupported", label: "掃除", reason: "no domain" };
    done.classification = { type: "unsupported", label: "掃除", reason: "no domain" };
    done.relations = [{ type: "fulfills", target_id: planned.id, evidence: [span("走らなかった。")] }];
    expect(validate(result).success).toBe(true);
    done.classification = { type: "unsupported", label: "ランニング", reason: "no domain" };
    expect(validate(result).success).toBe(false);
  });

  it("requires an evidenced correction before treating a mention as superseded", () => {
    const result = fixture();
    const [earlier, , , replacement] = result.output.events;
    earlier.qualifiers = ["superseded"];
    replacement.qualifiers = ["corrected"];
    expect(validate(result).success).toBe(false);
    replacement.relations = [{ type: "corrects", target_id: earlier.id, evidence: replacement.evidence }];
    expect(validate(result).success).toBe(true);
  });

  it("rejects an event that names one qualifier twice", () => {
    const result = fixture();
    result.output.events[0].qualifiers = ["conditional", "conditional"];
    const parsed = validate(result);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.map(issue => [issue.path, issue.message])).toEqual([[["output", "events", 0, "qualifiers"], duplicateQualifierMessage]]);
    result.output.events[0].qualifiers = ["conditional", "reported"];
    expect(validate(result).success).toBe(true);
  });

  it("does not confuse links to payments with links to purchases", () => {
    const result = fixture();
    const [, purchase, meal] = result.output.events;
    purchase.classification.type = "payment";
    meal.relations.push(meal.relations[0]);
    const parsed = validate(result);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.map(issue => issue.message)).toEqual([
      "Relation does not match the events it connects",
      "Relation does not match the events it connects",
      "Duplicate relation",
    ]);
  });
});
