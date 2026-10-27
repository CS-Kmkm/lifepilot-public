import { z } from "zod";
import type { ActivityKind, Domain, Lp2Store, RecordRef, SqlConnection } from "./types";
import { assertRevisions, expectedRevisions, fail, operationKey, parse, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { assertRevisable, confirmedDomains, domainList, intervalInput, normalizeInterval, replaceConfirmedDomains, title, type NormalizedInterval } from "./fields";
import { checkLocalDate, countsAsConfirmed, formatZonedMinute, localDateAt, maximumDurationMinutes, maximumIntervalMinutes, minuteMs, unionMinutes, type TimedActivity, type TimeExclusions } from "./time";

// A plan is its own canonical record: a reserved interval, or a planned date with an optional estimate.
const dateInput = z.object({ kind: z.literal("date"), local_date: z.string().max(10), estimated_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable().default(null) }).strict();
const scheduleTimeInput = z.discriminatedUnion("kind", [intervalInput, dateInput]);
const scheduleFields = { operation_key: operationKey, title, time: scheduleTimeInput, domains: domainList };
// A work background (background) or a protected slot (protected) reserves no time (#97). The key is optional
// without a default, so a payload without it parses, hashes and replays exactly as before; the kind is fixed at creation.
export const scheduleOccupancies = ["reserved", "background", "protected"] as const;
export type ScheduleOccupancy = (typeof scheduleOccupancies)[number];
/** Only a reserved plan occupies time; a work background and a protected slot never do. */
export const occupiesTime = (occupancy: ScheduleOccupancy) => occupancy === "reserved";
export const scheduleInputSchema = z.object({ ...scheduleFields, occupancy: z.enum(scheduleOccupancies).optional() }).strict();
export const correctScheduleInputSchema = z.object({ ...scheduleFields, schedule_id: uuid, expected_revisions: expectedRevisions }).strict();
export const cancelScheduleInputSchema = z.object({ operation_key: operationKey, schedule_id: uuid, expected_revisions: expectedRevisions }).strict();

export type ScheduleTime = NormalizedInterval | { kind: "date"; local_date: string; estimated_minutes: number | null };
export interface ScheduleRow { id: string; title: string; time_kind: "interval" | "date"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; estimated_minutes: number | null; occupancy: ScheduleOccupancy; status: string; revision: number; certainty: string; source_item_id: string | null; domains: Domain[] }
export interface ScheduleResult { schedule_id: string; refs: RecordRef[] }
type ScheduleContent = { title: string; time: ScheduleTime; domains: Domain[]; occupancy?: ScheduleOccupancy };
type CorrectScheduleContent = ScheduleContent & Pick<z.infer<typeof correctScheduleInputSchema>, "schedule_id" | "expected_revisions">;
type CancelScheduleContent = Pick<z.infer<typeof cancelScheduleInputSchema>, "schedule_id" | "expected_revisions">;
interface LinkedActivity { id: string; title: string | null; activity_kind: ActivityKind; revision: number; status: string; certainty: string; time_kind: "interval" | "duration" | "unknown"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; duration_minutes: number | null }

const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
const minutesOf = (seconds: number | null) => seconds === null ? null : seconds / 60;
export const scheduleColumns = `s.id,s.title,s.time_kind,extract(epoch FROM s.start_at)::float8 AS start_epoch,extract(epoch FROM s.end_at)::float8 AS end_epoch,
  s.timezone,s.local_date::text AS local_date,s.estimated_minutes,s.occupancy,r.status,r.revision,r.certainty,r.source_item_id,${confirmedDomains("s")} AS domains`;
export const scheduleRef = (row: { id: string; revision: number }): RecordRef => ({ type: "schedule", id: row.id, revision: row.revision });

function normalizeTime(time: z.infer<typeof scheduleTimeInput>): ScheduleTime {
  return time.kind === "interval" ? normalizeInterval(time) : { kind: "date", local_date: checkLocalDate(time.local_date), estimated_minutes: time.estimated_minutes };
}
export function scheduleTime(row: ScheduleRow): ScheduleTime {
  return row.time_kind === "interval"
    ? { kind: "interval", start: minutesOf(row.start_epoch)!, end: minutesOf(row.end_epoch)!, timezone: row.timezone! }
    : { kind: "date", local_date: row.local_date!, estimated_minutes: row.estimated_minutes };
}
/** The plan's own calendar date: a date plan's date, or the local date of an interval's start in the plan's zone. */
export function planDate(time: ScheduleTime): string { return time.kind === "date" ? time.local_date : localDateAt(time.start, time.timezone); }
/** Planned minutes are the reserved length or the estimate; a date plan without an estimate is unknown, never 0; a plan that occupies no time has none. */
const plannedMinutes = (time: ScheduleTime, occupancy: ScheduleOccupancy) => !occupiesTime(occupancy) ? null : time.kind === "interval" ? time.end - time.start : time.estimated_minutes;
/** A linked Activity's time in the same shape as its own detail: offset-qualified local interval, or its local date. */
function linkedTime(a: LinkedActivity) {
  if (a.time_kind === "interval") {
    const start = minutesOf(a.start_epoch)!, end = minutesOf(a.end_epoch)!;
    return { kind: "interval" as const, start: formatZonedMinute(start, a.timezone!), end: formatZonedMinute(end, a.timezone!), timezone: a.timezone!, minutes: end - start };
  }
  return a.time_kind === "duration" ? { kind: "duration" as const, local_date: a.local_date!, duration_minutes: a.duration_minutes! } : { kind: "unknown" as const, local_date: a.local_date! };
}

export async function loadSchedule(tx: SqlConnection, owner: string, id: string): Promise<ScheduleRow> {
  const row = (await tx.query<ScheduleRow>(`SELECT ${scheduleColumns} FROM lp2.schedules s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND s.id=$2`, [owner, id])).rows[0];
  if (!row) fail("not_found", "予定が見つかりません。", 404);
  return row;
}
/** A work background or protected slot never holds an estimate: the database refuses it too, but the caller gets a 422 first. */
function checkOccupancy(occupancy: ScheduleOccupancy, time: ScheduleTime) {
  if (!occupiesTime(occupancy) && time.kind === "date" && time.estimated_minutes !== null) fail("invalid_input", "勤務の背景・保護枠の予定には見積を付けられません。", 422);
}
/** Only a reserved plan can be the plan of an actual or a Task's reserved time. */
export function assertReserved(plan: Pick<ScheduleRow, "occupancy">) {
  if (!occupiesTime(plan.occupancy)) fail("schedule_conflict", "勤務の背景・保護枠の予定は、実績やタスクの確保した時間に関連付けられません。");
}
/**
 * Protected slots (#97) that a reserved interval [start, end) overlaps: active protected interval plans of the
 * same owner with slot.start < end AND start < slot.end, so touching intervals do not overlap. A date plan has
 * no time window and never counts. A slot lasts at most 31 days, which bounds the index range on start_at.
 * The arguments are SQL expressions (columns or placeholders), never user text.
 */
export const protectedOverlapCondition = (owner: string, start: string, end: string, alias = "ps") => `${alias}.owner_id=${owner} AND ${alias}.occupancy='protected' AND ${alias}.time_kind='interval'
  AND ${alias}.start_at>(${start})-interval '${maximumIntervalMinutes} minutes' AND ${alias}.start_at<(${end}) AND ${alias}.end_at>(${start})
  AND EXISTS(SELECT 1 FROM lp2.records pr WHERE pr.owner_id=${alias}.owner_id AND pr.id=${alias}.id AND pr.status='active')`;
export interface ProtectedOverlap { ref: RecordRef; title: string; start: string; end: string; timezone: string }
async function protectedOverlapsOf(tx: SqlConnection, owner: string, start: number, end: number, exclude: string | null): Promise<ProtectedOverlap[]> {
  const rows = (await tx.query<{ id: string; revision: number; title: string; start_epoch: number; end_epoch: number; timezone: string }>(
    `SELECT ps.id,r.revision,ps.title,extract(epoch FROM ps.start_at)::float8 AS start_epoch,extract(epoch FROM ps.end_at)::float8 AS end_epoch,ps.timezone
      FROM lp2.schedules ps JOIN lp2.records r ON r.owner_id=ps.owner_id AND r.id=ps.id
      WHERE ${protectedOverlapCondition("$1", "$2::timestamptz", "$3::timestamptz")} AND ps.id IS DISTINCT FROM $4::uuid
      ORDER BY ps.start_at,ps.id`, [owner, iso(start), iso(end), exclude])).rows;
  return rows.map(row => ({ ref: scheduleRef(row), title: row.title, start: formatZonedMinute(row.start_epoch / 60, row.timezone), end: formatZonedMinute(row.end_epoch / 60, row.timezone), timezone: row.timezone }));
}
/** The form's read: a proposed interval under the same rules as schedule.create, optionally without the plan being corrected. */
export const protectedOverlapQuerySchema = z.object({ start: z.string().max(40), end: z.string().max(40), timezone: z.string().max(64), exclude: uuid.optional() }).strict();

/** Plans in the time-summary shape: reserved intervals, estimates as duration-only, a date plan without estimate as unknown time. */
export async function plansInPeriod(tx: SqlConnection, owner: string, lookback: number, periodStart: number, periodEnd: number, from: string, to: string): Promise<(TimedActivity & { occupancy: ScheduleOccupancy })[]> {
  const rows = (await tx.query<ScheduleRow>(`SELECT ${scheduleColumns} FROM lp2.schedules s JOIN lp2.records r USING(owner_id,id)
    WHERE s.owner_id=$1 AND ((s.time_kind='interval' AND s.start_at>=$2::timestamptz AND s.start_at<$3::timestamptz AND s.end_at>$4::timestamptz)
    OR (s.time_kind='date' AND s.local_date BETWEEN $5::date AND $6::date)) ORDER BY s.id`, [owner, iso(lookback), iso(periodEnd), iso(periodStart), from, to])).rows;
  return rows.map(row => ({ id: row.id, revision: row.revision, status: row.status, certainty: row.certainty, activity_kind: "generic", domains: row.domains,
    time_kind: row.time_kind === "interval" ? "interval" : row.estimated_minutes === null ? "unknown" : "duration",
    start: minutesOf(row.start_epoch), end: minutesOf(row.end_epoch), local_date: row.local_date, duration_minutes: row.estimated_minutes, occupancy: row.occupancy }));
}

export class Lp2ScheduleService {
  constructor(private readonly store: Lp2Store) {}
  private async write(tx: SqlConnection, owner: string, id: string, content: ScheduleContent, existing: boolean) {
    const t = content.time;
    const values = [owner, id, content.title, t.kind, t.kind === "interval" ? iso(t.start) : null, t.kind === "interval" ? iso(t.end) : null, t.kind === "interval" ? t.timezone : null, t.kind === "date" ? t.local_date : null, t.kind === "date" ? t.estimated_minutes : null];
    // A correction never names the occupancy: the stored kind stays as created.
    if (existing) await tx.query("UPDATE lp2.schedules SET title=$3,time_kind=$4,start_at=$5,end_at=$6,timezone=$7,local_date=$8,estimated_minutes=$9 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.schedules(owner_id,id,title,time_kind,start_at,end_at,timezone,local_date,estimated_minutes,occupancy) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [...values, content.occupancy ?? "reserved"]);
    await replaceConfirmedDomains(tx, owner, id, content.domains);
  }
  /** Existence, then the exact revision, then state: a cancelled plan is not changed again. */
  private async editable(tx: SqlConnection, owner: string, id: string, expected: RecordRef[], message: string) {
    const current = await loadSchedule(tx, owner, id);
    assertRevisions([scheduleRef(current)], expected);
    if (current.status !== "active") fail("schedule_conflict", message);
    assertRevisable(current.revision);
    return current;
  }
  private async applyCreate(tx: SqlConnection, owner: string, input: ScheduleContent): Promise<ScheduleResult> {
    checkOccupancy(input.occupancy ?? "reserved", input.time);
    const id = await registerRecord(tx, owner, "schedule");
    await this.write(tx, owner, id, input, false);
    return { schedule_id: id, refs: [{ type: "schedule", id, revision: 1 }] };
  }
  private async applyCorrect(tx: SqlConnection, owner: string, input: CorrectScheduleContent): Promise<ScheduleResult> {
    const current = await this.editable(tx, owner, input.schedule_id, input.expected_revisions, "取消済みの予定は訂正できません。");
    checkOccupancy(current.occupancy, input.time);
    // Linked Activities are separate facts: correcting the plan never changes them.
    await this.write(tx, owner, input.schedule_id, input, true);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, input.schedule_id]);
    return { schedule_id: input.schedule_id, refs: [{ type: "schedule", id: input.schedule_id, revision: current.revision + 1 }] };
  }
  private async applyCancel(tx: SqlConnection, owner: string, input: CancelScheduleContent): Promise<ScheduleResult> {
    const current = await this.editable(tx, owner, input.schedule_id, input.expected_revisions, "この予定はすでに取消されています。");
    // Cancelling a plan keeps its actuals and their links.
    await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, input.schedule_id]);
    return { schedule_id: input.schedule_id, refs: [{ type: "schedule", id: input.schedule_id, revision: current.revision + 1 }] };
  }
  /**
   * Compose a canonical write under the caller's single operation journal.
   * tx must come from store.transact(owner, ...) for this same owner.
   * SQL errors abort that transaction and must propagate to its outer boundary.
   */
  async createInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ScheduleResult> {
    const parsed = parse(scheduleInputSchema.omit({ operation_key: true }), rawWithoutOperationKey);
    return this.applyCreate(tx, owner, { ...parsed, time: normalizeTime(parsed.time) });
  }
  async correctInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ScheduleResult> {
    const parsed = parse(correctScheduleInputSchema.omit({ operation_key: true }), rawWithoutOperationKey);
    return this.applyCorrect(tx, owner, { ...parsed, time: normalizeTime(parsed.time) });
  }
  async cancelInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ScheduleResult> {
    return this.applyCancel(tx, owner, parse(cancelScheduleInputSchema.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async createSchedule(owner: string, raw: unknown): Promise<ScheduleResult> {
    const parsed = parse(scheduleInputSchema, raw); const input = { ...parsed, time: normalizeTime(parsed.time) };
    return runCommand(this.store, owner, requestLabels["schedule.create"], input, tx => this.applyCreate(tx, owner, input));
  }
  async correctSchedule(owner: string, raw: unknown): Promise<ScheduleResult> {
    const parsed = parse(correctScheduleInputSchema, raw); const input = { ...parsed, time: normalizeTime(parsed.time) };
    return runCommand(this.store, owner, requestLabels["schedule.correct"], input, tx => this.applyCorrect(tx, owner, input));
  }
  async cancelSchedule(owner: string, raw: unknown): Promise<ScheduleResult> {
    const input = parse(cancelScheduleInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["schedule.cancel"], input, tx => this.applyCancel(tx, owner, input));
  }
  /** Protected slots overlapping a proposed interval, read before a reserved plan is created or corrected. */
  async protectedOverlaps(owner: string, raw: unknown): Promise<{ protected_overlaps: ProtectedOverlap[] }> {
    const query = parse(protectedOverlapQuerySchema, raw);
    const interval = normalizeInterval({ kind: "interval", start: query.start, end: query.end, timezone: query.timezone });
    return { protected_overlaps: await this.store.read(owner, tx => protectedOverlapsOf(tx, owner, interval.start, interval.end, query.exclude ?? null)) };
  }
  async getSchedule(owner: string, id: string) {
    return this.store.read(owner, tx => this.getInTransaction(tx, owner, id));
  }
  async getInTransaction(tx: SqlConnection, owner: string, id: string) {
    const normalized = parse(uuid, id);
    const row = await loadSchedule(tx, owner, normalized), time = scheduleTime(row);
    // One query in the same snapshot carries both the totals' inputs and each linked Activity's preview.
    const linked = (await tx.query<LinkedActivity>(`SELECT a.id,a.title,a.activity_kind,r.revision,r.status,r.certainty,a.time_kind,extract(epoch FROM a.start_at)::float8 AS start_epoch,extract(epoch FROM a.end_at)::float8 AS end_epoch,
      a.timezone,a.local_date::text AS local_date,a.duration_minutes
      FROM lp2.schedule_activity_links l JOIN lp2.activities a ON a.owner_id=l.owner_id AND a.id=l.activity_id JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id
      WHERE l.owner_id=$1 AND l.schedule_id=$2 ORDER BY a.id`, [owner, normalized])).rows;
    // The actual series comes only from linked Activities and is never subtracted from the plan.
    const excluded: TimeExclusions = { cancelled: 0, not_user_confirmed: 0 };
    const counted = linked.filter(a => countsAsConfirmed(a, excluded));
    const actual = {
      interval_union_minutes: unionMinutes(counted.filter(a => a.time_kind === "interval").map(a => [minutesOf(a.start_epoch)!, minutesOf(a.end_epoch)!] as const)),
      duration_only_minutes: counted.reduce((sum, a) => sum + (a.time_kind === "duration" ? a.duration_minutes ?? 0 : 0), 0),
      unknown_time_count: counted.filter(a => a.time_kind === "unknown").length,
      recorded_count: counted.length,
      records: counted.map(a => ({ type: "activity", id: a.id, revision: a.revision })),
      excluded,
      // Every linked fact, cancelled or unconfirmed ones included, so a view needs no further reads.
      activities: linked.map(a => ({ type: "activity", id: a.id, revision: a.revision, status: a.status, title: a.title, activity_kind: a.activity_kind, time: linkedTime(a), certainty: a.certainty })),
    };
    const view = time.kind === "interval"
      ? { kind: "interval" as const, start: formatZonedMinute(time.start, time.timezone), end: formatZonedMinute(time.end, time.timezone), timezone: time.timezone, minutes: time.end - time.start }
      : time;
    // Only an active reserved interval can sit on a protected slot; a date has no time window.
    const protected_overlaps = row.occupancy === "reserved" && row.status === "active" && time.kind === "interval" ? await protectedOverlapsOf(tx, owner, time.start, time.end, row.id) : [];
    // A Routine occurrence names its Routine and date (2026-10-27); an ordinary plan has null.
    const routine = (await tx.query<{ routine_id: string; revision: number; occurrence_on: string }>("SELECT l.routine_id,r.revision,to_char(l.occurrence_on,'YYYY-MM-DD') AS occurrence_on FROM lp2.routine_schedules l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.routine_id WHERE l.owner_id=$1 AND l.schedule_id=$2", [owner, normalized])).rows[0];
    return { schedule: { id: row.id, title: row.title, time: view, planned_minutes: plannedMinutes(time, row.occupancy), occupancy: row.occupancy, domains: row.domains, status: row.status, revision: row.revision, certainty: row.certainty, source_item_id: row.source_item_id,
      routine: routine ? { ref: { type: "routine", id: routine.routine_id, revision: Number(routine.revision) }, occurrence_on: routine.occurrence_on } : null }, actual, protected_overlaps, refs: [scheduleRef(row)] };
  }
}
