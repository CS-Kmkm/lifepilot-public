import { afterEach, describe, expect, it, vi } from "vitest";
import {
  diaryExtractionOutput,
  diaryExtractionVersion,
  validateDiaryExtraction,
  type DiaryExtraction,
} from "../../src/contracts/lp2-diary-extraction";
import {
  diaryResolutionVersion,
  diaryResolverVersion,
  parseJaNumber,
  resolveDiaryExtraction,
  resolvedOutput,
  type DiaryResolution,
} from "../../src/lp2/diary-resolution";
import { localWallMinutes } from "../../src/lp2/time";

type EventInput = DiaryExtraction["output"]["events"][number];
type AttributeInput = EventInput["attributes"][number];

const DEFAULT_SOURCE: DiaryExtraction["source"] = {
  id: "d4ea3854-798f-42a9-8c02-459e0909d6ee",
  revision: "1",
  observed_at: "2026-12-03T10:00:00+09:00",
  timezone: "Asia/Tokyo",
};
const DEFAULT_INFERENCE: DiaryExtraction["inference"] = {
  model: "fixture",
  model_version: "1",
  prompt_version: "diary-extraction/v2",
};

function spanOf(rawText: string, quote: string, occurrence = 0) {
  let index = -1;
  for (let i = 0; i <= occurrence; i++) {
    index = rawText.indexOf(quote, index + 1);
    if (index === -1) throw new Error(`Quote ${JSON.stringify(quote)} not found in ${JSON.stringify(rawText)}`);
  }
  const start = Array.from(rawText.slice(0, index)).length;
  return { start, end: start + Array.from(quote).length, quote };
}

function makeExtraction(
  rawText: string,
  events: EventInput[],
  sourceOverrides: Partial<DiaryExtraction["source"]> = {},
): DiaryExtraction {
  return {
    schema: diaryExtractionVersion,
    source: { ...DEFAULT_SOURCE, ...sourceOverrides },
    inference: DEFAULT_INFERENCE,
    output: { events },
  };
}

function activityEvent(
  rawText: string,
  evidenceQuote: string,
  attributes: AttributeInput[],
  id = "e1",
  factuality: EventInput["factuality"] = "occurred",
): EventInput {
  return {
    id,
    classification: { type: "activity" },
    factuality,
    actor: "author",
    qualifiers: [],
    evidence: [spanOf(rawText, evidenceQuote)],
    attributes,
    relations: [],
  };
}

function assertInvariants(resolution: DiaryResolution, rawText: string) {
  expect(resolution.schema).toBe(diaryResolutionVersion);
  expect(resolution.resolver_version).toBe(diaryResolverVersion);
  expect(resolution.events.length).toBe(resolution.extraction.output.events.length);

  for (let i = 0; i < resolution.events.length; i++) {
    const orig = resolution.extraction.output.events[i];
    const res = resolution.events[i];
    expect(res.event_id).toBe(orig.id);
    expect(res.attributes.length).toBe(orig.attributes.length);

    for (let j = 0; j < res.attributes.length; j++) {
      const a = res.attributes[j];
      expect(a.attribute_index).toBe(j);
      expect(a.name).toBe(orig.attributes[j].name);
      expect(a.evidence).toEqual(orig.attributes[j].evidence);

      if (a.status === "needs_confirmation") {
        expect(a.value).toBeNull();
        expect(a.reasons.length).toBeGreaterThanOrEqual(1);
      } else if (a.status === "withheld_derived") {
        expect(a.value).toBeNull();
        expect(a.reasons).toEqual([]);
      } else {
        expect(a.value).not.toBeNull();
        expect(a.reasons).toEqual([]);
      }
    }

    const expectedNeeds = res.attributes.some(a => a.status === "needs_confirmation") || res.checks.length > 0;
    expect(res.needs_confirmation).toBe(expectedNeeds);
  }

  const out = resolvedOutput(resolution);
  expect(diaryExtractionOutput.safeParse(out).success).toBe(true);
  const validated = validateDiaryExtraction(out, { source: resolution.extraction.source, rawText }, resolution.extraction.inference);
  expect(validated.success).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("parseJaNumber & localWallMinutes helpers", () => {
  it("parses Arabic, comma-separated, kanji, and mixed Japanese numbers and rejects malformed forms", () => {
    expect(parseJaNumber("450")).toBe(450);
    expect(parseJaNumber("１，２８０")).toBe(1280);
    expect(parseJaNumber("1.5")).toBe(1.5);
    expect(parseJaNumber("二")).toBe(2);
    expect(parseJaNumber("十")).toBe(10);
    expect(parseJaNumber("二十三")).toBe(23);
    expect(parseJaNumber("千")).toBe(1000);
    expect(parseJaNumber("1万2千")).toBe(12000);
    expect(parseJaNumber("1.5万")).toBe(15000);
    expect(parseJaNumber("一万二千三百四十五")).toBe(12345);
    expect(parseJaNumber("〇")).toBe(0);
    expect(parseJaNumber("二三")).toBeNull();
    expect(parseJaNumber("百千")).toBeNull();
    expect(parseJaNumber("1,2")).toBeNull();
    expect(parseJaNumber("万")).toBeNull();
    expect(parseJaNumber("")).toBeNull();
  });

  it("localWallMinutes handles normal, spring-forward nonexistent, and fall-back ambiguous times", () => {
    expect(localWallMinutes("2026-05-03", "09:00", "Asia/Tokyo")).toHaveLength(1);
    expect(localWallMinutes("2026-03-08", "02:30", "America/New_York")).toEqual([]);
    expect(localWallMinutes("2026-11-01", "01:30", "America/New_York")).toHaveLength(2);
    const [first, second] = localWallMinutes("2026-11-01", "01:30", "America/New_York");
    expect(second - first).toBe(60);
  });
});

describe("1. Non-destructive & deterministic guarantees", () => {
  it("never mutates input extraction and produces byte-identical results regardless of system clock", () => {
    const raw = "🧹 2101年5月3日\n明日9時から散歩の予定。";
    const extraction = makeExtraction(raw, [
      activityEvent(raw, "散歩", [
        { name: "title", certainty: "explicit", value: "散歩", evidence: [spanOf(raw, "散歩")] },
        { name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "明日")] },
        { name: "start", certainty: "explicit", value: "09:00", evidence: [spanOf(raw, "9時")] },
      ], "e1", "planned"),
    ]);
    const snapshot = structuredClone(extraction);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const run1 = resolveDiaryExtraction(extraction, raw);

    vi.setSystemTime(new Date("2035-08-19T12:34:56Z"));
    const run2 = resolveDiaryExtraction(extraction, raw);

    expect(extraction).toEqual(snapshot);
    expect(run1).toEqual(run2);
    expect(run1.written_dates[0].evidence.start).toBe(2); // code point offset after 🧹 + space
    assertInvariants(run1, raw);
  });
});

describe("2. Date anchors (written headers, weekday mismatch, observed fallback, late-night)", () => {
  it("recognizes all three synthetic header formats and selects the nearest preceding date", () => {
    const raw = "2101年5月3日\n明日散歩。\n2101/5/10\n明日掃除。\n2101年5月17日（火）\n明日読書。";
    // Note: 2101-05-17 is Tuesday (火) — verify via Date.UTC
    const extraction = makeExtraction(raw, [
      activityEvent(raw, "散歩", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "明日", 0)] }], "e1", "planned"),
      activityEvent(raw, "掃除", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "明日", 1)] }], "e2", "planned"),
      activityEvent(raw, "読書", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "明日", 2)] }], "e3", "planned"),
    ]);

    const res = resolveDiaryExtraction(extraction, raw);
    expect(res.written_dates.map(w => w.date)).toEqual(["2101-05-03", "2101-05-10", "2101-05-17"]);
    expect(res.written_dates.every(w => !w.weekday_mismatch)).toBe(true);
    expect(res.events.map(e => e.attributes[0].value)).toEqual(["2101-05-04", "2101-05-11", "2101-05-18"]);
    assertInvariants(res, raw);
  });

  it("flags weekday mismatch and refuses to anchor relative dates on it", () => {
    // 2026-05-03 is Sunday (日), not Monday (月)
    const raw = "2026年5月3日（月）\n明日会議の予定。";
    const extraction = makeExtraction(raw, [
      activityEvent(raw, "会議", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "明日")] }], "e1", "planned"),
    ]);

    const res = resolveDiaryExtraction(extraction, raw);
    expect(res.written_dates).toHaveLength(1);
    expect(res.written_dates[0].weekday_mismatch).toBe(true);
    expect(res.written_dates[0].date).toBeNull();
    expect(res.events[0].anchor).toBeNull();
    expect(res.events[0].attributes[0]).toMatchObject({
      status: "needs_confirmation",
      value: null,
      reasons: ["anchor_weekday_mismatch"],
    });
    assertInvariants(res, raw);
  });

  it("falls back to observed_at in source timezone (Tokyo next-day UTC, New York prev-day UTC) and enforces 04:00 late-night cutoff", () => {
    const raw = "昨日ジョギングをした。";
    const makeEv = () => [activityEvent(raw, "ジョギング", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "昨日")] }])];

    // 2026-12-03T15:30:00Z = 2026-12-04 00:30+09:00 in Asia/Tokyo (next day, AND late-night < 04:00!)
    const tokyoLate = resolveDiaryExtraction(
      makeExtraction(raw, makeEv(), { observed_at: "2026-12-03T15:30:00Z", timezone: "Asia/Tokyo" }),
      raw,
    );
    expect(tokyoLate.events[0].anchor).toEqual({ date: "2026-12-04", kind: "observed", evidence: [] });
    expect(tokyoLate.events[0].attributes[0]).toMatchObject({
      status: "needs_confirmation",
      value: null,
      reasons: ["late_night_observation"],
    });

    // 2026-12-03T19:00:00Z = 2026-12-04 04:00+09:00 in Asia/Tokyo (at 04:00 cutoff -> allowed!)
    const tokyoMorning = resolveDiaryExtraction(
      makeExtraction(raw, makeEv(), { observed_at: "2026-12-03T19:00:00Z", timezone: "Asia/Tokyo" }),
      raw,
    );
    expect(tokyoMorning.events[0].anchor?.date).toBe("2026-12-04");
    expect(tokyoMorning.events[0].attributes[0]).toMatchObject({
      status: "resolved",
      value: "2026-12-03",
      rule: "relative_deictic:-1",
    });

    // Explicit 01:30+09:00 -> late_night_observation
    const late0130 = resolveDiaryExtraction(
      makeExtraction(raw, makeEv(), { observed_at: "2026-12-04T01:30:00+09:00", timezone: "Asia/Tokyo" }),
      raw,
    );
    expect(late0130.events[0].attributes[0]).toMatchObject({
      status: "needs_confirmation",
      value: null,
      reasons: ["late_night_observation"],
    });

    // America/New_York: 2026-12-04T02:00:00Z = 2026-12-03 21:00-05:00 (previous day, not late night)
    const nyEvening = resolveDiaryExtraction(
      makeExtraction(raw, makeEv(), { observed_at: "2026-12-04T02:00:00Z", timezone: "America/New_York" }),
      raw,
    );
    expect(nyEvening.events[0].anchor?.date).toBe("2026-12-03");
    expect(nyEvening.events[0].attributes[0]).toMatchObject({
      status: "resolved",
      value: "2026-12-02",
    });

    assertInvariants(tokyoLate, raw);
    assertInvariants(tokyoMorning, raw);
    assertInvariants(nyEvening, raw);
  });
});

describe("3. Relative dates, anaphoric chaining, ambiguity, and conflicts", () => {
  it("resolves deictic and relative-days lexicon accurately", () => {
    const raw = "2026年5月10日\n明日A。あしたB。翌日C。昨日D。おとといE。3日前F。明日の朝G。";
    const cases: [string, string, string, string][] = [
      ["A", "明日", "2026-05-11", "relative_deictic:+1"],
      ["B", "あした", "2026-05-11", "relative_deictic:+1"],
      ["C", "翌日", "2026-05-11", "relative_anaphoric:+1"],
      ["D", "昨日", "2026-05-09", "relative_deictic:-1"],
      ["E", "おととい", "2026-05-08", "relative_deictic:-2"],
      ["F", "3日前", "2026-05-07", "relative_days:-3"],
      ["G", "明日の朝", "2026-05-11", "relative_deictic:+1"],
    ];
    const events = cases.map(([ev, quote], idx) =>
      activityEvent(raw, ev, [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, quote)] }], `e${idx + 1}`),
    );
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    cases.forEach(([, , expectedDate, expectedRule], idx) => {
      expect(res.events[idx].attributes[0]).toMatchObject({
        status: "resolved",
        value: expectedDate,
        rule: expectedRule,
      });
    });
    assertInvariants(res, raw);
  });

  it("resolves anaphoric end_local_date (翌朝/翌朝の/次の日の) against event local_date including one resolved from 昨夜", () => {
    const raw = "2026年5月10日\n昨夜23時に寝て、翌朝6時に起きた。23:00に寝て翌朝の6:30に起きた。23時に寝て次の日の7時に起きた。";
    const events: EventInput[] = [
      {
        id: "e1", classification: { type: "sleep" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "昨夜23時に寝て、翌朝6時に起きた")],
        attributes: [
          { name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "昨夜")] },
          { name: "start", certainty: "explicit", value: "23:00", evidence: [spanOf(raw, "23時")] },
          { name: "end", certainty: "explicit", value: "06:00", evidence: [spanOf(raw, "6時")] },
          { name: "end_local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "翌朝")] },
        ],
        relations: [],
      },
      {
        id: "e2", classification: { type: "sleep" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "23:00に寝て翌朝の6:30に起きた")],
        attributes: [
          { name: "local_date", certainty: "explicit", value: "2026-05-10", evidence: [spanOf(raw, "2026年5月10日")] },
          { name: "end_local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "翌朝の")] },
        ],
        relations: [],
      },
      {
        id: "e3", classification: { type: "sleep" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "23時に寝て次の日の7時に起きた")],
        attributes: [
          { name: "local_date", certainty: "explicit", value: "2026-05-10", evidence: [spanOf(raw, "2026年5月10日")] },
          { name: "end_local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "次の日の")] },
        ],
        relations: [],
      },
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    // e1: 昨夜 -> 2026-05-09, 翌朝 -> 2026-05-10!
    expect(res.events[0].attributes[0]).toMatchObject({ status: "resolved", value: "2026-05-09" });
    expect(res.events[0].attributes[3]).toMatchObject({ status: "resolved", value: "2026-05-10", rule: "relative_anaphoric:+1" });
    // e2: 翌朝の -> 2026-05-11
    expect(res.events[1].attributes[1]).toMatchObject({ status: "resolved", value: "2026-05-11", rule: "relative_anaphoric:+1" });
    // e3: 次の日の -> 2026-05-11
    expect(res.events[2].attributes[1]).toMatchObject({ status: "resolved", value: "2026-05-11", rule: "relative_anaphoric:+1" });
    assertInvariants(res, raw);
  });

  it("keeps ambiguous relatives, weekdays, yearless dates, conflicting spans, no_anchor, depends_on_unresolved, and out_of_range as needs_confirmation", () => {
    const raw = "2026年5月10日\n来週A。週末B。月曜C。5月3日D。昨日と明日E。";
    const events: EventInput[] = [
      activityEvent(raw, "A", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "来週")] }], "e1"),
      activityEvent(raw, "B", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "週末")] }], "e2"),
      activityEvent(raw, "C", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "月曜")] }], "e3"),
      activityEvent(raw, "D", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "5月3日")] }], "e4"),
      activityEvent(raw, "E", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "昨日"), spanOf(raw, "明日")] }], "e5"),
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    expect(res.events[0].attributes[0].reasons).toEqual(["ambiguous_relative"]);
    expect(res.events[1].attributes[0].reasons).toEqual(["ambiguous_relative"]);
    expect(res.events[2].attributes[0].reasons).toEqual(["ambiguous_relative"]);
    expect(res.events[3].attributes[0].reasons).toEqual(["yearless_date"]);
    expect(res.events[4].attributes[0].reasons).toEqual(["conflicting_evidence"]);
    assertInvariants(res, raw);

    // no_anchor when multiple written dates follow the event
    const rawNoAnchor = "明日A。\n2026年5月10日\n2026年5月11日";
    const resNoAnchor = resolveDiaryExtraction(
      makeExtraction(rawNoAnchor, [activityEvent(rawNoAnchor, "A", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(rawNoAnchor, "明日")] }])]),
      rawNoAnchor,
    );
    expect(resNoAnchor.events[0].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["no_anchor"] });
    assertInvariants(resNoAnchor, rawNoAnchor);

    // depends_on_unresolved when end_local_date anchors on unresolved local_date
    const rawDep = "2026年5月10日\n来週に寝て翌朝起きた。";
    const resDep = resolveDiaryExtraction(
      makeExtraction(rawDep, [{
        id: "e1", classification: { type: "sleep" }, factuality: "planned", actor: "author", qualifiers: [],
        evidence: [spanOf(rawDep, "来週に寝て翌朝起きた")],
        attributes: [
          { name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(rawDep, "来週")] },
          { name: "end_local_date", certainty: "unknown", value: null, evidence: [spanOf(rawDep, "翌朝")] },
        ],
        relations: [],
      }]),
      rawDep,
    );
    expect(resDep.events[0].attributes[1]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["depends_on_unresolved"] });
    assertInvariants(resDep, rawDep);

    // out_of_range: 2199-12-31 + 明日 -> 2200-01-01
    const rawOor = "2199年12月31日\n明日A。";
    const resOor = resolveDiaryExtraction(
      makeExtraction(rawOor, [activityEvent(rawOor, "A", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(rawOor, "明日")] }])]),
      rawOor,
    );
    expect(resOor.events[0].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["out_of_range"] });
    assertInvariants(resOor, rawOor);
  });

  it("verifies explicit relative dates when matching and flags conflict_with_evidence when disagreeing", () => {
    const raw = "2026年5月10日\n明日A。明日B。";
    const events = [
      activityEvent(raw, "A", [{ name: "local_date", certainty: "explicit", value: "2026-05-11", evidence: [spanOf(raw, "明日", 0)] }], "e1"),
      activityEvent(raw, "B", [{ name: "local_date", certainty: "explicit", value: "2026-05-12", evidence: [spanOf(raw, "明日", 1)] }], "e2"),
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    expect(res.events[0].attributes[0]).toMatchObject({ status: "verified", value: "2026-05-11", rule: "relative_deictic:+1" });
    expect(res.events[1].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["conflict_with_evidence"] });
    assertInvariants(res, raw);
  });
});

describe("4. Times (AM/PM, bare 1-11h, approximate, vague, shared interval quote)", () => {
  it("verifies 午後0時00分, 午前0時, bare 3時 (both 03:00 and 15:00), shared 9:00〜10:00, and flags 10時頃 and 夕方", () => {
    const raw = "午後0時00分A。午前0時B。3時C。10時頃D。夕方E。9:00〜10:00F。";
    const events: EventInput[] = [
      activityEvent(raw, "A", [{ name: "start", certainty: "explicit", value: "12:00", evidence: [spanOf(raw, "午後0時00分")] }], "e1"),
      activityEvent(raw, "B", [{ name: "start", certainty: "explicit", value: "00:00", evidence: [spanOf(raw, "午前0時")] }], "e2"),
      activityEvent(raw, "C", [{ name: "start", certainty: "explicit", value: "15:00", evidence: [spanOf(raw, "3時")] }], "e3"),
      activityEvent(raw, "D", [{ name: "start", certainty: "explicit", value: "10:00", evidence: [spanOf(raw, "10時頃")] }], "e4"),
      activityEvent(raw, "E", [{ name: "start", certainty: "inferred", value: "17:00", evidence: [spanOf(raw, "夕方")] }], "e5"),
      activityEvent(raw, "F", [
        { name: "start", certainty: "explicit", value: "09:00", evidence: [spanOf(raw, "9:00〜10:00")] },
        { name: "end", certainty: "explicit", value: "10:00", evidence: [spanOf(raw, "9:00〜10:00")] },
      ], "e6"),
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    expect(res.events[0].attributes[0]).toMatchObject({ status: "verified", value: "12:00", rule: "time_pattern" });
    expect(res.events[1].attributes[0]).toMatchObject({ status: "verified", value: "00:00", rule: "time_pattern" });
    expect(res.events[2].attributes[0]).toMatchObject({ status: "verified", value: "15:00", rule: "time_pattern" });
    expect(res.events[3].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["approximate"] });
    expect(res.events[4].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["vague"] });
    expect(res.events[5].attributes[0]).toMatchObject({ status: "verified", value: "09:00" });
    expect(res.events[5].attributes[1]).toMatchObject({ status: "verified", value: "10:00" });
    assertInvariants(res, raw);
  });
});

describe("5. Cross-midnight, intervals, time-only, and DST transitions", () => {
  it("derives cross-midnight end_local_date and duration without adding attributes to resolvedOutput", () => {
    const raw = "2026年5月3日\n23:00に寝て6:30に起きた。";
    const extraction = makeExtraction(raw, [{
      id: "e1", classification: { type: "sleep" }, factuality: "occurred", actor: "author", qualifiers: [],
      evidence: [spanOf(raw, "23:00に寝て6:30に起きた")],
      attributes: [
        { name: "local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "2026年5月3日")] },
        { name: "start", certainty: "explicit", value: "23:00", evidence: [spanOf(raw, "23:00")] },
        { name: "end", certainty: "explicit", value: "06:30", evidence: [spanOf(raw, "6:30")] },
      ],
      relations: [],
    }]);

    const res = resolveDiaryExtraction(extraction, raw);
    expect(res.events[0].derived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "end_local_date", value: "2026-05-04", basis: "cross_midnight" }),
        expect.objectContaining({ name: "duration_minutes", value: 450, basis: "interval" }),
        expect.objectContaining({ name: "start_at", value: "2026-05-03T23:00:00+09:00", basis: "zoned" }),
        expect.objectContaining({ name: "end_at", value: "2026-05-04T06:30:00+09:00", basis: "zoned" }),
      ]),
    );
    expect(res.events[0].checks).toEqual([]);
    const outAttrs = resolvedOutput(res).events[0].attributes.map(a => a.name);
    expect(outAttrs).toEqual(["local_date", "start", "end"]);
    assertInvariants(res, raw);
  });

  it("handles zero_length_interval, interval_conflict, and time-only wall_clock duration", () => {
    const raw = "2026年5月3日\n9:00〜9:00A。10:00〜9:00B。";
    const res = resolveDiaryExtraction(makeExtraction(raw, [
      activityEvent(raw, "A", [
        { name: "local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "2026年5月3日")] },
        { name: "start", certainty: "explicit", value: "09:00", evidence: [spanOf(raw, "9:00", 0)] },
        { name: "end", certainty: "explicit", value: "09:00", evidence: [spanOf(raw, "9:00", 1)] },
      ], "e1"),
      activityEvent(raw, "B", [
        { name: "local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "2026年5月3日")] },
        { name: "end_local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "2026年5月3日")] },
        { name: "start", certainty: "explicit", value: "10:00", evidence: [spanOf(raw, "10:00")] },
        { name: "end", certainty: "explicit", value: "09:00", evidence: [spanOf(raw, "9:00", 2)] },
      ], "e2"),
    ]), raw);

    expect(res.events[0].checks).toContain("zero_length_interval");
    expect(res.events[0].derived).toEqual([]);
    expect(res.events[1].checks).toContain("interval_conflict");
    expect(res.events[1].derived.find(d => d.name === "duration_minutes")).toBeUndefined();
    assertInvariants(res, raw);

    // Time-only (no local_date) -> wall_clock
    const rawTimeOnly = "23:00〜6:30睡眠。";
    const resTimeOnly = resolveDiaryExtraction(makeExtraction(rawTimeOnly, [{
      id: "e1", classification: { type: "sleep" }, factuality: "occurred", actor: "author", qualifiers: [],
      evidence: [spanOf(rawTimeOnly, "睡眠")],
      attributes: [
        { name: "start", certainty: "explicit", value: "23:00", evidence: [spanOf(rawTimeOnly, "23:00")] },
        { name: "end", certainty: "explicit", value: "06:30", evidence: [spanOf(rawTimeOnly, "6:30")] },
      ],
      relations: [],
    }]), rawTimeOnly);
    expect(resTimeOnly.events[0].derived).toEqual([
      expect.objectContaining({ name: "duration_minutes", value: 450, basis: "wall_clock" }),
    ]);
    assertInvariants(resTimeOnly, rawTimeOnly);
  });

  it("handles America/New_York DST nonexistent, ambiguous, and spring-forward interval duration (120 min)", () => {
    const raw = "2026-03-08 02:30 A。2026-11-01 01:30 B。2026-03-08 01:00〜04:00 C。";
    const res = resolveDiaryExtraction(makeExtraction(raw, [
      activityEvent(raw, "A", [
        { name: "local_date", certainty: "explicit", value: "2026-03-08", evidence: [spanOf(raw, "2026-03-08", 0)] },
        { name: "start", certainty: "explicit", value: "02:30", evidence: [spanOf(raw, "02:30")] },
      ], "e1"),
      activityEvent(raw, "B", [
        { name: "local_date", certainty: "explicit", value: "2026-11-01", evidence: [spanOf(raw, "2026-11-01")] },
        { name: "start", certainty: "explicit", value: "01:30", evidence: [spanOf(raw, "01:30")] },
      ], "e2"),
      activityEvent(raw, "C", [
        { name: "local_date", certainty: "explicit", value: "2026-03-08", evidence: [spanOf(raw, "2026-03-08", 1)] },
        { name: "start", certainty: "explicit", value: "01:00", evidence: [spanOf(raw, "01:00")] },
        { name: "end", certainty: "explicit", value: "04:00", evidence: [spanOf(raw, "04:00")] },
      ], "e3"),
    ], { timezone: "America/New_York", observed_at: "2026-03-08T15:00:00Z" }), raw);

    expect(res.events[0].checks).toEqual(["nonexistent_local_time"]);
    expect(res.events[0].needs_confirmation).toBe(true);
    expect(res.events[1].checks).toEqual(["ambiguous_local_time"]);
    expect(res.events[1].needs_confirmation).toBe(true);
    expect(res.events[2].checks).toEqual([]);
    expect(res.events[2].derived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "duration_minutes", value: 120, basis: "interval" }),
      ]),
    );
    assertInvariants(res, raw);
  });
});

describe("6. Durations (verification, ambiguity, withholding LLM-computed durations, mismatch check)", () => {
  it("verifies Japanese duration forms and flags conflicts, ranges, and approximations", () => {
    const raw = "40分A。40分間B。1時間30分C。1時間半D。1.5時間E。2時間F。20分G。2〜3時間H。30分くらいI。";
    const events: EventInput[] = [
      activityEvent(raw, "A", [{ name: "duration_minutes", certainty: "explicit", value: 40, evidence: [spanOf(raw, "40分", 0)] }], "e1"),
      activityEvent(raw, "B", [{ name: "duration_minutes", certainty: "explicit", value: 40, evidence: [spanOf(raw, "40分間")] }], "e2"),
      activityEvent(raw, "C", [{ name: "duration_minutes", certainty: "explicit", value: 90, evidence: [spanOf(raw, "1時間30分")] }], "e3"),
      activityEvent(raw, "D", [{ name: "duration_minutes", certainty: "explicit", value: 90, evidence: [spanOf(raw, "1時間半")] }], "e4"),
      activityEvent(raw, "E", [{ name: "duration_minutes", certainty: "explicit", value: 90, evidence: [spanOf(raw, "1.5時間")] }], "e5"),
      activityEvent(raw, "F", [{ name: "duration_minutes", certainty: "explicit", value: 120, evidence: [spanOf(raw, "2時間")] }], "e6"),
      activityEvent(raw, "G", [{ name: "duration_minutes", certainty: "explicit", value: 30, evidence: [spanOf(raw, "20分")] }], "e7"),
      activityEvent(raw, "H", [{ name: "duration_minutes", certainty: "explicit", value: 150, evidence: [spanOf(raw, "2〜3時間")] }], "e8"),
      activityEvent(raw, "I", [{ name: "duration_minutes", certainty: "explicit", value: 30, evidence: [spanOf(raw, "30分くらい")] }], "e9"),
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    for (let i = 0; i < 6; i++) {
      expect(res.events[i].attributes[0].status).toBe("verified");
      expect(res.events[i].attributes[0].rule).toBe("duration_pattern");
    }
    expect(res.events[6].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["conflict_with_evidence"] });
    expect(res.events[7].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["range"] });
    expect(res.events[8].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["approximate"] });
    assertInvariants(res, raw);
  });

  it("withholds inferred duration when start+end exist and flags duration_mismatch when explicit duration disagrees with interval", () => {
    const raw = "2026年5月3日\n9:00〜10:30ジョギング。13:00〜14:00読書を90分した。";
    const res = resolveDiaryExtraction(makeExtraction(raw, [
      activityEvent(raw, "ジョギング", [
        { name: "local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "2026年5月3日")] },
        { name: "start", certainty: "explicit", value: "09:00", evidence: [spanOf(raw, "9:00")] },
        { name: "end", certainty: "explicit", value: "10:30", evidence: [spanOf(raw, "10:30")] },
        { name: "duration_minutes", certainty: "inferred", value: 90, evidence: [spanOf(raw, "9:00〜10:30")] },
      ], "e1"),
      activityEvent(raw, "読書", [
        { name: "local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "2026年5月3日")] },
        { name: "start", certainty: "explicit", value: "13:00", evidence: [spanOf(raw, "13:00")] },
        { name: "end", certainty: "explicit", value: "14:00", evidence: [spanOf(raw, "14:00")] },
        { name: "duration_minutes", certainty: "explicit", value: 90, evidence: [spanOf(raw, "90分")] },
      ], "e2"),
    ]), raw);

    // e1: withheld_derived, omitted from resolvedOutput, derived duration is 90
    expect(res.events[0].attributes[3]).toMatchObject({ status: "withheld_derived", value: null, reasons: [] });
    expect(res.events[0].needs_confirmation).toBe(false);
    expect(resolvedOutput(res).events[0].attributes.map(a => a.name)).toEqual(["local_date", "start", "end"]);
    expect(res.events[0].derived).toEqual(expect.arrayContaining([expect.objectContaining({ name: "duration_minutes", value: 90 })]));

    // e2: explicit 90分 verified, but interval is 60 min -> duration_mismatch
    expect(res.events[1].attributes[3]).toMatchObject({ status: "verified", value: 90 });
    expect(res.events[1].checks).toContain("duration_mismatch");
    expect(res.events[1].needs_confirmation).toBe(true);
    assertInvariants(res, raw);
  });
});

describe("7. Quantities, units, conflicts, and canonical normalization", () => {
  it("verifies Arabic/full-width/kanji quantities, flags vague/range/unit_conflict/ambiguous_unit, and derives quantity_normalized", () => {
    const raw = "牛乳2本。卵２本。水二本。りんご2〜3個。みかん数個。塩少し。パン2本。肉500g。お茶1.5L。米2kg。芋2キロ。";
    const purchase = (id: string, item: string, attrs: AttributeInput[]): EventInput => ({
      id, classification: { type: "purchase" }, factuality: "occurred", actor: "author", qualifiers: [],
      evidence: [spanOf(raw, item)], attributes: attrs, relations: [],
    });

    const res = resolveDiaryExtraction(makeExtraction(raw, [
      purchase("e1", "牛乳", [
        { name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "2本", 0)] },
        { name: "unit", certainty: "explicit", value: "本", evidence: [spanOf(raw, "2本", 0)] },
      ]),
      purchase("e2", "卵", [{ name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "２本")] }]),
      purchase("e3", "水", [{ name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "二本")] }]),
      purchase("e4", "りんご", [{ name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "2〜3個")] }]),
      purchase("e5", "みかん", [{ name: "quantity", certainty: "unknown", value: null, evidence: [spanOf(raw, "数個")] }]),
      purchase("e6", "塩", [{ name: "quantity", certainty: "unknown", value: null, evidence: [spanOf(raw, "少し")] }]),
      purchase("e7", "パン", [
        { name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "2本", 1)] },
        { name: "unit", certainty: "explicit", value: "袋", evidence: [spanOf(raw, "2本", 1)] },
      ]),
      purchase("e8", "肉", [
        { name: "quantity", certainty: "explicit", value: 500, evidence: [spanOf(raw, "500g")] },
        { name: "unit", certainty: "explicit", value: "g", evidence: [spanOf(raw, "500g")] },
      ]),
      purchase("e9", "お茶", [
        { name: "quantity", certainty: "explicit", value: 1.5, evidence: [spanOf(raw, "1.5L")] },
        { name: "unit", certainty: "explicit", value: "L", evidence: [spanOf(raw, "1.5L")] },
      ]),
      purchase("e10", "米", [
        { name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "2kg")] },
        { name: "unit", certainty: "explicit", value: "kg", evidence: [spanOf(raw, "2kg")] },
      ]),
      purchase("e11", "芋", [
        { name: "quantity", certainty: "explicit", value: 2, evidence: [spanOf(raw, "2キロ")] },
        { name: "unit", certainty: "explicit", value: "キロ", evidence: [spanOf(raw, "2キロ")] },
      ]),
    ]), raw);

    expect(res.events[0].attributes[0]).toMatchObject({ status: "verified", value: 2, rule: "number_pattern" });
    expect(res.events[0].attributes[1]).toMatchObject({ status: "verified", value: "本", rule: "unit_in_evidence" });
    expect(res.events[0].derived).toEqual([expect.objectContaining({ name: "quantity_normalized", value: { amount: 2, unit: "本", dimension: "count" } })]);
    expect(res.events[1].attributes[0]).toMatchObject({ status: "verified", value: 2 });
    expect(res.events[2].attributes[0]).toMatchObject({ status: "verified", value: 2 });
    expect(res.events[3].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["range"] });
    expect(res.events[4].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["vague"] });
    expect(res.events[5].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["vague"] });
    expect(res.events[6].attributes[1]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["unit_conflict"] });
    expect(res.events[7].derived).toEqual([expect.objectContaining({ name: "quantity_normalized", value: { amount: 500, unit: "g", dimension: "mass" } })]);
    expect(res.events[8].derived).toEqual([expect.objectContaining({ name: "quantity_normalized", value: { amount: 1500, unit: "ml", dimension: "volume" } })]);
    expect(res.events[9].derived).toEqual([expect.objectContaining({ name: "quantity_normalized", value: { amount: 2000, unit: "g", dimension: "mass" } })]);
    expect(res.events[10].attributes[1]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["ambiguous_unit"] });
    expect(res.events[10].derived).toEqual([]);
    assertInvariants(res, raw);
  });
});

describe("8. JPY amounts, tax_basis, currency and integer checks", () => {
  it("verifies valid JPY patterns, extracts tax_basis, prioritizes currency-marked numbers, and flags invalid/ambiguous amounts", () => {
    const raw = "A450円。B¥450。C450円（税込）。D1,280円。E1万2千円。F千円。G約500円。H500〜600円。I数百円。J$5。K¥1.000。L3点¥4,260。M0円。N300円（税抜）。";
    const purchase = (id: string, ev: string, amount: number | null, quote: string, certainty: "explicit" | "unknown" = "explicit"): EventInput => ({
      id, classification: { type: "purchase" }, factuality: "occurred", actor: "author", qualifiers: [],
      evidence: [spanOf(raw, ev)],
      attributes: certainty === "unknown"
        ? [{ name: "amount", certainty: "unknown", value: null, evidence: [spanOf(raw, quote)] }]
        : [{ name: "amount", certainty: "explicit", value: amount!, evidence: [spanOf(raw, quote)] }],
      relations: [],
    });

    const res = resolveDiaryExtraction(makeExtraction(raw, [
      purchase("e1", "A450円", 450, "450円"),
      purchase("e2", "B¥450", 450, "¥450"),
      purchase("e3", "C450円（税込）", 450, "450円（税込）"),
      purchase("e4", "D1,280円", 1280, "1,280円"),
      purchase("e5", "E1万2千円", 12000, "1万2千円"),
      purchase("e6", "F千円", 1000, "千円"),
      purchase("e7", "G約500円", 500, "約500円"),
      purchase("e8", "H500〜600円", 550, "500〜600円"),
      purchase("e9", "I数百円", null, "数百円", "unknown"),
      purchase("e10", "J$5", 5, "$5"),
      purchase("e11", "K¥1.000", 1000, "¥1.000"),
      purchase("e12", "L3点¥4,260", 4260, "3点¥4,260"),
      purchase("e13", "L3点¥4,260", 3, "3点¥4,260"),
      purchase("e14", "M0円", 0, "0円"),
      purchase("e15", "N300円（税抜）", 300, "300円（税抜）"),
    ]), raw);

    expect(res.events[0].attributes[0]).toMatchObject({ status: "verified", value: 450, rule: "yen_pattern" });
    expect(res.events[1].attributes[0]).toMatchObject({ status: "verified", value: 450, rule: "yen_pattern" });
    expect(res.events[2].attributes[0]).toMatchObject({ status: "verified", value: 450, rule: "yen_pattern" });
    expect(res.events[2].derived).toEqual([expect.objectContaining({ name: "tax_basis", value: "included" })]);
    expect(res.events[3].attributes[0]).toMatchObject({ status: "verified", value: 1280 });
    expect(res.events[4].attributes[0]).toMatchObject({ status: "verified", value: 12000 });
    expect(res.events[5].attributes[0]).toMatchObject({ status: "verified", value: 1000 });
    expect(res.events[6].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["approximate"] });
    expect(res.events[7].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["range"] });
    expect(res.events[8].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["vague"] });
    expect(res.events[9].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["non_jpy_currency"] });
    expect(res.events[10].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["non_integer_amount"] });
    expect(res.events[11].attributes[0]).toMatchObject({ status: "verified", value: 4260 });
    expect(res.events[12].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["conflict_with_evidence"] });
    expect(res.events[13].attributes[0]).toMatchObject({ status: "verified", value: 0 });
    expect(res.events[14].attributes[0]).toMatchObject({ status: "verified", value: 300 });
    expect(res.events[14].derived).toEqual([expect.objectContaining({ name: "tax_basis", value: "excluded" })]);
    assertInvariants(res, raw);
  });
});

describe("9 & 10. Contract validation, unsupported events, and property invariants", () => {
  it("throws when rawText does not match extraction spans", () => {
    const raw = "2026年5月3日\n散歩をした。";
    const extraction = makeExtraction(raw, [
      activityEvent(raw, "散歩", [{ name: "title", certainty: "explicit", value: "散歩", evidence: [spanOf(raw, "散歩")] }]),
    ]);
    expect(() => resolveDiaryExtraction(extraction, "全く別の文章")).toThrow(/Invalid diary extraction/);
  });

  it("keeps unsupported event attributes untouched with no derived values and maintains resolvedOutput C01 validity", () => {
    const raw = "体調が少し良くなった。";
    const extraction = makeExtraction(raw, [{
      id: "u1",
      classification: { type: "unsupported", label: "体調", reason: "主観的な感想" },
      factuality: "occurred",
      actor: "author",
      qualifiers: [],
      evidence: [spanOf(raw, "体調が少し良くなった")],
      attributes: [
        { name: "mood", certainty: "explicit", value: "良くなった", evidence: [spanOf(raw, "良くなった")] },
        { name: "flag", certainty: "explicit", value: true, evidence: [spanOf(raw, "体調")] },
        { name: "degree", certainty: "unknown", value: null, evidence: [spanOf(raw, "少し")] },
      ],
      relations: [],
    }]);

    const res = resolveDiaryExtraction(extraction, raw);
    expect(res.events[0].derived).toEqual([]);
    expect(res.events[0].attributes[0]).toMatchObject({ status: "kept", value: "良くなった" });
    expect(res.events[0].attributes[1]).toMatchObject({ status: "kept", value: true });
    expect(res.events[0].attributes[2]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["unparsed_expression"] });
    assertInvariants(res, raw);
  });
});

describe("11. Audit regression tests (header-only anchors, unparsed temporal, 夜12時, unit adjacency, approx/currency false positives)", () => {
  it("ignores dates embedded in body prose as anchors and refuses trailing dates", () => {
    const raw = "2026年12月3日\n2020年4月1日に入社した。今日は掃除をした。";
    const res = resolveDiaryExtraction(
      makeExtraction(raw, [
        activityEvent(raw, "掃除", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "今日")] }]),
      ]),
      raw,
    );
    expect(res.written_dates.map(w => w.date)).toEqual(["2026-12-03"]);
    expect(res.events[0].attributes[0]).toMatchObject({ status: "resolved", value: "2026-12-03" });
    assertInvariants(res, raw);

    const rawTrailing = "今日は掃除をした。\n2026年12月3日";
    const resTrailing = resolveDiaryExtraction(
      makeExtraction(rawTrailing, [
        activityEvent(rawTrailing, "掃除", [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(rawTrailing, "今日")] }]),
      ]),
      rawTrailing,
    );
    expect(resTrailing.events[0].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["no_anchor"] });
    assertInvariants(resTrailing, rawTrailing);
  });

  it("flags unparsed compound temporal expressions instead of keeping guessed dates", () => {
    const raw = "2026年12月3日\n来月3日にA。2週間前にB。月末にC。今年の5月3日にD。";
    const events: EventInput[] = [
      activityEvent(raw, "A", [{ name: "local_date", certainty: "inferred", value: "2027-01-03", evidence: [spanOf(raw, "来月3日")] }], "e1"),
      activityEvent(raw, "B", [{ name: "local_date", certainty: "explicit", value: "2026-11-19", evidence: [spanOf(raw, "2週間前")] }], "e2"),
      activityEvent(raw, "C", [{ name: "local_date", certainty: "inferred", value: "2026-12-31", evidence: [spanOf(raw, "月末")] }], "e3"),
      activityEvent(raw, "D", [{ name: "local_date", certainty: "explicit", value: "2026-05-03", evidence: [spanOf(raw, "今年の5月3日")] }], "e4"),
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    for (const ev of res.events) {
      expect(ev.attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["unparsed_expression"] });
    }
    assertInvariants(res, raw);
  });

  it("maps 夜12時/晩12時 to 00:00 and 夜1時..4時 to 01:00..04:00", () => {
    const raw = "夜12時に寝た。夜2時に起きた。夜9時に読んだ。";
    const events: EventInput[] = [
      activityEvent(raw, "夜12時", [{ name: "start", certainty: "explicit", value: "00:00", evidence: [spanOf(raw, "夜12時")] }], "e1"),
      activityEvent(raw, "夜12時", [{ name: "start", certainty: "explicit", value: "12:00", evidence: [spanOf(raw, "夜12時")] }], "e2"),
      activityEvent(raw, "夜2時", [{ name: "start", certainty: "explicit", value: "02:00", evidence: [spanOf(raw, "夜2時")] }], "e3"),
      activityEvent(raw, "夜9時", [{ name: "start", certainty: "explicit", value: "21:00", evidence: [spanOf(raw, "夜9時")] }], "e4"),
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    expect(res.events[0].attributes[0]).toMatchObject({ status: "verified", value: "00:00" });
    expect(res.events[1].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["conflict_with_evidence"] });
    expect(res.events[2].attributes[0]).toMatchObject({ status: "verified", value: "02:00" });
    expect(res.events[3].attributes[0]).toMatchObject({ status: "verified", value: "21:00" });
    assertInvariants(res, raw);
  });

  it("avoids substring false positives on units (個包装 vs 3袋), approx (勉強, 寝すぎて), and currency (キャンドル, audio)", () => {
    const raw = "個包装のクッキーを3袋買った。勉強2時間した。寝すぎて11時に起きた。キャンドル 1,200円。audio 500円。";
    const events: EventInput[] = [
      {
        id: "p1", classification: { type: "purchase" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "個包装のクッキーを3袋")],
        attributes: [{ name: "unit", certainty: "explicit", value: "個", evidence: [spanOf(raw, "個包装のクッキーを3袋")] }],
        relations: [],
      },
      activityEvent(raw, "勉強2時間", [{ name: "duration_minutes", certainty: "explicit", value: 120, evidence: [spanOf(raw, "勉強2時間")] }], "a1"),
      activityEvent(raw, "寝すぎて11時", [{ name: "start", certainty: "explicit", value: "11:00", evidence: [spanOf(raw, "寝すぎて11時")] }], "a2"),
      {
        id: "p2", classification: { type: "purchase" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "キャンドル 1,200円")],
        attributes: [{ name: "amount", certainty: "explicit", value: 1200, evidence: [spanOf(raw, "キャンドル 1,200円")] }],
        relations: [],
      },
      {
        id: "p3", classification: { type: "purchase" }, factuality: "occurred", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "audio 500円")],
        attributes: [{ name: "amount", certainty: "explicit", value: 500, evidence: [spanOf(raw, "audio 500円")] }],
        relations: [],
      },
    ];
    const res = resolveDiaryExtraction(makeExtraction(raw, events), raw);
    expect(res.events[0].attributes[0]).toMatchObject({ status: "needs_confirmation", value: null, reasons: ["unit_conflict"] });
    expect(res.events[1].attributes[0]).toMatchObject({ status: "verified", value: 120 });
    expect(res.events[2].attributes[0]).toMatchObject({ status: "verified", value: "11:00" });
    expect(res.events[3].attributes[0]).toMatchObject({ status: "verified", value: 1200 });
    expect(res.events[4].attributes[0]).toMatchObject({ status: "verified", value: 500 });
    assertInvariants(res, raw);
  });

  it("skips wall-clock fallback when local_date is unresolved and an end_local_date attribute exists", () => {
    const raw = "来週22:00から翌朝07:00まで寝る。";
    const res = resolveDiaryExtraction(
      makeExtraction(raw, [{
        id: "s1", classification: { type: "sleep" }, factuality: "planned", actor: "author", qualifiers: [],
        evidence: [spanOf(raw, "来週22:00から翌朝07:00")],
        attributes: [
          { name: "local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "来週")] },
          { name: "end_local_date", certainty: "unknown", value: null, evidence: [spanOf(raw, "翌朝")] },
          { name: "start", certainty: "explicit", value: "22:00", evidence: [spanOf(raw, "22:00")] },
          { name: "end", certainty: "explicit", value: "07:00", evidence: [spanOf(raw, "07:00")] },
        ],
        relations: [],
      }]),
      raw,
    );
    expect(res.events[0].derived).toEqual([]);
    assertInvariants(res, raw);
  });
});
