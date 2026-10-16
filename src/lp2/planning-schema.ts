import { z } from "zod";
import { contextKinds, contextTargetTypes, planningNote } from "../contracts/lp2-planning";
import { canonicalTimezone, checkLocalDate, maximumDurationMinutes, maximumInstant, minimumInstant } from "./time";
import { fail } from "./kernel";

export const planningDetailTypes = { contexts: "context", routines: "routine", tasks: "task" } as const;
const detail = (name: string, columns: string) => `CREATE TABLE IF NOT EXISTS lp2.${name}(owner_id text NOT NULL,id uuid NOT NULL,${columns},PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);`;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const title = "text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title))";
export const planningSchemaSql = `
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='lp2_records_typed_unique' AND conrelid='lp2.records'::regclass) THEN ALTER TABLE lp2.records ADD CONSTRAINT lp2_records_typed_unique UNIQUE(owner_id,id,record_type); END IF; END $$;
${detail("contexts", `name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),context_kind text NOT NULL CHECK(context_kind IN (${contextKinds.map(k => `'${k}'`).join(",")})),note text NOT NULL DEFAULT '' CHECK(length(note)<=10000)`)}
${detail("routines", `title ${title},note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),state text NOT NULL CHECK(state IN ('running','paused')),rule_kind text NOT NULL CHECK(rule_kind IN ('weekly','after_completion')),timezone text NOT NULL,interval_days integer CHECK(interval_days BETWEEN 1 AND 3660),anchor_on date NOT NULL,resume_from date,paused_on date,CHECK((rule_kind='weekly' AND interval_days IS NULL) OR (rule_kind='after_completion' AND interval_days IS NOT NULL)),CHECK((state='paused')=(paused_on IS NOT NULL))`)}
CREATE TABLE IF NOT EXISTS lp2.routine_weekdays(owner_id text NOT NULL,routine_id uuid NOT NULL,weekday smallint NOT NULL CHECK(weekday BETWEEN 0 AND 6),PRIMARY KEY(owner_id,routine_id,weekday),${fk("routine_id", "routines")});
${detail("tasks", `title ${title},note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),state text NOT NULL CHECK(state IN ('todo','completed','skipped')),intended_on date,estimated_minutes integer CHECK(estimated_minutes BETWEEN 1 AND ${maximumDurationMinutes}),completed_on date,skipped_on date,routine_id uuid,occurrence_on date,${fk("routine_id", "routines")},UNIQUE(owner_id,routine_id,occurrence_on),CHECK((routine_id IS NULL)=(occurrence_on IS NULL)),CHECK((state='todo' AND completed_on IS NULL AND skipped_on IS NULL) OR (state='completed' AND completed_on IS NOT NULL AND skipped_on IS NULL) OR (state='skipped' AND completed_on IS NULL AND skipped_on IS NOT NULL))`)}
CREATE TABLE IF NOT EXISTS lp2.task_deadlines(owner_id text NOT NULL,task_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('date','instant','unknown')),due_on date,due_at timestamptz,timezone text,PRIMARY KEY(owner_id,task_id),${fk("task_id", "tasks")},CHECK((kind='date' AND due_on IS NOT NULL AND due_at IS NULL AND timezone IS NULL) OR (kind='instant' AND due_on IS NULL AND due_at IS NOT NULL AND timezone IS NOT NULL AND extract(epoch FROM due_at)%60=0) OR (kind='unknown' AND due_on IS NULL AND due_at IS NULL AND timezone IS NULL)));
CREATE TABLE IF NOT EXISTS lp2.task_activity_links(owner_id text NOT NULL,task_id uuid NOT NULL,activity_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id,activity_id),${fk("task_id", "tasks")},${fk("activity_id", "activities")});
CREATE TABLE IF NOT EXISTS lp2.task_schedule_links(owner_id text NOT NULL,task_id uuid NOT NULL,schedule_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id,schedule_id),${fk("task_id", "tasks")},${fk("schedule_id", "schedules")});
CREATE TABLE IF NOT EXISTS lp2.task_dependencies(owner_id text NOT NULL,task_id uuid NOT NULL,prerequisite_id uuid NOT NULL,waived boolean NOT NULL DEFAULT false,waiver_note text CHECK(length(waiver_note)<=10000),PRIMARY KEY(owner_id,task_id,prerequisite_id),${fk("task_id", "tasks")},${fk("prerequisite_id", "tasks")},CHECK(task_id<>prerequisite_id),CHECK(NOT waived OR (waiver_note IS NOT NULL AND length(btrim(waiver_note))>0)));
CREATE TABLE IF NOT EXISTS lp2.context_record_links(owner_id text NOT NULL,context_id uuid NOT NULL,record_id uuid NOT NULL,record_type text NOT NULL CHECK(record_type IN (${contextTargetTypes.map(k => `'${k}'`).join(",")})),PRIMARY KEY(owner_id,context_id,record_id),${fk("context_id", "contexts")},FOREIGN KEY(owner_id,record_id,record_type) REFERENCES lp2.records(owner_id,id,record_type) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS lp2_tasks_routine_idx ON lp2.tasks(owner_id,routine_id,state);
CREATE INDEX IF NOT EXISTS lp2_context_record_target_idx ON lp2.context_record_links(owner_id,record_id,context_id);
CREATE INDEX IF NOT EXISTS lp2_task_prerequisite_idx ON lp2.task_dependencies(owner_id,prerequisite_id);
CREATE OR REPLACE FUNCTION lp2.check_planning_pending(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF target IS NOT NULL AND (SELECT count(*) FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=scope AND t.routine_id=target AND t.state='todo' AND r.status='active')>1 THEN
 RAISE EXCEPTION 'LP2 routine has multiple pending tasks' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_planning_weekdays(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.routines r WHERE r.owner_id=scope AND r.id=target AND (r.rule_kind='weekly')<>EXISTS(SELECT 1 FROM lp2.routine_weekdays w WHERE w.owner_id=scope AND w.routine_id=target)) THEN
 RAISE EXCEPTION 'LP2 routine weekday shape invalid' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_planning_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; bad boolean; BEGIN
 IF TG_TABLE_NAME='records' THEN
  IF TG_OP<>'DELETE' AND NEW.record_type='task' THEN SELECT routine_id INTO target FROM lp2.tasks WHERE owner_id=NEW.owner_id AND id=NEW.id; PERFORM lp2.check_planning_pending(NEW.owner_id,target); END IF;
  IF TG_OP<>'INSERT' AND OLD.record_type='task' THEN SELECT routine_id INTO target FROM lp2.tasks WHERE owner_id=OLD.owner_id AND id=OLD.id; PERFORM lp2.check_planning_pending(OLD.owner_id,target); END IF;
 ELSIF TG_TABLE_NAME='tasks' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_planning_pending(NEW.owner_id,NEW.routine_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_planning_pending(OLD.owner_id,OLD.routine_id); END IF;
 ELSIF TG_TABLE_NAME='routines' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_planning_weekdays(NEW.owner_id,NEW.id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_planning_weekdays(OLD.owner_id,OLD.id); END IF;
 ELSIF TG_TABLE_NAME='routine_weekdays' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_planning_weekdays(NEW.owner_id,NEW.routine_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_planning_weekdays(OLD.owner_id,OLD.routine_id); END IF;
 ELSIF TG_TABLE_NAME='task_dependencies' AND TG_OP<>'DELETE' THEN
  WITH RECURSIVE walk(node) AS (SELECT NEW.prerequisite_id UNION SELECT d.prerequisite_id FROM walk w JOIN lp2.task_dependencies d ON d.owner_id=NEW.owner_id AND d.task_id=w.node)
  SELECT EXISTS(SELECT 1 FROM walk WHERE node=NEW.task_id) INTO bad;
  IF bad THEN RAISE EXCEPTION 'LP2 task dependency cycle' USING ERRCODE='23514'; END IF;
 END IF; RETURN NULL;
END $$;
${["routines", "routine_weekdays", "tasks", "records", "task_dependencies"].map(table => `DROP TRIGGER IF EXISTS planning_rules ON lp2.${table}; CREATE CONSTRAINT TRIGGER planning_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_planning_rules();`).join("\n")}
`;
const id = z.uuid();
const owner_id = z.string().min(1);
const base = { owner_id, id };
const planningDate = z.string().refine(value => { try { checkLocalDate(value); return true; } catch { return false; } });
const planningZone = z.string().refine(value => { try { canonicalTimezone(value); return true; } catch { return false; } });
const label = z.string().refine(value => value.trim() === value && [...value].length > 0 && [...value].length <= 500 && !value.includes("\0"));
const date = planningDate.nullable();
export const planningRecoveryRows = {
  contexts: z.object({ ...base, name: label, context_kind: z.enum(contextKinds), note: planningNote }).strict(),
  routines: z.object({ ...base, title: label, note: planningNote, state: z.enum(["running", "paused"]), rule_kind: z.enum(["weekly", "after_completion"]), timezone: planningZone, interval_days: z.number().int().min(1).max(3660).nullable(), anchor_on: planningDate, resume_from: date, paused_on: date }).strict().refine(row => (row.rule_kind === "weekly") === (row.interval_days === null) && (row.state === "paused") === (row.paused_on !== null)),
  routine_weekdays: z.object({ owner_id, routine_id: id, weekday: z.number().int().min(0).max(6) }).strict(),
  tasks: z.object({ ...base, title: label, note: planningNote, state: z.enum(["todo", "completed", "skipped"]), intended_on: date, estimated_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable(), completed_on: date, skipped_on: date, routine_id: id.nullable(), occurrence_on: date }).strict().refine(row => (row.routine_id === null) === (row.occurrence_on === null) && (row.state === "todo" ? row.completed_on === null && row.skipped_on === null : row.state === "completed" ? row.completed_on !== null && row.skipped_on === null : row.completed_on === null && row.skipped_on !== null)),
  task_deadlines: z.object({ owner_id, task_id: id, kind: z.enum(["date", "instant", "unknown"]), due_on: date, due_at: z.string().datetime({ offset: true }).nullable(), timezone: planningZone.nullable() }).strict().refine(row => row.kind === "date" ? row.due_on !== null && row.due_at === null && row.timezone === null : row.kind === "unknown" ? row.due_on === null && row.due_at === null && row.timezone === null : row.due_on === null && row.due_at !== null && row.timezone !== null && Date.parse(row.due_at) % 60000 === 0 && Date.parse(row.due_at) >= minimumInstant * 60000 && Date.parse(row.due_at) <= maximumInstant * 60000),
  task_dependencies: z.object({ owner_id, task_id: id, prerequisite_id: id, waived: z.boolean(), waiver_note: planningNote.nullable() }).strict().refine(row => row.task_id !== row.prerequisite_id && (!row.waived || !!row.waiver_note?.trim())),
  task_activity_links: z.object({ owner_id, task_id: id, activity_id: id }).strict(),
  task_schedule_links: z.object({ owner_id, task_id: id, schedule_id: id }).strict(),
  context_record_links: z.object({ owner_id, context_id: id, record_id: id, record_type: z.enum(contextTargetTypes) }).strict(),
};
export const planningRecoveryTables = ["contexts", "routines", "routine_weekdays", "tasks", "task_deadlines", "task_dependencies", "task_activity_links", "task_schedule_links", "context_record_links"] as const;
/** Cross-row checks supplement typed FKs and each row schema; never infer or repair missing facts. */
export function validatePlanningRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "復元データのタスク・繰返し・文脈の型・状態・関係を確認してください。", 422);
  const rows = Object.fromEntries(planningRecoveryTables.map(table => [table, (tables[table] ?? []).map(row => { const parsed = planningRecoveryRows[table].safeParse(row); if (!parsed.success) return invalid(); return parsed.data; })])) as { [K in keyof typeof planningRecoveryRows]: z.infer<typeof planningRecoveryRows[K]>[] };
  const primaryKeys: Record<typeof planningRecoveryTables[number], string[]> = { contexts: ["owner_id", "id"], routines: ["owner_id", "id"], routine_weekdays: ["owner_id", "routine_id", "weekday"], tasks: ["owner_id", "id"], task_deadlines: ["owner_id", "task_id"], task_dependencies: ["owner_id", "task_id", "prerequisite_id"], task_activity_links: ["owner_id", "task_id", "activity_id"], task_schedule_links: ["owner_id", "task_id", "schedule_id"], context_record_links: ["owner_id", "context_id", "record_id"] };
  for (const table of planningRecoveryTables) {
    const seen = new Set<string>();
    for (const row of rows[table]) { const value = row as Record<string, unknown>, key = JSON.stringify(primaryKeys[table].map(column => value[column])); if (seen.has(key)) invalid(); seen.add(key); }
  }
  const records = new Map((tables.records ?? []).map(row => { const r = row as { id: string; record_type: string; status: string }; return [r.id, r]; }));
  const typed = (key: string, type: string) => { if (records.get(key)?.record_type !== type) invalid(); };
  for (const [table, type] of Object.entries(planningDetailTypes)) for (const row of rows[table as keyof typeof planningDetailTypes]) { typed(row.id, type); if (!["active", "cancelled"].includes(records.get(row.id)?.status ?? "")) invalid(); }
  const pending = new Set<string>(), occurrences = new Set<string>();
  for (const task of rows.tasks) if (task.routine_id) { typed(task.routine_id, "routine"); const occurrence = `${task.routine_id}/${task.occurrence_on}`; const isPending = task.state === "todo" && records.get(task.id)?.status === "active"; if (occurrences.has(occurrence) || (isPending && pending.has(task.routine_id))) invalid(); occurrences.add(occurrence); if (isPending) pending.add(task.routine_id); }
  for (const routine of rows.routines) { const weekdays = rows.routine_weekdays.filter(row => row.routine_id === routine.id); if ((routine.rule_kind === "weekly") !== (weekdays.length > 0)) invalid(); }
  for (const row of rows.routine_weekdays) typed(row.routine_id, "routine");
  for (const row of rows.task_deadlines) typed(row.task_id, "task");
  for (const row of rows.task_activity_links) { typed(row.task_id, "task"); typed(row.activity_id, "activity"); }
  for (const row of rows.task_schedule_links) { typed(row.task_id, "task"); typed(row.schedule_id, "schedule"); }
  for (const row of rows.context_record_links) { typed(row.context_id, "context"); typed(row.record_id, row.record_type); }
  const edges = new Map<string, string[]>();
  for (const edge of rows.task_dependencies) { typed(edge.task_id, "task"); typed(edge.prerequisite_id, "task"); edges.set(edge.task_id, [...(edges.get(edge.task_id) ?? []), edge.prerequisite_id]); }
  const color = new Map<string, 1 | 2>();
  for (const first of edges.keys()) {
    const stack = [{ node: first, exit: false }];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.exit) { color.set(current.node, 2); continue; }
      if (color.get(current.node) === 1) invalid();
      if (color.get(current.node) === 2) continue;
      color.set(current.node, 1); stack.push({ node: current.node, exit: true });
      for (const next of edges.get(current.node) ?? []) stack.push({ node: next, exit: false });
    }
  }
}
