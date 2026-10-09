import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { digest, validateExport } from "@/modules/application/lifecycle";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { emptyState, type AppState, type Command, type Task } from "@/contracts/domain";
import { isResolvedPrerequisite, unmetPrerequisites, validateDependencies, waivedLabel, waivedPrerequisites } from "@/contracts/dependencies";
import { createPlacements } from "@/modules/rules";

const now = new Date("2026-10-05T00:00:00Z");
const stores: EmbeddedPostgresStore[] = [];
afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
const command = (kind: string, payload: Record<string, unknown>, expected_version?: number): Command => ({ kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) });
function fixture() {
  const store = new EmbeddedPostgresStore(); stores.push(store);
  const service = new ApplicationService(store, { credentialSecret: "dependencies-synthetic-secret-".repeat(3) });
  const run = (kind: string, payload: Record<string, unknown>, version?: number) => service.execute("owner", command(kind, payload, version), now);
  const read = async () => (await service.snapshot("owner", now)).state;
  const add = async (title: string) => (await run("task.add", { title, intended_on: "2026-10-05", duration_minutes: 20, preparation_minutes: 0, deadline: { kind: "none" } })).id!;
  const task = async (id: string) => (await read()).tasks.find(task => task.id === id)!;
  const dependencies = async (id: string, prerequisite_ids: string[]) => { const state = await read(); return run("task.dependencies", { id, prerequisite_ids, input_revision: state.revision }, state.tasks.find(task => task.id === id)!.version); };
  return { store, service, run, read, add, task, dependencies };
}
const procedure = (task_ids: string[] = []) => ({ title: "合成の申請", state: "preparing", task_ids, deadline: { kind: "date", value: "2026-10-31" }, deadline_timezone: "Asia/Tokyo", deadline_evidence: "本人が案内の記載を確認", evidence_confirmed_on: "2026-10-05", guidance_source: "本人が持つ案内", required_documents: "申請書", next_action: "書類を準備", counterpart_status: "unknown" });

describe("typed task DAG and manual procedures", () => {
  it("keeps an undone procedure addition deleted across old-backup restore and Undo replay", async () => {
    const f = fixture();
    const created = await f.run("procedure.add", procedure());
    const bundle = await f.service.exportData("owner", now);
    const before = await f.read();
    const undo = command("action.undo", { id: before.journal.at(-1)!.id }, before.revision);
    await f.service.execute("owner", undo, now);
    expect((await f.read()).deleted_ids).toContain(created.id);
    await f.service.restore("owner", bundle, randomUUID(), (await f.read()).revision, now);
    expect((await f.read()).procedures).toEqual([]);
    await f.service.execute("owner", undo, now);
    expect((await f.read()).procedures).toEqual([]);
    expect((await f.service.exportData("owner", now)).state.procedures).toEqual([]);
  }, 30000);
  it("rejects self, duplicate, cycle, missing, foreign and deleted references atomically", async () => {
    const f = fixture(); const a = await f.add("A"), b = await f.add("B"), c = await f.add("C");
    await f.dependencies(b, [a]); await f.dependencies(c, [b]);
    await expect(f.dependencies(a, [c])).rejects.toMatchObject({ code: "dependency_cycle" });
    await expect(f.dependencies(a, [a])).rejects.toMatchObject({ code: "dependency_cycle" });
    await expect(f.dependencies(a, [b, b])).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.dependencies(a, [randomUUID()])).rejects.toMatchObject({ code: "dependency_reference" });
    const foreign = await f.service.execute("foreign", command("task.add", { title: "別所有者" }), now);
    await expect(f.dependencies(a, [foreign.id!])).rejects.toMatchObject({ code: "dependency_reference" });
    const deleted = await f.add("削除済み"); await f.run("task.delete", { id: deleted }, 1);
    await expect(f.dependencies(a, [deleted])).rejects.toMatchObject({ code: "dependency_reference" });
    expect((await f.task(a)).prerequisite_ids).toEqual([]);
  }, 30000);

  it("derives waiting, explains placement and completion candidates, and never auto-completes", async () => {
    const f = fixture(); const a = await f.add("書類取得"), b = await f.add("申請提出"); await f.dependencies(b, [a]);
    const state = await f.read(); state.weekly_template.weekdays["1"] = [{ start: "10:00", end: "12:00", reserve_minutes: 0 }];
    const placements = createPlacements({ ...state, credentials: [], operations: {}, receipts: [] }, "2026-10-05", now);
    expect(placements.placements.map(p => p.task_id)).not.toContain(b);
    expect(placements.reasons.join("\n")).toContain("未完了の前提: 書類取得");
    await expect(f.run("task.complete", { id: b }, (await f.task(b)).version)).rejects.toMatchObject({ code: "dependency_waiting", status: 409 });
    await expect(f.run("task.edit", { id: b, planned_start: "2026-10-05T01:00:00Z", planned_end: "2026-10-05T01:20:00Z" }, (await f.task(b)).version)).rejects.toMatchObject({ code: "dependency_waiting" });
    await f.run("task.complete", { id: a }, 1);
    expect(unmetPrerequisites(await f.read(), await f.task(b))).toEqual([]);
    expect((await f.task(b)).state).toBe("unscheduled");
    await f.run("task.complete", { id: b }, (await f.task(b)).version);
    expect((await f.task(b)).state).toBe("completed");
  }, 30000);

  it("a skipped prerequisite resolves waiting for placement and completion while keeping its own skipped state", async () => {
    const f = fixture(); const a = await f.add("書類取得"), b = await f.add("申請提出"), c = await f.add("申請控え"); await f.dependencies(b, [a]); await f.dependencies(c, [a]);
    await f.run("task.skip", { id: a }, 1);
    const state = await f.read(); state.weekly_template.weekdays["1"] = [{ start: "10:00", end: "12:00", reserve_minutes: 0 }];
    expect(unmetPrerequisites(state, await f.task(b))).toEqual([]); expect(waivedPrerequisites(state, await f.task(b))).toEqual([{ id: a, title: "書類取得", state: "skipped" }]);
    expect(createPlacements({ ...state, credentials: [], operations: {}, receipts: [] }, "2026-10-05", now).placements.map(p => p.task_id)).toContain(b);
    await f.run("task.edit", { id: b, planned_start: "2026-10-05T01:00:00Z", planned_end: "2026-10-05T01:20:00Z" }, (await f.task(b)).version);
    await f.run("task.complete", { id: c }, (await f.task(c)).version);
    expect(await f.task(b)).toMatchObject({ state: "scheduled" }); expect(await f.task(c)).toMatchObject({ state: "completed" });
    expect(await f.task(a)).toMatchObject({ state: "skipped", completed_at: null });
    const beforeB = await f.task(b), beforeC = await f.task(c);
    const reopened = await f.run("task.reopen", { id: a }, (await f.task(a)).version);
    expect(reopened.message).toContain("申請提出"); expect(await f.task(b)).toEqual(beforeB); expect(await f.task(c)).toEqual(beforeC);
    expect(unmetPrerequisites(await f.read(), beforeB)).toEqual([{ id: a, title: "書類取得" }]);
  }, 30000);

  it("a missed routine occurrence resolves its dependent and stays missed", async () => {
    const f = fixture(); await f.run("routine.add", { title: "週次の確認", kind: "weekly", weekdays: [1], interval_days: 1, anchor_on: "2026-10-05" });
    const occurrence = (await f.read()).tasks.find(task => task.routine_id)!.id, b = await f.add("確認後の連絡"); await f.dependencies(b, [occurrence]);
    await expect(f.run("task.complete", { id: b }, (await f.task(b)).version)).rejects.toMatchObject({ code: "dependency_waiting" });
    const later = new Date("2026-10-12T00:00:00Z"), state = (await f.service.snapshot("owner", later)).state;
    expect(state.tasks.find(task => task.id === occurrence)!.state).toBe("missed");
    expect(unmetPrerequisites(state, state.tasks.find(task => task.id === b)!)).toEqual([]);
    expect(waivedPrerequisites(state, state.tasks.find(task => task.id === b)!).map(item => waivedLabel(item))).toEqual(["前提『週次の確認』は未実施"]);
    await f.service.execute("owner", command("task.complete", { id: b }, state.tasks.find(task => task.id === b)!.version), later);
    expect((await f.task(b)).state).toBe("completed"); expect((await f.task(occurrence)).state).toBe("missed");
  }, 30000);

  it("only completed, skipped or missed live prerequisites are resolved; cancelled and deleted keep blocking", () => {
    const base = { id: "p", title: "前提", deleted_at: null } as Task, dependent = { id: "d", prerequisite_ids: ["p"] } as Task;
    for (const state of ["completed", "skipped", "missed"] as const) { expect(isResolvedPrerequisite({ ...base, state })).toBe(true); expect(unmetPrerequisites({ tasks: [{ ...base, state }] }, dependent)).toEqual([]); }
    for (const state of ["unscheduled", "scheduled", "cancelled"] as const) { expect(isResolvedPrerequisite({ ...base, state })).toBe(false); expect(unmetPrerequisites({ tasks: [{ ...base, state }] }, dependent)).toEqual([{ id: "p", title: "前提" }]); }
    expect(unmetPrerequisites({ tasks: [{ ...base, state: "skipped", deleted_at: now.toISOString() }] }, dependent)).toHaveLength(1);
    expect(waivedPrerequisites({ tasks: [{ ...base, state: "completed" }] }, dependent)).toEqual([]);
  });

  it("Undo of a prerequisite's skip is refused while a dependent holds a placement, allowed otherwise; placement Undo follows the resolved rule", async () => {
    const f = fixture(); const a = await f.add("前提"), b = await f.add("後続"); await f.dependencies(b, [a]);
    await f.run("task.skip", { id: a }, 1); const skip = (await f.read()).journal.at(-1)!;
    const slot = { planned_start: "2026-10-05T01:00:00.000Z", planned_end: "2026-10-05T01:20:00.000Z" };
    await f.run("task.edit", { id: b, ...slot }, (await f.task(b)).version);
    const before = await f.read();
    await expect(f.run("action.undo", { id: skip.id }, before.revision)).rejects.toMatchObject({ code: "undo_dependency", status: 409, message: expect.stringContaining("採用済み予定・完了がある関連タスク: 後続") });
    expect((await f.read()).tasks).toEqual(before.tasks);
    await f.run("task.edit", { id: b, planned_start: null, planned_end: null }, (await f.task(b)).version);
    const removal = (await f.read()).journal.at(-1)!;
    await f.run("action.undo", { id: removal.id }, (await f.read()).revision);
    expect(await f.task(b)).toMatchObject({ ...slot, state: "scheduled" }); expect((await f.task(a)).state).toBe("skipped");
    await f.run("task.edit", { id: b, planned_start: null, planned_end: null }, (await f.task(b)).version);
    await f.run("action.undo", { id: skip.id }, (await f.read()).revision);
    expect((await f.task(a)).state).toBe("unscheduled"); expect(unmetPrerequisites(await f.read(), await f.task(b))).toHaveLength(1);
  }, 30000);

  it("retains confirmed schedules/completions after reopening or changing prerequisites; guarded Undo offers correction", async () => {
    const f = fixture(); const a = await f.add("前提"), b = await f.add("後続予定"), c = await f.add("後続完了");
    await f.dependencies(b, [a]); await f.dependencies(c, [a]); await f.run("task.complete", { id: a }, 1);
    const completion = (await f.read()).journal.at(-1)!;
    await f.run("task.edit", { id: b, planned_start: "2026-10-05T01:00:00Z", planned_end: "2026-10-05T01:20:00Z" }, (await f.task(b)).version);
    await f.run("task.complete", { id: c }, (await f.task(c)).version);
    const beforeB = await f.task(b), beforeC = await f.task(c);
    await expect(f.run("action.undo", { id: completion.id }, (await f.read()).revision)).rejects.toMatchObject({ code: "undo_dependency" });
    const reopened = await f.run("task.reopen", { id: a }, (await f.task(a)).version);
    expect(reopened.message).toContain("後続予定");
    expect(await f.task(b)).toEqual(beforeB); expect(await f.task(c)).toEqual(beforeC);
    expect(unmetPrerequisites(await f.read(), beforeC)).toHaveLength(1);
    const d = await f.add("追加前提"); await f.dependencies(c, [d]);
    expect((await f.task(c)).completed_at).toBe(beforeC.completed_at);
  }, 30000);

  it("Undo that re-creates a removed placement requires completed prerequisites in the prospective state", async () => {
    const f = fixture(); const a = await f.add("書類取得"), b = await f.add("申請提出"); await f.dependencies(b, [a]); await f.run("task.complete", { id: a }, 1);
    const slot = { planned_start: "2026-10-05T01:00:00.000Z", planned_end: "2026-10-05T01:20:00.000Z" };
    await f.run("task.edit", { id: b, ...slot }, (await f.task(b)).version);
    await f.run("task.edit", { id: b, planned_start: null, planned_end: null }, (await f.task(b)).version);
    const removal = (await f.read()).journal.at(-1)!;
    await f.run("task.reopen", { id: a }, (await f.task(a)).version);
    const before = await f.read();
    await expect(f.run("action.undo", { id: removal.id }, before.revision)).rejects.toMatchObject({ code: "undo_dependency", status: 409, message: expect.stringContaining("未完了の前提: 書類取得") });
    let state = await f.read(); expect(state.revision).toBe(before.revision); expect(state.tasks).toEqual(before.tasks); expect(state.journal.at(-1)!.undone).toBe(false);
    await f.run("task.complete", { id: a }, (await f.task(a)).version);
    await f.run("action.undo", { id: removal.id }, (await f.read()).revision);
    state = await f.read(); expect(state.tasks.find(task => task.id === b)).toMatchObject({ ...slot, state: "scheduled" });
  }, 30000);

  it("Undo of a skip re-activates the kept placement only when prerequisites are completed", async () => {
    const f = fixture(); const a = await f.add("前提"), b = await f.add("後続"); await f.dependencies(b, [a]); await f.run("task.complete", { id: a }, 1);
    const slot = { planned_start: "2026-10-05T01:00:00.000Z", planned_end: "2026-10-05T01:20:00.000Z" };
    await f.run("task.edit", { id: b, ...slot }, (await f.task(b)).version);
    await f.run("task.skip", { id: b }, (await f.task(b)).version);
    const skip = (await f.read()).journal.at(-1)!; expect(await f.task(b)).toMatchObject({ ...slot, state: "skipped" });
    await f.run("task.reopen", { id: a }, (await f.task(a)).version);
    const before = await f.read();
    await expect(f.run("action.undo", { id: skip.id }, before.revision)).rejects.toMatchObject({ code: "undo_dependency", status: 409, message: expect.stringContaining("未完了の前提: 前提") });
    const state = await f.read(); expect(state.revision).toBe(before.revision); expect(state.tasks).toEqual(before.tasks);
    await f.run("task.complete", { id: a }, (await f.task(a)).version);
    await f.run("action.undo", { id: skip.id }, (await f.read()).revision);
    expect(await f.task(b)).toMatchObject({ ...slot, state: "scheduled" });
  }, 30000);

  it("Undo of a placed dependent's completion follows completion rules even while its prerequisite is unfinished", async () => {
    const f = fixture(); const a = await f.add("前提"), b = await f.add("後続"); await f.dependencies(b, [a]); await f.run("task.complete", { id: a }, 1);
    const slot = { planned_start: "2026-10-05T01:00:00.000Z", planned_end: "2026-10-05T01:20:00.000Z" };
    await f.run("task.edit", { id: b, ...slot }, (await f.task(b)).version);
    await f.run("task.complete", { id: b }, (await f.task(b)).version);
    const completion = (await f.read()).journal.at(-1)!;
    await f.run("task.reopen", { id: a }, (await f.task(a)).version);
    await f.run("action.undo", { id: completion.id }, (await f.read()).revision);
    expect(await f.task(b)).toMatchObject({ ...slot, state: "scheduled", completed_at: null }); expect((await f.task(a)).state).toBe("unscheduled");
  }, 30000);

  it("Undo that keeps or removes a placement is unaffected by an unfinished prerequisite", async () => {
    const f = fixture(); const a = await f.add("前提"), b = await f.add("後続"), c = await f.add("後続2"); await f.dependencies(b, [a]); await f.dependencies(c, [a]); await f.run("task.complete", { id: a }, 1);
    const slot = { planned_start: "2026-10-05T01:00:00.000Z", planned_end: "2026-10-05T01:20:00.000Z" };
    await f.run("task.edit", { id: b, ...slot }, (await f.task(b)).version);
    await f.run("task.edit", { id: c, planned_start: "2026-10-05T02:00:00Z", planned_end: "2026-10-05T02:20:00Z" }, (await f.task(c)).version);
    const placement = (await f.read()).journal.at(-1)!;
    await f.run("task.reopen", { id: a }, (await f.task(a)).version);
    await f.run("task.edit", { id: b, title: "後続（改名）" }, (await f.task(b)).version);
    const rename = (await f.read()).journal.at(-1)!;
    await f.run("action.undo", { id: rename.id }, (await f.read()).revision);
    expect(await f.task(b)).toMatchObject({ title: "後続", ...slot, state: "scheduled" });
    await f.run("action.undo", { id: placement.id }, (await f.read()).revision);
    expect(await f.task(c)).toMatchObject({ planned_start: null, planned_end: null, state: "unscheduled" });
  }, 30000);

  it("requires explicit unlinking before prerequisite deletion and protects Undo across new links", async () => {
    const f = fixture(); const a = await f.add("前提"), b = await f.add("後続");
    const creation = (await f.read()).journal.find(entry => entry.kind === "task.add" && entry.refs.includes(`task:${a}`))!;
    await f.dependencies(b, [a]);
    await expect(f.run("task.delete", { id: a }, 1)).rejects.toMatchObject({ code: "dependency_in_use", message: expect.stringContaining("後続") });
    await expect(f.run("action.undo", { id: creation.id }, (await f.read()).revision)).rejects.toMatchObject({ code: "undo_dependency" });
    const p = await f.run("procedure.add", procedure([a]));
    await f.dependencies(b, []);
    await expect(f.run("task.delete", { id: a }, 1)).rejects.toMatchObject({ code: "dependency_in_use", message: expect.stringContaining("合成の申請") });
    await f.run("procedure.delete", { id: p.id }, 1); await f.run("task.delete", { id: a }, 1);
    const deletion = (await f.read()).journal.at(-1)!;
    await f.run("action.undo", { id: deletion.id }, (await f.read()).revision);
    expect((await f.task(a)).deleted_at).toBeNull();
  }, 30000);

  it("dependency Undo rejects a new cycle caused by subsequent edits", async () => {
    const f = fixture(); const a = await f.add("A"), b = await f.add("B");
    await f.dependencies(b, [a]); await f.dependencies(b, []);
    const removal = (await f.read()).journal.at(-1)!;
    await f.dependencies(a, [b]);
    await expect(f.run("action.undo", { id: removal.id }, (await f.read()).revision)).rejects.toMatchObject({ code: "undo_dependency" });
    expect((await f.task(b)).prerequisite_ids).toEqual([]);
  }, 30000);

  it("manual states separate preparation, submission, waiting, return and confirmation, preserving events on Undo", async () => {
    const f = fixture(); const a = await f.add("準備タスク");
    const created = await f.run("procedure.add", procedure([a]));
    await f.run("task.complete", { id: a }, 1);
    expect((await f.read()).procedures[0].state).toBe("preparing");
    for (const state of ["submitted", "waiting", "returned", "confirmed"]) {
      const item = (await f.read()).procedures[0];
      await f.run("procedure.edit", { ...procedure([a]), id: created.id, state, next_action: state === "returned" ? "差戻し書類を訂正" : null, counterpart_status: state === "confirmed" ? "confirmed" : "unknown", event_note: `本人確認: ${state}` }, item.version);
    }
    let state = await f.read(); expect(state.procedures[0].events.map(event => event.state)).toEqual(["preparing", "submitted", "waiting", "returned", "confirmed"]);
    expect(state.procedures[0].deadline_evidence).toBe("本人が案内の記載を確認");
    // Undo rebuilds history from the current events, so the journal snapshot keeps only the latest event.
    expect((state.journal.at(-1)!.before[`procedure:${created.id}`] as { events: unknown[] }).events).toHaveLength(1);
    await f.run("action.undo", { id: state.journal.at(-1)!.id }, state.revision);
    state = await f.read(); expect(state.procedures[0].state).toBe("returned"); expect(state.procedures[0].next_action).toBe("差戻し書類を訂正");
    expect(state.procedures[0].events.at(-2)!.state).toBe("confirmed"); expect(state.procedures[0].events.at(-1)!.note).toContain("Undo");
    expect(state.tasks[0].state).toBe("completed");
  }, 30000);

  it("rejects missing deadline evidence, next action and invalid linked tasks", async () => {
    const f = fixture();
    await expect(f.run("procedure.add", { ...procedure(), deadline_evidence: null })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.run("procedure.add", { ...procedure(), evidence_confirmed_on: null })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.run("procedure.add", { ...procedure(), state: "returned", next_action: null })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.run("procedure.add", procedure([randomUUID()]))).rejects.toMatchObject({ code: "dependency_reference" });
    expect((await f.read()).procedures).toEqual([]);
  }, 30000);

  it("SQL concurrency serializes aggregate dependency edits, validates current completion, and replays once", async () => {
    const f = fixture(); const a = await f.add("A"), b = await f.add("B"); const state = await f.read();
    const first = command("task.dependencies", { id: a, prerequisite_ids: [b], input_revision: state.revision }, 1);
    const second = command("task.dependencies", { id: b, prerequisite_ids: [a], input_revision: state.revision }, 1);
    const result = await Promise.allSettled([f.service.execute("owner", first, now), f.service.execute("owner", second, now)]);
    expect(result.filter(value => value.status === "fulfilled")).toHaveLength(1);
    const winner = result[0].status === "fulfilled" ? first : second;
    const replay = await f.service.execute("owner", winner, now); expect(replay.revision).toBe(state.revision + 1);
    await expect(f.service.execute("owner", { ...winner, payload: { ...winner.payload, prerequisite_ids: [] } }, now)).rejects.toMatchObject({ code: "idempotency_conflict" });
    validateDependencies(await f.read());
    const p = await f.run("procedure.add", procedure()); const item = (await f.read()).procedures[0];
    const changes = ["submitted", "waiting"].map(state => command("procedure.edit", { ...procedure(), id: p.id, state }, item.version));
    const edits = await Promise.allSettled(changes.map(value => f.service.execute("owner", value, now)));
    expect(edits.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect((await f.read()).procedures[0].events).toHaveLength(2);
  }, 30000);

  it("exports/restores dependencies and procedure history; rejects malformed DAG; normalizes legacy only after hash verification", async () => {
    const f = fixture(); const a = await f.add("A"), b = await f.add("B"); await f.dependencies(b, [a]); await f.run("procedure.add", procedure([b]));
    const bundle = await f.service.exportData("owner", now);
    await f.service.restore("new-owner", bundle, randomUUID(), 0, now);
    const restored = (await f.service.snapshot("new-owner", now)).state;
    expect(restored.tasks.find(task => task.id === b)!.prerequisite_ids).toEqual([a]); expect(restored.procedures[0].task_ids).toEqual([b]);
    const bad = structuredClone(bundle); bad.state.tasks.find(task => task.id === a)!.prerequisite_ids = [b]; bad.manifest.sha256 = digest(bad.state);
    expect(() => validateExport(bad)).toThrow("前提");
    const legacy = structuredClone(bundle); delete (legacy.state as Partial<AppState>).procedures;
    for (const task of legacy.state.tasks) delete task.prerequisite_ids;
    legacy.state.journal = []; legacy.manifest.sha256 = digest(legacy.state);
    expect(validateExport(legacy).state.procedures).toEqual([]); expect(validateExport(legacy).state.tasks.every(task => task.prerequisite_ids?.length === 0)).toBe(true);
    const tampered = structuredClone(legacy); tampered.state.procedures = [];
    expect(() => validateExport(tampered)).toThrow("ハッシュ");
  }, 30000);

  it("purge, tombstoned restore, garbage collection and clear include procedures and dependency histories", async () => {
    const f = fixture(); const a = await f.add("A"), b = await f.add("B"); await f.dependencies(b, [a]); const p = await f.run("procedure.add", procedure([a]));
    const old = await f.service.exportData("owner", now);
    await f.dependencies(b, []); await f.run("procedure.delete", { id: p.id }, 1); await f.run("procedure.purge", { id: p.id }, 2);
    await f.run("task.delete", { id: a }, 1); await f.run("task.purge", { id: a }, 2);
    await f.service.restore("owner", old, randomUUID(), (await f.read()).revision, now);
    let state = await f.read(); expect(state.procedures).toEqual([]); expect(state.tasks.map(task => task.id)).toEqual([b]); expect(state.tasks[0].prerequisite_ids).toEqual([]);
    expect(JSON.stringify(state.journal)).not.toContain(a); expect(JSON.stringify(state.journal)).not.toContain(p.id);
    const q = await f.run("procedure.add", procedure()); await f.run("procedure.delete", { id: q.id }, 1);
    state = (await f.service.snapshot("owner", new Date("2026-11-05T00:00:00Z"))).state; expect(state.procedures).toEqual([]); expect(state.deleted_ids).toContain(q.id);
    await f.run("data.clear", { confirmation: "DELETE" }, state.revision); state = await f.read(); expect(state.tasks).toEqual([]); expect(state.procedures).toEqual([]);
  }, 30000);
});

it("validates a long DAG without recursive stack overflow", () => {
  const state = emptyState();
  state.tasks = Array.from({ length: 12000 }, (_, index) => ({ id: String(index), prerequisite_ids: index ? [String(index - 1)] : [], deleted_at: null } as Task));
  expect(() => validateDependencies(state)).not.toThrow();
});
