import { describe, expect, it } from "vitest";
import { emptyState, type AppState, type Routine, type Task } from "../../contracts/domain";
import { buildToday, createPlacements, finishMorningNotification, localDate, localInstant, notificationSlot, prepareMorningNotification, resolveWindows, routineOccurrenceId, syncRoutines } from "./index";

const now = new Date("2026-10-03T10:00:00Z"); // 19:00 Saturday in Tokyo
const task = (id: string, fields: Partial<Task> = {}): Task => ({id, title: id, state: "scheduled", intended_on: "2026-10-03", deadline: {kind: "none"}, duration_minutes: 60, preparation_minutes: 0, planned_start: null, planned_end: null, priority: 0, version: 1, completed_at: null, routine_id: null, occurrence_key: null, inbox_id: null, deleted_at: null, ...fields});
const routine = (fields: Partial<Routine> = {}): Routine => ({id: "routine", title: "routine", kind: "weekly", weekdays: [6], interval_days: 3, anchor_on: "2026-09-01", active: true, version: 1, ...fields});
function planningState(): AppState {
  const state = emptyState();
  state.weekly_template.weekdays["6"] = [{start: "19:00", end: "21:00", reserve_minutes: 0}];
  return state;
}
function notificationState(): AppState {
  const state = emptyState();
  state.notification_settings.enabled = true;
  state.tasks.push(task("today"));
  return state;
}
const morning = new Date("2026-10-02T23:00:00Z");

describe("local dates and wall time", () => {
  it("uses IANA local dates across UTC day boundaries", () => {
    expect(localDate(morning, "Asia/Tokyo")).toBe("2026-10-03");
    expect(localDate(morning, "America/New_York")).toBe("2026-10-02");
    expect(() => localDate(now, "invalid/timezone")).toThrow();
  });
  it("rejects nonexistent and ambiguous DST times instead of selecting an offset", () => {
    expect(() => localInstant("2026-03-08", "02:30", "America/New_York")).toThrow("存在しないか複数");
    expect(() => localInstant("2026-11-01", "01:30", "America/New_York")).toThrow("存在しないか複数");
    expect(localInstant("2026-11-01", "02:30", "America/New_York").toISOString()).toBe("2026-11-01T07:30:00.000Z");
  });
  it("checks invalid calendar days and cross-month date arithmetic", () => {
    expect(() => localInstant("2026-02-29", "08:00", "Asia/Tokyo")).toThrow();
    const slot = notificationSlot(new Date("2026-12-31T23:30:00Z"), "Asia/Tokyo");
    expect(slot.local_date).toBe("2027-01-01");
    expect(slot.slot_end).toBe("2027-01-01T15:00:00.000Z");
  });
});

describe("Today", () => {
  it("classifies each task once, by overdue then today then carryover, and counts only open inbox", () => {
    const state = emptyState();
    state.tasks = [task("overdue", {deadline: {kind: "date", value: "2026-10-02"}}), task("due", {intended_on: "2026-10-01", deadline: {kind: "date", value: "2026-10-03"}}), task("carry", {intended_on: "2026-10-02"}), task("undated", {intended_on: null}), task("future", {intended_on: "2026-10-04"}), task("done", {state: "completed"}), task("deleted", {deleted_at: now.toISOString()})];
    state.tasks.push(state.tasks[0]);
    state.inbox = ["open", "organized", "archived"].map((status, i) => ({id: String(i), raw_text: "Friday deadline is just text", source: "app", captured_at: now.toISOString(), observed_at: null, status: status as "open" | "organized" | "archived", version: 1, task_id: null, deleted_at: null}));
    const before = structuredClone(state);
    const view = buildToday(state, now);
    expect(view.counts).toEqual({today: 1, overdue: 1, carryover: 1, inbox: 1});
    expect(view.undated.map(t => t.id)).toEqual(["undated"]);
    expect(state).toEqual(before);
  });
  it("treats a date deadline as due all day, while an instant becomes overdue strictly after its instant", () => {
    const state = emptyState();
    state.tasks = [task("date", {intended_on: null, deadline: {kind: "date", value: "2026-10-03"}}), task("instant", {intended_on: null, deadline: {kind: "instant", value: now.toISOString()}})];
    expect(buildToday(state, now).counts).toMatchObject({today: 2, overdue: 0});
    expect(buildToday(state, new Date(now.getTime() + 1)).counts).toMatchObject({today: 1, overdue: 1});
    expect(buildToday(state, new Date("2026-10-03T15:00:00Z")).counts).toMatchObject({today: 0, overdue: 2});
  });
  it("uses planned_start for missing action date and excludes paused optional routines while preserving obligations", () => {
    const state = emptyState();
    state.routines = [routine({active: false})];
    state.tasks = [task("planned", {intended_on: null, planned_start: now.toISOString()}), task("paused", {routine_id: "routine"}), task("obligation", {routine_id: "routine", deadline: {kind: "date", value: "2026-10-03"}}), task("missed", {state: "missed", intended_on: "2026-10-02"})];
    expect(buildToday(state, now).today.map(t => t.id)).toEqual(["planned", "obligation"]);
    expect(buildToday(state, now).carryover).toEqual([]);
  });
});

describe("routine synchronization", () => {
  it("generates UUID entity identities stable across repeated generation and restoration", () => {
    const state = emptyState();
    const definition = routine({id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"});
    state.routines = [definition];
    syncRoutines(state, now);
    const generated = state.tasks[0];
    expect(generated.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(generated.occurrence_key).toBe("2026-10-03");
    expect(generated.id).toBe(routineOccurrenceId(definition.id, "2026-10-03"));
    const restored = JSON.parse(JSON.stringify(state)) as AppState;
    syncRoutines(restored, now);
    expect(restored.tasks).toEqual(state.tasks);
    const independentlyRegenerated = emptyState();
    independentlyRegenerated.routines = [definition];
    syncRoutines(independentlyRegenerated, now);
    expect(independentlyRegenerated.tasks[0].id).toBe(generated.id);
  });
  it("preserves UUID tombstones through restoration and does not regenerate a deleted occurrence", () => {
    const state = emptyState();
    state.routines = [routine({id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"})];
    syncRoutines(state, now);
    const removedId = state.tasks[0].id;
    state.tasks = [];
    state.deleted_ids.push(removedId);
    const restored = JSON.parse(JSON.stringify(state)) as AppState;
    syncRoutines(restored, now);
    expect(restored.tasks).toEqual([]);
    expect(restored.deleted_ids).toEqual([removedId]);
    syncRoutines(restored, new Date("2026-10-10T10:00:00Z"));
    expect(restored.tasks).toHaveLength(1);
    expect(restored.tasks[0].id).not.toBe(removedId);
    expect(restored.tasks[0].occurrence_key).toBe("2026-10-10");
  });
  it("keeps after-completion occurrence identities distinct across routines and days", () => {
    const state = emptyState();
    state.routines = [routine({id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", kind: "after_completion", anchor_on: "2026-10-03"}), routine({id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", kind: "after_completion", anchor_on: "2026-10-03"})];
    syncRoutines(state, now);
    expect(new Set(state.tasks.map(t => t.id)).size).toBe(2);
    const firstId = state.tasks[0].id;
    state.tasks[0].state = "completed";
    state.tasks[0].completed_at = now.toISOString();
    syncRoutines(state, now);
    expect(state.tasks[2].id).toBe(routineOccurrenceId(state.routines[0].id, "2026-10-06"));
    expect(state.tasks[2].id).not.toBe(firstId);
  });
  it("keeps the current weekly occurrence, retires old open optional occurrences once, and is idempotent", () => {
    const state = emptyState();
    state.routines = [routine()];
    state.tasks = [task("old", {routine_id: "routine", occurrence_key: "2026-09-26", intended_on: "2026-09-26"})];
    syncRoutines(state, now);
    expect(state.tasks[0]).toMatchObject({state: "missed", version: 2, completed_at: null});
    expect(state.tasks.filter(t => t.state === "scheduled")).toHaveLength(1);
    expect(state.tasks[1].occurrence_key).toBe("2026-10-03");
    const once = structuredClone(state);
    syncRoutines(state, now);
    expect(state).toEqual(once);
  });
  it("does not generate or mark missed during pause, and resume anchor prevents old backfill", () => {
    const state = emptyState();
    state.routines = [routine({active: false})];
    state.tasks = [task("old", {routine_id: "routine", occurrence_key: "2026-09-26"})];
    syncRoutines(state, now);
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].state).toBe("scheduled");
    state.routines[0] = routine({active: true, anchor_on: "2026-10-04"});
    syncRoutines(state, new Date("2026-10-04T10:00:00Z"));
    expect(state.tasks).toHaveLength(1);
  });
  it("preserves old deadline obligations and never recreates a completed or skipped occurrence", () => {
    const state = emptyState();
    state.routines = [routine()];
    state.tasks = [task("old", {routine_id: "routine", occurrence_key: "2026-09-26", deadline: {kind: "date", value: "2026-09-26"}}), task("current", {routine_id: "routine", occurrence_key: "2026-10-03", state: "skipped"})];
    syncRoutines(state, now);
    expect(state.tasks).toHaveLength(2);
    expect(state.tasks[0].state).toBe("scheduled");
    expect(buildToday(state, now).overdue.map(t => t.id)).toEqual(["old"]);
  });
  it("anchors after-completion to actual local completion date, retains one unfinished occurrence, and honors a later confirmation date", () => {
    const state = emptyState();
    state.routines = [routine({kind: "after_completion", anchor_on: "2026-09-01"})];
    state.tasks = [task("completed", {routine_id: "routine", occurrence_key: "2026-09-01", state: "completed", completed_at: "2026-10-01T23:00:00Z"}), task("skipped", {routine_id: "routine", occurrence_key: "2026-10-02", state: "skipped"})];
    syncRoutines(state, now);
    expect(state.tasks[2].intended_on).toBe("2026-10-05");
    syncRoutines(state, new Date("2026-10-10T10:00:00Z"));
    expect(state.tasks).toHaveLength(3);
    state.tasks[2].state = "skipped";
    state.routines[0].anchor_on = "2026-10-12";
    syncRoutines(state, now);
    expect(state.tasks[3].intended_on).toBe("2026-10-12");
    expect(state.tasks.filter(t => t.state === "completed")).toHaveLength(1);
  });
});

describe("windows and placement", () => {
  it("preserves confirmed zero duration metadata but never proposes a zero-length task body with positive preparation", () => {
    const state = planningState();
    state.tasks = [task("zero body", {duration_minutes: 0, preparation_minutes: 5})];
    const before = structuredClone(state);
    const result = createPlacements(state, "2026-10-03", now);
    expect(result.placements).toEqual([]);
    expect(result.reasons).toContain("zero body: 作業時間が0分のタスクは時刻付きの配置候補に含めません。");
    expect(state).toEqual(before);
    expect(state.tasks[0].duration_minutes).toBe(0);
    expect(state.tasks[0].preparation_minutes).toBe(5);
  });
  it("replaces templates with the whole-day override including explicitly empty windows", () => {
    const state = planningState();
    state.day_overrides.push({date: "2026-10-03", windows: []});
    expect(resolveWindows(state, "2026-10-03")).toEqual([]);
    expect(createPlacements(state, "2026-10-03", now).placements).toEqual([]);
  });
  it("preserves accepted occupancy and puts a second task at the touching boundary", () => {
    const state = planningState();
    state.tasks = [task("accepted", {planned_start: "2026-10-03T10:00:00Z", planned_end: "2026-10-03T11:00:00Z"}), task("candidate")];
    const before = structuredClone(state);
    expect(createPlacements(state, "2026-10-03", now).placements).toEqual([{task_id: "candidate", start: "2026-10-03T11:00:00.000Z", end: "2026-10-03T12:00:00.000Z", preparation_minutes: 0}]);
    expect(state).toEqual(before);
  });
  it("deducts reserve once, includes preparation before body, and updates occupancy within a proposal", () => {
    const state = planningState();
    state.weekly_template.weekdays["6"] = [{start: "19:00", end: "19:30", reserve_minutes: 5}];
    state.tasks = [task("a", {duration_minutes: 15, preparation_minutes: 5}), task("b", {duration_minutes: 5, preparation_minutes: 0}), task("c", {duration_minutes: 1})];
    const result = createPlacements(state, "2026-10-03", now);
    expect(result.placements).toHaveLength(2);
    expect(result.placements[0]).toMatchObject({start: "2026-10-03T10:05:00.000Z", end: "2026-10-03T10:20:00.000Z"});
    expect(result.placements[1]).toMatchObject({start: "2026-10-03T10:20:00.000Z", end: "2026-10-03T10:25:00.000Z"});
  });
  it("protects calendar blocks, known accepted preparation, current time, and future action dates", () => {
    const state = planningState();
    state.calendar_blocks = [{id: "fixed", title: "fixed", kind: "fixed", start: "2026-10-03T10:00:00Z", end: "2026-10-03T10:15:00Z"}, {id: "protected", title: "rest", kind: "protected", start: "2026-10-03T11:30:00Z", end: "2026-10-03T12:00:00Z"}];
    state.tasks = [task("accepted", {planned_start: "2026-10-03T11:15:00Z", planned_end: "2026-10-03T11:30:00Z", preparation_minutes: 15}), task("a", {duration_minutes: 30, preparation_minutes: 5}), task("future", {intended_on: "2026-10-04", duration_minutes: 1})];
    const result = createPlacements(state, "2026-10-03", new Date("2026-10-03T10:20:00Z"));
    expect(result.placements).toEqual([{task_id: "a", start: "2026-10-03T10:25:00.000Z", end: "2026-10-03T10:55:00.000Z", preparation_minutes: 5}]);
  });
  it("requires confirmation for unknown preparation and date-deadline day, while respecting instant deadlines", () => {
    const state = planningState();
    state.tasks = [task("unknown", {preparation_minutes: null}), task("date", {deadline: {kind: "date", value: "2026-10-03"}}), task("instant", {deadline: {kind: "instant", value: "2026-10-03T10:59:59Z"}})];
    expect(createPlacements(state, "2026-10-03", now).placements).toEqual([]);
    state.tasks[2].deadline = {kind: "instant", value: "2026-10-03T11:00:00Z"};
    expect(createPlacements(state, "2026-10-03", now).placements.map(p => p.task_id)).toEqual(["instant"]);
  });
  it("does not assert availability before an accepted task with unknown preparation", () => {
    const state = planningState();
    state.tasks = [task("accepted", {planned_start: "2026-10-03T11:00:00Z", planned_end: "2026-10-03T11:30:00Z", preparation_minutes: null}), task("candidate", {duration_minutes: 30})];
    expect(createPlacements(state, "2026-10-03", now).placements[0].start).toBe("2026-10-03T11:30:00.000Z");
  });
  it("rejects DST window ambiguity and fully reserved windows", () => {
    const state = planningState();
    state.timezone = "America/New_York";
    state.day_overrides = [{date: "2026-11-01", windows: [{start: "01:30", end: "02:30", reserve_minutes: 0}]}];
    state.tasks = [task("a", {intended_on: "2026-11-01"})];
    const result = createPlacements(state, "2026-11-01", new Date("2026-11-01T04:00:00Z"));
    expect(result.placements).toEqual([]);
    expect(result.reasons[0]).toContain("存在しないか複数");
    state.timezone = "Asia/Tokyo";
    state.day_overrides = [{date: "2026-10-03", windows: [{start: "19:00", end: "20:00", reserve_minutes: 60}]}];
    expect(createPlacements(state, "2026-10-03", now).placements).toEqual([]);
  });
});

describe("morning notification preparation and finish", () => {
  it("prepares a pure pending record, counts the display zone, and suppresses duplicate sent days after settings changes", () => {
    const state = notificationState();
    const before = structuredClone(state);
    const prepared = prepareMorningNotification(state, morning)!;
    expect(prepared).toMatchObject({state: "pending", timezone: "Asia/Tokyo", count_timezone: "Asia/Tokyo", count_local_date: "2026-10-03", counts: {today: 1, overdue: 0, carryover: 0, inbox: 0}});
    expect(state).toEqual(before);
    state.notification_deliveries.push(prepared);
    const sent = finishMorningNotification(state, prepared.id, {state: "sent", at: morning});
    expect(state.notification_deliveries[0].state).toBe("pending");
    state.notification_deliveries[0] = sent;
    state.notification_settings.timezone = "America/New_York";
    state.notification_settings.send_time = "20:00";
    expect(prepareMorningNotification(state, new Date("2026-10-03T00:00:00Z"))).toBeNull();
  });
  it("retries only confirmed failures within the original slot, recounts, and never retries unknown", () => {
    const state = notificationState();
    const prepared = prepareMorningNotification(state, morning)!;
    state.notification_deliveries.push(prepared);
    state.notification_deliveries[0] = finishMorningNotification(state, prepared.id, {state: "failed", at: morning, detail: "Confirmed request did not leave sender"});
    state.tasks.push(task("carry", {intended_on: "2026-10-02"}));
    const retry = prepareMorningNotification(state, new Date("2026-10-03T01:00:00Z"))!;
    expect(retry.id).toBe(prepared.id);
    expect(retry.counts.carryover).toBe(1);
    state.notification_deliveries[0] = retry;
    state.notification_deliveries[0] = finishMorningNotification(state, prepared.id, {state: "unknown", at: morning});
    expect(prepareMorningNotification(state, new Date("2026-10-03T02:00:00Z"))).toBeNull();
    expect(state.tasks.every(t => t.state === "scheduled")).toBe(true);
  });
  it("skips empty targets, permits inbox-only delivery, and blocks disabled/restored days and catchup", () => {
    const state = notificationState();
    state.tasks = [];
    expect(prepareMorningNotification(state, morning)?.state).toBe("skipped_empty");
    state.inbox.push({id: "note", raw_text: "private", source: "app", captured_at: morning.toISOString(), observed_at: null, status: "open", version: 1, task_id: null, deleted_at: null});
    const inboxOnly = prepareMorningNotification(state, morning)!;
    expect(inboxOnly.counts).toEqual({today: 0, overdue: 0, carryover: 0, inbox: 1});
    expect(JSON.stringify(inboxOnly)).not.toContain("private");
    expect(prepareMorningNotification(state, new Date("2026-10-03T00:00:00Z"))).toBeNull();
    state.suppress_notifications_on = "2026-10-03";
    expect(prepareMorningNotification(state, morning)).toBeNull();
    state.suppress_notifications_on = null;
    state.notification_settings.enabled = false;
    expect(prepareMorningNotification(state, morning)).toBeNull();
  });
  it("acquires a new slot only within the hour after send_time and once per local date", () => {
    const state = notificationState();
    expect(prepareMorningNotification(state, new Date("2026-10-02T22:59:00Z"))).toBeNull();
    expect(prepareMorningNotification(state, new Date("2026-10-03T00:00:00Z"))).toBeNull();
    expect(prepareMorningNotification(state, new Date("2026-10-02T23:59:59Z"))?.local_date).toBe("2026-10-03");
    const delivery = prepareMorningNotification(state, morning)!;
    state.notification_deliveries.push(delivery);
    state.notification_deliveries[0] = finishMorningNotification(state, delivery.id, {state: "sent", at: morning});
    expect(prepareMorningNotification(state, new Date("2026-10-02T23:30:00Z"))).toBeNull();
    expect(prepareMorningNotification(state, new Date("2026-10-03T23:45:00Z"))?.local_date).toBe("2026-10-04");
  });
  it("ends a late window at 23:59 instead of wrapping into the next local date", () => {
    const state = notificationState();
    state.notification_settings.send_time = "23:30";
    expect(prepareMorningNotification(state, new Date("2026-10-03T14:59:00Z"))?.local_date).toBe("2026-10-03");
    expect(prepareMorningNotification(state, new Date("2026-10-03T15:00:00Z"))).toBeNull();
    expect(prepareMorningNotification(state, new Date("2026-10-03T15:29:00Z"))).toBeNull();
  });
  it("allows DST-short or DST-long daily slots without overlap", () => {
    const spring = notificationSlot(new Date("2026-03-08T12:00:00Z"), "America/New_York");
    const fall = notificationSlot(new Date("2026-11-01T12:00:00Z"), "America/New_York");
    expect(Date.parse(spring.slot_end) - Date.parse(spring.slot_start)).toBe(23 * 3600000);
    expect(Date.parse(fall.slot_end) - Date.parse(fall.slot_start)).toBe(25 * 3600000);
  });
  it("keeps count timezone distinct during failed-slot retry and switches zone only into a nonoverlapping later day", () => {
    const state = notificationState();
    const original = prepareMorningNotification(state, morning)!;
    state.notification_deliveries.push({...original, state: "failed"});
    state.timezone = "America/New_York";
    state.notification_settings.timezone = "America/New_York";
    const retry = prepareMorningNotification(state, morning)!;
    expect(retry).toMatchObject({timezone: "Asia/Tokyo", local_date: "2026-10-03", count_timezone: "America/New_York", count_local_date: "2026-10-02"});
    state.notification_deliveries[0] = {...retry, state: "sent"};
    expect(prepareMorningNotification(state, new Date("2026-10-03T12:00:00Z"))).toBeNull();
    expect(prepareMorningNotification(state, new Date("2026-10-04T12:00:00Z"))?.timezone).toBe("America/New_York");
  });
  it("validates a persisted pending record before completion and rejects disabled retries", () => {
    const state = notificationState();
    expect(() => finishMorningNotification(state, "missing", {state: "sent", at: morning})).toThrow("送信中の通知記録");
    const delivery = prepareMorningNotification(state, morning)!;
    state.notification_deliveries.push({...delivery, state: "failed"});
    state.notification_settings.enabled = false;
    expect(prepareMorningNotification(state, morning)).toBeNull();
  });
});
