import { z } from "zod";
import { learningAttachInput, learningCancelInput, learningCorrectInput, learningListInput, learningRecordInput, materialCorrectInput, materialListInput, materialRecordInput, materialRetireInput, sessionActivityInput, type LearningMaterialView, type LearningProgress, type LearningResult, type LearningView, type MaterialResult, type SessionPage } from "../contracts/lp2-work-learning";
import { Lp2ActivityService } from "./activity";
import { decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint, planningRecord, planningRef, uniquePlanningRefs } from "./contexts";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { attachSessionActivity, assertSessionActive, checkSessionRelated, createSessionActivity, replaceSessionActivity, sessionPageIds, sessionRelated, touchSession, updateSessionContext } from "./work";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

interface MaterialRow { title: string; url: string | null; note: string | null; unit_kind: LearningMaterialView["material"]["unit_kind"]; unit_label: string | null; total_quantity: string | null }
interface LearningRow { activity_id: string; material_id: string | null; context_id: string | null; task_id: string | null; goal_id: string | null; content: string; understanding_note: string | null; material_revision: number | null; material_title: string | null; progress_unit_kind: LearningProgress["unit_kind"] | null; progress_unit_label: string | null; progress_total: string | null; progress_value: string | null }
interface Snapshot { material_revision: number | null; material_title: string | null; progress_unit_kind: LearningProgress["unit_kind"] | null; progress_unit_label: string | null; progress_total: number | null; progress_value: number | null }
const emptySnapshot: Snapshot = { material_revision: null, material_title: null, progress_unit_kind: null, progress_unit_label: null, progress_total: null, progress_value: null };
const snapshotOf = (row: LearningRow): Snapshot => ({ material_revision: row.material_revision, material_title: row.material_title, progress_unit_kind: row.progress_unit_kind, progress_unit_label: row.progress_unit_label, progress_total: row.progress_total === null ? null : Number(row.progress_total), progress_value: row.progress_value === null ? null : Number(row.progress_value) });
/** Public quantities have at most 6dp; compute the percentage in exact micro-units and round half up to 6dp. */
function progressPercentage(snapshot: Snapshot): number | null {
  if (snapshot.progress_value === null || snapshot.progress_total === null || snapshot.progress_total === 0 || snapshot.progress_unit_kind === "unknown") return null;
  const micro = (value: number) => {
    const [mantissa, exponent = "0"] = value.toString().split("e"), [whole, fraction = ""] = mantissa.split(".");
    return BigInt(whole + fraction) * 10n ** BigInt(6 + Number(exponent) - fraction.length);
  };
  const total = micro(snapshot.progress_total), numerator = micro(snapshot.progress_value) * 100_000_000n;
  return Number((numerator + total / 2n) / total) / 1_000_000;
}

export class Lp2LearningService {
  private readonly activities: Lp2ActivityService;
  constructor(private readonly store: Lp2Store) { this.activities = new Lp2ActivityService(store); }
  private async materialView(tx: SqlConnection, owner: string, id: string): Promise<LearningMaterialView> {
    const record = await planningRecord(tx, owner, id, "learning_material");
    const row = (await tx.query<MaterialRow>("SELECT title,url,note,unit_kind,unit_label,total_quantity::text AS total_quantity FROM lp2.learning_materials WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
    if (!row) return fail("not_found", "教材が見つかりません。", 404);
    const links = (await tx.query<{ id: string }>("SELECT purchase_line_id AS id FROM lp2.material_purchase_links WHERE owner_id=$1 AND material_id=$2 ORDER BY purchase_line_id", [owner, id])).rows;
    const purchases = []; for (const link of links) purchases.push((await sessionRelated(tx, owner, link.id, "purchase_line"))!);
    return { material: { ...record, ...row, total_quantity: row.total_quantity === null ? null : Number(row.total_quantity) }, purchases, refs: uniquePlanningRefs([record, ...purchases]) };
  }
  private async purchaseRefs(tx: SqlConnection, owner: string, supplied: RecordRef[], previous: readonly RecordRef[] = []) {
    if (new Set(supplied.map(ref => ref.id)).size !== supplied.length) fail("invalid_input", "購入明細を重複して指定できません。", 422);
    const records = [];
    for (const ref of supplied) {
      const current = await sessionRelated(tx, owner, ref.id, "purchase_line"); if (!current) return fail("not_found", "購入明細が見つかりません。", 404);
      assertRevisions([planningRef(current)], [ref]);
      if (current.status !== "active" && !previous.some(old => old.id === current.id)) fail("work_learning_conflict", "取消済みの購入明細は新しく関連付けられません。");
      records.push(current);
    }
    return records;
  }
  private async writeMaterial(tx: SqlConnection, owner: string, id: string, input: z.infer<typeof materialRecordInput>, existing: boolean) {
    const values = [owner, id, input.title, input.url, input.note, input.unit_kind, input.unit_label, input.total_quantity];
    if (existing) await tx.query("UPDATE lp2.learning_materials SET title=$3,url=$4,note=$5,unit_kind=$6,unit_label=$7,total_quantity=$8 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.learning_materials(owner_id,id,title,url,note,unit_kind,unit_label,total_quantity) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", values);
    await tx.query("DELETE FROM lp2.material_purchase_links WHERE owner_id=$1 AND material_id=$2", [owner, id]);
    for (const purchase of input.purchases) await tx.query("INSERT INTO lp2.material_purchase_links(owner_id,material_id,purchase_line_id) VALUES($1,$2,$3)", [owner, id, purchase.id]);
  }
  async createMaterial(owner: string, raw: unknown): Promise<MaterialResult> {
    const input = parse(materialRecordInput, raw);
    return runCommand(this.store, owner, "learning.material.create", input, async tx => {
      await this.purchaseRefs(tx, owner, input.purchases);
      const id = await registerRecord(tx, owner, "learning_material"); await this.writeMaterial(tx, owner, id, input, false);
      return { material_id: id, refs: (await this.materialView(tx, owner, id)).refs };
    });
  }
  async correctMaterial(owner: string, raw: unknown): Promise<MaterialResult> {
    const input = parse(materialCorrectInput, raw);
    return runCommand(this.store, owner, "learning.material.correct", input, async tx => {
      const old = await this.materialView(tx, owner, input.material_id), purchases = await this.purchaseRefs(tx, owner, input.purchases, old.purchases);
      assertRevisions(uniquePlanningRefs([...old.refs, ...purchases]), input.expected_revisions); assertSessionActive(old.material.status, "教材");
      await this.writeMaterial(tx, owner, input.material_id, input, true); await touchSession(tx, owner, old.material);
      return { material_id: input.material_id, refs: (await this.materialView(tx, owner, input.material_id)).refs };
    });
  }
  async retireMaterial(owner: string, raw: unknown): Promise<MaterialResult> {
    const input = parse(materialRetireInput, raw);
    return runCommand(this.store, owner, "learning.material.retire", input, async tx => {
      const old = await this.materialView(tx, owner, input.material_id); assertRevisions(old.refs, input.expected_revisions); assertSessionActive(old.material.status, "教材"); await touchSession(tx, owner, old.material, true);
      return { material_id: input.material_id, refs: (await this.materialView(tx, owner, input.material_id)).refs };
    });
  }
  private async selectedMaterial(tx: SqlConnection, owner: string, supplied: RecordRef | null, previousId: string | null = null) {
    if (supplied === null) return null;
    const view = await this.materialView(tx, owner, supplied.id); assertRevisions([view.material], [supplied]);
    if (view.material.status !== "active" && view.material.id !== previousId) fail("work_learning_conflict", "使用終了した教材は新しく関連付けられません。");
    return view.material;
  }
  private snapshot(material: LearningMaterialView["material"] | null, value: number | null, previous?: Snapshot): Snapshot {
    if (material === null) { if (value !== null) fail("invalid_input", "進捗の数値を記録する場合は教材を選んでください。", 422); return { ...emptySnapshot }; }
    const snapshot = previous ? { ...previous, progress_value: value } : { material_revision: material.revision, material_title: material.title, progress_unit_kind: material.unit_kind, progress_unit_label: material.unit_label, progress_total: material.total_quantity, progress_value: value };
    if (snapshot.progress_unit_kind === "unknown" && value !== null) fail("invalid_input", "単位不明の進捗を数値へ変換できません。", 422);
    if (value !== null && snapshot.progress_total !== null && value > snapshot.progress_total) fail("invalid_input", "進捗が記録した総量を超えています。総量または進捗を確認してください。", 422);
    return snapshot;
  }
  private async sessionRow(tx: SqlConnection, owner: string, id: string) {
    const row = (await tx.query<LearningRow>("SELECT activity_id,material_id,context_id,task_id,goal_id,content,understanding_note,material_revision,material_title,progress_unit_kind,progress_unit_label,progress_total::text AS progress_total,progress_value::text AS progress_value FROM lp2.learning_sessions WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
    if (!row) return fail("not_found", "学習の記録が見つかりません。", 404); return row;
  }
  private async view(tx: SqlConnection, owner: string, id: string): Promise<LearningView> {
    const record = await planningRecord(tx, owner, id, "learning_session"), row = await this.sessionRow(tx, owner, id);
    const activity = await this.activities.getInTransaction(tx, owner, row.activity_id), material = row.material_id === null ? null : (await this.materialView(tx, owner, row.material_id)).material;
    const context = await sessionRelated(tx, owner, row.context_id, "context"), task = await sessionRelated(tx, owner, row.task_id, "task"), goal = await sessionRelated(tx, owner, row.goal_id, "goal");
    const snapshot = snapshotOf(row);
    const progress: LearningProgress | null = row.material_id === null ? null : { value: snapshot.progress_value, unit_kind: snapshot.progress_unit_kind!, unit_label: snapshot.progress_unit_label, total_quantity: snapshot.progress_total, material_revision: snapshot.material_revision!, material_title: snapshot.material_title!, percentage: progressPercentage(snapshot) };
    return { learning: { ...record, activity_id: row.activity_id, material_id: row.material_id, context_id: row.context_id, task_id: row.task_id, goal_id: row.goal_id, content: row.content, understanding_note: row.understanding_note }, activity, material, context, task, goal, progress, refs: uniquePlanningRefs([record, ...activity.refs, ...[material, context, task, goal].filter((value): value is NonNullable<typeof value> => value !== null)]) };
  }
  private async writeSession(tx: SqlConnection, owner: string, id: string, activityId: string, input: z.infer<typeof learningRecordInput> | z.infer<typeof learningAttachInput> | z.infer<typeof learningCorrectInput>, snapshot: Snapshot, existing: boolean) {
    const values = [owner, id, activityId, input.material?.id ?? null, input.context?.id ?? null, input.task?.id ?? null, input.goal?.id ?? null, input.content, input.understanding_note, snapshot.material_revision, snapshot.material_title, snapshot.progress_unit_kind, snapshot.progress_unit_label, snapshot.progress_total, snapshot.progress_value];
    if (existing) await tx.query("UPDATE lp2.learning_sessions SET activity_id=$3,material_id=$4,context_id=$5,task_id=$6,goal_id=$7,content=$8,understanding_note=$9,material_revision=$10,material_title=$11,progress_unit_kind=$12,progress_unit_label=$13,progress_total=$14,progress_value=$15 WHERE owner_id=$1 AND id=$2", values);
    else await tx.query("INSERT INTO lp2.learning_sessions(owner_id,id,activity_id,material_id,context_id,task_id,goal_id,content,understanding_note,material_revision,material_title,progress_unit_kind,progress_unit_label,progress_total,progress_value) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)", values);
  }
  private async create(tx: SqlConnection, owner: string, input: z.infer<typeof learningRecordInput> | z.infer<typeof learningAttachInput>, attach: boolean): Promise<LearningResult> {
    const material = await this.selectedMaterial(tx, owner, input.material), context = await checkSessionRelated(tx, owner, input.context, "context");
    await checkSessionRelated(tx, owner, input.task, "task"); await checkSessionRelated(tx, owner, input.goal, "goal");
    const snapshot = this.snapshot(material, input.progress_value);
    const activityId = attach ? (await attachSessionActivity(this.activities, tx, owner, input.activity as RecordRef, "learning")).activity.id : (await createSessionActivity(this.activities, tx, owner, input.activity as z.infer<typeof sessionActivityInput>, "learning")).activity_id;
    if ((await tx.query("SELECT s.id FROM lp2.learning_sessions s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND s.activity_id=$2 AND r.status='active'", [owner, activityId])).rows.length) fail("work_learning_conflict", "この活動には既に有効な学習の記録があります。");
    const id = await registerRecord(tx, owner, "learning_session"); await this.writeSession(tx, owner, id, activityId, input, snapshot, false); await updateSessionContext(tx, owner, null, context);
    return { learning_id: id, activity_id: activityId, refs: (await this.view(tx, owner, id)).refs };
  }
  record(owner: string, raw: unknown): Promise<LearningResult> { const input = parse(learningRecordInput, raw); return runCommand(this.store, owner, "learning.record", input, tx => this.create(tx, owner, input, false)); }
  attach(owner: string, raw: unknown): Promise<LearningResult> { const input = parse(learningAttachInput, raw); return runCommand(this.store, owner, "learning.attach", input, tx => this.create(tx, owner, input, true)); }
  async correct(owner: string, raw: unknown): Promise<LearningResult> {
    const input = parse(learningCorrectInput, raw);
    return runCommand(this.store, owner, "learning.correct", input, async tx => {
      const old = await this.view(tx, owner, input.learning_id), material = await this.selectedMaterial(tx, owner, input.material, old.learning.material_id), context = await checkSessionRelated(tx, owner, input.context, "context", old.learning.context_id), task = await checkSessionRelated(tx, owner, input.task, "task", old.learning.task_id), goal = await checkSessionRelated(tx, owner, input.goal, "goal", old.learning.goal_id);
      assertRevisions(uniquePlanningRefs([...old.refs, ...[material, context, task, goal].filter((value): value is NonNullable<typeof value> => value !== null)]), input.expected_revisions); assertSessionActive(old.learning.status);
      if (input.material?.id !== undefined && input.material.id !== old.learning.material_id && !input.refresh_material_snapshot) fail("invalid_input", "別の教材へ変更するときは、教材の単位・総量も明示的に更新してください。", 422);
      const previous = !input.refresh_material_snapshot && input.material?.id === old.learning.material_id ? snapshotOf(await this.sessionRow(tx, owner, input.learning_id)) : undefined;
      const snapshot = this.snapshot(material, input.progress_value, previous);
      await replaceSessionActivity(this.activities, tx, owner, old.activity, input.activity, "learning");
      await this.writeSession(tx, owner, input.learning_id, old.learning.activity_id, input, snapshot, true); const contexts = await updateSessionContext(tx, owner, old.context, context); await touchSession(tx, owner, old.learning);
      return { learning_id: input.learning_id, activity_id: old.learning.activity_id, refs: uniquePlanningRefs([...(await this.view(tx, owner, input.learning_id)).refs, ...contexts]) };
    });
  }
  async cancel(owner: string, raw: unknown): Promise<LearningResult> {
    const input = parse(learningCancelInput, raw);
    return runCommand(this.store, owner, "learning.cancel", input, async tx => {
      const old = await this.view(tx, owner, input.learning_id); assertRevisions(old.refs, input.expected_revisions); assertSessionActive(old.learning.status);
      if (input.activity_action === "cancel" && old.activity.activity.status === "active") await this.activities.cancelInTransaction(tx, owner, { activity_id: old.learning.activity_id, expected_revisions: old.activity.refs });
      await touchSession(tx, owner, old.learning, true);
      return { learning_id: input.learning_id, activity_id: old.learning.activity_id, refs: (await this.view(tx, owner, input.learning_id)).refs };
    });
  }
  getMaterial(owner: string, id: string): Promise<LearningMaterialView> { const normalized = parse(uuid, id); return this.store.read(owner, tx => this.materialView(tx, owner, normalized)); }
  getLearning(owner: string, id: string): Promise<LearningView> { const normalized = parse(uuid, id); return this.store.read(owner, tx => this.view(tx, owner, normalized)); }
  async listLearning(owner: string, raw: unknown): Promise<SessionPage<LearningView>> {
    const query = parse(learningListInput, raw);
    return this.store.read(owner, async tx => { const { ids, ...page } = await sessionPageIds(tx, owner, query, "learning"); const items = []; for (const row of ids) items.push(await this.view(tx, owner, row.id)); return { ...page, items }; });
  }
  async listMaterials(owner: string, raw: unknown = {}): Promise<SessionPage<LearningMaterialView>> {
    const query = parse(materialListInput, raw), fingerprint = planningQueryFingerprint({ owner, family: "learning_material", status: query.status, q: query.q ?? null, unit_kind: query.unit_kind ?? null }), after = decodePlanningCursor(query.cursor, fingerprint);
    return this.store.read(owner, async tx => {
      const values: unknown[] = [owner, query.status === "all" ? ["active", "cancelled"] : [query.status]], where = ["m.owner_id=$1", "r.status=ANY($2::text[])"];
      if (query.q) { values.push(query.q); where.push(`position(lower($${values.length}) in lower(m.title))>0`); }
      if (query.unit_kind) { values.push(query.unit_kind); where.push(`m.unit_kind=$${values.length}`); }
      const base = `FROM lp2.learning_materials m JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")}`;
      const total = (await tx.query<{ total: string }>(`SELECT count(*)::text AS total ${base}`, values)).rows[0].total;
      if (BigInt(total) > BigInt(Number.MAX_SAFE_INTEGER)) fail("summary_overflow", "件数が扱える範囲を超えています。", 422);
      if (after) values.push(after); values.push(query.limit + 1);
      const rows = (await tx.query<{ id: string }>(`SELECT m.id ${base}${after ? ` AND m.id>$${values.length - 1}::uuid` : ""} ORDER BY m.id LIMIT $${values.length}`, values)).rows;
      const items = []; for (const row of rows.slice(0, query.limit)) items.push(await this.materialView(tx, owner, row.id));
      return { items, total_count: Number(total), has_more: rows.length > query.limit, next_cursor: rows.length > query.limit ? encodePlanningCursor(fingerprint, rows[query.limit - 1].id) : null };
    });
  }
}
