import { z } from "zod";
import { sessionActivityChangeInput, sessionActivityInput, workAttachInput, workCancelInput, workCorrectInput, workListInput, workRecordInput, type CanonicalSessionActivity, type SessionDomain, type SessionPage, type SessionRelated, type WorkResult, type WorkView } from "../contracts/lp2-work-learning";
import { Lp2ActivityService } from "./activity";
import { bumpPlanning, decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint, planningRecord, planningRef, uniquePlanningRefs } from "./contexts";
import { assertRevisable } from "./fields";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { canonicalTimezone, checkLocalDate, dateToMinute, dayWindows, maximumIntervalMinutes, maximumPeriodDays, minuteMs } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

export async function sessionRelated(tx: SqlConnection, owner: string, id: string | null, type: "context" | "task" | "goal" | "purchase_line"): Promise<SessionRelated | null> {
  if (id === null) return null;
  const record = await planningRecord(tx, owner, id, type);
  const sql = type === "context" ? "SELECT name AS title,context_kind AS kind FROM lp2.contexts WHERE owner_id=$1 AND id=$2"
    : type === "task" ? "SELECT title,state FROM lp2.tasks WHERE owner_id=$1 AND id=$2"
      : type === "goal" ? "SELECT title,state FROM lp2.goals WHERE owner_id=$1 AND id=$2"
        : "SELECT p.name AS title FROM lp2.purchase_lines l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE l.owner_id=$1 AND l.id=$2";
  const detail = (await tx.query<{ title: string; kind?: string; state?: string }>(sql, [owner, id])).rows[0];
  if (!detail) return fail("not_found", "関連する記録が見つかりません。", 404);
  return { ...record, ...detail };
}
export async function checkSessionRelated(tx: SqlConnection, owner: string, supplied: RecordRef | null, type: "context" | "task" | "goal", priorId: string | null = null, project = false) {
  if (supplied === null) return null;
  const current = await sessionRelated(tx, owner, supplied.id, type);
  if (!current) return fail("not_found", "関連先が見つかりません。", 404);
  assertRevisions([planningRef(current)], [supplied]);
  if (current.status !== "active" && current.id !== priorId) fail("work_learning_conflict", "使用終了・取消済みの対象は新しく関連付けられません。");
  if (project && current.kind !== "project") fail("invalid_input", "仕事のProjectにはproject型の文脈を選んでください。", 422);
  return current;
}
/** Canonical child Context FKs are projected in reverse by Context Query, not copied to generic links. */
export async function updateSessionContext(tx: SqlConnection, owner: string, before: SessionRelated | null, after: SessionRelated | null): Promise<RecordRef[]> {
  if (before?.id === after?.id) return [];
  const changed: RecordRef[] = [];
  if (before) changed.push(await bumpPlanning(tx, owner, before));
  if (after) changed.push(await bumpPlanning(tx, owner, after));
  return changed;
}
export async function createSessionActivity(activities: Lp2ActivityService, tx: SqlConnection, owner: string, content: z.infer<typeof sessionActivityInput>, domain: SessionDomain) {
  return activities.createInTransaction(tx, owner, { ...content, activity_kind: "generic", domains: [...new Set([...content.domains, domain])] });
}
export async function attachSessionActivity(activities: Lp2ActivityService, tx: SqlConnection, owner: string, supplied: RecordRef, domain: SessionDomain) {
  const view = await activities.getInTransaction(tx, owner, supplied.id);
  assertRevisions(view.refs, [supplied]);
  if (view.activity.status !== "active" || view.activity.activity_kind !== "generic") fail("work_learning_conflict", "有効な汎用活動を選んでください。");
  const currentTime = view.activity.time;
  const time = currentTime.kind === "interval" ? { kind: "interval", start: currentTime.start, end: currentTime.end, timezone: currentTime.timezone } : currentTime;
  if (!view.activity.domains.includes(domain)) await activities.correctInTransaction(tx, owner, { activity_id: supplied.id, expected_revisions: view.refs, title: view.activity.title, activity_kind: "generic", time, domains: [...view.activity.domains, domain] });
  return activities.getInTransaction(tx, owner, supplied.id);
}
export async function replaceSessionActivity(activities: Lp2ActivityService, tx: SqlConnection, owner: string, current: CanonicalSessionActivity, change: z.infer<typeof sessionActivityChangeInput>, domain: SessionDomain) {
  if (change.action === "replace") await activities.correctInTransaction(tx, owner, { ...change.value, activity_id: current.activity.id, expected_revisions: current.refs, activity_kind: "generic", domains: [...new Set([...change.value.domains, domain])] });
}
export async function touchSession(tx: SqlConnection, owner: string, current: RecordRef, cancel = false) {
  assertRevisable(current.revision);
  await tx.query(`UPDATE lp2.records SET revision=revision+1,updated_at=now()${cancel ? ",status='cancelled'" : ""} WHERE owner_id=$1 AND id=$2`, [owner, current.id]);
}
export function assertSessionActive(status: string, subject = "専門記録") { if (status !== "active") fail("work_learning_conflict", `使用終了・取消済みの${subject}は変更できません。`); }
export type SessionList = z.infer<typeof workListInput> & { material?: string; goal?: string };
export async function sessionPageIds(tx: SqlConnection, owner: string, raw: SessionList, family: "work" | "learning") {
  const from = checkLocalDate(raw.from), to = checkLocalDate(raw.to), timezone = canonicalTimezone(raw.tz);
  if (from > to || (dateToMinute(to) - dateToMinute(from)) / 1440 + 1 > maximumPeriodDays) fail("invalid_period", "期間は366日以内にしてください。", 422);
  const windows = dayWindows(from, to, timezone), start = windows[0].start, end = windows[windows.length - 1].end;
  const fingerprint = planningQueryFingerprint({ owner, family, from, to, timezone, status: raw.status, context: raw.context ?? null, task: raw.task ?? null, material: raw.material ?? null, goal: raw.goal ?? null });
  const after = decodePlanningCursor(raw.cursor, fingerprint);
  const values: unknown[] = [owner, from, to, new Date((start - maximumIntervalMinutes) * minuteMs).toISOString(), new Date(end * minuteMs).toISOString(), new Date(start * minuteMs).toISOString(), raw.status === "all" ? ["active", "cancelled"] : [raw.status]];
  const where = ["s.owner_id=$1", "r.status=ANY($7::text[])", "((a.time_kind='interval' AND a.start_at>=$4::timestamptz AND a.start_at<$5::timestamptz AND a.end_at>$6::timestamptz) OR (a.time_kind<>'interval' AND a.local_date BETWEEN $2::date AND $3::date))"];
  for (const [field, column] of [["context", family === "work" ? "project_id" : "context_id"], ["task", "task_id"], ...(family === "learning" ? [["material", "material_id"], ["goal", "goal_id"]] : [])]) {
    const value = raw[field as keyof SessionList]; if (value !== undefined) { values.push(value); where.push(`s.${column}=$${values.length}::uuid`); }
  }
  const base = `FROM lp2.${family === "work" ? "work_sessions" : "learning_sessions"} s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id JOIN lp2.activities a ON a.owner_id=s.owner_id AND a.id=s.activity_id WHERE ${where.join(" AND ")}`;
  const count = (await tx.query<{ total: string }>(`SELECT count(*)::text AS total ${base}`, values)).rows[0].total;
  if (BigInt(count) > BigInt(Number.MAX_SAFE_INTEGER)) fail("summary_overflow", "件数が扱える範囲を超えています。", 422);
  if (after) values.push(after);
  values.push(raw.limit + 1);
  const rows = (await tx.query<{ id: string }>(`SELECT s.id ${base}${after ? ` AND s.id>$${values.length - 1}::uuid` : ""} ORDER BY s.id LIMIT $${values.length}`, values)).rows;
  return { period: { from, to, timezone }, ids: rows.slice(0, raw.limit), total_count: Number(count), has_more: rows.length > raw.limit, next_cursor: rows.length > raw.limit ? encodePlanningCursor(fingerprint, rows[raw.limit - 1].id) : null };
}

interface WorkRow { activity_id: string; project_id: string | null; task_id: string | null; content: string; result_note: string | null }
export class Lp2WorkService {
  private readonly activities: Lp2ActivityService;
  constructor(private readonly store: Lp2Store) { this.activities = new Lp2ActivityService(store); }
  private async view(tx: SqlConnection, owner: string, id: string): Promise<WorkView> {
    const record = await planningRecord(tx, owner, id, "work_session"), detail = (await tx.query<WorkRow>("SELECT activity_id,project_id,task_id,content,result_note FROM lp2.work_sessions WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
    if (!detail) return fail("not_found", "仕事の記録が見つかりません。", 404);
    const activity = await this.activities.getInTransaction(tx, owner, detail.activity_id), project = await sessionRelated(tx, owner, detail.project_id, "context"), task = await sessionRelated(tx, owner, detail.task_id, "task");
    return { work: { ...record, ...detail }, activity, project, task, refs: uniquePlanningRefs([planningRef(record), ...activity.refs, ...(project ? [project] : []), ...(task ? [task] : [])]) };
  }
  private async create(tx: SqlConnection, owner: string, input: z.infer<typeof workRecordInput> | z.infer<typeof workAttachInput>, attach: boolean): Promise<WorkResult> {
    const project = await checkSessionRelated(tx, owner, input.project, "context", null, true), task = await checkSessionRelated(tx, owner, input.task, "task");
    const activityId = attach ? (await attachSessionActivity(this.activities, tx, owner, input.activity as RecordRef, "work")).activity.id : (await createSessionActivity(this.activities, tx, owner, input.activity as z.infer<typeof sessionActivityInput>, "work")).activity_id;
    if ((await tx.query("SELECT s.id FROM lp2.work_sessions s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND s.activity_id=$2 AND r.status='active'", [owner, activityId])).rows.length) fail("work_learning_conflict", "この活動には既に有効な仕事の記録があります。");
    const id = await registerRecord(tx, owner, "work_session");
    await tx.query("INSERT INTO lp2.work_sessions(owner_id,id,activity_id,project_id,task_id,content,result_note) VALUES($1,$2,$3,$4,$5,$6,$7)", [owner, id, activityId, project?.id ?? null, task?.id ?? null, input.content, input.result_note]);
    await updateSessionContext(tx, owner, null, project);
    return { work_id: id, activity_id: activityId, refs: (await this.view(tx, owner, id)).refs };
  }
  record(owner: string, raw: unknown): Promise<WorkResult> { const input = parse(workRecordInput, raw); return runCommand(this.store, owner, "work.record", input, tx => this.create(tx, owner, input, false)); }
  attach(owner: string, raw: unknown): Promise<WorkResult> { const input = parse(workAttachInput, raw); return runCommand(this.store, owner, "work.attach", input, tx => this.create(tx, owner, input, true)); }
  async correct(owner: string, raw: unknown): Promise<WorkResult> {
    const input = parse(workCorrectInput, raw);
    return runCommand(this.store, owner, "work.correct", input, async tx => {
      const old = await this.view(tx, owner, input.work_id), project = await checkSessionRelated(tx, owner, input.project, "context", old.work.project_id, true), task = await checkSessionRelated(tx, owner, input.task, "task", old.work.task_id);
      assertRevisions(uniquePlanningRefs([...old.refs, ...(project ? [project] : []), ...(task ? [task] : [])]), input.expected_revisions); assertSessionActive(old.work.status);
      await replaceSessionActivity(this.activities, tx, owner, old.activity, input.activity, "work");
      await tx.query("UPDATE lp2.work_sessions SET project_id=$3,task_id=$4,content=$5,result_note=$6 WHERE owner_id=$1 AND id=$2", [owner, input.work_id, project?.id ?? null, task?.id ?? null, input.content, input.result_note]);
      const contexts = await updateSessionContext(tx, owner, old.project, project); await touchSession(tx, owner, old.work);
      return { work_id: input.work_id, activity_id: old.work.activity_id, refs: uniquePlanningRefs([...(await this.view(tx, owner, input.work_id)).refs, ...contexts]) };
    });
  }
  async cancel(owner: string, raw: unknown): Promise<WorkResult> {
    const input = parse(workCancelInput, raw);
    return runCommand(this.store, owner, "work.cancel", input, async tx => {
      const old = await this.view(tx, owner, input.work_id); assertRevisions(old.refs, input.expected_revisions); assertSessionActive(old.work.status);
      if (input.activity_action === "cancel" && old.activity.activity.status === "active") await this.activities.cancelInTransaction(tx, owner, { activity_id: old.work.activity_id, expected_revisions: old.activity.refs });
      await touchSession(tx, owner, old.work, true);
      return { work_id: input.work_id, activity_id: old.work.activity_id, refs: (await this.view(tx, owner, input.work_id)).refs };
    });
  }
  getWork(owner: string, id: string): Promise<WorkView> { const normalized = parse(uuid, id); return this.store.read(owner, tx => this.view(tx, owner, normalized)); }
  async listWork(owner: string, raw: unknown): Promise<SessionPage<WorkView>> {
    const query = parse(workListInput, raw);
    return this.store.read(owner, async tx => { const { ids, ...page } = await sessionPageIds(tx, owner, query, "work"); const items = []; for (const row of ids) items.push(await this.view(tx, owner, row.id)); return { ...page, items }; });
  }
}
