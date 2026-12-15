import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../contracts/domain";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

// Shared Command boundary: every LP2 command parses strictly, hashes the
// normalized input with its kind, and stores the result in the same owner
// transaction as the canonical rows it changes.
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const uuid = z.uuid().transform(v => v.toLowerCase());
export const text = (max: number) => z.string().trim().min(1).max(max).refine(v => !v.includes("\u0000"));
export const operationKey = z.string().min(1).max(200).refine(v => !v.includes("\u0000"));
export const recordRef = z.object({ type: z.string(), id: uuid, revision: z.number().int().positive() }).strict();
export const expectedRevisions = z.array(recordRef).max(2000).transform(v => [...v].sort((a, b) => compare(a.id, b.id)));

export const fail = (code: string, message: string, status = 409): never => { throw new DomainError(code, message, status); };
export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new DomainError("invalid_input", "入力内容を確認してください。", 422);
  return result.data;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}

// Persisted request-hash labels, keyed by public command kind. Stored and exported
// operations depend on these exact strings: never change one, add new kinds only.
export const requestLabels = {
  "purchase.reconcile": "purchase.reconcile",
  "ingestion.connection.save": "ingestion.connection.save", "ingestion.receive": "ingestion.receive", "ingestion.rule.save": "ingestion.rule.save", "ingestion.apply": "ingestion.apply",
  "ingestion.reject": "ingestion.reject", "ingestion.retry": "ingestion.retry", "ingestion.cancel": "ingestion.cancel", "ingestion.raw.redact": "ingestion.raw.redact", "ingestion.erase": "ingestion.erase", "ingestion.link": "ingestion.link", "ingestion.unlink": "ingestion.unlink",
  "ingestion.apply_batch": "ingestion.apply_batch", "ingestion.coverage.record": "ingestion.coverage.record",
  "product.lifecycle": "product.lifecycle",
  "settings.save": "settings.save",
  "household.record_with_consumption": "household.record_with_consumption", "household.consumption.cancel": "household.consumption.cancel",
  "food.record": "food.record", "food.correct": "food.correct", "food.cancel": "food.cancel",
  "finance.account.save": "finance.account.save", "finance.transaction.create": "finance.transaction.create", "finance.transaction.post": "finance.transaction.post",
  "finance.transaction.cancel": "finance.transaction.cancel", "finance.transaction.correct": "finance.transaction.correct", "finance.budget.save": "finance.budget.save",
  "finance.contract.save": "finance.contract.save", "finance.bill.save": "finance.bill.save", "finance.bill.match": "finance.bill.match", "finance.bill.unmatch": "finance.bill.unmatch",
  "outfit.create": "outfit.create",
  "outfit.correct": "outfit.correct",
  "outfit.set_items": "outfit.set_items",
  "outfit.cancel": "outfit.cancel",
  "wear.create": "wear.create",
  "wear.correct": "wear.correct",
  "wear.cancel": "wear.cancel",
  "care.create": "care.create",
  "care.correct": "care.correct",
  "care.cancel": "care.cancel",
  "owned_item.create": "owned_item.create",
  "owned_item.correct": "owned_item.correct",
  "owned_item.cancel": "owned_item.cancel",
  "learning.material.create": "learning.material.create",
  "learning.material.correct": "learning.material.correct",
  "learning.material.retire": "learning.material.retire",
  "learning.record": "learning.record",
  "learning.attach": "learning.attach",
  "learning.correct": "learning.correct",
  "learning.cancel": "learning.cancel",
  "work.record": "work.record",
  "work.attach": "work.attach",
  "work.correct": "work.correct",
  "work.cancel": "work.cancel",
  "purchase.create": "create_purchase", "purchase.correct": "correct_purchase", "purchase.cancel": "cancel_purchase", "transaction.refund": "refund",
  "activity.create": "activity.create", "activity.correct": "activity.correct", "activity.cancel": "activity.cancel",
  "activity.record_from_schedule": "activity.record_from_schedule", "activity.set_schedules": "activity.set_schedules",
  "schedule.create": "schedule.create", "schedule.correct": "schedule.correct", "schedule.cancel": "schedule.cancel",
  "sleep.create": "sleep.create", "sleep.correct": "sleep.correct", "sleep.cancel": "sleep.cancel",
  "health.measurement.create": "health.measurement.create", "health.measurement.correct": "health.measurement.correct", "health.measurement.cancel": "health.measurement.cancel",
  "context.create": "context.create", "context.correct": "context.correct", "context.retire": "context.retire", "context.set_records": "context.set_records",
  "task.create": "task.create", "task.correct": "task.correct", "task.complete": "task.complete", "task.reopen": "task.reopen", "task.skip": "task.skip", "task.cancel": "task.cancel",
  "task.postpone": "task.postpone", "task.set_dependencies": "task.set_dependencies", "task.set_activities": "task.set_activities", "task.set_schedules": "task.set_schedules",
  "routine.create": "routine.create", "routine.correct": "routine.correct", "routine.pause": "routine.pause", "routine.resume": "routine.resume", "routine.retire": "routine.retire", "routine.schedules.extend": "routine.schedules.extend", "routine.materialize_next": "routine.materialize_next",
  "goal.create": "goal.create",
  "goal.correct": "goal.correct",
  "goal.set_state": "goal.set_state",
  "goal.retire": "goal.retire",
  "goal.set_tasks": "goal.set_tasks",
  "goal.progress.create": "goal.progress.create",
  "goal.progress.correct": "goal.progress.correct",
  "goal.progress.cancel": "goal.progress.cancel",
  "goal.milestone.create": "goal.milestone.create",
  "goal.milestone.correct": "goal.milestone.correct",
  "goal.milestone.set_state": "goal.milestone.set_state",
  "goal.milestone.cancel": "goal.milestone.cancel",
  "procedure.create": "procedure.create",
  "procedure.correct": "procedure.correct",
  "procedure.set_state": "procedure.set_state",
  "procedure.cancel": "procedure.cancel",
  "procedure.step.create": "procedure.step.create",
  "procedure.step.correct": "procedure.step.correct",
  "procedure.step.set_state": "procedure.step.set_state",
  "procedure.step.cancel": "procedure.step.cancel",
  "ai.permission.grant": "ai.permission.grant", "ai.permission.revoke": "ai.permission.revoke", "ai.context.build": "ai.context.build", "ai.context.send": "ai.context.send", "ai.context.answer.ack": "ai.context.answer.ack",
  "exercise.menu.create": "exercise.menu.create", "exercise.menu.correct": "exercise.menu.correct", "exercise.menu.retire": "exercise.menu.retire",
  "exercise.plan.create": "exercise.plan.create", "exercise.session.create": "exercise.session.create", "exercise.session.attach": "exercise.session.attach", "exercise.record_from_plan": "exercise.record_from_plan",
  "exercise.entry.correct": "exercise.entry.correct", "exercise.entry.cancel": "exercise.entry.cancel", "exercise.plan.set_outcome": "exercise.plan.set_outcome",
  "household.chore.create": "household.chore.create", "household.chore.correct": "household.chore.correct", "household.chore.retire": "household.chore.retire", "household.record": "household.record",
  "product.create": "product.create",
  "inventory.movement.record": "inventory.movement.record", "inventory.movement.replace": "inventory.movement.replace", "inventory.movement.cancel": "inventory.movement.cancel",
  "inventory.observation.record_current": "inventory.observation.record_current", "inventory.observation.correct": "inventory.observation.correct", "inventory.observation.cancel": "inventory.observation.cancel",
  "diary.permission.save": "diary.permission.save", "diary.permission.revoke": "diary.permission.revoke", "diary.source.save": "diary.source.save",
  "diary.extract.enqueue": "diary.extract.enqueue", "diary.extract.cancel": "diary.extract.cancel",
  "day.close": "day.close",
} as const;
export type RequestLabel = typeof requestLabels[keyof typeof requestLabels];
export const requestHash = (label: RequestLabel, input: unknown) => createHash("sha256").update(canonical({ kind: label, input })).digest("hex");

/** Same owner/key/kind/content replays the stored result; any other reuse of the key is a conflict. */
export function runCommand<R>(store: Lp2Store, owner: string, kind: RequestLabel, input: { operation_key: string }, work: (tx: SqlConnection) => Promise<R>): Promise<R> {
  const hash = requestHash(kind, input);
  return store.transact(owner, async tx => {
    const prior = (await tx.query<{ request_hash: string; result: R }>("SELECT request_hash,result FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, input.operation_key])).rows[0];
    if (prior) { if (prior.request_hash !== hash) fail("operation_conflict", "同じ操作キーが別の内容に使われています。"); return prior.result; }
    const result = await work(tx);
    await tx.query("INSERT INTO lp2.operations(owner_id,operation_key,request_hash,result) VALUES($1,$2,$3,$4::jsonb)", [owner, input.operation_key, hash, JSON.stringify(result)]);
    return result;
  }).catch((error: unknown) => {
    // These deferred constraints run at COMMIT. PostgreSQL has rolled the entire
    // owner transaction back, so their refusal is a settled domain outcome.
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error
      && (error.message === "LP2 sleep bed invariant" || error.message === "LP2 measurement date invariant")) {
      fail("health_conflict", "関連する睡眠・計測の記録と一致しません。睡眠・体調の詳細から訂正してください。");
    }
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error
      && typeof error.message === "string" && error.message.startsWith("LP2 exercise invariant:")) {
      fail("exercise_conflict", "関連する運動の記録と一致しません。運動の詳細から訂正してください。");
    }
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 work learning invariant")) fail("work_learning_conflict", "関連する仕事・学習の記録と一致しません。記録の詳細から訂正してください。");
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23514" && "message" in error
      && typeof error.message === "string" && /^LP2 (clothing|active clothing|active outfit|owned item|image order|wardrobe|wear snapshot|durable products)/.test(error.message)) {
      fail("wardrobe_conflict", "所有物・衣服・購入の関連や状態が変わっています。最新の内容を確認してください。");
    }
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 household invariant")) fail("household_conflict", "家事の繰返し・タスク・品目の関連が変わっています。最新の内容を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 inventory invariant")) fail("inventory_conflict", "在庫の記録・残量確認の関係が変わっています。最新の内容を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 food invariant")) fail("food_conflict", "食事・調理・在庫の関連が変わっています。食事の詳細から確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 household consumption invariant")) fail("household_consumption_conflict", "実消費・在庫・元の家事の関係を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 finance invariant")) fail("finance_conflict", "金銭の関連・合計・状態が一致しません。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 product lifecycle invariant")) fail("product_lifecycle_conflict", "品目の履歴・統合先が変わっています。最新の内容を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 ingestion invariant")) fail("source_conflict", "取得した項目と記録の関係が変わっています。最新の内容を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 diary ingestion invariant")) fail("source_conflict", "日記の取り込みの許可・原文・抽出の関係が変わっています。最新の内容を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 ai context invariant")) fail("ai_conflict", "AIの許可・相談の記録が変わっています。最新の内容を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string" && error.message.startsWith("LP2 settings invariant")) fail("settings_conflict", "表示と許可の設定が一致しません。最新の設定を確認してください。");
    if (error && typeof error === "object" && "code" in error && error.code === "23514" && "message" in error && typeof error.message === "string"
      && (error.message.startsWith("LP2 background schedules cannot be related") || error.message === "LP2 schedule occupancy is immutable")) {
      fail("schedule_conflict", "勤務の背景・保護枠の予定は、実績・タスク・食事・運動に関連付けられず、種類も変えられません。");
    }
    throw error;
  });
}
export async function operationResult(store: Lp2Store, owner: string, key: string): Promise<unknown> {
  parse(operationKey, key);
  const result = (await store.query<{ result: unknown }>(owner, "SELECT result FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, key])).rows[0];
  if (!result) fail("not_found", "操作が見つかりません。", 404);
  return result.result;
}
export async function registerRecord(tx: SqlConnection, owner: string, type: string): Promise<string> {
  const id = randomUUID();
  await tx.query("INSERT INTO lp2.records(owner_id,id,record_type,revision,status,certainty) VALUES($1,$2,$3,1,'active','user_confirmed')", [owner, id, type]);
  return id;
}
/** The supplied refs must equal the current affected set exactly: none missing, extra, duplicated or stale. */
export function assertRevisions(actual: RecordRef[], supplied: RecordRef[]) {
  if (new Set(supplied.map(r => r.id)).size !== supplied.length || supplied.length !== actual.length || actual.some(a => !supplied.some(s => s.id === a.id && s.type === a.type && s.revision === a.revision))) fail("revision_conflict", "関連するすべての記録の最新の版を指定してください。");
}
