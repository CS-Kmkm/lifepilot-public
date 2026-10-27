import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { classify, commandBody, commandOutcome, getJson, isDomainRefusal, sendCommand, settles, type Outcome, type TimelineItem } from "../../src/features/lp2/api";
import { activityCorrectPayload, activityCreatePayload, buildContent, buildTime, describeTime, diffRows, draftFromTime, emptyTimeDraft, parseMinutes, newPlanNotes, protectedOverlapUrl, protectedOverlapUrlOf, recordFromPlanPayload, scheduleCreatePayload, unsavedInput, type Content, type TimeDraft } from "../../src/features/lp2/drafts";
import { planOccupancyLabel, planQuery, reservedThenBackground } from "../../src/features/lp2/model";
import { certaintyLabel, clockFor, coverageLines, destinationLabel, detailHref, exclusionNotes, formatMinutes, formatQuantity, formatYen, hasUnresolved, inclusionOf, inclusionText, readPageState, readViewState, resourceChecks, safeReturn, unconfirmedBadge, viewIdentity, viewQuery, type ShownClock } from "../../src/features/lp2/model";
import type { ResourceInventory, ResourceMoneyTotals, ResourceView } from "../../src/contracts/lp2-resources";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { mergeTimelinePages } from "../../src/features/lp2/pages";
import { resolveLocalTime } from "../../src/features/lp2/zoned";
// Server rules, used only to check that what the client builds is exactly what the server accepts.
import { DomainError } from "../../src/contracts/domain";
import { activityInputSchema, correctActivityInputSchema, recordFromScheduleInputSchema } from "../../src/lp2/activity";
import { assertRevisable, normalizeInterval } from "../../src/lp2/fields";
import { assertRevisions, parse } from "../../src/lp2/kernel";
import { scheduleInputSchema } from "../../src/lp2/schedule";
import { canonicalTimezone, checkLocalDate, countsAsConfirmed, dayWindows, parseZonedMinute, summarizeTime, type TimedActivity } from "../../src/lp2/time";

const key = "00000000-0000-4000-8000-000000000001";
const id = "11111111-1111-4111-8111-111111111111";
const interval = (patch: Partial<TimeDraft>): TimeDraft => ({ ...emptyTimeDraft("interval", "2026-10-14", "Asia/Tokyo"), startTime: "20:00", endTime: "20:30", ...patch });
const params = (query: string) => { const search = new URLSearchParams(query); return (name: string) => search.get(name); };
const now = new Date("2026-10-14T16:00:00Z"); // 2026-10-15 01:00 in Tokyo, 2026-10-14 12:00 in New York

describe("local wall time resolution", () => {
  it("qualifies an unambiguous local time with the zone's actual offset", () => {
    expect(resolveLocalTime("2026-10-14", "20:00", "Asia/Tokyo")).toEqual({ kind: "exact", value: "2026-10-14T20:00:00+09:00" });
    expect(resolveLocalTime("2026-10-14", "20:00", "UTC")).toEqual({ kind: "exact", value: "2026-10-14T20:00:00+00:00" });
    expect(resolveLocalTime("2026-07-01", "12:00", "America/New_York")).toEqual({ kind: "exact", value: "2026-07-01T12:00:00-04:00" });
    expect(resolveLocalTime("2026-12-01", "12:00", "America/New_York")).toEqual({ kind: "exact", value: "2026-12-01T12:00:00-05:00" });
  });
  it("rejects a skipped spring-forward time instead of shifting it", () => {
    expect(resolveLocalTime("2026-03-08", "02:30", "America/New_York")).toEqual({ kind: "nonexistent" });
    // The server refuses the same wall time under either offset.
    for (const offset of ["-05:00", "-04:00"]) expect(() => parseZonedMinute(`2026-03-08T02:30:00${offset}`, "America/New_York")).toThrow();
  });
  it("returns both candidates of a repeated fall-back time, including half-hour transitions", () => {
    expect(resolveLocalTime("2026-11-01", "01:30", "America/New_York")).toEqual({ kind: "ambiguous", earlier: "2026-11-01T01:30:00-04:00", later: "2026-11-01T01:30:00-05:00" });
    expect(resolveLocalTime("2026-04-05", "01:45", "Australia/Lord_Howe")).toEqual({ kind: "ambiguous", earlier: "2026-04-05T01:45:00+11:00", later: "2026-04-05T01:45:00+10:30" });
    const york = resolveLocalTime("2026-11-01", "01:30", "America/New_York");
    if (york.kind !== "ambiguous") throw new Error("expected two candidates");
    // Both are valid server inputs one hour apart.
    expect(parseZonedMinute(york.later, "America/New_York") - parseZonedMinute(york.earlier, "America/New_York")).toBe(60);
  });
  it("refuses impossible dates, times and zones", () => {
    for (const [date, time, zone] of [["2026-02-30", "10:00", "Asia/Tokyo"], ["2026-10-14", "24:00", "Asia/Tokyo"], ["2026-10-14", "9:00", "Asia/Tokyo"], ["2026-10-14", "10:00", "Mars/Base"], ["2026-10-14", "10:00", "+09:00"]]) {
      expect(resolveLocalTime(date, time, zone)).toEqual({ kind: "invalid" });
    }
  });
  it("agrees with the server's offset check for every resolved value across a transition day", () => {
    for (let minute = 0; minute < 24 * 60; minute += 15) {
      const time = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
      const resolved = resolveLocalTime("2026-11-01", time, "America/New_York");
      const values = resolved.kind === "exact" ? [resolved.value] : resolved.kind === "ambiguous" ? [resolved.earlier, resolved.later] : [];
      expect(values.length, time).toBeGreaterThan(0);
      for (const value of values) expect(() => parseZonedMinute(value, "America/New_York")).not.toThrow();
    }
  });
});

describe("time drafts", () => {
  it("builds duration-only, unknown and date-plan time without inventing clock times", () => {
    expect(buildTime({ ...emptyTimeDraft("duration", "2026-10-14", "Asia/Tokyo"), minutes: "20" })).toEqual({ ok: true, value: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 } });
    expect(buildTime(emptyTimeDraft("unknown", "2026-10-14", "Asia/Tokyo"))).toEqual({ ok: true, value: { kind: "unknown", local_date: "2026-10-14" } });
    expect(buildTime(emptyTimeDraft("date", "2026-10-14", "Asia/Tokyo"))).toEqual({ ok: true, value: { kind: "date", local_date: "2026-10-14", estimated_minutes: null } });
    expect(buildTime({ ...emptyTimeDraft("date", "2026-10-14", "Asia/Tokyo"), minutes: "30" })).toEqual({ ok: true, value: { kind: "date", local_date: "2026-10-14", estimated_minutes: 30 } });
  });
  it("refuses minutes outside whole 1..1440 and a missing date", () => {
    for (const minutes of ["", "0", "1441", "20.5", "-5", "abc", "1e2"]) {
      const built = buildTime({ ...emptyTimeDraft("duration", "2026-10-14", "Asia/Tokyo"), minutes });
      expect(built.ok, minutes).toBe(false);
      if (!built.ok) expect(built.errors.minutes).toBeTruthy();
    }
    expect(parseMinutes(" 45 ")).toBe(45);
    expect(buildTime({ ...emptyTimeDraft("date", "2026-10-14", "Asia/Tokyo"), minutes: "x" })).toMatchObject({ ok: false, errors: { minutes: expect.any(String) } });
    expect(buildTime({ ...emptyTimeDraft("duration", "", "Asia/Tokyo"), minutes: "20" })).toMatchObject({ ok: false, errors: { date: expect.any(String) } });
  });
  it("builds offset-qualified intervals and requires an explicit choice for a repeated time", () => {
    expect(buildTime(interval({}))).toEqual({ ok: true, value: { kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Tokyo" } });
    const york = interval({ startDate: "2026-11-01", startTime: "01:30", endDate: "2026-11-01", endTime: "03:00", timezone: "America/New_York" });
    const unresolved = buildTime(york);
    expect(unresolved).toMatchObject({ ok: false, errors: { start: expect.any(String) }, ambiguities: [{ field: "start", earlier: "2026-11-01T01:30:00-04:00", later: "2026-11-01T01:30:00-05:00" }] });
    expect(buildTime({ ...york, startChoice: "earlier" })).toMatchObject({ ok: true, value: { start: "2026-11-01T01:30:00-04:00", end: "2026-11-01T03:00:00-05:00" } });
    expect(buildTime({ ...york, startChoice: "later" })).toMatchObject({ ok: true, value: { start: "2026-11-01T01:30:00-05:00" } });
  });
  it("explains nonexistent, reversed, too long and unzoned intervals", () => {
    expect(buildTime(interval({ startDate: "2026-03-08", endDate: "2026-03-08", startTime: "02:30", endTime: "04:00", timezone: "America/New_York" }))).toMatchObject({ ok: false, errors: { start: expect.stringContaining("存在しません") } });
    expect(buildTime(interval({ endTime: "20:00" }))).toMatchObject({ ok: false, errors: { end: expect.any(String) } });
    expect(buildTime(interval({ endDate: "2026-11-15" }))).toMatchObject({ ok: false, errors: { end: expect.stringContaining("31日") } });
    expect(buildTime(interval({ timezone: "Asia/Nowhere" }))).toMatchObject({ ok: false, errors: { timezone: expect.any(String) } });
    expect(buildTime(interval({ startTime: "" }))).toMatchObject({ ok: false, errors: { start: expect.any(String) } });
  });
  it("prefills a correction from stored time, keeping the stored offset of a repeated time", () => {
    const stored = { kind: "interval" as const, start: "2026-11-01T01:30:00-05:00", end: "2026-11-01T02:30:00-05:00", timezone: "America/New_York", minutes: 60 };
    const draft = draftFromTime(stored, "Asia/Tokyo");
    expect(draft).toMatchObject({ mode: "interval", startDate: "2026-11-01", startTime: "01:30", startChoice: "later", endTime: "02:30", endChoice: "", timezone: "America/New_York" });
    expect(buildTime(draft)).toEqual({ ok: true, value: { kind: "interval", start: stored.start, end: stored.end, timezone: stored.timezone } });
    expect(draftFromTime({ kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, "Asia/Tokyo")).toMatchObject({ mode: "duration", date: "2026-10-14", minutes: "20" });
    expect(draftFromTime({ kind: "date", local_date: "2026-10-14", estimated_minutes: null }, "Asia/Tokyo")).toMatchObject({ mode: "date", minutes: "" });
  });
});

describe("Command payloads", () => {
  it("records a new duration-only Activity from three fields with no Task, Goal, kind or Domain required", () => {
    const content = buildContent({ title: " 散歩 ", time: { ...emptyTimeDraft("duration", "2026-10-14", "Asia/Tokyo"), minutes: "20" }, domains: [] });
    expect(content.ok).toBe(true);
    if (!content.ok) return;
    const payload = activityCreatePayload(key, content.value);
    expect(payload).toEqual({ operation_key: key, title: "散歩", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, domains: [] });
    expect(activityInputSchema.safeParse(payload).success).toBe(true);
    expect(buildContent({ title: "  ", time: emptyTimeDraft("unknown", "2026-10-14", "Asia/Tokyo"), domains: [] })).toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    expect(buildContent({ title: "", time: interval({}), domains: ["sleep"] }, false)).toMatchObject({ ok: true, value: { title: null } });
    expect(buildContent({ title: "あ".repeat(501), time: emptyTimeDraft("unknown", "2026-10-14", "Asia/Tokyo"), domains: [] })).toMatchObject({ ok: false, errors: { title: expect.any(String) } });
  });
  it("builds interval, multi-Domain and plan payloads the server schemas accept", () => {
    const walk = buildContent({ title: "散歩しながら学習", time: interval({}), domains: ["exercise", "learning"] });
    if (!walk.ok) throw new Error("expected valid content");
    expect(activityInputSchema.safeParse(activityCreatePayload(key, walk.value)).success).toBe(true);
    const correct = activityCorrectPayload(key, walk.value, id, "generic", [{ type: "activity", id, revision: 3 }]);
    expect(correct).toMatchObject({ activity_id: id, activity_kind: "generic", expected_revisions: [{ type: "activity", id, revision: 3 }] });
    expect(correctActivityInputSchema.safeParse(correct).success).toBe(true);
    const plan = buildContent({ title: "運動", time: { ...emptyTimeDraft("date", "2026-10-14", "Asia/Tokyo"), minutes: "30" }, domains: ["exercise"] });
    if (!plan.ok) throw new Error("expected valid plan");
    expect(scheduleInputSchema.safeParse(scheduleCreatePayload(key, plan.value)).success).toBe(true);
    // #97: a reserved plan sends no occupancy key; a background plan names it and drops the estimate.
    expect(scheduleCreatePayload(key, plan.value)).not.toHaveProperty("occupancy");
    expect(scheduleCreatePayload(key, plan.value, "reserved")).not.toHaveProperty("occupancy");
    const backdrop = scheduleCreatePayload(key, plan.value, "background");
    expect(backdrop).toMatchObject({ occupancy: "background", time: { kind: "date", local_date: "2026-10-14", estimated_minutes: null } });
    expect(scheduleInputSchema.safeParse(backdrop).success).toBe(true);
    expect(scheduleCreatePayload(key, walk.value, "background")).toMatchObject({ occupancy: "background", time: walk.value.time });
    // A protected slot names its own kind and drops the estimate the same way.
    const slot = scheduleCreatePayload(key, plan.value, "protected");
    expect(slot).toMatchObject({ occupancy: "protected", time: { kind: "date", estimated_minutes: null } });
    expect(scheduleInputSchema.safeParse(slot).success).toBe(true);
    expect(scheduleCreatePayload(key, walk.value, "protected")).toMatchObject({ occupancy: "protected", time: walk.value.time });
    // The occupancy choice alone makes the form unsaved, and its notes never offer recording as planned.
    const start = { title: "", time: emptyTimeDraft("date", "2026-10-14", "Asia/Tokyo"), domains: [] };
    expect(unsavedInput(start, start, false)).toBe(false);
    expect(unsavedInput(start, start, false, true)).toBe(true);
    expect(unsavedInput({ ...start, title: "勤務" }, start, false)).toBe(true);
    expect(unsavedInput({ ...start, title: "勤務" }, start, true, true)).toBe(false);
    expect(newPlanNotes("reserved").after).toContain("予定どおり記録");
    for (const kind of ["background", "protected"] as const) {
      expect(Object.values(newPlanNotes(kind)).join("")).not.toContain("予定どおり");
      expect(newPlanNotes(kind).after).toContain("実績は記録しません");
    }
    // Each kind that occupies no time has its own label; reserved time and an Activity have none.
    expect([planOccupancyLabel("background"), planOccupancyLabel("protected"), planOccupancyLabel("reserved"), planOccupancyLabel(null)])
      .toEqual(["勤務の背景（予定の時間に数えません）", "保護枠（予定の時間に数えません）", null, null]);
    // The form reads protected slots only for a complete interval, and leaves out the plan being corrected.
    const proposed = { ...emptyTimeDraft("interval", "2026-10-14", "Asia/Tokyo"), startTime: "21:00", endTime: "23:00" };
    const overlapUrl = new URL(protectedOverlapUrl(proposed, id)!, "http://lp2.invalid");
    expect(overlapUrl.pathname).toBe("/api/lp2/schedules");
    expect(Object.fromEntries(overlapUrl.searchParams)).toEqual({ protected_overlaps: "1", start: "2026-10-14T21:00:00+09:00", end: "2026-10-14T23:00:00+09:00", timezone: "Asia/Tokyo", exclude: id });
    expect(new URL(protectedOverlapUrl(proposed)!, "http://lp2.invalid").searchParams.has("exclude")).toBe(false);
    expect(protectedOverlapUrl({ ...proposed, endTime: "" })).toBeNull();
    expect(protectedOverlapUrl({ ...proposed, endTime: "20:00" })).toBeNull();
    expect(protectedOverlapUrl(emptyTimeDraft("date", "2026-10-14", "Asia/Tokyo"))).toBeNull();
    expect(protectedOverlapUrlOf({ kind: "date", local_date: "2026-10-14", estimated_minutes: null })).toBeNull();
    // Next-plan slots read each occupancy's active plans apart and list the reserved page first;
    // background plans fill what is left in their order, and anything left out is reported.
    const state = { from: "2026-10-14", to: "2026-10-20", tz: "Asia/Tokyo", domains: ["work" as const], status: "all" as const };
    expect(Object.fromEntries(new URLSearchParams(planQuery(state, "reserved", 4)))).toEqual({ from: "2026-10-14", to: "2026-10-20", tz: "Asia/Tokyo", domains: "work", limit: "4", types: "schedule", occupancy: "reserved" });
    const ok = (ids: string[], has_more = false) => ({ kind: "ok" as const, data: { items: ids, has_more } });
    expect(reservedThenBackground(ok(["b", "d"]), ok(["a", "c", "e"]), 4)).toEqual(ok(["b", "d", "a", "c"], true));
    expect(reservedThenBackground(ok(["b", "d"]), ok(["a"]), 4)).toEqual(ok(["b", "d", "a"]));
    expect(reservedThenBackground(ok(["b", "d", "f", "g"]), ok([]), 4)).toEqual(ok(["b", "d", "f", "g"]));
    expect(reservedThenBackground(ok(["b"], true), ok([]), 4)).toEqual(ok(["b"], true));
    expect(reservedThenBackground(ok([]), ok(["a"], true), 4)).toEqual(ok(["a"], true));
    const failed = { kind: "unknown" as const, message: "x" };
    expect(reservedThenBackground(ok(["b"]), null, 4)).toBeNull();
    expect(reservedThenBackground(null, failed, 4)).toBe(failed);
    expect(reservedThenBackground(failed, ok(["a"]), 4)).toBe(failed);
  });
  it("records from a plan as planned with no changes, or with only the changed duration", () => {
    const ref = { type: "schedule", id, revision: 1 };
    const asPlanned = recordFromPlanPayload(key, ref);
    expect(asPlanned).toEqual({ operation_key: key, schedule: ref });
    expect(recordFromScheduleInputSchema.safeParse(asPlanned).success).toBe(true);
    const changed = recordFromPlanPayload(key, ref, 20);
    expect(changed).toEqual({ operation_key: key, schedule: ref, changes: { duration_minutes: 20 } });
    expect(recordFromScheduleInputSchema.safeParse(changed).success).toBe(true);
  });
  it("shows before and after values of a correction and marks only what changed", () => {
    const after = buildContent({ title: "散歩", time: { ...emptyTimeDraft("duration", "2026-10-14", "Asia/Tokyo"), minutes: "25" }, domains: ["exercise"] });
    if (!after.ok) throw new Error("expected valid content");
    const rows = diffRows({ title: "散歩", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, domains: ["exercise"] }, after.value);
    expect(rows.map(row => [row.label, row.changed])).toEqual([["内容", false], ["時間", true], ["領域", false]]);
    expect(rows[1].before).toContain("20分");
    expect(rows[1].after).toContain("25分");
    expect(describeTime({ kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Tokyo" })).toContain("20:00〜20:30（Asia/Tokyo、30分）");
    expect(formatMinutes(30)).toBe("30分");
    expect(formatMinutes(90)).toBe("1時間30分");
    expect(formatMinutes(120)).toBe("2時間");
  });
  it("compares the time's instants and zone, not its text: a repeated hour moved to its later occurrence is a change, shown with offsets", () => {
    const york = "America/New_York";
    // As the plan or Activity read returns it, with the derived minutes.
    const stored = { kind: "interval" as const, start: "2026-11-01T01:10:00-04:00", end: "2026-11-01T01:40:00-04:00", timezone: york, minutes: 30 };
    const draft = draftFromTime(stored, "Asia/Tokyo");
    expect(draft).toMatchObject({ startChoice: "earlier", endChoice: "earlier" });
    const later = buildContent({ title: "夜更かし", time: { ...draft, startChoice: "later", endChoice: "later" }, domains: [] });
    if (!later.ok) throw new Error("expected valid content");
    expect(later.value.time).toEqual({ kind: "interval", start: "2026-11-01T01:10:00-05:00", end: "2026-11-01T01:40:00-05:00", timezone: york });
    const rows = diffRows({ title: "夜更かし", time: stored, domains: [] }, later.value);
    expect(rows.map(row => [row.label, row.changed])).toEqual([["内容", false], ["時間", true], ["領域", false]]);
    // The same wall times, zone and 30 minutes: the text names each occurrence and its offset.
    expect(rows[1].before).toContain("01:10（1回目・UTC-04:00）〜01:40（1回目・UTC-04:00）（America/New_York、30分）");
    expect(rows[1].after).toContain("01:10（2回目・UTC-05:00）〜01:40（2回目・UTC-05:00）（America/New_York、30分）");
    // Only the end moved: still a change, a 90-minute interval.
    const endOnly = buildContent({ title: "夜更かし", time: { ...draft, endChoice: "later" }, domains: [] });
    if (!endOnly.ok) throw new Error("expected valid content");
    expect(diffRows({ title: "夜更かし", time: stored, domains: [] }, endOnly.value)[1]).toMatchObject({ changed: true, after: expect.stringContaining("01:40（2回目・UTC-05:00）（America/New_York、1時間30分）") });
    expect(correctActivityInputSchema.safeParse(activityCorrectPayload(key, later.value, id, "generic", [{ type: "activity", id, revision: 1 }])).success).toBe(true);
    // A time that does not repeat carries no occurrence text.
    expect(describeTime({ kind: "interval", start: "2026-11-01T03:00:00-05:00", end: "2026-11-01T03:30:00-05:00", timezone: york })).not.toContain("回目");
  });
  it("does not count derived minutes, Domain order or an unchanged prefill as a change, and still marks every real change", () => {
    const stored = { title: "散歩しながら学習", time: { kind: "interval" as const, start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Tokyo", minutes: 30 }, domains: ["learning", "exercise"] as ("learning" | "exercise")[] };
    const same: Content = { title: "散歩しながら学習", time: { kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Tokyo" }, domains: ["exercise", "learning"] };
    const unchanged = diffRows(stored, same);
    expect(unchanged.map(row => row.changed)).toEqual([false, false, false]);
    expect(unchanged[2]).toMatchObject({ before: "運動・学習", after: "運動・学習" });
    // The correction form starts from the stored values: submitting it as is changes nothing.
    const prefilled = buildContent({ title: stored.title, time: draftFromTime(stored.time, "UTC"), domains: ["exercise", "learning"] });
    if (!prefilled.ok) throw new Error("expected valid content");
    expect(diffRows(stored, prefilled.value).some(row => row.changed)).toBe(false);
    // A zone the runtime spells another way is the same zone exactly when the server would store the same name.
    const alias = diffRows({ ...stored, time: { kind: "interval", start: "2026-07-01T12:00:00-04:00", end: "2026-07-01T12:30:00-04:00", timezone: "America/New_York" } },
      { ...same, time: { kind: "interval", start: "2026-07-01T12:00:00-04:00", end: "2026-07-01T12:30:00-04:00", timezone: "US/Eastern" } });
    expect(alias[1].changed).toBe(canonicalTimezone("US/Eastern") !== canonicalTimezone("America/New_York"));
    const changes: [Content, number][] = [
      [{ ...same, title: "散歩" }, 0],
      [{ ...same, domains: ["exercise"] }, 2],
      [{ ...same, time: { ...same.time, end: "2026-10-14T20:31:00+09:00" } as Content["time"] }, 1],
      [{ ...same, time: { kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Seoul" } }, 1],
      [{ ...same, time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 30 } }, 1],
    ];
    for (const [after, index] of changes) expect(diffRows(stored, after).map(row => row.changed)).toEqual([0, 1, 2].map(i => i === index));
    // Dated times compare their date and minutes; the same applies to plans.
    const plan = { title: "運動", time: { kind: "date" as const, local_date: "2026-10-14", estimated_minutes: null }, domains: [] };
    expect(diffRows(plan, { ...plan, time: { kind: "date", local_date: "2026-10-14", estimated_minutes: null } })[1].changed).toBe(false);
    expect(diffRows(plan, { ...plan, time: { kind: "date", local_date: "2026-10-14", estimated_minutes: 30 } })[1].changed).toBe(true);
    expect(diffRows(plan, { ...plan, time: { kind: "date", local_date: "2026-10-15", estimated_minutes: null } })[1].changed).toBe(true);
    expect(diffRows({ ...plan, title: null }, { ...plan, title: null, time: { kind: "unknown", local_date: "2026-10-14" } })[1].changed).toBe(true);
  });
});

describe("URL view state and return targets", () => {
  it("defaults to today in the selected zone", () => {
    expect(readViewState(params(""), now)).toEqual({ state: { from: "2026-10-15", to: "2026-10-15", tz: "Asia/Tokyo", domains: [], status: "active" }, notices: [] });
    expect(readViewState(params("tz=America/New_York"), now).state).toMatchObject({ from: "2026-10-14", to: "2026-10-14", tz: "America/New_York" });
    expect(readViewState(params("from=2026-10-10"), now).state).toMatchObject({ from: "2026-10-10", to: "2026-10-10" });
  });
  it("falls back with a notice for invalid values and caps the range at 31 days", () => {
    expect(readViewState(params("tz=Mars/Base"), now)).toMatchObject({ state: { tz: "Asia/Tokyo" }, notices: [expect.any(String)] });
    expect(readViewState(params("from=2026-10-20&to=2026-10-10"), now)).toMatchObject({ state: { from: "2026-10-15", to: "2026-10-15" }, notices: [expect.any(String)] });
    expect(readViewState(params("from=2026-10-01&to=2026-11-30"), now)).toMatchObject({ state: { from: "2026-10-01", to: "2026-10-31" }, notices: [expect.stringContaining("31日")] });
    expect(readViewState(params("from=2026-10-01&to=2026-10-31"), now).notices).toEqual([]);
    expect(readViewState(params("domains=learning,bogus,exercise,learning"), now)).toMatchObject({ state: { domains: ["exercise", "learning"] }, notices: [expect.any(String)] });
    expect(readViewState(params("status=deleted"), now)).toMatchObject({ state: { status: "active" }, notices: [expect.any(String)] });
    expect(readViewState(params("status=cancelled"), now).state.status).toBe("cancelled");
  });
  it("serializes the view canonically", () => {
    const state = readViewState(params("domains=learning,exercise&tz=UTC&to=2026-10-14&from=2026-10-13&status=all"), now).state;
    expect(viewQuery(state)).toBe("from=2026-10-13&to=2026-10-14&tz=UTC&domains=exercise%2Clearning&status=all");
    expect(viewQuery({ ...state, status: "active", domains: [] }, { mode: "plan", return: undefined })).toBe("from=2026-10-13&to=2026-10-14&tz=UTC&mode=plan");
  });
  it("accepts only implemented LP2 paths as return targets and rebuilds their query", () => {
    expect(safeReturn("/manage/calendar?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&domains=exercise", now)).toBe("/manage/calendar?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&domains=exercise");
    expect(safeReturn("/home?tz=UTC&from=2026-10-14&evil=1#frag", now)).toBe("/home?from=2026-10-14&to=2026-10-14&tz=UTC");
    expect(safeReturn("/records/new?mode=plan&tz=UTC&from=2026-10-14", now)).toBe("/records/new?from=2026-10-14&to=2026-10-14&tz=UTC&mode=plan");
    expect(safeReturn(`/records/schedule/${id}?from=2026-10-14`, now)).toBe(`/records/schedule/${id}?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo`);
    // Records, purchases, money, inventory and the food/household workspaces: the same validated rebuild, no mode outside /records/new.
    const tail = "?from=2026-10-14&to=2026-10-14&tz=UTC&domains=food";
    for (const path of ["/records", "/records/purchase/new", `/records/purchase/${id}`, `/records/purchase/${id.toUpperCase()}`, "/manage/money", "/manage/inventory", "/domains/food", "/domains/household", "/domains/sleep", `/records/sleep/${id}`, `/records/measurement/${id}`, "/manage/tasks", `/records/task/${id}`, `/records/routine/${id}`, "/domains/wardrobe", `/records/owned-item/${id}`, `/records/outfit/${id}`, `/records/wear/${id}`, `/records/care/${id}`]) {
      expect(safeReturn(`${path}?domains=food&tz=UTC&from=2026-10-14&mode=plan&x=1`, now), path).toBe(`${path}${tail}`);
    }
    for (const raw of [null, "", "home", "https://evil.example/home", "//evil.example/home", "/\\evil.example/home", "javascript:alert(1)", "/home\n", " /home", "/api/lp2/commands",
      "/records/activity/not-a-uuid", "/records/purchase/not-a-uuid", `/records/purchase/${id}x`, `/records/purchase/${id}/edit`, "/records/purchase", "/records/",
      "/records/care/not-a-uuid", `/records/outfit/${id}/edit`, "/domains/wardrobe/", "/domains", "/manage/money/x", "/manage/inventory/", "/legacy", "/home/../api/state", "/%2F%2Fevil.example", "/" + "a".repeat(1001)]) {
      expect(safeReturn(raw, now), String(raw)).toBeNull();
    }
  });
  it("carries the starting list with its filters and bounds detail/source return detours", () => {
    // Home and the root Time view are lists a detail may return to; Time links to no record itself.
    const home = safeReturn("/home?from=2026-10-14&to=2026-10-14&tz=UTC&domains=exercise", now)!;
    const time = safeReturn("/manage/time?from=2026-10-01&to=2026-10-07&tz=America%2FNew_York&domains=work,sleep", now)!;
    expect(time).toBe("/manage/time?from=2026-10-01&to=2026-10-07&tz=America%2FNew_York&domains=sleep%2Cwork");
    const state = readViewState(params("from=2026-10-14&to=2026-10-14&tz=UTC"), now).state;
    for (const list of [home, time]) {
      // plan -> linked actual -> related plan: every hop passes the same validated back target on.
      let back = list;
      for (const type of ["schedule", "activity", "schedule"] as const) {
        const href = new URL(detailHref(type, id, state, back), "http://lp2.invalid");
        back = safeReturn(href.searchParams.get("return"), now)!;
        expect(back, type).toBe(list);
      }
    }
    // A raw-source detour can return to this detail and then its original list, preserving the filters.
    expect(safeReturn(`/records/schedule/${id}?from=2026-10-14&return=${encodeURIComponent(home)}`, now)).toBe(`/records/schedule/${id}?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&return=${encodeURIComponent(home)}`);
    let nested = home;
    for (let i = 0; i < 8; i++) nested = `/records/schedule/${id}?return=${encodeURIComponent(nested)}`;
    let result = safeReturn(nested, now), hops = 0;
    while (result) { result = new URL(result, "http://lp2.invalid").searchParams.get("return"); if (result) hops++; }
    expect(hops).toBeLessThanOrEqual(3);
  });
  it("gives URLs of the same form one identity whatever their query text, and keeps real differences apart", () => {
    const identity = (href: string) => viewIdentity(new URL(href, "http://lp2.invalid"), now);
    const back = encodeURIComponent("/manage/time?tz=UTC&from=2026-10-14");
    const same = [
      ["/records/new", "/records/new?from=2026-10-15&to=2026-10-15&tz=Asia%2FTokyo"],
      ["/records/new?tz=UTC&from=2026-10-14", "/records/new?from=2026-10-14&to=2026-10-14&tz=UTC&mode=activity&x=1"],
      [`/records/new?mode=plan&tz=UTC&return=${back}&from=2026-10-14`, `/records/new?from=2026-10-14&to=2026-10-14&tz=UTC&mode=plan&return=${encodeURIComponent("/manage/time?from=2026-10-14&to=2026-10-14&tz=UTC")}`],
      ["/records/new?return=https%3A%2F%2Fevil.example", "/records/new"],
      ["/manage/calendar?domains=work,sleep&status=active", "/manage/calendar?domains=sleep%2Cwork"],
    ];
    for (const [a, b] of same) expect(identity(a), a).toBe(identity(b));
    const base = "/records/new?from=2026-10-14&to=2026-10-14&tz=UTC";
    for (const other of [`${base}&mode=plan`, "/records/new?from=2026-10-13&to=2026-10-14&tz=UTC", "/records/new?from=2026-10-14&to=2026-10-14&tz=America%2FNew_York",
      `${base}&return=${back}`, `${base}&domains=work`, "/manage/time?from=2026-10-14&to=2026-10-14&tz=UTC"]) {
      expect(identity(other), other).not.toBe(identity(base));
    }
  });
  it("keeps one shown-date clock for a page open across midnight: its spelled-out URL, bare URL and return target compare under it", () => {
    const url = (href: string) => new URL(href, "http://lp2.invalid");
    const before = new Date("2026-10-14T14:58:00Z"), after = new Date("2026-10-14T15:02:00Z"); // 23:58 and 00:02 in Tokyo
    const fresh = vi.fn(() => after);
    // The bare form was shown before midnight: it is the 2026-10-14 form.
    const shown: ShownClock = { now: before, identity: viewIdentity(url("/records/new"), before) };
    expect(shown.identity).toBe("/records/new?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo");
    // After midnight a fresh clock would call the bare URL another form: the defect the shown clock removes.
    expect(viewIdentity(url("/records/new"), after)).not.toBe(shown.identity);
    const homeBack = encodeURIComponent("/home?tz=Asia%2FTokyo");
    for (const same of ["/records/new", "/records/new?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo", "/records/new?tz=Asia%2FTokyo&to=2026-10-14&from=2026-10-14&mode=activity"]) {
      expect(clockFor(shown, null, url(same), fresh), same).toBe(shown);
    }
    expect(fresh).not.toHaveBeenCalled();
    // The bare return target is rebuilt under the same clock, so a form carrying it keeps its identity too.
    const withBack = clockFor(null, null, url(`/records/new?return=${homeBack}`), () => before);
    expect(clockFor(withBack, null, url(`/records/new?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&return=${encodeURIComponent("/home?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo")}`), fresh)).toBe(withBack);
    // Another view gets a fresh clock once; while it renders, the same candidate is reused rather than re-taken.
    const next = clockFor(shown, null, url("/records/new?from=2026-10-15&to=2026-10-15&tz=Asia%2FTokyo"), fresh);
    expect(next).not.toBe(shown);
    expect(next).toEqual({ now: after, identity: "/records/new?from=2026-10-15&to=2026-10-15&tz=Asia%2FTokyo" });
    expect(clockFor(shown, next, url("/records/new?to=2026-10-15&from=2026-10-15"), () => new Date(0))).toBe(next);
    expect(fresh).toHaveBeenCalledTimes(1);
    // A first page has no shown clock: it takes a fresh one.
    expect(clockFor(null, null, url("/home"), () => before)).toEqual({ now: before, identity: "/home?from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo" });
  });
  it("reads a bare resource page as its month up to today, so that period written out is the same view; other pages and explicit dates keep their meaning", () => {
    const url = (href: string) => new URL(href, "http://lp2.invalid");
    const before = new Date("2026-10-31T14:59:30Z"), after = new Date("2026-10-31T15:00:30Z"); // 23:59:30 on 31 October and 00:00:30 on 1 November in Tokyo
    const october = "from=2026-10-01&to=2026-10-31&tz=Asia%2FTokyo";
    for (const path of ["/records", "/records/purchase/new", `/records/purchase/${id}`, "/manage/money", "/manage/inventory", "/domains/food", "/domains/household"]) {
      expect(readPageState(path, params(""), now), path).toEqual({ state: { from: "2026-10-01", to: "2026-10-15", tz: "Asia/Tokyo", domains: [], status: "active" }, notices: [] });
      expect(readPageState(path, params("tz=America/New_York"), now).state, path).toMatchObject({ from: "2026-10-01", to: "2026-10-14" });
      // Bare, zone written out and month written out are one view; the shown day alone is another.
      for (const same of [`${path}?tz=Asia%2FTokyo`, `${path}?${october}`]) expect(viewIdentity(url(same), before), same).toBe(viewIdentity(url(path), before));
      expect(viewIdentity(url(`${path}?from=2026-10-31&to=2026-10-31&tz=Asia%2FTokyo`), before), path).not.toBe(viewIdentity(url(path), before));
      expect(safeReturn(path, before), path).toBe(`${path}?${october}`);
      // Explicit dates keep the core semantics: one written date is that day, an invalid period falls back to today with a notice.
      expect(readPageState(path, params("from=2026-10-10"), now).state, path).toMatchObject({ from: "2026-10-10", to: "2026-10-10" });
      expect(readPageState(path, params("from=2026-10-20&to=2026-10-10"), now), path).toMatchObject({ state: { from: "2026-10-15", to: "2026-10-15" }, notices: [expect.any(String)] });
    }
    // Across month-end the shown page keeps its October; a fresh clock would make the bare URL another view.
    const shown: ShownClock = { now: before, identity: viewIdentity(url("/records/purchase/new"), before) };
    expect(shown.identity).toBe(`/records/purchase/new?${october}`);
    expect(clockFor(shown, null, url(`/records/purchase/new?${october}`), () => after)).toBe(shown);
    expect(viewIdentity(url("/records/purchase/new"), after)).toBe("/records/purchase/new?from=2026-11-01&to=2026-11-01&tz=Asia%2FTokyo");
    // Home, the time views, the Activity form, plan details and anything not a resource path keep today.
    for (const path of ["/home", "/records/new", "/manage/time", "/manage/calendar", `/records/schedule/${id}`, `/records/activity/${id}`, "/records/purchase/not-a-uuid"]) {
      expect(readPageState(path, params(""), now), path).toEqual(readViewState(params(""), now));
    }
  });
});

describe("Home checks of the resources read", () => {
  const list = <T,>(items: T[], total = items.length) => ({ items, total, has_more: total > items.length });
  const totals = (unresolved: ResourceMoneyTotals["unresolved"] = { total: 0, unclassified_assigned: 0, amount_unallocated: 0 }): ResourceMoneyTotals =>
    ({ all_domains_total: 0, total: 0, named: { total: 0, single_domain: 0, multi_domain_unallocated: 0, by_domain: {} }, unresolved, unknown_account_amount: 0 });
  const stock = (n: number, unknown = 0): ResourceInventory => ({ product_id: `p${n}`, name: `品${n}`, unit: "個", product_kind: "material", domains: ["food"],
    ref: { type: "product", id: `p${n}`, revision: 1 }, state_ref: { type: "inventory_state", id: `s${n}`, revision: 1 }, tracking: "tracked", sources: list([]),
    stock: { base: null, current: { status: "not_observed", quantity: null, level: null, computed_quantity: null }, reasons: ["no_observation"],
      post_base: { count: 0, known_delta: "0", unknown_quantity_count: 0, receive_count: 0, outflow_count: 0 }, unresolved_count: 0, covered_count: 0, historical_count: 0,
      recorded: { count: 1 + unknown, known_delta: "1", unknown_quantity_count: unknown }, opening: "unknown" } });
  const view = (patch: Partial<ResourceView> = {}): ResourceView => ({
    period: { from: "2026-10-15", to: "2026-10-15", timezone: "Asia/Tokyo" },
    scope: { domains: [], limit: 6, currency: "JPY", money_date_basis: "purchase_date", inventory: "observation_and_recorded_change" },
    purchases: list([]), undated_purchases: list([]),
    money: { dated: { totals: totals(), transactions: list([]) }, undated: { totals: totals(), transactions: list([]) } },
    inventory: list([stock(1)]), ...patch,
  });
  const keys = (resources: ResourceView) => resourceChecks(resources).map(check => check.key);
  it("finds nothing only when every reported total is clear and every stock row was read", () => {
    expect(resourceChecks(view())).toEqual([]);
  });
  it("reports offsetting unresolved parts whose net is zero, with both parts", () => {
    const offsetting = { total: 0, unclassified_assigned: 300, amount_unallocated: -300 };
    expect(hasUnresolved(offsetting)).toBe(true);
    const checks = resourceChecks(view({ money: { dated: { totals: totals(offsetting), transactions: list([]) }, undated: { totals: totals(), transactions: list([]) } } }));
    expect(checks.map(check => check.key)).toEqual(["unresolved"]);
    expect(checks[0].text).toContain("未分類の明細300円");
    expect(checks[0].text).toContain("明細に配分していない金額−300円");
  });
  it("keeps undated unresolved money visible when a Domain filter leaves no undated purchase", () => {
    const filtered = view({ scope: { ...view().scope, domains: ["food"] }, undated_purchases: list([], 0),
      money: { dated: { totals: totals(), transactions: list([]) }, undated: { totals: totals({ total: 500, unclassified_assigned: 500, amount_unallocated: 0 }), transactions: list([]) } } });
    expect(keys(filtered)).toEqual(["unresolved-undated"]);
    expect(resourceChecks(filtered)[0]).toMatchObject({ target: "money", text: expect.stringContaining("500円") });
  });
  it("never reads stock beyond the inventory rows as clear", () => {
    const capped = view({ inventory: list([stock(1), stock(2)], 9) });
    expect(keys(capped)).toEqual(["stock-unchecked"]);
    expect(resourceChecks(capped)[0]).toMatchObject({ target: "inventory", text: expect.stringContaining("9品目のうち7品目") });
    expect(keys(view({ inventory: list([stock(1), stock(2, 1)], 9) }))).toEqual(["stock", "stock-unchecked"]);
  });
  it("names an inconsistent current amount as a check, never as negative stock", () => {
    const inconsistent = stock(3);
    inconsistent.stock = { ...inconsistent.stock, current: { status: "inconsistent", quantity: null, level: null, computed_quantity: "-1" }, reasons: ["negative_result"] };
    expect(keys(view({ inventory: list([stock(1), inconsistent]) }))).toEqual(["stock-inconsistent"]);
    expect(resourceChecks(view({ inventory: list([inconsistent]) }))[0].text).not.toContain("-1");
  });
});

describe("display helpers", () => {
  it("formats exact amounts and decimal quantities without rounding, and names every implemented destination", () => {
    expect(formatYen(1000)).toBe("1,000円");
    expect(formatYen(0)).toBe("0円");
    expect(formatYen(-200)).toBe("−200円");
    expect(formatYen(Number.MAX_SAFE_INTEGER)).toBe("9,007,199,254,740,991円");
    for (const [raw, shown] of [["2.000000", "2"], ["2.500000", "2.5"], ["0.000001", "0.000001"], ["0.000000", "0"], ["10", "10"], ["100.000000", "100"], ["1.234567", "1.234567"]]) {
      expect(formatQuantity(raw), raw).toBe(shown);
    }
    // Anything not a plain decimal is shown as given, never parsed into a number.
    expect(formatQuantity("1e3")).toBe("1e3");
    const labels = ["/home", "/records", "/records/new", "/records/purchase/new", `/records/purchase/${id}`, `/records/activity/${id}`, `/records/schedule/${id}`,
      "/manage/calendar", "/manage/time", "/manage/money", "/manage/inventory", "/domains/food", "/domains/household", "/capture", "/records/review", "/settings", "/settings/connections", "/manage/products"].map(destinationLabel);
    expect(labels).toEqual(["ホーム", "記録", "記録の入力", "購入の記録", "購入の詳細", "活動の詳細", "予定の詳細", "予定", "時間", "お金", "在庫", "食事", "日用品", "取り込み", "確認待ち", "表示と許可", "取得元と許可", "品目の整理"]);
    expect(destinationLabel("/somewhere")).toBe("次の画面");
  });
});

describe("timeline pages", () => {
  const item = (n: number, revision = 1, day = "2026-10-14"): TimelineItem => {
    const start = `${day}T10:${String(n).padStart(2, "0")}:00+09:00`, end = `${day}T10:${String(n + 1).padStart(2, "0")}:00+09:00`;
    const itemId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    return { type: "activity", id: itemId, revision, status: "active", certainty: "user_confirmed", title: `項目${n}`, activity_kind: "generic", time: { kind: "interval", start, end, timezone: "Asia/Tokyo", minutes: 1 }, domains: [], occupancy: null, day, ref: { type: "activity", id: itemId, revision } };
  };
  const keys = (items: TimelineItem[]) => items.map(entry => `${entry.type}-${entry.id}`);
  it("keeps one entry per record at its newest revision, in the next page's position, without summing anything", () => {
    const first = [item(0), item(1), item(2)];
    // Item 0 was corrected to a later position after the first page was read; it comes back on page two.
    const moved = { ...item(0, 2), time: { kind: "interval" as const, start: "2026-10-14T11:30:00+09:00", end: "2026-10-14T11:31:00+09:00", timezone: "Asia/Tokyo", minutes: 1 } };
    const merged = mergeTimelinePages(first, [item(3), moved]);
    expect(keys(merged)).toEqual(keys([item(1), item(2), item(3), item(0)]));
    expect(new Set(keys(merged)).size).toBe(merged.length);
    expect(merged[merged.length - 1]).toBe(moved);
    expect(merged.filter(entry => entry.id === item(0).id)).toEqual([moved]);
    // The same type and id is one record; another type with the same id is not.
    const plan = { ...item(5), type: "schedule" as const };
    expect(mergeTimelinePages([item(5)], [plan])).toHaveLength(2);
  });
  it("drops a copy that is not newer and keeps the earlier entry and its place", () => {
    const shown = [item(0, 3), item(1)];
    expect(mergeTimelinePages(shown, [item(0, 2), item(2)])).toEqual([item(0, 3), item(1), item(2)]);
    expect(mergeTimelinePages(shown, [item(0, 3)])).toEqual(shown);
    // Days stay in order, so a day heading is never split.
    const days = mergeTimelinePages([item(0), item(1, 1, "2026-10-15")], [item(2, 1, "2026-10-15"), { ...item(0, 2, "2026-10-16") }]).map(entry => entry.day);
    expect(days).toEqual(["2026-10-15", "2026-10-15", "2026-10-16"]);
  });
  it("keeps one entry when the same object is on both pages, so merging a page with itself changes nothing", () => {
    const shared = item(1), page = [item(0), shared, item(2)];
    const merged = mergeTimelinePages(page, [shared, item(3)]);
    expect(keys(merged)).toEqual(keys([item(0), item(1), item(2), item(3)]));
    expect(merged.filter(entry => entry === shared)).toHaveLength(1);
    expect(merged[1]).toBe(shared);
    const self = mergeTimelinePages(page, page);
    expect(self).toHaveLength(page.length);
    self.forEach((entry, index) => expect(entry).toBe(page[index]));
    expect(mergeTimelinePages(self, page)).toEqual(page);
  });
});

describe("record status, certainty and exclusions", () => {
  const statuses = ["active", "cancelled", "deleted"], certainties = ["unknown", "estimated", "observed", "user_confirmed"];
  it("describes inclusion exactly as the canonical rule counts it, for every status and certainty", () => {
    for (const status of statuses) for (const certainty of certainties) {
      const record = { status, certainty }, excluded = { cancelled: 0, not_user_confirmed: 0 };
      const counted = countsAsConfirmed(record, excluded), inclusion = inclusionOf(record);
      expect(inclusion === "counted", `${status}/${certainty}`).toBe(counted);
      expect(inclusion === "not_active", `${status}/${certainty}`).toBe(excluded.cancelled === 1);
      expect(inclusion === "not_user_confirmed", `${status}/${certainty}`).toBe(excluded.not_user_confirmed === 1);
      // Only a counted record is ever described as included, and only an uncounted active one is badged.
      for (const series of ["actual", "plan"] as const) expect(inclusionText(record, series).includes("含めます"), `${status}/${certainty}`).toBe(counted);
      expect(unconfirmedBadge(record) !== null, `${status}/${certainty}`).toBe(inclusion === "not_user_confirmed");
    }
  });
  it("keeps status and certainty apart and never labels unconfirmed certainty as confirmed or as a plan estimate", () => {
    expect(inclusionText({ status: "active", certainty: "user_confirmed" }, "actual")).toBe("有効（時間の集計に含めます）");
    expect(inclusionText({ status: "active", certainty: "estimated" }, "actual")).toBe("有効・本人の確認なし（時間の集計に含めません）");
    expect(inclusionText({ status: "active", certainty: "observed" }, "plan")).toBe("有効・本人の確認なし（予定の集計に含めません）");
    expect(inclusionText({ status: "cancelled", certainty: "estimated" }, "actual")).toBe("取消済み（時間の集計に含めません）");
    expect(certaintyLabel("user_confirmed")).toBe("本人が確認した記録");
    expect(certaintyLabel("estimated")).toBe("推定の記録（本人の確認なし）");
    expect(certaintyLabel("observed")).toBe("観測の記録（本人の確認なし）");
    // An unrecognised value is shown as unknown, never as confirmed.
    for (const certainty of ["unknown", "bogus"]) expect(certaintyLabel(certainty)).toBe("確かさ不明の記録（本人の確認なし）");
    for (const certainty of certainties) expect(certaintyLabel(certainty)).not.toContain("見積");
    expect(unconfirmedBadge({ status: "active", certainty: "estimated" })).toBe("本人の確認なし（推定）・集計外");
  });
  it("shows an estimated 45-minute Activity as an excluded record, not as zero confirmed minutes, in both series", () => {
    const day = "2026-10-14", windows = dayWindows(day, day, "Asia/Tokyo");
    const row = (id: string, certainty: string, status = "active"): TimedActivity => ({ id, revision: 1, status, certainty, activity_kind: "generic", time_kind: "duration", start: null, end: null, local_date: day, duration_minutes: 45, domains: [] });
    const actual = summarizeTime([row("a", "estimated"), row("b", "user_confirmed", "cancelled")], windows, "Asia/Tokyo", null);
    expect(actual.totals).toMatchObject({ duration_only_minutes: 0, recorded_count: 0 });
    expect(actual.excluded).toEqual({ cancelled: 1, not_user_confirmed: 1 });
    expect(exclusionNotes(actual.excluded, "記録")).toEqual(["本人の確認がない記録1件（推定・観測・確かさ不明）は数えていません。", "取消済みなど有効でない記録1件は数えていません。"]);
    const plan = summarizeTime([row("c", "observed"), row("d", "unknown"), row("e", "user_confirmed")], windows, "Asia/Tokyo", null, "schedule");
    expect(plan.totals).toMatchObject({ duration_only_minutes: 45, recorded_count: 1 });
    expect(exclusionNotes(plan.excluded, "予定")).toEqual(["本人の確認がない予定2件（推定・観測・確かさ不明）は数えていません。"]);
    expect(exclusionNotes({ cancelled: 0, not_user_confirmed: 0 }, "実績")).toEqual([]);
    expect(exclusionNotes({ cancelled: 0, not_user_confirmed: 0, background: 2 }, "予定")).toEqual(["勤務の背景・保護枠の予定2件は、時間を占有しないため予定の時間に数えていません。"]);
    expect(exclusionNotes({ cancelled: 0, not_user_confirmed: 0, background: 0 }, "予定")).toEqual([]);
  });
  it("reads an empty coverage list as missing coverage information, not as hand entry", () => {
    const [none] = coverageLines([]);
    expect(none).toContain("取得範囲を確認できる情報がありません");
    expect(none).not.toMatch(/手で記録したものだけです|外部から取得した範囲はありません/);
    expect(coverageLines([{ from_date: "2026-10-01", to_date: "2026-10-14", state: "partial" }])[0]).toContain("一部だけ取得");
    expect(coverageLines([{ from_date: "2026-10-01", to_date: "2026-10-01", state: "other" }])[0]).toContain("状態不明");
  });
});

describe("response classification", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("separates definite refusals from an unknown outcome", () => {
    expect(classify(200, { activity_id: id })).toEqual({ kind: "ok", data: { activity_id: id } });
    expect(classify(401, { code: "UNAUTHENTICATED" })).toEqual({ kind: "unauthenticated" });
    expect(classify(404, { code: "not_found", message: "活動が見つかりません。" })).toEqual({ kind: "not_found", message: "活動が見つかりません。" });
    expect(classify(409, { code: "revision_conflict", message: "版" })).toEqual({ kind: "rejected", status: 409, code: "revision_conflict", message: "版" });
    expect(classify(422, null)).toMatchObject({ kind: "rejected", status: 422, code: "rejected" });
    // The login limiter's refusal keeps its own message for the login form.
    expect(classify(429, { code: "RATE_LIMITED", message: "少し待ってから" })).toEqual({ kind: "rejected", status: 429, code: "RATE_LIMITED", message: "少し待ってから" });
    for (const status of [500, 502, 503]) expect(classify(status, { code: "SERVICE_UNAVAILABLE" }).kind).toBe("unknown");
  });
  it("never manufactures the canonical not_found from a 404 without it", () => {
    for (const body of [null, {}, { code: "NOT_FOUND" }, { message: "Not Found" }]) {
      expect(classify(404, body), JSON.stringify(body)).toMatchObject({ kind: "rejected", status: 404 });
    }
  });
  it("lets only the Commands' own refusals settle a key; the allow-list is what the server rules really throw", () => {
    // Real refusals of the Activity/Schedule Command rules, as failure() would send them.
    const thrown = (work: () => unknown) => { try { work(); } catch (error) { if (error instanceof DomainError) return classify(error.status, { code: error.code, message: error.message }); throw error; } throw new Error("expected a refusal"); };
    const ref = { type: "activity", id, revision: 2 };
    const domain = [
      thrown(() => parse(activityInputSchema, {})),
      thrown(() => parseZonedMinute("2026-11-01T01:30:00+09:00", "America/New_York")),
      thrown(() => parseZonedMinute("2026-11-01 01:30", "America/New_York")),
      thrown(() => canonicalTimezone("Mars/Base")),
      thrown(() => checkLocalDate("2026-02-30")),
      thrown(() => checkLocalDate("2300-01-01")),
      thrown(() => normalizeInterval({ kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T19:00:00+09:00", timezone: "Asia/Tokyo" })),
      thrown(() => assertRevisions([ref], [{ ...ref, revision: 1 }])),
      thrown(() => assertRevisable(2147483647)),
      classify(404, { code: "not_found", message: "活動が見つかりません。" }),
      classify(409, { code: "operation_conflict", message: "" }), classify(409, { code: "activity_conflict", message: "" }), classify(409, { code: "schedule_conflict", message: "" }),
      classify(422, { code: "invalid_activity_kind", message: "" }), classify(422, { code: "unsupported_timezone", message: "" }),
    ];
    for (const outcome of domain) {
      expect(isDomainRefusal(outcome), JSON.stringify(outcome)).toBe(true);
      expect(settles(outcome)).toBe(true);
      expect(commandOutcome(outcome)).toBe(outcome);
    }
    // Refusals before or outside the Command (route, origin, size, proxy, missing route) and codes
    // under another status say nothing about an earlier send of the same key.
    const other: Outcome<unknown>[] = [
      classify(403, { code: "ORIGIN_REJECTED", message: "" }), classify(403, { code: "LOCAL_ONLY", message: "" }), classify(404, null), classify(404, { code: "NOT_FOUND" }),
      classify(408, null), classify(413, { code: "TOO_LARGE", message: "" }), classify(415, { code: "CONTENT_TYPE", message: "" }), classify(429, { code: "RATE_LIMITED", message: "" }), classify(429, null),
      classify(422, { code: "INVALID_JSON", message: "" }), classify(422, { code: "INVALID_COMMAND", message: "" }), classify(422, null),
      classify(409, { code: "idempotency_conflict", message: "" }), classify(409, { code: "proxy_conflict", message: "" }), classify(409, null),
      classify(422, { code: "revision_conflict", message: "" }), classify(409, { code: "invalid_input", message: "" }), classify(400, { code: "not_found", message: "" }),
    ];
    for (const outcome of other) {
      expect(isDomainRefusal(outcome), JSON.stringify(outcome)).toBe(false);
      expect(settles(outcome)).toBe(false);
      expect(commandOutcome(outcome).kind, JSON.stringify(outcome)).toBe("unknown");
    }
  });
  it("lets every refusal the purchase service throws settle a key, read from its source; the read-only summary's refusal is not a Command's", () => {
    // The purchase Commands throw from the service and from the shared amount calculation it calls.
    const source = ["../../src/lp2/service.ts", "../../src/lp2/purchase-amounts.ts"].map(path => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");
    const thrown = [...source.matchAll(/(fail|new DomainError)\("([a-z_]+)",\s*"[^"]*"(?:,\s*(\d{3}))?\)/g)]
      .map(([, how, code, status]) => ({ code, status: Number(status ?? (how === "fail" ? 409 : 422)) }));
    expect(thrown.map(entry => entry.code)).toEqual(expect.arrayContaining(["invalid_amount", "not_found", "product_conflict", "purchase_conflict", "inventory_reconciliation_required",
      "inventory_context_required", "invalid_stock_effect", "unsupported_refund", "refund_exceeds_original", "invalid_refund_allocation", "refund_allocation_exceeded", "summary_overflow"]));
    expect(thrown.map(entry => entry.code)).not.toContain("stock_conflict");
    for (const { code, status } of thrown) {
      const outcome = classify(status, { code, message: "" });
      expect(isDomainRefusal(outcome), `${status} ${code}`).toBe(code !== "summary_overflow");
    }
    // The same codes under another status, and the summary's own refusal, say nothing about an earlier send.
    for (const outcome of [classify(422, { code: "purchase_conflict", message: "" }), classify(422, { code: "stock_conflict", message: "" }), classify(409, { code: "invalid_amount", message: "" }),
      classify(409, { code: "unsupported_refund", message: "" }), classify(422, { code: "summary_overflow", message: "" }), classify(503, { code: "LP2_SETUP_REQUIRED", message: "" })]) {
      expect(settles(outcome), JSON.stringify(outcome)).toBe(false);
      expect(commandOutcome(outcome).kind).toBe("unknown");
    }
  });
  it("treats a failed network request as an unknown outcome, not a refusal", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("network down"); });
    expect((await sendCommand("activity.create", {})).kind).toBe("unknown");
    vi.stubGlobal("fetch", async () => new Response("not json", { status: 502 }));
    expect((await sendCommand("activity.create", {})).kind).toBe("unknown");
    let sent: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => { sent = init; return new Response(JSON.stringify({ activity_id: id, refs: [] }), { status: 200 }); });
    expect(await sendCommand("activity.create", { operation_key: key })).toEqual({ kind: "ok", data: { activity_id: id, refs: [] } });
    expect(JSON.parse(String(sent?.body))).toEqual({ kind: "activity.create", payload: { operation_key: key } });
    expect(sent?.method).toBe("POST");
  });
  it("treats a successful answer whose body cannot be read as unknown; a refusal without a body refuses a read but leaves a Command unknown", async () => {
    vi.stubGlobal("fetch", async () => new Response("{\"activity_id\":", { status: 200 }));
    expect((await sendCommand("activity.create", { operation_key: key })).kind).toBe("unknown");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    expect((await sendCommand("activity.create", { operation_key: key })).kind).toBe("unknown");
    vi.stubGlobal("fetch", async () => new Response("", { status: 409 }));
    expect(await getJson("/api/lp2/activities?id=" + id)).toMatchObject({ kind: "rejected", status: 409, code: "rejected" });
    expect((await sendCommand("activity.create", { operation_key: key })).kind).toBe("unknown");
    // A missing route answers with an HTML page: not the canonical not_found, and not a Command refusal.
    vi.stubGlobal("fetch", async () => new Response("<!DOCTYPE html><title>404</title>", { status: 404, headers: { "content-type": "text/html" } }));
    expect(await getJson("/api/lp2/activities?id=" + id)).toMatchObject({ kind: "rejected", status: 404 });
    expect((await sendCommand("activity.create", { operation_key: key })).kind).toBe("unknown");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "not_found", message: "活動が見つかりません。", request_id: key }), { status: 404 }));
    expect(await getJson("/api/lp2/activities?id=" + id)).toEqual({ kind: "not_found", message: "活動が見つかりません。" });
    expect(await sendCommand("activity.correct", { operation_key: key })).toEqual({ kind: "not_found", message: "活動が見つかりません。" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "revision_conflict", message: "版", request_id: key }), { status: 409 }));
    expect(await sendCommand("activity.correct", { operation_key: key })).toMatchObject({ kind: "rejected", status: 409, code: "revision_conflict" });
    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));
    expect((await sendCommand("activity.create", { operation_key: key })).kind).toBe("unauthenticated");
  });
  it("sends the same bytes for every resend, and only a stored result or a domain refusal settles a pending key", () => {
    const payload = { operation_key: key, title: "散歩", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, domains: [] };
    expect(commandBody("activity.create", payload)).toBe(commandBody("activity.create", JSON.parse(JSON.stringify(payload))));
    expect(JSON.parse(commandBody("activity.create", payload))).toEqual({ kind: "activity.create", payload });
    expect(settles({ kind: "ok", data: null })).toBe(true);
    expect(settles({ kind: "rejected", status: 409, code: "revision_conflict", message: "" })).toBe(true);
    expect(settles({ kind: "not_found", message: "" })).toBe(true);
    // A 401 or an unknown answer says nothing about an earlier send of the same key.
    expect(settles({ kind: "unauthenticated" })).toBe(false);
    expect(settles({ kind: "unknown", message: "" })).toBe(false);
  });
});

describe("purchase Command refusals from the real service (embedded database)", () => {
  let store: EmbeddedLp2Store;
  let service: Lp2Service;
  beforeAll(async () => { store = new EmbeddedLp2Store(); await store.initialize(); service = new Lp2Service(store); }, 60_000);
  afterAll(async () => { await store?.close(); });
  const purchase = (operationKey = randomUUID()) => ({ operation_key: operationKey, title: "混在した購入", purchased_on: "2026-10-14", lines: [
    { name: "米", unit: "袋", product_kind: "material" as const, quantity: 1, amount: 800, domains: ["food" as const] },
    { name: "洗剤", unit: "本", product_kind: "prepared" as const, quantity: 1, amount: 200, domains: ["household" as const] },
  ] });
  /** What the Command route answers for a refusal the purchase rules really throw. */
  const refused = async (work: () => Promise<unknown>) => {
    try { await work(); } catch (error) { if (error instanceof DomainError) return classify(error.status, { code: error.code, message: error.message }); throw error; }
    throw new Error("expected a refusal");
  };
  it("classifies each real refusal of purchase create/cancel/refund as settling, with the code the allow-list names", async () => {
    const owner = randomUUID();
    const request = purchase();
    const created = await service.createPurchase(owner, request);
    const facts = await service.getPurchase(owner, created.purchase_id);
    const rice = facts.lines.find(line => line.amount === 800)!;
    const riceAllocation = facts.allocations.find(allocation => allocation.purchase_line_id === rice.id)!;
    // A purchase whose received Product was later observed: staged refusal until line/movement matching exists.
    const observed = await service.createPurchase(owner, purchase());
    const observedLine = (await service.getPurchase(owner, observed.purchase_id)).lines[0];
    const inventory = new Lp2InventoryService(store), current = await inventory.getInventory(owner, observedLine.product_id);
    const snapshot = { action: "observation.record_current", product_id: observedLine.product_id, value: { kind: "exact", quantity: 1 } } as const;
    await inventory.recordCurrentObservation(owner, { operation_key: randomUUID(), product_id: observedLine.product_id, covers_all_recorded_actuals: true, value: snapshot.value, expected_revisions: current.refs,
      impact_acknowledgement: (await inventory.previewImpact(owner, snapshot)).acknowledgement });
    // A purchase already cancelled.
    const gone = await service.createPurchase(owner, purchase());
    const cancelled = await service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: gone.purchase_id, expected_revisions: gone.refs });
    const max = Number.MAX_SAFE_INTEGER;
    const outcomes: [string, Outcome<unknown>][] = [
      ["invalid_input", await refused(() => service.createPurchase(owner, { ...purchase(), lines: [] }))],
      ["invalid_amount", await refused(() => service.createPurchase(owner, { ...purchase(), lines: request.lines.map(line => ({ ...line, amount: max })) }))],
      ["operation_conflict", await refused(() => service.createPurchase(owner, { ...request, title: "別の内容" }))],
      ["product_conflict", await refused(() => service.createPurchase(owner, { ...purchase(), lines: [{ ...request.lines[0], product_id: rice.product_id, name: "別の米" }] }))],
      ["not_found", await refused(() => service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: randomUUID(), expected_revisions: [] }))],
      ["revision_conflict", await refused(() => service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: created.purchase_id, expected_revisions: created.refs.slice(1) }))],
      ["inventory_reconciliation_required", await refused(() => service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: observed.purchase_id, expected_revisions: observed.refs }))],
      ["inventory_context_required", await refused(() => service.createPurchase(owner, { ...purchase(), lines: [{ ...request.lines[0], name: observedLine.name, unit: observedLine.unit, product_kind: observedLine.product_kind as "material", product_id: observedLine.product_id }] }))],
      ["invalid_stock_effect", await refused(() => service.createPurchase(owner, { ...purchase(), lines: [{ ...request.lines[0], product_kind: "durable", stock_effect: "receive" }] }))],
      ["purchase_conflict", await refused(() => service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: gone.purchase_id, expected_revisions: cancelled.refs.filter(ref => ref.id === gone.purchase_id) }))],
      ["refund_exceeds_original", await refused(() => service.refund(owner, { operation_key: randomUUID(), transaction_id: created.transaction_id, amount: 1001, expected_revisions: created.refs }))],
      ["invalid_refund_allocation", await refused(() => service.refund(owner, { operation_key: randomUUID(), transaction_id: created.transaction_id, amount: 100, allocations: [{ allocation_id: riceAllocation.id, amount: 50 }], expected_revisions: created.refs }))],
      ["refund_allocation_exceeded", await refused(() => service.refund(owner, { operation_key: randomUUID(), transaction_id: created.transaction_id, amount: 900, allocations: [{ allocation_id: riceAllocation.id, amount: 900 }], expected_revisions: created.refs }))],
    ];
    for (const [code, outcome] of outcomes) {
      expect(outcome, code).toMatchObject(code === "not_found" ? { kind: "not_found" } : { kind: "rejected", code });
      expect(isDomainRefusal(outcome), code).toBe(true);
      expect(settles(outcome), code).toBe(true);
      expect(commandOutcome(outcome), code).toBe(outcome);
    }
    // None of the refused operations stored anything: the first purchase is unchanged and its key still replays it.
    expect(await service.getPurchase(owner, created.purchase_id)).toEqual(facts);
    expect(await service.createPurchase(owner, request)).toEqual(created);
  }, 60_000);
});
