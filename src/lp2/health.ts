import { createHash } from "node:crypto";
import { z } from "zod";
import type { BedActivityView, HealthMetadata, MeasurementPage, MeasurementResult, MeasurementView, SleepPage, SleepResult, SleepView } from "../contracts/lp2-health";
import { Lp2ActivityService } from "./activity";
import { assertRevisable, intervalInput, normalizeInterval, replaceConfirmedDomains } from "./fields";
import { healthMetrics, healthNote, measurementContent } from "./health-schema";
import { assertRevisions, canonical, compare, expectedRevisions, fail, operationKey, parse, registerRecord, runCommand, uuid } from "./kernel";
import { canonicalTimezone, checkLocalDate, dateToMinute, formatZonedMinute, localDateAt, maximumPeriodDays, parseZonedMinute } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

/** #200: also the content of an ingestion sleep candidate. */
export const sleepContent = z.object({ sleep_date: z.string().max(10), timezone: z.string().max(64), sleep_minutes: z.number().int().min(0).max(1440).nullable(), quality: z.number().int().min(1).max(5).nullable(), note: healthNote, bed: intervalInput.nullable() }).strict()
  .refine(row => row.sleep_minutes !== null || row.quality !== null || row.bed !== null);
export const createSleepSchema = sleepContent.safeExtend({ operation_key: operationKey });
const bedCorrection = z.union([intervalInput, z.object({ kind: z.literal("keep") }).strict()]).nullable();
export const correctSleepSchema = z.object({ ...sleepContent.shape, note: sleepContent.shape.note.removeDefault(), bed: bedCorrection, operation_key: operationKey, sleep_id: uuid, expected_revisions: expectedRevisions }).strict()
  .refine(row => row.sleep_minutes !== null || row.quality !== null || row.bed !== null);
export const cancelSleepSchema = z.object({ operation_key: operationKey, sleep_id: uuid, expected_revisions: expectedRevisions }).strict();
export const createMeasurementSchema = measurementContent.safeExtend({ operation_key: operationKey });
export const correctMeasurementSchema = measurementContent.safeExtend({ operation_key: operationKey, measurement_id: uuid, expected_revisions: expectedRevisions,
  method: measurementContent.shape.method.removeDefault(), source_label: measurementContent.shape.source_label.removeDefault(), note: measurementContent.shape.note.removeDefault(),
  measured_at: measurementContent.shape.measured_at.removeDefault(),
});
export const cancelMeasurementSchema = z.object({ operation_key: operationKey, measurement_id: uuid, expected_revisions: expectedRevisions }).strict();
const listFields = {
  from: z.string().max(10), to: z.string().max(10), tz: z.string().max(64), status: z.enum(["active", "cancelled", "all"]).default("active"),
  limit: z.number().int().min(1).max(100).default(30), cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
};
export const sleepListSchema = z.object(listFields).strict();
export const measurementListSchema = z.object({ ...listFields, metric: z.enum(healthMetrics).optional() }).strict();
type ListInput = z.infer<typeof measurementListSchema>;
interface MetadataRow { id: string; revision: number; status: string; certainty: string; source_item_id: string | null }
interface SleepRow extends MetadataRow { sleep_date: string; timezone: string; sleep_minutes: number | null; quality: number | null; note: string | null; bed_activity_id: string | null }
interface MeasurementRow extends MetadataRow { measured_on: string; measured_epoch: number | null; timezone: string; metric: MeasurementView["measurement"]["metric"]; value: string; unit: MeasurementView["measurement"]["unit"]; method: MeasurementView["measurement"]["method"]; source_label: string | null; note: string | null }
const metadataColumns = "r.id,r.revision,r.status,r.certainty,r.source_item_id";
const recordRef = (type: string, row: { id: string; revision: number }): RecordRef => ({ type, id: row.id, revision: row.revision });
const statusOf = (status: string): HealthMetadata["status"] => status === "active" ? "active" : status === "cancelled" ? "cancelled" : fail("health_conflict", "記録の状態を確認してください。");
const safeNumber = (value: string | number): number => { const integer = BigInt(value); if (integer > BigInt(Number.MAX_SAFE_INTEGER) || integer < 0n) fail("summary_overflow", "集計値が扱える範囲を超えています。", 422); return Number(integer); };
const canonicalBed = <T extends { timezone: string; sleep_date: string; bed: z.infer<typeof bedCorrection> }>(content: T) => {
  const timezone = canonicalTimezone(content.timezone), sleep_date = checkLocalDate(content.sleep_date);
  if (content.bed === null || content.bed.kind === "keep") return { ...content, timezone, sleep_date };
  const bed = normalizeInterval(content.bed);
  if (bed.timezone !== timezone || localDateAt(bed.end, timezone) !== sleep_date) fail("invalid_sleep_date", "睡眠日は就床区間の起床日と同じ日付・タイムゾーンにしてください。", 422);
  return { ...content, timezone, sleep_date, bed: { kind: "interval" as const, start: formatZonedMinute(bed.start, timezone), end: formatZonedMinute(bed.end, timezone), timezone } };
};
function normalizeMeasurement<T extends z.infer<typeof measurementContent>>(content: T): T {
  const timezone = canonicalTimezone(content.timezone), measured_on = checkLocalDate(content.measured_on);
  const minute = content.measured_at === null ? null : parseZonedMinute(content.measured_at, timezone);
  if (minute !== null && localDateAt(minute, timezone) !== measured_on) fail("invalid_measurement_date", "計測日と計測時刻の日付を合わせてください。", 422);
  return { ...content, timezone, measured_on, measured_at: minute === null ? null : formatZonedMinute(minute, timezone) };
}
function normalizeList(query: ListInput) {
  const from = checkLocalDate(query.from), to = checkLocalDate(query.to), tz = canonicalTimezone(query.tz);
  if (from > to || (dateToMinute(to) - dateToMinute(from)) / 1440 + 1 > maximumPeriodDays) fail("invalid_period", "期間は開始日から366日以内で指定してください。", 422);
  return { ...query, from, to, tz };
}
const cursorSchema = z.object({ v: z.literal(1), f: z.string().regex(/^[0-9a-f]{16}$/), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), id: uuid }).strict();
function conditions(kind: "sleep" | "measurement", query: ListInput) {
  const cursor = query.cursor;
  const filter = { from: query.from, to: query.to, tz: query.tz, status: query.status, ...(query.metric === undefined ? {} : { metric: query.metric }) };
  const fingerprint = createHash("sha256").update(canonical({ kind, ...filter })).digest("hex").slice(0, 16);
  let after: { date: string; id: string } | null = null;
  if (cursor !== undefined) {
    let decoded: unknown; try { decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { fail("invalid_cursor", "続きの位置を確認できません。最初から読み込み直してください。", 422); }
    const parsed = cursorSchema.safeParse(decoded);
    const data = parsed.success ? parsed.data : fail("invalid_cursor", "続きの位置と表示条件を確認してください。", 422);
    if (data.f !== fingerprint) fail("invalid_cursor", "続きの位置と表示条件を確認してください。", 422);
    after = { date: checkLocalDate(data.date), id: data.id };
  }
  return { after, encode: (date: string, id: string) => Buffer.from(JSON.stringify({ v: 1, f: fingerprint, date, id })).toString("base64url") };
}

export class Lp2HealthService {
  private readonly activities: Lp2ActivityService;
  constructor(private readonly store: Lp2Store) { this.activities = new Lp2ActivityService(store); }
  private async sleepView(tx: SqlConnection, owner: string, id: string): Promise<SleepView> {
    const row = (await tx.query<SleepRow>(`SELECT ${metadataColumns},s.sleep_date::text AS sleep_date,s.timezone,s.sleep_minutes,s.quality,s.note,s.bed_activity_id FROM lp2.sleep_observations s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND s.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "睡眠の記録が見つかりません。", 404);
    let bed: BedActivityView | null = null;
    if (row.bed_activity_id !== null) {
      const value = await this.activities.getInTransaction(tx, owner, row.bed_activity_id);
      if (value.activity.time.kind !== "interval" || value.activity.activity_kind !== "bed_interval") fail("health_conflict", "就床区間の関連を確認してください。");
      const time = value.activity.time.kind === "interval" ? value.activity.time : fail("health_conflict", "就床区間の時刻を確認してください。");
      bed = { activity: { ...value.activity, status: statusOf(value.activity.status), time }, refs: value.refs };
    }
    return { sleep: { ...row, status: statusOf(row.status) }, bed, refs: [recordRef("sleep_observation", row), ...(bed?.refs ?? [])].sort((a, b) => compare(a.id, b.id)) };
  }
  private async measurementView(tx: SqlConnection, owner: string, id: string): Promise<MeasurementView> {
    const row = (await tx.query<MeasurementRow>(`SELECT ${metadataColumns},h.measured_on::text AS measured_on,extract(epoch FROM h.measured_at)::float8 AS measured_epoch,h.timezone,h.metric,h.value::text AS value,h.unit,h.method,h.source_label,h.note FROM lp2.health_measurements h JOIN lp2.records r USING(owner_id,id) WHERE h.owner_id=$1 AND h.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "計測の記録が見つかりません。", 404);
    const { measured_epoch, ...rest } = row;
    return { measurement: { ...rest, status: statusOf(row.status), value: Number(row.value), measured_at: measured_epoch === null ? null : formatZonedMinute(measured_epoch / 60, row.timezone) }, refs: [recordRef("health_measurement", row)] };
  }
  private editable(view: { refs: RecordRef[] }, current: MetadataRow, expected: RecordRef[]) {
    assertRevisions(view.refs, expected);
    if (current.status !== "active") fail("health_conflict", "取消済みの記録は変更できません。");
    assertRevisable(current.revision);
  }
  private async touch(tx: SqlConnection, owner: string, id: string, cancelled = false) {
    await tx.query(`UPDATE lp2.records SET revision=revision+1,updated_at=now()${cancelled ? ",status='cancelled'" : ""} WHERE owner_id=$1 AND id=$2`, [owner, id]);
  }
  async createSleep(owner: string, raw: unknown): Promise<SleepResult> {
    const parsed = parse(createSleepSchema, raw), input = { ...parsed, ...canonicalBed(parsed) };
    const { operation_key: _key, ...content } = input;
    return runCommand(this.store, owner, "sleep.create", input, tx => this.createSleepInTransaction(tx, owner, content));
  }
  /** Caller owns the transaction and operation (#200: an ingestion candidate is applied inside its own command). */
  async createSleepInTransaction(tx: SqlConnection, owner: string, raw: z.input<typeof sleepContent>): Promise<SleepResult> {
    const parsed = parse(sleepContent, raw), input = { ...parsed, ...canonicalBed(parsed) };
    const id = await registerRecord(tx, owner, "sleep_observation");
    const activity = input.bed === null ? null : await this.activities.createInTransaction(tx, owner, { title: null, activity_kind: "bed_interval", time: input.bed, domains: ["sleep"] });
    await tx.query("INSERT INTO lp2.sleep_observations(owner_id,id,sleep_date,timezone,sleep_minutes,quality,note,bed_activity_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [owner, id, input.sleep_date, input.timezone, input.sleep_minutes, input.quality, input.note, activity?.activity_id ?? null]);
    await replaceConfirmedDomains(tx, owner, id, ["sleep"]);
    return { sleep_id: id, ...(activity ? { activity_id: activity.activity_id } : {}), refs: (await this.sleepView(tx, owner, id)).refs };
  }
  async correctSleep(owner: string, raw: unknown): Promise<SleepResult> {
    const parsed = parse(correctSleepSchema, raw), input = { ...parsed, ...canonicalBed(parsed) };
    return runCommand(this.store, owner, "sleep.correct", input, tx => this.correctSleepInTransaction(tx, owner, input));
  }
  /** Caller owns the transaction and operation. */
  async correctSleepInTransaction(tx: SqlConnection, owner: string, raw: z.input<typeof correctSleepSchema>): Promise<SleepResult> {
    const parsed = parse(correctSleepSchema, raw), input = { ...parsed, ...canonicalBed(parsed) };
    const old = await this.sleepView(tx, owner, input.sleep_id); this.editable(old, old.sleep, input.expected_revisions);
    let activityId = old.sleep.bed_activity_id;
    if (input.bed === null) {
      if (old.bed?.activity.status === "active") await this.activities.cancelInTransaction(tx, owner, { activity_id: activityId!, expected_revisions: old.bed.refs });
      activityId = null;
    } else if (input.bed.kind === "keep") {
      if (input.sleep_date !== old.sleep.sleep_date || input.timezone !== old.sleep.timezone) fail("invalid_sleep_date", "就床区間を保持するときは睡眠日とタイムゾーンを変更できません。", 422);
    } else {
      const unchanged = old.bed !== null && Date.parse(old.bed.activity.time.start) === Date.parse(input.bed.start) && Date.parse(old.bed.activity.time.end) === Date.parse(input.bed.end) && old.bed.activity.time.timezone === input.bed.timezone;
      if (!unchanged) {
        const title = old.bed?.activity.title ?? null, domains = old.bed?.activity.domains ?? ["sleep"];
        if (old.bed?.activity.status === "active") await this.activities.correctInTransaction(tx, owner, { activity_id: activityId!, expected_revisions: old.bed.refs, title, activity_kind: "bed_interval", time: input.bed, domains });
        else activityId = (await this.activities.createInTransaction(tx, owner, { title, activity_kind: "bed_interval", time: input.bed, domains })).activity_id;
      }
    }
    if (input.sleep_minutes === null && input.quality === null && activityId === null) fail("invalid_input", "睡眠量・質・就床区間のうち一つ以上を記録してください。", 422);
    await tx.query("UPDATE lp2.sleep_observations SET sleep_date=$3,timezone=$4,sleep_minutes=$5,quality=$6,note=$7,bed_activity_id=$8 WHERE owner_id=$1 AND id=$2", [owner, input.sleep_id, input.sleep_date, input.timezone, input.sleep_minutes, input.quality, input.note, activityId]);
    await this.touch(tx, owner, input.sleep_id);
    return { sleep_id: input.sleep_id, ...(activityId ? { activity_id: activityId } : {}), refs: (await this.sleepView(tx, owner, input.sleep_id)).refs };
  }
  async cancelSleep(owner: string, raw: unknown): Promise<SleepResult> {
    const input = parse(cancelSleepSchema, raw);
    return runCommand(this.store, owner, "sleep.cancel", input, tx => this.cancelSleepInTransaction(tx, owner, input));
  }
  async cancelSleepInTransaction(tx: SqlConnection, owner: string, input: z.infer<typeof cancelSleepSchema>): Promise<SleepResult> {
    const old = await this.sleepView(tx, owner, input.sleep_id); this.editable(old, old.sleep, input.expected_revisions);
    if (old.bed?.activity.status === "active") await this.activities.cancelInTransaction(tx, owner, { activity_id: old.bed.activity.id, expected_revisions: old.bed.refs });
    await this.touch(tx, owner, input.sleep_id, true);
    return { sleep_id: input.sleep_id, ...(old.sleep.bed_activity_id ? { activity_id: old.sleep.bed_activity_id } : {}), refs: (await this.sleepView(tx, owner, input.sleep_id)).refs };
  }
  private async writeMeasurement(tx: SqlConnection, owner: string, id: string, input: z.infer<typeof measurementContent>, existing: boolean) {
    const values = [owner, id, input.measured_on, input.measured_at, input.timezone, input.metric, input.value, input.unit, input.method, input.source_label, input.note];
    if (existing) await tx.query("UPDATE lp2.health_measurements SET measured_on=$3,measured_at=$4,timezone=$5,metric=$6,value=$7,unit=$8,method=$9,source_label=$10,note=$11 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.health_measurements(owner_id,id,measured_on,measured_at,timezone,metric,value,unit,method,source_label,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", values);
  }
  async createMeasurement(owner: string, raw: unknown): Promise<MeasurementResult> {
    const input = normalizeMeasurement(parse(createMeasurementSchema, raw));
    const { operation_key: _key, ...content } = input;
    return runCommand(this.store, owner, "health.measurement.create", input, tx => this.createMeasurementInTransaction(tx, owner, content));
  }
  /** Caller owns the transaction and operation (#200). */
  async createMeasurementInTransaction(tx: SqlConnection, owner: string, raw: z.input<typeof measurementContent>): Promise<MeasurementResult> {
    const input = normalizeMeasurement(parse(measurementContent, raw));
    const id = await registerRecord(tx, owner, "health_measurement"); await this.writeMeasurement(tx, owner, id, input, false);
    return { measurement_id: id, refs: (await this.measurementView(tx, owner, id)).refs };
  }
  async correctMeasurement(owner: string, raw: unknown): Promise<MeasurementResult> {
    const input = normalizeMeasurement(parse(correctMeasurementSchema, raw));
    return runCommand(this.store, owner, "health.measurement.correct", input, tx => this.correctMeasurementInTransaction(tx, owner, input));
  }
  async correctMeasurementInTransaction(tx: SqlConnection, owner: string, raw: z.input<typeof correctMeasurementSchema>): Promise<MeasurementResult> {
    const input = normalizeMeasurement(parse(correctMeasurementSchema, raw));
    const old = await this.measurementView(tx, owner, input.measurement_id); this.editable(old, old.measurement, input.expected_revisions);
    await this.writeMeasurement(tx, owner, input.measurement_id, input, true); await this.touch(tx, owner, input.measurement_id);
    return { measurement_id: input.measurement_id, refs: (await this.measurementView(tx, owner, input.measurement_id)).refs };
  }
  async cancelMeasurement(owner: string, raw: unknown): Promise<MeasurementResult> {
    const input = parse(cancelMeasurementSchema, raw);
    return runCommand(this.store, owner, "health.measurement.cancel", input, tx => this.cancelMeasurementInTransaction(tx, owner, input));
  }
  async cancelMeasurementInTransaction(tx: SqlConnection, owner: string, input: z.infer<typeof cancelMeasurementSchema>): Promise<MeasurementResult> {
    const old = await this.measurementView(tx, owner, input.measurement_id); this.editable(old, old.measurement, input.expected_revisions);
    await this.touch(tx, owner, input.measurement_id, true);
    return { measurement_id: input.measurement_id, refs: (await this.measurementView(tx, owner, input.measurement_id)).refs };
  }
  /** The current record and refs, for a caller that corrects or cancels it in its own transaction (#200). */
  measurementInTransaction(tx: SqlConnection, owner: string, id: string): Promise<MeasurementView> { return this.measurementView(tx, owner, id); }
  sleepInTransaction(tx: SqlConnection, owner: string, id: string): Promise<SleepView> { return this.sleepView(tx, owner, id); }
  async sleepRefsInTransaction(tx: SqlConnection, owner: string, id: string): Promise<RecordRef[]> { return (await this.sleepView(tx, owner, id)).refs; }
  getSleep(owner: string, id: string): Promise<SleepView> { const normalized = parse(uuid, id); return this.store.read(owner, tx => this.sleepView(tx, owner, normalized)); }
  getMeasurement(owner: string, id: string): Promise<MeasurementView> { const normalized = parse(uuid, id); return this.store.read(owner, tx => this.measurementView(tx, owner, normalized)); }
  private listSetup(kind: "sleep" | "measurement", query: ListInput, owner: string) {
    const date = kind === "sleep" ? "s.sleep_date" : "s.measured_on", table = kind === "sleep" ? "sleep_observations" : "health_measurements";
    const values: unknown[] = [owner, query.from, query.to, query.status === "all" ? ["active", "cancelled"] : [query.status]];
    const base = `FROM lp2.${table} s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND ${date} BETWEEN $2::date AND $3::date AND r.status=ANY($4::text[])`;
    if (query.metric !== undefined) { values.push(query.metric); }
    const sql = base + (query.metric === undefined ? "" : " AND s.metric=$5");
    const cursor = conditions(kind, query);
    return { date, values, sql, cursor };
  }
  async listSleep(owner: string, raw: unknown): Promise<SleepPage> {
    const query = normalizeList(parse(sleepListSchema, raw)), setup = this.listSetup("sleep", query, owner);
    return this.store.read(owner, async tx => {
      const total = safeNumber((await tx.query<{ total: string }>(`SELECT count(*)::text AS total ${setup.sql}`, setup.values)).rows[0].total);
      const rows = await this.listIds(tx, setup, query.limit);
      const summaryRow = (await tx.query<{ recorded: string; minutes: string; unknown: string; quality_known: string; quality_unknown: string; cancelled: string; unconfirmed: string; bed_missing: string }>(`SELECT
        count(*) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed')::text AS recorded,
        COALESCE(sum(s.sleep_minutes) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed'),0)::text AS minutes,
        count(*) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed' AND s.sleep_minutes IS NULL)::text AS unknown,
        count(*) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed' AND s.quality IS NOT NULL)::text AS quality_known,
        count(*) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed' AND s.quality IS NULL)::text AS quality_unknown,
        count(*) FILTER(WHERE r.status<>'active')::text AS cancelled,
        count(*) FILTER(WHERE r.status='active' AND r.certainty<>'user_confirmed')::text AS unconfirmed,
        count(*) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed' AND NOT EXISTS(SELECT 1 FROM lp2.records br WHERE br.owner_id=s.owner_id AND br.id=s.bed_activity_id AND br.status='active' AND br.certainty='user_confirmed'))::text AS bed_missing
        ${setup.sql}`, setup.values)).rows[0];
      const bedMinutes = safeNumber((await tx.query<{ minutes: string }>(`WITH beds AS (SELECT a.start_at,a.end_at FROM lp2.activities a JOIN (SELECT s.bed_activity_id ${setup.sql} AND r.status='active' AND r.certainty='user_confirmed') chosen ON chosen.bed_activity_id=a.id
        WHERE a.owner_id=$1 AND EXISTS(SELECT 1 FROM lp2.records br WHERE br.owner_id=a.owner_id AND br.id=a.id AND br.status='active' AND br.certainty='user_confirmed')),
        ordered AS (SELECT start_at,end_at,max(end_at) OVER(ORDER BY start_at,end_at ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end FROM beds)
        SELECT (COALESCE(sum(extract(epoch FROM end_at-GREATEST(start_at,COALESCE(prior_end,start_at)))) FILTER(WHERE end_at>GREATEST(start_at,COALESCE(prior_end,start_at))),0)/60)::bigint::text AS minutes FROM ordered`, setup.values)).rows[0].minutes);
      const page = await this.makePage(tx, owner, query, setup, rows, total, "sleep");
      return { ...page, summary: { recorded_count: safeNumber(summaryRow.recorded), sleep_minutes_known: safeNumber(summaryRow.minutes), sleep_minutes_unknown_count: safeNumber(summaryRow.unknown), quality_known_count: safeNumber(summaryRow.quality_known), quality_unknown_count: safeNumber(summaryRow.quality_unknown), bed_interval_union_minutes: bedMinutes, bed_missing_or_excluded_count: safeNumber(summaryRow.bed_missing), excluded: { cancelled: safeNumber(summaryRow.cancelled), not_user_confirmed: safeNumber(summaryRow.unconfirmed) } } };
    });
  }
  async listMeasurements(owner: string, raw: unknown): Promise<MeasurementPage> {
    const query = normalizeList(parse(measurementListSchema, raw)), setup = this.listSetup("measurement", query, owner);
    return this.store.read(owner, async tx => {
      const summary = (await tx.query<{ total: string; recorded: string; cancelled: string; unconfirmed: string }>(`SELECT count(*)::text AS total,count(*) FILTER(WHERE r.status='active' AND r.certainty='user_confirmed')::text AS recorded,count(*) FILTER(WHERE r.status<>'active')::text AS cancelled,count(*) FILTER(WHERE r.status='active' AND r.certainty<>'user_confirmed')::text AS unconfirmed ${setup.sql}`, setup.values)).rows[0];
      return { ...await this.makePage(tx, owner, query, setup, await this.listIds(tx, setup, query.limit), safeNumber(summary.total), "measurement"), summary: { recorded_count: safeNumber(summary.recorded), excluded: { cancelled: safeNumber(summary.cancelled), not_user_confirmed: safeNumber(summary.unconfirmed) } } };
    });
  }
  private async listIds(tx: SqlConnection, setup: ReturnType<Lp2HealthService["listSetup"]>, limit: number) {
    const values = [...setup.values]; let where = "";
    if (setup.cursor.after) { values.push(setup.cursor.after.date, setup.cursor.after.id); where = ` AND (${setup.date},s.id)<($${values.length - 1}::date,$${values.length}::uuid)`; }
    values.push(limit + 1);
    return (await tx.query<{ id: string; date: string }>(`SELECT s.id,${setup.date}::text AS date ${setup.sql}${where} ORDER BY ${setup.date} DESC,s.id DESC LIMIT $${values.length}`, values)).rows;
  }
  private async makePage<K extends "sleep" | "measurement">(tx: SqlConnection, owner: string, query: ListInput, setup: ReturnType<Lp2HealthService["listSetup"]>, rows: { id: string; date: string }[], total: number, kind: K): Promise<{ period: { from: string; to: string; timezone: string }; items: (K extends "sleep" ? SleepView : MeasurementView)[]; total: number; has_more: boolean; next_cursor: string | null }> {
    const selected = rows.slice(0, query.limit), last = selected[selected.length - 1], has_more = rows.length > query.limit;
    const items = [];
    for (const row of selected) items.push(kind === "sleep" ? await this.sleepView(tx, owner, row.id) : await this.measurementView(tx, owner, row.id));
    return { period: { from: query.from, to: query.to, timezone: query.tz }, items: items as (K extends "sleep" ? SleepView : MeasurementView)[], total, has_more, next_cursor: has_more && last ? setup.cursor.encode(last.date, last.id) : null };
  }
}
