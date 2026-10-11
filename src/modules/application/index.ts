import { applyReceiptMapping, receiptMappingTombstones } from "./receipt-mappings";
import { emptyGoals } from "../../contracts/goals";
import { applyGoals, goalTombstones, validateGoals } from "./goals";
import { subscriptionTombstones, validateSubscriptionTasks } from "./subscriptions";
import { applyAssistant, assistantTombstones, assertAssistantCandidate } from "./assistant";
import type { AssistantAction } from "../../contracts/assistant";
import { applyCsv } from "./csv";
import { applyLifestyle, ensureLifestyle, applyLifestyleTombstones, isLifestyleCommand } from "./lifestyle";
import { applyHealth, healthTombstones } from "./health";
import { applyReceipt, restoreReceipts } from "./receipts";
import { receiptSummary } from "../../contracts/receipts";
import { dependencyImpact, ensureDependencies, isResolvedPrerequisite, procedureEvent, requireReady, taskDependents, unmetPrerequisites, validateDependencies, type Procedure } from "../../contracts/dependencies";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { DomainError, emptyState, type AppSnapshot, type AppState, type Command, type CommandResult, type ExportBundle, type InboxItem, type JournalEntry, type Routine, type Task } from "../../contracts/domain";
import type { StateStore } from "../../contracts/ports";
import { buildToday, createPlacements, localDate, syncRoutines } from "../rules";
import { dateOnly, uuid, validateCommand, version, type ValidatedCommand } from "./commands";
import { canonical, digest, journalReferencesDeleted, makeExport, proposalReferencesDeleted, validateExport } from "./lifecycle";

import { resolveWorkday } from "../rules/workdays";

export { validateCommand, commandSchema } from "./commands";
export type { ValidatedCommand } from "./commands";
const active = (task: Task) => !task.deleted_at && (task.state === "unscheduled" || task.state === "scheduled");
const taskActionDate = (task: Task, timezone: string): string | null => task.intended_on ?? (task.planned_start ? localDate(new Date(task.planned_start), timezone) : null);
const clone = <T>(value: T): T => structuredClone(value);
const PROPOSAL_LIFETIME_MS = 15 * 60_000;
const REVIEW_LEAD_MS = 2 * 60_000;
function addCalendarDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`); value.setUTCDate(value.getUTCDate() + days);
  const result = value.toISOString().slice(0, 10);
  if (!dateOnly.safeParse(result).success) throw new DomainError("invalid_input", "次回の確認日が対応範囲を超えています");
  return result;
}
function afterCompletionFloor(state: AppState, routine: Routine): string {
  const completed = state.tasks.filter((task) => task.routine_id === routine.id && !task.deleted_at && task.state === "completed" && task.completed_at)
    .map((task) => localDate(new Date(task.completed_at!), state.timezone)).sort().at(-1);
  return completed ? addCalendarDays(completed, routine.interval_days) : routine.anchor_on;
}
type Entity = InboxItem | Task | Routine | Procedure;
const collections = (state: AppState): Record<string, Entity[]> => ({ inbox: state.inbox, task: state.tasks, routine: state.routines, procedure: state.procedures });
function entities(state: AppState): Map<string, Entity> {
  return new Map(Object.entries(collections(state)).flatMap(([kind, list]) => list.map((item) => [`${kind}:${item.id}`, item] as const)));
}
function entity<T extends Entity>(list: T[], id: string, includeDeleted = false): T {
  const found = list.find((item) => item.id === id && (includeDeleted || !("deleted_at" in item) || !item.deleted_at));
  if (!found) throw new DomainError("not_found", "対象が見つかりません", 404);
  return found;
}
function checkVersion(actual: number, expected: number | undefined): void {
  if (actual !== expected) throw new DomainError("version_conflict", "最新の内容を確認してください", 409);
}
function checkNow(now: Date): void {
  if (!(now instanceof Date) || !Number.isFinite(now.valueOf())) throw new DomainError("invalid_input", "処理時刻が不正です");
}
function checkOwner(owner: string): void {
  if (typeof owner !== "string" || !owner || owner.length > 500) throw new DomainError("unauthorized", "認証が必要です", 401);
}
/** Undo rebuilds a procedure's history from its current events, so a snapshot keeps only the latest event the schema requires. */
function journalSnapshot(item: Entity): Entity {
  return "events" in item ? clone({ ...item, events: item.events.slice(-1) }) : clone(item);
}
function recordJournal(state: AppState, before: Map<string, Entity>, kind: string, now: Date): void {
  const after = entities(state), refs: string[] = [], old: JournalEntry["before"] = {}, versions: Record<string, number> = {};
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(key), current = after.get(key);
    if (canonical(previous ?? null) === canonical(current ?? null)) continue;
    refs.push(key); old[key] = previous ? journalSnapshot(previous) : null;
    if (current) versions[key] = current.version;
  }
  if (refs.length) {
    state.journal.push({ id: randomUUID(), kind, at: now.toISOString(), refs, before: old, after_versions: versions, undone: false });
    state.journal = state.journal.slice(-100);
  }
}
function freshTask(fields: Pick<Task, "title" | "intended_on" | "deadline" | "duration_minutes" | "preparation_minutes" | "priority">): Task {
  return { ...fields, id: randomUUID(), state: "unscheduled", planned_start: null, planned_end: null, version: 1,
    completed_at: null, routine_id: null, occurrence_key: null, inbox_id: null, deleted_at: null, prerequisite_ids: [] };
}
function validateTaskPlan(task: Task, timezone: string): void {
  if ((task.planned_start === null) !== (task.planned_end === null) || (task.planned_start && task.planned_start >= task.planned_end!)) throw new DomainError("invalid_input", "予定の開始と終了を確認してください");
  if (task.planned_start && task.intended_on && localDate(new Date(task.planned_start), timezone) !== task.intended_on) throw new DomainError("invalid_input", "行動日と予定日は一致させてください");
}
function checkPlanOccupancy(state: AppState, task: Task): void {
  if (!task.planned_start) return;
  if (task.preparation_minutes === null) throw new DomainError("unknown_preparation", "予定を置く前に準備時間を確認してください");
  const start = Date.parse(task.planned_start) - task.preparation_minutes * 60_000, end = Date.parse(task.planned_end!);
  if (state.calendar_blocks.some((block) => start < Date.parse(block.end) && Date.parse(block.start) < end)) throw new DomainError("plan_conflict", "固定予定または保護枠と重なっています", 409);
  for (const other of state.tasks) {
    if (other.id === task.id || !active(other) || !other.planned_start) continue;
    if (other.preparation_minutes === null) throw new DomainError("unknown_preparation", "既存予定の準備時間を確認してください");
    const otherStart = Date.parse(other.planned_start) - other.preparation_minutes * 60_000;
    if (start < Date.parse(other.planned_end!) && otherStart < end) throw new DomainError("plan_conflict", "既存の予定と重なっています", 409);
  }
}
function validateUndoAggregate(state: AppState, restoredRefs: readonly string[]): void {
  validateGoals(state);
  try { validateSubscriptionTasks(state); } catch { throw new DomainError("undo_dependency", "解約準備にリンクしたタスクは先に定期の支払の参照を解除してください", 409); }
  try { validateDependencies(state); }
  catch (error) { if (error instanceof DomainError) throw new DomainError("undo_dependency", `後続の前提・関連変更を確認してください: ${error.message}`, 409); throw error; }
  const inbox = new Map(state.inbox.filter((item) => !item.deleted_at).map((item) => [item.id, item]));
  const tasks = new Map(state.tasks.filter((item) => !item.deleted_at).map((item) => [item.id, item]));
  const routines = new Map(state.routines.map((item) => [item.id, item]));
  for (const memo of inbox.values()) if ((memo.status === "organized" && memo.task_id === null) || (memo.task_id && tasks.get(memo.task_id)?.inbox_id !== memo.id))
    throw new DomainError("undo_dependency", "関連するメモとタスクを確認してください。後続の変更があるため取り消せません", 409);
  const occurrences = new Set<string>();
  for (const task of tasks.values()) {
    if ((task.inbox_id && inbox.get(task.inbox_id)?.task_id !== task.id) || (task.routine_id && !routines.has(task.routine_id)))
      throw new DomainError("undo_dependency", "参照先に後続の変更があるため取り消せません", 409);
    if (task.routine_id) {
      const key = `${task.routine_id}:${task.occurrence_key}`;
      if (occurrences.has(key)) throw new DomainError("undo_dependency", "ルーティンの回が重複するため取り消せません", 409);
      occurrences.add(key);
    }
  }
  for (const routine of routines.values()) if (routine.kind === "after_completion" && [...tasks.values()].filter((task) => task.routine_id === routine.id && active(task)).length > 1)
    throw new DomainError("undo_dependency", "後続のルーティン回があるため取り消せません", 409);
  for (const ref of restoredRefs) if (ref.startsWith("task:")) {
    const task = tasks.get(ref.slice("task:".length));
    if (task && active(task) && task.planned_start) {
      try { checkPlanOccupancy(state, task); }
      catch (error) { if (error instanceof DomainError) throw new DomainError("undo_dependency", "復元する予定が後続の予定と重なるか、準備時間が不明なため取り消せません", 409); throw error; }
    }
  }
}
function purge(state: AppState, kind: "inbox" | "task" | "procedure", id: string, now: Date): void {
  if (kind === "inbox") state.inbox = state.inbox.filter((item) => item.id !== id);
  else if (kind === "task") state.tasks = state.tasks.filter((item) => item.id !== id);
  else state.procedures = state.procedures.filter((item) => item.id !== id);
  state.deleted_ids = [...new Set([...state.deleted_ids, id])];
  assistantTombstones(state, new Set([id]));
  const deleted = new Set([id]);
  const subscriptionVersions = (state.lifestyle.subscriptions ?? []).map(s => s.version).join(",");
  subscriptionTombstones(state.lifestyle, deleted, now);
  if (subscriptionVersions !== (state.lifestyle.subscriptions ?? []).map(s => s.version).join(",")) state.lifestyle_revision = state.revision + 1;
  state.journal = state.journal.filter((entry) => !journalReferencesDeleted(entry, deleted));
  state.proposals = state.proposals.filter((proposal) => !proposalReferencesDeleted(proposal, deleted));
  for (const receipt of Object.values(state.operations)) {
    if (receipt.result.proposal && proposalReferencesDeleted(receipt.result.proposal, deleted)) {
      const { proposal: _proposal, ...inert } = receipt.result;
      // Keep the key and digest: a replay must never recreate a purged proposal or its text.
      receipt.result = { ...inert, message: "削除済みデータに依存する提案は無効になりました" };
    }
  }
}
function purgeExpiredTrash(state: AppState, now: Date): void {
  const cutoff = now.valueOf() - 30 * 24 * 60 * 60_000;
  for (const item of [...state.inbox]) if (item.deleted_at && Date.parse(item.deleted_at) <= cutoff) purge(state, "inbox", item.id, now);
  for (const item of [...state.tasks]) if (item.deleted_at && Date.parse(item.deleted_at) <= cutoff) purge(state, "task", item.id, now);
  for (const item of [...state.procedures]) if (item.deleted_at && Date.parse(item.deleted_at) <= cutoff) purge(state, "procedure", item.id, now);
}

export class ApplicationService {
  constructor(private readonly store: StateStore, private readonly options: { credentialSecret: string }) {
    if (!options.credentialSecret || options.credentialSecret.length < 32) throw new Error("credentialSecret must contain at least 32 characters");
  }

  async snapshot(ownerId: string, now: Date): Promise<AppSnapshot> {
    checkOwner(ownerId); checkNow(now);
    return this.store.transact(ownerId, (state) => {
      ensureLifestyle(state);
      ensureDependencies(state);
      const before = canonical(state);
      purgeExpiredTrash(state, now);
      syncRoutines(state, now);
      if (before !== canonical(state)) state.revision++;
      // Strip private and bulky fields before copying; receipt summaries omit extracted text and history.
      const { operations: _operations, credentials, receipts, ...publicState } = state;
      return { state: { ...clone(publicState), notification_settings: { ...publicState.notification_settings, webhook_url: null }, receipts: (receipts ?? []).map(receiptSummary) }, credentials: credentials.map(({ secret_hash: _hash, ...credential }) => ({ ...credential })), today: buildToday(state, now) };
    });
  }

  async execute(ownerId: string, command: Command | unknown, now: Date): Promise<CommandResult> {
    checkOwner(ownerId); checkNow(now);
    const validated = validateCommand(command);
    return this.store.transact(ownerId, (state) => this.executeInState(state, ownerId, validated, now, "app"));
  }

  async exportData(ownerId: string, now: Date): Promise<ExportBundle> {
    checkOwner(ownerId); checkNow(now);
    // One transaction, so a concurrent delete/clear cannot prune an original between reading state and bytes.
    // makeExport works on copies, so the row is not rewritten.
    return this.store.transact(ownerId, async (state, tx) => makeExport(state, now, await tx.readOriginals((state.receipts ?? []).map(r => r.original.sha256))));
  }

  async restore(ownerId: string, value: ExportBundle | unknown, operationKey: string, expectedRevision: number, now: Date): Promise<CommandResult> {
    checkOwner(ownerId); checkNow(now);
    if (!uuid.safeParse(operationKey).success || !version.safeParse(expectedRevision).success) throw new DomainError("invalid_input", "復元の操作キーまたは版が不正です");
    const bundle = validateExport(value);
    // validateExport proved manifest.sha256 === digest(bundle.state), so the manifest identifies the payload without a second full pass.
    const requestDigest = digest({ kind: "data.restore", schema_version: 1, payload: { exported_at: bundle.exported_at, manifest: bundle.manifest }, expected_version: expectedRevision });
    return this.store.transact(ownerId, async (state, tx) => {
      const key = `data.restore:${operationKey}`, replay = state.operations[key];
      if (replay) { if (replay.digest !== requestDigest) throw new DomainError("idempotency_conflict", "同じ操作キーの内容が変わっています", 409); return clone(replay.result); }
      checkVersion(state.revision, expectedRevision);
      const revision = state.revision + 1, deleted = new Set([...state.deleted_ids, ...bundle.state.deleted_ids,
        ...[...bundle.state.inbox, ...bundle.state.tasks, ...bundle.state.procedures].filter((item) => item.deleted_at).map((item) => item.id)]);
      const { receipts: portableReceipts, ...portable } = bundle.state;
      const restored: AppState = { ...clone(portable), receipts: [], credentials: [], operations: clone(state.operations), revision, lifestyle_revision: revision, data_reset_revision: revision, deleted_ids: [...deleted], suppress_notifications_on: localDate(now, bundle.state.timezone) };
      restored.goals = clone(portable.goals ?? emptyGoals());
      restored.assistant = clone(portable.assistant ?? {consent:null,messages:[]});
      const calls=new Map((restored.assistant.daily_calls??[]).map(c=>[c.date,c.count]));
      for(const c of state.assistant?.daily_calls??[])calls.set(c.date,Math.max(c.count,calls.get(c.date)??0));
      if(calls.size)restored.assistant.daily_calls=[...calls].sort(([a],[b])=>a.localeCompare(b)).slice(-30).map(([date,count])=>({date,count}));
      applyLifestyleTombstones(restored.lifestyle, deleted, now);
      receiptMappingTombstones(restored, deleted);
      assistantTombstones(restored, deleted, true);
      healthTombstones(restored.health, deleted);
      restored.receipts = await restoreReceipts(portableReceipts ?? [], deleted, now, tx);
      restored.notification_settings.enabled = false;
      restored.notification_settings.channel = "local_preview";
      restored.notification_settings.webhook_url = null;
      restored.proposals.forEach((proposal) => { if (proposal.state === "pending") proposal.state = "rejected"; });
      restored.inbox = restored.inbox.filter((item) => !deleted.has(item.id) && !item.deleted_at);
      restored.tasks = restored.tasks.filter((item) => !deleted.has(item.id) && !item.deleted_at);
      goalTombstones(restored, deleted);
      validateGoals(restored);
      validateSubscriptionTasks(restored, true);
      restored.procedures = restored.procedures.filter((item) => !deleted.has(item.id) && !item.deleted_at);
      // Tombstones win over an older backup; unlink explicitly and advance versions.
      for (const task of restored.tasks) if (task.prerequisite_ids?.some(id => deleted.has(id))) { task.prerequisite_ids = task.prerequisite_ids.filter(id => !deleted.has(id)); task.version++; }
      for (const item of restored.procedures) if (item.task_ids.some(id => deleted.has(id))) { item.task_ids = item.task_ids.filter(id => !deleted.has(id)); item.version++; }
      const inboxIds = new Set(restored.inbox.map((item) => item.id)), taskIds = new Set(restored.tasks.map((item) => item.id));
      for (const item of restored.inbox) if (item.task_id && !taskIds.has(item.task_id)) { item.task_id = null; item.status = "open"; item.version++; }
      for (const task of restored.tasks) if (task.inbox_id && !inboxIds.has(task.inbox_id)) { task.inbox_id = null; task.version++; }
      restored.proposals = restored.proposals.filter((proposal) => !proposalReferencesDeleted(proposal, deleted) && proposal.placements.every((item) => taskIds.has(item.task_id)));
      restored.journal = restored.journal.filter((entry) => !journalReferencesDeleted(entry, deleted));
      for (const receipt of Object.values(restored.operations)) if (receipt.result.proposal) {
        const accepted = restored.proposals.find((proposal) => proposal.id === receipt.result.proposal!.id && proposal.state === "pending");
        if (!accepted || proposalReferencesDeleted(receipt.result.proposal, deleted)) {
          const { proposal: _proposal, ...inert } = receipt.result;
          receipt.result = { ...inert, message: "復元により以前の提案は無効になりました" };
        }
      }
      Object.assign(state, restored);
      const result = { revision, message: "復元しました。通知とCaptureの資格情報は再設定してください" };
      state.operations[key] = { digest: requestDigest, result };
      return clone(result);
    });
  }

  async capture(token: string, command: Command | unknown, now: Date): Promise<CommandResult> {
    checkNow(now);
    const validated = validateCommand(command);
    if (validated.kind !== "capture.add") throw new DomainError("forbidden", "Captureはメモ追加専用です", 403);
    const parts = typeof token === "string" && token.length <= 1500 ? token.split(".") : [];
    if (parts.length !== 4 || parts[0] !== "lp1" || !uuid.safeParse(parts[2]).success || !/^[\w-]+$/.test(parts[1]) || !/^[\w-]{43}$/.test(parts[3])) throw new DomainError("unauthorized", "Capture資格情報が無効です", 401);
    const owner = Buffer.from(parts[1], "base64url").toString("utf8");
    checkOwner(owner);
    return this.store.transact(owner, (state) => {
      const credential = state.credentials.find((item) => item.id === parts[2] && !item.revoked_at);
      const actual = Buffer.from(digest(token), "hex"), expected = Buffer.from(credential?.secret_hash ?? "0".repeat(64), "hex");
      if (!credential || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new DomainError("unauthorized", "Capture資格情報が無効です", 401);
      return this.executeInState(state, owner, validated, now, "capture");
    });
  }

  private mintToken(owner: string, operationKey: string, id: string): string {
    const secret = createHmac("sha256", this.options.credentialSecret).update(canonical({ owner, kind: "credential.create", operation_key: operationKey, id })).digest("base64url");
    return `lp1.${Buffer.from(owner).toString("base64url")}.${id}.${secret}`;
  }

  private executeInState(state: AppState, owner: string, command: ValidatedCommand, now: Date, source: "app" | "capture"): CommandResult {
    ensureLifestyle(state);
    ensureDependencies(state);
    const operation = `${command.kind}:${command.operation_key}`;
    const requestDigest = digest({ kind: command.kind, schema_version: 1, payload: command.payload, expected_version: command.expected_version });
    const replay = state.operations[operation];
    if (replay) {
      if (replay.digest !== requestDigest) throw new DomainError("idempotency_conflict", "同じ操作キーの内容が変わっています", 409);
      const result = clone(replay.result);
      if (command.kind === "credential.create" && result.id) result.token = this.mintToken(owner, command.operation_key, result.id);
      return result;
    }
    const before = clone(entities(state));
    const result = this.apply(state, owner, command, now, source);
    if (!command.kind.startsWith("assistant.")) assistantTombstones(state, new Set(state.deleted_ids));
    receiptMappingTombstones(state, new Set(state.deleted_ids));
    goalTombstones(state, new Set(state.deleted_ids));
    validateGoals(state);
    validateDependencies(state);
    if (!(command.kind === "review.apply" && command.payload.changes.length === 0 && !command.payload.reflection)) state.revision++;
    if (isLifestyleCommand(command.kind) || command.kind === "csv.import" || command.kind === "receipt.confirm" || command.kind === "workday.lunch.plan" || command.kind === "data.clear") state.lifestyle_revision = state.revision;
    if (command.kind === "data.clear") state.data_reset_revision = state.revision;
    result.revision = state.revision;
    if (!command.kind.startsWith("assistant.") && command.kind !== "review.apply" && command.kind !== "data.clear" && command.kind !== "action.undo" && command.kind !== "inbox.purge" && command.kind !== "task.purge" && command.kind !== "procedure.purge") recordJournal(state, before, command.kind, now);
    const { token: _token, ...receipt } = result;
    state.operations[operation] = { digest: requestDigest, result: clone(receipt) };
    return clone(result);
  }

  private applyAssistantAction(state:AppState,owner:string,action:AssistantAction,now:Date,operationKey:string):CommandResult {
      const kind=action.kind==="task.place"?"task.edit":action.kind;
      const payload=action.kind==="task.place"?{id:action.payload.id,planned_start:action.payload.start,planned_end:action.payload.end,
        intended_on:localDate(new Date(action.payload.start),state.timezone)}:action.payload;
      const nested = validateCommand({ kind, operation_key:operationKey, payload,
        ...(action.expected_version === null ? {} : {expected_version:action.expected_version}) });
      const before = clone(entities(state));
      const result = this.apply(state, owner, nested, now, "app");
      if(kind!=="action.undo")recordJournal(state,before,kind,now);
      return result;
  }

  /** Apply the same business Commands on a detached clone, rejecting impossible candidates before showing them. */
  previewAssistantActions(state:AppState,owner:string,actions:AssistantAction[],now:Date,capturedAt=now.toISOString()) {
    assertAssistantCandidate(state,actions,capturedAt,now);
    const simulated=clone(state),before=new Map([...state.tasks,...state.inbox,...state.routines].map(t=>[t.id,t]));
    for(const action of actions)this.applyAssistantAction(simulated,owner,action,now,randomUUID());
    validateDependencies(simulated);validateGoals(simulated);
    const after=new Map([...simulated.tasks,...simulated.inbox,...simulated.routines].map(t=>[t.id,t]));
    const display=(v:unknown)=>v===undefined?"記録なし":v===null?"不明・未設定":typeof v==="object"?JSON.stringify(v):String(v);
    return [...new Set([...before.keys(),...after.keys()])].flatMap(id=>{
      const old=before.get(id) as unknown as Record<string,unknown>|undefined,newer=after.get(id) as unknown as Record<string,unknown>|undefined;
      const fields=[...new Set([...Object.keys(old??{}),...Object.keys(newer??{})])].filter(k=>!["id","version","updated_at","created_at","captured_at"].includes(k)&&JSON.stringify(old?.[k])!==JSON.stringify(newer?.[k])).map(name=>({name,before:display(old?.[name]),after:name==="completed_at"&&newer?.[name]?"確認して適用した時刻":display(newer?.[name])}));
      return fields.length?[{label:String(newer?.title??newer?.raw_text??old?.title??old?.raw_text??"記録"),fields}]:[];
    });
  }

  private apply(state: AppState, owner: string, command: ValidatedCommand, now: Date, source: "app" | "capture"): CommandResult {
    const assistantResult = applyAssistant(state, command, now, action => this.applyAssistantAction(state,owner,action,now,command.operation_key));
    if (assistantResult) return assistantResult;
    const csvResult = applyCsv(state, command, now);
    if (csvResult) return csvResult;
    const goalsResult = applyGoals(state, command, now);
    if (goalsResult) return goalsResult;
    const mappingResult = applyReceiptMapping(state, command, now);
    if (mappingResult) return mappingResult;
    const receiptResult = applyReceipt(state, command, now);
    if (receiptResult) return receiptResult;
    const lifestyleResult = applyLifestyle(state, command, now);
    if (lifestyleResult) return lifestyleResult;
    const healthResult = applyHealth(state, command, now);
    if (healthResult) return healthResult;
    const result: CommandResult = { revision: state.revision };
    switch (command.kind) {
      case "task.dependencies": {
        const task = entity(state.tasks, command.payload.id); checkVersion(task.version, command.expected_version);
        checkVersion(state.revision, command.payload.input_revision);
        task.prerequisite_ids = command.payload.prerequisite_ids; validateDependencies(state);
        task.version++; result.id = task.id;
        result.message = "前提を更新しました。採用済みの予定と完了は保持しています。新しい配置・完了時に前提を再確認します"; break;
      }
      case "procedure.add": {
        const item: Procedure = { ...command.payload, id: randomUUID(), version: 1, deleted_at: null,
          events: [procedureEvent(command.payload, now.toISOString(), null)] };
        state.procedures.push(item); result.id = item.id; break;
      }
      case "procedure.edit": {
        const item = entity(state.procedures, command.payload.id); checkVersion(item.version, command.expected_version);
        const { id: _id, event_note, ...fields } = command.payload;
        if (item.events.length >= 10000) throw new DomainError("history_limit", "手続きの履歴件数の上限です");
        Object.assign(item, fields); item.version++;
        item.events.push(procedureEvent(item, now.toISOString(), event_note));
        result.id = item.id; break;
      }
      case "procedure.delete": case "procedure.restore": case "procedure.purge": {
        const item = entity(state.procedures, command.payload.id, true); checkVersion(item.version, command.expected_version);
        if ((command.kind !== "procedure.delete") !== Boolean(item.deleted_at)) throw new DomainError("invalid_transition", "手続きの削除状態を確認してください", 409);
        if (command.kind === "procedure.purge") purge(state, "procedure", item.id, now);
        else {
          item.deleted_at = command.kind === "procedure.delete" ? now.toISOString() : null;
          item.task_ids = []; item.version++;
          state.deleted_ids = item.deleted_at ? [...new Set([...state.deleted_ids, item.id])] : state.deleted_ids.filter(id => id !== item.id);
        }
        result.id = item.id; break;
      }
      case "review.apply": {
        checkVersion(state.revision, command.expected_version);
        // Nested actions share this owner transaction and source revision. The outer receipt
        // handles replay; task journals keep their ordinary scope (budget edits have no task Undo).
        for (const change of command.payload.changes) {
          const nested = validateCommand({ kind: change.kind, operation_key: command.operation_key, payload: change.payload,
            ...(change.kind === "task.edit" ? { expected_version: change.expected_version } : change.kind === "budget.save" ? { expected_version: state.revision } : {}) });
          const before = clone(entities(state));
          this.apply(state, owner, nested, now, source);
          recordJournal(state, before, nested.kind, now);
        }
        if (command.payload.changes.some(c => c.kind === "budget.save")) state.lifestyle_revision = state.revision + 1;
        if (command.payload.reflection) this.apply(state, owner, validateCommand({ kind: "reflection.add", operation_key: command.operation_key, payload: command.payload.reflection }), now, source);
        result.message = `${command.payload.changes.length}件の変更を反映しました${command.payload.reflection ? "。任意の振り返りも保存しました" : ""}`;
        break;
      }
      case "capture.add": {
        const item: InboxItem = { id: randomUUID(), raw_text: command.payload.raw_text, source, captured_at: now.toISOString(), observed_at: null,
          status: "open", version: 1, task_id: null, deleted_at: null };
        state.inbox.push(item); result.id = item.id; break;
      }
      case "inbox.edit": case "inbox.archive": case "inbox.organize": case "inbox.link": case "inbox.unlink": case "inbox.delete": {
        const item = entity(state.inbox, command.payload.id); checkVersion(item.version, command.expected_version);
        if (command.kind === "inbox.edit") item.raw_text = command.payload.raw_text;
        if (command.kind === "inbox.archive") item.status = "archived";
        if(command.kind==="inbox.link") {
          const task=entity(state.tasks,command.payload.task_id);checkVersion(task.version,command.payload.task_version);
          if(item.task_id||item.status!=="open"||task.inbox_id)throw new DomainError("already_organized","メモとタスクの現在のリンクを確認してください。",409);
          item.task_id=task.id;item.status="organized";task.inbox_id=item.id;task.version++;
        }
        if (command.kind === "inbox.organize") {
          if (item.task_id) throw new DomainError("already_organized", "このメモは整理済みです", 409);
          const task = freshTask({ title: command.payload.title, intended_on: command.payload.intended_on, deadline: command.payload.deadline,
            duration_minutes: null, preparation_minutes: null, priority: 0 });
          task.inbox_id = item.id; state.tasks.push(task); item.task_id = task.id; item.status = "organized"; result.id = task.id;
        }
        if (command.kind === "inbox.unlink" || command.kind === "inbox.delete") {
          if (item.task_id) { const task = entity(state.tasks, item.task_id); task.inbox_id = null; task.version++; }
          item.task_id = null;
          if (command.kind === "inbox.unlink") item.status = "open";
          else { item.deleted_at = now.toISOString(); state.deleted_ids = [...new Set([...state.deleted_ids, item.id])]; }
        }
        item.version++; result.id ??= item.id; break;
      }
      case "task.reopen": {
        const task = entity(state.tasks, command.payload.id); checkVersion(task.version, command.expected_version);
        if (active(task) || task.routine_id) throw new DomainError("invalid_transition", "通常タスクの完了・見送りだけを戻せます。ルーティンはUndoを確認してください", 409);
        const impact = dependencyImpact(state, task.id);
        task.state = "unscheduled"; task.completed_at = null; task.planned_start = null; task.planned_end = null; task.version++; result.id = task.id;
        if (impact) result.message = `${impact}。関連する採用済み予定・完了・手続き状態は保持しました。前提を再確認してください`; break;
      }
      case "task.add": {
        const task = freshTask(command.payload); state.tasks.push(task); result.id = task.id; break;
      }
      case "inbox.restore": case "inbox.purge": {
        const item = entity(state.inbox, command.payload.id, true); checkVersion(item.version, command.expected_version);
        if (!item.deleted_at) throw new DomainError("invalid_transition", "ごみ箱の項目だけに使える操作です", 409);
        if (command.kind === "inbox.purge") purge(state, "inbox", item.id, now);
        else { item.deleted_at = null; item.task_id = null; item.status = "open"; item.version++; state.deleted_ids = state.deleted_ids.filter((id) => id !== item.id); }
        result.id = item.id; break;
      }
      case "task.restore": case "task.purge": {
        const task = entity(state.tasks, command.payload.id, true); checkVersion(task.version, command.expected_version);
        if (!task.deleted_at) throw new DomainError("invalid_transition", "ごみ箱の項目だけに使える操作です", 409);
        if (command.kind === "task.purge") purge(state, "task", task.id, now);
        else { task.deleted_at = null; task.inbox_id = null; task.version++; state.deleted_ids = state.deleted_ids.filter((id) => id !== task.id); }
        result.id = task.id; break;
      }
      case "task.edit": case "task.complete": case "task.postpone": case "task.skip": case "task.delete": {
        const task = entity(state.tasks, command.payload.id); checkVersion(task.version, command.expected_version);
        const correctingCompletion = command.kind === "task.edit" && task.state === "completed";
        if (command.kind !== "task.delete" && !active(task) && !correctingCompletion) throw new DomainError("invalid_transition", "この状態のタスクは変更できません。取り消しを確認してください", 409);
        if (command.kind === "task.edit") {
          const { id: _id, ...changes } = command.payload;
          if (correctingCompletion && Object.keys(changes).some((key) => key !== "title" && key !== "deadline")) throw new DomainError("invalid_transition", "完了済みの訂正は名前と期限を変更できます。完了の取り消しはUndoを使ってください", 409);
          const priorDate = taskActionDate(task, state.timezone);
          Object.assign(task, changes);
          if (!correctingCompletion) {
            const nextDate = taskActionDate(task, state.timezone);
            if (nextDate !== priorDate) this.checkPostpone(state, task, nextDate);
            validateTaskPlan(task, state.timezone);
            if (task.planned_start && ("planned_start" in changes || "planned_end" in changes)) requireReady(state, task);
            checkPlanOccupancy(state, task); task.state = task.planned_start ? "scheduled" : "unscheduled";
          }
        }
        if (command.kind === "task.complete") { requireReady(state, task); task.state = "completed"; task.completed_at = now.toISOString(); }
        if (command.kind === "task.postpone") {
          this.checkPostpone(state, task, command.payload.intended_on);
          task.intended_on = command.payload.intended_on; task.planned_start = null; task.planned_end = null; task.state = "unscheduled";
        }
        if (command.kind === "task.skip") {
          if (task.routine_id) {
            const routine = entity(state.routines, task.routine_id);
            if (routine.kind === "after_completion") {
              if (!command.payload.next_confirmation_on && !command.payload.pause_routine) throw new DomainError("confirmation_required", "次の確認日を指定するかルーティンを休止してください");
              if (command.payload.next_confirmation_on) {
                if (command.payload.next_confirmation_on <= localDate(now, state.timezone)) throw new DomainError("invalid_input", "次の確認日は明日以降を指定してください");
                const originalDue = taskActionDate(task, state.timezone) ?? task.occurrence_key ?? routine.anchor_on;
                const chosen = command.payload.next_confirmation_on;
                if (chosen <= originalDue || chosen < afterCompletionFloor(state, routine)) throw new DomainError("routine_confirmation_conflict", "今回の行動日と、実際の完了から決まる次回日以降で、まだ使っていない確認日を選んでください");
                const probe = clone(state), probeTask = probe.tasks.find((item) => item.id === task.id)!, probeRoutine = probe.routines.find((item) => item.id === routine.id)!;
                probeTask.state = "skipped"; probeRoutine.anchor_on = chosen; probeRoutine.active = true;
                syncRoutines(probe, now);
                if (!probe.tasks.some((item) => item.routine_id === routine.id && active(item) && item.occurrence_key === chosen)) throw new DomainError("routine_confirmation_conflict", "指定日は既に使われた確認日です。別の日を選ぶかルーティンを休止してください");
                routine.anchor_on = command.payload.next_confirmation_on;
              } else routine.active = false;
              routine.version++;
            }
          }
          task.state = "skipped"; task.completed_at = null;
        }
        if (command.kind === "task.delete") {
          const impact = dependencyImpact(state, task.id);
          if (impact) throw new DomainError("dependency_in_use", `${impact}。前提・手続きの関連を明示的に外してから削除してください`, 409);
          task.prerequisite_ids = [];
          task.deleted_at = now.toISOString(); state.deleted_ids = [...new Set([...state.deleted_ids, task.id])];
          if (task.inbox_id) { const item = entity(state.inbox, task.inbox_id); item.task_id = null; item.status = "open"; item.version++; task.inbox_id = null; }
        }
        task.version++; result.id = task.id; break;
      }
      case "routine.add": {
        const routine: Routine = { ...command.payload, id: randomUUID(), active: true, version: 1 };
        state.routines.push(routine); syncRoutines(state, now); result.id = routine.id; break;
      }
      case "routine.toggle": {
        const routine = entity(state.routines, command.payload.id); checkVersion(routine.version, command.expected_version);
        const resuming = !routine.active && command.payload.active;
        if (!routine.active && command.payload.active && routine.kind === "weekly") {
          routine.anchor_on = localDate(now, state.timezone);
          for (const task of state.tasks) if (task.routine_id === routine.id && active(task) && task.intended_on && task.intended_on < routine.anchor_on && (task.deadline.kind === "none" || task.deadline.kind === "unknown")) { task.state = "missed"; task.version++; }
        }
        routine.active = command.payload.active;
        if (resuming && routine.kind === "after_completion" && !state.tasks.some((task) => task.routine_id === routine.id && active(task))) {
          let candidate = [localDate(now, state.timezone), routine.anchor_on, afterCompletionFloor(state, routine)].sort().at(-1)!;
          const maximumAttempts = state.tasks.length + state.deleted_ids.length + 1;
          for (let attempt = 0; attempt < maximumAttempts; attempt++) {
            routine.anchor_on = candidate; syncRoutines(state, now);
            if (state.tasks.some((task) => task.routine_id === routine.id && active(task))) break;
            candidate = addCalendarDays(candidate, 1);
          }
          if (!state.tasks.some((task) => task.routine_id === routine.id && active(task))) throw new DomainError("routine_confirmation_conflict", "新しい確認日を選べませんでした。内容を確認してください", 409);
        }
        routine.version++; syncRoutines(state, now); result.id = routine.id; break;
      }
      case "workday.lunch.plan": {
        checkVersion(state.revision, command.expected_version);
        const context = resolveWorkday(state, command.payload.date);
        if (context.lunch === "unknown" || context.lunch === "skip" || context.source === "unknown") throw new DomainError("confirmation_required", "昼食の意向と調達方法を確認してください");
        if (state.lifestyle.meals.some(meal => meal.date === command.payload.date && meal.slot === "lunch")) throw new DomainError("lunch_exists", "保存済みの昼食を確認してください。候補から重複追加できません", 409);
        const mealCommand = validateCommand({ kind: "meal.save", operation_key: command.operation_key, expected_version: state.revision, payload: {
          ...command.payload, slot: "lunch", source: context.source, serving_context: context.lunch, status: "planned",
          nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" }, tags: [], consumption: [], expense: { mode: "none" },
        } });
        return applyLifestyle(state, mealCommand, now)!;
      }
      case "workday.settings": checkVersion(state.revision, command.expected_version); state.work_schedule = clone(command.payload.work_schedule); break;
      case "planning.settings": checkVersion(state.revision, command.expected_version); Object.assign(state, command.payload); break;
      case "settings.update":
        checkVersion(state.revision, command.expected_version);
        Object.assign(state, command.payload); break;
      case "planning.propose": {
        const placements = createPlacements(state, command.payload.date, new Date(now.valueOf() + REVIEW_LEAD_MS));
        const proposal = { id: randomUUID(), input_revision: state.revision + 1, expires_at: new Date(now.valueOf() + PROPOSAL_LIFETIME_MS).toISOString(),
          ...placements, state: "pending" as const };
        state.proposals.push(proposal); result.id = proposal.id; result.proposal = proposal; break;
      }
      case "planning.apply": {
        const proposal = state.proposals.find((item) => item.id === command.payload.id);
        if (!proposal) throw new DomainError("not_found", "提案が見つかりません", 404);
        if (proposal.state !== "pending" || proposal.expires_at <= now.toISOString() || proposal.input_revision !== state.revision || command.payload.input_revision !== proposal.input_revision)
          throw new DomainError("proposal_conflict", "提案の条件が変わっています。作り直してください", 409);
        const dates = new Set(proposal.placements.map((item) => localDate(new Date(item.start), state.timezone)));
        // The expiry encodes the immutable creation instant in schema v1. Revalidate
        // against its original horizon, then separately refuse elapsed preparation.
        const horizon = new Date(Date.parse(proposal.expires_at) - PROPOSAL_LIFETIME_MS + REVIEW_LEAD_MS);
        const candidates = [...dates].flatMap((date) => createPlacements(state, date, horizon).placements);
        if (proposal.placements.some((placement) => !candidates.some((candidate) => canonical(candidate) === canonical(placement)))) throw new DomainError("proposal_conflict", "配置条件を再確認してください", 409);
        if (proposal.placements.some((placement) => Date.parse(placement.start) - placement.preparation_minutes * 60_000 < now.valueOf()))
          throw new DomainError("proposal_start_elapsed", "準備の開始時刻を過ぎました。最新の時刻で候補を作り直してください", 409);
        for (const placement of proposal.placements) {
          const task = entity(state.tasks, placement.task_id);
          if (!active(task)) throw new DomainError("proposal_conflict", "対象の状態が変わっています", 409);
          this.checkPostpone(state, task, localDate(new Date(placement.start), state.timezone));
          task.planned_start = placement.start; task.planned_end = placement.end; task.preparation_minutes = placement.preparation_minutes;
          task.intended_on = localDate(new Date(placement.start), state.timezone); task.state = "scheduled"; task.version++;
        }
        proposal.state = "applied"; result.id = proposal.id; break;
      }
      case "planning.reject": {
        const proposal = state.proposals.find((item) => item.id === command.payload.id);
        if (!proposal) throw new DomainError("not_found", "提案が見つかりません", 404);
        if (proposal.state !== "pending") throw new DomainError("proposal_conflict", "この提案は処理済みです", 409);
        proposal.state = "rejected"; result.id = proposal.id; break;
      }
      case "credential.create": {
        const id = randomUUID(), token = this.mintToken(owner, command.operation_key, id);
        state.credentials.push({ id, label: command.payload.label, secret_hash: digest(token), created_at: now.toISOString(), revoked_at: null });
        result.id = id; result.token = token; break;
      }
      case "credential.revoke": {
        checkVersion(state.revision, command.expected_version);
        const credential = state.credentials.find((item) => item.id === command.payload.id);
        if (!credential) throw new DomainError("not_found", "資格情報が見つかりません", 404);
        credential.revoked_at ??= now.toISOString(); result.id = credential.id; break;
      }
      case "action.undo": checkVersion(state.revision, command.expected_version); this.undo(state, command.payload.id, now); break;
      case "reflection.add": state.reflections.push({ ...command.payload, id: randomUUID(), date: localDate(now, state.timezone) }); result.id = state.reflections.at(-1)!.id; break;
      case "data.clear": {
        checkVersion(state.revision, command.expected_version);
        const revision = state.revision,daily_calls=clone(state.assistant?.daily_calls??[]); Object.assign(state, emptyState(), { revision }); state.assistant!.daily_calls=daily_calls; result.message = "すべてのデータとCapture資格情報を削除しました"; break;
      }
      default: throw new DomainError("invalid_input", "対応していない操作です");
    }
    return result;
  }

  private checkPostpone(state: AppState, task: Task, target: string | null): void {
    if (!task.routine_id) return;
    const routine = entity(state.routines, task.routine_id);
    if (routine.kind !== "weekly") return;
    if (target === null) throw new DomainError("routine_boundary", "曜日固定の今回の行動日を指定してください");
    // The natural occurrence date remains unchanged when intended_on is postponed.
    const original = task.occurrence_key?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!original || !dateOnly.safeParse(original).success) throw new DomainError("invalid_transition", "元のルーティン日を確認してください", 409);
    const next = new Date(`${original}T12:00:00Z`);
    for (let days = 1; days <= 7; days++) {
      next.setUTCDate(next.getUTCDate() + 1);
      if (routine.weekdays.includes(next.getUTCDay())) {
        if (target >= next.toISOString().slice(0, 10)) throw new DomainError("routine_boundary", "次の本来予定日より前に延期してください");
        return;
      }
    }
  }

  private undo(state: AppState, id: string, now: Date): void {
    const entry = state.journal.find((item) => item.id === id);
    if (!entry || entry.undone) throw new DomainError("undo_unavailable", "この操作は取り消せません", 409);
    const current = entities(state), affected = new Set(entry.refs);
    for (const ref of entry.refs) {
      const item = current.get(ref);
      if (!item || item.version !== entry.after_versions[ref]) throw new DomainError("undo_dependency", "後続の変更があるため取り消せません", 409);
      const prior = entry.before[ref];
      // Undoing any live transition into a resolved prerequisite (completion, skip, missed) would re-block dependents already placed or completed.
      if (ref.startsWith("task:") && prior && "completed_at" in prior && "completed_at" in item && !prior.deleted_at && !isResolvedPrerequisite(prior) && isResolvedPrerequisite(item)) {
        const subsequent = taskDependents(state, item.id).filter(task => !affected.has(`task:${task.id}`) && (task.state === "completed" || task.planned_start));
        if (subsequent.length) throw new DomainError("undo_dependency", `採用済み予定・完了がある関連タスク: ${subsequent.map(task => task.title).join("、")}。影響を確認して「未完了に戻す」で訂正してください`, 409);
      }
      if (prior && "completed_at" in prior && active(prior) && "completed_at" in item && !active(item) && item.routine_id) {
        if (state.tasks.some((task) => !task.deleted_at && task.routine_id === item.routine_id && !affected.has(`task:${task.id}`) && task.occurrence_key && item.occurrence_key && task.occurrence_key > item.occurrence_key))
          throw new DomainError("undo_dependency", "後続のルーティン回があるため取り消せません", 409);
      }
      if (ref.startsWith("task:") && prior && "completed_at" in prior && item && "completed_at" in item && prior.completed_at !== item.completed_at && item.routine_id) {
        if (state.tasks.some((task) => task.routine_id === item.routine_id && !affected.has(`task:${task.id}`) && task.id !== item.id && task.occurrence_key && task.occurrence_key.includes(item.id))) throw new DomainError("undo_dependency", "後続のルーティン回があります", 409);
        // Different routines can encode completion-based keys as dates; refuse any later generated occurrence.
        if (state.tasks.some((task) => task.routine_id === item.routine_id && task.id !== item.id && !affected.has(`task:${task.id}`) && task.intended_on && item.completed_at && task.intended_on >= localDate(new Date(item.completed_at), state.timezone))) throw new DomainError("undo_dependency", "後続のルーティン回があります", 409);
      }
      if (prior === null) {
        const linked = state.inbox.some((memo) => memo.task_id === item.id && !affected.has(`inbox:${memo.id}`)) || state.tasks.some((task) =>
          (task.inbox_id === item.id || task.routine_id === item.id) && !affected.has(`task:${task.id}`));
        if (linked || (ref.startsWith("task:") && (taskDependents(state, item.id).some(task => !affected.has(`task:${task.id}`)) || state.procedures.some(procedure => !procedure.deleted_at && procedure.task_ids.includes(item.id) && !affected.has(`procedure:${procedure.id}`))))) throw new DomainError("undo_dependency", "関連する項目があるため取り消せません", 409);
      }
    }
    const prospective = clone(state);
    for (const ref of entry.refs) {
      const [kind, itemId] = ref.split(":"), list = collections(prospective)[kind], index = list.findIndex((item) => item.id === itemId), prior = entry.before[ref];
      if (prior === null) {
        list.splice(index, 1);
        if (kind === "task" || kind === "inbox" || kind === "procedure") prospective.deleted_ids = [...new Set([...prospective.deleted_ids, itemId])];
        if (kind === "task") prospective.proposals = prospective.proposals.filter((proposal) => !proposal.placements.some((placement) => placement.task_id === itemId));
      }
      else {
        list[index] = { ...clone(prior), version: current.get(ref)!.version + 1 };
        if (kind === "procedure" && "events" in prior) {
          const restored = list[index] as Procedure, previous = current.get(ref) as Procedure;
          if (previous.events.length >= 10000) throw new DomainError("history_limit", "手続きの履歴件数の上限です");
          restored.events = [...clone(previous.events), procedureEvent(restored, now.toISOString(), "Undoによる本人訂正")];
        }
      }
      if (prior && (!("deleted_at" in prior) || !prior.deleted_at)) prospective.deleted_ids = prospective.deleted_ids.filter((deleted) => deleted !== itemId);
      else if (prior && "deleted_at" in prior && prior.deleted_at) prospective.deleted_ids = [...new Set([...prospective.deleted_ids, itemId])];
    }
    validateUndoAggregate(prospective, entry.refs);
    // Re-activating a placement (removed, or held by a skipped task) is a new placement: prerequisites are judged in the prospective state by the shared resolved rule; kept active placements and completion Undo (existing completion rules) stay untouched.
    for (const ref of entry.refs) {
      const prior = entry.before[ref], previous = current.get(ref);
      if (!ref.startsWith("task:") || !prior || !("completed_at" in prior) || !active(prior) || !prior.planned_start || (previous && "completed_at" in previous && (previous.state === "completed" || (active(previous) && previous.planned_start)))) continue;
      const unmet = unmetPrerequisites(prospective, prospective.tasks.find((task) => task.id === prior.id)!);
      if (unmet.length) throw new DomainError("undo_dependency", `未完了の前提: ${unmet.map(item => item.title).join("、")}。予定を復元できないため、前提を完了・見送りしてから取り消すか、後で配置し直してください`, 409);
    }
    prospective.journal.find((item) => item.id === id)!.undone = true;
    Object.assign(state, prospective);
  }
}
