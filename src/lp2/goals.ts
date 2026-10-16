import { z } from "zod";
import { cancelGoalProgressInput, correctGoalInput, correctGoalMilestoneInput, correctGoalProgressInput, createGoalInput, createGoalMilestoneInput, createGoalProgressInput, goalActionInput, goalListInput, goalMilestoneActionInput, goalMilestoneListInput, goalProgressListInput, goalTasksListInput, setGoalMilestoneStateInput, setGoalStateInput, setGoalTasksInput, type GoalDetailDto, type GoalDto, type GoalMilestoneDto, type GoalProgressDto } from "../contracts/lp2-goals";
import type { PlanningPage, PlanningRecordDto } from "../contracts/lp2-planning";
import { confirmedDomains, replaceConfirmedDomains } from "./fields";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { bumpPlanning, decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint, planningRecord, planningRef } from "./contexts";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

export const advancedColumns = (alias: string, type: string) => `${alias}.id,'${type}' AS type,r.revision,r.status,r.certainty,r.source_item_id`;
const goalColumns = `${advancedColumns("t", "goal")},t.title,t.note,t.goal_kind,t.state,to_char(t.achieved_on,'YYYY-MM-DD') AS achieved_on,to_char(t.target_on,'YYYY-MM-DD') AS target_on,t.measure_unit,t.target_quantity::float8 AS target_quantity,${confirmedDomains("t")} AS domains`;
const progressColumns = `${advancedColumns("t", "goal_progress")},t.goal_id,to_char(t.recorded_on,'YYYY-MM-DD') AS recorded_on,t.value::float8 AS value,t.unit,t.note`;
const milestoneColumns = `${advancedColumns("t", "goal_milestone")},t.goal_id,t.title,t.note,to_char(t.target_on,'YYYY-MM-DD') AS target_on,t.state,to_char(t.reached_on,'YYYY-MM-DD') AS reached_on`;

/** Only caller-owned static SQL identifiers enter here; values and cursors stay bound. */
export async function advancedUuidPage<T extends object>(tx: SqlConnection, owner: string, options: { family: string; from: string; columns: string; where: string[]; values: unknown[]; conditions: object; cursor?: string; limit: number; idColumn?: string }): Promise<PlanningPage<T>> {
  const values = [...options.values], where = [...options.where], id = options.idColumn ?? "t.id";
  const fingerprint = planningQueryFingerprint({ owner, family: options.family, ...options.conditions }), after = decodePlanningCursor(options.cursor, fingerprint);
  const count = Number((await tx.query<{ count: string }>(`SELECT count(*) ${options.from} WHERE ${where.join(" AND ")}`, values)).rows[0].count);
  if (after) { values.push(after); where.push(`${id}>$${values.length}::uuid`); }
  values.push(options.limit + 1);
  const rows = (await tx.query<T & { id: string }>(`SELECT ${options.columns} ${options.from} WHERE ${where.join(" AND ")} ORDER BY ${id} LIMIT $${values.length}`, values)).rows;
  return { items: rows.slice(0, options.limit), total_count: count, has_more: rows.length > options.limit, next_cursor: rows.length > options.limit ? encodePlanningCursor(fingerprint, rows[options.limit - 1].id) : null };
}
export function advancedActive(row: PlanningRecordDto) { if (row.status !== "active") fail("planning_conflict", "取消・使用終了済みの記録は変更できません。"); }
const requiredUnit = (goal: GoalDto, unit: string) => { if (goal.measure_unit !== null && goal.measure_unit !== unit) fail("unit_conflict", "目標に設定された単位と一致しません。単位を確認してください。", 422); };
/** Quantities are exact at 6dp; round the percentage to 6dp without binary division artifacts. */
function goalPercentage(value: number, target: number) {
  const numerator = BigInt(Math.round(value * 1_000_000)), denominator = BigInt(Math.round(target * 1_000_000));
  return Number(`${(numerator * 100_000_000n + denominator / 2n) / denominator}e-6`);
}
type GoalFields = z.infer<typeof createGoalInput>;

export class Lp2GoalService {
  constructor(private readonly store: Lp2Store) {}
  private async goal(tx: SqlConnection, owner: string, id: string) {
    const row = (await tx.query<GoalDto>(`SELECT ${goalColumns} FROM lp2.goals t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "目標が見つかりません。", 404); return row;
  }
  private async progress(tx: SqlConnection, owner: string, id: string) {
    const row = (await tx.query<GoalProgressDto>(`SELECT ${progressColumns} FROM lp2.goal_progress t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "進捗が見つかりません。", 404); return row;
  }
  private async milestone(tx: SqlConnection, owner: string, id: string) {
    const row = (await tx.query<GoalMilestoneDto>(`SELECT ${milestoneColumns} FROM lp2.goal_milestones t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "節目が見つかりません。", 404); return row;
  }
  private async writeGoal(tx: SqlConnection, owner: string, id: string, input: GoalFields, existing: boolean) {
    const values = [owner, id, input.title, input.note, input.goal_kind, input.state, input.achieved_on, input.target_on, input.measure_unit, input.target_quantity];
    if (existing) await tx.query("UPDATE lp2.goals SET title=$3,note=$4,goal_kind=$5,state=$6,achieved_on=$7,target_on=$8,measure_unit=$9,target_quantity=$10 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.goals(owner_id,id,title,note,goal_kind,state,achieved_on,target_on,measure_unit,target_quantity) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", values);
    await replaceConfirmedDomains(tx, owner, id, input.domains);
  }
  async createGoal(owner: string, raw: unknown) { const input = parse(createGoalInput, raw); return runCommand(this.store, owner, "goal.create", input, async tx => { const id = await registerRecord(tx, owner, "goal"); await this.writeGoal(tx, owner, id, input, false); return { goal_id: id, refs: [{ type: "goal", id, revision: 1 }] }; }); }
  async correctGoal(owner: string, raw: unknown) { const input = parse(correctGoalInput, raw); return runCommand(this.store, owner, "goal.correct", input, async tx => { const goal = await this.goal(tx, owner, input.goal_id); assertRevisions([planningRef(goal)], input.expected_revisions); advancedActive(goal); await this.writeGoal(tx, owner, goal.id, input, true); return { goal_id: goal.id, refs: [await bumpPlanning(tx, owner, goal)] }; }); }
  async setGoalState(owner: string, raw: unknown) { const input = parse(setGoalStateInput, raw); return runCommand(this.store, owner, "goal.set_state", input, async tx => { const goal = await this.goal(tx, owner, input.goal_id); assertRevisions([planningRef(goal)], input.expected_revisions); advancedActive(goal); await tx.query("UPDATE lp2.goals SET state=$3,achieved_on=$4 WHERE owner_id=$1 AND id=$2", [owner, goal.id, input.state, input.achieved_on]); return { goal_id: goal.id, refs: [await bumpPlanning(tx, owner, goal)] }; }); }
  async retireGoal(owner: string, raw: unknown) { const input = parse(goalActionInput, raw); return runCommand(this.store, owner, "goal.retire", input, async tx => { const goal = await this.goal(tx, owner, input.goal_id); assertRevisions([planningRef(goal)], input.expected_revisions); advancedActive(goal); await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, goal.id]); return { goal_id: goal.id, refs: [await bumpPlanning(tx, owner, goal)] }; }); }
  async setGoalTasks(owner: string, raw: unknown) {
    const input = parse(setGoalTasksInput, raw);
    return runCommand(this.store, owner, "goal.set_tasks", input, async tx => {
      const goal = await this.goal(tx, owner, input.goal_id); advancedActive(goal);
      if (new Set(input.tasks.map(ref => ref.id)).size !== input.tasks.length) fail("invalid_input", "タスクが重複しています。", 422);
      const previous = (await tx.query<{ task_id: string }>("SELECT task_id FROM lp2.goal_task_links WHERE owner_id=$1 AND goal_id=$2", [owner, goal.id])).rows;
      const refs: RecordRef[] = [planningRef(goal)], requested = new Map(input.tasks.map(ref => [ref.id, ref]));
      for (const id of new Set([...previous.map(row => row.task_id), ...requested.keys()])) {
        const target = await planningRecord(tx, owner, id, "task"), ref = requested.get(id);
        if (ref) { assertRevisions([planningRef(target)], [ref]); if (target.status !== "active" && !previous.some(row => row.task_id === id)) fail("planning_conflict", "取消済みタスクを新しく関連付けられません。"); }
        refs.push(planningRef(target));
      }
      assertRevisions(refs, input.expected_revisions);
      await tx.query("DELETE FROM lp2.goal_task_links WHERE owner_id=$1 AND goal_id=$2", [owner, goal.id]);
      for (const ref of input.tasks) await tx.query("INSERT INTO lp2.goal_task_links(owner_id,goal_id,task_id) VALUES($1,$2,$3)", [owner, goal.id, ref.id]);
      return { goal_id: goal.id, refs: [await bumpPlanning(tx, owner, goal)] };
    });
  }
  async createGoalProgress(owner: string, raw: unknown) {
    const input = parse(createGoalProgressInput, raw);
    return runCommand(this.store, owner, "goal.progress.create", input, async tx => { const goal = await this.goal(tx, owner, input.goal_id); assertRevisions([planningRef(goal)], input.expected_revisions); advancedActive(goal); requiredUnit(goal, input.unit); const id = await registerRecord(tx, owner, "goal_progress"); await tx.query("INSERT INTO lp2.goal_progress(owner_id,id,goal_id,recorded_on,value,unit,note) VALUES($1,$2,$3,$4,$5,$6,$7)", [owner, id, goal.id, input.recorded_on, input.value, input.unit, input.note]); return { goal_id: goal.id, progress_id: id, refs: [await bumpPlanning(tx, owner, goal), { type: "goal_progress", id, revision: 1 }] }; });
  }
  async correctGoalProgress(owner: string, raw: unknown) {
    const input = parse(correctGoalProgressInput, raw);
    return runCommand(this.store, owner, "goal.progress.correct", input, async tx => { const progress = await this.progress(tx, owner, input.progress_id), goal = await this.goal(tx, owner, progress.goal_id); assertRevisions([planningRef(goal), planningRef(progress)], input.expected_revisions); advancedActive(progress); if (input.unit !== progress.unit) requiredUnit(goal, input.unit); await tx.query("UPDATE lp2.goal_progress SET recorded_on=$3,value=$4,unit=$5,note=$6 WHERE owner_id=$1 AND id=$2", [owner, progress.id, input.recorded_on, input.value, input.unit, input.note]); return { goal_id: goal.id, progress_id: progress.id, refs: [await bumpPlanning(tx, owner, goal), await bumpPlanning(tx, owner, progress)] }; });
  }
  async cancelGoalProgress(owner: string, raw: unknown) {
    const input = parse(cancelGoalProgressInput, raw);
    return runCommand(this.store, owner, "goal.progress.cancel", input, async tx => { const progress = await this.progress(tx, owner, input.progress_id), goal = await this.goal(tx, owner, progress.goal_id); assertRevisions([planningRef(goal), planningRef(progress)], input.expected_revisions); advancedActive(progress); await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, progress.id]); return { goal_id: goal.id, progress_id: progress.id, refs: [await bumpPlanning(tx, owner, goal), await bumpPlanning(tx, owner, progress)] }; });
  }
  async createGoalMilestone(owner: string, raw: unknown) { const input = parse(createGoalMilestoneInput, raw); return runCommand(this.store, owner, "goal.milestone.create", input, async tx => { const goal = await this.goal(tx, owner, input.goal_id); assertRevisions([planningRef(goal)], input.expected_revisions); advancedActive(goal); const id = await registerRecord(tx, owner, "goal_milestone"); await tx.query("INSERT INTO lp2.goal_milestones(owner_id,id,goal_id,title,note,target_on,state,reached_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [owner, id, goal.id, input.title, input.note, input.target_on, input.state, input.reached_on]); return { goal_id: goal.id, milestone_id: id, refs: [await bumpPlanning(tx, owner, goal), { type: "goal_milestone", id, revision: 1 }] }; }); }
  async correctGoalMilestone(owner: string, raw: unknown) { const input = parse(correctGoalMilestoneInput, raw); return runCommand(this.store, owner, "goal.milestone.correct", input, async tx => { const child = await this.milestone(tx, owner, input.milestone_id), goal = await this.goal(tx, owner, child.goal_id); assertRevisions([planningRef(goal), planningRef(child)], input.expected_revisions); advancedActive(child); await tx.query("UPDATE lp2.goal_milestones SET title=$3,note=$4,target_on=$5,state=$6,reached_on=$7 WHERE owner_id=$1 AND id=$2", [owner, child.id, input.title, input.note, input.target_on, input.state, input.reached_on]); return { goal_id: goal.id, milestone_id: child.id, refs: [await bumpPlanning(tx, owner, goal), await bumpPlanning(tx, owner, child)] }; }); }
  async setGoalMilestoneState(owner: string, raw: unknown) { const input = parse(setGoalMilestoneStateInput, raw); return runCommand(this.store, owner, "goal.milestone.set_state", input, async tx => { const child = await this.milestone(tx, owner, input.milestone_id), goal = await this.goal(tx, owner, child.goal_id); assertRevisions([planningRef(goal), planningRef(child)], input.expected_revisions); advancedActive(child); await tx.query("UPDATE lp2.goal_milestones SET state=$3,reached_on=$4 WHERE owner_id=$1 AND id=$2", [owner, child.id, input.state, input.reached_on]); return { goal_id: goal.id, milestone_id: child.id, refs: [await bumpPlanning(tx, owner, goal), await bumpPlanning(tx, owner, child)] }; }); }
  async cancelGoalMilestone(owner: string, raw: unknown) { const input = parse(goalMilestoneActionInput, raw); return runCommand(this.store, owner, "goal.milestone.cancel", input, async tx => { const child = await this.milestone(tx, owner, input.milestone_id), goal = await this.goal(tx, owner, child.goal_id); assertRevisions([planningRef(goal), planningRef(child)], input.expected_revisions); advancedActive(child); await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, child.id]); return { goal_id: goal.id, milestone_id: child.id, refs: [await bumpPlanning(tx, owner, goal), await bumpPlanning(tx, owner, child)] }; }); }
  async getGoalProgress(owner: string, rawId: string) { const id = parse(uuid, rawId); return this.store.read(owner, async tx => { const progress = await this.progress(tx, owner, id), goal = await this.goal(tx, owner, progress.goal_id); return { progress, goal, refs: [planningRef(goal), planningRef(progress)] }; }); }
  async getGoalMilestone(owner: string, rawId: string) { const id = parse(uuid, rawId); return this.store.read(owner, async tx => { const milestone = await this.milestone(tx, owner, id), goal = await this.goal(tx, owner, milestone.goal_id); return { milestone, goal, refs: [planningRef(goal), planningRef(milestone)] }; }); }
  private async progressPage(tx: SqlConnection, owner: string, input: z.infer<typeof goalProgressListInput>) {
    await this.goal(tx, owner, input.goal_id);
    const values: unknown[] = [owner, input.goal_id], where = ["t.owner_id=$1", "t.goal_id=$2"], add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace("?", `$${values.length}`)); };
    if (input.status !== "all") add("r.status=?", input.status); if (input.from) add("t.recorded_on>=?::date", input.from); if (input.to) add("t.recorded_on<=?::date", input.to); if (input.unit) add("t.unit=?", input.unit);
    return advancedUuidPage<GoalProgressDto>(tx, owner, { family: "goal_progress", from: "FROM lp2.goal_progress t JOIN lp2.records r USING(owner_id,id)", columns: progressColumns, where, values, conditions: { goal_id: input.goal_id, status: input.status, from: input.from ?? null, to: input.to ?? null, unit: input.unit ?? null }, cursor: input.cursor, limit: input.limit });
  }
  async listGoalProgress(owner: string, raw: unknown) { const input = parse(goalProgressListInput, raw); return this.store.read(owner, tx => this.progressPage(tx, owner, input)); }
  private async milestonePage(tx: SqlConnection, owner: string, input: z.infer<typeof goalMilestoneListInput>) {
    await this.goal(tx, owner, input.goal_id); const values: unknown[] = [owner, input.goal_id], where = ["t.owner_id=$1", "t.goal_id=$2"];
    if (input.status !== "all") { values.push(input.status); where.push(`r.status=$${values.length}`); } if (input.state) { values.push(input.state); where.push(`t.state=$${values.length}`); }
    return advancedUuidPage<GoalMilestoneDto>(tx, owner, { family: "goal_milestone", from: "FROM lp2.goal_milestones t JOIN lp2.records r USING(owner_id,id)", columns: milestoneColumns, where, values, conditions: { goal_id: input.goal_id, status: input.status, state: input.state ?? null }, cursor: input.cursor, limit: input.limit });
  }
  async listGoalMilestones(owner: string, raw: unknown) { const input = parse(goalMilestoneListInput, raw); return this.store.read(owner, tx => this.milestonePage(tx, owner, input)); }
  private async taskPage(tx: SqlConnection, owner: string, input: z.infer<typeof goalTasksListInput>) {
    await this.goal(tx, owner, input.goal_id); const values: unknown[] = [owner, input.goal_id], where = ["l.owner_id=$1", "l.goal_id=$2"];
    if (input.status !== "all") { values.push(input.status); where.push(`r.status=$${values.length}`); }
    return advancedUuidPage<PlanningRecordDto & { title: string; state: string }>(tx, owner, { family: "goal_tasks", from: "FROM lp2.goal_task_links l JOIN lp2.tasks t ON t.owner_id=l.owner_id AND t.id=l.task_id JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id", columns: `${advancedColumns("t", "task")},t.title,t.state`, where, values, conditions: { goal_id: input.goal_id, status: input.status }, cursor: input.cursor, limit: input.limit });
  }
  async listGoalTasks(owner: string, raw: unknown) { const input = parse(goalTasksListInput, raw); return this.store.read(owner, tx => this.taskPage(tx, owner, input)); }
  async getGoal(owner: string, rawId: string): Promise<GoalDetailDto> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const goal = await this.goal(tx, owner, id);
      const linkedTasks = (await tx.query<RecordRef>("SELECT 'task' AS type,r.id,r.revision FROM lp2.goal_task_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.task_id WHERE l.owner_id=$1 AND l.goal_id=$2 ORDER BY r.id", [owner, id])).rows;
      const latest = goal.measure_unit === null ? null : (await tx.query<GoalProgressDto>(`SELECT ${progressColumns} FROM lp2.goal_progress t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.goal_id=$2 AND t.unit=$3 AND r.status='active' AND r.certainty='user_confirmed' ORDER BY t.recorded_on DESC,r.created_at DESC,t.id DESC LIMIT 1`, [owner, id, goal.measure_unit])).rows[0] ?? null;
      return { goal, progress: await this.progressPage(tx, owner, parse(goalProgressListInput, { goal_id: id })), milestones: await this.milestonePage(tx, owner, parse(goalMilestoneListInput, { goal_id: id })), tasks: await this.taskPage(tx, owner, parse(goalTasksListInput, { goal_id: id, status: "all" })), task_link_refs: [planningRef(goal), ...linkedTasks], comparison: { unit: goal.measure_unit, target_quantity: goal.target_quantity, latest, percentage: goal.goal_kind === "achievement" && latest && goal.target_quantity !== null ? goalPercentage(latest.value, goal.target_quantity) : null }, refs: [planningRef(goal)] };
    });
  }
  async listGoals(owner: string, raw: unknown = {}) {
    const input = parse(goalListInput, raw);
    return this.store.read(owner, async tx => { const values: unknown[] = [owner], where = ["t.owner_id=$1"], add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace("?", `$${values.length}`)); }; if (input.status !== "all") add("r.status=?", input.status); if (input.state) add("t.state=?", input.state); if (input.goal_kind) add("t.goal_kind=?", input.goal_kind); if (input.domain) add("EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=t.owner_id AND d.record_id=t.id AND d.confirmed AND d.domain=?)", input.domain); return advancedUuidPage<GoalDto>(tx, owner, { family: "goal", from: "FROM lp2.goals t JOIN lp2.records r USING(owner_id,id)", columns: goalColumns, where, values, conditions: { status: input.status, state: input.state ?? null, goal_kind: input.goal_kind ?? null, domain: input.domain ?? null }, cursor: input.cursor, limit: input.limit }); });
  }
}
