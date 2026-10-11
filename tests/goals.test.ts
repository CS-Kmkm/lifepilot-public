import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { digest, validateExport } from "@/modules/application/lifecycle";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { managementStatus, type ManagementPlan } from "@/contracts/goals";
const now = new Date("2026-10-11T00:00:00Z");
const stores: EmbeddedPostgresStore[] = [];
afterEach(async () => { await Promise.all(stores.splice(0).map(s => s.close())); });
function fixture() {
  const store = new EmbeddedPostgresStore(); stores.push(store);
  const service = new ApplicationService(store, { credentialSecret: "synthetic-goals-secret-".repeat(3) });
  const run = (kind: string, payload: Record<string, unknown>, expected_version?: number) => service.execute("owner", { kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) }, now);
  const read = async () => (await service.snapshot("owner", now)).state;
  return { run, read, service };
}
const goalInput = (task_ids: string[] = []) => ({ title: "合成の目標", intention: "protect", constraints: "支払期限と睡眠を守る", target_on: null, task_ids });
const settings = { mode: "paused" as const, from_on: "2026-10-11", review_on: "2026-10-20", minimum_action: "必須の確認だけ", protected_obligations: "支払期限を守る" };
const fields = (p: ManagementPlan) => ({ mode: p.mode, from_on: p.from_on, review_on: p.review_on, minimum_action: p.minimum_action, protected_obligations: p.protected_obligations });
describe("goals and opt-in management", () => {
  it("links goals and editable milestones; completion does not infer attainment; stale and invalid links roll back", async () => {
    const f = fixture(); const task = (await f.run("task.add", { title: "関連行動" })).id!;
    const id = (await f.run("goal.add", goalInput([task]))).id!;
    await f.run("goal.milestone.add", { id, title: "節目", target_on: "2026-11-01", task_ids: [task] }, 1);
    let goal = (await f.read()).goals!.goals[0]; const mid = goal.milestones[0].id;
    await f.run("task.complete", { id: task }, 1);
    expect((await f.read()).goals!.goals[0].attained_at).toBeNull();
    await f.run("goal.milestone.edit", { id, milestone_id: mid, title: "訂正節目", target_on: null, task_ids: [] }, 2);
    await expect(f.run("goal.edit", { id, ...goalInput([]) }, 1)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.run("goal.edit", { id, ...goalInput([randomUUID()]) }, 3)).rejects.toMatchObject({ code: "goal_reference" });
    const revision = (await f.read()).revision;
    await expect(f.run("goal.attainment", { id, milestone_id: null, attained: true, note: "本人確認" }, 3)).rejects.toMatchObject({ code: "invalid_input" });
    expect((await f.read()).revision).toBe(revision);
    await f.run("goal.attainment", { id, milestone_id: mid, attained: true, note: "本人確認", confirmation: "CONFIRM" }, 3);
    await f.run("goal.attainment", { id, milestone_id: null, attained: true, note: "本人確認", confirmation: "CONFIRM" }, 4);
    goal = (await f.read()).goals!.goals[0]; expect(goal.attained_at).toBe(now.toISOString()); expect(goal.milestones[0].attained_at).toBe(now.toISOString());
    await f.run("goal.attainment", { id, milestone_id: null, attained: false, note: "訂正", confirmation: "CONFIRM" }, 5);
    expect((await f.read()).goals!.goals[0].attained_at).toBeNull();
    expect((await f.read()).tasks[0].state).toBe("completed");
  }, 30000);
  it("removes deleted task links without deleting goal or obligations and honors milestone/goal tombstones on old restore", async () => {
    const f = fixture(); const task = (await f.run("task.add", { title: "残す行動" })).id!;
    const id = (await f.run("goal.add", goalInput([task]))).id!;
    await f.run("goal.milestone.add", { id, title: "節目", target_on: null, task_ids: [task] }, 1);
    const backup = await f.service.exportData("owner", now); const mid = (await f.read()).goals!.goals[0].milestones[0].id;
    await f.run("task.delete", { id: task }, 1);
    let state = await f.read(); expect(state.goals!.goals[0].task_ids).toEqual([]); expect(state.goals!.goals[0].milestones[0].task_ids).toEqual([]);
    await f.run("goal.milestone.delete", { id, milestone_id: mid }, state.goals!.goals[0].version);
    await f.service.restore("owner", backup, randomUUID(), (await f.read()).revision, now);
    state = await f.read(); expect(state.tasks).toEqual([]); expect(state.goals!.goals[0].milestones).toEqual([]); expect(state.goals!.goals[0].task_ids).toEqual([]);
    await f.run("goal.delete", { id }, state.goals!.goals[0].version);
    await f.service.restore("owner", backup, randomUUID(), (await f.read()).revision, now);
    expect((await f.read()).goals!.goals).toEqual([]);
    expect(validateExport(await f.service.exportData("owner", now)).state.goals!.goals).toEqual([]);
  }, 30000);
  it("confirms exact timed management changes, keeps tasks intact, and retains restart unknowns and operation replay", async () => {
    const f = fixture(); await f.run("task.add", { title: "義務" });
    await expect(f.run("management.enroll", { scope: "tasks", settings: { ...settings, review_on: null }, reason: "軽減", confirmation: "CONFIRM" })).rejects.toMatchObject({ code: "invalid_input" });
    await f.run("management.enroll", { scope: "tasks", settings, reason: "休止", confirmation: "CONFIRM" });
    const plan = (await f.read()).goals!.management[0]; expect(managementStatus(plan, "2026-10-20")).toContain("本人確認待ち"); expect(managementStatus(plan, "2026-10-10")).toBe("開始前");
    await expect(f.run("management.enroll", { scope: "tasks", settings, reason: "重複", confirmation: "CONFIRM" })).rejects.toMatchObject({ code: "invalid_transition" });
    const after = { ...settings, mode: "active", from_on: "2026-10-21", review_on: null, minimum_action: "", protected_obligations: "" };
    await expect(f.run("management.change", { id: plan.id, before: { ...settings, minimum_action: "異なる状態" }, after, reason: "再開", confirmation: "CONFIRM" }, 1)).rejects.toMatchObject({ code: "version_conflict" });
    const command = { kind: "management.change", operation_key: randomUUID(), expected_version: 1, payload: { id: plan.id, before: fields(plan), after, reason: "最新情報は未確認のまま再開", confirmation: "CONFIRM" } };
    await f.service.execute("owner", command, now); await f.service.execute("owner", command, now);
    const state = await f.read(); expect(state.tasks).toHaveLength(1); expect(state.goals!.management[0].events).toHaveLength(2); expect(state.goals!.management[0].minimum_action).toBe("");
    const exported = await f.service.exportData("owner", now); expect(validateExport(exported).state.goals!.management).toHaveLength(1);
    const tampered = structuredClone(exported); tampered.state.goals!.management[0].events[1].before!.minimum_action = "別の履歴"; tampered.manifest.sha256 = digest(tampered.state);
    expect(() => validateExport(tampered)).toThrow("目標や管理の参照");
    await f.run("management.delete", { id: plan.id, confirmation: "CONFIRM" }, 2);
    await f.service.restore("owner", exported, randomUUID(), (await f.read()).revision, now);
    expect((await f.read()).goals!.management).toEqual([]); expect((await f.read()).tasks).toHaveLength(1);
  }, 30000);
  it("rejects capture mutation and cross-owner links, and prevents undo from leaving dangling goal links", async () => {
    const f = fixture(); const task = (await f.run("task.add", { title: "関連行動" })).id!;
    const taskJournal = (await f.read()).journal.at(-1)!.id;
    await f.run("goal.add", goalInput([task]));
    await expect(f.run("action.undo", { id: taskJournal }, (await f.read()).revision)).rejects.toMatchObject({ code: "goal_reference" });
    const foreign = await f.service.execute("foreign", { kind: "task.add", payload: { title: "他の所有者" }, operation_key: randomUUID() }, now);
    await expect(f.run("goal.add", goalInput([foreign.id!]))).rejects.toMatchObject({ code: "goal_reference" });
    await expect(f.service.capture("invalid", { kind: "goal.add", payload: goalInput(), operation_key: randomUUID() }, now)).rejects.toMatchObject({ code: "forbidden" });
    expect((await f.read()).tasks).toHaveLength(1); expect((await f.read()).goals!.goals).toHaveLength(1);
  }, 30000);
  it("supports legacy backups after existing goals and validates cross-domain duplicate IDs; clear empties goals", async () => {
    const f = fixture(); const legacy = await f.service.exportData("owner", now); delete legacy.state.goals; legacy.manifest.sha256 = digest(legacy.state);
    await f.run("goal.add", goalInput()); await f.service.restore("owner", legacy, randomUUID(), (await f.read()).revision, now);
    expect((await f.read()).goals!.goals).toEqual([]);
    await f.run("goal.add", goalInput()); await f.run("task.add", { title: "行動" });
    const duplicate = await f.service.exportData("owner", now); duplicate.state.goals!.goals[0].id = duplicate.state.tasks[0].id; duplicate.manifest.sha256 = digest(duplicate.state);
    expect(() => validateExport(duplicate)).toThrow("IDが重複");
    await f.run("data.clear", { confirmation: "DELETE" }, (await f.read()).revision); expect((await f.read()).goals).toEqual({ goals: [], management: [] });
  }, 30000);
});


