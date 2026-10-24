import { describe, expect, it } from "vitest";
import type { ExerciseEntry } from "../../src/contracts/lp2-exercise";
import { outcomeText } from "../../src/features/lp2/exercise/exerciseApi";

// A typed session whose Activity is not user_confirmed is reported pending by the Query (#94) and must not read as done.
const session = (outcome: ExerciseEntry["outcome"], fromPlan = false) => ({ kind: "session", outcome, from_plan_ref: fromPlan ? { type: "exercise_entry", id: "p", revision: 1 } : null, actual: null }) as unknown as ExerciseEntry;
describe("exercise outcome text", () => {
  it("states an unconfirmed session as not counted, and a confirmed one as performed", () => {
    expect(outcomeText(session("pending"))).toBe("未確認（時間の記録が本人確認済みでないため、実績に数えていません）");
    expect(outcomeText(session("performed"))).toBe("実施（記録した実績）");
    expect(outcomeText(session("performed", true))).toBe("実施（予定から記録した実績）");
  });
});
