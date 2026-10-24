import { describe, expect, it } from "vitest";
import { safeReturn } from "../../src/features/lp2/model";
import { emptyFood, foodActivityBasis, foodActivityPayload, foodTimeDraft, foodTimeRow, followDate, type FoodEntry, type FoodTimeDraft } from "../../src/features/lp2/food/model";

// #92: the food editor's 時間の記録 choice and the food ⇄ Activity return links, without a browser.
const now = new Date("2026-10-21T00:00:00Z"), day = "2093-05-14";
const activityId = "10000000-0000-4000-8000-000000000001", entryId = "10000000-0000-4000-8000-000000000002";
const linkedEntry = { ...emptyFood(day, "cooking"), id: entryId, title: "炊飯", activity: { ref: { type: "activity", id: activityId, revision: 3 }, status: "active", title: "炊飯", time: { kind: "duration", local_date: day, duration_minutes: 20 }, domains: ["food"] } } as unknown as FoodEntry;
const minutes = (draft: FoodTimeDraft, value: string): FoodTimeDraft => ({ ...draft, action: "create", time: { ...draft.time, minutes: value } });

describe("LP2 food time choice (#92)", () => {
  it("leaves the request unchanged when the time is not touched", () => {
    const fresh = foodTimeDraft(day, false, "Asia/Tokyo");
    expect(fresh).toMatchObject({ action: "none", time: { mode: "duration", date: day } });
    expect(foodActivityPayload("intake", fresh, "昼食")).toEqual({ ok: true, value: undefined });
    const linked = foodTimeDraft(day, true, "Asia/Tokyo");
    expect(linked.action).toBe("keep");
    expect(foodActivityPayload("cooking", linked, "炊飯")).toEqual({ ok: true, value: undefined });
    // A recipe, preset or plan has no time: whatever the draft says, nothing is sent.
    expect(foodActivityPayload("recipe", minutes(fresh, "30"), "レシピ")).toEqual({ ok: true, value: undefined });
  });
  it("builds create, existing and unlink choices with duration first and the food title as the default name", () => {
    const fresh = foodTimeDraft(day, false, "Asia/Tokyo");
    expect(foodActivityPayload("cooking", minutes(fresh, "30"), "カレーを作る")).toEqual({ ok: true, value: { action: "create", value: { title: "カレーを作る", time: { kind: "duration", local_date: day, duration_minutes: 30 }, domains: ["food"], activity_kind: "generic" } } });
    expect(foodActivityPayload("cooking", { ...minutes(fresh, "30"), title: " 台所 " }, "カレーを作る")).toMatchObject({ ok: true, value: { value: { title: "台所" } } });
    expect(foodActivityPayload("intake", minutes(fresh, ""), "昼食")).toMatchObject({ ok: false, errors: { minutes: expect.any(String) } });
    expect(foodActivityPayload("intake", { ...fresh, action: "existing" }, "昼食")).toMatchObject({ ok: false });
    const existing = { ...fresh, action: "existing" as const, existing: { id: activityId, title: "昼休み", detail: "", revision: 2 } };
    const chosen = foodActivityPayload("intake", existing, "昼食");
    expect(chosen).toEqual({ ok: true, value: { action: "existing", activity: { type: "activity", id: activityId, revision: 2 } } });
    expect(foodActivityPayload("cooking", { ...fresh, action: "unlink" }, "炊飯")).toEqual({ ok: true, value: { action: "none" } });
    // The linked Activity is always part of the preview basis; a chosen one only when it is another Activity.
    expect(foodActivityBasis(linkedEntry, undefined)).toEqual([linkedEntry.activity!.ref]);
    expect(foodActivityBasis(undefined, chosen.ok ? chosen.value : undefined)).toEqual([{ type: "activity", id: activityId, revision: 2 }]);
    expect(foodActivityBasis(linkedEntry, chosen.ok ? chosen.value : undefined)).toEqual([linkedEntry.activity!.ref]);
  });
  it("lets a new time follow the entry date until it is set apart, and shows the 時間（活動） row", () => {
    const fresh = foodTimeDraft(day, false, "Asia/Tokyo");
    expect(followDate(fresh, day, "2093-05-15").time).toMatchObject({ date: "2093-05-15", startDate: "2093-05-15", endDate: "2093-05-15" });
    const apart = { ...fresh, time: { ...fresh.time, date: "2093-05-01" } };
    expect(followDate(apart, day, "2093-05-15")).toBe(apart);
    expect(foodTimeRow(undefined, fresh, "昼食")).toMatchObject({ label: "時間（活動）", before: "（新しい記録）", after: "記録していません" });
    expect(foodTimeRow(linkedEntry, foodTimeDraft(day, true, "Asia/Tokyo"), "炊飯")).toMatchObject({ changed: false });
    expect(foodTimeRow(linkedEntry, { ...fresh, action: "unlink" }, "炊飯")).toMatchObject({ changed: true, after: expect.stringContaining("関連を外します") });
    expect(foodTimeRow(undefined, minutes(fresh, "30"), "昼食").after).toContain("新しい活動「昼食」");
  });
  it("returns between a food entry and the Activity holding its time, keeping the food list filter", () => {
    const food = `/domains/food?from=2093-05-01&to=2093-05-31&tz=Asia%2FTokyo&food-kind=cooking&entry=${entryId}`;
    const activity = `/records/activity/${activityId}?tz=Asia%2FTokyo&return=${encodeURIComponent(food)}`;
    const back = safeReturn(activity, now)!;
    expect(back.startsWith(`/records/activity/${activityId}?`)).toBe(true);
    const foodBack = new URL(new URL(back, "http://lp2.invalid").searchParams.get("return")!, "http://lp2.invalid");
    expect(foodBack.pathname).toBe("/domains/food");
    expect(Object.fromEntries(foodBack.searchParams)).toMatchObject({ "food-kind": "cooking", entry: entryId, from: "2093-05-01", to: "2093-05-31" });
    // The food entry opened from the Activity returns to it; other unknown returns are still dropped.
    const opened = safeReturn(`/domains/food?entry=${entryId}&return=${encodeURIComponent(activity)}`, now)!;
    expect(new URL(opened, "http://lp2.invalid").searchParams.get("return")).toBe(back);
    expect(new URL(safeReturn(`/domains/food?entry=${entryId}&return=${encodeURIComponent("/records/activity/bad")}`, now)!, "http://lp2.invalid").searchParams.has("return")).toBe(false);
    expect(new URL(safeReturn(`/domains/food?entry=${entryId}&return=${encodeURIComponent(`/manage/inventory/${activityId}`)}`, now)!, "http://lp2.invalid").searchParams.has("return")).toBe(false);
  });
});
