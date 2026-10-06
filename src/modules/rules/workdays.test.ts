import { describe, expect, it } from "vitest";
import { emptyState, type Task } from "../../contracts/domain";
import { unknownWorkday, type WorkdayContext } from "../../contracts/workdays";
import { createPlacements, resolveWindows } from "./planning";
import { localDate } from "./time";
import { lunchNeeds, resolveWorkday, workdayImpacts } from "./workdays";

const context: WorkdayContext = { mode: "office", lunch: "packed", source: "convenience" };
const task = (id: string, fields: Partial<Task> = {}): Task => ({ id, title: id, state: "unscheduled", intended_on: null, deadline: { kind: "none" }, duration_minutes: 20, preparation_minutes: 5, priority: 0, planned_start: null, planned_end: null, version: 1, completed_at: null, routine_id: null, occurrence_key: null, inbox_id: null, deleted_at: null, ...fields });

describe("optional workday context rules", () => {
  it("resolves absent values and full dated unknown overrides without changing availability", () => {
    const state = emptyState(); delete state.work_schedule;
    expect(resolveWorkday(state, "2026-10-05")).toEqual(unknownWorkday());
    state.work_schedule = { weekdays: { 1: context }, overrides: [{ date: "2026-10-05", context: unknownWorkday() }] };
    state.weekly_template.weekdays[1] = [{ start: "19:00", end: "20:00", reserve_minutes: 5 }];
    expect(resolveWorkday(state, "2026-10-05")).toEqual(unknownWorkday());
    expect(resolveWorkday(state, "2026-10-12")).toEqual(context);
    expect(resolveWindows(state, "2026-10-05")).toHaveLength(1);
    expect(() => resolveWorkday(state, "2026-02-30")).toThrow();
  });
  it("keeps office without lunch intent unknown; separates packed, home, out, skip and source unknown", () => {
    const state = emptyState();
    state.work_schedule = { weekdays: { 1: { mode: "office", lunch: "unknown", source: "unknown" }, 2: context, 3: { mode: "home", lunch: "home", source: "home" }, 4: { mode: "off", lunch: "out", source: "restaurant" }, 5: { mode: "office", lunch: "skip", source: "unknown" }, 6: { mode: "office", lunch: "packed", source: "unknown" } }, overrides: [] };
    const needs = lunchNeeds(state, "2026-10-05");
    expect(needs.map(item => item.candidate)).toEqual([false, true, true, true, false, false, false]);
    expect(needs[4].demand).toBe("none"); expect(needs[0].demand).toBe("unknown");
    expect(state.lifestyle.meals).toHaveLength(0);
  });
  it("uses the local timezone day, including UTC boundaries", () => {
    const state = emptyState(); state.work_schedule = { weekdays: { 1: context, 0: { mode: "home", lunch: "home", source: "home" } }, overrides: [] };
    const instant = new Date("2026-10-04T23:30:00Z");
    expect(resolveWorkday(state, localDate(instant, "Asia/Tokyo")).mode).toBe("office");
    expect(resolveWorkday(state, localDate(instant, "America/New_York")).mode).toBe("home");
  });
  it("filters all explicit task conditions, preserves unconstrained tasks, reserve and protected blocks", () => {
    const state = emptyState(); state.work_schedule = { weekdays: { 1: context }, overrides: [] };
    state.weekly_template.weekdays[1] = [{ start: "19:00", end: "20:00", reserve_minutes: 5 }];
    state.calendar_blocks = [{ id: "protected", kind: "protected", title: "rest", start: "2026-10-05T10:00:00Z", end: "2026-10-05T10:10:00Z" }];
    state.tasks = [task("a", { workday_condition: { mode: "office", lunch: "packed", source: "convenience" } }), task("b", { workday_condition: { mode: "home", lunch: null, source: null } }), task("c", { workday_condition: { mode: null, lunch: "unknown", source: null } }), task("d", { workday_condition: { mode: null, lunch: null, source: "home" } }), task("e")];
    const proposal = createPlacements(state, "2026-10-05", new Date("2026-10-05T09:00:00Z"));
    expect(proposal.placements.map(item => item.task_id)).toEqual(["a"]);
    expect(proposal.placements[0]).toMatchObject({ start: "2026-10-05T10:15:00.000Z", end: "2026-10-05T10:35:00.000Z" });
    for (const id of ["b", "c", "d"]) expect(proposal.reasons.some(reason => reason.startsWith(`${id}:`) && reason.includes("未配置"))).toBe(true);
    expect(state.tasks.every(item => item.planned_start === null)).toBe(true);
    state.day_overrides = [{ date: "2026-10-05", windows: [] }];
    expect(createPlacements(state, "2026-10-05", new Date("2026-10-05T09:00:00Z")).placements).toEqual([]);
  });
  it("shows impact and alternative actions without mutating confirmed meals or adopted tasks", () => {
    const state = emptyState(); state.work_schedule = { weekdays: { 1: context }, overrides: [] };
    state.tasks = [task("a", { state: "scheduled", planned_start: "2026-10-05T10:00:00Z", planned_end: "2026-10-05T10:20:00Z", workday_condition: { mode: "office", lunch: null, source: null } })];
    state.lifestyle.meals = [ { id: "meal", version: 1, date: "2026-10-05", slot: "lunch", title: "packed meal", source: "convenience", serving_context: "packed", status: "planned", nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" }, tags: [], consumption: [] } ];
    const before = structuredClone(state);
    const impacts = workdayImpacts(state, { weekdays: { 1: { mode: "home", lunch: "home", source: "home" } }, overrides: [] });
    expect(impacts).toHaveLength(2); expect(impacts.every(item => item.alternatives.includes("維持"))).toBe(true);
    expect(impacts[1].reason).toContain("一致しません"); expect(state).toEqual(before);
    state.lifestyle.meals[0].status = "eaten";
    expect(workdayImpacts(state, { weekdays: {}, overrides: [] })[0].alternatives).toContain("誤記");
  });
});
