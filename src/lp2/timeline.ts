import { displayAllowedSql } from "./settings-display";
import { createHash } from "node:crypto";
import { z } from "zod";
import { domains, type ActivityKind, type Domain, type Lp2Store, type RecordRef } from "./types";
import { canonical, fail, parse } from "./kernel";
import { confirmedDomains } from "./fields";
import { protectedOverlapCondition, type ScheduleOccupancy } from "./schedule";
import { canonicalTimezone, checkLocalDate, dateToMinute, dayWindows, formatZonedMinute, localDateAt, maximumIntervalMinutes, maximumPeriodDays, minuteMs } from "./time";

// Bounded, chronological preview of Activities and plans for list screens. It never
// aggregates: time totals stay with the time-summary Query.
export const timelineStatuses = ["active", "cancelled", "all"] as const;
export const defaultTimelineLimit = 30;
export const maximumTimelineLimit = 100;
const recordTypes = ["activity", "schedule"] as const;
export const timelineOccupancies = ["reserved", "background"] as const;
export const timelineQuerySchema = z.object({
  from: z.string().max(10), to: z.string().max(10), tz: z.string().max(64),
  domains: z.array(z.enum(domains)).min(1).max(7).transform(v => [...new Set(v)].sort()).optional(),
  status: z.enum(timelineStatuses).default("active"),
  // Only these record types, e.g. plans alone; omitted means both.
  types: z.array(z.enum(recordTypes)).min(1).max(2).transform(v => [...new Set(v)].sort()).optional(),
  // Plans of one occupancy only (#97), so plans that occupy no time never push reserved ones off a page.
  // "background" means every plan that occupies no time: work backgrounds and protected slots alike.
  // Allowed only with types=[schedule]: an Activity has no occupancy. Omitted means all plans.
  occupancy: z.enum(timelineOccupancies).optional(),
  limit: z.number().int().min(1).max(maximumTimelineLimit).default(defaultTimelineLimit),
  cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
}).strict().refine(q => q.occupancy === undefined || (q.types?.length === 1 && q.types[0] === "schedule"), { message: "occupancy requires types=[schedule]", path: ["occupancy"] });
// The cursor is the last returned sort key plus a fingerprint of the conditions it belongs to.
const cursorSchema = z.object({
  v: z.literal(1), f: z.string().regex(/^[0-9a-f]{16}$/),
  k: z.tuple([z.number().int().min(-1e10).max(1e10), z.union([z.literal(0), z.literal(1)]), z.enum(recordTypes), z.uuid().transform(v => v.toLowerCase())]),
}).strict();
type SortKey = z.infer<typeof cursorSchema>["k"];

export type TimelineTime =
  | { kind: "interval"; start: string; end: string; timezone: string; minutes: number }
  | { kind: "duration"; local_date: string; duration_minutes: number }
  | { kind: "unknown"; local_date: string }
  | { kind: "date"; local_date: string; estimated_minutes: number | null };
export interface TimelineItem {
  type: "activity" | "schedule"; id: string; revision: number; status: string; certainty: string;
  title: string | null; activity_kind: ActivityKind | null; time: TimelineTime; domains: Domain[];
  /** A plan's occupancy: reserved time, or a work background or protected slot that reserves none (#97); null for an Activity. */
  occupancy: ScheduleOccupancy | null;
  /** An active reserved interval plan that overlaps an active protected slot (#97); false for other plans, null for an Activity. */
  protected_overlap: boolean | null;
  /** Calendar date in the display zone where the item is listed: the interval's first in-period minute, or the fixed local_date. */
  day: string; ref: RecordRef;
}
interface Row {
  type: "activity" | "schedule"; id: string; sort_minute: number; rank: 0 | 1; title: string | null; activity_kind: ActivityKind | null; time_kind: string;
  start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; minutes: number | null;
  status: string; revision: number; certainty: string; domains: Domain[]; occupancy: ScheduleOccupancy | null; protected_overlap: boolean | null;
}

const invalid = (code: string, message: string) => fail(code, message, 422);
const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
const minutesOf = (seconds: number | null) => seconds === null ? null : seconds / 60;
const encodeCursor = (fingerprint: string, key: SortKey) => Buffer.from(JSON.stringify({ v: 1, f: fingerprint, k: key })).toString("base64url");
function decodeCursor(text: string, fingerprint: string): SortKey {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")); } catch { return invalid("invalid_cursor", "続きの位置を確認できません。最初から読み込み直してください。"); }
  const parsed = cursorSchema.safeParse(value);
  // A cursor from other conditions would skip or repeat records, so it is refused rather than reinterpreted.
  if (!parsed.success || parsed.data.f !== fingerprint) return invalid("invalid_cursor", "続きの位置を確認できません。最初から読み込み直してください。");
  return parsed.data.k;
}

export class Lp2TimelineService {
  constructor(private readonly store: Lp2Store) {}
  /**
   * Records overlapping [start(from), start(to+1)) in the display zone: intervals by their instants,
   * duration/unknown/date records by their fixed local_date. Ordered by (sort minute, rank, type, id),
   * where a dated record sorts at the start of its local day before intervals starting at that minute.
   */
  async timeline(owner: string, raw: unknown, surface?: "home") {
    const query = parse(timelineQuerySchema, raw);
    const from = checkLocalDate(query.from), to = checkLocalDate(query.to), timezone = canonicalTimezone(query.tz);
    if (from > to || (dateToMinute(to) - dateToMinute(from)) / 1440 + 1 > maximumPeriodDays) invalid("invalid_period", "期間は開始日から366日以内で指定してください。");
    const filter = query.domains ?? null;
    const statuses = query.status === "all" ? ["active", "cancelled"] : [query.status];
    const fingerprint = createHash("sha256").update(canonical({ from, to, timezone, domains: filter, status: query.status, ...(query.types ? { types: query.types } : {}), ...(query.occupancy ? { occupancy: query.occupancy } : {}) })).digest("hex").slice(0, 16);
    const after = query.cursor === undefined ? null : decodeCursor(query.cursor, fingerprint);
    const windows = dayWindows(from, to, timezone);
    const periodStart = windows[0].start, periodEnd = windows[windows.length - 1].end;

    const values: unknown[] = [owner];
    const p = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const lookback = p(iso(periodStart - maximumIntervalMinutes)), end = p(iso(periodEnd)), start = p(iso(periodStart));
    const days = p(windows.map(w => w.date)), starts = p(windows.map(w => w.start)), status = p(statuses);
    const domainCondition = (alias: string) => (surface ? ` AND ${displayAllowedSql(alias, surface)}` : "") + (filter === null ? "" : ` AND EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=${alias}.owner_id AND d.record_id=${alias}.id AND d.confirmed AND d.domain=ANY(${p(filter)}::text[]))`);
    const occupancyCondition = query.occupancy === undefined ? "" : query.occupancy === "reserved" ? " AND s.occupancy='reserved'" : " AND s.occupancy<>'reserved'";
    const branch = (type: "activity" | "schedule", table: string, alias: string, datedKind: string, extra = "") => `
      SELECT '${type}'::text AS type,${alias}.id,floor(extract(epoch FROM ${alias}.start_at)/60)::float8 AS sort_minute,1 AS rank
        FROM lp2.${table} ${alias} JOIN lp2.records r ON r.owner_id=${alias}.owner_id AND r.id=${alias}.id
        WHERE ${alias}.owner_id=$1 AND ${alias}.time_kind='interval' AND ${alias}.start_at>=${lookback}::timestamptz AND ${alias}.start_at<${end}::timestamptz AND ${alias}.end_at>${start}::timestamptz
          AND r.status=ANY(${status}::text[])${domainCondition(alias)}${extra}
      UNION ALL
      SELECT '${type}'::text,${alias}.id,w.start_minute,0
        FROM lp2.${table} ${alias} JOIN lp2.records r ON r.owner_id=${alias}.owner_id AND r.id=${alias}.id
        JOIN unnest(${days}::date[],${starts}::float8[]) AS w(local_day,start_minute) ON w.local_day=${alias}.local_date
        WHERE ${alias}.owner_id=$1 AND ${alias}.time_kind${datedKind} AND r.status=ANY(${status}::text[])${domainCondition(alias)}${extra}`;
    const cursorCondition = after === null ? "" : `WHERE (k.sort_minute,k.rank,k.type,k.id)>(${p(after[0])}::float8,${p(after[1])}::int,${p(after[2])}::text,${p(after[3])}::uuid)`;
    // One more than the page tells whether another page exists without counting the rest.
    const limit = p(query.limit + 1);
    const types = query.types ?? recordTypes;
    const branches = [...(types.includes("activity") ? [branch("activity", "activities", "a", "<>'interval'")] : []), ...(types.includes("schedule") ? [branch("schedule", "schedules", "s", "='date'", occupancyCondition)] : [])];
    const sql = `WITH k AS (${branches.join(" UNION ALL ")}),
      page AS (SELECT * FROM k ${cursorCondition} ORDER BY sort_minute,rank,type,id LIMIT ${limit}::int)
      SELECT p.type,p.id,p.sort_minute,p.rank,COALESCE(a.title,s.title) AS title,a.activity_kind,COALESCE(a.time_kind,s.time_kind) AS time_kind,
        extract(epoch FROM COALESCE(a.start_at,s.start_at))::float8 AS start_epoch,extract(epoch FROM COALESCE(a.end_at,s.end_at))::float8 AS end_epoch,
        COALESCE(a.timezone,s.timezone) AS timezone,COALESCE(a.local_date,s.local_date)::text AS local_date,COALESCE(a.duration_minutes,s.estimated_minutes) AS minutes,s.occupancy,
        CASE WHEN p.type='activity' THEN NULL WHEN s.occupancy='reserved' AND s.time_kind='interval' AND r.status='active'
          THEN EXISTS(SELECT 1 FROM lp2.schedules ps WHERE ${protectedOverlapCondition("$1", "s.start_at", "s.end_at")}) ELSE false END AS protected_overlap,
        r.status,r.revision,r.certainty,${confirmedDomains("r")} AS domains
      FROM page p JOIN lp2.records r ON r.owner_id=$1 AND r.id=p.id
      LEFT JOIN lp2.activities a ON p.type='activity' AND a.owner_id=$1 AND a.id=p.id
      LEFT JOIN lp2.schedules s ON p.type='schedule' AND s.owner_id=$1 AND s.id=p.id
      ORDER BY p.sort_minute,p.rank,p.type,p.id`;
    const rows = (await this.store.read(owner, tx => tx.query<Row>(sql, values))).rows;
    const has_more = rows.length > query.limit;
    const page = rows.slice(0, query.limit);
    const items = page.map(row => this.item(row, periodStart, timezone));
    const last = page[page.length - 1];
    return {
      period: { from, to, timezone }, conditions: { status: query.status, domain_filter: filter, domains: "confirmed" }, limit: query.limit,
      items, has_more, next_cursor: has_more && last ? encodeCursor(fingerprint, [last.sort_minute, last.rank, last.type, last.id]) : null,
    };
  }
  private item(row: Row, periodStart: number, timezone: string): TimelineItem {
    let time: TimelineTime, day: string;
    if (row.time_kind === "interval") {
      const start = minutesOf(row.start_epoch)!, end = minutesOf(row.end_epoch)!;
      time = { kind: "interval", start: formatZonedMinute(start, row.timezone!), end: formatZonedMinute(end, row.timezone!), timezone: row.timezone!, minutes: end - start };
      day = localDateAt(Math.max(start, periodStart), timezone);
    } else {
      day = row.local_date!;
      time = row.time_kind === "date" ? { kind: "date", local_date: day, estimated_minutes: row.minutes }
        : row.time_kind === "duration" ? { kind: "duration", local_date: day, duration_minutes: row.minutes! } : { kind: "unknown", local_date: day };
    }
    return {
      type: row.type, id: row.id, revision: row.revision, status: row.status, certainty: row.certainty, title: row.title,
      activity_kind: row.type === "activity" ? row.activity_kind : null, time, domains: row.domains, occupancy: row.type === "schedule" ? row.occupancy : null,
      protected_overlap: row.type === "schedule" ? row.protected_overlap === true : null, day, ref: { type: row.type, id: row.id, revision: row.revision },
    };
  }
}
