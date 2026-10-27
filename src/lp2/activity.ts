import { z } from "zod";
import type { FoodLink } from "../contracts/lp2-food";
import { activityKinds, domains, maximumLinkedSchedules, type ActivityKind, type Domain, type Lp2Store, type RecordRef, type SqlConnection } from "./types";
import { assertRevisions, expectedRevisions, fail, operationKey, parse, recordRef, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { assertRevisable, confirmedDomains, domainList, intervalInput, normalizeInterval, replaceConfirmedDomains, title, type NormalizedInterval } from "./fields";
import { assertReserved, loadSchedule, planDate, plansInPeriod, scheduleRef, scheduleTime } from "./schedule";
import { canonicalTimezone, checkLocalDate, dateToMinute, dayWindows, formatZonedMinute, maximumDurationMinutes, maximumIntervalMinutes, maximumPeriodDays, minuteMs, summarizeTime, type TimedActivity } from "./time";

const activityKind = z.enum(activityKinds);
const timeInput = z.discriminatedUnion("kind", [
  intervalInput,
  z.object({ kind: z.literal("duration"), local_date: z.string().max(10), duration_minutes: z.number().int().min(1).max(maximumDurationMinutes) }).strict(),
  z.object({ kind: z.literal("unknown"), local_date: z.string().max(10) }).strict(),
]);
// A bed interval needs no title: its meaning comes from activity_kind, and no placeholder is stored.
const activityFields = { operation_key: operationKey, title: title.nullable().default(null), time: timeInput, domains: domainList };
export const activityInputSchema = z.object({ ...activityFields, activity_kind: activityKind.default("generic") }).strict();
// A correction replaces every field, so the kind is explicit rather than defaulted.
export const correctActivityInputSchema = z.object({ ...activityFields, activity_kind: activityKind, activity_id: uuid, expected_revisions: expectedRevisions }).strict();
export const cancelActivityInputSchema = z.object({ operation_key: operationKey, activity_id: uuid, expected_revisions: expectedRevisions }).strict();
// "As planned" omits changes; "only the difference" names just the changed fields.
// duration_minutes alone records duration-only time on the plan's date: the actual clock times are unknown.
const changes = z.object({ title: title.nullable().optional(), activity_kind: activityKind.optional(), domains: domainList.optional(), time: timeInput.optional(), duration_minutes: z.number().int().min(1).max(maximumDurationMinutes).optional() }).strict()
  .refine(v => v.time === undefined || v.duration_minutes === undefined);
export const recordFromScheduleInputSchema = z.object({ operation_key: operationKey, schedule: recordRef, changes: changes.default({}) }).strict();
export const setSchedulesInputSchema = z.object({ operation_key: operationKey, activity_id: uuid, expected_revisions: expectedRevisions, schedule_ids: z.array(uuid).max(2000).transform(v => [...new Set(v)].sort()).refine(v => v.length <= maximumLinkedSchedules) }).strict();
export const timeSummaryQuerySchema = z.object({ from: z.string().max(10), to: z.string().max(10), tz: z.string().max(64), domains: z.array(z.enum(domains)).min(1).max(7).transform(v => [...new Set(v)].sort()).optional() }).strict();

type TimeInput = z.infer<typeof timeInput>;
type NormalizedTime = NormalizedInterval | { kind: "duration"; local_date: string; duration_minutes: number } | { kind: "unknown"; local_date: string };
interface ActivityContent { title: string | null; activity_kind: ActivityKind; time: NormalizedTime; domains: Domain[] }
type CorrectActivityContent = ActivityContent & Pick<z.infer<typeof correctActivityInputSchema>, "activity_id" | "expected_revisions">;
type CancelActivityContent = Pick<z.infer<typeof cancelActivityInputSchema>, "activity_id" | "expected_revisions">;
type RecordFromScheduleContent = Pick<z.infer<typeof recordFromScheduleInputSchema>, "schedule"> & { changes: Omit<z.infer<typeof changes>, "time"> & { time?: NormalizedTime } };
export interface ActivityResult { activity_id: string; refs: RecordRef[] }
interface LinkedSchedule { type: "schedule"; id: string; revision: number; status: string }
interface ActivityRow { id: string; title: string | null; activity_kind: ActivityKind; time_kind: "interval" | "duration" | "unknown"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; duration_minutes: number | null; status: string; revision: number; certainty: string; source_item_id: string | null; domains: Domain[] }

const invalid = (code: string, message: string) => fail(code, message, 422);
function normalizeTime(time: TimeInput): NormalizedTime {
  if (time.kind === "duration") return { kind: "duration", local_date: checkLocalDate(time.local_date), duration_minutes: time.duration_minutes };
  if (time.kind === "unknown") return { kind: "unknown", local_date: checkLocalDate(time.local_date) };
  return normalizeInterval(time);
}
const requireTitle = (content: { title: string | null; activity_kind: ActivityKind }) => { if (content.activity_kind === "generic" && content.title === null) invalid("invalid_input", "活動の内容を入力してください。"); };
const checkKind = (content: ActivityContent) => { if (content.activity_kind === "bed_interval" && (content.time.kind !== "interval" || !content.domains.includes("sleep"))) invalid("invalid_activity_kind", "就床区間は時刻のある区間とsleep領域で記録してください。"); };
function normalize<T extends { title: string | null; activity_kind: ActivityKind; time: TimeInput; domains: Domain[] }>(input: T): Omit<T, "time"> & { time: NormalizedTime } {
  requireTitle(input);
  const normalized = { ...input, time: normalizeTime(input.time) };
  checkKind(normalized);
  return normalized;
}
function normalizeRecordFromSchedule<T extends { changes: z.infer<typeof changes> }>(parsed: T): Omit<T, "changes"> & { changes: RecordFromScheduleContent["changes"] } {
  const { time, ...rest } = parsed.changes;
  return { ...parsed, changes: { ...rest, ...(time === undefined ? {} : { time: normalizeTime(time) }) } };
}
const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
// One projection for every Activity read, so GET and the summary apply the same confirmed-Domain rule.
const activityColumns = `a.id,a.title,a.activity_kind,a.time_kind,extract(epoch FROM a.start_at)::float8 AS start_epoch,extract(epoch FROM a.end_at)::float8 AS end_epoch,
  a.timezone,to_char(a.local_date,'YYYY-MM-DD') AS local_date,a.duration_minutes,r.status,r.revision,r.certainty,r.source_item_id,${confirmedDomains("a")} AS domains`;
const minutesOf = (seconds: number | null) => seconds === null ? null : seconds / 60;
const reference = (row: { id: string; revision: number }): RecordRef => ({ type: "activity", id: row.id, revision: row.revision });

export class Lp2ActivityService {
  constructor(private readonly store: Lp2Store) {}
  private async load(tx: SqlConnection, owner: string, id: string): Promise<ActivityRow> {
    const row = (await tx.query<ActivityRow>(`SELECT ${activityColumns} FROM lp2.activities a JOIN lp2.records r USING(owner_id,id) WHERE a.owner_id=$1 AND a.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "活動が見つかりません。", 404);
    return row;
  }
  private async write(tx: SqlConnection, owner: string, id: string, content: ActivityContent, existing: boolean) {
    const t = content.time;
    const values = [owner, id, content.title, content.activity_kind, t.kind, t.kind === "interval" ? iso(t.start) : null, t.kind === "interval" ? iso(t.end) : null, t.kind === "interval" ? t.timezone : null, t.kind === "interval" ? null : t.local_date, t.kind === "duration" ? t.duration_minutes : null];
    if (existing) await tx.query("UPDATE lp2.activities SET title=$3,activity_kind=$4,time_kind=$5,start_at=$6,end_at=$7,timezone=$8,local_date=$9,duration_minutes=$10 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.activities(owner_id,id,title,activity_kind,time_kind,start_at,end_at,timezone,local_date,duration_minutes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", values);
    await replaceConfirmedDomains(tx, owner, id, content.domains);
  }
  private async linkedSchedules(tx: SqlConnection, owner: string, id: string): Promise<LinkedSchedule[]> {
    return (await tx.query<LinkedSchedule>("SELECT 'schedule' AS type,l.schedule_id AS id,r.revision,r.status FROM lp2.schedule_activity_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.schedule_id WHERE l.owner_id=$1 AND l.activity_id=$2 ORDER BY l.schedule_id", [owner, id])).rows;
  }
  /** Existence, then the exact revision, then state, as for every correcting command. */
  private async editable(tx: SqlConnection, owner: string, id: string, expected: RecordRef[], message: string) {
    const current = await this.load(tx, owner, id);
    assertRevisions([reference(current)], expected);
    if (current.status !== "active") fail("activity_conflict", message);
    assertRevisable(current.revision);
    return current;
  }
  private view(row: ActivityRow, schedules: LinkedSchedule[]) {
    const time = row.time_kind === "interval"
      ? { kind: "interval" as const, start: formatZonedMinute(minutesOf(row.start_epoch)!, row.timezone!), end: formatZonedMinute(minutesOf(row.end_epoch)!, row.timezone!), timezone: row.timezone!, minutes: minutesOf(row.end_epoch)! - minutesOf(row.start_epoch)! }
      : row.time_kind === "duration" ? { kind: "duration" as const, local_date: row.local_date!, duration_minutes: row.duration_minutes! } : { kind: "unknown" as const, local_date: row.local_date! };
    return { activity: { id: row.id, title: row.title, activity_kind: row.activity_kind, time, domains: row.domains, schedules, status: row.status, revision: row.revision, certainty: row.certainty, source_item_id: row.source_item_id }, refs: [reference(row)] };
  }
  private async applyCreate(tx: SqlConnection, owner: string, input: ActivityContent): Promise<ActivityResult> {
    const id = await registerRecord(tx, owner, "activity");
    await this.write(tx, owner, id, input, false);
    return { activity_id: id, refs: [{ type: "activity", id, revision: 1 }] };
  }
  private async applyCorrect(tx: SqlConnection, owner: string, input: CorrectActivityContent): Promise<ActivityResult> {
    const current = await this.editable(tx, owner, input.activity_id, input.expected_revisions, "取消済みの活動は訂正できません。");
    // Plan links are kept: they change only through activity.set_schedules.
    await this.write(tx, owner, input.activity_id, input, true);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, input.activity_id]);
    return { activity_id: input.activity_id, refs: [{ type: "activity", id: input.activity_id, revision: current.revision + 1 }] };
  }
  private async applyCancel(tx: SqlConnection, owner: string, input: CancelActivityContent): Promise<ActivityResult> {
    const current = await this.editable(tx, owner, input.activity_id, input.expected_revisions, "この活動はすでに取消されています。");
    await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, input.activity_id]);
    return { activity_id: input.activity_id, refs: [{ type: "activity", id: input.activity_id, revision: current.revision + 1 }] };
  }
  private async applyRecordFromSchedule(tx: SqlConnection, owner: string, input: RecordFromScheduleContent): Promise<ActivityResult> {
    const plan = await loadSchedule(tx, owner, input.schedule.id);
    assertRevisions([scheduleRef(plan)], [input.schedule]);
    if (plan.status !== "active") fail("schedule_conflict", "取消済みの予定から実績は記録できません。");
    // Working conditions never become worked time: a work background or protected slot is not a source of actuals.
    assertReserved(plan);
    const planned = scheduleTime(plan), c = input.changes;
    const base: NormalizedTime = planned.kind === "interval" ? planned
      : planned.estimated_minutes === null ? { kind: "unknown", local_date: planned.local_date } : { kind: "duration", local_date: planned.local_date, duration_minutes: planned.estimated_minutes };
    const content: ActivityContent = {
      title: c.title === undefined ? plan.title : c.title, activity_kind: c.activity_kind ?? "generic", domains: c.domains ?? plan.domains,
      time: c.time ?? (c.duration_minutes === undefined ? base : { kind: "duration", local_date: checkLocalDate(planDate(planned)), duration_minutes: c.duration_minutes }),
    };
    requireTitle(content); checkKind(content);
    const id = await registerRecord(tx, owner, "activity");
    await this.write(tx, owner, id, content, false);
    await tx.query("INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3)", [owner, id, plan.id]);
    return { activity_id: id, refs: [{ type: "activity", id, revision: 1 }] };
  }
  /**
   * Compose a canonical write under the caller's single operation journal.
   * tx must come from store.transact(owner, ...) for this same owner.
   * SQL errors abort that transaction and must propagate to its outer boundary.
   */
  async createInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ActivityResult> {
    return this.applyCreate(tx, owner, normalize(parse(activityInputSchema.omit({ operation_key: true }), rawWithoutOperationKey)));
  }
  async correctInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ActivityResult> {
    return this.applyCorrect(tx, owner, normalize(parse(correctActivityInputSchema.omit({ operation_key: true }), rawWithoutOperationKey)));
  }
  async cancelInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ActivityResult> {
    return this.applyCancel(tx, owner, parse(cancelActivityInputSchema.omit({ operation_key: true }), rawWithoutOperationKey));
  }
  async recordFromScheduleInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<ActivityResult> {
    return this.applyRecordFromSchedule(tx, owner, normalizeRecordFromSchedule(parse(recordFromScheduleInputSchema.omit({ operation_key: true }), rawWithoutOperationKey)));
  }
  async getInTransaction(tx: SqlConnection, owner: string, id: string) {
    const normalized = parse(uuid, id);
    return this.view(await this.load(tx, owner, normalized), await this.linkedSchedules(tx, owner, normalized));
  }
  async createActivity(owner: string, raw: unknown): Promise<ActivityResult> {
    const input = normalize(parse(activityInputSchema, raw));
    return runCommand(this.store, owner, requestLabels["activity.create"], input, tx => this.applyCreate(tx, owner, input));
  }
  async correctActivity(owner: string, raw: unknown): Promise<ActivityResult> {
    const input = normalize(parse(correctActivityInputSchema, raw));
    return runCommand(this.store, owner, requestLabels["activity.correct"], input, tx => this.applyCorrect(tx, owner, input));
  }
  async cancelActivity(owner: string, raw: unknown): Promise<ActivityResult> {
    const input = parse(cancelActivityInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["activity.cancel"], input, tx => this.applyCancel(tx, owner, input));
  }
  /** Record one actual from a plan as seen at the given revision, as planned or with only the changed fields, and link it. */
  async recordFromSchedule(owner: string, raw: unknown): Promise<ActivityResult> {
    const input = normalizeRecordFromSchedule(parse(recordFromScheduleInputSchema, raw));
    return runCommand(this.store, owner, requestLabels["activity.record_from_schedule"], input, tx => this.applyRecordFromSchedule(tx, owner, input));
  }
  /** Replace the complete set of plans an Activity fulfils; only newly linked plans must be active. */
  async setSchedules(owner: string, raw: unknown): Promise<ActivityResult> {
    const input = parse(setSchedulesInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["activity.set_schedules"], input, async tx => {
      const current = await this.editable(tx, owner, input.activity_id, input.expected_revisions, "取消済みの活動の予定は変更できません。");
      const linked = new Set((await this.linkedSchedules(tx, owner, input.activity_id)).map(s => s.id));
      // Every plan must exist (404) before any state refusal (409), as for every correcting command.
      const plans = [];
      for (const id of input.schedule_ids) plans.push(await loadSchedule(tx, owner, id));
      for (const plan of plans) {
        assertReserved(plan);
        if (!linked.has(plan.id) && plan.status !== "active") fail("schedule_conflict", "取消済みの予定には関連付けられません。");
      }
      // #159: a link an active carried-out meal plan implies changes only through that food entry.
      const implied = await tx.query(`SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
        JOIN lp2.food_entries plan ON plan.owner_id=v.owner_id AND plan.id=v.plan_id JOIN lp2.records pr ON pr.owner_id=plan.owner_id AND pr.id=plan.id
        WHERE e.owner_id=$1 AND r.status='active' AND pr.status='active' AND v.activity_id=$2 AND NOT (plan.schedule_id=ANY($3::uuid[])) LIMIT 1`, [owner, input.activity_id, input.schedule_ids]);
      if (implied.rows.length) fail("schedule_conflict", "この予定は、献立から記録した食事の時間として関連付いています。外すときは食事の記録で時間の記録を変えてください。");
      await tx.query("DELETE FROM lp2.schedule_activity_links WHERE owner_id=$1 AND activity_id=$2 AND NOT (schedule_id=ANY($3::uuid[]))", [owner, input.activity_id, input.schedule_ids]);
      for (const id of input.schedule_ids) await tx.query("INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [owner, input.activity_id, id]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, input.activity_id]);
      return { activity_id: input.activity_id, refs: [{ type: "activity", id: input.activity_id, revision: current.revision + 1 }] };
    });
  }
  /** The detail Query: the Activity, its refs, and the active food entries whose current version holds their time in it. */
  async getActivity(owner: string, id: string) {
    return this.store.read(owner, async tx => {
      const view = await this.getInTransaction(tx, owner, id);
      // Same cap and order as a plan's fulfilled_by; the food entries never change the Activity's refs.
      const foods = (await tx.query<FoodLink>(`SELECT e.id,e.kind,v.title,v.occurred_on::text AS occurred_on,r.status FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id)
        JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision WHERE e.owner_id=$1 AND r.status='active' AND v.activity_id=$2 ORDER BY v.occurred_on NULLS LAST,e.id LIMIT 50`, [owner, view.activity.id])).rows;
      // #161: the active exercise session holding its detail in this Activity, if any; a cancelled session is not shown.
      const session = (await tx.query<{ id: string; revision: number }>(`SELECT e.id,r.revision FROM lp2.exercise_entries e JOIN lp2.records r USING(owner_id,id)
        WHERE e.owner_id=$1 AND e.activity_id=$2 AND e.kind='session' AND r.status='active'`, [owner, view.activity.id])).rows[0];
      const exercise_session: RecordRef | null = session ? { type: "exercise_entry", id: session.id, revision: Number(session.revision) } : null;
      return { ...view, foods, exercise_session };
    });
  }
  async timeSummary(owner: string, raw: unknown) {
    const query = parse(timeSummaryQuerySchema, raw);
    const from = checkLocalDate(query.from), to = checkLocalDate(query.to), timezone = canonicalTimezone(query.tz);
    if (from > to || (dateToMinute(to) - dateToMinute(from)) / 1440 + 1 > maximumPeriodDays) invalid("invalid_period", "期間は開始日から366日以内で指定してください。");
    const windows = dayWindows(from, to, timezone);
    const periodStart = windows[0].start, periodEnd = windows[windows.length - 1].end;
    return this.store.read(owner, async tx => {
      const rows =(await tx.query<ActivityRow>(`SELECT ${activityColumns} FROM lp2.activities a JOIN lp2.records r USING(owner_id,id)
        WHERE a.owner_id=$1 AND ((a.time_kind='interval' AND a.start_at>=$2::timestamptz AND a.start_at<$3::timestamptz AND a.end_at>$4::timestamptz)
        OR (a.time_kind<>'interval' AND a.local_date BETWEEN $5::date AND $6::date)) ORDER BY a.id`,
      [owner, iso(periodStart - maximumIntervalMinutes), iso(periodEnd), iso(periodStart), from, to])).rows;
      const coverage = (await tx.query<{ connection_id: string; from_date: string; to_date: string; state: string }>(`SELECT c.connection_id,to_char(c.from_date,'YYYY-MM-DD') AS from_date,to_char(c.to_date,'YYYY-MM-DD') AS to_date,c.state
        FROM lp2.coverage c JOIN lp2.records r USING(owner_id,id) WHERE c.owner_id=$1 AND c.data_type='activity' AND r.status='active' AND c.from_date<=$3::date AND c.to_date>=$2::date ORDER BY c.from_date,c.id`, [owner, from, to])).rows;
      const activities: TimedActivity[] = rows.map(row => ({ id: row.id, revision: row.revision, status: row.status, certainty: row.certainty, activity_kind: row.activity_kind, time_kind: row.time_kind, start: minutesOf(row.start_epoch), end: minutesOf(row.end_epoch), local_date: row.local_date, duration_minutes: row.duration_minutes, domains: row.domains }));
      const summary = summarizeTime(activities, windows, timezone, query.domains ?? null);
      // Plans are a separate series under the same windows and conditions; overlapping plans are normal, so no overlap groups.
      // Work backgrounds and protected slots reserve no time: they are left out and counted together as background.
      const plans = await plansInPeriod(tx, owner, periodStart - maximumIntervalMinutes, periodStart, periodEnd, from, to);
      const reserved = plans.filter(row => row.occupancy === "reserved");
      const background = plans.filter(row => row.occupancy !== "reserved" && (!query.domains || row.domains.some(domain => query.domains!.includes(domain)))).length;
      const planned = summarizeTime(reserved, windows, timezone, query.domains ?? null, "schedule");
      const plan = { totals: planned.totals, days: planned.days, excluded: { ...planned.excluded, background }, records: planned.records };
      return { period: { from, to, timezone }, conditions: { status: "active", domains: "confirmed", certainty: "user_confirmed", domain_filter: query.domains ?? null }, domain_minutes_additive: false, completeness: "unknown", ...summary, plan, coverage };
    });
  }
}
