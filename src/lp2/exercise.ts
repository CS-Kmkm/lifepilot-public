import { createHash } from "node:crypto";
import { z } from "zod";
import type { ExerciseEntry, ExerciseEntryList, ExerciseEntryResult, ExerciseItem, ExerciseList, ExerciseMenu, ExerciseMenuResult } from "../contracts/lp2-exercise";
import { Lp2ActivityService, activityInputSchema } from "./activity";
import { assertRevisable, domainList, normalizeInterval, title } from "./fields";
import { assertRevisions, canonical, expectedRevisions, fail, operationKey, parse, recordRef, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { Lp2ScheduleService, scheduleInputSchema } from "./schedule";
import { canonicalTimezone, checkLocalDate, dateToMinute, maximumDurationMinutes, maximumPeriodDays } from "./time";
import { maximumLinkedSchedules, type Domain, type Lp2Store, type RecordRef, type SqlConnection } from "./types";

const noteText = z.string().trim().refine(value => [...value].length <= 1000 && !value.includes("\0"));
const note = noteText.nullable().default(null);
const decimal = (maximum: number, positive: boolean) => z.union([z.string(), z.number().finite()]).transform(String)
  .pipe(z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/))
  .refine(value => { const [whole, fraction = ""] = value.split("."); const scaled = BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, "0")); return scaled <= BigInt(maximum) * 1000n && (!positive || scaled > 0n); })
  .transform(value => { const [whole, fraction = ""] = value.split("."); return `${whole}.${fraction.padEnd(3, "0")}`; });
const itemSchema = z.strictObject({ name: title, note, sets: z.number().int().min(1).max(10000).nullable().default(null), reps: z.number().int().min(1).max(1000000).nullable().default(null),
  distance_m: decimal(10000000, true).nullable().default(null), load_kg: decimal(10000, false).nullable().default(null) });
const itemsSchema = z.array(itemSchema).min(1).max(50);
const menuInputSchema = z.strictObject({ operation_key: operationKey, name: title, note, items: itemsSchema });
const correctMenuInputSchema = menuInputSchema.extend({ menu_id: uuid, expected_revisions: expectedRevisions });
const retireMenuInputSchema = z.strictObject({ operation_key: operationKey, menu_id: uuid, expected_revisions: expectedRevisions });
const entryFields = { operation_key: operationKey, title, note, menu_ref: recordRef.nullable().default(null), items: itemsSchema.optional(), domains: domainList };
const planInputSchema = z.strictObject({ ...entryFields, time: scheduleInputSchema.shape.time });
const sessionInputSchema = z.strictObject({ ...entryFields, time: activityInputSchema.shape.time });
const changesSchema = z.strictObject({ title: title.optional(), note: noteText.nullable().optional(), items: itemsSchema.optional(), time: activityInputSchema.shape.time.optional(), duration_minutes: z.number().int().min(1).max(maximumDurationMinutes).optional() })
  .refine(value => value.time === undefined || value.duration_minutes === undefined);
const recordFromPlanInputSchema = z.strictObject({ operation_key: operationKey, plan: recordRef, schedule: recordRef, linked_activities: expectedRevisions, changes: changesSchema.default({}) });
const entryTimeSchema = z.union([scheduleInputSchema.shape.time, activityInputSchema.shape.time]);
const correctEntryInputSchema = z.strictObject({ operation_key: operationKey, entry_id: uuid, expected_revisions: expectedRevisions, title, note, items: itemsSchema, time: entryTimeSchema, domains: domainList });
// No default: an omitted activity_action normalizes and hashes exactly as before #161, and still cancels the Activity.
const cancelEntryInputSchema = z.strictObject({ operation_key: operationKey, entry_id: uuid, expected_revisions: expectedRevisions, activity_action: z.enum(["keep", "cancel"]).optional() });
/** #161: the plan an attached session carries out, with the same decision refs as exercise.record_from_plan. */
const attachPlanSchema = z.strictObject({ plan: recordRef, schedule: recordRef, linked_activities: expectedRevisions });
/** #161: the exercise detail of an existing generic Activity; the ingestion candidate carries the same object. */
export const exerciseAttachDetail = z.strictObject({ plan: attachPlanSchema.nullable().default(null), menu_ref: recordRef.nullable().default(null), items: itemsSchema.optional(), note });
const attachSessionInputSchema = exerciseAttachDetail.extend({ operation_key: operationKey, activity: recordRef });
export type ExerciseAttachDetail = z.infer<typeof exerciseAttachDetail>;
const outcomeInputSchema = z.strictObject({ operation_key: operationKey, plan_id: uuid, outcome: z.enum(["pending", "skipped"]), expected_revisions: expectedRevisions });
const listBase = { cursor: z.string().max(1000).optional(), limit: z.number().int().min(1).max(100).default(30) };
const menuQuerySchema = z.strictObject({ ...listBase, status: z.enum(["active", "cancelled", "all"]).default("active") });
const entryQuerySchema = z.strictObject({ ...listBase, from: z.string().max(10), to: z.string().max(10), tz: z.string().max(64), status: z.enum(["active", "cancelled", "all"]),
  kind: z.enum(["plan", "session"]).optional(), outcome: z.enum(["pending", "skipped", "performed"]).optional() });
type ItemInput = z.infer<typeof itemSchema>;
type EntryRow = { id: string; kind: "plan" | "session"; note: string | null; menu_id: string | null; menu_revision: number | null; schedule_id: string | null; activity_id: string | null; from_plan_id: string | null; outcome: "pending" | "skipped" | "performed"; status: string; revision: number };
type MenuRow = { id: string; name: string; note: string | null; status: string; revision: number };
const ref = (type: string, id: string, revision: number): RecordRef => ({ type, id, revision });
const entryRef = (row: EntryRow) => ref("exercise_entry", row.id, row.revision);
const menuRef = (row: MenuRow) => ref("exercise_menu", row.id, row.revision);
const requireExercise = (domains: Domain[]) => { if (!domains.includes("exercise")) fail("invalid_exercise_domain", "運動の記録にはexercise領域が必要です。", 422); };
const requireRefType = (value: RecordRef, type: string) => { if (value.type !== type) fail("revision_conflict", "参照する記録の種類を確認してください。"); };
const normalizedTime = (value: z.infer<typeof entryTimeSchema>) => value.kind === "interval" ? normalizeInterval(value) : { ...value, local_date: checkLocalDate(value.local_date) };
const hashInput = <T extends { time: z.infer<typeof entryTimeSchema> }>(input: T) => ({ ...input, time: normalizedTime(input.time) });
const fingerprint = (scope: unknown) => createHash("sha256").update(canonical(scope)).digest("hex");
function cursorAfter(cursor: string | undefined, scope: unknown): string | null {
  if (!cursor) return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (decoded && Object.keys(decoded).sort().join(",") === "after,fingerprint" && decoded.fingerprint === fingerprint(scope)) return parse(uuid, decoded.after);
  } catch { /* Invalid or stale cursor. */ }
  return fail("invalid_cursor", "一覧の続き位置を確認してください。", 422);
}
const nextCursor = (after: string, scope: unknown) => Buffer.from(JSON.stringify({ after, fingerprint: fingerprint(scope) })).toString("base64url");
const list = <T extends { id: string }>(items: T[], total: number, hasMore: boolean, scope: unknown): ExerciseList<T> => ({ items, total, has_more: hasMore, next_cursor: hasMore ? nextCursor(items[items.length - 1].id, scope) : null });

export class Lp2ExerciseService {
  private readonly activities: Lp2ActivityService;
  private readonly schedules: Lp2ScheduleService;
  constructor(private readonly store: Lp2Store) { this.activities = new Lp2ActivityService(store); this.schedules = new Lp2ScheduleService(store); }
  private async loadMenu(tx: SqlConnection, owner: string, id: string): Promise<MenuRow> {
    const row = (await tx.query<MenuRow>("SELECT m.id,m.name,m.note,r.status,r.revision FROM lp2.exercise_menus m JOIN lp2.records r USING(owner_id,id) WHERE m.owner_id=$1 AND m.id=$2", [owner, id])).rows[0];
    if (!row) fail("not_found", "運動メニューが見つかりません。", 404);
    return row;
  }
  private async loadEntry(tx: SqlConnection, owner: string, id: string): Promise<EntryRow> {
    const row = (await tx.query<EntryRow>("SELECT e.*,r.status,r.revision FROM lp2.exercise_entries e JOIN lp2.records r USING(owner_id,id) WHERE e.owner_id=$1 AND e.id=$2", [owner, id])).rows[0];
    if (!row) fail("not_found", "運動記録が見つかりません。", 404);
    return row;
  }
  private async items(tx: SqlConnection, owner: string, table: "exercise_menu_items" | "exercise_entry_items", parent: string): Promise<ExerciseItem[]> {
    const column = table === "exercise_menu_items" ? "menu_id" : "entry_id";
    const rows = (await tx.query<ExerciseItem>(`SELECT name,note,sets,reps,distance_m::text AS distance_m,load_kg::text AS load_kg FROM lp2.${table} WHERE owner_id=$1 AND ${column}=$2 ORDER BY position`, [owner, parent])).rows;
    const fixed = (value: string | null) => { if (value === null) return null; const [whole, fraction = ""] = value.split("."); return `${whole}.${fraction.padEnd(3, "0")}`; };
    return rows.map(row => ({ ...row, distance_m: fixed(row.distance_m), load_kg: fixed(row.load_kg) }));
  }
  private async replaceItems(tx: SqlConnection, owner: string, table: "exercise_menu_items" | "exercise_entry_items", parent: string, items: ItemInput[]): Promise<void> {
    const column = table === "exercise_menu_items" ? "menu_id" : "entry_id";
    await tx.query(`DELETE FROM lp2.${table} WHERE owner_id=$1 AND ${column}=$2`, [owner, parent]);
    for (const [position, item] of items.entries()) await tx.query(`INSERT INTO lp2.${table}(owner_id,${column},position,name,note,sets,reps,distance_m,load_kg) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [owner, parent, position, item.name, item.note, item.sets, item.reps, item.distance_m, item.load_kg]);
  }
  private async snapshot(tx: SqlConnection, owner: string, selected: RecordRef | null, supplied: ItemInput[] | undefined): Promise<{ menu_id: string | null; menu_revision: number | null; items: ItemInput[] }> {
    if (selected === null) {
      if (!supplied) return fail("invalid_input", "種目を入力してください。", 422);
      return { menu_id: null, menu_revision: null, items: supplied };
    }
    requireRefType(selected, "exercise_menu");
    if (supplied) fail("invalid_input", "メニューを使う場合は種目を重複指定しないでください。", 422);
    const menu = await this.loadMenu(tx, owner, selected.id);
    assertRevisions([menuRef(menu)], [selected]);
    if (menu.status !== "active") fail("exercise_conflict", "引退したメニューから新規作成できません。");
    return { menu_id: menu.id, menu_revision: menu.revision, items: await this.items(tx, owner, "exercise_menu_items", menu.id) };
  }
  private async activeActual(tx: SqlConnection, owner: string, scheduleId: string): Promise<boolean> {
    const rows = await tx.query("SELECT 1 FROM lp2.schedule_activity_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.activity_id WHERE l.owner_id=$1 AND l.schedule_id=$2 AND r.status='active' AND r.certainty='user_confirmed' LIMIT 1", [owner, scheduleId]);
    return rows.rows.length > 0;
  }
  private async linkedRefs(tx: SqlConnection, owner: string, scheduleId: string): Promise<RecordRef[]> {
    const rows = (await tx.query<{ id: string; revision: number }>("SELECT r.id,r.revision FROM lp2.schedule_activity_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.activity_id WHERE l.owner_id=$1 AND l.schedule_id=$2 ORDER BY r.id", [owner, scheduleId])).rows;
    return rows.map(row => ref("activity", row.id, row.revision));
  }
  private async decisionRefs(tx: SqlConnection, owner: string, row: EntryRow): Promise<RecordRef[]> {
    return [entryRef(row), await this.timeRef(tx, owner, row), ...(row.kind === "plan" ? await this.linkedRefs(tx, owner, row.schedule_id!) : [])];
  }
  private async timeRef(tx: SqlConnection, owner: string, row: EntryRow): Promise<RecordRef> {
    if (row.kind === "plan") return (await this.schedules.getInTransaction(tx, owner, row.schedule_id!)).refs[0];
    return (await this.activities.getInTransaction(tx, owner, row.activity_id!)).refs[0];
  }
  private async revise(tx: SqlConnection, owner: string, row: { id: string; revision: number }, status?: "cancelled"): Promise<RecordRef> {
    assertRevisable(row.revision);
    await tx.query(`UPDATE lp2.records SET ${status ? "status='cancelled'," : ""}revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2`, [owner, row.id]);
    return ref("exercise_entry", row.id, row.revision + 1);
  }
  async createMenu(owner: string, raw: unknown): Promise<ExerciseMenuResult> {
    const input = parse(menuInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["exercise.menu.create"], input, async tx => {
      const id = await registerRecord(tx, owner, "exercise_menu");
      await tx.query("INSERT INTO lp2.exercise_menus(owner_id,id,name,note) VALUES($1,$2,$3,$4)", [owner, id, input.name, input.note]);
      await this.replaceItems(tx, owner, "exercise_menu_items", id, input.items);
      return { menu_id: id, refs: [ref("exercise_menu", id, 1)] };
    });
  }
  async correctMenu(owner: string, raw: unknown): Promise<ExerciseMenuResult> {
    const input = parse(correctMenuInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["exercise.menu.correct"], input, async tx => {
      const row = await this.loadMenu(tx, owner, input.menu_id);
      assertRevisions([menuRef(row)], input.expected_revisions);
      if (row.status !== "active") fail("exercise_conflict", "引退したメニューは訂正できません。");
      assertRevisable(row.revision);
      await tx.query("UPDATE lp2.exercise_menus SET name=$3,note=$4 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.name, input.note]);
      await this.replaceItems(tx, owner, "exercise_menu_items", row.id, input.items);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, row.id]);
      return { menu_id: row.id, refs: [ref("exercise_menu", row.id, row.revision + 1)] };
    });
  }
  async retireMenu(owner: string, raw: unknown): Promise<ExerciseMenuResult> {
    const input = parse(retireMenuInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["exercise.menu.retire"], input, async tx => {
      const row = await this.loadMenu(tx, owner, input.menu_id);
      assertRevisions([menuRef(row)], input.expected_revisions);
      if (row.status !== "active") fail("exercise_conflict", "このメニューは引退済みです。");
      assertRevisable(row.revision);
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, row.id]);
      return { menu_id: row.id, refs: [ref("exercise_menu", row.id, row.revision + 1)] };
    });
  }
  async createPlan(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(planInputSchema, raw);
    requireExercise(input.domains);
    const normalized = hashInput(input);
    return runCommand(this.store, owner, requestLabels["exercise.plan.create"], normalized, async tx => {
      const snapshot = await this.snapshot(tx, owner, input.menu_ref, input.items);
      const schedule = await this.schedules.createInTransaction(tx, owner, { title: input.title, time: input.time, domains: input.domains });
      const id = await registerRecord(tx, owner, "exercise_entry");
      await tx.query("INSERT INTO lp2.exercise_entries(owner_id,id,kind,note,menu_id,menu_revision,schedule_id,outcome) VALUES($1,$2,'plan',$3,$4,$5,$6,'pending')",
        [owner, id, input.note, snapshot.menu_id, snapshot.menu_revision, schedule.schedule_id]);
      await this.replaceItems(tx, owner, "exercise_entry_items", id, snapshot.items);
      return { entry_id: id, refs: [ref("exercise_entry", id, 1), ...schedule.refs] };
    });
  }
  async createSession(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(sessionInputSchema, raw);
    requireExercise(input.domains);
    const normalized = hashInput(input);
    return runCommand(this.store, owner, requestLabels["exercise.session.create"], normalized, async tx => {
      const snapshot = await this.snapshot(tx, owner, input.menu_ref, input.items);
      const activity = await this.activities.createInTransaction(tx, owner, { title: input.title, time: input.time, domains: input.domains });
      const id = await registerRecord(tx, owner, "exercise_entry");
      await tx.query("INSERT INTO lp2.exercise_entries(owner_id,id,kind,note,menu_id,menu_revision,activity_id,outcome) VALUES($1,$2,'session',$3,$4,$5,$6,'performed')",
        [owner, id, input.note, snapshot.menu_id, snapshot.menu_revision, activity.activity_id]);
      await this.replaceItems(tx, owner, "exercise_entry_items", id, snapshot.items);
      return { entry_id: id, refs: [ref("exercise_entry", id, 1), ...activity.refs] };
    });
  }
  async recordFromPlan(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(recordFromPlanInputSchema, raw);
    requireRefType(input.plan, "exercise_entry"); requireRefType(input.schedule, "schedule");
    const normalized = { ...input, changes: { ...input.changes, ...(input.changes.time ? { time: normalizedTime(input.changes.time) } : {}) } };
    return runCommand(this.store, owner, requestLabels["exercise.record_from_plan"], normalized, async tx => {
      // Serialize competing specialist recordings before checking linked actuals.
      await tx.query("SELECT id FROM lp2.records WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner, input.plan.id]);
      const planned = await this.loadEntry(tx, owner, input.plan.id);
      if (planned.kind !== "plan") fail("exercise_conflict", "予定の記録を指定してください。");
      const decisionRefs = await this.decisionRefs(tx, owner, planned);
      assertRevisions(decisionRefs, [input.plan, input.schedule, ...input.linked_activities]);
      if (planned.status !== "active" || planned.outcome !== "pending") fail("exercise_conflict", "この予定から実績は記録できません。");
      if (await this.activeActual(tx, owner, planned.schedule_id!)) fail("exercise_conflict", "この予定には実績が記録済みです。");
      const changes = input.changes;
      const titleValue = changes.title ?? (await this.schedules.getInTransaction(tx, owner, planned.schedule_id!)).schedule.title;
      const noteValue = changes.note === undefined ? planned.note : changes.note;
      const activity = await this.activities.recordFromScheduleInTransaction(tx, owner, { schedule: input.schedule,
        changes: { title: titleValue, ...(changes.time ? { time: changes.time } : {}), ...(changes.duration_minutes ? { duration_minutes: changes.duration_minutes } : {}) } });
      const id = await registerRecord(tx, owner, "exercise_entry");
      await tx.query("INSERT INTO lp2.exercise_entries(owner_id,id,kind,note,menu_id,menu_revision,activity_id,from_plan_id,outcome) VALUES($1,$2,'session',$3,$4,$5,$6,$7,'performed')",
        [owner, id, noteValue, planned.menu_id, planned.menu_revision, activity.activity_id, planned.id]);
      await this.replaceItems(tx, owner, "exercise_entry_items", id, changes.items ?? await this.items(tx, owner, "exercise_entry_items", planned.id));
      return { entry_id: id, refs: [ref("exercise_entry", id, 1), ...activity.refs, entryRef(planned)] };
    });
  }
  /** The plan an attached session carries out, checked as exercise.record_from_plan checks it. */
  private async attachPlan(tx: SqlConnection, owner: string, chosen: z.infer<typeof attachPlanSchema>): Promise<EntryRow> {
    requireRefType(chosen.plan, "exercise_entry"); requireRefType(chosen.schedule, "schedule");
    await tx.query("SELECT id FROM lp2.records WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner, chosen.plan.id]);
    const planned = await this.loadEntry(tx, owner, chosen.plan.id);
    if (planned.kind !== "plan") fail("exercise_conflict", "予定の記録を指定してください。");
    assertRevisions(await this.decisionRefs(tx, owner, planned), [chosen.plan, chosen.schedule, ...chosen.linked_activities]);
    if (planned.status !== "active" || planned.outcome !== "pending") fail("exercise_conflict", "この予定から実績は記録できません。");
    if (await this.activeActual(tx, owner, planned.schedule_id!)) fail("exercise_conflict", "この予定には実績が記録済みです。");
    return planned;
  }
  /** Exact refs an attach of this detail decides on: the chosen menu, and the plan with its Schedule and linked Activities. */
  async attachRefsInTransaction(tx: SqlConnection, owner: string, detail: ExerciseAttachDetail): Promise<RecordRef[]> {
    const refs: RecordRef[] = [];
    if (detail.menu_ref) refs.push(menuRef(await this.loadMenu(tx, owner, detail.menu_ref.id)));
    if (detail.plan) refs.push(...await this.decisionRefs(tx, owner, await this.loadEntry(tx, owner, detail.plan.plan.id)));
    return refs;
  }
  /**
   * #161: an exercise detail on an existing active generic Activity, as work.attach and learning.attach. A missing exercise
   * Domain is added through the canonical correction; a chosen plan is linked to the Activity and becomes the session's
   * source plan. Caller owns the outer owner transaction and operation.
   */
  async attachInTransaction(tx: SqlConnection, owner: string, input: ExerciseAttachDetail & { activity: RecordRef }): Promise<ExerciseEntryResult> {
    requireRefType(input.activity, "activity");
    const view = await this.activities.getInTransaction(tx, owner, input.activity.id);
    assertRevisions(view.refs, [input.activity]);
    if (view.activity.status !== "active" || view.activity.activity_kind !== "generic") fail("exercise_conflict", "有効な汎用の活動を選んでください。");
    if ((await tx.query("SELECT 1 FROM lp2.exercise_entries e JOIN lp2.records r USING(owner_id,id) WHERE e.owner_id=$1 AND e.activity_id=$2 AND e.kind='session' AND r.status='active'", [owner, input.activity.id])).rows.length) fail("exercise_conflict", "この活動にはすでに有効な運動の実績があります。");
    if (input.plan && (input.menu_ref || input.items)) fail("invalid_input", "予定から記録する場合は、メニューや種目を指定しないでください（予定の種目を写します）。", 422);
    const planned = input.plan ? await this.attachPlan(tx, owner, input.plan) : null;
    const snapshot = planned ? { menu_id: planned.menu_id, menu_revision: planned.menu_revision, items: await this.items(tx, owner, "exercise_entry_items", planned.id) } : await this.snapshot(tx, owner, input.menu_ref, input.items);
    let timeRef = view.refs[0];
    if (!view.activity.domains.includes("exercise")) {
      const t = view.activity.time, time = t.kind === "interval" ? { kind: "interval" as const, start: t.start, end: t.end, timezone: t.timezone } : t;
      timeRef = (await this.activities.correctInTransaction(tx, owner, { activity_id: view.activity.id, expected_revisions: view.refs, title: view.activity.title, activity_kind: "generic", time, domains: [...view.activity.domains, "exercise"] })).refs[0];
    }
    if (planned) {
      // The same cap as activity.set_schedules and the restore check. A new link is a new revision of the Activity; an
      // Activity already linked to the plan (an unconfirmed candidate, say) keeps its link set and revision.
      const { linked, count } = (await tx.query<{ linked: boolean; count: number }>("SELECT bool_or(schedule_id=$3) IS TRUE AS linked,count(*)::int AS count FROM lp2.schedule_activity_links WHERE owner_id=$1 AND activity_id=$2", [owner, view.activity.id, planned.schedule_id])).rows[0];
      if (!linked) {
        if (count >= maximumLinkedSchedules) fail("exercise_conflict", `この活動にはすでに${maximumLinkedSchedules}件の予定が関連付いているため、予定から記録できません。`);
        await tx.query("INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3)", [owner, view.activity.id, planned.schedule_id]);
        assertRevisable(timeRef.revision);
        await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, view.activity.id]);
        timeRef = ref("activity", view.activity.id, timeRef.revision + 1);
      }
    }
    const id = await registerRecord(tx, owner, "exercise_entry");
    await tx.query("INSERT INTO lp2.exercise_entries(owner_id,id,kind,note,menu_id,menu_revision,activity_id,from_plan_id,outcome) VALUES($1,$2,'session',$3,$4,$5,$6,$7,'performed')",
      [owner, id, input.note, snapshot.menu_id, snapshot.menu_revision, view.activity.id, planned?.id ?? null]);
    await this.replaceItems(tx, owner, "exercise_entry_items", id, snapshot.items);
    return { entry_id: id, refs: [ref("exercise_entry", id, 1), timeRef, ...(planned ? [entryRef(planned)] : [])] };
  }
  async attachSession(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(attachSessionInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["exercise.session.attach"], input, tx => { const { operation_key: _key, ...detail } = input; void _key; return this.attachInTransaction(tx, owner, detail); });
  }
  async correctEntry(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(correctEntryInputSchema, raw);
    requireExercise(input.domains);
    const normalized = hashInput(input);
    return runCommand(this.store, owner, requestLabels["exercise.entry.correct"], normalized, async tx => {
      const row = await this.loadEntry(tx, owner, input.entry_id);
      const currentTime = await this.timeRef(tx, owner, row);
      assertRevisions(await this.decisionRefs(tx, owner, row), input.expected_revisions);
      if (row.status !== "active") fail("exercise_conflict", "取消済みの運動記録は訂正できません。");
      assertRevisable(row.revision);
      let revisedTime: RecordRef;
      if (row.kind === "plan") {
        if (input.time.kind !== "date" && input.time.kind !== "interval") fail("invalid_input", "予定の時間形式を確認してください。", 422);
        revisedTime = (await this.schedules.correctInTransaction(tx, owner, { schedule_id: row.schedule_id, expected_revisions: [currentTime], title: input.title, time: input.time, domains: input.domains })).refs[0];
      } else {
        if (input.time.kind === "date") fail("invalid_input", "実績の時間形式を確認してください。", 422);
        revisedTime = (await this.activities.correctInTransaction(tx, owner, { activity_id: row.activity_id, expected_revisions: [currentTime], title: input.title, time: input.time, domains: input.domains, activity_kind: "generic" })).refs[0];
      }
      await tx.query("UPDATE lp2.exercise_entries SET note=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.note]);
      await this.replaceItems(tx, owner, "exercise_entry_items", row.id, input.items);
      return { entry_id: row.id, refs: [await this.revise(tx, owner, row), revisedTime] };
    });
  }
  async cancelEntry(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(cancelEntryInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["exercise.entry.cancel"], input, tx => this.cancelInTransaction(tx, owner, input));
  }
  /** Exact refs a cancellation of this entry decides on, as the detail's cancel_refs. */
  async cancelRefsInTransaction(tx: SqlConnection, owner: string, id: string): Promise<RecordRef[]> { return (await this.getEntryInTransaction(tx, owner, id)).cancel_refs; }
  /** Caller owns the outer owner transaction and operation; the same refs and checks as the public cancellation. */
  async cancelInTransaction(tx: SqlConnection, owner: string, input: { entry_id: string; expected_revisions: RecordRef[]; activity_action?: "keep" | "cancel" }): Promise<ExerciseEntryResult> {
    const row = await this.loadEntry(tx, owner, input.entry_id);
    const currentTime = await this.timeRef(tx, owner, row);
    const sourcePlan = row.from_plan_id === null ? null : await this.loadEntry(tx, owner, row.from_plan_id);
    const ownRefs = await this.decisionRefs(tx, owner, row);
    const planRefs = sourcePlan ? await this.decisionRefs(tx, owner, sourcePlan) : [];
    assertRevisions([...ownRefs, ...planRefs.filter(value => !ownRefs.some(own => own.id === value.id))], input.expected_revisions);
    if (row.status !== "active") fail("exercise_conflict", "この運動記録は取消済みです。");
    if (row.kind === "plan" && input.activity_action !== undefined) fail("invalid_input", "活動を残すかどうかは実績の取消だけで選べます。", 422);
    assertRevisable(row.revision);
    let revisedTime: RecordRef;
    if (row.kind === "plan") revisedTime = (await this.schedules.cancelInTransaction(tx, owner, { schedule_id: row.schedule_id, expected_revisions: [currentTime] })).refs[0];
    // #161: keep leaves the Activity with its time, Domains and plan links as a generic Activity.
    else if (input.activity_action === "keep") revisedTime = currentTime;
    else revisedTime = (await this.activities.cancelInTransaction(tx, owner, { activity_id: row.activity_id, expected_revisions: [currentTime] })).refs[0];
    const refs = [await this.revise(tx, owner, row, "cancelled"), revisedTime];
    if (sourcePlan) refs.push(entryRef(sourcePlan));
    return { entry_id: row.id, refs };
  }
  async setPlanOutcome(owner: string, raw: unknown): Promise<ExerciseEntryResult> {
    const input = parse(outcomeInputSchema, raw);
    return runCommand(this.store, owner, requestLabels["exercise.plan.set_outcome"], input, async tx => {
      const row = await this.loadEntry(tx, owner, input.plan_id);
      if (row.kind !== "plan") fail("exercise_conflict", "予定の記録を指定してください。");
      assertRevisions(await this.decisionRefs(tx, owner, row), input.expected_revisions);
      if (row.status !== "active") fail("exercise_conflict", "取消済みの予定は変更できません。");
      if (row.outcome === input.outcome) fail("exercise_conflict", "この予定はすでに指定の状態です。");
      if (input.outcome === "skipped" && await this.activeActual(tx, owner, row.schedule_id!)) fail("exercise_conflict", "実績のある予定は見送りにできません。");
      await tx.query("UPDATE lp2.exercise_entries SET outcome=$3 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.outcome]);
      return { entry_id: row.id, refs: [await this.revise(tx, owner, row)] };
    });
  }
  private async getMenuInTransaction(tx: SqlConnection, owner: string, id: string): Promise<ExerciseMenu> {
    const row = await this.loadMenu(tx, owner, parse(uuid, id));
    return { ...row, items: await this.items(tx, owner, "exercise_menu_items", row.id), ref: menuRef(row) };
  }
  getMenu(owner: string, id: string): Promise<ExerciseMenu> { return this.store.read(owner, tx => this.getMenuInTransaction(tx, owner, id)); }
  private async getEntryInTransaction(tx: SqlConnection, owner: string, id: string): Promise<ExerciseEntry> {
    const row = await this.loadEntry(tx, owner, parse(uuid, id));
    const plan = row.kind === "plan" ? await this.schedules.getInTransaction(tx, owner, row.schedule_id!) : null;
    const canonical = plan ? plan.schedule : (await this.activities.getInTransaction(tx, owner, row.activity_id!)).activity;
    const parent = row.from_plan_id === null ? null : await this.loadEntry(tx, owner, row.from_plan_id);
    const associated = plan ? (await tx.query<{ id: string; source_item_id: string | null; entry_id: string | null; entry_revision: number | null }>(`
      SELECT r.id,r.source_item_id,e.id AS entry_id,er.revision AS entry_revision
      FROM lp2.schedule_activity_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.activity_id
      -- #161: the active session; a cancelled Activity keeps showing its last cancelled session as history. A kept Activity
      -- whose sessions are all cancelled is a generic actual.
      LEFT JOIN LATERAL (SELECT e.id,er.revision FROM lp2.exercise_entries e JOIN lp2.records er ON er.owner_id=e.owner_id AND er.id=e.id
        WHERE e.owner_id=l.owner_id AND e.activity_id=l.activity_id AND e.kind='session' AND (er.status='active' OR r.status<>'active')
        ORDER BY er.status='active' DESC,er.updated_at DESC,e.id LIMIT 1) e(id,revision) ON true
      LEFT JOIN lp2.records er ON er.owner_id=l.owner_id AND er.id=e.id
      WHERE l.owner_id=$1 AND l.schedule_id=$2`, [owner, row.schedule_id])).rows : [];
    const byId = new Map(associated.map(value => [value.id, value]));
    const actual = plan ? { ...plan.actual, activities: plan.actual.activities.map(activity => {
      const extra = byId.get(activity.id);
      return { ref: ref("activity", activity.id, activity.revision), title: activity.title, time: activity.time, status: activity.status,
        certainty: activity.certainty, source_item_id: extra?.source_item_id ?? null,
        entry_ref: extra?.entry_id && extra.entry_revision ? ref("exercise_entry", extra.entry_id, extra.entry_revision) : null };
    }) } : null;
    const timeRef = ref(row.kind === "plan" ? "schedule" : "activity", canonical.id, canonical.revision);
    const decisionRefs = [entryRef(row), timeRef, ...(plan ? plan.actual.activities.map(activity => ref("activity", activity.id, activity.revision)) : [])];
    const parentRefs = parent ? await this.decisionRefs(tx, owner, parent) : [];
    const cancelRefs = [...decisionRefs, ...parentRefs.filter(value => !decisionRefs.some(own => own.id === value.id))];
    return {
      id: row.id, kind: row.kind, title: canonical.title, note: row.note, items: await this.items(tx, owner, "exercise_entry_items", row.id),
      menu_ref: row.menu_id === null ? null : ref("exercise_menu", row.menu_id, row.menu_revision!),
      from_plan_ref: parent === null ? null : entryRef(parent), outcome: plan && plan.actual.recorded_count > 0 ? "performed" : row.kind === "session" && canonical.certainty !== "user_confirmed" ? "pending" : row.outcome,
      time: canonical.time, planned_minutes: plan?.schedule.planned_minutes ?? null, actual, domains: canonical.domains, status: row.status, revision: row.revision,
      certainty: canonical.certainty, source_item_id: canonical.source_item_id,
      time_ref: timeRef, ref: entryRef(row), decision_refs: decisionRefs, cancel_refs: cancelRefs,
    };
  }
  getEntry(owner: string, id: string): Promise<ExerciseEntry> { return this.store.read(owner, tx => this.getEntryInTransaction(tx, owner, id)); }
  async listMenus(owner: string, raw: unknown): Promise<ExerciseList<ExerciseMenu>> {
    const query = parse(menuQuerySchema, raw);
    const scope = { family: "exercise_menus", owner, status: query.status, limit: query.limit };
    const after = cursorAfter(query.cursor, scope);
    return this.store.read(owner, async tx => {
      const values = [owner, query.status];
      const total = Number((await tx.query<{ n: number }>("SELECT count(*)::integer AS n FROM lp2.exercise_menus m JOIN lp2.records r USING(owner_id,id) WHERE m.owner_id=$1 AND ($2='all' OR r.status=$2)", values)).rows[0].n);
      const rows = (await tx.query<{ id: string }>("SELECT m.id FROM lp2.exercise_menus m JOIN lp2.records r USING(owner_id,id) WHERE m.owner_id=$1 AND ($2='all' OR r.status=$2) AND ($3::uuid IS NULL OR m.id>$3::uuid) ORDER BY m.id LIMIT $4",
        [...values, after, query.limit + 1])).rows;
      const hasMore = rows.length > query.limit;
      const items: ExerciseMenu[] = [];
      for (const row of rows.slice(0, query.limit)) items.push(await this.getMenuInTransaction(tx, owner, row.id));
      return list(items, total, hasMore, scope);
    });
  }
  async listEntries(owner: string, raw: unknown): Promise<ExerciseEntryList> {
    const query = parse(entryQuerySchema, raw);
    const from = checkLocalDate(query.from), to = checkLocalDate(query.to), timezone = canonicalTimezone(query.tz);
    if (from > to || (dateToMinute(to) - dateToMinute(from)) / 1440 + 1 > maximumPeriodDays) fail("invalid_period", "期間は開始日から366日以内で指定してください。", 422);
    const scope = { family: "exercise_entries", owner, from, to, timezone, status: query.status, kind: query.kind ?? null, outcome: query.outcome ?? null, limit: query.limit };
    const after = cursorAfter(query.cursor, scope);
    const values = [owner, from, to, timezone, query.status, query.kind ?? null, query.outcome ?? null];
    const effectiveOutcome = `CASE WHEN e.kind='plan' AND EXISTS(SELECT 1 FROM lp2.schedule_activity_links l JOIN lp2.records ar ON ar.owner_id=l.owner_id AND ar.id=l.activity_id
      WHERE l.owner_id=e.owner_id AND l.schedule_id=e.schedule_id AND ar.status='active' AND ar.certainty='user_confirmed') THEN 'performed'
      WHEN e.kind='session' AND r.status<>'active' THEN 'cancelled'
      WHEN e.kind='session' AND NOT EXISTS(SELECT 1 FROM lp2.records sr WHERE sr.owner_id=e.owner_id AND sr.id=e.activity_id AND sr.certainty='user_confirmed') THEN 'pending' ELSE e.outcome END`;
    const base = `FROM lp2.exercise_entries e JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id
      LEFT JOIN lp2.schedules s ON s.owner_id=e.owner_id AND s.id=e.schedule_id
      LEFT JOIN lp2.activities a ON a.owner_id=e.owner_id AND a.id=e.activity_id
      WHERE e.owner_id=$1 AND COALESCE((s.start_at AT TIME ZONE $4)::date,s.local_date,(a.start_at AT TIME ZONE $4)::date,a.local_date) BETWEEN $2::date AND $3::date
      AND ($5='all' OR r.status=$5) AND ($6::text IS NULL OR e.kind=$6) AND ($7::text IS NULL OR ${effectiveOutcome}=$7)`;
    return this.store.read(owner, async tx => {
      const counts = (await tx.query<{ plans: number; sessions: number; pending: number; skipped: number; performed_plans: number; total: number }>(`SELECT count(*)::integer AS total,
        count(*) FILTER(WHERE e.kind='plan')::integer AS plans,count(*) FILTER(WHERE e.kind='session' AND ${effectiveOutcome}='performed')::integer AS sessions,
        count(*) FILTER(WHERE e.kind='plan' AND ${effectiveOutcome}='pending')::integer AS pending,count(*) FILTER(WHERE ${effectiveOutcome}='skipped')::integer AS skipped,
        count(*) FILTER(WHERE e.kind='plan' AND ${effectiveOutcome}='performed')::integer AS performed_plans ${base}`, values)).rows[0];
      const rows = (await tx.query<{ id: string }>(`SELECT e.id ${base} AND ($8::uuid IS NULL OR e.id>$8::uuid) ORDER BY e.id LIMIT $9`, [...values, after, query.limit + 1])).rows;
      const hasMore = rows.length > query.limit;
      const items: ExerciseEntry[] = [];
      for (const row of rows.slice(0, query.limit)) items.push(await this.getEntryInTransaction(tx, owner, row.id));
      const { total, ...summary } = counts;
      return { ...list(items, Number(total), hasMore, scope), summary: {
        plans: Number(summary.plans), sessions: Number(summary.sessions), pending: Number(summary.pending), skipped: Number(summary.skipped), performed_plans: Number(summary.performed_plans),
      } };
    });
  }
}
