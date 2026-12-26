import { displayAllowedSql } from "./settings-display";
import { Lp2SettingsService } from "./settings";
import { createHash } from "node:crypto";
import { z } from "zod";
import { structuredSearchQuery, reviewQuery, type ReviewFamilies, type SearchItem, type SearchPage, type ReviewGoal } from "../contracts/lp2-review-search";
import { decimalToScaled, scaledToDecimal } from "./quantities";
import { Lp2ActivityService } from "./activity";
import { canonical, fail, parse } from "./kernel";
import { detailTypes } from "./schema";
import { canonicalTimezone, checkLocalDate, dayWindows, minuteMs, dateToMinute, maximumPeriodDays } from "./time";
import type { Lp2Store, SqlConnection } from "./types";

const paths: Record<string, string> = { activity: "/records/activity/", schedule: "/records/schedule/", task: "/records/task/", routine: "/records/routine/", context: "/records/context/", goal: "/records/goal/", procedure: "/records/procedure/", purchase: "/records/purchase/", product: "/manage/products?id=", owned_item: "/records/owned-item/", outfit: "/records/outfit/", wear: "/records/wear/", care: "/records/care/", work_session: "/records/work/", learning_session: "/records/learning/", learning_material: "/records/learning-material/", exercise_menu: "/records/exercise-menu/", exercise_entry: "/records/exercise/", sleep_observation: "/records/sleep/", health_measurement: "/records/measurement/", household_chore: "/records/household-chore/",
  food_entry: "/domains/food?entry=", transaction: "/manage/money?f-kind=transactions&f-status=all&f-id=", account: "/manage/money?f-kind=accounts&f-status=all&f-id=", finance_bill: "/manage/money?f-kind=bills&f-status=all&f-id=", finance_budget: "/manage/money?f-kind=budgets&f-status=all&f-id=", finance_contract: "/manage/money?f-kind=contracts&f-status=all&f-id=" };
// The registry supplies only physical typed tables. No user-controlled identifier is interpolated.
const branches = Object.entries(detailTypes).map(([table, type]) => `SELECT '${type}'::text AS type,d.id,d.owner_id,to_jsonb(d) AS data FROM lp2.${table} d WHERE d.owner_id=$1`).join(" UNION ALL ");
const moneyTypes = ["transaction", "allocation", "account_posting", "transaction_domain_allocation", "finance_budget", "finance_bill", "bill_match", "purchase_line"].map(t => `'${t}'`).join(",");
// Families whose title and date live in a versioned or detail table are joined by type, never guessed from JSON keys.
const base = `WITH facts AS (${branches}), searchable AS (
 SELECT r.*,f.type,COALESCE(fv.title,td.title,tp.title,f.data->>'title',f.data->>'name',CASE WHEN f.type='household_consumption' THEN (f.data->>'product_name')||'の実消費' END,f.data->>'content',f.type) AS title,
 concat_ws(' ',fv.note,f.data->>'content',f.data->>'note',f.data->>'understanding_note',f.data->>'result_note',f.data->>'material_title',f.data->>'category',CASE WHEN f.type='product' THEN (SELECT string_agg(ap.name || '（統合元）',' ' ORDER BY ap.name,ap.id) FROM lp2.product_lifecycle al JOIN lp2.products ap ON ap.owner_id=al.owner_id AND ap.id=al.product_id WHERE al.owner_id=f.owner_id AND al.canonical_id=f.id) END,CASE WHEN f.type='product' THEN (SELECT '統合先: ' || cp.name FROM lp2.product_lifecycle cl JOIN lp2.products cp ON cp.owner_id=cl.owner_id AND cp.id=cl.canonical_id WHERE cl.owner_id=f.owner_id AND cl.product_id=f.id) END) AS snippet,
 COALESCE(fv.occurred_on::text,td.occurred_on::text,CASE WHEN f.data->>'kind'='expense' THEN tp.purchased_on::text END,f.data->>'local_date',(COALESCE(f.data->>'start_at',a.start_at::text)::timestamptz AT TIME ZONE $2)::date::text,a.local_date::text,
 f.data->>'sleep_date',f.data->>'purchased_on',f.data->>'recorded_on',f.data->>'measured_on',f.data->>'worn_on',f.data->>'performed_on',f.data->>'intended_on',f.data->>'target_on',f.data->>'acquired_on',
 f.data->>'occurred_on',f.data->>'observed_on',f.data->>'paid_on',f.data->>'due_on',f.data->>'from_on') AS day,
 COALESCE(f.data->>'context_id',f.data->>'project_id') AS context_id,
 COALESCE((f.data->>'start_at')::timestamptz,a.start_at) AS span_start,COALESCE((f.data->>'end_at')::timestamptz,a.end_at) AS span_end,
 CASE WHEN f.type='household_consumption' THEN f.data->>'chore_id' ELSE COALESCE(f.data->>'purchase_id',f.data->>'goal_id',f.data->>'procedure_id',f.data->>'product_id',f.data->>'owned_item_id',f.data->>'bill_id',f.data->>'transaction_id') END AS parent_id,
 f.data->>'activity_id' AS activity_id,f.data->>'material_title' AS material_title,
 COALESCE(fe.kind,CASE WHEN f.type='schedule' AND f.data->>'occupancy'<>'reserved' THEN f.data->>'occupancy' END,f.data->>'kind',f.data->>'movement_kind') AS subtype,
 CASE WHEN f.type IN (${moneyTypes}) THEN (f.data->>'amount')::numeric::bigint::text END AS amount,
 ARRAY(SELECT DISTINCT da.domain FROM lp2.domain_assignments da WHERE da.owner_id=r.owner_id AND da.record_id IN (r.id,a.id) AND da.confirmed ORDER BY da.domain) AS domains
 FROM facts f JOIN lp2.records r ON r.owner_id=f.owner_id AND r.id=f.id
 LEFT JOIN lp2.activities a ON a.owner_id=f.owner_id AND a.id=(f.data->>'activity_id')::uuid
 LEFT JOIN lp2.food_entries fe ON f.type='food_entry' AND fe.owner_id=f.owner_id AND fe.id=f.id
 LEFT JOIN lp2.food_versions fv ON f.type='food_entry' AND fv.owner_id=f.owner_id AND fv.entry_id=f.id AND fv.revision=r.revision
 LEFT JOIN lp2.finance_transaction_details td ON f.type='transaction' AND td.owner_id=f.owner_id AND td.id=f.id
 LEFT JOIN lp2.purchases tp ON f.type='transaction' AND tp.owner_id=f.owner_id AND tp.id=(f.data->>'purchase_id')::uuid
)`;
const cursorSchema = z.object({ f: z.string(), id: z.uuid() }).strict();
/** Deadlines page by when they fall (an unknown deadline last), then type, then id, so equal times keep one order across runs (#231 A09). */
const deadlineCursorSchema = z.object({ f: z.string(), at: z.string().max(64), type: z.enum(["task", "procedure", "schedule", "finance_bill"]), id: z.uuid() }).strict();
function invalidCursor(): never { return fail("invalid_cursor", "検索条件が変わりました。最初から読み直してください。", 422); }
export function reviewPeriod(anchor: string, period: "week" | "month") {
  checkLocalDate(anchor);
  const d = new Date(`${anchor}T00:00:00Z`);
  if (period === "month") d.setUTCDate(1); else d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  const from = d.toISOString().slice(0, 10);
  if (period === "month") d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + 7);
  const next = d.toISOString().slice(0, 10); d.setUTCDate(d.getUTCDate() - 1);
  const to = d.toISOString().slice(0, 10); checkLocalDate(from); checkLocalDate(to); checkLocalDate(next);
  return { from, to, next };
}
type StructuredConditions = Omit<z.infer<typeof structuredSearchQuery>, "q" | "limit" | "cursor">;
const conditionsQuery = structuredSearchQuery.omit({ q: true, limit: true, cursor: true });
/** Checks the structured conditions every search shares and returns the canonical time zone. */
function checkConditions(q: StructuredConditions) {
  const timezone = canonicalTimezone(q.tz);
  if (q.type && !(Object.values(detailTypes) as string[]).includes(q.type)) fail("invalid_input", "記録の種類を確認してください。", 422);
  if (q.from) checkLocalDate(q.from); if (q.to) checkLocalDate(q.to);
  if (q.from && q.to && q.from > q.to) fail("invalid_period", "期間の順序を確認してください。", 422);
  return timezone;
}
/**
 * The canonical WHERE of a search over `searchable s`: owner, display settings, status, type, certainty, the optional q
 * substring, domain, context and period/undated. $1 is the owner and $2 the time zone (the base CTE uses both); every
 * request value is a parameter appended through p.
 */
function conditionsWhere(q: StructuredConditions & { q?: string }, timezone: string, p: (v: unknown) => string) {
  const where = ["s.owner_id=$1", displayAllowedSql("s", "search"), "s.type<>'owner_settings'"];
  if (q.status !== "all") where.push(`s.status=${p(q.status)}`);
  if (q.type) where.push(`s.type=${p(q.type)}`);
  if (q.certainty) where.push(`s.certainty=${p(q.certainty)}`);
  if (q.q) where.push(`strpos(lower(s.title || ' ' || s.snippet),lower(${p(q.q)}))>0`);
  if (q.domain === "unclassified") where.push("cardinality(s.domains)=0");
  else if (q.domain) where.push(`${p(q.domain)}=ANY(s.domains)`);
  if (q.context) { const context = p(q.context); where.push(`(s.context_id=${context} OR EXISTS(SELECT 1 FROM lp2.context_record_links c WHERE c.owner_id=$1 AND c.context_id=${context}::uuid AND c.record_id IN (s.id,s.activity_id::uuid)))`); }
  const dates: string[] = [], spans: string[] = [];
  if (q.from) { dates.push(`s.day>=${p(q.from)}`); spans.push(`s.span_end>${p(new Date(dayWindows(q.from, q.from, timezone)[0].start * minuteMs).toISOString())}::timestamptz`); }
  if (q.to) { dates.push(`s.day<=${p(q.to)}`); spans.push(`s.span_start<${p(new Date(dayWindows(q.to, q.to, timezone)[0].end * minuteMs).toISOString())}::timestamptz`); }
  if (dates.length) where.push(`((s.span_start IS NULL AND (${dates.join(" AND ")})) OR (s.span_start IS NOT NULL AND ${spans.join(" AND ")})${q.undated ? " OR (s.day IS NULL AND s.span_start IS NULL)" : ""})`); else if (!q.undated) where.push("s.day IS NOT NULL");
  return where;
}
/** The columns a search item is built from; title and snippet are cut to 500 characters for display. */
const itemColumns = "s.type,s.id,s.revision,left(s.title,500) AS title,left(s.snippet,500) AS snippet,s.day,s.status,s.certainty,s.domains,s.source_item_id,s.activity_id,s.material_title,s.parent_id,s.subtype,s.amount";
/** A complete SELECT and its parameters ($1..$values.length); a caller appends its own parameters after them. */
export interface EligibleSearchRowsSql { sql: string; values: unknown[] }
/** One row of eligibleSearchRowsSql: the search item columns, plus the untruncated text q matches and the record's updated_at. */
export interface EligibleSearchRow { type: string; id: string; revision: number; title: string; snippet: string; full_title: string; full_snippet: string; updated_at: Date;
  day: string | null; status: string; certainty: string; domains: string[]; source_item_id: string | null; activity_id: string | null; material_title: string | null; parent_id: string | null; subtype: string | null; amount: string | null }
/**
 * The canonical rows a structured search without q may show to the owner (owner, display settings, status, type,
 * certainty, domain, context, period/undated), as SQL to compose inside another query, e.g.
 * `WITH eligible AS (${sql}) SELECT ... FROM eligible e JOIN ...`. The conditions are validated like search's and q,
 * limit and cursor are refused. The rows are unordered and unpaged; search applies the very same conditions.
 */
export function eligibleSearchRowsSql(owner: string, raw: unknown): EligibleSearchRowsSql {
  const q = parse(conditionsQuery, raw), timezone = checkConditions(q);
  const values: unknown[] = [owner, timezone], p = (v: unknown) => { values.push(v); return `$${values.length}`; };
  const where = conditionsWhere(q, timezone, p);
  return { sql: `${base} SELECT ${itemColumns},s.title AS full_title,s.snippet AS full_snippet,s.updated_at FROM searchable s WHERE ${where.join(" AND ")}`, values };
}
export class Lp2ReviewSearchService {
  constructor(private readonly store: Lp2Store) {}
  async search(owner: string, raw: unknown): Promise<SearchPage> {
    const q = parse(structuredSearchQuery, raw), timezone = checkConditions(q);
    // A settings change invalidates continuation: the visible set it paged through is no longer the same.
    const fingerprint = createHash("sha256").update(canonical({ owner, settings_revision: (await new Lp2SettingsService(this.store).get(owner)).revision, ...q, tz: timezone, cursor: undefined })).digest("hex");
    let after: string | null = null;
    if (q.cursor) { try { const c = cursorSchema.parse(JSON.parse(Buffer.from(q.cursor, "base64url").toString())); if (c.f !== fingerprint) invalidCursor(); after = c.id; } catch { invalidCursor(); } }
    const values: unknown[] = [owner, timezone], p = (v: unknown) => { values.push(v); return `$${values.length}`; };
    const where = conditionsWhere(q, timezone, p);
    if (after) where.push(`s.id>${p(after)}::uuid`);
    const rows = (await this.store.read(owner, tx => tx.query<Omit<SearchItem, "href" | "date"> & { day: string | null; parent_id: string | null }>(`${base} SELECT ${itemColumns} FROM searchable s WHERE ${where.join(" AND ")} ORDER BY s.id LIMIT ${p(q.limit + 1)}::int`, values))).rows;
    const parentPaths: Record<string, string> = { purchase_line: paths.purchase, goal_progress: paths.goal, goal_milestone: paths.goal, procedure_step: paths.procedure, stock_movement: "/manage/inventory/", stock_observation: "/manage/inventory/", inventory_state: "/manage/inventory/",
      allocation: paths.transaction, account_posting: paths.transaction, transaction_domain_allocation: paths.transaction, bill_match: paths.finance_bill, household_consumption: paths.household_chore };
    const items = rows.slice(0, q.limit).map(({ day, parent_id, ...r }) => ({ ...r, date: day, href: paths[r.type] ? paths[r.type] + r.id : parentPaths[r.type] && parent_id ? parentPaths[r.type] + parent_id : null }));
    return { items, limit: q.limit, has_more: rows.length > q.limit, next_cursor: rows.length > q.limit ? Buffer.from(JSON.stringify({ f: fingerprint, id: items.at(-1)!.id })).toString("base64url") : null };
  }
  async review(owner: string, raw: unknown) {
    const q = parse(reviewQuery, raw), period = reviewPeriod(q.anchor, q.period), timezone = canonicalTimezone(q.tz);
    return this.store.read(owner, async tx => {
      // Reuse the canonical time computation and the same committed snapshot.
      const snapshot: Lp2Store = { ...this.store, initialize: async () => {}, close: async () => {}, transact: async () => fail("read_only", "読み取り専用です。"), read: async (_owner, fn) => fn(tx), query: async (_owner, sql, values) => tx.query(sql, values) };
      const time = await new Lp2ActivityService(snapshot).timeSummary(owner, { from: period.from, to: period.to, tz: timezone });
      // The very Activities behind the counted time, so the review opens the same records it counted.
      const countedIds = time.records.map(record => record.id);
      const counted = (await tx.query<{ id: string; revision: number; title: string | null }>(`SELECT a.id,r.revision,a.title FROM lp2.activities a JOIN lp2.records r USING(owner_id,id)
        WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) ORDER BY COALESCE(a.start_at,a.local_date::timestamp AT TIME ZONE $3),a.id LIMIT 30`, [owner, countedIds, timezone])).rows;
      const learning = await new Lp2ReviewSearchService(snapshot).search(owner, { type: "learning_session", from: period.from, to: period.to, tz: timezone, undated: false, status: "active" });
      const goals = (await tx.query<ReviewGoal>(`SELECT g.id,g.title,g.state,g.goal_kind,g.target_quantity::float8,g.measure_unit,p.value::float8,p.recorded_on::text,p.id AS progress_id
        FROM lp2.goals g JOIN lp2.records r ON r.owner_id=g.owner_id AND r.id=g.id
        LEFT JOIN LATERAL (SELECT p.* FROM lp2.goal_progress p JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id
          WHERE p.owner_id=g.owner_id AND p.goal_id=g.id AND p.unit=g.measure_unit AND p.recorded_on<=$2::date AND pr.status='active' AND pr.certainty='user_confirmed'
          ORDER BY p.recorded_on DESC,pr.created_at DESC,p.id DESC LIMIT 1) p ON true
        WHERE g.owner_id=$1 AND r.status='active' ORDER BY g.id LIMIT 31`, [owner, period.to])).rows;
      const families = await this.families(tx, owner, period.from, period.to);
      return { period: { ...period, kind: q.period, timezone }, time, counted: { items: counted, total: countedIds.length }, learning, goals: { items: goals.slice(0, 30), has_more: goals.length > 30 }, families, completeness: "記録された範囲のみ。未記録を0・未達としません。時間だけで理解や目標達成を判定しません。" };
    });
  }
  /** Specialist facts of the period from their own canonical tables, each counted once; time stays the Activity summary's. */
  private async families(tx: SqlConnection, owner: string, from: string, to: string): Promise<ReviewFamilies> {
    const food = (await tx.query<{ kind: string; count: string; carried_out: string; undated: string }>(`SELECT e.kind,count(*) FILTER(WHERE v.occurred_on BETWEEN $2::date AND $3::date)::text AS count,
      count(*) FILTER(WHERE e.kind='plan' AND v.occurred_on BETWEEN $2::date AND $3::date AND EXISTS(SELECT 1 FROM lp2.food_entries f JOIN lp2.records fr ON fr.owner_id=f.owner_id AND fr.id=f.id JOIN lp2.food_versions fv ON fv.owner_id=f.owner_id AND fv.entry_id=f.id AND fv.revision=fr.revision WHERE f.owner_id=e.owner_id AND fr.status='active' AND fv.plan_id=e.id))::text AS carried_out,
      count(*) FILTER(WHERE v.occurred_on IS NULL AND e.kind IN ('cooking','intake'))::text AS undated
      FROM lp2.food_entries e JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
      WHERE e.owner_id=$1 AND r.status='active' AND e.kind IN ('cooking','intake','plan') GROUP BY e.kind`, [owner, from, to])).rows;
    const counted = (kind: string) => Number(food.find(row => row.kind === kind)?.count ?? 0);
    // Bounded lists carry their full totals so a capped page is shown as partial, with a link to the complete list.
    const consumptions = (await tx.query<{ product_id: string; name: string; unit: string; known_quantity: string; unknown_count: string; count: string; total: string; product_total: string }>(`SELECT c.product_id,min(c.product_name) AS name,min(c.unit) AS unit,COALESCE(sum(m.quantity),0)::text AS known_quantity,count(*) FILTER(WHERE m.quantity IS NULL)::text AS unknown_count,count(*)::text AS count,(sum(count(*)) OVER ())::text AS total,(count(*) OVER ())::text AS product_total
      FROM lp2.household_consumptions c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id JOIN lp2.stock_movements m ON m.owner_id=c.owner_id AND m.id=c.movement_id
      WHERE c.owner_id=$1 AND r.status='active' AND c.occurred_on BETWEEN $2::date AND $3::date GROUP BY c.product_id ORDER BY min(c.product_name),c.product_id LIMIT 50`, [owner, from, to])).rows;
    // A purchase date is the occurrence of the original expense only; an undated refund stays undated.
    const money = (await tx.query<{ income: string; spending: string; undated: string }>(`WITH t AS (SELECT t.kind,t.amount::bigint::numeric AS amount,COALESCE(d.occurred_on,CASE WHEN t.kind='expense' THEN p.purchased_on END) AS fact_on FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id
      LEFT JOIN lp2.finance_transaction_details d ON d.owner_id=t.owner_id AND d.id=t.id LEFT JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id WHERE t.owner_id=$1 AND r.status='active')
      SELECT COALESCE(sum(amount) FILTER(WHERE kind='income' AND fact_on BETWEEN $2::date AND $3::date),0)::text AS income,
      COALESCE(sum(CASE WHEN kind='expense' THEN amount WHEN kind='refund' THEN -amount ELSE 0 END) FILTER(WHERE fact_on BETWEEN $2::date AND $3::date),0)::text AS spending,
      count(*) FILTER(WHERE fact_on IS NULL AND kind<>'transfer')::text AS undated FROM t`, [owner, from, to])).rows[0];
    const bills = (await tx.query<{ id: string; title: string; due_on: string | null; outstanding_amount: string; total: string }>(`SELECT b.id,b.title,b.due_on::text,(b.amount::bigint::numeric-m.paid)::text AS outstanding_amount,(count(*) OVER ())::text AS total FROM lp2.finance_bills b JOIN lp2.records r ON r.owner_id=b.owner_id AND r.id=b.id
      CROSS JOIN LATERAL (SELECT COALESCE(sum(x.amount::bigint::numeric),0) AS paid FROM lp2.bill_matches x JOIN lp2.records xr ON xr.owner_id=x.owner_id AND xr.id=x.id WHERE x.owner_id=b.owner_id AND x.bill_id=b.id AND xr.status='active') m
      WHERE b.owner_id=$1 AND r.status='active' AND b.state='open' AND b.amount::bigint::numeric>m.paid AND (b.due_on IS NULL OR b.due_on<=$2::date) ORDER BY b.due_on NULLS LAST,b.id LIMIT 30`, [owner, to])).rows;
    const coverage = (await tx.query<{ data_type: string; from_date: string; to_date: string; state: string; total: string }>(`SELECT c.data_type,to_char(c.from_date,'YYYY-MM-DD') AS from_date,to_char(c.to_date,'YYYY-MM-DD') AS to_date,c.state,(count(*) OVER ())::text AS total FROM lp2.coverage c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id
      WHERE c.owner_id=$1 AND r.status='active' AND c.from_date<=$3::date AND c.to_date>=$2::date ORDER BY c.data_type,c.from_date,c.id LIMIT 50`, [owner, from, to])).rows;
    return {
      food: { counts: { cooking: counted("cooking"), intake: counted("intake"), plan: counted("plan") }, plans_carried_out: Number(food.find(row => row.kind === "plan")?.carried_out ?? 0), undated_actuals: food.reduce((sum, row) => sum + Number(row.undated), 0) },
      household_consumption: { count: Number(consumptions[0]?.total ?? 0), product_total: Number(consumptions[0]?.product_total ?? 0), products: consumptions.map(row => ({ product_id: row.product_id, name: row.name, unit: row.unit, known_quantity: scaledToDecimal(decimalToScaled(row.known_quantity)), unknown_count: Number(row.unknown_count), count: Number(row.count) })) },
      money: { income: money.income, spending: money.spending, undated_transactions: Number(money.undated), open_bills: bills.map(({ total: _total, ...bill }) => bill), open_bill_total: Number(bills[0]?.total ?? 0) },
      coverage: coverage.map(({ total: _total, ...row }) => row), coverage_total: Number(coverage[0]?.total ?? 0),
    };
  }
  async deadlines(owner: string, raw: unknown) {
    const schema = z.object({ from: z.string(), to: z.string(), tz: z.string().default("Asia/Tokyo"), limit: z.number().int().min(1).max(100).default(30), cursor: z.string().max(1024).optional() }).strict();
    const q = parse(schema, raw), tz = canonicalTimezone(q.tz); checkLocalDate(q.from); checkLocalDate(q.to);
    if (q.from > q.to || (dateToMinute(q.to) - dateToMinute(q.from)) / 1440 + 1 > maximumPeriodDays) fail("invalid_period", "期間は開始日から366日以内にしてください。", 422);
    const windows = dayWindows(q.from, q.to, tz), start = new Date(windows[0].start * minuteMs).toISOString(), end = new Date(windows.at(-1)!.end * minuteMs).toISOString();
    const f = createHash("sha256").update(canonical({ owner, ...q, cursor: undefined })).digest("hex");
    let after: string | null = null, afterAt: string | null = null, afterType: string | null = null;
    if (q.cursor) { try { const c = deadlineCursorSchema.parse(JSON.parse(Buffer.from(q.cursor, "base64url").toString())); if (c.f !== f) invalidCursor(); after = c.id; afterAt = c.at; afterType = c.type; } catch { invalidCursor(); } }
    // Ordered by (time, type, id) as the timeline is: ids are random, so equal times would otherwise differ between databases.
    // An outstanding bill is a money deadline with its own payment state; it never reserves time or changes a Task.
    const rows = (await this.store.read(owner, tx => tx.query<{ type: string; id: string; title: string; state: string; revision: number; kind: string; due_on: string | null; due_at: string | null; end_at: string | null; outstanding_amount: string | null; occupancy: string | null; sort_at: string }>(`
      WITH due AS (
      SELECT 'task'::text AS type,t.id,t.title,t.state,d.kind,d.due_on,d.due_at,NULL::timestamptz AS end_at,NULL::text AS outstanding_amount,NULL::text AS occupancy FROM lp2.tasks t JOIN lp2.task_deadlines d ON d.owner_id=t.owner_id AND d.task_id=t.id WHERE t.owner_id=$1
      UNION ALL SELECT 'procedure',t.id,t.title,t.state,d.kind,d.due_on,d.due_at,NULL::timestamptz,NULL,NULL FROM lp2.procedures t JOIN lp2.procedure_deadlines d ON d.owner_id=t.owner_id AND d.procedure_id=t.id WHERE t.owner_id=$1
      UNION ALL SELECT 'schedule',s.id,s.title,'planned',s.time_kind,s.local_date,s.start_at,s.end_at,NULL,s.occupancy FROM lp2.schedules s WHERE s.owner_id=$1
      UNION ALL SELECT 'finance_bill',b.id,b.title,CASE WHEN m.paid=0 THEN 'unpaid' ELSE 'partial' END,CASE WHEN b.due_on IS NULL THEN 'unknown' ELSE 'date' END,b.due_on,NULL::timestamptz,NULL::timestamptz,(b.amount::bigint::numeric-m.paid)::text,NULL
       FROM lp2.finance_bills b CROSS JOIN LATERAL (SELECT COALESCE(sum(x.amount::bigint::numeric),0) AS paid FROM lp2.bill_matches x JOIN lp2.records xr ON xr.owner_id=x.owner_id AND xr.id=x.id WHERE x.owner_id=b.owner_id AND x.bill_id=b.id AND xr.status='active') m
       WHERE b.owner_id=$1 AND b.state='open' AND b.amount::bigint::numeric>m.paid),
      sorted AS (SELECT d.*,CASE WHEN d.kind='unknown' THEN 'infinity'::timestamptz ELSE COALESCE(d.due_at,d.due_on::timestamp AT TIME ZONE $8,'infinity'::timestamptz) END AS sort_at FROM due d)
      SELECT d.type,d.id,d.title,d.state,r.revision,d.kind,d.due_on::text,d.due_at::text,d.end_at::text,d.outstanding_amount,d.occupancy,d.sort_at::text AS sort_at FROM sorted d JOIN lp2.records r ON r.owner_id=$1 AND r.id=d.id
      WHERE r.status='active' AND ($7::uuid IS NULL OR (d.sort_at,d.type COLLATE "C",d.id)>($9::timestamptz,$10::text,$7::uuid)) AND (d.kind='unknown' OR (d.due_on BETWEEN $2::date AND $3::date) OR (d.type='finance_bill' AND d.due_on<$2::date) OR (d.due_at<$5::timestamptz AND ((d.end_at IS NULL AND d.due_at>=$4::timestamptz) OR d.end_at>$4::timestamptz)))
      ORDER BY d.sort_at,d.type COLLATE "C",d.id LIMIT $6::int`, [owner, q.from, q.to, start, end, q.limit + 1, after, tz, afterAt, afterType]))).rows;
    const last = rows.length > q.limit ? rows[q.limit - 1] : null;
    const items = rows.slice(0, q.limit).map(({ sort_at: _sortAt, ...r }) => ({ ...r, overdue: r.type === "finance_bill" && r.due_on !== null && r.due_on < q.from, href: paths[r.type] + r.id }));
    return { items, has_more: rows.length > q.limit, next_cursor: last ? Buffer.from(JSON.stringify({ f, at: last.sort_at, type: last.type, id: last.id })).toString("base64url") : null, period: { from: q.from, to: q.to, timezone: tz }, note: "期限は時間を予約しません。予定は独立した保護時間です。請求の支払状態はタスクとは別に管理します。期限不明も表示します。" };
  }
}
