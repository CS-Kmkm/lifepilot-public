import { describe, expect, it } from "vitest";
import {
  activityCreatePayload, buildEntryContent, buildEntryTime, buildTime, emptyEntryDraft, emptyTimeDraft, entryDraftFromTime, entryPreview, entryProtectedOverlapUrl, entryShape,
  sameTime, scheduleCreatePayload, type EntryOptions, type EntryTimeDraft, type TimeDraft,
} from "../../src/features/lp2/drafts";
import type { ActivityTime } from "../../src/features/lp2/api";
import { activityInputSchema } from "../../src/lp2/activity";
import { scheduleInputSchema } from "../../src/lp2/schedule";

// #211: the Activity and plan forms derive the kind of time from the filled fields. For the same facts the result
// must be exactly what the old mode choice (TimeDraft + buildTime) built, so the Commands receive the same payloads.
const day = "2026-10-14";
const activity: EntryOptions = { variant: "activity" };
const plan: EntryOptions = { variant: "plan" };
const entry = (patch: Partial<EntryTimeDraft>): EntryTimeDraft => ({ ...emptyEntryDraft(day, "Asia/Tokyo"), ...patch });
const old = (patch: Partial<TimeDraft>, mode: TimeDraft["mode"] = "interval"): TimeDraft => ({ ...emptyTimeDraft(mode, day, "Asia/Tokyo"), ...patch });
const value = (built: ReturnType<typeof buildEntryTime>) => { if (!built.ok) throw new Error(JSON.stringify(built.errors)); return built.value; };

describe("the kind of time follows the filled fields", () => {
  it("names the shape of each combination", () => {
    expect(entryShape(entry({ startTime: "09:00", endTime: "10:00" }), activity)).toBe("interval");
    expect(entryShape(entry({ startTime: "09:00", endTime: "10:00", minutes: "15" }), activity)).toBe("interval");
    expect(entryShape(entry({ startTime: "09:00", minutes: "30" }), activity)).toBe("start-length");
    expect(entryShape(entry({ endTime: "10:00", minutes: "30" }), activity)).toBe("end-length");
    expect(entryShape(entry({ minutes: "30" }), activity)).toBe("duration");
    expect(entryShape(entry({}), activity)).toBe("missing");
    expect(entryShape(entry({ unknown: true, minutes: "30", startTime: "09:00" }), activity)).toBe("unknown");
    expect(entryShape(entry({ startTime: "09:00" }), activity)).toBe("missing");
    expect(entryShape(entry({}), plan)).toBe("date");
    expect(entryShape(entry({ minutes: "30" }), plan)).toBe("date");
    expect(entryShape(entry({ startTime: "09:00", minutes: "30" }), plan)).toBe("start-length");
    // A work background or protected slot has no estimate: a typed one is never read.
    expect(entryShape(entry({ startTime: "09:00", minutes: "30" }), { variant: "plan", noEstimate: true })).toBe("missing");
    // A bed interval is start and end only.
    expect(entryShape(entry({ startTime: "09:00", minutes: "30" }), { variant: "interval" })).toBe("missing");
    // The unknown checkbox belongs to Activities only.
    expect(entryShape(entry({ unknown: true }), plan)).toBe("date");
  });

  it("builds the same interval as the old form for a start and an end on one day, in any zone", () => {
    expect(value(buildEntryTime(entry({ startTime: "20:00", endTime: "20:30" }), activity))).toEqual(value(buildTime(old({ startTime: "20:00", endTime: "20:30" }))));
    expect(value(buildEntryTime(entry({ startTime: "20:00", endTime: "20:30" }), activity))).toEqual({ kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Tokyo" });
    // Changing the zone reads the same wall times in that zone, as the old zone field did.
    const york = { startTime: "20:00", endTime: "20:30", timezone: "America/New_York" };
    expect(value(buildEntryTime(entry(york), activity))).toEqual(value(buildTime(old(york))));
    expect(value(buildEntryTime(entry(york), activity))).toMatchObject({ start: "2026-10-14T20:00:00-04:00", timezone: "America/New_York" });
    expect(buildEntryTime(entry({ startTime: "20:00", endTime: "20:30", timezone: "Asia/Nowhere" }), activity)).toMatchObject({ ok: false, errors: { timezone: expect.any(String) } });
    // A plan's start and end make the same reserved interval; a typed estimate is not sent with it.
    expect(value(buildEntryTime(entry({ startTime: "20:00", endTime: "20:30", minutes: "90" }), plan))).toEqual(value(buildTime(old({ startTime: "20:00", endTime: "20:30" }))));
  });

  it("puts an end before the start on the next day, and takes the end date only from 日をまたぐ", () => {
    const overnight = value(buildEntryTime(entry({ startTime: "23:00", endTime: "01:00" }), activity));
    expect(overnight).toEqual(value(buildTime(old({ startTime: "23:00", endTime: "01:00", endDate: "2026-10-15" }))));
    expect(overnight).toEqual({ kind: "interval", start: "2026-10-14T23:00:00+09:00", end: "2026-10-15T01:00:00+09:00", timezone: "Asia/Tokyo" });
    expect(entryPreview(entry({ startTime: "23:00", endTime: "01:00" }), activity)).toEqual({ minutes: 120, note: "終了が開始より前なので、2026年10月15日（木） 01:00（翌日）として記録します。" });
    // Over more than a day: the end date is typed under 日をまたぐ.
    const twoDays = { startTime: "09:00", endTime: "10:00", crossDay: true, endDate: "2026-10-16" };
    expect(value(buildEntryTime(entry(twoDays), activity))).toEqual(value(buildTime(old({ startTime: "09:00", endTime: "10:00", endDate: "2026-10-16" }))));
    expect(entryPreview(entry(twoDays), activity)).toEqual({ minutes: 2940, note: null });
    // Equal times on one day are no interval; 31 days is the limit, as before.
    expect(buildEntryTime(entry({ startTime: "09:00", endTime: "09:00" }), activity)).toMatchObject({ ok: false, errors: { end: expect.any(String) } });
    expect(buildEntryTime(entry({ startTime: "09:00", endTime: "10:00", crossDay: true, endDate: "2026-11-15" }), activity)).toMatchObject({ ok: false, errors: { end: expect.stringContaining("31日") } });
    expect(buildEntryTime(entry({ startTime: "09:00", endTime: "10:00", crossDay: true, endDate: "" }), activity)).toMatchObject({ ok: false, errors: { end: expect.any(String) } });
  });

  it("computes the other end from one time and the length, as the old form's typed end or start", () => {
    expect(value(buildEntryTime(entry({ startTime: "09:00", minutes: "45" }), activity))).toEqual(value(buildTime(old({ startTime: "09:00", endTime: "09:45" }))));
    expect(entryPreview(entry({ startTime: "09:00", minutes: "45" }), activity)).toEqual({ minutes: 45, note: "終了は09:45になります（開始＋45分）。" });
    expect(value(buildEntryTime(entry({ startTime: "23:30", minutes: "60" }), activity))).toEqual(value(buildTime(old({ startTime: "23:30", endTime: "00:30", endDate: "2026-10-15" }))));
    expect(entryPreview(entry({ startTime: "23:30", minutes: "60" }), activity).note).toBe("終了は2026年10月15日（木） 00:30になります（開始＋1時間）。");
    expect(value(buildEntryTime(entry({ endTime: "10:00", minutes: "90" }), activity))).toEqual(value(buildTime(old({ startTime: "08:30", endTime: "10:00" }))));
    expect(entryPreview(entry({ endTime: "10:00", minutes: "90" }), activity).note).toBe("開始は08:30になります（終了−1時間30分）。");
    expect(value(buildEntryTime(entry({ endTime: "00:20", minutes: "30" }), activity))).toEqual(value(buildTime(old({ startDate: "2026-10-13", startTime: "23:50", endTime: "00:20" }))));
    // A plan's start and estimate reserve that interval.
    expect(value(buildEntryTime(entry({ startTime: "09:00", minutes: "30" }), plan))).toEqual(value(buildTime(old({ startTime: "09:00", endTime: "09:30" }))));
    expect(buildEntryTime(entry({ startTime: "09:00", minutes: "0" }), activity)).toMatchObject({ ok: false, errors: { minutes: expect.any(String) } });
  });

  it("keeps the duration, date and unknown kinds of the old form", () => {
    expect(value(buildEntryTime(entry({ minutes: "30" }), activity))).toEqual(value(buildTime(old({ minutes: "30" }, "duration"))));
    expect(value(buildEntryTime(entry({ unknown: true, minutes: "30", startTime: "09:00" }), activity))).toEqual(value(buildTime(old({}, "unknown"))));
    expect(value(buildEntryTime(entry({}), plan))).toEqual(value(buildTime(old({}, "date"))));
    expect(value(buildEntryTime(entry({ minutes: "30" }), plan))).toEqual(value(buildTime(old({ minutes: "30" }, "date"))));
    expect(value(buildEntryTime(entry({ minutes: "30" }), { variant: "plan", noEstimate: true }))).toEqual({ kind: "date", local_date: day, estimated_minutes: null });
    expect(buildEntryTime(entry({ minutes: "x" }), plan)).toMatchObject({ ok: false, errors: { minutes: expect.any(String) } });
    expect(buildEntryTime(entry({ minutes: "1441" }), activity)).toMatchObject({ ok: false, errors: { minutes: expect.any(String) } });
    expect(buildEntryTime(entry({ date: "", minutes: "30" }), activity)).toMatchObject({ ok: false, errors: { date: expect.any(String) } });
  });

  it("says which field is missing instead of guessing a kind", () => {
    expect(buildEntryTime(entry({}), activity)).toMatchObject({ ok: false, errors: { minutes: expect.stringContaining("時間は分からない") } });
    expect(buildEntryTime(entry({ startTime: "09:00" }), activity)).toMatchObject({ ok: false, errors: { end: "終了時刻か長さを入力してください。" } });
    expect(buildEntryTime(entry({ endTime: "09:00" }), activity)).toMatchObject({ ok: false, errors: { start: "開始時刻か長さを入力してください。" } });
    expect(buildEntryTime(entry({ startTime: "09:00" }), plan)).toMatchObject({ ok: false, errors: { end: "終了時刻か見積を入力してください。" } });
    expect(buildEntryTime(entry({ startTime: "09:00" }), { variant: "plan", noEstimate: true })).toMatchObject({ ok: false, errors: { end: "終了時刻を入力してください。" } });
    expect(buildEntryTime(entry({}), { variant: "interval" })).toMatchObject({ ok: false, errors: { start: expect.any(String), end: expect.any(String) } });
  });

  it("asks which occurrence of a repeated wall time is meant, and refuses a skipped one, as before", () => {
    const york = { date: "2026-11-01", timezone: "America/New_York" };
    const unresolved = buildEntryTime(entry({ ...york, startTime: "01:30", endTime: "03:00" }), activity);
    expect(unresolved).toMatchObject({ ok: false, errors: { start: expect.any(String) }, ambiguities: [{ field: "start" }] });
    for (const startChoice of ["earlier", "later"] as const) {
      expect(value(buildEntryTime(entry({ ...york, startTime: "01:30", endTime: "03:00", startChoice }), activity)))
        .toEqual(value(buildTime(old({ startDate: york.date, endDate: york.date, timezone: york.timezone, startTime: "01:30", endTime: "03:00", startChoice }))));
    }
    // A start and a length reach the end through the instant: an hour after the earlier 01:30 is the later 01:30.
    expect(value(buildEntryTime(entry({ ...york, startTime: "01:30", startChoice: "earlier", minutes: "60" }), activity)))
      .toEqual(value(buildTime(old({ startDate: york.date, endDate: york.date, timezone: york.timezone, startTime: "01:30", startChoice: "earlier", endTime: "01:30", endChoice: "later" }))));
    // An end and a length: the end's own occurrence is asked for.
    expect(buildEntryTime(entry({ ...york, endTime: "01:30", minutes: "30" }), activity)).toMatchObject({ ok: false, ambiguities: [{ field: "end" }] });
    expect(value(buildEntryTime(entry({ ...york, endTime: "01:30", endChoice: "later", minutes: "30" }), activity))).toEqual({ kind: "interval", start: "2026-11-01T01:00:00-05:00", end: "2026-11-01T01:30:00-05:00", timezone: york.timezone });
    expect(buildEntryTime(entry({ date: "2026-03-08", timezone: "America/New_York", startTime: "02:30", endTime: "04:00" }), activity)).toMatchObject({ ok: false, errors: { start: expect.stringContaining("存在しません") } });
  });

  it("prefills a correction so that an unchanged one is the same time", () => {
    const zone = "Asia/Tokyo";
    const times: ActivityTime[] = [
      { kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: zone, minutes: 0 },
      { kind: "interval", start: "2026-10-14T23:00:00+09:00", end: "2026-10-15T01:00:00+09:00", timezone: zone, minutes: 0 },
      { kind: "interval", start: "2026-10-14T09:00:00+09:00", end: "2026-10-16T10:00:00+09:00", timezone: zone, minutes: 0 },
      { kind: "interval", start: "2026-10-14T09:00:00+09:00", end: "2026-10-15T10:00:00+09:00", timezone: zone, minutes: 0 },
      // A repeated hour: the end's wall time is before the start's on the same date.
      { kind: "interval", start: "2026-11-01T01:40:00-04:00", end: "2026-11-01T01:10:00-05:00", timezone: "America/New_York", minutes: 0 },
      { kind: "interval", start: "2026-11-01T01:10:00-04:00", end: "2026-11-01T01:40:00-05:00", timezone: "America/New_York", minutes: 0 },
      { kind: "duration", local_date: day, duration_minutes: 20 },
      { kind: "unknown", local_date: day },
    ];
    for (const time of times) expect(sameTime(value(buildEntryTime(entryDraftFromTime(time, zone), activity)), time)).toBe(true);
    expect(entryDraftFromTime(times[1], zone)).toMatchObject({ crossDay: false, startTime: "23:00", endTime: "01:00" });
    expect(entryDraftFromTime(times[2], zone)).toMatchObject({ crossDay: true, endDate: "2026-10-16" });
    expect(entryDraftFromTime(times[4], zone)).toMatchObject({ crossDay: true, endDate: "2026-11-01", startChoice: "earlier", endChoice: "later" });
    for (const time of [{ kind: "date" as const, local_date: day, estimated_minutes: 30 }, { kind: "date" as const, local_date: day, estimated_minutes: null }, times[0]]) {
      expect(sameTime(value(buildEntryTime(entryDraftFromTime(time, zone), plan)), time)).toBe(true);
    }
    expect(sameTime(value(buildEntryTime(entryDraftFromTime(times[1], zone), { variant: "interval" })), times[1])).toBe(true);
  });

  it("sends payloads the Command schemas accept, and reads protected slots only for a complete interval", () => {
    const content = buildEntryContent({ title: " 散歩 ", time: entry({ startTime: "09:00", minutes: "30" }), domains: ["exercise"] }, activity);
    if (!content.ok) throw new Error("expected valid content");
    expect(activityCreatePayload("00000000-0000-4000-8000-000000000001", content.value)).toEqual({ operation_key: "00000000-0000-4000-8000-000000000001", title: "散歩",
      time: { kind: "interval", start: "2026-10-14T09:00:00+09:00", end: "2026-10-14T09:30:00+09:00", timezone: "Asia/Tokyo" }, domains: ["exercise"] });
    expect(activityInputSchema.safeParse(activityCreatePayload("00000000-0000-4000-8000-000000000001", content.value)).success).toBe(true);
    const dated = buildEntryContent({ title: "運動", time: entry({ minutes: "30" }), domains: [] }, plan);
    if (!dated.ok) throw new Error("expected valid content");
    expect(scheduleInputSchema.safeParse(scheduleCreatePayload("00000000-0000-4000-8000-000000000001", dated.value)).success).toBe(true);
    expect(buildEntryContent({ title: "", time: entry({ minutes: "30" }), domains: [] }, activity)).toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    const url = new URL(entryProtectedOverlapUrl(entry({ startTime: "21:00", endTime: "23:00" }), plan, "x")!, "http://lp2.invalid");
    expect(Object.fromEntries(url.searchParams)).toEqual({ protected_overlaps: "1", start: "2026-10-14T21:00:00+09:00", end: "2026-10-14T23:00:00+09:00", timezone: "Asia/Tokyo", exclude: "x" });
    expect(entryProtectedOverlapUrl(entry({ startTime: "21:00", minutes: "30" }), plan)).toContain("end=2026-10-14T21%3A30");
    expect(entryProtectedOverlapUrl(entry({ minutes: "30" }), plan)).toBeNull();
    expect(entryProtectedOverlapUrl(entry({ startTime: "21:00" }), plan)).toBeNull();
  });
});
