import { z } from "zod";
import { routineScheduleInput, routineScheduleOccupancies } from "../contracts/lp2-planning";
import { fail } from "./kernel";
import { Lp2ScheduleService } from "./schedule";
import { addDays, dateToMinute, formatZonedMinute, localDateAt, minuteMs, offsetAt } from "./time";
import type { Domain, Lp2Store, SqlConnection } from "./types";

/**
 * #2026-10-27 decisions (.ai/tasks/routine-schedules.md): a weekly Routine may create its occurrences of the next four weeks
 * as real Schedules; correcting, pausing or retiring it cancels only the future unused ones.
 */
export type RoutineScheduleTemplate = z.infer<typeof routineScheduleInput>;
export const routineHorizonDays = 28;

export const routineScheduleSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.routine_schedule_templates(owner_id text NOT NULL,routine_id uuid NOT NULL,start_time time NOT NULL CHECK(date_trunc('minute',start_time)=start_time),
 duration_minutes integer NOT NULL CHECK(duration_minutes BETWEEN 1 AND 1440),occupancy text NOT NULL CHECK(occupancy IN (${routineScheduleOccupancies.map(v => `'${v}'`).join(",")})),
 PRIMARY KEY(owner_id,routine_id),FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.routine_schedules(owner_id text NOT NULL,schedule_id uuid NOT NULL,routine_id uuid NOT NULL,occurrence_on date NOT NULL,auto_cancelled boolean NOT NULL DEFAULT false,
 PRIMARY KEY(owner_id,schedule_id),FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS routine_schedules_occurrence_idx ON lp2.routine_schedules(owner_id,routine_id,occurrence_on);
CREATE OR REPLACE FUNCTION lp2.check_routine_schedules(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 -- A template only on a weekly Routine, and at most one active Schedule per Routine occurrence.
 IF EXISTS(SELECT 1 FROM lp2.routine_schedule_templates t JOIN lp2.routines r ON r.owner_id=t.owner_id AND r.id=t.routine_id WHERE t.owner_id=scope AND t.routine_id=target AND r.rule_kind<>'weekly')
 OR EXISTS(SELECT 1 FROM lp2.routine_schedules l JOIN lp2.records sr ON sr.owner_id=l.owner_id AND sr.id=l.schedule_id WHERE l.owner_id=scope AND l.routine_id=target AND sr.status='active'
  GROUP BY l.occurrence_on HAVING count(*)>1) THEN RAISE EXCEPTION 'LP2 planning invariant: routine schedule' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_routine_schedules_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row jsonb; target uuid; BEGIN
 row:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END);
 IF TG_TABLE_NAME='routines' THEN target:=(row->>'id')::uuid;
 ELSE target:=(row->>'routine_id')::uuid; END IF;
 IF target IS NOT NULL THEN PERFORM lp2.check_routine_schedules(row->>'owner_id',target); END IF;
 RETURN NULL;
END $$;
${["routine_schedule_templates", "routine_schedules", "routines"].map(t => `DROP TRIGGER IF EXISTS routine_schedule_rules ON lp2.${t}; CREATE CONSTRAINT TRIGGER routine_schedule_rules AFTER INSERT OR UPDATE ON lp2.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_routine_schedules_trigger();`).join("\n")}
`;
const owner_id = z.string().min(1), id = z.uuid();
export const routineScheduleRecoveryTables = ["routine_schedule_templates", "routine_schedules"] as const;
export const routineScheduleRecoveryRows = {
  routine_schedule_templates: z.strictObject({ owner_id, routine_id: id, start_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d:00$/), duration_minutes: z.number().int().min(1).max(1440), occupancy: z.enum(routineScheduleOccupancies) }),
  routine_schedules: z.strictObject({ owner_id, schedule_id: id, routine_id: id, occurrence_on: z.iso.date(), auto_cancelled: z.boolean() }),
};
type Tables = { [K in keyof typeof routineScheduleRecoveryRows]: z.infer<(typeof routineScheduleRecoveryRows)[K]>[] } & {
  records: { id: string; record_type: string; status: string }[]; routines: { id: string; rule_kind: string }[]; schedules: { id: string; occupancy: string }[];
};
export function validateRoutineScheduleRecovery(t: Tables) {
  const invalid = () => fail("invalid_recovery_facts", "繰返しの予定の記録が一致しません。", 422);
  const routines = new Map(t.routines.map(r => [r.id, r])), records = new Map(t.records.map(r => [r.id, r])), schedules = new Map(t.schedules.map(s => [s.id, s]));
  const templates = new Map(t.routine_schedule_templates.map(x => [x.routine_id, x]));
  if (templates.size !== t.routine_schedule_templates.length) invalid();
  for (const x of t.routine_schedule_templates) if (routines.get(x.routine_id)?.rule_kind !== "weekly") invalid();
  const active = new Set<string>();
  for (const l of t.routine_schedules) {
    if (!routines.has(l.routine_id) || !schedules.has(l.schedule_id)) invalid();
    if (records.get(l.schedule_id)?.status === "active") { const key = `${l.routine_id}/${l.occurrence_on}`; if (active.has(key)) invalid(); active.add(key); }
  }
}

/**
 * The instant of a local wall time. A repeated time (the hour a clock goes back) takes the earlier instant; a time inside
 * a gap (the hour a clock goes forward) takes the offset before the gap, so it moves forward (02:30 becomes 03:30).
 */
export function localWallMinute(date: string, minuteOfDay: number, timezone: string): number {
  const wall = dateToMinute(date) + minuteOfDay, before = offsetAt(wall - 1440, timezone), after = offsetAt(wall + 1440, timezone);
  for (const offset of before === after ? [before] : [before, after]) if (offsetAt(wall - offset, timezone) === offset) return wall - offset;
  return wall - before;
}
const minuteOfDay = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
type RoutineFacts = { id: string; title: string; state: string; status: string; rule_kind: string; timezone: string; anchor_on: string; resume_from: string | null; weekdays: number[]; domains: Domain[] };

/**
 * Cancels the Routine's future unused occurrences: active, never corrected (revision 1), linked to nothing, and starting
 * after now (or, for a date, after today). Used ones always stay. Returns the cancelled count.
 */
export async function cancelUnusedOccurrences(tx: SqlConnection, owner: string, routineId: string, now: Date): Promise<number> {
  const rows = (await tx.query<{ id: string }>(`SELECT s.id FROM lp2.routine_schedules l JOIN lp2.schedules s ON s.owner_id=l.owner_id AND s.id=l.schedule_id JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
    WHERE l.owner_id=$1 AND l.routine_id=$2 AND r.status='active' AND r.revision=1 AND s.start_at>$3::timestamptz
    AND NOT EXISTS(SELECT 1 FROM lp2.schedule_activity_links x WHERE x.owner_id=s.owner_id AND x.schedule_id=s.id)
    AND NOT EXISTS(SELECT 1 FROM lp2.task_schedule_links x WHERE x.owner_id=s.owner_id AND x.schedule_id=s.id)
    AND NOT EXISTS(SELECT 1 FROM lp2.food_entries x WHERE x.owner_id=s.owner_id AND x.schedule_id=s.id)
    AND NOT EXISTS(SELECT 1 FROM lp2.exercise_entries x WHERE x.owner_id=s.owner_id AND x.schedule_id=s.id)`, [owner, routineId, now.toISOString()])).rows;
  for (const row of rows) {
    await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, row.id]);
    // An automatic cancellation does not keep its date: a later generation may make that occurrence again.
    await tx.query("UPDATE lp2.routine_schedules SET auto_cancelled=true WHERE owner_id=$1 AND schedule_id=$2", [owner, row.id]);
  }
  return rows.length;
}
/**
 * Creates the missing occurrences of a running weekly Routine with a template, from max(today, anchor, resume) to today+27
 * in the Routine's timezone. A date that already has an active occurrence (used or not) gets no second one.
 */
export async function generateOccurrences(store: Lp2Store, tx: SqlConnection, owner: string, routineId: string, now: Date): Promise<number> {
  const routine = (await tx.query<RoutineFacts>(`SELECT t.id,t.title,t.state,r.status,t.rule_kind,t.timezone,to_char(t.anchor_on,'YYYY-MM-DD') AS anchor_on,to_char(t.resume_from,'YYYY-MM-DD') AS resume_from,
    ARRAY(SELECT w.weekday FROM lp2.routine_weekdays w WHERE w.owner_id=t.owner_id AND w.routine_id=t.id ORDER BY w.weekday) AS weekdays,
    ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=t.owner_id AND d.record_id=t.id AND d.confirmed ORDER BY d.domain) AS domains
    FROM lp2.routines t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2`, [owner, routineId])).rows[0];
  const template = (await tx.query<{ start_time: string; duration_minutes: number; occupancy: RoutineScheduleTemplate["occupancy"] }>("SELECT to_char(start_time,'HH24:MI') AS start_time,duration_minutes,occupancy FROM lp2.routine_schedule_templates WHERE owner_id=$1 AND routine_id=$2", [owner, routineId])).rows[0];
  if (!routine || !template || routine.status !== "active" || routine.state !== "running" || routine.rule_kind !== "weekly") return 0;
  const today = localDateAt(Math.floor(now.getTime() / minuteMs), routine.timezone);
  // A date is taken by an active occurrence, or by one the person cancelled: an occurrence cancelled on its own is not made again.
  const taken = new Set((await tx.query<{ occurrence_on: string }>(`SELECT to_char(l.occurrence_on,'YYYY-MM-DD') AS occurrence_on FROM lp2.routine_schedules l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.schedule_id
    WHERE l.owner_id=$1 AND l.routine_id=$2 AND (r.status='active' OR NOT l.auto_cancelled)`, [owner, routineId])).rows.map(r => r.occurrence_on));
  let from = today;
  for (const floor of [routine.anchor_on, routine.resume_from]) if (floor && floor > from) from = floor;
  const schedules = new Lp2ScheduleService(store);
  let created = 0;
  for (let date = from; date <= addDays(today, routineHorizonDays - 1); date = addDays(date, 1)) {
    const weekday = new Date(dateToMinute(date) * minuteMs).getUTCDay();
    if (!routine.weekdays.map(Number).includes(weekday) || taken.has(date)) continue;
    const start = localWallMinute(date, minuteOfDay(template.start_time), routine.timezone), end = start + Number(template.duration_minutes);
    // An occurrence that has already started is not created: it would be a plan for the past.
    if (start * minuteMs <= now.getTime()) continue;
    const local = (m: number) => formatZonedMinute(m, routine.timezone);
    const made = await schedules.createInTransaction(tx, owner, { title: routine.title, time: { kind: "interval", start: local(start), end: local(end), timezone: routine.timezone }, domains: routine.domains,
      ...(template.occupancy === "reserved" ? {} : { occupancy: template.occupancy }) });
    await tx.query("INSERT INTO lp2.routine_schedules(owner_id,schedule_id,routine_id,occurrence_on) VALUES($1,$2,$3,$4)", [owner, made.schedule_id, routineId, date]);
    created++;
  }
  return created;
}
/** Writes, replaces or removes a Routine's template; omitted keeps it, as a Routine correction without the key always did. */
export async function writeTemplate(tx: SqlConnection, owner: string, routineId: string, ruleKind: string, template: RoutineScheduleTemplate | null | undefined) {
  if (template === undefined) {
    // Omitted keeps the template, which only a weekly Routine may have: send null to remove it when changing the rule.
    if (ruleKind !== "weekly" && (await tx.query("SELECT 1 FROM lp2.routine_schedule_templates WHERE owner_id=$1 AND routine_id=$2", [owner, routineId])).rows.length)
      fail("invalid_routine", "予定を作れるのは曜日で繰り返す繰返しだけです。予定の型を外す（schedule: null）か、曜日で繰り返すままにしてください。", 422);
    return;
  }
  await tx.query("DELETE FROM lp2.routine_schedule_templates WHERE owner_id=$1 AND routine_id=$2", [owner, routineId]);
  if (template === null) return;
  if (ruleKind !== "weekly") fail("invalid_routine", "予定を作れるのは曜日で繰り返す繰返しだけです。", 422);
  await tx.query("INSERT INTO lp2.routine_schedule_templates(owner_id,routine_id,start_time,duration_minutes,occupancy) VALUES($1,$2,$3,$4,$5)", [owner, routineId, template.start_time, template.duration_minutes, template.occupancy]);
}
