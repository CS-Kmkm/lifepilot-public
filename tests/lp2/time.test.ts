import { describe, expect, it } from "vitest";
import { canonicalTimezone, dayWindows, formatZonedMinute, parseZonedMinute, summarizeTime, unionMinutes, type TimedActivity } from "../../src/lp2/time";
import type { Domain } from "../../src/lp2/types";

let sequence = 0;
const tokyo = "Asia/Tokyo";
function interval(start: string, end: string, domains: Domain[], options: Partial<TimedActivity> = {}, timezone = tokyo): TimedActivity {
  return { id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`, revision: 1, status: "active", certainty: "user_confirmed", activity_kind: "generic", time_kind: "interval", start: parseZonedMinute(start, timezone), end: parseZonedMinute(end, timezone), local_date: null, duration_minutes: null, domains, ...options };
}
function dated(local_date: string, duration_minutes: number | null, domains: Domain[], options: Partial<TimedActivity> = {}): TimedActivity {
  return { id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`, revision: 1, status: "active", certainty: "user_confirmed", activity_kind: "generic", time_kind: duration_minutes === null ? "unknown" : "duration", start: null, end: null, local_date, duration_minutes, domains, ...options };
}
const summarize = (rows: TimedActivity[], from: string, to: string, timezone = tokyo, filter: Domain[] | null = null) => summarizeTime(rows, dayWindows(from, to, timezone), timezone, filter);
const lengths = (from: string, to: string, timezone: string) => dayWindows(from, to, timezone).map(w => [w.date, w.end - w.start]);

describe("LP2 timezone and explicit-offset contract", () => {
  it("canonicalizes IANA names and refuses offset-only or unknown zones", () => {
    expect(canonicalTimezone("asia/tokyo")).toBe("Asia/Tokyo");
    expect(canonicalTimezone("US/Eastern")).toBe("America/New_York");
    for (const bad of ["+09:00", "-05:00", "", "Mars/Base", "Asia/Tokyo\u0000"]) expect(() => canonicalTimezone(bad)).toThrow(expect.objectContaining({ code: "invalid_timezone", status: 422 }));
  });
  it("requires the offset to match the zone, selecting fall-back times and refusing nonexistent ones", () => {
    const ny = "America/New_York";
    expect(parseZonedMinute("2026-10-14T20:00+09:00", tokyo)).toBe(parseZonedMinute("2026-10-14T20:00:00+09:00", tokyo));
    expect(() => parseZonedMinute("2026-10-14T20:00:00+08:00", tokyo)).toThrow(expect.objectContaining({ code: "inconsistent_offset" }));
    expect(() => parseZonedMinute("2026-10-14T11:00:00Z", tokyo)).toThrow(expect.objectContaining({ code: "inconsistent_offset" }));
    expect(parseZonedMinute("2026-10-14T11:00:00Z", "UTC")).toBe(parseZonedMinute("2026-10-14T20:00:00+09:00", tokyo));
    for (const gap of ["2026-03-08T02:30:00-05:00", "2026-03-08T02:30:00-04:00"]) expect(() => parseZonedMinute(gap, ny)).toThrow(expect.objectContaining({ code: "inconsistent_offset" }));
    const daylight = parseZonedMinute("2026-11-01T01:30:00-04:00", ny), standard = parseZonedMinute("2026-11-01T01:30:00-05:00", ny);
    expect(standard - daylight).toBe(60);
    expect(formatZonedMinute(daylight, ny)).toBe("2026-11-01T01:30:00-04:00");
    expect(formatZonedMinute(standard, ny)).toBe("2026-11-01T01:30:00-05:00");
    expect(formatZonedMinute(parseZonedMinute("2026-10-14T20:00:00+05:45", "Asia/Kathmandu"), "Asia/Kathmandu")).toBe("2026-10-14T20:00:00+05:45");
  });
  it("accepts only whole minutes, real dates and the supported instant range", () => {
    expect(() => parseZonedMinute("2026-10-14T20:00:30+09:00", tokyo)).toThrow(expect.objectContaining({ code: "invalid_time" }));
    expect(parseZonedMinute("2026-10-14T20:00:00.000+09:00", tokyo)).toBe(parseZonedMinute("2026-10-14T20:00+09:00", tokyo));
    expect(parseZonedMinute("2026-10-14T11:00:00.000Z", "UTC")).toBe(parseZonedMinute("2026-10-14T20:00+09:00", tokyo));
    for (const bad of ["2026-10-14T20:00:00.500+09:00", "2026-10-14T20:00.000+09:00", "2026-10-14t20:00:00+09:00"]) expect(() => parseZonedMinute(bad, tokyo)).toThrow(expect.objectContaining({ code: "invalid_time" }));
    expect(() => parseZonedMinute("2026-10-14 20:00+09:00", tokyo)).toThrow(expect.objectContaining({ code: "invalid_time" }));
    expect(() => parseZonedMinute("2026-02-30T20:00:00+09:00", tokyo)).toThrow(expect.objectContaining({ code: "invalid_date" }));
    expect(() => parseZonedMinute("1979-12-31T23:59:00Z", "UTC")).toThrow(expect.objectContaining({ code: "invalid_time_range" }));
    expect(parseZonedMinute("2200-01-01T00:00:00Z", "UTC")).toBe(Date.UTC(2200, 0, 1) / 60000);
    expect(() => parseZonedMinute("2200-01-01T00:01:00Z", "UTC")).toThrow(expect.objectContaining({ code: "invalid_time_range" }));
  });
});

describe("LP2 display-timezone day windows", () => {
  it("follows DST, half-hour DST, midnight transitions and skipped dates", () => {
    expect(lengths("2026-10-14", "2026-10-15", tokyo)).toEqual([["2026-10-14", 1440], ["2026-10-15", 1440]]);
    expect(lengths("2026-03-08", "2026-03-08", "America/New_York")).toEqual([["2026-03-08", 1380]]);
    expect(lengths("2026-11-01", "2026-11-01", "America/New_York")).toEqual([["2026-11-01", 1500]]);
    expect(lengths("2026-04-05", "2026-04-05", "Australia/Lord_Howe")).toEqual([["2026-04-05", 1470]]);
    expect(lengths("2026-10-04", "2026-10-04", "Australia/Lord_Howe")).toEqual([["2026-10-04", 1410]]);
    expect(lengths("2026-04-04", "2026-04-04", "America/Santiago")).toEqual([["2026-04-04", 1500]]);
    const santiago = dayWindows("2026-09-06", "2026-09-06", "America/Santiago")[0];
    expect([santiago.end - santiago.start, formatZonedMinute(santiago.start, "America/Santiago")]).toEqual([1380, "2026-09-06T01:00:00-03:00"]);
    expect(lengths("2011-12-29", "2011-12-31", "Pacific/Apia")).toEqual([["2011-12-29", 1440], ["2011-12-30", 0], ["2011-12-31", 1440]]);
    const kathmandu = dayWindows("2026-10-14", "2026-10-14", "Asia/Kathmandu")[0];
    expect([kathmandu.start, kathmandu.end - kathmandu.start]).toEqual([Date.UTC(2026, 9, 14) / 60000 - 345, 1440]);
  });
  it("refuses periods where the local date runs backwards instead of guessing a boundary", () => {
    for (const [zone, date] of [["America/St_Johns", "2010-11-07"], ["America/St_Johns", "2010-11-06"], ["America/Goose_Bay", "2009-11-01"], ["America/Moncton", "2006-10-29"], ["Antarctica/Casey", "2010-03-04"]]) {
      expect(() => dayWindows(date, date, zone)).toThrow(expect.objectContaining({ code: "unsupported_timezone", status: 422 }));
    }
    expect(lengths("2010-11-10", "2010-11-10", "America/St_Johns")).toEqual([["2010-11-10", 1440]]);
    expect(lengths("2026-11-01", "2026-11-01", "America/St_Johns")).toEqual([["2026-11-01", 1500]]);
    expect(lengths("2026-03-29", "2026-03-29", "Antarctica/Troll")).toEqual([["2026-03-29", 1320]]);
    expect(lengths("2026-10-25", "2026-10-25", "Antarctica/Troll")).toEqual([["2026-10-25", 1560]]);
  });
  it("measures unions of half-open segments without double counting", () => {
    expect(unionMinutes([])).toBe(0);
    expect(unionMinutes([[0, 30], [30, 60]])).toBe(60);
    expect(unionMinutes([[0, 30], [0, 30], [10, 20]])).toBe(30);
    expect(unionMinutes([[50, 60], [0, 10], [5, 20]])).toBe(30);
  });
});

describe("LP2 time summary semantics", () => {
  it("counts a walk while learning once overall, fully per Domain, and keeps duration-only time separate (ACC-03)", () => {
    const summary = summarize([
      interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["exercise", "learning"]),
      dated("2026-10-14", 20, ["exercise"]),
    ], "2026-10-14", "2026-10-14");
    expect(summary.totals).toMatchObject({ recorded_count: 2, interval_union_minutes: 30, interval_domain_minutes: { exercise: 30, learning: 30 }, duration_only_minutes: 20, duration_only_domain_minutes: { exercise: 20 }, unknown_time_count: 0 });
    expect(summary.overlaps).toEqual([]);
  });
  it("splits a bed interval at the display-zone midnight and never at the end boundary (ACC-07 allocation)", () => {
    const bed = interval("2026-10-13T23:00:00+09:00", "2026-10-14T07:00:00+09:00", ["sleep"], { activity_kind: "bed_interval" });
    const summary = summarize([bed], "2026-10-13", "2026-10-14");
    expect(summary.days.map(d => [d.date, d.interval_union_minutes, d.bed_interval_minutes, d.interval_domain_minutes.sleep])).toEqual([["2026-10-13", 60, 60, 60], ["2026-10-14", 420, 420, 420]]);
    const midnight = summarize([interval("2026-10-13T23:00:00+09:00", "2026-10-14T00:00:00+09:00", [])], "2026-10-13", "2026-10-14");
    expect(midnight.days.map(d => [d.date, d.interval_union_minutes, d.interval_unclassified_minutes, d.recorded_count])).toEqual([["2026-10-13", 60, 60, 1], ["2026-10-14", 0, 0, 0]]);
  });
  it("uses real elapsed minutes across DST and moves intervals, not local dates, with the display zone", () => {
    const ny = "America/New_York";
    expect(summarize([interval("2026-03-08T01:00:00-05:00", "2026-03-08T04:00:00-04:00", ["work"], {}, ny)], "2026-03-08", "2026-03-08", ny).totals.interval_union_minutes).toBe(120);
    const rows = [interval("2026-10-14T08:00:00+09:00", "2026-10-14T09:00:00+09:00", ["work"]), dated("2026-10-13", 20, ["exercise"])];
    const inTokyo = summarize(rows, "2026-10-13", "2026-10-14"), inNewYork = summarize(rows, "2026-10-13", "2026-10-14", ny);
    expect(inTokyo.days.map(d => [d.date, d.interval_union_minutes, d.duration_only_minutes])).toEqual([["2026-10-13", 0, 20], ["2026-10-14", 60, 0]]);
    expect(inNewYork.days.map(d => [d.date, d.interval_union_minutes, d.duration_only_minutes])).toEqual([["2026-10-13", 60, 20], ["2026-10-14", 0, 0]]);
  });
  it("reports overlapping records as unreconciled groups without merging or double counting", () => {
    const a = interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["exercise"]);
    const b = interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["exercise"]);
    const adjacent = interval("2026-10-14T20:30:00+09:00", "2026-10-14T21:00:00+09:00", ["exercise"]);
    const duplicate = summarize([a, b, adjacent], "2026-10-14", "2026-10-14");
    expect(duplicate.totals).toMatchObject({ recorded_count: 3, interval_union_minutes: 60, interval_domain_minutes: { exercise: 60 } });
    expect(duplicate.overlaps).toEqual([{ activity_ids: [a.id, b.id].sort(), start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", overlap_minutes: 30 }]);
    const chain = [interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["learning"]), interval("2026-10-14T20:20:00+09:00", "2026-10-14T20:50:00+09:00", ["learning"]), interval("2026-10-14T20:45:00+09:00", "2026-10-14T21:00:00+09:00", ["learning"])];
    const chained = summarize(chain, "2026-10-14", "2026-10-14");
    expect(chained.totals.interval_union_minutes).toBe(60);
    expect(chained.overlaps).toHaveLength(1);
    expect(chained.overlaps[0]).toMatchObject({ activity_ids: chain.map(c => c.id), overlap_minutes: 15 });
    // overlap_minutes is wall-clock time covered by two or more records, not the sum of double counting.
    const triple = [1, 2, 3].map(() => interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["exercise"]));
    expect(summarize(triple, "2026-10-14", "2026-10-14").overlaps).toEqual([expect.objectContaining({ overlap_minutes: 30 })]);
  });
  it("separates unclassified and unknown time, filters by confirmed Domain and counts excluded cancellations", () => {
    const rows = [
      interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["exercise", "learning"]),
      interval("2026-10-14T21:00:00+09:00", "2026-10-14T21:45:00+09:00", ["exercise"]),
      interval("2026-10-14T22:00:00+09:00", "2026-10-14T22:10:00+09:00", []),
      interval("2026-10-14T06:00:00+09:00", "2026-10-14T07:00:00+09:00", ["learning"], { status: "cancelled" }),
      dated("2026-10-14", null, ["household"]), dated("2026-10-14", null, []), dated("2026-10-15", 30, ["learning"]),
    ];
    const all = summarize(rows, "2026-10-14", "2026-10-14");
    expect(all.totals).toMatchObject({ recorded_count: 5, interval_union_minutes: 85, interval_unclassified_minutes: 10, unknown_time_count: 2, unknown_time_domain_counts: { household: 1 }, unknown_time_unclassified_count: 1, duration_only_minutes: 0 });
    expect(all.excluded).toEqual({ cancelled: 1, not_user_confirmed: 0 });
    expect(all.records.map(r => r.id)).toEqual([rows[0], rows[1], rows[2], rows[4], rows[5]].map(r => r.id).sort());
    const learning = summarize(rows, "2026-10-14", "2026-10-15", tokyo, ["learning"]);
    expect(learning.totals).toMatchObject({ recorded_count: 2, interval_union_minutes: 30, interval_domain_minutes: { learning: 30 }, interval_unclassified_minutes: 0, duration_only_minutes: 30, unknown_time_count: 0 });
    expect(learning.totals.interval_domain_minutes.exercise).toBeUndefined();
    expect(learning.excluded).toEqual({ cancelled: 1, not_user_confirmed: 0 });
  });
  it("never counts estimated or observed time as confirmed time", () => {
    const rows = [
      interval("2026-10-14T20:00:00+09:00", "2026-10-14T20:30:00+09:00", ["exercise"]),
      interval("2026-10-14T21:00:00+09:00", "2026-10-14T22:00:00+09:00", ["exercise"], { certainty: "estimated" }),
      dated("2026-10-14", 40, ["learning"], { certainty: "observed" }),
      dated("2026-10-14", null, [], { certainty: "unknown", status: "cancelled" }),
    ];
    const summary = summarize(rows, "2026-10-14", "2026-10-14");
    expect(summary.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 30, duration_only_minutes: 0, unknown_time_count: 0 });
    expect(summary.excluded).toEqual({ cancelled: 1, not_user_confirmed: 2 });
    expect(summary.records.map(r => r.id)).toEqual([rows[0].id]);
  });
  it("splits an interval across a skipped calendar date into an empty middle day", () => {
    const apia = "Pacific/Apia";
    const summary = summarize([interval("2011-12-29T23:00:00-10:00", "2011-12-31T01:00:00+14:00", ["work"], {}, apia)], "2011-12-29", "2011-12-31", apia);
    expect(summary.days.map(d => [d.date, d.interval_union_minutes, d.recorded_count])).toEqual([["2011-12-29", 60, 1], ["2011-12-30", 0, 0], ["2011-12-31", 60, 1]]);
    expect(summary.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 120 });
  });
  it("clips intervals to the requested period and keeps empty days as zero recorded records", () => {
    const summary = summarize([interval("2026-10-13T22:00:00+09:00", "2026-10-14T02:00:00+09:00", ["work"])], "2026-10-14", "2026-10-15");
    expect(summary.days.map(d => [d.date, d.interval_union_minutes, d.recorded_count])).toEqual([["2026-10-14", 120, 1], ["2026-10-15", 0, 0]]);
    expect(summary.totals.recorded_count).toBe(1);
  });
});
