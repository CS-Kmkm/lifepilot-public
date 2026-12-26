import { taskSessionPage, taskSessionsInput } from "./task-sessions";
import { z } from "zod";
import { completeTaskInput, correctRoutineInput, correctTaskInput, createRoutineInput, createTaskInput, materializeRoutineInput, pauseRoutineInput, planningDate, planningListInput, postponeTaskInput, resumeRoutineInput, routineActionInput, skipTaskInput, taskActionInput, taskActivitiesInput, taskDependenciesInput, taskSchedulesInput, type PlanningDeadline, type PlanningPage, type RoutineDto, type TaskDetailDto, type TaskListItem } from "../contracts/lp2-planning";
import { assertRevisable, confirmedDomains, replaceConfirmedDomains } from "./fields";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { checkLocalDate, formatZonedMinute } from "./time";
import { assertReserved } from "./schedule";
import { cancelUnusedOccurrences, generateOccurrences, writeTemplate } from "./routine-schedules";
import { extendRoutineSchedulesInput } from "../contracts/lp2-planning";
import { bumpPlanning, decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint, planningRecord, planningRef, uniquePlanningRefs, type PlanningRecord } from "./contexts";
import type { Domain, Lp2Store, RecordRef, SqlConnection } from "./types";

interface TaskRow extends PlanningRecord { title: string; note: string; state: "todo" | "completed" | "skipped"; intended_on: string | null; estimated_minutes: number | null; completed_on: string | null; skipped_on: string | null; routine_id: string | null; occurrence_on: string | null; domains: Domain[] }
interface RoutineRow extends PlanningRecord { title: string; note: string; state: "running" | "paused"; rule_kind: "weekly" | "after_completion"; timezone: string; interval_days: number | null; anchor_on: string; resume_from: string; paused_on: string | null; domains: Domain[]; weekdays: number[] }
interface Dependency extends PlanningRecord { waived: boolean; waiver_note: string | null; state: TaskRow["state"]; title: string }
const taskColumns = `t.id,'task' AS type,t.title,t.note,t.state,to_char(t.intended_on,'YYYY-MM-DD') AS intended_on,t.estimated_minutes,to_char(t.completed_on,'YYYY-MM-DD') AS completed_on,to_char(t.skipped_on,'YYYY-MM-DD') AS skipped_on,t.routine_id,to_char(t.occurrence_on,'YYYY-MM-DD') AS occurrence_on,r.revision,r.status,r.certainty,r.source_item_id,${confirmedDomains("t")} AS domains`;
const routineColumns = `t.id,'routine' AS type,t.title,t.note,t.state,t.rule_kind,t.timezone,t.interval_days,to_char(t.anchor_on,'YYYY-MM-DD') AS anchor_on,to_char(COALESCE(t.resume_from,t.anchor_on),'YYYY-MM-DD') AS resume_from,to_char(t.paused_on,'YYYY-MM-DD') AS paused_on,r.revision,r.status,r.certainty,r.source_item_id,${confirmedDomains("t")} AS domains,ARRAY(SELECT weekday FROM lp2.routine_weekdays w WHERE w.owner_id=t.owner_id AND w.routine_id=t.id ORDER BY weekday) AS weekdays`;
const plusDays = (day: string, n: number) => checkLocalDate(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10));
const later = (...days: string[]) => days.sort().at(-1)!;
/** last_occurrence includes every Task of the Routine, cancelled and skipped ones too; last_completed only active completions. */
interface RoutineHistory { last_completed: string | null; last_occurrence: string | null }
const noHistory: RoutineHistory = { last_completed: null, last_occurrence: null };
type RoutineSchedule = { start_time: string; duration_minutes: number; occupancy: string };
/** start, end and timezone are null when the person corrected the occurrence to a date plan. */
type RoutineOccurrence = { ref: RecordRef; occurrence_on: string; start: string | null; end: string | null; timezone: string | null };
/** schedule and occurrences (2026-10-27): the Routine's schedule template and its next active occurrences, at most 10. */
interface RoutineProjection { routine: RoutineRow; pending_task: TaskRow | null; last_completion: TaskRow | null; next_candidate: string | null; as_of: string; refs: RecordRef[]; schedule: RoutineSchedule | null; occurrences: RoutineOccurrence[] }
/** Upper bound of one projection batch: a Query page or a chore's Routine associations. */
const maximumRoutineProjections = 100;
/** The one canonical next-candidate arithmetic, shared by materialization and every projection. */
function candidateFor(row: RoutineRow, hasPending: boolean, history: RoutineHistory, asOf: string): string | null {
  if (row.status !== "active" || row.state !== "running" || hasPending) return null;
  let from = later(asOf, row.anchor_on, row.resume_from, ...(history.last_occurrence ? [plusDays(history.last_occurrence, 1)] : []));
  if (row.rule_kind === "after_completion") return later(from, ...(history.last_completed ? [plusDays(history.last_completed, row.interval_days!)] : []));
  for (let n = 0; n < 7; n++) { if (row.weekdays.includes(new Date(`${from}T00:00:00Z`).getUTCDay())) return from; from = plusDays(from, 1); }
  return fail("invalid_routine", "繰返しの曜日を確認してください。", 422);
}
type TaskFields = Omit<z.infer<typeof createTaskInput>, "operation_key">;
type CompleteTaskFields = Omit<z.infer<typeof completeTaskInput>, "operation_key">;
type RoutineFields = Omit<z.infer<typeof createRoutineInput>, "operation_key">;
type CorrectRoutineFields = Omit<z.infer<typeof correctRoutineInput>, "operation_key">;
type MaterializeRoutineFields = Omit<z.infer<typeof materializeRoutineInput>, "operation_key">;

export class Lp2TaskService {
  private readonly now: () => Date;
  constructor(private readonly store: Lp2Store, options: { now?: () => Date } = {}) { this.now = options.now ?? (() => new Date()); }
  private async task(tx: SqlConnection, owner: string, id: string): Promise<TaskRow> {
    const row = (await tx.query<TaskRow>(`SELECT ${taskColumns} FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "タスクが見つかりません。", 404);
    return row;
  }
  private async routine(tx: SqlConnection, owner: string, id: string): Promise<RoutineRow> {
    const row = (await tx.query<RoutineRow>(`SELECT ${routineColumns} FROM lp2.routines t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "繰返しが見つかりません。", 404);
    return row;
  }
  private async dependencies(tx: SqlConnection, owner: string, id: string) {
    return (await tx.query<Dependency>("SELECT t.id,'task' AS type,t.title,t.state,r.revision,r.status,r.certainty,r.source_item_id,d.waived,d.waiver_note FROM lp2.task_dependencies d JOIN lp2.tasks t ON t.owner_id=d.owner_id AND t.id=d.prerequisite_id JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE d.owner_id=$1 AND d.task_id=$2 ORDER BY t.id", [owner, id])).rows;
  }
  private async taskRefs(tx: SqlConnection, owner: string, row: TaskRow) {
    const refs = [planningRef(row), ...(await this.dependencies(tx, owner, row.id)).map(planningRef)];
    if (row.routine_id) refs.push(planningRef(await this.routine(tx, owner, row.routine_id)));
    return uniquePlanningRefs(refs);
  }
  private async editableTask(tx: SqlConnection, owner: string, id: string, expected: RecordRef[], additional: RecordRef[] = []) {
    const row = await this.task(tx, owner, id);
    assertRevisions(uniquePlanningRefs([...(await this.taskRefs(tx, owner, row)), ...additional]), expected);
    if (row.status !== "active") fail("planning_conflict", "取消済みのタスクは変更できません。");
    assertRevisable(row.revision);
    return row;
  }
  private async bumpTask(tx: SqlConnection, owner: string, row: TaskRow) {
    const refs = [await bumpPlanning(tx, owner, row)];
    if (row.routine_id) refs.push(await bumpPlanning(tx, owner, await this.routine(tx, owner, row.routine_id)));
    return refs;
  }
  private async deadline(tx: SqlConnection, owner: string, id: string, value: PlanningDeadline) {
    await tx.query("DELETE FROM lp2.task_deadlines WHERE owner_id=$1 AND task_id=$2", [owner, id]);
    if (value.kind !== "none") await tx.query("INSERT INTO lp2.task_deadlines(owner_id,task_id,kind,due_on,due_at,timezone) VALUES($1,$2,$3,$4,$5,$6)", [owner, id, value.kind, value.kind === "date" ? value.due_on : null, value.kind === "instant" ? value.due_at : null, value.kind === "instant" ? value.timezone : null]);
  }
  private async writeTask(tx: SqlConnection, owner: string, id: string, input: TaskFields, existing: boolean) {
    const values = [owner, id, input.title, input.note, input.intended_on, input.estimated_minutes];
    if (existing) await tx.query("UPDATE lp2.tasks SET title=$3,note=$4,intended_on=$5,estimated_minutes=$6 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.tasks(owner_id,id,title,note,intended_on,estimated_minutes,state) VALUES($1,$2,$3,$4,$5,$6,'todo')", values);
    await this.deadline(tx, owner, id, input.deadline);
    await replaceConfirmedDomains(tx, owner, id, input.domains);
  }
  private async applyCreateTask(tx: SqlConnection, owner: string, input: TaskFields) {
    const id = await registerRecord(tx, owner, "task");
    await this.writeTask(tx, owner, id, input, false);
    return { task_id: id, refs: [{ type: "task" as const, id, revision: 1 }] };
  }
  private async applyCompleteTask(tx: SqlConnection, owner: string, input: CompleteTaskFields) {
    const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions);
    if (row.state !== "todo") fail("planning_conflict", "未完了のタスクだけを完了できます。");
    if ((await this.dependencies(tx, owner, row.id)).some(dep => !dep.waived && (dep.status !== "active" || dep.state !== "completed"))) fail("prerequisite_unmet", "前提タスクの完了または明示的な免除が必要です。");
    await tx.query("UPDATE lp2.tasks SET state='completed',completed_on=$3,skipped_on=NULL WHERE owner_id=$1 AND id=$2", [owner, row.id, input.completed_on]);
    return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
  }
  async createTaskInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown) {
    return this.applyCreateTask(tx, owner, parse(createTaskInput.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async completeTaskInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown) {
    return this.applyCompleteTask(tx, owner, parse(completeTaskInput.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async createTask(owner: string, raw: unknown) {
    const input = parse(createTaskInput, raw);
    return runCommand(this.store, owner, "task.create", input, tx => this.applyCreateTask(tx, owner, input));
  }
  async correctTask(owner: string, raw: unknown) {
    const input = parse(correctTaskInput, raw);
    return runCommand(this.store, owner, "task.correct", input, async tx => {
      const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions);
      if ((input.completed_on !== undefined && row.state !== "completed") || (input.skipped_on !== undefined && row.state !== "skipped")) fail("invalid_input", "完了日・見送り日はその状態の記録だけを訂正できます。", 422);
      await this.writeTask(tx, owner, row.id, input, true);
      if (input.completed_on !== undefined) await tx.query("UPDATE lp2.tasks SET completed_on=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.completed_on]);
      if (input.skipped_on !== undefined) await tx.query("UPDATE lp2.tasks SET skipped_on=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.skipped_on]);
      return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
    });
  }
  async completeTask(owner: string, raw: unknown) {
    const input = parse(completeTaskInput, raw);
    return runCommand(this.store, owner, "task.complete", input, tx => this.applyCompleteTask(tx, owner, input));
  }
  async skipTask(owner: string, raw: unknown) {
    const input = parse(skipTaskInput, raw);
    return runCommand(this.store, owner, "task.skip", input, async tx => {
      const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions);
      if (row.state !== "todo") fail("planning_conflict", "未完了のタスクだけを見送れます。");
      await tx.query("UPDATE lp2.tasks SET state='skipped',completed_on=NULL,skipped_on=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.skipped_on]);
      return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
    });
  }
  async reopenTask(owner: string, raw: unknown) {
    const input = parse(taskActionInput, raw);
    return runCommand(this.store, owner, "task.reopen", input, async tx => {
      const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions);
      if (row.state === "todo") fail("planning_conflict", "このタスクはすでに未完了です。");
      if (row.routine_id && (await this.pendingTask(tx, owner, row.routine_id))) fail("routine_pending", "この繰返しには別の未完了タスクがあります。");
      await tx.query("UPDATE lp2.tasks SET state='todo',completed_on=NULL,skipped_on=NULL WHERE owner_id=$1 AND id=$2", [owner, row.id]);
      return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
    });
  }
  async cancelTask(owner: string, raw: unknown) {
    const input = parse(taskActionInput, raw);
    return runCommand(this.store, owner, "task.cancel", input, async tx => {
      const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions);
      const refs = await this.bumpTask(tx, owner, row);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]);
      return { task_id: row.id, refs };
    });
  }
  async postponeTask(owner: string, raw: unknown) {
    const input = parse(postponeTaskInput, raw);
    return runCommand(this.store, owner, "task.postpone", input, async tx => {
      const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions);
      if (row.state !== "todo") fail("planning_conflict", "未完了のタスクだけを延期できます。");
      await tx.query("UPDATE lp2.tasks SET intended_on=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.intended_on]);
      return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
    });
  }
  async setTaskDependencies(owner: string, raw: unknown) {
    const input = parse(taskDependenciesInput, raw);
    return runCommand(this.store, owner, "task.set_dependencies", input, async tx => {
      if (new Set(input.dependencies.map(dep => dep.task.id)).size !== input.dependencies.length || input.dependencies.some(dep => dep.task.id === input.task_id)) fail("invalid_dependencies", "前提タスクの重複・自己参照はできません。", 422);
      const targets: RecordRef[] = [];
      const previous = await this.dependencies(tx, owner, input.task_id);
      for (const dep of input.dependencies) { const target = await planningRecord(tx, owner, dep.task.id, "task"); if (target.status !== "active" && !previous.some(row => row.id === target.id)) fail("planning_conflict", "取消済みの前提を新しく追加できません。"); assertRevisions([planningRef(target)], [dep.task]); targets.push(planningRef(target)); }
      const row = await this.editableTask(tx, owner, input.task_id, input.expected_revisions, targets);
      await tx.query("DELETE FROM lp2.task_dependencies WHERE owner_id=$1 AND task_id=$2", [owner, row.id]);
      for (const dep of input.dependencies) await tx.query("INSERT INTO lp2.task_dependencies(owner_id,task_id,prerequisite_id,waived,waiver_note) VALUES($1,$2,$3,$4,$5)", [owner, row.id, dep.task.id, dep.waived, dep.waiver_note]);
      const cycle = (await tx.query<{ found: boolean }>("WITH RECURSIVE reachable(id) AS (SELECT prerequisite_id FROM lp2.task_dependencies WHERE owner_id=$1 AND task_id=$2 UNION SELECT d.prerequisite_id FROM lp2.task_dependencies d JOIN reachable r ON r.id=d.task_id WHERE d.owner_id=$1) SELECT EXISTS(SELECT 1 FROM reachable WHERE id=$2) AS found", [owner, row.id])).rows[0].found;
      if (cycle) fail("dependency_cycle", "循環する前提は設定できません。");
      return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
    });
  }
  private async setLinks(tx: SqlConnection, owner: string, taskId: string, refs: RecordRef[], expected: RecordRef[], kind: "activity" | "schedule") {
    if (new Set(refs.map(ref => ref.id)).size !== refs.length) fail("invalid_input", "関連先が重複しています。", 422);
    const prior = (await tx.query<{ id: string }>(`SELECT ${kind}_id AS id FROM lp2.task_${kind}_links WHERE owner_id=$1 AND task_id=$2`, [owner, taskId])).rows;
    const targets: RecordRef[] = [];
    for (const ref of refs) { const target = await planningRecord(tx, owner, ref.id, kind); assertRevisions([planningRef(target)], [ref]); if (target.status !== "active" && !prior.some(p => p.id === ref.id)) fail("planning_conflict", "取消済みの記録は新しく関連付けられません。"); targets.push(planningRef(target)); }
    const row = await this.editableTask(tx, owner, taskId, expected, targets);
    // A work background or protected slot reserves no time, so it is never a Task's reserved time. Checked after
    // every existence and revision check, like the other state refusals.
    if (kind === "schedule" && (await tx.query("SELECT 1 FROM lp2.schedules WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND occupancy<>'reserved' LIMIT 1", [owner, refs.map(ref => ref.id)])).rows.length) assertReserved({ occupancy: "background" });
    await tx.query(`DELETE FROM lp2.task_${kind}_links WHERE owner_id=$1 AND task_id=$2`, [owner, row.id]);
    for (const ref of refs) await tx.query(`INSERT INTO lp2.task_${kind}_links(owner_id,task_id,${kind}_id) VALUES($1,$2,$3)`, [owner, row.id, ref.id]);
    return { task_id: row.id, refs: await this.bumpTask(tx, owner, row) };
  }
  async setTaskActivitiesInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown) {
    const input = parse(taskActivitiesInput.omit({ operation_key: true }), rawWithoutOperationKey);
    return this.setLinks(tx, owner, input.task_id, input.activities, input.expected_revisions, "activity");
  }
  async setTaskActivities(owner: string, raw: unknown) { const input = parse(taskActivitiesInput, raw); return runCommand(this.store, owner, "task.set_activities", input, tx => this.setLinks(tx, owner, input.task_id, input.activities, input.expected_revisions, "activity")); }
  async setTaskSchedules(owner: string, raw: unknown) { const input = parse(taskSchedulesInput, raw); return runCommand(this.store, owner, "task.set_schedules", input, tx => this.setLinks(tx, owner, input.task_id, input.schedules, input.expected_revisions, "schedule")); }
  private async writeRoutine(tx: SqlConnection, owner: string, id: string, input: RoutineFields, existing: boolean) {
    const rule = input.rule, values = [owner, id, input.title, input.note, rule.kind, rule.timezone, rule.kind === "after_completion" ? rule.interval_days : null, rule.anchor_on];
    if (existing) await tx.query("UPDATE lp2.routines SET title=$3,note=$4,rule_kind=$5,timezone=$6,interval_days=$7,anchor_on=$8 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.routines(owner_id,id,title,note,rule_kind,timezone,interval_days,anchor_on,resume_from,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,NULL,'running')", values);
    await tx.query("DELETE FROM lp2.routine_weekdays WHERE owner_id=$1 AND routine_id=$2", [owner, id]);
    if (rule.kind === "weekly") for (const day of rule.weekdays) await tx.query("INSERT INTO lp2.routine_weekdays(owner_id,routine_id,weekday) VALUES($1,$2,$3)", [owner, id, day]);
    await replaceConfirmedDomains(tx, owner, id, input.domains);
  }
  private async applyCreateRoutine(tx: SqlConnection, owner: string, input: RoutineFields) {
    const id = await registerRecord(tx, owner, "routine");
    await this.writeRoutine(tx, owner, id, input, false);
    await writeTemplate(tx, owner, id, input.rule.kind, input.schedule);
    await generateOccurrences(this.store, tx, owner, id, this.now());
    return { routine_id: id, refs: [{ type: "routine" as const, id, revision: 1 }] };
  }
  /** What the generated Schedules are made from: a change of any of it recreates the future unused occurrences. */
  private async occurrenceShape(tx: SqlConnection, owner: string, id: string) {
    return JSON.stringify((await tx.query(`SELECT t.title,t.timezone,t.rule_kind,t.anchor_on::text,ARRAY(SELECT w.weekday FROM lp2.routine_weekdays w WHERE w.owner_id=t.owner_id AND w.routine_id=t.id ORDER BY 1) AS weekdays,
      ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=t.owner_id AND d.record_id=t.id AND d.confirmed ORDER BY 1) AS domains,(SELECT row_to_json(x) FROM (SELECT start_time::text,duration_minutes,occupancy FROM lp2.routine_schedule_templates s WHERE s.owner_id=t.owner_id AND s.routine_id=t.id) x) AS template
      FROM lp2.routines t WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0]);
  }
  private async applyCorrectRoutine(tx: SqlConnection, owner: string, input: CorrectRoutineFields) {
    const row = await this.editableRoutine(tx, owner, input.routine_id, input.expected_revisions);
    const before = await this.occurrenceShape(tx, owner, row.id);
    await this.writeRoutine(tx, owner, row.id, input, true);
    await writeTemplate(tx, owner, row.id, input.rule.kind, input.schedule);
    // A note-only correction keeps every occurrence; a change of what they are made from recreates the unused future ones.
    if (before !== await this.occurrenceShape(tx, owner, row.id)) await cancelUnusedOccurrences(tx, owner, row.id, this.now());
    await generateOccurrences(this.store, tx, owner, row.id, this.now());
    return { routine_id: row.id, refs: [await bumpPlanning(tx, owner, row)] };
  }
  /** Adds the missing occurrences of every running weekly Routine with a schedule template, up to four weeks ahead. */
  async extendSchedules(owner: string, raw: unknown) {
    const input = parse(extendRoutineSchedulesInput, raw);
    return runCommand(this.store, owner, "routine.schedules.extend", input, async tx => {
      const ids = (await tx.query<{ routine_id: string }>("SELECT t.routine_id FROM lp2.routine_schedule_templates t JOIN lp2.routines r ON r.owner_id=t.owner_id AND r.id=t.routine_id JOIN lp2.records x ON x.owner_id=r.owner_id AND x.id=r.id WHERE t.owner_id=$1 AND r.state='running' AND x.status='active' ORDER BY 1", [owner])).rows;
      let created = 0;
      for (const { routine_id } of ids) created += await generateOccurrences(this.store, tx, owner, routine_id, this.now());
      return { created };
    });
  }
  async createRoutineInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown) {
    return this.applyCreateRoutine(tx, owner, parse(createRoutineInput.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async correctRoutineInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown) {
    return this.applyCorrectRoutine(tx, owner, parse(correctRoutineInput.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async createRoutine(owner: string, raw: unknown) {
    const input = parse(createRoutineInput, raw);
    return runCommand(this.store, owner, "routine.create", input, tx => this.applyCreateRoutine(tx, owner, input));
  }
  private async editableRoutine(tx: SqlConnection, owner: string, id: string, expected: RecordRef[]) {
    const row = await this.routine(tx, owner, id); assertRevisions([planningRef(row)], expected);
    if (row.status !== "active") fail("planning_conflict", "使用終了した繰返しは変更できません。"); assertRevisable(row.revision); return row;
  }
  async correctRoutine(owner: string, raw: unknown) {
    const input = parse(correctRoutineInput, raw);
    return runCommand(this.store, owner, "routine.correct", input, tx => this.applyCorrectRoutine(tx, owner, input));
  }
  async pauseRoutine(owner: string, raw: unknown) {
    const input = parse(pauseRoutineInput, raw);
    return runCommand(this.store, owner, "routine.pause", input, async tx => { const row = await this.editableRoutine(tx, owner, input.routine_id, input.expected_revisions); if (row.state === "paused") fail("planning_conflict", "すでに休止しています。"); await tx.query("UPDATE lp2.routines SET state='paused',paused_on=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.paused_on]); await cancelUnusedOccurrences(tx, owner, row.id, this.now()); return { routine_id: row.id, refs: [await bumpPlanning(tx, owner, row)] }; });
  }
  async resumeRoutine(owner: string, raw: unknown) {
    const input = parse(resumeRoutineInput, raw);
    return runCommand(this.store, owner, "routine.resume", input, async tx => { const row = await this.editableRoutine(tx, owner, input.routine_id, input.expected_revisions); if (row.state !== "paused") fail("planning_conflict", "休止中の繰返しだけを再開できます。"); if (input.resume_from < row.paused_on!) fail("invalid_resume_date", "再開日は休止日より前にはできません。", 422); await tx.query("UPDATE lp2.routines SET state='running',paused_on=NULL,resume_from=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.resume_from]); await generateOccurrences(this.store, tx, owner, row.id, this.now()); return { routine_id: row.id, refs: [await bumpPlanning(tx, owner, row)] }; });
  }
  async retireRoutine(owner: string, raw: unknown) {
    const input = parse(routineActionInput, raw);
    return runCommand(this.store, owner, "routine.retire", input, async tx => { const row = await this.editableRoutine(tx, owner, input.routine_id, input.expected_revisions); await cancelUnusedOccurrences(tx, owner, row.id, this.now()); const ref = await bumpPlanning(tx, owner, row); await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]); return { routine_id: row.id, refs: [ref] }; });
  }
  // Set queries keyed by Routine; each returns at most one row per Routine with the exact single-Routine columns.
  /** The pending occurrence: the lowest Task id among active todo Tasks. */
  private async pendingTasks(tx: SqlConnection, owner: string, routineIds: string[]) {
    const rows = (await tx.query<TaskRow>(`SELECT DISTINCT ON (t.routine_id) ${taskColumns} FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.routine_id=ANY($2::uuid[]) AND t.state='todo' AND r.status='active' ORDER BY t.routine_id,t.id`, [owner, routineIds])).rows;
    return new Map(rows.map(row => [row.routine_id!, row]));
  }
  private async lastCompletions(tx: SqlConnection, owner: string, routineIds: string[]) {
    const rows = (await tx.query<TaskRow>(`SELECT DISTINCT ON (t.routine_id) ${taskColumns} FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.routine_id=ANY($2::uuid[]) AND t.state='completed' AND r.status='active' ORDER BY t.routine_id,t.completed_on DESC,t.id DESC`, [owner, routineIds])).rows;
    return new Map(rows.map(row => [row.routine_id!, row]));
  }
  private async histories(tx: SqlConnection, owner: string, routineIds: string[]) {
    const rows = (await tx.query<RoutineHistory & { routine_id: string }>("SELECT t.routine_id,to_char(max(t.completed_on) FILTER(WHERE t.state='completed' AND r.status='active'),'YYYY-MM-DD') AS last_completed,to_char(max(t.occurrence_on),'YYYY-MM-DD') AS last_occurrence FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.routine_id=ANY($2::uuid[]) GROUP BY t.routine_id", [owner, routineIds])).rows;
    return new Map(rows.map(({ routine_id, ...history }) => [routine_id, history]));
  }
  private async pendingTask(tx: SqlConnection, owner: string, routineId: string) {
    return (await this.pendingTasks(tx, owner, [routineId])).get(routineId) ?? null;
  }
  async materializeNext(owner: string, raw: unknown) {
    const input = parse(materializeRoutineInput, raw);
    return runCommand(this.store, owner, "routine.materialize_next", input, tx => this.applyMaterializeNext(tx, owner, input));
  }
  private async applyMaterializeNext(tx: SqlConnection, owner: string, input: MaterializeRoutineFields) {
    const row = await this.editableRoutine(tx, owner, input.routine_id, input.expected_revisions);
    if (row.state !== "running") fail("routine_paused", "休止中は次のタスクを作りません。");
    const pending = await this.pendingTask(tx, owner, row.id); if (pending) fail("routine_pending", "未完了の回を完了・見送り・取消するか、そのまま残してください。");
    const on = candidateFor(row, false, (await this.histories(tx, owner, [row.id])).get(row.id) ?? noHistory, input.as_of); if (!on) fail("invalid_routine", "次の候補がありません。");
    const id = await registerRecord(tx, owner, "task");
    await tx.query("INSERT INTO lp2.tasks(owner_id,id,title,note,state,intended_on,routine_id,occurrence_on) VALUES($1,$2,$3,$4,'todo',$5,$6,$5)", [owner, id, row.title, row.note, on, row.id]);
    await replaceConfirmedDomains(tx, owner, id, row.domains);
    return { routine_id: row.id, task_id: id, occurrence_on: on, refs: [await bumpPlanning(tx, owner, row), { type: "task", id, revision: 1 }] };
  }
  async materializeNextInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown) {
    return this.applyMaterializeNext(tx, owner, parse(materializeRoutineInput.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async listTaskSessions(owner: string, raw: unknown) {
    const input = parse(taskSessionsInput, raw);
    return this.store.read(owner, tx => taskSessionPage(tx, owner, input));
  }
  /** The decision set of task.complete, task.postpone and task.reopen: the Task, its prerequisites and Routine, as read now. */
  async taskDecisionRefsInTransaction(tx: SqlConnection, owner: string, taskId: string): Promise<RecordRef[]> {
    return this.taskRefs(tx, owner, await this.task(tx, owner, taskId));
  }
  async getTaskInTransaction(tx: SqlConnection, owner: string, rawId: string): Promise<TaskDetailDto> {
    const id = parse(uuid, rawId);
    const task = await this.task(tx, owner, id), dependencies = await this.dependencies(tx, owner, id);
    const deadlineRow = (await tx.query<{ kind: "date" | "instant" | "unknown"; due_on: string | null; due_minute: number | string | null; timezone: string | null }>("SELECT kind,to_char(due_on,'YYYY-MM-DD') AS due_on,(extract(epoch FROM due_at)/60)::bigint AS due_minute,timezone FROM lp2.task_deadlines WHERE owner_id=$1 AND task_id=$2", [owner, id])).rows[0];
    const deadline: PlanningDeadline = !deadlineRow ? { kind: "none" } : deadlineRow.kind === "date" ? { kind: "date", due_on: deadlineRow.due_on! } : deadlineRow.kind === "instant" ? { kind: "instant", due_at: formatZonedMinute(Number(deadlineRow.due_minute), deadlineRow.timezone!), timezone: deadlineRow.timezone! } : { kind: "unknown" };
    const links = async (kind: "activity" | "schedule") => (await tx.query<PlanningRecord>(`SELECT r.id,r.record_type AS type,r.revision,r.status,r.certainty,r.source_item_id FROM lp2.task_${kind}_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.${kind}_id WHERE l.owner_id=$1 AND l.task_id=$2 ORDER BY r.id`, [owner, id])).rows;
    const contexts = (await tx.query<{ id: string; name: string; revision: number; status: string }>("SELECT c.id,c.name,r.revision,r.status FROM lp2.context_record_links l JOIN lp2.contexts c ON c.owner_id=l.owner_id AND c.id=l.context_id JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id WHERE l.owner_id=$1 AND l.record_id=$2 ORDER BY c.id", [owner, id])).rows;
    return { related_sessions: await taskSessionPage(tx, owner, parse(taskSessionsInput, { task_id: id })), task: { ...task, deadline }, dependencies, activities: await links("activity"), schedules: await links("schedule"), contexts, refs: await this.taskRefs(tx, owner, task) };
  }
  async getTask(owner: string, rawId: string): Promise<TaskDetailDto> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, tx => this.getTaskInTransaction(tx, owner, id));
  }
  async getRoutineInTransaction(tx: SqlConnection, owner: string, rawId: string, rawAsOf: string) {
    const id = parse(uuid, rawId);
    return (await this.getRoutineProjectionsInTransaction(tx, owner, [id], rawAsOf)).get(id)!;
  }
  /**
   * Many Routines with their unfinished Task and the next candidate as of any day, in three set queries whatever the
   * number of days asked about. ids: at most one projection batch of canonical UUIDs; a missing or foreign id refuses all.
   */
  async routineCandidatesInTransaction(tx: SqlConnection, owner: string, ids: string[]): Promise<Map<string, { routine: RoutineRow; pending_task: TaskRow | null; candidateOn: (asOf: string) => string | null }>> {
    const routines = new Map((await tx.query<RoutineRow>(`SELECT ${routineColumns} FROM lp2.routines t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`, [owner, ids])).rows.map(row => [row.id, row]));
    if (routines.size !== ids.length) fail("not_found", "繰返しが見つかりません。", 404);
    const pending = await this.pendingTasks(tx, owner, ids), histories = await this.histories(tx, owner, ids);
    return new Map(ids.map(id => {
      const routine = routines.get(id)!, pendingTask = pending.get(id) ?? null;
      return [id, { routine, pending_task: pendingTask, candidateOn: asOf => candidateFor(routine, pendingTask !== null, histories.get(id) ?? noHistory, asOf) }];
    }));
  }
  /**
   * Current projections of many Routines in six owner-bound set queries, never one query set per Routine.
   * The Map iterates in requested order, keyed by canonical lowercase UUIDs; a missing or foreign id refuses the whole batch with 404.
   */
  async getRoutineProjectionsInTransaction(tx: SqlConnection, owner: string, rawIds: unknown, rawAsOf: string) {
    const ids = parse(z.array(uuid).max(maximumRoutineProjections), rawIds), asOf = parse(planningDate, rawAsOf);
    if (new Set(ids).size !== ids.length) fail("invalid_input", "繰返しが重複しています。", 422);
    const projections = new Map<string, RoutineProjection>();
    if (!ids.length) return projections;
    const states = await this.routineCandidatesInTransaction(tx, owner, ids), last = await this.lastCompletions(tx, owner, ids);
    const templates = new Map((await tx.query<RoutineSchedule & { routine_id: string }>("SELECT routine_id,to_char(start_time,'HH24:MI') AS start_time,duration_minutes,occupancy FROM lp2.routine_schedule_templates WHERE owner_id=$1 AND routine_id=ANY($2::uuid[])", [owner, ids])).rows
      .map(t => [t.routine_id, { start_time: t.start_time, duration_minutes: Number(t.duration_minutes), occupancy: t.occupancy }]));
    const upcoming = (await tx.query<{ routine_id: string; schedule_id: string; revision: number; occurrence_on: string; start_epoch: number | null; end_epoch: number | null; timezone: string | null }>(`SELECT * FROM (SELECT l.routine_id,l.schedule_id,r.revision,to_char(l.occurrence_on,'YYYY-MM-DD') AS occurrence_on,
      extract(epoch FROM s.start_at)::float8 AS start_epoch,extract(epoch FROM s.end_at)::float8 AS end_epoch,s.timezone,row_number() OVER (PARTITION BY l.routine_id ORDER BY l.occurrence_on,l.schedule_id) AS n
      FROM lp2.routine_schedules l JOIN lp2.schedules s ON s.owner_id=l.owner_id AND s.id=l.schedule_id JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
      WHERE l.owner_id=$1 AND l.routine_id=ANY($2::uuid[]) AND r.status='active' AND l.occurrence_on>=$3::date) x WHERE n<=10 ORDER BY routine_id,occurrence_on,schedule_id`, [owner, ids, asOf])).rows;
    for (const id of ids) {
      const { routine, pending_task: pendingTask, candidateOn } = states.get(id)!;
      const occurrences = upcoming.filter(o => o.routine_id === id).map(o => ({ ref: { type: "schedule", id: o.schedule_id, revision: Number(o.revision) }, occurrence_on: o.occurrence_on,
        start: o.start_epoch === null || o.timezone === null ? null : formatZonedMinute(o.start_epoch / 60, o.timezone),
        end: o.end_epoch === null || o.timezone === null ? null : formatZonedMinute(o.end_epoch / 60, o.timezone), timezone: o.timezone }));
      projections.set(id, { routine, pending_task: pendingTask, last_completion: last.get(id) ?? null, next_candidate: candidateOn(asOf), as_of: asOf, refs: [planningRef(routine)],
        schedule: templates.get(id) ?? null, occurrences });
    }
    return projections;
  }
  async getRoutine(owner: string, rawId: string, rawAsOf: string) {
    const id = parse(uuid, rawId), asOf = parse(planningDate, rawAsOf);
    return this.store.read(owner, tx => this.getRoutineInTransaction(tx, owner, id, asOf));
  }
  private list(owner: string, raw: unknown, family: "task"): Promise<PlanningPage<TaskListItem>>;
  private list(owner: string, raw: unknown, family: "routine"): Promise<PlanningPage<RoutineDto>>;
  private async list(owner: string, raw: unknown, family: "task" | "routine") {
    const input = parse(planningListInput, raw);
    if (input.state && !(family === "task" ? ["todo", "completed", "skipped"] : ["running", "paused"]).includes(input.state)) fail("invalid_input", "状態を確認してください。", 422);
    if (family === "routine" && (input.from || input.to || input.undated !== undefined)) fail("invalid_input", "繰返し一覧にはタスクの日付条件を指定できません。", 422);
    const fingerprint = planningQueryFingerprint({ owner, family, status: input.status, state: input.state ?? null, domain: input.domain ?? null, context: input.context ?? null, from: input.from ?? null, to: input.to ?? null, undated: input.undated ?? null });
    const after = decodePlanningCursor(input.cursor, fingerprint);
    return this.store.read(owner, async tx => {
      const values: unknown[] = [owner], where = ["t.owner_id=$1"], add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replaceAll("?", `$${values.length}`)); };
      if (input.status !== "all") add("r.status=?", input.status);
      if (input.state) add("t.state=?", input.state);
      if (input.domain) add("EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=t.owner_id AND d.record_id=t.id AND d.confirmed AND d.domain=?)", input.domain);
      if (input.context) add("EXISTS(SELECT 1 FROM lp2.context_record_links c WHERE c.owner_id=t.owner_id AND c.record_id=t.id AND c.context_id=?)", input.context);
      if (family === "task") { if (input.undated === true) where.push("t.intended_on IS NULL"); else { if (input.undated === false) where.push("t.intended_on IS NOT NULL"); if (input.from) add("t.intended_on>=?::date", input.from); if (input.to) add("t.intended_on<=?::date", input.to); } }
      const total = Number((await tx.query<{ count: string }>(`SELECT count(*) FROM lp2.${family}s t JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")}`, values)).rows[0].count);
      if (after) add("t.id>?::uuid", after); values.push(input.limit + 1);
      const rows = (await tx.query<TaskRow | RoutineRow>(`SELECT ${family === "task" ? taskColumns : routineColumns} FROM lp2.${family}s t JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")} ORDER BY t.id LIMIT $${values.length}`, values)).rows;
      return { items: rows.slice(0, input.limit), total_count: total, has_more: rows.length > input.limit, next_cursor: rows.length > input.limit ? encodePlanningCursor(fingerprint, rows[input.limit - 1].id) : null };
    });
  }
  listTasks(owner: string, raw: unknown = {}) { return this.list(owner, raw, "task"); }
  listRoutines(owner: string, raw: unknown = {}) { return this.list(owner, raw, "routine"); }
}
