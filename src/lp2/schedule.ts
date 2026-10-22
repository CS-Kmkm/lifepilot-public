import { z } from "zod";
import type { ActivityKind, Domain, Lp2Store, RecordRef, SqlConnection } from "./types";
import { assertRevisions, expectedRevisions, fail, operationKey, parse, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { assertRevisable, confirmedDomains, domainList, intervalInput, normalizeInterval, replaceConfirmedDomains, title, type NormalizedInterval } from "./fields";
import { checkLocalDate, countsAsConfirmed, formatZonedMinute, localDateAt, maximumDurationMinutes, minuteMs, unionMinutes, type TimedActivity, type TimeExclusions } from "./time";

// A plan is its own canonical record: a reserved interval, or a planned date with an optional estimate.
const dateInput = z.object({ kind: z.literal("date"), local_date: z.string().max(10), estimated_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable().default(null) }).strict();
const scheduleTimeInput = z.discriminatedUnion("kind", [intervalInput, dateInput]);
const scheduleFields = { operation_key: operationKey, title, time: scheduleTimeInput, domains: domainList };
export const scheduleInputSchema = z.object(scheduleFields).strict();
export const correctScheduleInputSchema = z.object({ ...scheduleFields, schedule_id: uuid, expected_revisions: expectedRevisions }).strict();
export const cancelScheduleInputSchema = z.object({ operation_key: operationKey, schedule_id: uuid, expected_revisions: expectedRevisions }).strict();

export type ScheduleTime = NormalizedInterval | { kind: "date"; local_date: string; estimated_minutes: number | null };
export interface ScheduleRow { id: string; title: string; time_kind: "interval" | "date"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; estimated_minutes: number | null; status: string; revision: number; certainty: string; source_item_id: string | null; domains: Domain[] }
export interface ScheduleResult { schedule_id: string; refs: RecordRef[] }
type ScheduleContent = { title: string; time: ScheduleTime; domains: Domain[] };
type CorrectScheduleContent = ScheduleContent & Pick<z.infer<typeof correctScheduleInputSchema>, "schedule_id" | "expected_revisions">;
type CancelScheduleContent = Pick<z.infer<typeof cancelScheduleInputSchema>, "schedule_id" | "expected_revisions">;
interface LinkedActivity { id: string; title: string | null; activity_kind: ActivityKind; revision: number; status: string; certainty: string; time_kind: "interval" | "duration" | "unknown"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; duration_minutes: number | null }

const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
const minutesOf = (seconds: number | null) => seconds === null ? null : seconds / 60;
export const scheduleColumns = `s.id,s.title,s.time_kind,extract(epoch FROM s.start_at)::float8 AS start_epoch,extract(epoch FROM s.end_at)::float8 AS end_epoch,
  s.timezone,s.local_date::text AS local_date,s.estimated_minutes,r.status,r.revision,r.certainty,r.source_item_id,${confirmedDomains("s")} AS domains`;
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
/** Planned minutes are the reserved length or the estimate; a date plan without an estimate is unknown, never 0. */
const plannedMinutes = (time: ScheduleTime) => time.kind === "interval" ? time.end - time.start : time.estimated_minutes;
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
/** Plans in the time-summary shape: reserved intervals, estimates as duration-only, a date plan without estimate as unknown time. */
export async function plansInPeriod(tx: SqlConnection, owner: string, lookback: number, periodStart: number, periodEnd: number, from: string, to: string): Promise<TimedActivity[]> {
  const rows = (await tx.query<ScheduleRow>(`SELECT ${scheduleColumns} FROM lp2.schedules s JOIN lp2.records r USING(owner_id,id)
    WHERE s.owner_id=$1 AND ((s.time_kind='interval' AND s.start_at>=$2::timestamptz AND s.start_at<$3::timestamptz AND s.end_at>$4::timestamptz)
    OR (s.time_kind='date' AND s.local_date BETWEEN $5::date AND $6::date)) ORDER BY s.id`, [owner, iso(lookback), iso(periodEnd), iso(periodStart), from, to])).rows;
  return rows.map(row => ({ id: row.id, revision: row.revision, status: row.status, certainty: row.certainty, activity_kind: "generic", domains: row.domains,
    time_kind: row.time_kind === "interval" ? "interval" : row.estimated_minutes === null ? "unknown" : "duration",
    start: minutesOf(row.start_epoch), end: minutesOf(row.end_epoch), local_date: row.local_date, duration_minutes: row.estimated_minutes }));
}

export class Lp2ScheduleService {
  constructor(private readonly store: Lp2Store) {}
  private async write(tx: SqlConnection, owner: string, id: string, content: ScheduleContent, existing: boolean) {
    const t = content.time;
    const values = [owner, id, content.title, t.kind, t.kind === "interval" ? iso(t.start) : null, t.kind === "interval" ? iso(t.end) : null, t.kind === "interval" ? t.timezone : null, t.kind === "date" ? t.local_date : null, t.kind === "date" ? t.estimated_minutes : null];
    if (existing) await tx.query("UPDATE lp2.schedules SET title=$3,time_kind=$4,start_at=$5,end_at=$6,timezone=$7,local_date=$8,estimated_minutes=$9 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.schedules(owner_id,id,title,time_kind,start_at,end_at,timezone,local_date,estimated_minutes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", values);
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
    const id = await registerRecord(tx, owner, "schedule");
    await this.write(tx, owner, id, input, false);
    return { schedule_id: id, refs: [{ type: "schedule", id, revision: 1 }] };
  }
  private async applyCorrect(tx: SqlConnection, owner: string, input: CorrectScheduleContent): Promise<ScheduleResult> {
    const current = await this.editable(tx, owner, input.schedule_id, input.expected_revisions, "取消済みの予定は訂正できません。");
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
    return { schedule: { id: row.id, title: row.title, time: view, planned_minutes: plannedMinutes(time), domains: row.domains, status: row.status, revision: row.revision, certainty: row.certainty, source_item_id: row.source_item_id }, actual, refs: [scheduleRef(row)] };
  }
}
