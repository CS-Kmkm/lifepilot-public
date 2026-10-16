import { z } from "zod";
import { correctProcedureInput, correctProcedureStepInput, createProcedureInput, createProcedureStepInput, procedureActionInput, procedureListInput, procedureStepActionInput, procedureStepListInput, setProcedureStateInput, setProcedureStepStateInput, type ProcedureDetailDto, type ProcedureListItem, type ProcedureStepDto } from "../contracts/lp2-procedures";
import type { PlanningDeadline, PlanningPage } from "../contracts/lp2-planning";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { bumpPlanning, planningQueryFingerprint, planningRecord, planningRef, uniquePlanningRefs } from "./contexts";
import { confirmedDomains, replaceConfirmedDomains } from "./fields";
import { advancedActive, advancedColumns, advancedUuidPage } from "./goals";
import { formatZonedMinute } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

interface StepRow extends Omit<ProcedureStepDto, "task"> { task_id: string | null }
const procedureColumns = `${advancedColumns("t", "procedure")},t.title,t.note,t.reference,t.state,to_char(t.submitted_on,'YYYY-MM-DD') AS submitted_on,to_char(t.completed_on,'YYYY-MM-DD') AS completed_on,${confirmedDomains("t")} AS domains`;
const stepColumns = `${advancedColumns("t", "procedure_step")},t.procedure_id,t.title,t.note,t.position,t.state,to_char(t.done_on,'YYYY-MM-DD') AS done_on,t.task_id`;
const stepCursorSchema = z.object({ v: z.literal(1), f: z.string().regex(/^[0-9a-f]{32}$/), k: z.object({ p: z.number().int().min(0).max(1000000), i: uuid }).strict() }).strict();
type StepCursor = z.infer<typeof stepCursorSchema>["k"];
const stepCursor = (fingerprint: string, key: StepCursor) => Buffer.from(JSON.stringify({ v: 1, f: fingerprint, k: key })).toString("base64url");
function afterStep(cursor: string | undefined, fingerprint: string): StepCursor | null {
  if (!cursor) return null;
  const invalid = (): never => fail("invalid_cursor", "続き位置の条件を確認し、最初から読み込み直してください。", 422);
  let value: unknown;
  try { const raw = Buffer.from(cursor, "base64url"); if (raw.toString("base64url") !== cursor) return invalid(); value = JSON.parse(raw.toString("utf8")); } catch { return invalid(); }
  const parsed = stepCursorSchema.safeParse(value); if (!parsed.success || parsed.data.f !== fingerprint) return invalid(); return parsed.data.k;
}
type ProcedureFields = z.infer<typeof createProcedureInput>;

export class Lp2ProcedureService {
  constructor(private readonly store: Lp2Store) {}
  private async procedure(tx: SqlConnection, owner: string, id: string) {
    const row = (await tx.query<ProcedureListItem>(`SELECT ${procedureColumns} FROM lp2.procedures t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "手続きが見つかりません。", 404); return row;
  }
  private async step(tx: SqlConnection, owner: string, id: string) {
    const row = (await tx.query<StepRow>(`SELECT ${stepColumns} FROM lp2.procedure_steps t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "手続きのステップが見つかりません。", 404); return row;
  }
  private async taskPreview(tx: SqlConnection, owner: string, id: string | null): Promise<ProcedureStepDto["task"]> {
    if (!id) return null;
    const row = (await tx.query<NonNullable<ProcedureStepDto["task"]>>(`SELECT ${advancedColumns("t", "task")},t.title,t.state FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "関連タスクが見つかりません。", 404); return row;
  }
  private async stepView(tx: SqlConnection, owner: string, row: StepRow): Promise<ProcedureStepDto> { const { task_id, ...step } = row; return { ...step, task: await this.taskPreview(tx, owner, task_id) }; }
  private async stepRefs(tx: SqlConnection, owner: string, row: StepRow, parent: ProcedureListItem) {
    const refs = [planningRef(parent), planningRef(row)]; if (row.task_id) refs.push(planningRef(await planningRecord(tx, owner, row.task_id, "task"))); return refs;
  }
  private async selectedTask(tx: SqlConnection, owner: string, ref: RecordRef | null, previous?: string | null) {
    if (!ref) return null;
    const task = await planningRecord(tx, owner, ref.id, "task"); assertRevisions([planningRef(task)], [ref]); if (task.status !== "active" && task.id !== previous) fail("planning_conflict", "取消済みのタスクは新しく関連付けられません。"); return task;
  }
  private async writeDeadline(tx: SqlConnection, owner: string, id: string, deadline: PlanningDeadline) {
    await tx.query("DELETE FROM lp2.procedure_deadlines WHERE owner_id=$1 AND procedure_id=$2", [owner, id]);
    if (deadline.kind !== "none") await tx.query("INSERT INTO lp2.procedure_deadlines(owner_id,procedure_id,kind,due_on,due_at,timezone) VALUES($1,$2,$3,$4,$5,$6)", [owner, id, deadline.kind, deadline.kind === "date" ? deadline.due_on : null, deadline.kind === "instant" ? deadline.due_at : null, deadline.kind === "instant" ? deadline.timezone : null]);
  }
  private async deadline(tx: SqlConnection, owner: string, id: string): Promise<PlanningDeadline> {
    const row = (await tx.query<{ kind: "date" | "instant" | "unknown"; due_on: string | null; due_minute: string | number | null; timezone: string | null }>("SELECT kind,to_char(due_on,'YYYY-MM-DD') AS due_on,(extract(epoch FROM due_at)/60)::bigint AS due_minute,timezone FROM lp2.procedure_deadlines WHERE owner_id=$1 AND procedure_id=$2", [owner, id])).rows[0];
    return !row ? { kind: "none" } : row.kind === "date" ? { kind: "date", due_on: row.due_on! } : row.kind === "instant" ? { kind: "instant", due_at: formatZonedMinute(Number(row.due_minute), row.timezone!), timezone: row.timezone! } : { kind: "unknown" };
  }
  private async writeProcedure(tx: SqlConnection, owner: string, id: string, input: ProcedureFields, existing: boolean) {
    const values = [owner, id, input.title, input.note, input.reference, input.state, input.submitted_on, input.completed_on];
    if (existing) await tx.query("UPDATE lp2.procedures SET title=$3,note=$4,reference=$5,state=$6,submitted_on=$7,completed_on=$8 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.procedures(owner_id,id,title,note,reference,state,submitted_on,completed_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", values);
    await this.writeDeadline(tx, owner, id, input.deadline); await replaceConfirmedDomains(tx, owner, id, input.domains);
  }
  async createProcedure(owner: string, raw: unknown) { const input = parse(createProcedureInput, raw); return runCommand(this.store, owner, "procedure.create", input, async tx => { const id = await registerRecord(tx, owner, "procedure"); await this.writeProcedure(tx, owner, id, input, false); return { procedure_id: id, refs: [{ type: "procedure", id, revision: 1 }] }; }); }
  async correctProcedure(owner: string, raw: unknown) { const input = parse(correctProcedureInput, raw); return runCommand(this.store, owner, "procedure.correct", input, async tx => { const row = await this.procedure(tx, owner, input.procedure_id); assertRevisions([planningRef(row)], input.expected_revisions); advancedActive(row); await this.writeProcedure(tx, owner, row.id, input, true); return { procedure_id: row.id, refs: [await bumpPlanning(tx, owner, row)] }; }); }
  async setProcedureState(owner: string, raw: unknown) { const input = parse(setProcedureStateInput, raw); return runCommand(this.store, owner, "procedure.set_state", input, async tx => { const row = await this.procedure(tx, owner, input.procedure_id); assertRevisions([planningRef(row)], input.expected_revisions); advancedActive(row); await tx.query("UPDATE lp2.procedures SET state=$3,submitted_on=$4,completed_on=$5 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.state, input.submitted_on, input.completed_on]); return { procedure_id: row.id, refs: [await bumpPlanning(tx, owner, row)] }; }); }
  async cancelProcedure(owner: string, raw: unknown) { const input = parse(procedureActionInput, raw); return runCommand(this.store, owner, "procedure.cancel", input, async tx => { const row = await this.procedure(tx, owner, input.procedure_id); assertRevisions([planningRef(row)], input.expected_revisions); advancedActive(row); await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]); return { procedure_id: row.id, refs: [await bumpPlanning(tx, owner, row)] }; }); }
  async createProcedureStep(owner: string, raw: unknown) {
    const input = parse(createProcedureStepInput, raw);
    return runCommand(this.store, owner, "procedure.step.create", input, async tx => { const parent = await this.procedure(tx, owner, input.procedure_id), task = await this.selectedTask(tx, owner, input.task); assertRevisions([planningRef(parent), ...(task ? [planningRef(task)] : [])], input.expected_revisions); advancedActive(parent); const id = await registerRecord(tx, owner, "procedure_step"); await tx.query("INSERT INTO lp2.procedure_steps(owner_id,id,procedure_id,title,note,position,state,done_on,task_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [owner, id, parent.id, input.title, input.note, input.position, input.state, input.done_on, task?.id ?? null]); return { procedure_id: parent.id, step_id: id, refs: [await bumpPlanning(tx, owner, parent), { type: "procedure_step", id, revision: 1 }, ...(task ? [planningRef(task)] : [])] }; });
  }
  async correctProcedureStep(owner: string, raw: unknown) {
    const input = parse(correctProcedureStepInput, raw);
    return runCommand(this.store, owner, "procedure.step.correct", input, async tx => { const step = await this.step(tx, owner, input.step_id), parent = await this.procedure(tx, owner, step.procedure_id), task = await this.selectedTask(tx, owner, input.task, step.task_id); assertRevisions(uniquePlanningRefs([...(await this.stepRefs(tx, owner, step, parent)), ...(task ? [planningRef(task)] : [])]), input.expected_revisions); advancedActive(step); await tx.query("UPDATE lp2.procedure_steps SET title=$3,note=$4,position=$5,state=$6,done_on=$7,task_id=$8 WHERE owner_id=$1 AND id=$2", [owner, step.id, input.title, input.note, input.position, input.state, input.done_on, task?.id ?? null]); return { procedure_id: parent.id, step_id: step.id, refs: [await bumpPlanning(tx, owner, parent), await bumpPlanning(tx, owner, step), ...(task ? [planningRef(task)] : [])] }; });
  }
  async setProcedureStepState(owner: string, raw: unknown) { const input = parse(setProcedureStepStateInput, raw); return runCommand(this.store, owner, "procedure.step.set_state", input, async tx => { const step = await this.step(tx, owner, input.step_id), parent = await this.procedure(tx, owner, step.procedure_id); assertRevisions(await this.stepRefs(tx, owner, step, parent), input.expected_revisions); advancedActive(step); await tx.query("UPDATE lp2.procedure_steps SET state=$3,done_on=$4 WHERE owner_id=$1 AND id=$2", [owner, step.id, input.state, input.done_on]); return { procedure_id: parent.id, step_id: step.id, refs: [await bumpPlanning(tx, owner, parent), await bumpPlanning(tx, owner, step), ...(step.task_id ? [planningRef(await planningRecord(tx, owner, step.task_id, "task"))] : [])] }; }); }
  async cancelProcedureStep(owner: string, raw: unknown) { const input = parse(procedureStepActionInput, raw); return runCommand(this.store, owner, "procedure.step.cancel", input, async tx => { const step = await this.step(tx, owner, input.step_id), parent = await this.procedure(tx, owner, step.procedure_id); assertRevisions(await this.stepRefs(tx, owner, step, parent), input.expected_revisions); advancedActive(step); await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, step.id]); return { procedure_id: parent.id, step_id: step.id, refs: [await bumpPlanning(tx, owner, parent), await bumpPlanning(tx, owner, step), ...(step.task_id ? [planningRef(await planningRecord(tx, owner, step.task_id, "task"))] : [])] }; }); }
  async getProcedureStep(owner: string, rawId: string) { const id = parse(uuid, rawId); return this.store.read(owner, async tx => { const step = await this.step(tx, owner, id), procedure = await this.procedure(tx, owner, step.procedure_id); return { step: await this.stepView(tx, owner, step), procedure: { ...procedure, deadline: await this.deadline(tx, owner, procedure.id) }, refs: await this.stepRefs(tx, owner, step, procedure) }; }); }
  private async stepPage(tx: SqlConnection, owner: string, input: z.infer<typeof procedureStepListInput>): Promise<PlanningPage<ProcedureStepDto>> {
    await this.procedure(tx, owner, input.procedure_id);
    const fingerprint = planningQueryFingerprint({ owner, family: "procedure_step", procedure_id: input.procedure_id, status: input.status, state: input.state ?? null }), after = afterStep(input.cursor, fingerprint);
    const values: unknown[] = [owner, input.procedure_id], where = ["t.owner_id=$1", "t.procedure_id=$2"];
    if (input.status !== "all") { values.push(input.status); where.push(`r.status=$${values.length}`); } if (input.state) { values.push(input.state); where.push(`t.state=$${values.length}`); }
    const from = "FROM lp2.procedure_steps t JOIN lp2.records r USING(owner_id,id)", total = Number((await tx.query<{ count: string }>(`SELECT count(*) ${from} WHERE ${where.join(" AND ")}`, values)).rows[0].count);
    if (after) { values.push(after.p, after.i); where.push(`(t.position,t.id)>($${values.length - 1}::integer,$${values.length}::uuid)`); } values.push(input.limit + 1);
    const rows = (await tx.query<StepRow>(`SELECT ${stepColumns} ${from} WHERE ${where.join(" AND ")} ORDER BY t.position,t.id LIMIT $${values.length}`, values)).rows, page = rows.slice(0, input.limit), last = page.at(-1);
    const taskIds = [...new Set(page.flatMap(row => row.task_id ? [row.task_id] : []))];
    const previews = taskIds.length ? (await tx.query<NonNullable<ProcedureStepDto["task"]>>(`SELECT ${advancedColumns("t", "task")},t.title,t.state FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`, [owner, taskIds])).rows : [];
    const tasks = new Map(previews.map(task => [task.id, task]));
    const items = page.map(({ task_id, ...step }) => { const task = task_id ? tasks.get(task_id) : null; if (task_id && !task) fail("not_found", "関連タスクが見つかりません。", 404); return { ...step, task: task ?? null }; });
    return { items, total_count: total, has_more: rows.length > input.limit, next_cursor: rows.length > input.limit && last ? stepCursor(fingerprint, { p: last.position, i: last.id }) : null };
  }
  async listProcedureSteps(owner: string, raw: unknown) { const input = parse(procedureStepListInput, raw); return this.store.read(owner, tx => this.stepPage(tx, owner, input)); }
  async getProcedure(owner: string, rawId: string): Promise<ProcedureDetailDto> { const id = parse(uuid, rawId); return this.store.read(owner, async tx => { const procedure = await this.procedure(tx, owner, id); return { procedure: { ...procedure, deadline: await this.deadline(tx, owner, id) }, steps: await this.stepPage(tx, owner, parse(procedureStepListInput, { procedure_id: id })), refs: [planningRef(procedure)] }; }); }
  async listProcedures(owner: string, raw: unknown = {}) { const input = parse(procedureListInput, raw); return this.store.read(owner, async tx => { const values: unknown[] = [owner], where = ["t.owner_id=$1"], add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace("?", `$${values.length}`)); }; if (input.status !== "all") add("r.status=?", input.status); if (input.state) add("t.state=?", input.state); if (input.domain) add("EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=t.owner_id AND d.record_id=t.id AND d.confirmed AND d.domain=?)", input.domain); return advancedUuidPage<ProcedureListItem>(tx, owner, { family: "procedure", from: "FROM lp2.procedures t JOIN lp2.records r USING(owner_id,id)", columns: procedureColumns, where, values, conditions: { status: input.status, state: input.state ?? null, domain: input.domain ?? null }, cursor: input.cursor, limit: input.limit }); }); }
}
