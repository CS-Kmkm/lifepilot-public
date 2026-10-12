import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emptyState, type AppState, type Command } from "../../contracts/domain";
import { emptyHealth, healthSummary } from "../../contracts/health";
import type { StateStore, StateTransaction } from "../../contracts/ports";
import { ApplicationService, validateCommand } from ".";
import { digest, validateExport } from "./lifecycle";
import { applyHealth, validateHealth } from "./health";

class MemoryStore implements StateStore {
  state = emptyState();
  async read() { return structuredClone(this.state); }
  async transact<T>(_owner: string, work: (state: AppState, tx: StateTransaction) => Promise<T> | T) {
    const next = await this.read();
    const value = await work(next, { putOriginal: async () => {}, readOriginals: async () => new Map() });
    this.state = next; return value;
  }
  async readOriginals() { return new Map(); }
  async close() {}
}
const now = new Date("2026-10-11T01:00:00Z"), date = "2026-10-11";
const command = (kind: string, payload: Record<string, unknown>, expected_version?: number): Command => ({ kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) });
const record = { date, kind: "sleep", source: "本人入力", confirmed: true, note: "", value: null, unit: "minutes", interval_start: null, interval_end: null };
const fixture = () => { const store = new MemoryStore(); return { store, service: new ApplicationService(store, { credentialSecret: "synthetic-health-credential-secret-32-chars" }) }; };
describe("health records and confirmed period summary", () => {
  it("rejects future confirmed health and exercise actuals, while future plans remain allowed",async()=>{
    const f=fixture();await expect(f.service.execute("owner",command("health.record.add",{...record,date:"2026-10-12"}),now)).rejects.toMatchObject({code:"invalid_input"});
    await expect(f.service.execute("owner",command("exercise.result.add",{date:"2026-10-12",title:"合成実績",minutes:20,source:"本人入力",confirmed:true}),now)).rejects.toMatchObject({code:"invalid_input"});
    await expect(f.service.execute("owner",command("exercise.plan.add",{date:"2026-10-12",title:"合成予定",minutes:20}),now)).resolves.toHaveProperty("id");
  });
  it("keeps bed interval separate from unknown sleep and compares only confirmed values to owner target", () => {
    const state = emptyState();
    applyHealth(state, validateCommand(command("health.record.add", { ...record, interval_start: "2026-10-10T23:00:00+09:00", interval_end: "2026-10-11T07:00:00+09:00" })));
    expect(healthSummary(state.health!, date, date).sleep_average_minutes).toBeNull();
    applyHealth(state, validateCommand(command("health.record.add", { ...record, value: 0 })));
    applyHealth(state, validateCommand(command("health.record.add", { ...record, value: 420, confirmed: false })));
    state.health!.sleep_target_minutes = 480;
    expect(healthSummary(state.health!, date, date)).toMatchObject({ sleep_count: 1, sleep_average_minutes: 0, sleep_target_difference: -480, exercise_minutes: null });
    expect(healthSummary(emptyHealth(), date, date).sleep_target_difference).toBeNull();
  });
  it("keeps activity units separate and excludes unknown/unconfirmed weight and condition values", () => {
    const state = emptyState();
    for (const fields of [{ kind: "activity", unit: "steps", value: 1000 }, { kind: "activity", unit: "minutes", value: 30 }, { kind: "weight", unit: "kg", value: 60 }, { kind: "weight", unit: "kg", value: null }, { kind: "condition", unit: "score", value: 4 }, { kind: "condition", unit: "score", value: 1, confirmed: false }])
      applyHealth(state, validateCommand(command("health.record.add", { ...record, ...fields })));
    expect(healthSummary(state.health!, date, date)).toMatchObject({ activity_steps: 1000, activity_minutes: 30, weight_average_kg: 60, condition_average_score: 4, exercise_minutes: null });
  });
  it.each([
    { ...record, unit: "kg" }, { ...record, source: "" }, { ...record, value: -1 }, { ...record, kind: "condition", unit: "score", value: 6 },
    { ...record, interval_start: "2026-10-11T07:00:00+09:00" },
    { ...record, interval_start: "2026-10-11T08:00:00+09:00", interval_end: "2026-10-11T07:00:00+09:00" },
    { ...record, value: 600, interval_start: "2026-10-10T23:00:00+09:00", interval_end: "2026-10-11T07:00:00+09:00" },
  ])("rejects invalid record %#", payload => expect(() => validateCommand(command("health.record.add", payload))).toThrow());
  it("edits, rejects stale changes, deletes and never resurrects the record from an older backup", async () => {
    const { service, store } = fixture();
    const added = await service.execute("owner", command("health.record.add", { ...record, value: 420 }), now);
    const backup = await service.exportData("owner", now);
    await service.execute("owner", command("health.record.edit", { ...record, id: added.id, value: 450 }, 1), now);
    await expect(service.execute("owner", command("health.record.delete", { id: added.id }, 1), now)).rejects.toMatchObject({ code: "version_conflict" });
    expect(store.state.health!.records[0].value).toBe(450);
    await service.execute("owner", command("health.record.delete", { id: added.id }, 2), now);
    await service.restore("owner", backup, randomUUID(), store.state.revision, now);
    expect(store.state.health!.records).toEqual([]);
  });
});
describe("exercise plans and matching", () => {
  it("matches one confirmed existing actual once, with no new result or double counting", async () => {
    const { store, service } = fixture();
    const p1 = await service.execute("owner", command("exercise.plan.add", { date, title: "歩く", minutes: 30 }), now);
    const p2 = await service.execute("owner", command("exercise.plan.add", { date, title: "別の予定", minutes: 20 }), now);
    const result = await service.execute("owner", command("exercise.result.add", { date, title: "散歩", minutes: 15, source: "本人入力", confirmed: true }), now);
    const match = command("exercise.plan.match", { id: p1.id, result_id: result.id, result_version: 1 }, 1);
    const saved = await service.execute("owner", match, now);
    expect(await service.execute("owner", match, now)).toEqual(saved);
    await expect(service.execute("owner", command("exercise.plan.match", { id: p2.id, result_id: result.id, result_version: 1 }, 1), now)).rejects.toMatchObject({ code: "invalid_transition" });
    expect(store.state.health!.results).toHaveLength(1);
    expect(healthSummary(store.state.health!, date, date).exercise_minutes).toBe(15);
    await expect(service.execute("owner", command("exercise.result.edit", { id: result.id, date, title: "散歩", minutes: 15, source: "本人入力", confirmed: false }, 1), now)).rejects.toMatchObject({ code: "invalid_transition" });
    const backup = await service.exportData("owner", now);
    await service.execute("owner", command("exercise.result.delete", { id: result.id }, 1), now);
    expect(store.state.health!.plans[0]).toMatchObject({ result_id: null, version: 3 });
    await service.restore("owner", backup, randomUUID(), store.state.revision, now);
    expect(store.state.health!.results).toEqual([]);
    expect(store.state.health!.plans[0].result_id).toBeNull();
  });
  it("supports shorten, postpone, explicit skip and execution without treating missing time as zero", async () => {
    const { store, service } = fixture();
    const p = await service.execute("owner", command("exercise.plan.add", { date, title: "運動", minutes: 30 }), now);
    await expect(service.execute("owner", command("exercise.plan.shorten", { id: p.id, minutes: 40 }, 1), now)).rejects.toThrow();
    await service.execute("owner", command("exercise.plan.shorten", { id: p.id, minutes: 15 }, 1), now);
    await service.execute("owner", command("exercise.plan.postpone", { id: p.id, date: "2026-10-12" }, 2), now);
    await service.execute("owner", command("exercise.plan.skip", { id: p.id }, 3), now);
    expect(store.state.health!.results).toHaveLength(0);
    await expect(service.execute("owner", command("exercise.plan.execute", { id: p.id, date, minutes: null, source: "本人入力" }, 4), now)).rejects.toThrow();
    await service.execute("owner", command("exercise.plan.reopen", { id: p.id }, 4), now);
    const run = command("exercise.plan.execute", { id: p.id, date, minutes: null, source: "本人入力" }, 5);
    await service.execute("owner", run, now); await service.execute("owner", run, now);
    expect(store.state.health!.results).toHaveLength(1);
    expect(healthSummary(store.state.health!, date, date).exercise_minutes).toBeNull();
  });
  it("does not delete an actual when deleting its plan", async () => {
    const { store, service } = fixture();
    const p = await service.execute("owner", command("exercise.plan.add", { date, title: "運動", minutes: 30 }), now);
    await service.execute("owner", command("exercise.plan.execute", { id: p.id, date, minutes: 20, source: "本人入力" }, 1), now);
    await service.execute("owner", command("exercise.plan.delete", { id: p.id }, 2), now);
    expect(store.state.health!.plans).toHaveLength(0); expect(store.state.health!.results).toHaveLength(1);
  });
});
describe("health portable lifecycle", () => {
  it("accepts an old backup without health and replaces current health with empty state", async () => {
    const { store, service } = fixture();
    const old = await service.exportData("owner", now); delete old.state.health; old.manifest.sha256 = digest(old.state);
    await service.execute("owner", command("health.record.add", record), now);
    await service.restore("owner", old, randomUUID(), store.state.revision, now);
    expect(store.state.health).toEqual(emptyHealth());
  });
  it("rejects cross-domain collisions and missing/unconfirmed result links", async () => {
    const { service } = fixture();
    await service.execute("owner", command("task.add", { title: "タスク" }), now);
    await service.execute("owner", command("health.record.add", record), now);
    const backup = await service.exportData("owner", now); backup.state.health!.records[0].id = backup.state.tasks[0].id; backup.manifest.sha256 = digest(backup.state);
    expect(() => validateExport(backup)).toThrow("ID");
    backup.state.health!.records[0].id = randomUUID();
    backup.state.health!.plans.push({ id: randomUUID(), version: 1, date, title: "運動", minutes: null, state: "planned", result_id: randomUUID() });
    backup.manifest.sha256 = digest(backup.state); expect(() => validateExport(backup)).toThrow("照合");
  });
  it("rejects duplicate result IDs before lookup and preserves confirmed-link validation", () => {
    const health = emptyHealth(), result = { id: randomUUID(), version: 1, date, title: "運動", minutes: 20, source: "本人入力", confirmed: true };
    health.results.push(result);
    health.plans.push({ id: randomUUID(), version: 1, date, title: "予定", minutes: 20, state: "planned", result_id: result.id });
    expect(() => validateHealth(health)).not.toThrow();
    health.results.push({ ...result, confirmed: false });
    expect(() => validateHealth(health)).toThrow("重複");
    health.results.pop(); result.confirmed = false;
    expect(() => validateHealth(health)).toThrow("照合");
    result.confirmed = true;
    health.plans.push({ ...health.plans[0], id: randomUUID() });
    expect(() => validateHealth(health)).toThrow("照合");
  });
  it("clears health records, plans, results and owner sleep target", async () => {
    const { store, service } = fixture();
    await service.execute("owner", command("health.record.add", record), now);
    await service.execute("owner", command("health.settings", { sleep_target_minutes: 480 }, store.state.revision), now);
    await service.execute("owner", command("data.clear", { confirmation: "DELETE" }, store.state.revision), now);
    expect(store.state.health).toEqual(emptyHealth());
  });
});
