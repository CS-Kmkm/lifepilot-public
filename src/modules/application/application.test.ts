import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emptyState, type AppState, type Command } from "../../contracts/domain";
import type { ReceiptOriginalBlob, StateStore, StateTransaction } from "../../contracts/ports";
import { ApplicationService, validateCommand } from ".";
import { digest } from "./lifecycle";

/** Serial clone/commit fixture models the port, not real SQL. A rejection discards all edits. */
class MemoryStore implements StateStore {
  private owners = new Map<string, AppState>();
  private originals = new Map<string, Map<string, ReceiptOriginalBlob>>();
  private queue = Promise.resolve();
  read(owner: string): Promise<AppState> { return Promise.resolve(structuredClone(this.owners.get(owner) ?? emptyState())); }
  transact<T>(owner: string, work: (state: AppState, tx: StateTransaction) => Promise<T> | T): Promise<T> {
    const run = this.queue.then(async () => {
      const state = await this.read(owner), staged = new Map(this.originals.get(owner));
      const result = await work(state, { putOriginal: async blob => { if (!staged.has(blob.sha256)) staged.set(blob.sha256, blob); }, readOriginals: async shas => new Map(shas.flatMap(sha => staged.has(sha) ? [[sha, staged.get(sha)!] as const] : [])) });
      const referenced = new Set((state.receipts ?? []).map(r => r.original.sha256));
      this.owners.set(owner, state); this.originals.set(owner, new Map([...staged].filter(([sha]) => referenced.has(sha)))); return result;
    });
    this.queue = run.then(() => undefined, () => undefined); return run;
  }
  async readOriginals(owner: string, shas: string[]) { const stored = this.originals.get(owner) ?? new Map(); return new Map(shas.flatMap(sha => stored.has(sha) ? [[sha, stored.get(sha)!] as const] : [])); }
  close(): Promise<void> { return Promise.resolve(); }
}
const NOW = new Date("2026-10-02T22:30:00Z"); // Saturday Oct 3 in Tokyo.
const SECRET = "synthetic-test-secret-at-least-32-characters";
const request = (kind: string, payload: Record<string, unknown>, expected_version?: number): Command => ({ kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) });
function fixture() { const store = new MemoryStore(); return { store, service: new ApplicationService(store, { credentialSecret: SECRET }) }; }
async function addTask(service: ApplicationService, fields: Record<string, unknown> = {}) {
  return service.execute("owner", request("task.add", { title: "申請する", ...fields }), NOW);
}

describe("validated command boundaries", () => {
  it("preserves Unicode/raw whitespace, explicit zero, null and deadline unknown", () => {
    const command = validateCommand(request("capture.add", { raw_text: "  金曜までに申請\n" }));
    expect(command.payload).toEqual({ raw_text: "  金曜までに申請\n" });
    expect(validateCommand(request("task.add", { title: "準備", preparation_minutes: 0 })).payload).toMatchObject({ preparation_minutes: 0, duration_minutes: null, deadline: { kind: "unknown" } });
    expect(() => validateCommand(request("capture.add", { raw_text: "  \n" }))).toThrow();
    expect(() => validateCommand(request("capture.add", { raw_text: "😀".repeat(10001) }))).toThrow();
    expect(validateCommand(request("capture.add", { raw_text: "😀".repeat(10000) })).kind).toBe("capture.add");
  });
  it.each([
    request("task.add", { title: "a", intended_on: "2026-02-30" }),
    request("task.add", { title: "a", duration_minutes: -1 }),
    request("task.add", { title: "a", deadline: { kind: "instant", value: "2026-02-30T12:00:00Z" } }),
    request("task.add", { title: "a", deadline: { kind: "date", value: "2026-10-03", extra: true } }),
    request("capture.add", { raw_text: "a", owner_id: "other" }),
    request("settings.update", { timezone: "Invalid/Timezone", notification_settings: emptyState().notification_settings }, 0),
    request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "21:00", end: "19:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0),
    request("inbox.edit", { id: randomUUID(), raw_text: "new" }),
    { ...request("capture.add", { raw_text: "a" }), expected_version: 1 },
  ])("rejects invalid typed values %#", (command) => expect(() => validateCommand(command)).toThrow());
});

describe("notification route selection", () => {
  it("keeps webhook secrets out of app state but accepts opting into the server-configured route", async () => {
    const { service, store } = fixture();
    const settings = { enabled: true, send_time: "08:00", timezone: "Asia/Tokyo", channel: "webhook", webhook_url: "https://example.invalid/hook" };
    await expect(service.execute("owner", request("settings.update", { timezone: "Asia/Tokyo", notification_settings: settings }, 0), NOW))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect((await store.read("owner")).notification_settings.channel).toBe("local_preview");
    await service.execute("owner", request("settings.update", { timezone:"Asia/Tokyo",notification_settings:{...settings,webhook_url:null}},0),NOW);
    expect((await store.read("owner")).notification_settings.channel).toBe("webhook");
  });
});

describe("atomic commands and replay", () => {
  it("Capture is raw storage with no parsed task, date or completion", async () => {
    const { service, store } = fixture(), command = request("capture.add", { raw_text: "金曜までに申請" });
    const first = await service.execute("owner", command, NOW), second = await service.execute("owner", command, new Date(NOW.valueOf() + 1000));
    expect(second).toEqual(first);
    const state = await store.read("owner");
    expect(state.inbox).toHaveLength(1); expect(state.tasks).toHaveLength(0);
    expect(state.inbox[0]).toMatchObject({ captured_at: NOW.toISOString(), observed_at: null, source: "app" });
  });
  it("replays before stale versions; changed expected version or raw whitespace conflicts", async () => {
    const { service, store } = fixture(), added = await service.execute("owner", request("capture.add", { raw_text: " a " }), NOW);
    const edit = request("inbox.edit", { id: added.id!, raw_text: "b" }, 1), result = await service.execute("owner", edit, NOW);
    await service.execute("owner", request("inbox.edit", { id: added.id!, raw_text: "c" }, 2), NOW);
    expect(await service.execute("owner", edit, NOW)).toEqual(result);
    await expect(service.execute("owner", { ...edit, expected_version: 3 }, NOW)).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(service.execute("owner", { ...edit, payload: { id: added.id!, raw_text: " b" } }, NOW)).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect((await store.read("owner")).inbox[0].raw_text).toBe("c");
  });
  it("normalizes only schema defaults and equivalent explicit instants", async () => {
    const { service } = fixture(), command = request("task.add", { title: "日時", deadline: { kind: "instant", value: "2026-10-03T12:00:00+09:00" } });
    const result = await service.execute("owner", command, NOW);
    expect(await service.execute("owner", { ...command, payload: { ...command.payload, intended_on: null, duration_minutes: null, preparation_minutes: null, priority: 0, deadline: { kind: "instant", value: "2026-10-03T03:00:00Z" } } }, NOW)).toEqual(result);
  });
  it("organizes one linked task and unlink keeps target; editing raw text leaves title", async () => {
    const { service, store } = fixture(), added = await service.execute("owner", request("capture.add", { raw_text: "原文" }), NOW);
    const organize = request("inbox.organize", { id: added.id!, title: "申請", intended_on: "2026-10-03", deadline: { kind: "none" } }, 1);
    const organized = await service.execute("owner", organize, NOW);
    expect(await service.execute("owner", organize, NOW)).toEqual(organized);
    await expect(service.execute("owner", request("inbox.organize", organize.payload, 2), NOW)).rejects.toMatchObject({ code: "already_organized" });
    await service.execute("owner", request("inbox.edit", { id: added.id!, raw_text: "訂正原文" }, 2), NOW);
    expect((await store.read("owner")).tasks[0].title).toBe("申請");
    await service.execute("owner", request("inbox.unlink", { id: added.id! }, 3), NOW);
    const state = await store.read("owner"); expect(state.tasks).toHaveLength(1); expect(state.tasks[0].inbox_id).toBeNull(); expect(state.inbox[0].status).toBe("open");
  });
  it("isolates owner IDs and rolls back invalid partially edited aggregate", async () => {
    const { service, store } = fixture(), added = await addTask(service);
    await expect(service.execute("other", request("task.complete", { id: added.id! }, 1), NOW)).rejects.toMatchObject({ code: "not_found" });
    await expect(service.execute("owner", request("task.edit", { id: added.id!, title: "changed", planned_start: "2026-10-03T10:00:00Z", planned_end: null }, 1), NOW)).rejects.toMatchObject({ code: "invalid_input" });
    expect((await store.read("owner")).tasks[0]).toMatchObject({ title: "申請する", version: 1 });
  });
  it("different operation keys cannot create two completions", async () => {
    const { service, store } = fixture(), task = await addTask(service);
    const results = await Promise.allSettled([1, 2].map(() => service.execute("owner", request("task.complete", { id: task.id! }, 1), NOW)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await store.read("owner")).tasks[0]).toMatchObject({ state: "completed", completed_at: NOW.toISOString(), version: 2 });
  });
  it("Undo restores prior task with monotonic version and refuses subsequent changes", async () => {
    const { service, store } = fixture(), task = await addTask(service);
    await service.execute("owner", request("task.complete", { id: task.id! }, 1), NOW);
    let state = await store.read("owner");
    await service.execute("owner", request("action.undo", { id: state.journal.at(-1)!.id }, state.revision), NOW);
    state = await store.read("owner"); expect(state.tasks[0]).toMatchObject({ state: "unscheduled", completed_at: null, version: 3 });
    await service.execute("owner", request("task.edit", { id: task.id!, title: "変更" }, 3), NOW);
    state = await store.read("owner");
    await expect(service.execute("owner", request("action.undo", { id: state.journal[0].id }, state.revision), NOW)).rejects.toMatchObject({ code: "undo_dependency" });
  });
  it("task deletion unlinks Inbox; Undo restores both relations and removes tombstone", async () => {
    const { service, store } = fixture(), memo = await service.execute("owner", request("capture.add", { raw_text: "原文" }), NOW);
    const task = await service.execute("owner", request("inbox.organize", { id: memo.id!, title: "行動" }, 1), NOW);
    await service.execute("owner", request("task.delete", { id: task.id! }, 1), NOW);
    let state = await store.read("owner"); expect(state.inbox[0].status).toBe("open");
    await service.execute("owner", request("action.undo", { id: state.journal.at(-1)!.id }, state.revision), NOW);
    state = await store.read("owner"); expect(state.tasks[0].deleted_at).toBeNull(); expect(state.inbox[0].task_id).toBe(task.id); expect(state.deleted_ids).not.toContain(task.id);
  });
  it("completed metadata correction preserves completion and refuses planning changes", async () => {
    const { service, store } = fixture(), task = await addTask(service);
    await service.execute("owner", request("task.complete", { id: task.id! }, 1), NOW);
    await service.execute("owner", request("task.edit", { id: task.id!, title: "訂正済み", deadline: { kind: "none" } }, 2), NOW);
    expect((await store.read("owner")).tasks[0]).toMatchObject({ title: "訂正済み", state: "completed", completed_at: NOW.toISOString(), version: 3 });
    await expect(service.execute("owner", request("task.edit", { id: task.id!, intended_on: "2026-10-04" }, 3), NOW)).rejects.toMatchObject({ code: "invalid_transition" });
  });
});

describe("routine and placement constraints", () => {
  it("weekly boundaries apply to intended-date edits and implicit planned-date edits atomically", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("routine.add", { title: "Weekly", kind: "weekly", weekdays: [6], interval_days: 1, anchor_on: "2026-10-03" }), NOW);
    const before = await store.read("owner"), task = before.tasks[0];
    await expect(service.execute("owner", request("task.edit", { id: task.id, intended_on: "2026-10-10" }, 1), NOW)).rejects.toMatchObject({ code: "routine_boundary" });
    await expect(service.execute("owner", request("task.edit", { id: task.id, intended_on: null, planned_start: "2026-10-10T10:00:00Z", planned_end: "2026-10-10T11:00:00Z", preparation_minutes: 0 }, 1), NOW)).rejects.toMatchObject({ code: "routine_boundary" });
    expect(await store.read("owner")).toEqual(before);
    await service.execute("owner", request("task.edit", { id: task.id, intended_on: "2026-10-09" }, 1), NOW);
    expect((await store.read("owner")).tasks[0].intended_on).toBe("2026-10-09");
  });
  it("placement adoption cannot move weekly occurrence across its next natural date", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "19:00", end: "21:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0), NOW);
    await service.execute("owner", request("routine.add", { title: "Weekly", kind: "weekly", weekdays: [6], interval_days: 1, anchor_on: "2026-10-03" }), NOW);
    const task = (await store.read("owner")).tasks[0];
    await service.execute("owner", request("task.edit", { id: task.id, duration_minutes: 60, preparation_minutes: 0 }, 1), NOW);
    const proposed = await service.execute("owner", request("planning.propose", { date: "2026-10-10" }), NOW); expect(proposed.proposal!.placements).toHaveLength(1);
    const before = await store.read("owner");
    await expect(service.execute("owner", request("planning.apply", { id: proposed.id!, input_revision: proposed.proposal!.input_revision }), NOW)).rejects.toMatchObject({ code: "routine_boundary" });
    expect(await store.read("owner")).toEqual(before);
  });
  it("Undo skip refuses generated descendants and leaves the aggregate/export valid", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("routine.add", { title: "Laundry", kind: "after_completion", weekdays: [], interval_days: 2, anchor_on: "2026-10-03" }), NOW);
    const task = (await store.read("owner")).tasks[0];
    await service.execute("owner", request("task.skip", { id: task.id, next_confirmation_on: "2026-10-04" }, 1), NOW);
    const skipId = (await store.read("owner")).journal.at(-1)!.id;
    await service.snapshot("owner", new Date(NOW.valueOf() + 86400000));
    const before = await store.read("owner"); expect(before.tasks.filter((item) => item.state === "scheduled" || item.state === "unscheduled")).toHaveLength(1);
    await expect(service.execute("owner", request("action.undo", { id: skipId }, before.revision), new Date(NOW.valueOf() + 86400000))).rejects.toMatchObject({ code: "undo_dependency" });
    expect(await store.read("owner")).toEqual(before);
    await service.restore("new-owner", await service.exportData("owner", NOW), randomUUID(), 0, NOW);
  });
  it("Undo completion refuses restoring occupancy already taken by a subsequent plan", async () => {
    const { service, store } = fixture(), first = await addTask(service, { preparation_minutes: 0 });
    await service.execute("owner", request("task.edit", { id: first.id!, planned_start: "2026-10-03T10:00:00Z", planned_end: "2026-10-03T11:00:00Z" }, 1), NOW);
    await service.execute("owner", request("task.complete", { id: first.id! }, 2), NOW);
    const completionId = (await store.read("owner")).journal.at(-1)!.id;
    const second = await addTask(service, { title: "Subsequent", preparation_minutes: 0 });
    await service.execute("owner", request("task.edit", { id: second.id!, planned_start: "2026-10-03T10:00:00Z", planned_end: "2026-10-03T11:00:00Z" }, 1), NOW);
    const before = await store.read("owner");
    await expect(service.execute("owner", request("action.undo", { id: completionId }, before.revision), NOW)).rejects.toMatchObject({ code: "undo_dependency" });
    expect(await store.read("owner")).toEqual(before);
  });
  it("after-completion resume advances past consumed/tombstoned days and preserves paused open tasks", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("routine.add", { title: "Laundry", kind: "after_completion", weekdays: [], interval_days: 2, anchor_on: "2026-10-03" }), NOW);
    let state = await store.read("owner"); const original = state.tasks[0];
    await service.execute("owner", request("task.skip", { id: original.id, pause_routine: true }, 1), NOW);
    state = await store.read("owner"); await service.execute("owner", request("routine.toggle", { id: state.routines[0].id, active: true }, state.routines[0].version), NOW);
    state = await store.read("owner"); const resumed = state.tasks.find((item) => item.state === "scheduled" || item.state === "unscheduled")!; expect(resumed.occurrence_key).toBe("2026-10-04");
    await service.execute("owner", request("routine.toggle", { id: state.routines[0].id, active: false }, state.routines[0].version), NOW);
    state = await store.read("owner"); await service.execute("owner", request("routine.toggle", { id: state.routines[0].id, active: true }, state.routines[0].version), new Date(NOW.valueOf() + 7 * 86400000));
    state = await store.read("owner"); expect(state.tasks.filter((item) => item.state === "scheduled" || item.state === "unscheduled").map((item) => item.id)).toEqual([resumed.id]);
    await service.execute("owner", request("task.skip", { id: resumed.id, pause_routine: true }, 1), NOW);
    await service.execute("owner", request("task.delete", { id: resumed.id }, 2), NOW); await service.execute("owner", request("task.purge", { id: resumed.id }, 3), NOW);
    state = await store.read("owner"); await service.execute("owner", request("routine.toggle", { id: state.routines[0].id, active: true }, state.routines[0].version), NOW);
    state = await store.read("owner"); expect(state.tasks.filter((item) => item.state === "scheduled" || item.state === "unscheduled")[0].occurrence_key).toBe("2026-10-05");
  });
  it("explicit confirmation cannot silently choose a used day or a day before the original due", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("routine.add", { title: "Laundry", kind: "after_completion", weekdays: [], interval_days: 2, anchor_on: "2026-10-07" }), NOW);
    const task = (await store.read("owner")).tasks[0];
    await expect(service.execute("owner", request("task.skip", { id: task.id, next_confirmation_on: "2026-10-04" }, 1), NOW)).rejects.toMatchObject({ code: "routine_confirmation_conflict" });
    await expect(service.execute("owner", request("task.skip", { id: task.id, next_confirmation_on: "2026-10-07" }, 1), NOW)).rejects.toMatchObject({ code: "routine_confirmation_conflict" });
    await service.execute("owner", request("task.skip", { id: task.id, next_confirmation_on: "2026-10-08" }, 1), NOW);
    expect((await store.read("owner")).routines[0].anchor_on).toBe("2026-10-08");
  });
  it("routine synchronization is unique; unchanged snapshots keep revision; postpone respects next due", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("routine.add", { title: "掃除", kind: "weekly", weekdays: [6], interval_days: 1, anchor_on: "2026-10-03" }), NOW);
    const first = await service.snapshot("owner", NOW), second = await service.snapshot("owner", NOW);
    expect(first.state.tasks).toHaveLength(1); expect(second.state.revision).toBe(first.state.revision);
    expect((await store.read("owner")).tasks).toHaveLength(1);
    await expect(service.execute("owner", request("task.postpone", { id: first.state.tasks[0].id, intended_on: "2026-10-10" }, 1), NOW)).rejects.toMatchObject({ code: "routine_boundary" });
  });
  it("after-completion skip requires next date or pause and creates no completion", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("routine.add", { title: "洗濯", kind: "after_completion", weekdays: [], interval_days: 2, anchor_on: "2026-10-03" }), NOW);
    const task = (await store.read("owner")).tasks[0];
    await expect(service.execute("owner", request("task.skip", { id: task.id }, 1), NOW)).rejects.toMatchObject({ code: "confirmation_required" });
    await service.execute("owner", request("task.skip", { id: task.id, next_confirmation_on: "2026-10-07" }, 1), NOW);
    const state = await store.read("owner"); expect(state.routines[0].anchor_on).toBe("2026-10-07"); expect(state.tasks[0].completed_at).toBeNull();
  });
  it("generation changes no task; explicit application schedules but never completes", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "19:00", end: "21:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0), NOW);
    const task = await addTask(service, { intended_on: "2026-10-03", duration_minutes: 60, preparation_minutes: 0 });
    const proposed = await service.execute("owner", request("planning.propose", { date: "2026-10-03" }), NOW);
    expect((await store.read("owner")).tasks[0].planned_start).toBeNull(); expect(proposed.proposal!.placements).toHaveLength(1);
    await service.snapshot("owner", NOW);
    const apply = request("planning.apply", { id: proposed.id!, input_revision: proposed.proposal!.input_revision });
    const applied = await service.execute("owner", apply, NOW); expect(await service.execute("owner", apply, NOW)).toEqual(applied);
    const planned = (await store.read("owner")).tasks.find((item) => item.id === task.id)!;
    expect(planned.state).toBe("scheduled"); expect(planned.completed_at).toBeNull();
    await expect(service.execute("owner", request("planning.apply", apply.payload), NOW)).rejects.toMatchObject({ code: "proposal_conflict" });
  });
  it("changed input invalidates proposal; manual schedules cannot overlap protection", async () => {
    const { service } = fixture();
    const proposed = await service.execute("owner", request("planning.propose", { date: "2026-10-03" }), NOW), task = await addTask(service, { preparation_minutes: 0 });
    await expect(service.execute("owner", request("planning.apply", { id: proposed.id!, input_revision: proposed.proposal!.input_revision }), NOW)).rejects.toMatchObject({ code: "proposal_conflict" });
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: {} }, day_overrides: [], calendar_blocks: [{ id: randomUUID(), title: "休息", kind: "protected", start: "2026-10-03T10:00:00Z", end: "2026-10-03T11:00:00Z" }] }, task.revision), NOW);
    await expect(service.execute("owner", request("task.edit", { id: task.id!, planned_start: "2026-10-03T10:30:00Z", planned_end: "2026-10-03T11:30:00Z" }, 1), NOW)).rejects.toMatchObject({ code: "plan_conflict" });
  });
});

describe("credentials and lifecycle", () => {
  it("same-owner restore retains destination operation replay identities, including purged creations", async () => {
    const { service, store } = fixture(), capture = request("capture.add", { raw_text: "Saved memo" }), memo = await service.execute("owner", capture, NOW);
    const add = request("task.add", { title: "Saved task" }), task = await service.execute("owner", add, NOW), backup = await service.exportData("owner", NOW);
    let state = await store.read("owner"); await service.restore("owner", backup, randomUUID(), state.revision, NOW);
    state = await store.read("owner"); const revision = state.revision;
    expect(await service.execute("owner", capture, NOW)).toEqual(memo); expect(await service.execute("owner", add, NOW)).toEqual(task);
    expect((await store.read("owner")).revision).toBe(revision); expect((await store.read("owner")).inbox).toHaveLength(1); expect((await store.read("owner")).tasks).toHaveLength(1);
    await service.execute("owner", request("task.delete", { id: task.id! }, 1), NOW); await service.execute("owner", request("task.purge", { id: task.id! }, 2), NOW);
    state = await store.read("owner"); await service.restore("owner", backup, randomUUID(), state.revision, NOW);
    expect(await service.execute("owner", add, NOW)).toEqual(task); expect((await store.read("owner")).tasks).toHaveLength(0);
    await expect(service.execute("owner", { ...add, payload: { title: "Changed" } }, NOW)).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
  it("restore makes rejected proposal receipts inert and never imports another owner's receipt ledger", async () => {
    const { service, store } = fixture(), capture = request("capture.add", { raw_text: "source" }); await service.execute("source-owner", capture, NOW);
    const sourceBackup = await service.exportData("source-owner", NOW), propose = request("planning.propose", { date: "2026-10-03" }), proposed = await service.execute("owner", propose, NOW);
    const state = await store.read("owner"); await service.restore("owner", sourceBackup, randomUUID(), state.revision, NOW);
    const replay = await service.execute("owner", propose, NOW); expect(replay).toMatchObject({ id: proposed.id, revision: proposed.revision }); expect(replay.proposal).toBeUndefined();
    expect((await store.read("owner")).operations[`capture.add:${capture.operation_key}`]).toBeUndefined(); expect((await store.read("owner")).operations[`planning.propose:${propose.operation_key}`]).toBeDefined();
  });
  it("reflection text uses the same10000-codepoint bound for command and backup restore", async () => {
    const { service, store } = fixture(); await service.execute("owner", request("reflection.add", { helpful: "😀".repeat(10000), burden: null }), NOW);
    const backup = await service.exportData("owner", NOW); await service.restore("new-owner", backup, randomUUID(), 0, NOW);
    expect((await store.read("new-owner")).reflections[0].helpful).toBe("😀".repeat(10000));
    await expect(service.execute("owner", request("reflection.add", { helpful: "😀".repeat(10001), burden: null }), NOW)).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("purge removes unplaced proposal reasons and redacts proposal receipts without reexecuting", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "19:00", end: "21:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0), NOW);
    const taskRequest = request("task.add", { title: "private unplaced title" }), task = await service.execute("owner", taskRequest, NOW);
    const unrelatedRequest = request("capture.add", { raw_text: "unrelated memo" }), unrelated = await service.execute("owner", unrelatedRequest, NOW);
    const propose = request("planning.propose", { date: "2026-10-03" }), proposal = await service.execute("owner", propose, NOW);
    expect(proposal.proposal!.placements).toHaveLength(0); expect(proposal.proposal!.reasons.join()).toContain("private unplaced title");
    const originalDigest = (await store.read("owner")).operations[`planning.propose:${propose.operation_key}`].digest;
    await service.execute("owner", request("task.delete", { id: task.id! }, 1), NOW);
    await service.execute("owner", request("task.purge", { id: task.id! }, 2), NOW);
    const after = await store.read("owner"); expect(JSON.stringify(after)).not.toContain("private unplaced title"); expect(after.proposals).toHaveLength(0);
    expect(after.operations[`planning.propose:${propose.operation_key}`].digest).toBe(originalDigest);
    const replay = await service.execute("owner", propose, NOW); expect(replay).toMatchObject({ id: proposal.id, revision: proposal.revision }); expect(replay.proposal).toBeUndefined();
    expect((await store.read("owner")).revision).toBe(after.revision); expect((await store.read("owner")).proposals).toHaveLength(0);
    expect(await service.execute("owner", unrelatedRequest, NOW)).toEqual(unrelated);
    expect(await service.execute("owner", taskRequest, NOW)).toEqual(task); expect((await store.read("owner")).tasks).toHaveLength(0);
    await expect(service.execute("owner", { ...propose, payload: { date: "2026-10-04" } }, NOW)).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
  it("30-day expiry removes derived proposal text/receipts while proven-unaffected receipts remain exact", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "19:00", end: "21:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0), NOW);
    const task = await addTask(service, { title: "private expired proposal title" }), propose = request("planning.propose", { date: "2026-10-03" });
    await service.execute("owner", propose, NOW);
    const unaffectedId = randomUUID(), unaffectedKey = `planning.propose:${randomUUID()}`;
    const unaffected = { revision: 1, id: unaffectedId, proposal: { id: unaffectedId, input_revision: 1, expires_at: NOW.toISOString(), placements: [], reasons: [], state: "rejected" as const } };
    await store.transact("owner", (state) => { state.operations[unaffectedKey] = { digest: "synthetic-unaffected", result: structuredClone(unaffected) }; state.proposals.push(structuredClone(unaffected.proposal)); });
    await service.execute("owner", request("task.delete", { id: task.id! }, 1), NOW);
    await service.snapshot("owner", new Date(NOW.valueOf() + 30 * 86400000));
    const state = await store.read("owner"); expect(JSON.stringify(state)).not.toContain("private expired proposal title");
    expect(state.operations[unaffectedKey].result).toEqual(unaffected); expect(state.proposals).toEqual([unaffected.proposal]);
    expect((await service.execute("owner", propose, NOW)).proposal).toBeUndefined();
  });
  it("portable output drops journal before values linked to deleted Inbox and unplaced reasons", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "19:00", end: "21:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0), NOW);
    const memo = await service.execute("owner", request("capture.add", { raw_text: "private deleted memo" }), NOW);
    const task = await service.execute("owner", request("inbox.organize", { id: memo.id!, title: "Separate action" }, 1), NOW);
    await service.execute("owner", request("task.edit", { id: task.id!, title: "Edited action" }, 1), NOW);
    const before = await store.read("owner"), editId = before.journal.at(-1)!.id;
    expect(before.journal.at(-1)!.refs).toEqual([`task:${task.id}`]); expect(before.journal.at(-1)!.before[`task:${task.id}`]).toMatchObject({ inbox_id: memo.id });
    await service.execute("owner", request("planning.propose", { date: "2026-10-03" }), NOW);
    await service.execute("owner", request("inbox.delete", { id: memo.id! }, 2), NOW);
    const bundle = await service.exportData("owner", NOW); expect(bundle.state.journal.some((entry) => entry.id === editId)).toBe(false); expect(bundle.state.proposals).toHaveLength(0);
    expect(JSON.stringify(bundle)).not.toContain("private deleted memo"); expect(bundle.state.tasks[0].title).toBe("Edited action");
  });
  it("older backup restoration reapplies ledger to journal before links and unplaced reasons", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("planning.settings", { weekly_template: { weekdays: { 6: [{ start: "19:00", end: "21:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] }, 0), NOW);
    const memo = await service.execute("owner", request("capture.add", { raw_text: "private old memo" }), NOW);
    const task = await service.execute("owner", request("inbox.organize", { id: memo.id!, title: "private derived title" }, 1), NOW);
    await service.execute("owner", request("task.edit", { id: task.id!, title: "Retained separate action" }, 1), NOW);
    const editId = (await store.read("owner")).journal.at(-1)!.id;
    await service.execute("owner", request("planning.propose", { date: "2026-10-03" }), NOW);
    const bundle = await service.exportData("owner", NOW); expect(bundle.state.proposals).toHaveLength(1); expect(bundle.state.journal.some((entry) => entry.id === editId)).toBe(true);
    await service.execute("owner", request("inbox.delete", { id: memo.id! }, 2), NOW);
    await service.execute("owner", request("inbox.purge", { id: memo.id! }, 3), NOW);
    const current = await store.read("owner"); await service.restore("owner", bundle, randomUUID(), current.revision, NOW);
    const restored = await store.read("owner"); expect(restored.inbox).toHaveLength(0); expect(restored.tasks[0].inbox_id).toBeNull(); expect(restored.proposals).toHaveLength(0);
    expect(restored.journal.some((entry) => entry.id === editId)).toBe(false); expect(JSON.stringify(restored)).not.toContain("private old memo"); expect(JSON.stringify(restored)).not.toContain("private derived title");
  });
  it("trash restore detaches related items and Undo restore reapplies tombstone", async () => {
    const { service, store } = fixture(), memo = await service.execute("owner", request("capture.add", { raw_text: "原文" }), NOW);
    await service.execute("owner", request("inbox.organize", { id: memo.id!, title: "申請" }, 1), NOW);
    await service.execute("owner", request("inbox.delete", { id: memo.id! }, 2), NOW);
    await service.execute("owner", request("inbox.restore", { id: memo.id! }, 3), NOW);
    let state = await store.read("owner"); expect(state.inbox[0]).toMatchObject({ status: "open", task_id: null, deleted_at: null, version: 4 }); expect(state.tasks[0].inbox_id).toBeNull();
    await service.execute("owner", request("action.undo", { id: state.journal.at(-1)!.id }, state.revision), NOW);
    state = await store.read("owner"); expect(state.inbox[0].deleted_at).toBe(NOW.toISOString()); expect(state.deleted_ids).toContain(memo.id);
  });
  it("task trash restore preserves completed state but never restores old Inbox linkage", async () => {
    const { service, store } = fixture(), memo = await service.execute("owner", request("capture.add", { raw_text: "原文" }), NOW);
    const task = await service.execute("owner", request("inbox.organize", { id: memo.id!, title: "申請" }, 1), NOW);
    await service.execute("owner", request("task.complete", { id: task.id! }, 1), NOW);
    await service.execute("owner", request("task.delete", { id: task.id! }, 2), NOW);
    await service.execute("owner", request("task.restore", { id: task.id! }, 3), NOW);
    const state = await store.read("owner"); expect(state.tasks[0]).toMatchObject({ state: "completed", completed_at: NOW.toISOString(), inbox_id: null, deleted_at: null }); expect(state.inbox[0].task_id).toBeNull();
  });
  it("hard purge erases raw history/proposals but preserves tombstones; only trash can purge", async () => {
    const { service, store } = fixture(), memo = await service.execute("owner", request("capture.add", { raw_text: "private purged raw" }), NOW);
    await expect(service.execute("owner", request("inbox.purge", { id: memo.id! }, 1), NOW)).rejects.toMatchObject({ code: "invalid_transition" });
    await service.execute("owner", request("inbox.delete", { id: memo.id! }, 1), NOW);
    const purge = request("inbox.purge", { id: memo.id! }, 2), result = await service.execute("owner", purge, NOW);
    expect(await service.execute("owner", purge, NOW)).toEqual(result);
    const state = await store.read("owner"); expect(state.inbox).toHaveLength(0); expect(state.deleted_ids).toContain(memo.id); expect(JSON.stringify(state)).not.toContain("private purged raw");
    await expect(service.execute("owner", request("inbox.restore", { id: memo.id! }, 2), NOW)).rejects.toMatchObject({ code: "not_found" });
  });
  it("snapshot expires30-day trash, removes raw history and changes revision exactly once", async () => {
    const { service, store } = fixture(), memo = await service.execute("owner", request("capture.add", { raw_text: "expired private raw" }), NOW);
    await service.execute("owner", request("inbox.delete", { id: memo.id! }, 1), NOW);
    const initial = await store.read("owner"), beforeExpiry = await service.snapshot("owner", new Date(NOW.valueOf() + 30 * 86400000 - 1));
    expect(beforeExpiry.state.inbox).toHaveLength(1); expect(beforeExpiry.state.revision).toBe(initial.revision);
    const expired = await service.snapshot("owner", new Date(NOW.valueOf() + 30 * 86400000));
    expect(expired.state.inbox).toHaveLength(0); expect(expired.state.revision).toBe(initial.revision + 1); expect(JSON.stringify(expired)).not.toContain("expired private raw");
    expect((await service.snapshot("owner", new Date(NOW.valueOf() + 31 * 86400000))).state.revision).toBe(expired.state.revision);
  });
  it("display timezone changes preserve stored action dates and backup roundtrip", async () => {
    const { service, store } = fixture(), task = await addTask(service, { intended_on: "2026-10-03", preparation_minutes: 0 });
    await service.execute("owner", request("task.edit", { id: task.id!, planned_start: "2026-10-03T01:00:00Z", planned_end: "2026-10-03T02:00:00Z" }, 1), NOW);
    const state = await store.read("owner");
    await service.execute("owner", request("settings.update", { timezone: "America/Los_Angeles", notification_settings: state.notification_settings }, state.revision), NOW);
    const bundle = await service.exportData("owner", NOW); expect(bundle.state.tasks[0].intended_on).toBe("2026-10-03");
    await service.restore("new-owner", bundle, randomUUID(), 0, NOW); expect((await store.read("new-owner")).tasks[0].planned_start).toBe("2026-10-03T01:00:00.000Z");
  });
  it("hashes append-only credentials; deterministic replay token is never persisted plaintext", async () => {
    const { service, store } = fixture(), create = request("credential.create", { label: "iPhone" }), minted = await service.execute("owner", create, NOW);
    expect(await service.execute("owner", create, NOW)).toEqual(minted);
    expect(JSON.stringify(await store.read("owner"))).not.toContain(minted.token!);
    const capture = request("capture.add", { raw_text: "外からのメモ" });
    expect(await service.capture(minted.token!, capture, NOW)).toEqual(await service.capture(minted.token!, capture, NOW));
    expect((await store.read("owner")).inbox[0].source).toBe("capture");
    await expect(service.capture(minted.token!, request("task.add", { title: "unauthorized" }), NOW)).rejects.toMatchObject({ code: "forbidden" });
    const state = await store.read("owner");
    await service.execute("owner", request("credential.revoke", { id: minted.id! }, state.revision), NOW);
    await expect(service.capture(minted.token!, capture, NOW)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(service.capture(minted.token!.slice(0, -1) + "x", capture, NOW)).rejects.toMatchObject({ code: "unauthorized" });
    expect((await store.read("owner")).inbox).toHaveLength(1);
  });
  it("snapshot/export omit hashes, receipts, tokens; export excludes deleted raw/history", async () => {
    const { service, store } = fixture(), credential = await service.execute("owner", request("credential.create", { label: "Test" }), NOW);
    const memo = await service.execute("owner", request("capture.add", { raw_text: "deleted private text" }), NOW);
    await service.execute("owner", request("inbox.delete", { id: memo.id! }, 1), NOW);
    const snapshot = await service.snapshot("owner", NOW), bundle = await service.exportData("owner", NOW), hash = (await store.read("owner")).credentials[0].secret_hash;
    for (const visible of [snapshot, bundle]) { expect(JSON.stringify(visible)).not.toContain(hash); expect(JSON.stringify(visible)).not.toContain(credential.token!); expect(JSON.stringify(visible)).not.toContain('"operations"'); }
    expect(JSON.stringify(bundle)).not.toContain("deleted private text"); expect(bundle.manifest.inbox_count).toBe(0);
  });
  it("restores linked data, rejects pending proposals, drops credentials and suppresses day", async () => {
    const { service, store } = fixture();
    await service.execute("owner", request("credential.create", { label: "Test" }), NOW);
    const memo = await service.execute("owner", request("capture.add", { raw_text: "原文" }), NOW);
    await service.execute("owner", request("inbox.organize", { id: memo.id!, title: "申請" }, 1), NOW);
    await service.execute("owner", request("planning.propose", { date: "2026-10-03" }), NOW);
    const bundle = await service.exportData("owner", NOW), key = randomUUID(), result = await service.restore("new-owner", bundle, key, 0, NOW);
    expect(await service.restore("new-owner", bundle, key, 0, NOW)).toEqual(result);
    const restored = await store.read("new-owner"); expect(restored.inbox[0].task_id).toBe(restored.tasks[0].id); expect(restored.credentials).toHaveLength(0);
    expect(restored.proposals[0].state).toBe("rejected"); expect(restored.notification_settings.enabled).toBe(false); expect(restored.suppress_notifications_on).toBe("2026-10-03");
  });
  it("reapplies deletion ledger over older backup", async () => {
    const { service, store } = fixture(), task = await addTask(service), bundle = await service.exportData("owner", NOW);
    await service.execute("owner", request("task.delete", { id: task.id! }, 1), NOW);
    const state = await store.read("owner"); await service.restore("owner", bundle, randomUUID(), state.revision, NOW);
    const restored = await store.read("owner"); expect(restored.tasks).toHaveLength(0); expect(restored.deleted_ids).toContain(task.id);
  });
  it("rejects tampering, fake journal identity and bad links even with recomputed checksum", async () => {
    const { service } = fixture(); await addTask(service);
    const bundle = await service.exportData("owner", NOW), corrupted = structuredClone(bundle); corrupted.state.tasks[0].title = "tampered";
    await expect(service.restore("new", corrupted, randomUUID(), 0, NOW)).rejects.toMatchObject({ code: "invalid_backup" });
    const poison = structuredClone(bundle), journal = poison.state.journal[0], ref = journal.refs[0];
    journal.before[ref] = { ...poison.state.tasks[0], id: randomUUID() }; poison.manifest.sha256 = digest(poison.state);
    await expect(service.restore("new", poison, randomUUID(), 0, NOW)).rejects.toMatchObject({ code: "invalid_backup" });
    const orphan = structuredClone(bundle); orphan.state.tasks[0].inbox_id = randomUUID(); orphan.manifest.sha256 = digest(orphan.state);
    await expect(service.restore("new", orphan, randomUUID(), 0, NOW)).rejects.toMatchObject({ code: "invalid_backup" });
  });
  it("clear removes credentials and tombstones; replay does not clear newly added data", async () => {
    const { service, store } = fixture(); await addTask(service); await service.execute("owner", request("credential.create", { label: "Test" }), NOW);
    const state = await store.read("owner"), clear = request("data.clear", { confirmation: "DELETE" }, state.revision), result = await service.execute("owner", clear, NOW);
    await addTask(service, { title: "新しい入力" }); expect(await service.execute("owner", clear, NOW)).toEqual(result);
    const after = await store.read("owner"); expect(after.tasks).toHaveLength(1); expect(after.credentials).toHaveLength(0); expect(after.deleted_ids).toHaveLength(0);
  });
});
