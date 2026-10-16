import { z } from "zod";
import { goalKinds, goalQuantity, goalStates, validGoalShape, validMilestoneShape } from "../contracts/lp2-goals";
import { procedureStates, validProcedureShape, validStepShape } from "../contracts/lp2-procedures";
import { planningNote } from "../contracts/lp2-planning";
import { canonicalTimezone, checkLocalDate, maximumInstant, maximumLocalDate, minimumInstant, minimumLocalDate, zoneNamePattern } from "./time";
import { fail } from "./kernel";

export const advancedPlanningDetailTypes = { goals: "goal", goal_progress: "goal_progress", goal_milestones: "goal_milestone", procedures: "procedure", procedure_steps: "procedure_step" } as const;
const detail = (name: string, columns: string) => `CREATE TABLE IF NOT EXISTS lp2.${name}(owner_id text NOT NULL,id uuid NOT NULL,${columns},PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);`;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const titleSql = "text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title))";
const noteSql = "text NOT NULL CHECK(length(note)<=10000)";
const dateSql = (column: string) => `${column} date CHECK(${column} BETWEEN '${minimumLocalDate}' AND '${maximumLocalDate}')`;
const unitSql = (column: string) => `${column} text CHECK(length(${column}) BETWEEN 1 AND 40 AND ${column}=btrim(${column}))`;
const quantitySql = (column: string, positive = false) => `${column} numeric CHECK(${column}${positive ? ">" : ">="}0 AND ${column}<=1000000000 AND ${column}=round(${column},6))`;
export const advancedPlanningSchemaSql = `
${detail("goals", `title ${titleSql},note ${noteSql},goal_kind text NOT NULL CHECK(goal_kind IN ('achievement','maintenance','protection')),state text NOT NULL CHECK(state IN ('active','paused','achieved')),${dateSql("achieved_on")},${dateSql("target_on")},${unitSql("measure_unit")},${quantitySql("target_quantity", true)},CHECK(state='achieved' OR achieved_on IS NULL),CHECK(target_quantity IS NULL OR measure_unit IS NOT NULL)`)}
${detail("goal_progress", `goal_id uuid NOT NULL,${dateSql("recorded_on")} NOT NULL,${quantitySql("value")} NOT NULL,${unitSql("unit")} NOT NULL,note ${noteSql},${fk("goal_id", "goals")}`)}
${detail("goal_milestones", `goal_id uuid NOT NULL,title ${titleSql},note ${noteSql},${dateSql("target_on")},state text NOT NULL CHECK(state IN ('open','reached')),${dateSql("reached_on")},CHECK(state='reached' OR reached_on IS NULL),${fk("goal_id", "goals")}`)}
CREATE TABLE IF NOT EXISTS lp2.goal_task_links(owner_id text NOT NULL,goal_id uuid NOT NULL,task_id uuid NOT NULL,PRIMARY KEY(owner_id,goal_id,task_id),${fk("goal_id", "goals")},${fk("task_id", "tasks")});
${detail("procedures", `title ${titleSql},note ${noteSql},reference text CHECK(length(reference) BETWEEN 1 AND 200 AND reference=btrim(reference)),state text NOT NULL CHECK(state IN ('preparing','submitted','waiting','completed')),${dateSql("submitted_on")},${dateSql("completed_on")},CHECK(state='completed' OR completed_on IS NULL),CHECK(submitted_on IS NULL OR completed_on IS NULL OR submitted_on<=completed_on)`)}
${detail("procedure_steps", `procedure_id uuid NOT NULL,title ${titleSql},note ${noteSql},position integer NOT NULL CHECK(position BETWEEN 0 AND 1000000),state text NOT NULL CHECK(state IN ('pending','done')),${dateSql("done_on")},task_id uuid,CHECK(state='done' OR done_on IS NULL),${fk("procedure_id", "procedures")},${fk("task_id", "tasks")}`)}
CREATE TABLE IF NOT EXISTS lp2.procedure_deadlines(owner_id text NOT NULL,procedure_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('date','instant','unknown')),${dateSql("due_on")},due_at timestamptz CHECK(extract(epoch FROM due_at)%60=0 AND due_at>=timestamptz '${new Date(minimumInstant * 60000).toISOString()}' AND due_at<=timestamptz '${new Date(maximumInstant * 60000).toISOString()}'),timezone text CHECK(timezone ~ '${zoneNamePattern}'),PRIMARY KEY(owner_id,procedure_id),${fk("procedure_id", "procedures")},CHECK((kind='date' AND due_on IS NOT NULL AND due_at IS NULL AND timezone IS NULL) OR (kind='instant' AND due_on IS NULL AND due_at IS NOT NULL AND timezone IS NOT NULL) OR (kind='unknown' AND due_on IS NULL AND due_at IS NULL AND timezone IS NULL)));
CREATE INDEX IF NOT EXISTS lp2_goal_progress_parent_idx ON lp2.goal_progress(owner_id,goal_id,id);
CREATE INDEX IF NOT EXISTS lp2_goal_progress_latest_idx ON lp2.goal_progress(owner_id,goal_id,unit,recorded_on DESC,id DESC);
CREATE INDEX IF NOT EXISTS lp2_goal_milestone_parent_idx ON lp2.goal_milestones(owner_id,goal_id,id);
CREATE INDEX IF NOT EXISTS lp2_procedure_step_parent_idx ON lp2.procedure_steps(owner_id,procedure_id,position,id);
CREATE INDEX IF NOT EXISTS lp2_goal_task_target_idx ON lp2.goal_task_links(owner_id,task_id);
CREATE INDEX IF NOT EXISTS lp2_procedure_step_task_idx ON lp2.procedure_steps(owner_id,task_id);
CREATE OR REPLACE FUNCTION lp2.check_advanced_parent_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.id IS DISTINCT FROM OLD.id THEN RAISE EXCEPTION 'LP2 advanced child identity is immutable' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME IN ('goal_progress','goal_milestones') THEN
  IF NEW.goal_id IS DISTINCT FROM OLD.goal_id THEN RAISE EXCEPTION 'LP2 advanced child parent is immutable' USING ERRCODE='23514'; END IF;
 ELSIF TG_TABLE_NAME='procedure_steps' THEN
  IF NEW.procedure_id IS DISTINCT FROM OLD.procedure_id THEN RAISE EXCEPTION 'LP2 advanced child parent is immutable' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END $$;
${["goal_progress", "goal_milestones", "procedure_steps"].map(table => `DROP TRIGGER IF EXISTS advanced_parent_membership ON lp2.${table}; CREATE TRIGGER advanced_parent_membership BEFORE UPDATE ON lp2.${table} FOR EACH ROW EXECUTE FUNCTION lp2.check_advanced_parent_membership();`).join("\n")}
`;
const id = z.uuid().transform(value => value.toLowerCase()), owner_id = z.string().min(1), base = { owner_id, id };
const date = z.string().refine(value => { try { checkLocalDate(value); return true; } catch { return false; } });
const zone = z.string().refine(value => { try { canonicalTimezone(value); return true; } catch { return false; } });
const label = z.string().refine(value => value === value.trim() && [...value].length > 0 && [...value].length <= 500 && !value.includes("\0"));
const restoredUnit = z.string().min(1).max(40).refine(value => value === value.trim() && !value.includes("\0"));
export const advancedPlanningRecoveryRows = {
  goals: z.object({ ...base, title: label, note: planningNote, goal_kind: z.enum(goalKinds), state: z.enum(goalStates), achieved_on: date.nullable(), target_on: date.nullable(), measure_unit: restoredUnit.nullable(), target_quantity: goalQuantity.refine(value => value > 0).nullable() }).strict().refine(validGoalShape),
  goal_progress: z.object({ ...base, goal_id: id, recorded_on: date, value: goalQuantity, unit: restoredUnit, note: planningNote }).strict(),
  goal_milestones: z.object({ ...base, goal_id: id, title: label, note: planningNote, target_on: date.nullable(), state: z.enum(["open", "reached"]), reached_on: date.nullable() }).strict().refine(validMilestoneShape),
  goal_task_links: z.object({ owner_id, goal_id: id, task_id: id }).strict(),
  procedures: z.object({ ...base, title: label, note: planningNote, reference: z.string().min(1).max(200).refine(value => value === value.trim() && !value.includes("\0")).nullable(), state: z.enum(procedureStates), submitted_on: date.nullable(), completed_on: date.nullable() }).strict().refine(validProcedureShape),
  procedure_steps: z.object({ ...base, procedure_id: id, title: label, note: planningNote, position: z.number().int().min(0).max(1000000), state: z.enum(["pending", "done"]), done_on: date.nullable(), task_id: id.nullable() }).strict().refine(validStepShape),
  procedure_deadlines: z.object({ owner_id, procedure_id: id, kind: z.enum(["date", "instant", "unknown"]), due_on: date.nullable(), due_at: z.string().datetime({ offset: true }).nullable(), timezone: zone.nullable() }).strict().refine(row => row.kind === "date" ? row.due_on !== null && row.due_at === null && row.timezone === null : row.kind === "unknown" ? row.due_on === null && row.due_at === null && row.timezone === null : row.due_on === null && row.due_at !== null && row.timezone !== null && Date.parse(row.due_at) % 60000 === 0 && Date.parse(row.due_at) >= minimumInstant * 60000 && Date.parse(row.due_at) <= maximumInstant * 60000),
};
export const advancedPlanningRecoveryTables = ["goals", "goal_progress", "goal_milestones", "goal_task_links", "procedures", "procedure_steps", "procedure_deadlines"] as const;
export function validateAdvancedPlanningRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "復元データの目標・手続きの型・状態・関係を確認してください。", 422);
  const rows = Object.fromEntries(advancedPlanningRecoveryTables.map(table => [table, (tables[table] ?? []).map(row => { const result = advancedPlanningRecoveryRows[table].safeParse(row); if (!result.success) return invalid(); return result.data; })])) as { [K in keyof typeof advancedPlanningRecoveryRows]: z.infer<typeof advancedPlanningRecoveryRows[K]>[] };
  const keys = { goals: ["id"], goal_progress: ["id"], goal_milestones: ["id"], goal_task_links: ["goal_id", "task_id"], procedures: ["id"], procedure_steps: ["id"], procedure_deadlines: ["procedure_id"] };
  for (const table of advancedPlanningRecoveryTables) { const seen = new Set<string>(); for (const row of rows[table]) { const record = row as Record<string, unknown>, key = JSON.stringify([record.owner_id, ...keys[table].map(column => record[column])]); if (seen.has(key)) invalid(); seen.add(key); } }
  const records = new Map((tables.records ?? []).map(raw => { const row = raw as { owner_id: string; id: string; record_type: string; status: string }; return [`${row.owner_id}/${row.id.toLowerCase()}`, row]; }));
  const typed = (owner: string, id: string, type: string) => { if (records.get(`${owner}/${id}`)?.record_type !== type) invalid(); };
  for (const [table, type] of Object.entries(advancedPlanningDetailTypes)) for (const row of rows[table as keyof typeof advancedPlanningDetailTypes]) { typed(row.owner_id, row.id, type); if (!["active", "cancelled"].includes(records.get(`${row.owner_id}/${row.id}`)?.status ?? "")) invalid(); }
  for (const row of [...rows.goal_progress, ...rows.goal_milestones, ...rows.goal_task_links]) typed(row.owner_id, row.goal_id, "goal");
  const tasksPerGoal = new Map<string, number>();
  for (const row of rows.goal_task_links) {
    typed(row.owner_id, row.task_id, "task");
    const key = JSON.stringify([row.owner_id, row.goal_id]), count = (tasksPerGoal.get(key) ?? 0) + 1;
    if (count > 200) invalid();
    tasksPerGoal.set(key, count);
  }
  for (const row of [...rows.procedure_steps, ...rows.procedure_deadlines]) typed(row.owner_id, row.procedure_id, "procedure");
  for (const row of rows.procedure_steps) if (row.task_id) typed(row.owner_id, row.task_id, "task");
}
