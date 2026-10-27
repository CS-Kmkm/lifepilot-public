import { describe, expect, it } from "vitest";
import type { ExerciseEntry, ExerciseItem, ExerciseTime } from "../../src/contracts/lp2-exercise";
import { copiedContent, listedDate, newestFirst, pastSessionsUrl, pastWindow } from "../../src/features/lp2/exercise/exerciseApi";

// 2026-10-27 「記録Xと同じ」: past sessions are read by window and ordered here; copying takes the title and items only.
const item = (name: string, figures: Partial<ExerciseItem> = {}): ExerciseItem => ({ name, note: null, sets: null, reps: null, distance_m: null, load_kg: null, ...figures });
const session = (id: string, time: ExerciseTime, title: string | null = id, items: ExerciseItem[] = [item("ラン")]) =>
  ({ id, kind: "session", title, note: "その日のメモ", items, time, domains: ["exercise", "health"] }) as unknown as ExerciseEntry;
const duration = (local_date: string): ExerciseTime => ({ kind: "duration", local_date, duration_minutes: 30 });
const interval = (start: string, end: string, timezone = "Asia/Tokyo") => ({ kind: "interval", start, end, timezone, minutes: 30 }) as ExerciseTime;

describe("past session windows", () => {
  it("are 90 days each, the first ending today and each next one ending the day before the previous", () => {
    expect(pastWindow("2026-10-27", 0)).toEqual({ from: "2026-07-30", to: "2026-10-27" });
    expect(pastWindow("2026-10-27", 1)).toEqual({ from: "2026-05-01", to: "2026-07-29" });
  });
  it("ask the strict list Query for active confirmed (performed) sessions of the window with the largest page", () => {
    const url = new URL(pastSessionsUrl({ from: "2026-07-30", to: "2026-10-27" }, "Asia/Tokyo"), "http://x");
    expect(url.pathname).toBe("/api/lp2/exercise");
    expect(Object.fromEntries(url.searchParams)).toEqual({ from: "2026-07-30", to: "2026-10-27", tz: "Asia/Tokyo", status: "active", kind: "session", outcome: "performed", limit: "100" });
  });
});

describe("newest first", () => {
  it("orders by the listed day descending, a timed session by its start, and leaves the input untouched", () => {
    const input = [
      session("b", duration("2026-10-20")),
      session("a", interval("2026-10-25T07:00:00+09:00", "2026-10-25T07:30:00+09:00")),
      session("c", duration("2026-10-25")),
      session("d", interval("2026-10-25T19:00:00+09:00", "2026-10-25T19:30:00+09:00")),
      session("e", { kind: "unknown", local_date: "2026-10-26" }),
    ];
    expect(newestFirst(input, "Asia/Tokyo").map(entry => entry.id)).toEqual(["e", "d", "a", "c", "b"]);
    expect(input.map(entry => entry.id)).toEqual(["b", "a", "c", "d", "e"]);
  });
  it("lists an interval on the day of its start seen in the view's zone, as the Query places it in a window", () => {
    const late = session("late", interval("2026-10-24T23:30:00+09:00", "2026-10-25T00:10:00+09:00"));
    expect(newestFirst([late, session("next", duration("2026-10-25"))], "Asia/Tokyo").map(entry => entry.id)).toEqual(["next", "late"]);
    // Written in Honolulu and Kiritimati: by their own dates the Honolulu session would sort a day older, but in one zone it is the newer one.
    const honolulu = session("honolulu", interval("2026-10-24T20:00:00-10:00", "2026-10-24T20:30:00-10:00", "Pacific/Honolulu"));
    const kiritimati = session("kiritimati", interval("2026-10-25T08:00:00+14:00", "2026-10-25T08:30:00+14:00", "Pacific/Kiritimati"));
    expect(listedDate(honolulu.time, "Asia/Tokyo")).toBe("2026-10-25");
    expect(listedDate(kiritimati.time, "Asia/Tokyo")).toBe("2026-10-25");
    expect(newestFirst([kiritimati, honolulu], "Asia/Tokyo").map(entry => entry.id)).toEqual(["honolulu", "kiritimati"]);
    expect(listedDate(honolulu.time, "Pacific/Honolulu")).toBe("2026-10-24");
    expect(newestFirst([honolulu, session("d", duration("2026-10-25"))], "Pacific/Honolulu").map(entry => entry.id)).toEqual(["d", "honolulu"]);
  });
});

describe("copied content", () => {
  it("takes the title and every item with its figures and note, and nothing of time, Domains or the entry's note", () => {
    const copied = copiedContent(session("s", duration("2026-10-20"), "夕方のジム", [item("スクワット", { sets: 3, reps: 10, load_kg: "0.000", note: "浅め" }), item("ラン", { distance_m: "5000.500" })]));
    expect(Object.keys(copied)).toEqual(["title", "items"]);
    expect(copied.title).toBe("夕方のジム");
    expect(copied.items.map(({ key: _key, ...rest }) => rest)).toEqual([
      { name: "スクワット", note: "浅め", sets: "3", reps: "10", distance: "", load: "0" },
      { name: "ラン", note: "", sets: "", reps: "", distance: "5000.5", load: "" },
    ]);
    expect(new Set(copied.items.map(draft => draft.key)).size).toBe(2);
  });
  it("leaves the title empty for a session without one", () => {
    expect(copiedContent(session("s", duration("2026-10-20"), null)).title).toBe("");
  });
});
