import { describe, expect, it } from "vitest";
import type { Area } from "@/contracts/lp2-settings";
import { quickRecentShown } from "@/features/lp2/QuickAdd";
import { dropFoodDraft, foodDraftParam, offerFoodDraft, peekFoodDraft, stashFoodDraft, withFoodDraft } from "@/features/lp2/food/handoff";
import { emptyFood, quickEatingOutForm } from "@/features/lp2/food/model";
import type { Recent } from "@/features/lp2/rerecord";

// #231 close-out for 「＋」: recent records follow the recording depth (B08), and 「変えて記録」「詳しく入力」 hand the
// source's content to the food screen's full form (B07-03). The browser paths are in tests/browser/lp2-plus-food-quick.spec.ts.
const time = { kind: "duration" as const, local_date: "2093-05-14", duration_minutes: 30 };
const timed = (type: "activity" | "work" | "learning", id: string, domains: Recent["domains"]): Recent =>
  ({ type, id, title: id, time, domains, day: "2093-05-14", at: "" }) as Recent;
const purchase: Recent = { type: "purchase", id: "p", title: "買い物", day: "2093-05-14", at: "", lines: 1, amount: 100, domains: ["food"] };
const items: Recent[] = [timed("work", "w", ["work"]), timed("learning", "l", ["learning"]), timed("activity", "run", ["exercise"]), timed("activity", "cook", ["food", "exercise"]),
  timed("activity", "chore", ["household"]), timed("activity", "free", []), purchase];
const only = (...shown: Area[]) => (area: Area) => shown.includes(area);
const ids = (list: Recent[]) => list.map(item => item.id);

describe("「＋」 recent records and the recording depth (#231 B08)", () => {
  it("offers every recent record while every area is shown in 「＋」", () => {
    expect(ids(quickRecentShown(items, () => true))).toEqual(["w", "l", "run", "cook", "chore", "free", "p"]);
  });
  it("drops work and learning sessions whose area is 使わない or 自動取得だけ, like the new-record entries", () => {
    expect(ids(quickRecentShown(items, only("exercise", "food", "household")))).toEqual(["run", "cook", "chore", "free", "p"]);
  });
  it("drops an Activity only when every Domain it has is a hidden area; household stays while 家事 is shown", () => {
    expect(ids(quickRecentShown(items, only("food", "chores")))).toEqual(["cook", "chore", "free", "p"]);
    expect(ids(quickRecentShown(items, only()))).toEqual(["free", "p"]);
  });
});

describe("food draft hand-off from 「＋」 (#231 B07-03)", () => {
  it("keeps the latest draft under a token in the food screen's URL until the screen drops it", () => {
    const content = quickEatingOutForm("駅前の定食", "2093-05-14");
    const token = stashFoodDraft({ content, basis: [] });
    const href = withFoodDraft("/domains/food?from=2093-05-14&to=2093-05-14", token);
    expect(new URL(href, "http://local").searchParams.get(foodDraftParam)).toBe(token);
    expect(href.startsWith("/domains/food?from=2093-05-14&to=2093-05-14&")).toBe(true);
    // The typed eating-out name reaches the full form.
    expect(peekFoodDraft(token)?.content).toMatchObject({ kind: "intake", title: "駅前の定食", items: [{ kind: "external", description: "駅前の定食" }] });
    // Only the latest draft waits; a dropped or unknown token opens nothing.
    const next = stashFoodDraft({ content: emptyFood("2093-05-14", "cooking"), basis: [{ type: "food_entry", id: "a", revision: 1 }] });
    expect(peekFoodDraft(token)).toBeNull();
    expect(peekFoodDraft(next)?.basis).toEqual([{ type: "food_entry", id: "a", revision: 1 }]);
    dropFoodDraft(next);
    expect(peekFoodDraft(next)).toBeNull();
    expect(peekFoodDraft(null)).toBeNull();
  });
  it("finds no shown food screen outside a browser", () => {
    expect(offerFoodDraft({ content: emptyFood("2093-05-14"), basis: [] })).toBeNull();
  });
});
