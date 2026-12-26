import { describe, expect, it } from "vitest";
import type { EstimatedRow } from "../../src/contracts/lp2-day-close";
import { buildItems, choiceFieldId, firstInvalidId, initialChoice, type RowChoice } from "../../src/features/lp2/day-close/model";

// #231 B05-B06-04: a refused 変更 belongs to one field (shown through Field `error`), and focus goes to the first one.
const row = (id: string, source: EstimatedRow["source"], minutes: number | null): EstimatedRow => ({
  key: `schedule:${id}`, category: "activity", source, title: `行${id}`, date: "2026-10-20", ref: { type: "schedule", id, revision: 1 },
  time: { kind: "date" }, minutes, chore_id: null, routine_id: null, actions: ["as_planned", "modified", "not_done"],
});

describe("day close 変更 errors", () => {
  const plan = row("a", "schedule", 30), meal = { ...row("b", "meal_plan", null), key: "food_entry:b" }, chore = { ...row("c", "chore", 20), key: "task:c" };
  const rows = [plan, meal, chore];
  const choose = (choices: Record<string, Partial<RowChoice>>) => (r: EstimatedRow) => ({ ...initialChoice(r), ...choices[r.key] });

  it("keys each refusal by the field it belongs to and finds the first one in the shown order", () => {
    const built = buildItems(rows, choose({
      [plan.key]: { action: "modified", minutes: "0" },
      [meal.key]: { action: "modified", title: "  " },
      [chore.key]: { action: "modified" },
    }));
    expect(built.items).toEqual([]);
    expect(built.errors[plan.key]).toEqual({ field: "minutes", message: "実際の時間を1〜1440の分数で入力してください。" });
    expect(built.errors[meal.key]).toEqual({ field: "title", message: "内容を入力してください。" });
    // Nothing differs: the message goes to the row's first editable field (a chore has only its minutes).
    expect(built.errors[chore.key].field).toBe("minutes");
    expect(firstInvalidId(rows, built.errors)).toBe(choiceFieldId(plan, "minutes"));
    expect(choiceFieldId(plan, "minutes")).toBe("day-close-schedule:a-minutes");
  });

  it("sends 予定どおり rows without changes and 変更 rows with only the changed field", () => {
    const built = buildItems(rows, choose({ [plan.key]: { action: "modified", minutes: "20" }, [chore.key]: { include: false } }));
    expect(built.errors).toEqual({});
    expect(firstInvalidId(rows, built.errors)).toBeNull();
    expect(built.items).toEqual([
      { ref_type: "schedule", ref_id: "a", revision: 1, action: "modified", changes: { duration_minutes: 20 } },
      { ref_type: "schedule", ref_id: "b", revision: 1, action: "as_planned" },
    ]);
  });
});
