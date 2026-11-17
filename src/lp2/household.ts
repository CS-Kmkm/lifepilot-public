import { z } from "zod";
import { correctChoreInput, createChoreInput, householdChoreListInput, householdHistoryInput, householdLocationsInput, maximumHouseholdLinks, recordChoreInput, retireChoreInput, type HouseholdChoreDetail, type HouseholdChoreDto, type HouseholdChoreListItem, type HouseholdChoreResult, type HouseholdHistoryItem, type HouseholdLocationDto, type HouseholdMembership, type HouseholdPage, type HouseholdPendingAction, type HouseholdPerformanceDto, type HouseholdProductDto, type HouseholdRecordResult, type HouseholdRoutineAssociationDto, type HouseholdRoutineProjection } from "../contracts/lp2-household";
import { planningDate, type PlanningRecordDto, type TaskDetailDto, type TaskListItem } from "../contracts/lp2-planning";
import { Lp2ActivityService } from "./activity";
import { bumpPlanning, planningQueryFingerprint, planningRef, uniquePlanningRefs, type PlanningRecord } from "./contexts";
import { assertRevisable, confirmedDomains } from "./fields";
import { assertRevisions, fail, parse, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { Lp2TaskService } from "./tasks";
import { formatZonedMinute } from "./time";
import type { Domain, Lp2Store, RecordRef, SqlConnection } from "./types";

type ChoreRow = HouseholdChoreDto;
interface RoutineState extends PlanningRecord { state: "running" | "paused" }
type ProductRow = HouseholdProductDto;
type RoutineContent = NonNullable<z.infer<typeof createChoreInput>["routine"]>;
type TaskContent = Extract<z.infer<typeof recordChoreInput>["target"], { task: unknown }>["task"];
const choreColumns = "c.id,'household_chore' AS type,c.name,c.note,c.location,c.current_routine_id,r.revision,r.status,r.certainty,r.source_item_id";
const productColumns = "p.id,'product' AS type,p.name,p.unit,p.product_kind,r.revision,r.status,r.certainty,r.source_item_id";
/** Standalone membership plus every Task of a current or past associated Routine, one row per chore and Task ($1 owner, $2 chore id array). */
const members = `SELECT u.chore_id,u.id,min(u.membership) AS membership FROM (
 SELECT l.chore_id,l.task_id AS id,'standalone' AS membership FROM lp2.household_task_links l WHERE l.owner_id=$1 AND l.chore_id=ANY($2::uuid[])
 UNION ALL SELECT a.chore_id,t.id,'scheduled' FROM lp2.tasks t JOIN lp2.household_chore_routines a ON a.owner_id=t.owner_id AND a.routine_id=t.routine_id WHERE t.owner_id=$1 AND a.chore_id=ANY($2::uuid[])) u GROUP BY u.chore_id,u.id`;
/** A performance: only active completed membership Tasks count; skipped, cancelled and reopened Tasks never do. */
const performances = "m JOIN lp2.tasks t ON t.owner_id=$1 AND t.id=m.id JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.state='completed' AND r.status='active'";
const historyColumns = `t.id,'task' AS type,t.title,t.note,t.state,to_char(t.intended_on,'YYYY-MM-DD') AS intended_on,t.estimated_minutes,to_char(t.completed_on,'YYYY-MM-DD') AS completed_on,to_char(t.skipped_on,'YYYY-MM-DD') AS skipped_on,t.routine_id,to_char(t.occurrence_on,'YYYY-MM-DD') AS occurrence_on,r.revision,r.status,r.certainty,r.source_item_id,${confirmedDomains("t")} AS domains,m.membership,COALESCE(to_char(COALESCE(t.completed_on,t.skipped_on,t.occurrence_on,t.intended_on),'YYYY-MM-DD'),'') AS history_key`;
const conflict = (message: string): never => fail("household_conflict", message);

// Keyset cursors carry the exact visible sort values and are bound to owner and conditions.
const cursorPayload = z.object({ v: z.literal(1), f: z.string().regex(/^[0-9a-f]{32}$/), k: z.array(z.string().max(4000)).min(1).max(2) }).strict();
const encodeCursor = (fingerprint: string, values: string[]) => Buffer.from(JSON.stringify({ v: 1, f: fingerprint, k: values })).toString("base64url");
function decodeCursor(cursor: string | undefined, fingerprint: string, check: (values: string[]) => boolean): string[] | null {
  if (cursor === undefined) return null;
  let raw: unknown;
  try { const decoded = Buffer.from(cursor, "base64url"); if (decoded.toString("base64url") !== cursor) throw new Error("Noncanonical cursor"); raw = JSON.parse(decoded.toString("utf8")); }
  catch { return fail("invalid_cursor", "続きの位置を確認できません。条件を確認して最初から読み込み直してください。", 422); }
  const parsed = cursorPayload.safeParse(raw);
  if (!parsed.success || parsed.data.f !== fingerprint || !check(parsed.data.k)) return fail("invalid_cursor", "別の条件の続き位置は使えません。最初から読み込み直してください。", 422);
  return parsed.data.k;
}
const isUuid = (value: string | undefined) => value !== undefined && uuid.safeParse(value).success;
/** Groups set-query rows by their key column and strips it, so every DTO keeps its exact single-row shape. */
function grouped<T extends object>(rows: (T & { group_id: string })[]) {
  const groups = new Map<string, T[]>();
  for (const { group_id, ...row } of rows) { const values = groups.get(group_id) ?? []; values.push(row as unknown as T); groups.set(group_id, values); }
  return groups;
}
/** The helper re-parses canonical Task content, so an instant deadline goes back in its zoned input form. */
function taskHelperContent(content: TaskContent) {
  const deadline = content.deadline;
  return deadline.kind === "instant" ? { ...content, deadline: { ...deadline, due_at: formatZonedMinute(Date.parse(deadline.due_at) / 60000, deadline.timezone) } } : content;
}

export class Lp2HouseholdService {
  private readonly tasks: Lp2TaskService;
  private readonly activities: Lp2ActivityService;
  constructor(private readonly store: Lp2Store) { this.tasks = new Lp2TaskService(store); this.activities = new Lp2ActivityService(store); }
  private routineView(tx: SqlConnection, owner: string, id: string, asOf: string): Promise<HouseholdRoutineProjection> {
    return this.tasks.getRoutineInTransaction(tx, owner, id, asOf);
  }
  /** Canonical projections of several Routines in one batch, iterated in the requested order. */
  private routineViews(tx: SqlConnection, owner: string, ids: string[], asOf: string): Promise<Map<string, HouseholdRoutineProjection>> {
    return this.tasks.getRoutineProjectionsInTransaction(tx, owner, ids, asOf);
  }
  private async chore(tx: SqlConnection, owner: string, id: string): Promise<ChoreRow> {
    const row = (await tx.query<ChoreRow>(`SELECT ${choreColumns} FROM lp2.household_chores c JOIN lp2.records r USING(owner_id,id) WHERE c.owner_id=$1 AND c.id=$2`, [owner, id])).rows[0];
    if (!row) fail("not_found", "家事が見つかりません。", 404);
    return row;
  }
  private async routineState(tx: SqlConnection, owner: string, id: string): Promise<RoutineState> {
    const row = (await tx.query<RoutineState>("SELECT t.id,'routine' AS type,t.state,r.revision,r.status,r.certainty,r.source_item_id FROM lp2.routines t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2", [owner, id])).rows[0];
    if (!row) fail("not_found", "繰返しが見つかりません。", 404);
    return row;
  }
  private async defaultProducts(tx: SqlConnection, owner: string, choreId: string) {
    return (await tx.query<ProductRow>(`SELECT ${productColumns} FROM lp2.household_product_links l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE l.owner_id=$1 AND l.chore_id=$2 ORDER BY p.id`, [owner, choreId])).rows;
  }
  /** Performance Products of many Tasks in one set query, keyed by Task id, each list ordered by Product id. */
  private async taskProductsFor(tx: SqlConnection, owner: string, taskIds: string[]) {
    return grouped<ProductRow>((await tx.query<ProductRow & { group_id: string }>(`SELECT l.task_id AS group_id,${productColumns} FROM lp2.household_task_product_links l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE l.owner_id=$1 AND l.task_id=ANY($2::uuid[]) ORDER BY l.task_id,p.id`, [owner, taskIds])).rows);
  }
  private async taskProducts(tx: SqlConnection, owner: string, taskId: string) {
    return (await this.taskProductsFor(tx, owner, [taskId])).get(taskId) ?? [];
  }
  /**
   * Complete Product lookup of the whole supplied set in one owner-bound read, independent of any catalog page.
   * Only a new relationship needs an active consumable; an unchanged historical target is retained as is.
   */
  private async checkProducts(tx: SqlConnection, owner: string, supplied: RecordRef[], prior: ReadonlySet<string>): Promise<ProductRow[]> {
    if (new Set(supplied.map(ref => ref.id)).size !== supplied.length) fail("invalid_input", "消耗品が重複しています。", 422);
    if (!supplied.length) return [];
    const found = new Map((await tx.query<ProductRow>(`SELECT ${productColumns} FROM lp2.products p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1 AND p.id=ANY($2::uuid[])`, [owner, supplied.map(ref => ref.id)])).rows.map(row => [row.id, row]));
    return supplied.map(ref => {
      const row = found.get(ref.id);
      if (!row) return fail("not_found", "品目が見つかりません。", 404);
      assertRevisions([planningRef(row)], [ref]);
      if (row.product_kind === "durable") conflict("耐久品は家事の消耗品として関連付けられません。");
      if (row.status !== "active" && !prior.has(row.id)) conflict("使用終了・取消済みの品目は新しく関連付けられません。");
      return row;
    });
  }
  private async associated(tx: SqlConnection, owner: string, choreId: string, routineId: string) {
    return (await tx.query("SELECT 1 FROM lp2.household_chore_routines WHERE owner_id=$1 AND chore_id=$2 AND routine_id=$3", [owner, choreId, routineId])).rows.length > 0;
  }
  private async routineCount(tx: SqlConnection, owner: string, choreId: string) {
    return Number((await tx.query<{ n: string | number }>("SELECT count(*) AS n FROM lp2.household_chore_routines WHERE owner_id=$1 AND chore_id=$2", [owner, choreId])).rows[0].n);
  }
  private assertActive(chore: ChoreRow, message: string) {
    if (chore.status !== "active") conflict(message);
    assertRevisable(chore.revision);
  }
  /** none/replace/retire never pause a Routine on the person's behalf. */
  private assertNotRunning(routine: RoutineState | null) {
    if (routine && routine.status === "active" && routine.state === "running") fail("routine_running", "現在の繰返しを先に休止または使用終了してください。");
  }
  private async attachNewRoutine(tx: SqlConnection, owner: string, choreId: string, content: RoutineContent) {
    const created = await this.tasks.createRoutineInTransaction(tx, owner, content);
    await tx.query("INSERT INTO lp2.household_chore_routines(owner_id,chore_id,routine_id) VALUES($1,$2,$3)", [owner, choreId, created.routine_id]);
    await tx.query("UPDATE lp2.household_chores SET current_routine_id=$3 WHERE owner_id=$1 AND id=$2", [owner, choreId, created.routine_id]);
  }
  private async writeProducts(tx: SqlConnection, owner: string, choreId: string, products: ProductRow[]) {
    await tx.query("DELETE FROM lp2.household_product_links WHERE owner_id=$1 AND chore_id=$2", [owner, choreId]);
    for (const product of products) await tx.query("INSERT INTO lp2.household_product_links(owner_id,chore_id,product_id) VALUES($1,$2,$3)", [owner, choreId, product.id]);
  }
  /** chore, current Routine and default Products: the correction decision set. */
  private async choreRefs(tx: SqlConnection, owner: string, chore: ChoreRow) {
    const current = chore.current_routine_id ? [planningRef(await this.routineState(tx, owner, chore.current_routine_id))] : [];
    return uniquePlanningRefs([planningRef(chore), ...current, ...(await this.defaultProducts(tx, owner, chore.id)).map(planningRef)]);
  }
  private async result(tx: SqlConnection, owner: string, id: string, extra: RecordRef[] = []): Promise<HouseholdChoreResult> {
    const chore = await this.chore(tx, owner, id);
    return { chore_id: id, routine_id: chore.current_routine_id, refs: uniquePlanningRefs([...extra, ...(await this.choreRefs(tx, owner, chore))]) };
  }

  async createChore(owner: string, raw: unknown): Promise<HouseholdChoreResult> {
    const input = parse(createChoreInput, raw);
    return runCommand(this.store, owner, requestLabels["household.chore.create"], input, async tx => {
      const products = await this.checkProducts(tx, owner, input.products, new Set());
      assertRevisions(products.map(planningRef), input.expected_revisions);
      const id = await registerRecord(tx, owner, "household_chore");
      await tx.query("INSERT INTO lp2.household_chores(owner_id,id,name,note,location,current_routine_id) VALUES($1,$2,$3,$4,$5,NULL)", [owner, id, input.name, input.note, input.location]);
      if (input.routine) await this.attachNewRoutine(tx, owner, id, input.routine);
      await this.writeProducts(tx, owner, id, products);
      return this.result(tx, owner, id);
    });
  }
  async correctChore(owner: string, raw: unknown): Promise<HouseholdChoreResult> {
    const input = parse(correctChoreInput, raw);
    return runCommand(this.store, owner, requestLabels["household.chore.correct"], input, async tx => {
      const chore = await this.chore(tx, owner, input.chore_id);
      const current = chore.current_routine_id ? await this.routineState(tx, owner, chore.current_routine_id) : null;
      const previous = await this.defaultProducts(tx, owner, chore.id);
      const requested = await this.checkProducts(tx, owner, input.products, new Set(previous.map(product => product.id)));
      // Complete old and new decision refs are checked before any helper mutates them.
      assertRevisions(uniquePlanningRefs([planningRef(chore), ...(current ? [planningRef(current)] : []), ...previous.map(planningRef), ...requested.map(planningRef)]), input.expected_revisions);
      this.assertActive(chore, "使用終了した家事は訂正できません。");
      const scheduling = input.scheduling;
      if (scheduling.mode !== "keep") this.assertNotRunning(current);
      if (scheduling.mode === "replace" && await this.routineCount(tx, owner, chore.id) >= maximumHouseholdLinks) conflict("この家事の繰返し履歴は上限に達しています。");
      // Chore metadata never rewrites Routine or Task title snapshots.
      await tx.query("UPDATE lp2.household_chores SET name=$3,note=$4,location=$5 WHERE owner_id=$1 AND id=$2", [owner, chore.id, input.name, input.note, input.location]);
      await this.writeProducts(tx, owner, chore.id, requested);
      if (scheduling.mode === "none") await tx.query("UPDATE lp2.household_chores SET current_routine_id=NULL WHERE owner_id=$1 AND id=$2", [owner, chore.id]);
      if (scheduling.mode === "replace") await this.attachNewRoutine(tx, owner, chore.id, scheduling.routine);
      await bumpPlanning(tx, owner, chore);
      return this.result(tx, owner, chore.id, scheduling.mode !== "keep" && current ? [planningRef(current)] : []);
    });
  }
  async retireChore(owner: string, raw: unknown): Promise<HouseholdChoreResult> {
    const input = parse(retireChoreInput, raw);
    return runCommand(this.store, owner, requestLabels["household.chore.retire"], input, async tx => {
      const chore = await this.chore(tx, owner, input.chore_id);
      const current = chore.current_routine_id ? await this.routineState(tx, owner, chore.current_routine_id) : null;
      assertRevisions(uniquePlanningRefs([planningRef(chore), ...(current ? [planningRef(current)] : [])]), input.expected_revisions);
      this.assertActive(chore, "この家事はすでに使用終了しています。");
      // An action precondition only: pending Tasks, Activities, purchases and stock stay as they are.
      this.assertNotRunning(current);
      const ref = await bumpPlanning(tx, owner, chore);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, chore.id]);
      return { chore_id: chore.id, routine_id: chore.current_routine_id, refs: uniquePlanningRefs([ref, ...(current ? [planningRef(current)] : [])]) };
    });
  }
  /**
   * One performance: validate the exact decision set, obtain the Task through canonical helpers,
   * optionally create or attach an Activity while keeping every existing link, complete it, then
   * record the Household relationship rows. Nothing is deduplicated by name or date.
   */
  async record(owner: string, raw: unknown): Promise<HouseholdRecordResult> {
    const input = parse(recordChoreInput, raw);
    return runCommand(this.store, owner, requestLabels["household.record"], input, tx => this.recordInTransaction(tx, owner, input));
  }
  /** Canonical read-only preparation, shared by the composite stock preview and actual writer. */
  private async prepareRecordInTransaction(tx: SqlConnection, owner: string, input: z.infer<typeof recordChoreInput>) {
      const chore = await this.chore(tx, owner, input.chore_id), target = input.target, choice = input.activity;
      const decision: RecordRef[] = [planningRef(chore)];
      let occurrence: TaskDetailDto | null = null, scheduled: { as_of: string; view: HouseholdRoutineProjection } | null = null;
      if (target.kind === "occurrence") {
        occurrence = await this.tasks.getTaskInTransaction(tx, owner, target.task_id);
        decision.push(...occurrence.refs);
        // Link replacement keeps every existing Activity link, so each retained link is part of the decision.
        if (choice.action !== "none") decision.push(...occurrence.activities.map(planningRef));
      } else if (target.kind === "materialize") {
        if (!chore.current_routine_id) return fail("household_unscheduled", "現在の繰返しがない家事は予定回を作れません。単発の実施として記録してください。");
        scheduled = { as_of: target.as_of, view: await this.routineView(tx, owner, chore.current_routine_id, target.as_of) };
        decision.push(...scheduled.view.refs);
      }
      const existing = choice.action === "existing" ? await this.activities.getInTransaction(tx, owner, choice.activity.id) : null;
      if (existing) decision.push(...existing.refs);
      const priorProducts = occurrence ? await this.taskProducts(tx, owner, occurrence.task.id) : [];
      const products = await this.checkProducts(tx, owner, input.products, new Set(priorProducts.map(product => product.id)));
      decision.push(...products.map(planningRef));
      this.assertActive(chore, "使用終了した家事には実施を記録できません。");
      if (target.kind === "ad_hoc" && chore.current_routine_id) fail("household_scheduled", "繰返しのある家事は、追加実施または予定回として記録してください。");
      if (target.kind === "extra" && !chore.current_routine_id) fail("household_unscheduled", "繰返しのない家事は、単発の実施として記録してください。");
      if (occurrence) {
        if (!occurrence.task.routine_id || !await this.associated(tx, owner, chore.id, occurrence.task.routine_id)) conflict("この家事の繰返しの予定回ではありません。");
        if (occurrence.task.status !== "active" || occurrence.task.state !== "todo") fail("planning_conflict", "未完了の予定回だけを記録できます。");
      }
      let candidate: string | null = null;
      if (scheduled) {
        const view = scheduled.view;
        if (view.routine.status !== "active" || view.routine.state !== "running") fail("routine_paused", "休止中・使用終了の繰返しからは予定回を作りません。追加実施として記録してください。");
        if (view.pending_task) fail("routine_pending", "未完了の予定回があります。その回を選んで記録してください。");
        if (!view.next_candidate) return fail("invalid_routine", "次の候補がありません。");
        // The early guard: a future candidate is never completed early; an extra performance remains available.
        if (view.next_candidate > input.completed_on) fail("candidate_not_due", "次の予定日が完了日より後です。追加実施として記録してください。");
        candidate = view.next_candidate;
      }
      if (existing && (existing.activity.status !== "active" || existing.activity.activity_kind !== "generic")) conflict("有効な汎用活動を選んでください。");
      if (new Set([...priorProducts, ...products].map(product => product.id)).size > maximumHouseholdLinks) fail("invalid_input", "消耗品が多すぎます。", 422);

      return { chore, target, choice, decision: uniquePlanningRefs(decision), occurrence, scheduled, existing, products, candidate };
  }
  async recordDecisionRefsInTransaction(tx: SqlConnection, owner: string, raw: unknown): Promise<RecordRef[]> {
    return (await this.prepareRecordInTransaction(tx, owner, parse(recordChoreInput, raw))).decision;
  }
  /** Composite callers supply already-validated extra decision refs; never starts another owner transaction. */
  async recordInTransaction(tx: SqlConnection, owner: string, raw: unknown, extraDecisionRefs: RecordRef[] = []): Promise<HouseholdRecordResult> {
    const input = parse(recordChoreInput, raw);
    const { chore, target, choice, decision, occurrence, scheduled, existing, products, candidate } = await this.prepareRecordInTransaction(tx, owner, input);
    assertRevisions(uniquePlanningRefs([...decision, ...extraDecisionRefs]), input.expected_revisions);
      let taskId: string;
      if (target.kind === "ad_hoc" || target.kind === "extra") {
        taskId = (await this.tasks.createTaskInTransaction(tx, owner, taskHelperContent(target.task))).task_id;
        await tx.query("INSERT INTO lp2.household_task_links(owner_id,chore_id,task_id) VALUES($1,$2,$3)", [owner, chore.id, taskId]);
      } else if (scheduled) {
        const made = await this.tasks.materializeNextInTransaction(tx, owner, { routine_id: scheduled.view.routine.id, expected_revisions: scheduled.view.refs, as_of: scheduled.as_of });
        if (made.occurrence_on !== candidate) fail("invalid_routine", "次の候補が変わりました。最新の内容を確認してください。");
        taskId = made.task_id;
      } else taskId = occurrence!.task.id;
      let activityId: string | null = null;
      if (choice.action === "create") {
        activityId = (await this.activities.createInTransaction(tx, owner, { ...choice.value, activity_kind: "generic", domains: [...new Set<Domain>([...choice.value.domains, "household"])] })).activity_id;
      } else if (existing) {
        const shared = existing.activity, time = shared.time.kind === "interval" ? { kind: "interval", start: shared.time.start, end: shared.time.end, timezone: shared.time.timezone } : shared.time;
        // Title, time and other Domains stay; only a missing household Domain is added through the canonical correction.
        if (!shared.domains.includes("household")) await this.activities.correctInTransaction(tx, owner, { activity_id: shared.id, expected_revisions: existing.refs, title: shared.title, activity_kind: "generic", time, domains: [...shared.domains, "household"] });
        activityId = shared.id;
      }
      if (activityId) {
        const current = await this.tasks.getTaskInTransaction(tx, owner, taskId);
        if (!current.activities.some(link => link.id === activityId)) {
          const retained = current.activities.map(planningRef), added = (await this.activities.getInTransaction(tx, owner, activityId)).refs;
          await this.tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: taskId, activities: [...retained, ...added], expected_revisions: [...current.refs, ...retained, ...added] });
        }
      }
      const linked = await this.tasks.getTaskInTransaction(tx, owner, taskId);
      await this.tasks.completeTaskInTransaction(tx, owner, { task_id: taskId, expected_revisions: linked.refs, completed_on: input.completed_on });
      for (const product of products) await tx.query("INSERT INTO lp2.household_task_product_links(owner_id,task_id,product_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [owner, taskId, product.id]);
      const choreRef = await bumpPlanning(tx, owner, chore);
      const task = await this.tasks.getTaskInTransaction(tx, owner, taskId), routineId = task.task.routine_id ?? chore.current_routine_id;
      const routine: HouseholdRoutineProjection | null = routineId ? await this.routineView(tx, owner, routineId, input.completed_on) : null;
      const activityRefs = activityId ? (await this.activities.getInTransaction(tx, owner, activityId)).refs : [];
      return { chore_id: chore.id, task_id: taskId, activity_id: activityId, routine_id: routineId, task, routine, refs: uniquePlanningRefs([choreRef, ...task.refs, ...activityRefs]) };
  }

  /** The latest completed performance day of each chore, by the chore list's rule, in one set query. */
  async lastPerformedOnInTransaction(tx: SqlConnection, owner: string, choreIds: string[]): Promise<Map<string, string>> {
    if (!choreIds.length) return new Map();
    return new Map((await tx.query<{ chore_id: string; completed_on: string }>(`WITH m AS (${members}) SELECT m.chore_id,to_char(max(t.completed_on),'YYYY-MM-DD') AS completed_on FROM ${performances} GROUP BY m.chore_id`, [owner, choreIds])).rows.map(row => [row.chore_id, row.completed_on]));
  }
  private async lastPerformance(tx: SqlConnection, owner: string, choreId: string, membership: HouseholdMembership | null): Promise<HouseholdPerformanceDto | null> {
    return (await tx.query<HouseholdPerformanceDto>(`WITH m AS (${members}) SELECT t.id AS task_id,t.title,to_char(t.completed_on,'YYYY-MM-DD') AS completed_on,m.membership,t.routine_id FROM ${performances}
      AND ($3::text IS NULL OR m.membership=$3::text) ORDER BY t.completed_on DESC,t.id DESC LIMIT 1`, [owner, [choreId], membership])).rows[0] ?? null;
  }
  private async detail(tx: SqlConnection, owner: string, id: string, asOf: string): Promise<HouseholdChoreDetail> {
    const chore = await this.chore(tx, owner, id);
    // The current association first, then the newest Routine record; the id breaks creation-time ties.
    const associations = (await tx.query<{ routine_id: string }>("SELECT a.routine_id FROM lp2.household_chore_routines a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.routine_id WHERE a.owner_id=$1 AND a.chore_id=$2 ORDER BY a.routine_id IS DISTINCT FROM $3::uuid,r.created_at DESC,a.routine_id DESC", [owner, id, chore.current_routine_id])).rows;
    const views = await this.routineViews(tx, owner, associations.map(association => association.routine_id), asOf);
    const routines: HouseholdRoutineAssociationDto[] = [];
    let current: HouseholdRoutineProjection | null = null;
    for (const [routineId, view] of views) {
      const isCurrent = routineId === chore.current_routine_id;
      if (isCurrent) current = view;
      // Historical Routines keep their own canonical state; only the current one supplies the next candidate.
      routines.push({ routine: view.routine, current: isCurrent, pending_task_id: view.pending_task?.id ?? null, last_completed_on: view.last_completion?.completed_on ?? null });
    }
    const products = await this.defaultProducts(tx, owner, id);
    const historyTotal = Number((await tx.query<{ n: string | number }>(`WITH m AS (${members}) SELECT count(*) AS n FROM m`, [owner, [id]])).rows[0].n);
    const correct = uniquePlanningRefs([planningRef(chore), ...(current ? current.refs : []), ...products.map(planningRef)]);
    let pending: HouseholdPendingAction | null = null;
    if (current?.pending_task && current.pending_task.status === "active") {
      const task = await this.tasks.getTaskInTransaction(tx, owner, current.pending_task.id);
      pending = { task_id: task.task.id, refs: uniquePlanningRefs([planningRef(chore), ...task.refs]), activity_refs: task.activities.map(planningRef) };
    }
    const runnable = current && current.routine.status === "active" && current.routine.state === "running" && !current.pending_task;
    return {
      chore, as_of: asOf, current_routine: current, routines, routines_total_count: routines.length,
      last_performed: await this.lastPerformance(tx, owner, id, null), last_scheduled_completion: await this.lastPerformance(tx, owner, id, "scheduled"),
      products, products_total_count: products.length, history_total_count: historyTotal, refs: correct,
      action_refs: { correct, retire: uniquePlanningRefs([planningRef(chore), ...(current ? current.refs : [])]), record_standalone: [planningRef(chore)], record_materialize: runnable && current ? uniquePlanningRefs([planningRef(chore), ...current.refs]) : null, record_pending: pending },
    };
  }
  async getChore(owner: string, rawId: string, rawAsOf: string): Promise<HouseholdChoreDetail> {
    const id = parse(uuid, rawId), asOf = parse(planningDate, rawAsOf);
    return this.store.read(owner, tx => this.detail(tx, owner, id, asOf));
  }
  async listChores(owner: string, raw: unknown): Promise<HouseholdPage<HouseholdChoreListItem>> {
    const input = parse(householdChoreListInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "household_chores", as_of: input.as_of, status: input.status, q: input.q ?? null, location: input.location ?? null, scheduling: input.scheduling ?? null });
    const after = decodeCursor(input.cursor, fingerprint, values => values.length === 2 && isUuid(values[1]));
    return this.store.read(owner, async tx => {
      const values: unknown[] = [owner], where = ["c.owner_id=$1"], add = (sql: string, ...args: unknown[]) => { let text = sql; for (const arg of args) { values.push(arg); text = text.replace("?", `$${values.length}`); } where.push(text); };
      if (input.status !== "all") add("r.status=?::text", input.status);
      if (input.q) add("strpos(lower(c.name),lower(?::text))>0", input.q);
      if (input.location !== undefined) add("c.location=?::text", input.location);
      if (input.scheduling === "none") where.push("c.current_routine_id IS NULL");
      if (input.scheduling === "running" || input.scheduling === "paused") add("rr.status='active' AND rt.state=?::text", input.scheduling);
      if (input.scheduling === "retired") where.push("rr.status='cancelled'");
      const from = "FROM lp2.household_chores c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id LEFT JOIN lp2.routines rt ON rt.owner_id=c.owner_id AND rt.id=c.current_routine_id LEFT JOIN lp2.records rr ON rr.owner_id=rt.owner_id AND rr.id=rt.id";
      const total = Number((await tx.query<{ n: string | number }>(`SELECT count(*) AS n ${from} WHERE ${where.join(" AND ")}`, values)).rows[0].n);
      if (after) add(`(c.name COLLATE "C">?::text COLLATE "C" OR (c.name COLLATE "C"=?::text COLLATE "C" AND c.id>?::uuid))`, after[0], after[0], after[1]);
      values.push(input.limit + 1);
      const rows = (await tx.query<ChoreRow>(`SELECT ${choreColumns} ${from} WHERE ${where.join(" AND ")} ORDER BY c.name COLLATE "C",c.id LIMIT $${values.length}`, values)).rows;
      // Page enrichment is a constant number of set queries over only this page's chores, never per row.
      const page = rows.slice(0, input.limit), ids = page.map(chore => chore.id);
      const views = await this.routineViews(tx, owner, page.flatMap(chore => chore.current_routine_id ? [chore.current_routine_id] : []), input.as_of);
      const productCounts = new Map((await tx.query<{ chore_id: string; n: string | number }>("SELECT chore_id,count(*) AS n FROM lp2.household_product_links WHERE owner_id=$1 AND chore_id=ANY($2::uuid[]) GROUP BY chore_id", [owner, ids])).rows.map(row => [row.chore_id, Number(row.n)]));
      const lastPerformed = await this.lastPerformedOnInTransaction(tx, owner, ids);
      const items: HouseholdChoreListItem[] = page.map(chore => {
        const view = chore.current_routine_id ? views.get(chore.current_routine_id)! : null;
        return {
          chore, product_count: productCounts.get(chore.id) ?? 0, last_performed_on: lastPerformed.get(chore.id) ?? null,
          current_routine: view ? { id: view.routine.id, title: view.routine.title, state: view.routine.state, status: view.routine.status, revision: view.routine.revision, rule_kind: view.routine.rule_kind, next_candidate: view.next_candidate, pending_task_id: view.pending_task?.id ?? null } : null,
        };
      });
      const last = rows[input.limit - 1];
      return { items, total_count: total, has_more: rows.length > input.limit, next_cursor: rows.length > input.limit ? encodeCursor(fingerprint, [last.name, last.id]) : null };
    });
  }
  async listHistory(owner: string, raw: unknown): Promise<HouseholdPage<HouseholdHistoryItem>> {
    const input = parse(householdHistoryInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "household_history", chore_id: input.chore_id, status: input.status, state: input.state ?? null, membership: input.membership ?? null, from: input.from ?? null, to: input.to ?? null });
    const after = decodeCursor(input.cursor, fingerprint, values => values.length === 2 && /^(\d{4}-\d{2}-\d{2})?$/.test(values[0]) && isUuid(values[1]));
    return this.store.read(owner, async tx => {
      await this.chore(tx, owner, input.chore_id);
      const values: unknown[] = [owner, [input.chore_id]], where = ["true"], add = (sql: string, ...args: unknown[]) => { let text = sql; for (const arg of args) { values.push(arg); text = text.replace("?", `$${values.length}`); } where.push(text); };
      if (input.status !== "all") add("h.status=?::text", input.status);
      if (input.state) add("h.state=?::text", input.state);
      if (input.membership) add("h.membership=?::text", input.membership);
      if (input.from) add(`h.history_key<>'' AND h.history_key COLLATE "C">=?::text COLLATE "C"`, input.from);
      if (input.to) add(`h.history_key<>'' AND h.history_key COLLATE "C"<=?::text COLLATE "C"`, input.to);
      const base = `WITH m AS (${members}), h AS (SELECT ${historyColumns} FROM m JOIN lp2.tasks t ON t.owner_id=$1 AND t.id=m.id JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id)`;
      const total = Number((await tx.query<{ n: string | number }>(`${base} SELECT count(*) AS n FROM h WHERE ${where.join(" AND ")}`, values)).rows[0].n);
      if (after) add(`(h.history_key COLLATE "C"<?::text COLLATE "C" OR (h.history_key COLLATE "C"=?::text COLLATE "C" AND h.id<?::uuid))`, after[0], after[0], after[1]);
      values.push(input.limit + 1);
      const rows = (await tx.query<TaskListItem & { membership: HouseholdMembership; history_key: string }>(`${base} SELECT * FROM h WHERE ${where.join(" AND ")} ORDER BY h.history_key COLLATE "C" DESC,h.id DESC LIMIT $${values.length}`, values)).rows;
      // Every Activity link (cancelled ones too) and every performance Product of the page in two set queries.
      const page = rows.slice(0, input.limit), ids = page.map(row => row.id);
      const activities = grouped<PlanningRecordDto>((await tx.query<PlanningRecordDto & { group_id: string }>("SELECT l.task_id AS group_id,r.id,r.record_type AS type,r.revision,r.status,r.certainty,r.source_item_id FROM lp2.task_activity_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.activity_id WHERE l.owner_id=$1 AND l.task_id=ANY($2::uuid[]) ORDER BY l.task_id,r.id", [owner, ids])).rows);
      const products = await this.taskProductsFor(tx, owner, ids);
      const items: HouseholdHistoryItem[] = page.map(({ history_key, ...row }) => ({ ...row, history_on: history_key || null, activities: activities.get(row.id) ?? [], products: products.get(row.id) ?? [] }));
      const last = rows[input.limit - 1];
      return { items, total_count: total, has_more: rows.length > input.limit, next_cursor: rows.length > input.limit ? encodeCursor(fingerprint, [last.history_key, last.id]) : null };
    });
  }
  async listLocations(owner: string, raw: unknown): Promise<HouseholdPage<HouseholdLocationDto>> {
    const input = parse(householdLocationsInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "household_locations", q: input.q ?? null });
    const after = decodeCursor(input.cursor, fingerprint, values => values.length === 1);
    return this.store.read(owner, async tx => {
      const values: unknown[] = [owner], where = ["c.owner_id=$1", "r.status='active'", "c.location IS NOT NULL"];
      if (input.q) { values.push(input.q); where.push(`strpos(lower(c.location),lower($${values.length}::text))>0`); }
      const scope = `FROM lp2.household_chores c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id WHERE ${where.join(" AND ")}`;
      const total = Number((await tx.query<{ n: string | number }>(`SELECT count(DISTINCT c.location) AS n ${scope}`, values)).rows[0].n);
      let continuation = "";
      if (after) { values.push(after[0]); continuation = `WHERE l.location>$${values.length}::text COLLATE "C"`; }
      values.push(input.limit + 1);
      // Byte-order collation keeps grouping, ordering and the cursor comparison identical on every server.
      const rows = (await tx.query<{ location: string; chore_count: string | number }>(`SELECT l.location,count(*) AS chore_count FROM (SELECT c.location COLLATE "C" AS location ${scope}) l ${continuation} GROUP BY l.location ORDER BY l.location LIMIT $${values.length}`, values)).rows;
      const items = rows.slice(0, input.limit).map(row => ({ location: row.location, chore_count: Number(row.chore_count) }));
      return { items, total_count: total, has_more: rows.length > input.limit, next_cursor: rows.length > input.limit ? encodeCursor(fingerprint, [items.at(-1)!.location]) : null };
    });
  }
}
