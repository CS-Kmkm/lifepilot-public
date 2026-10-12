import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { emptyHealth, type Health } from "../../contracts/health";
import type { ValidatedCommand } from "./commands";
import { healthSchema } from "./health-schema";
import { localDate } from "../rules/time";
type HealthCommand = Extract<ValidatedCommand, { kind: `health.${string}` | `exercise.${string}` }>;
const checkVersion = (actual: number, expected: number | undefined) => { if (actual !== expected) throw new DomainError("version_conflict", "健康・運動の最新の記録を取得し、入力を確認してください", 409); };
function entity<T extends { id: string; version: number }>(rows: T[], id: string, version: number | undefined): T {
  const row = rows.find(r => r.id === id);
  if (!row) throw new DomainError("not_found", "健康・運動の対象が見つかりません", 404);
  checkVersion(row.version, version); return row;
}
export function healthTombstones(health: Health | undefined, deleted: ReadonlySet<string>) {
  if (!health) return;
  health.records = health.records.filter(r => !deleted.has(r.id));
  health.plans = health.plans.filter(r => !deleted.has(r.id));
  health.results = health.results.filter(r => !deleted.has(r.id));
  const results = new Set(health.results.map(r => r.id));
  for (const plan of health.plans) if (plan.result_id && !results.has(plan.result_id)) { plan.result_id = null; plan.version++; }
}
export function validateHealth(health: Health | undefined) {
  if (!health) return;
  if (!healthSchema.safeParse(health).success) throw new DomainError("invalid_backup", "健康・運動の形式が不正です");
  const ids = [...health.records, ...health.plans, ...health.results].map(r => r.id);
  if (new Set(ids).size !== ids.length) throw new DomainError("invalid_backup", "健康・運動のIDが重複しています");
  const matched = new Set<string>(), results = new Map(health.results.map(r => [r.id, r]));
  for (const plan of health.plans) if (plan.result_id) {
    const result = results.get(plan.result_id);
    if (!result?.confirmed || matched.has(plan.result_id) || plan.state === "skipped") throw new DomainError("invalid_backup", "運動実績の照合が不正です");
    matched.add(plan.result_id);
  }
}
export function applyHealth(state: AppState, command: ValidatedCommand, now:Date = new Date()): CommandResult | null {
  if (!command.kind.startsWith("health.") && !command.kind.startsWith("exercise.")) return null;
  const c = command as HealthCommand, h = state.health ??= emptyHealth();
  if ((c.kind.startsWith("health.record.") || c.kind.startsWith("exercise.result.") || c.kind === "exercise.plan.execute") &&
      "date" in c.payload && (c.kind === "exercise.plan.execute" || "confirmed" in c.payload && c.payload.confirmed) && c.payload.date > localDate(now,state.timezone))
    throw new DomainError("invalid_input","確認済み実績の日付は今日以前にしてください。");
  if ("interval_end" in c.payload && c.payload.confirmed && c.payload.interval_end && Date.parse(c.payload.interval_end)>now.getTime())
    throw new DomainError("invalid_input","確認済みの睡眠区間は現在以前にしてください。");
  let id: string | undefined;
  const remove = (rows: { id: string; version: number }[], target: string) => {
    entity(rows, target, c.expected_version); rows.splice(rows.findIndex(r => r.id === target), 1);
    state.deleted_ids = [...new Set([...state.deleted_ids, target])]; id = target;
  };
  switch (c.kind) {
    case "health.settings": checkVersion(state.revision, c.expected_version); h.sleep_target_minutes = c.payload.sleep_target_minutes; break;
    case "health.record.add": id = randomUUID(); h.records.push({ id, version: 1, ...c.payload }); break;
    case "health.record.edit": { const r = entity(h.records, c.payload.id, c.expected_version); Object.assign(r, c.payload); r.version++; id = r.id; break; }
    case "health.record.delete": remove(h.records, c.payload.id); break;
    case "exercise.plan.add": id = randomUUID(); h.plans.push({ id, version: 1, ...c.payload, state: "planned", result_id: null }); break;
    case "exercise.plan.edit": { const p = entity(h.plans, c.payload.id, c.expected_version); Object.assign(p, c.payload); p.version++; id = p.id; break; }
    case "exercise.plan.delete": remove(h.plans, c.payload.id); break;
    case "exercise.plan.postpone": case "exercise.plan.shorten": case "exercise.plan.skip": case "exercise.plan.reopen": {
      const p = entity(h.plans, c.payload.id, c.expected_version);
      if (p.result_id) throw new DomainError("invalid_transition", "照合を解除してから予定を変更してください", 409);
      if (c.kind === "exercise.plan.postpone") { if (c.payload.date <= p.date) throw new DomainError("invalid_input", "延期先は現在の予定より後の日付にしてください"); p.date = c.payload.date; }
      if (c.kind === "exercise.plan.shorten") { if (p.minutes !== null && c.payload.minutes >= p.minutes) throw new DomainError("invalid_input", "現在の予定より短い時間にしてください"); p.minutes = c.payload.minutes; }
      p.state = c.kind === "exercise.plan.skip" ? "skipped" : "planned"; p.version++; id = p.id; break;
    }
    case "exercise.result.add": id = randomUUID(); h.results.push({ id, version: 1, ...c.payload }); break;
    case "exercise.result.edit": {
      const r = entity(h.results, c.payload.id, c.expected_version);
      if (!c.payload.confirmed && h.plans.some(p => p.result_id === r.id)) throw new DomainError("invalid_transition", "実績の照合を解除してから未確認に戻してください", 409);
      Object.assign(r, c.payload); r.version++; id = r.id; break;
    }
    case "exercise.result.delete": remove(h.results, c.payload.id); healthTombstones(h, new Set(state.deleted_ids)); break;
    case "exercise.plan.execute": {
      const p = entity(h.plans, c.payload.id, c.expected_version);
      if (p.state !== "planned" || p.result_id) throw new DomainError("invalid_transition", "予定の状態と既存の実績を確認してください", 409);
      id = randomUUID(); h.results.push({ id, version: 1, title: p.title, date: c.payload.date, minutes: c.payload.minutes, source: c.payload.source, confirmed: true });
      p.result_id = id; p.version++; break;
    }
    case "exercise.plan.match": {
      const p = entity(h.plans, c.payload.id, c.expected_version), r = entity(h.results, c.payload.result_id, c.payload.result_version);
      if (p.state !== "planned" || p.result_id || !r.confirmed || h.plans.some(other => other.result_id === r.id)) throw new DomainError("invalid_transition", "確認済みで未照合の実績を選んでください", 409);
      p.result_id = r.id; p.version++; id = p.id; break;
    }
    case "exercise.plan.unmatch": { const p = entity(h.plans, c.payload.id, c.expected_version); p.result_id = null; p.version++; id = p.id; break; }
  }
  validateHealth(h); return { revision: state.revision, ...(id ? { id } : {}) };
}
