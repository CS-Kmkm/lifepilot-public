import type { ContextDto, ContextMemberDto, PlanningPage, TaskRelatedSession } from "@/contracts/lp2-planning";
import type { LearningMaterialView, LearningProgress, LearningView as LearningDto, SessionPage, SessionRelated, WorkView as WorkDto } from "@/contracts/lp2-work-learning";
import type { ActivityView, RecordRef } from "../api";
import { buildContent, checkTitle, describeTime, draftFromTime, emptyTimeDraft, sameTime, type Content, type DiffRow, type FieldErrors, type RecordDraft } from "../drafts";
import { addDays, dayCount, domains, domainText, formatDate, formatPeriod, isLocalDate, readPageState, safeReturn, type Domain, type Status } from "../model";
import { isValidTimezone } from "../zoned";
import { maximumActivityTitleLength } from "@/lp2/types";

// Work, Learning, material and Context screens: read shapes of their Queries, drafts and the exact
// Command payloads built from them. Pure: no fetch, no DOM. The contract modules are imported for
// types only, because they also hold the server's validation schemas.

/** A session read: the canonical Activity is the shared ActivityView the Activity Query also returns. */
export type WorkView = Omit<WorkDto, "activity"> & { activity: ActivityView };
export type LearningView = Omit<LearningDto, "activity"> & { activity: ActivityView };
export type MaterialView = LearningMaterialView;
export type Material = LearningMaterialView["material"];
export type Progress = LearningProgress;
export type Related = SessionRelated;
export type Page<T> = SessionPage<T>;
export type Context = ContextDto;
export type RelatedSession = TaskRelatedSession;
export type Family = "work" | "learning";
/** One deduplicated Context member, including whether an explicit extra link exists. */
export type Member = ContextMemberDto;
export interface ContextDetail { context: Context; records: Member[]; records_total_count: number; records_has_more: boolean; records_next_cursor: string | null; refs: RecordRef[] }
export interface MemberPage extends PlanningPage<Member> { refs: RecordRef[] }
export interface SessionResult { work_id?: string; learning_id?: string; activity_id?: string; material_id?: string; context_id?: string; refs: RecordRef[] }

export const familyNames: Record<Family, string> = { work: "仕事", learning: "学習" };
export const sessionStatusLabels: Record<Status, string> = { active: "有効のみ", cancelled: "取消済みのみ", all: "取消済みも含める" };
export const materialStatusLabels: Record<Status, string> = { active: "使用中のみ", cancelled: "使用終了のみ", all: "使用終了も含める" };
export const contextStatusLabels: Record<Status, string> = { active: "使用中のみ", cancelled: "使用終了のみ", all: "使用終了も含める" };
export const contextKinds = ["project", "topic", "exam", "other"] as const;
export type ContextKind = typeof contextKinds[number];
export const contextKindLabels: Record<ContextKind, string> = { project: "プロジェクト", topic: "テーマ", exam: "試験", other: "その他" };
export const contextKindLabel = (kind: string | undefined) => contextKindLabels[kind as ContextKind] ?? "種類不明";
export const unitKinds = ["page", "chapter", "session", "custom", "unknown"] as const;
export type UnitKind = typeof unitKinds[number];
export const unitKindLabels: Record<UnitKind, string> = { page: "ページ", chapter: "章", session: "回", custom: "自分で決める単位", unknown: "単位不明" };
/** Record types a Context can hold, by the name a person reads. */
export const memberTypeLabels: Record<string, string> = {
  activity: "活動", schedule: "予定", purchase: "購入", purchase_line: "購入明細", transaction: "支払い", task: "タスク", routine: "繰返し", goal: "目標", procedure: "手順",
  work_session: "仕事の記録", learning_material: "教材", learning_session: "学習の記録",
};
export const memberTypeLabel = (type: string) => memberTypeLabels[type] ?? "記録";

// ---------- Display ----------

/** A quantity as the API's JSON number gives it; quantities have at most 6 decimals, so this text is exact. */
export const quantityText = (value: number) => String(value);
export const unitWord = (kind: UnitKind, label: string | null) => kind === "custom" ? label ?? "" : kind === "unknown" ? "" : unitKindLabels[kind];
export const unitName = (kind: UnitKind, label: string | null) => kind === "custom" ? `${label ?? "単位名なし"}（自分で決めた単位）` : unitKindLabels[kind];
/** Total: unknown unit has none; a known unit may still have an unknown total; zero is a recorded zero. */
export function totalText(kind: UnitKind, label: string | null, total: number | null): string {
  if (kind === "unknown") return "単位不明（総量は記録しません）";
  return total === null ? `総量不明（単位: ${unitName(kind, label)}）` : `${quantityText(total)}${unitWord(kind, label)}`;
}
export const amountText = (value: number, kind: UnitKind, label: string | null) => `${quantityText(value)}${unitWord(kind, label)}`;
/** The server's exact percentage; never computed here, and never a count of sessions. */
export function percentText(progress: Progress): string {
  if (progress.percentage !== null) return progress.percentage === 0 && (progress.value ?? 0) > 0 ? "0%（ごく小さい割合を丸めた値）" : `${progress.percentage}%`;
  if (progress.value === null) return "割合なし（進捗の数値を記録していません）";
  if (progress.unit_kind === "unknown") return "割合なし（単位不明）";
  if (progress.total_quantity === null) return "割合なし（総量不明）";
  return "割合なし（総量0）";
}
export function progressText(progress: Progress | null): string {
  if (progress === null) return "教材なし";
  const value = progress.value === null ? "進捗の数値なし" : `到達 ${amountText(progress.value, progress.unit_kind, progress.unit_label)}`;
  return `${value}／${totalText(progress.unit_kind, progress.unit_label, progress.total_quantity)}・${percentText(progress)}`;
}
export const snapshotText = (progress: Progress) => `記録時点の教材「${progress.material_title}」（版${progress.material_revision}）`;
export const relatedText = (related: Related | null, none = "なし") => related === null ? none : `${related.title}${related.status !== "active" ? "（使用終了・取消済み）" : ""}`;
export const activityTitle = (view: ActivityView) => view.activity.title ?? "（タイトルなし）";
/** Presentation only: full specialist content stays in its own labelled fact. */
export function sessionDisplayTitle(title: string | null, content: string): string {
  if (title !== null) return title;
  const first = content.split(/\r?\n/, 1)[0], points = [...first];
  return points.slice(0, 80).join("") + (points.length > 80 || first.length < content.length ? "…" : "");
}
/** The disclosed default for a NEW shared Activity; existing Activities never use this default. */
export function newActivityDisplayName(override: string, content: string): string {
  return override.trim() || [...(content.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "")].slice(0, maximumActivityTitleLength).join("");
}
/** Domains in the fixed Domain order: the order a read lists them in is not a fact. */
export const orderedDomainText = (values: readonly Domain[]) => domainText(domains.filter(domain => values.includes(domain)));
export const noteText = (note: string | null) => note && note.trim() ? note : "（なし）";

// ---------- Picked references ----------

/** A record chosen by name. Its ref is sent as read when chosen; the shown text never comes from a later list page. */
export interface Picked { ref: RecordRef; title: string; status: string; detail: string; source?: string }
export interface PickedMaterial extends Picked { unit_kind: UnitKind; unit_label: string | null; total_quantity: number | null }
export interface PickedActivity extends Picked { domains: Domain[]; activity_kind: string }
const plain = (ref: RecordRef): RecordRef => ({ type: ref.type, id: ref.id, revision: ref.revision });
const stateNames: Record<string, string> = { todo: "未完了", completed: "完了", skipped: "見送り", active: "進行中", paused: "休止中", achieved: "達成" };
/** A Task or Goal state as read; the specialist record never changes it. */
export const stateText = (state: string | undefined) => state === undefined ? "" : stateNames[state] ?? "状態不明";
export const pickRelated = (related: Related | null, type: "context" | "task" | "goal"): Picked | null => related === null ? null
  : { ref: { type, id: related.id, revision: related.revision }, title: related.title, status: related.status, detail: type === "context" ? contextKindLabel(related.kind) : stateText(related.state) };
export const pickContext = (context: Context): Picked => ({ ref: { type: "context", id: context.id, revision: context.revision }, title: context.name, status: context.status, detail: contextKindLabel(context.context_kind) });
export const pickMaterial = (material: Material): PickedMaterial => ({
  ref: { type: "learning_material", id: material.id, revision: material.revision }, title: material.title, status: material.status,
  detail: totalText(material.unit_kind, material.unit_label, material.total_quantity), unit_kind: material.unit_kind, unit_label: material.unit_label, total_quantity: material.total_quantity,
});
export const pickActivity = (view: ActivityView): PickedActivity => ({
  ref: { type: "activity", id: view.activity.id, revision: view.activity.revision }, title: activityTitle(view), status: view.activity.status,
  detail: `${describeTime(view.activity.time)}・${orderedDomainText(view.activity.domains)}`, domains: view.activity.domains, activity_kind: view.activity.activity_kind,
});
/** Chosen targets replaced by their latest reads, field by field, only where the person compared and adopted them. */
export function adoptPicks<T extends object>(value: T, latest: readonly Picked[], options: { resetProgress?: boolean } = {}): T {
  const out = { ...value } as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    if (!item || typeof item !== "object" || !("ref" in item)) continue;
    const found = latest.find(pick => pick.ref.id === (item as Picked).ref.id);
    if (found) out[key] = { ...(item as Picked), ...found };
  }
  if (options.resetProgress !== false && "material" in value && "progress" in value && typeof value.progress === "string") {
    return resetProgressForBasis(value as T & LearningFields, out as T & LearningFields);
  }
  return out as T;
}
export type AnyView = WorkView | LearningView;
export const recordOf = (view: AnyView) => "work" in view ? view.work : view.learning;
export const familyOf = (view: AnyView): Family => "work" in view ? "work" : "learning";
/** Each record once, at the revision listed last. */
export function mergeRefs(...lists: readonly (readonly RecordRef[])[]): RecordRef[] {
  return [...new Map(lists.flat().map(ref => [ref.id, plain(ref)])).values()];
}
const refOf = (pick: Picked | null) => pick === null ? null : plain(pick.ref);

// ---------- Validation ----------

const maximumText = 10_000;
export function checkContent(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return "内容を入力してください。";
  return [...trimmed].length > maximumText || trimmed.includes("\u0000") ? "内容は10000文字以内で入力してください。" : null;
}
export function checkNote(text: string): string | null {
  return [...text].length > maximumText || text.includes("\u0000") ? "メモは10000文字以内で入力してください。" : null;
}
/** An optional note: blank is "none" (null), never an empty fact. */
export const noteValue = (text: string) => text.trim() ? text : null;
const sameNote = (a: string | null, b: string | null) => noteValue(a ?? "") === noteValue(b ?? "");
/** A nonnegative decimal with at most 6 decimals up to one billion, as written; nothing is rounded. */
export function parseQuantity(text: string): number | null {
  const trimmed = text.trim();
  if (!/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value <= 1_000_000_000 ? value : null;
}
/** The raw URL is checked as typed: lowercase http(s), no spaces or control characters, at most 2000 characters. */
export function checkUrl(text: string): string | null {
  if (!text) return null;
  if (text.length > 2000) return "URLは2000文字以内で入力してください。";
  if (!/^https?:\/\//.test(text)) return "URLは小文字の「http://」か「https://」で始めてください。前後の空白も入れないでください。";
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return "URLに空白や制御文字を含めないでください。";
  try { new URL(text); } catch { return "URLの形式を確認してください。"; }
  return null;
}

// ---------- Activity part of a session ----------

export type ActivityAction = "keep" | "replace";
export interface ActivityDraft { action: ActivityAction; record: RecordDraft }
export const activityDraftFrom = (view: ActivityView, tz: string): ActivityDraft =>
  ({ action: "keep", record: { title: view.activity.title ?? "", time: draftFromTime(view.activity.time, tz), domains: domains.filter(domain => view.activity.domains.includes(domain)) } });
/** The Activity of a session always carries its specialist Domain; the server adds it too. */
export const withDomain = (values: readonly Domain[], domain: Family) => domains.filter(item => item === domain || values.includes(item));
export type ActivityChange = { action: "keep" } | { action: "replace"; value: { title: string | null; time: Content["time"]; domains: Domain[] } };
export const activityInput = (content: Content, family: Family) => ({ title: content.title, time: content.time, domains: withDomain(content.domains, family) });

// ---------- Work ----------

export interface WorkFields { content: string; resultNote: string; project: Picked | null; task: Picked | null }
export interface WorkDraft extends WorkFields { activity: ActivityDraft }
export interface WorkContent { content: string; result_note: string | null; project: RecordRef | null; task: RecordRef | null }
export type SessionErrors = Partial<Record<"content" | "note" | "progress" | "refresh" | "activity" | "material", string>> & { record?: FieldErrors };
export const workDraftFrom = (view: WorkView, tz: string): WorkDraft => ({
  content: view.work.content, resultNote: view.work.result_note ?? "", project: pickRelated(view.project, "context"), task: pickRelated(view.task, "task"), activity: activityDraftFrom(view.activity, tz),
});
export function buildWorkFields(fields: WorkFields): { ok: true; value: WorkContent } | { ok: false; errors: SessionErrors } {
  const errors: SessionErrors = {};
  const content = checkContent(fields.content), note = checkNote(fields.resultNote);
  if (content) errors.content = content;
  if (note) errors.note = note;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { content: fields.content.trim(), result_note: noteValue(fields.resultNote), project: refOf(fields.project), task: refOf(fields.task) } };
}

// ---------- Learning ----------

export type RefreshChoice = "" | "keep" | "refresh";
export interface LearningFields { content: string; understandingNote: string; material: PickedMaterial | null; context: Picked | null; task: Picked | null; goal: Picked | null; progress: string }
export interface LearningDraft extends LearningFields { refresh: RefreshChoice; activity: ActivityDraft }
export interface LearningContent { content: string; understanding_note: string | null; material: RecordRef | null; context: RecordRef | null; task: RecordRef | null; goal: RecordRef | null; progress_value: number | null }
export function learningDraftFrom(view: LearningView, tz: string): LearningDraft {
  const value = view.progress?.value ?? null;
  return {
    content: view.learning.content, understandingNote: view.learning.understanding_note ?? "", material: view.material ? pickMaterial(view.material) : null,
    context: pickRelated(view.context, "context"), task: pickRelated(view.task, "task"), goal: pickRelated(view.goal, "goal"),
    progress: value === null ? "" : quantityText(value), refresh: "", activity: activityDraftFrom(view.activity, tz),
  };
}
/** The unit and total a progress value is measured against: the kept snapshot, or the chosen material as read now. */
export function progressBasis(fields: LearningFields, keptSnapshot: Progress | null): { kind: UnitKind; label: string | null; total: number | null } | null {
  if (fields.material === null) return null;
  if (keptSnapshot) return { kind: keptSnapshot.unit_kind, label: keptSnapshot.unit_label, total: keptSnapshot.total_quantity };
  return { kind: fields.material.unit_kind, label: fields.material.unit_label, total: fields.material.total_quantity };
}
/** A number belongs to one material and unit. A new basis needs a newly entered amount. */
export function resetProgressForBasis<T extends LearningFields>(before: T, after: T, beforeSnapshot: Progress | null = null, afterSnapshot: Progress | null = null, rebase?: { before: T; after: T; snapshot: Progress | null }): T {
  const identity = (fields: LearningFields, snapshot: Progress | null) => {
    const basis = progressBasis(fields, snapshot);
    return JSON.stringify([fields.material?.ref.id ?? null, basis?.kind ?? null, basis?.label ?? null]);
  };
  const adopted = rebase && before.progress === rebase.before.progress && after.progress === rebase.after.progress;
  const owner = adopted && rebase ? identity(rebase.after, rebase.snapshot) : identity(before, beforeSnapshot);
  return owner === identity(after, afterSnapshot) ? after : { ...after, progress: "" };
}
export function buildLearningFields(fields: LearningFields, keptSnapshot: Progress | null): { ok: true; value: LearningContent } | { ok: false; errors: SessionErrors } {
  const errors: SessionErrors = {};
  const content = checkContent(fields.content), note = checkNote(fields.understandingNote);
  if (content) errors.content = content;
  if (note) errors.note = note;
  const basis = progressBasis(fields, keptSnapshot);
  let progress: number | null = null;
  if (fields.progress.trim()) {
    progress = parseQuantity(fields.progress);
    if (basis === null) errors.progress = "進捗の数値を記録するときは教材を選んでください。";
    else if (basis.kind === "unknown") errors.progress = "単位不明の教材では進捗を数値で記録できません。空欄にしてください。";
    else if (progress === null) errors.progress = "進捗は0以上10億以下、小数点以下6桁までの数で入力してください。";
    else if (basis.total !== null && progress > basis.total) errors.progress = `進捗が総量（${quantityText(basis.total)}${unitWord(basis.kind, basis.label)}）を超えています。`;
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { content: fields.content.trim(), understanding_note: noteValue(fields.understandingNote), material: refOf(fields.material), context: refOf(fields.context), task: refOf(fields.task), goal: refOf(fields.goal), progress_value: progress } };
}

// ---------- Creating: a new Activity or an existing generic one ----------

export type SourceMode = "new" | "attach";
export interface CreateDraft<F> { mode: SourceMode; record: RecordDraft; attach: PickedActivity | null; fields: F }
export const emptyWorkFields = (): WorkFields => ({ content: "", resultNote: "", project: null, task: null });
export const emptyLearningFields = (): LearningFields => ({ content: "", understandingNote: "", material: null, context: null, task: null, goal: null, progress: "" });
export const emptyCreate = <F>(fields: F, day: string, tz: string, family: Family): CreateDraft<F> =>
  ({ mode: "new", record: { title: "", time: emptyTimeDraft("duration", day, tz), domains: [family] }, attach: null, fields });
export type BuiltSource = { mode: "new"; content: Content } | { mode: "attach"; activity: RecordRef };
export function buildSource(draft: CreateDraft<unknown>): { ok: true; value: BuiltSource } | { ok: false; errors: SessionErrors } {
  if (draft.mode === "attach") {
    if (!draft.attach) return { ok: false, errors: { activity: "記録済みの活動を選んでください。" } };
    if (draft.attach.status !== "active" || draft.attach.activity_kind !== "generic") return { ok: false, errors: { activity: "有効な一般の活動を選んでください。就床区間や取消済みの活動には付けられません。" } };
    return { ok: true, value: { mode: "attach", activity: plain(draft.attach.ref) } };
  }
  const fields = draft.fields;
  const content = fields && typeof fields === "object" && "content" in fields && typeof fields.content === "string" ? fields.content : "";
  const name = newActivityDisplayName(draft.record.title, content);
  const built = buildContent({ ...draft.record, title: name }, true);
  if (built.ok) return { ok: true, value: { mode: "new", content: built.value } };
  const errors = { ...built.errors };
  // The specialist content field reports the cause; an empty optional override needs no correction.
  if (!draft.record.title.trim() && !name) delete errors.title;
  return { ok: false, errors: { record: errors } };
}
export function buildActivityChange(draft: ActivityDraft, family: Family): { ok: true; value: ActivityChange } | { ok: false; errors: SessionErrors } {
  if (draft.action === "keep") return { ok: true, value: { action: "keep" } };
  const built = buildContent(draft.record, true);
  return built.ok ? { ok: true, value: { action: "replace", value: activityInput(built.value, family) } } : { ok: false, errors: { record: built.errors } };
}

// ---------- Command payloads (exactly the frozen work/learning/planning schemas) ----------

const workPart = (content: WorkContent) => ({ project: content.project, task: content.task, content: content.content, result_note: content.result_note });
const learningPart = (content: LearningContent) => ({ material: content.material, context: content.context, task: content.task, goal: content.goal, content: content.content, understanding_note: content.understanding_note, progress_value: content.progress_value });
const sourcePart = (source: BuiltSource, family: Family) => ({ activity: source.mode === "new" ? activityInput(source.content, family) : source.activity });
const chosen = (refs: (RecordRef | null)[]) => refs.filter((ref): ref is RecordRef => ref !== null);
export const workCreatePayload = (key: string, content: WorkContent, source: BuiltSource) => ({ operation_key: key, ...workPart(content), ...sourcePart(source, "work") });
export const learningCreatePayload = (key: string, content: LearningContent, source: BuiltSource) => ({ operation_key: key, ...learningPart(content), ...sourcePart(source, "learning") });
/** expected_revisions: the refs of the read the correction started from, plus every newly chosen target at its chosen revision. */
export const workCorrectPayload = (key: string, id: string, baseRefs: RecordRef[], content: WorkContent, change: ActivityChange) =>
  ({ operation_key: key, expected_revisions: mergeRefs(baseRefs, chosen([content.project, content.task])), ...workPart(content), work_id: id, activity: change });
export const learningCorrectPayload = (key: string, id: string, baseRefs: RecordRef[], content: LearningContent, refresh: boolean, change: ActivityChange) =>
  ({ operation_key: key, expected_revisions: mergeRefs(baseRefs, chosen([content.material, content.context, content.task, content.goal])), ...learningPart(content), learning_id: id, refresh_material_snapshot: refresh, activity: change });
export const sessionCancelPayload = (family: Family, key: string, id: string, refs: RecordRef[], action: "keep" | "cancel") =>
  ({ operation_key: key, expected_revisions: refs.map(plain), [family === "work" ? "work_id" : "learning_id"]: id, activity_action: action });

// ---------- Rebase onto a newer read ----------

/**
 * The person's edit carried onto a newer read: a field still equal to the old read's value adopts the
 * newer value, a field the person changed keeps their value. The Activity's title, time and Domains
 * merge one by one, so a Domain another session added meanwhile survives a time-only correction.
 */
export function rebaseDraft<T extends object>(draft: T, oldBaseline: T, newBaseline: T): T {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const merged = { ...newBaseline } as Record<string, unknown>;
  const domainDelta = (edited: Domain[], previous: Domain[], latest: Domain[]) => domains.filter(domain => (latest.includes(domain) && !(previous.includes(domain) && !edited.includes(domain))) || (!previous.includes(domain) && edited.includes(domain)));
  for (const key of Object.keys(draft) as (keyof T & string)[]) {
    if (key === "activity") continue;
    if (key === "domains" && Array.isArray(draft[key]) && Array.isArray(oldBaseline[key]) && Array.isArray(newBaseline[key])) {
      merged[key] = domainDelta(draft[key] as Domain[], oldBaseline[key] as Domain[], newBaseline[key] as Domain[]);
      continue;
    }
    if (!same(draft[key], oldBaseline[key])) merged[key] = draft[key];
  }
  const activity = (draft as { activity?: ActivityDraft }).activity;
  const oldActivity = (oldBaseline as { activity?: ActivityDraft }).activity;
  const newActivity = (newBaseline as { activity?: ActivityDraft }).activity;
  if (activity && oldActivity && newActivity) {
    const record = { ...newActivity.record } as Record<string, unknown>;
    for (const key of ["title", "time"] as const) if (!same(activity.record[key], oldActivity.record[key])) record[key] = activity.record[key];
    record.domains = domainDelta(activity.record.domains, oldActivity.record.domains, newActivity.record.domains);
    merged.activity = { action: activity.action, record };
  }
  return merged as T;
}

// ---------- Diffs ----------

const pickText = (pick: Picked | null) => pick === null ? "なし" : `${pick.title}${pick.status !== "active" ? "（使用終了・取消済み）" : ""}`;
const pickRow = (label: string, before: Picked | null, after: Picked | null): DiffRow => ({ label, before: pickText(before), after: pickText(after), changed: (before?.ref.id ?? null) !== (after?.ref.id ?? null) });
export function activityRows(before: ActivityView, change: ActivityChange): DiffRow[] {
  const current = before.activity;
  if (change.action === "keep") return [{ label: "活動", before: `${activityTitle(before)}・${describeTime(current.time)}`, after: "変えません（活動のタイトル・時間・領域はそのまま）", changed: false }];
  const a = domains.filter(domain => current.domains.includes(domain)), b = domains.filter(domain => change.value.domains.includes(domain));
  return [
    { label: "活動のタイトル", before: current.title ?? "（タイトルなし）", after: change.value.title ?? "（タイトルなし）", changed: (current.title ?? null) !== change.value.title },
    { label: "活動の時間", before: describeTime(current.time), after: describeTime(change.value.time), changed: !sameTime(current.time, change.value.time) },
    { label: "活動の領域", before: domainText(a), after: domainText(b), changed: a.join() !== b.join() },
  ];
}
export function workDiffRows(view: WorkView, draft: WorkDraft, content: WorkContent, change: ActivityChange): DiffRow[] {
  const base = workDraftFrom(view, "UTC");
  return [
    { label: "内容", before: view.work.content, after: content.content, changed: view.work.content !== content.content },
    { label: "成果メモ", before: noteText(view.work.result_note), after: noteText(content.result_note), changed: !sameNote(view.work.result_note, content.result_note) },
    pickRow("プロジェクト", base.project, draft.project), pickRow("タスク", base.task, draft.task), ...activityRows(view.activity, change),
  ];
}
export function learningDiffRows(view: LearningView, draft: LearningDraft, content: LearningContent, refresh: boolean, change: ActivityChange): DiffRow[] {
  const base = learningDraftFrom(view, "UTC");
  const basis = progressBasis(draft, refresh ? null : view.progress);
  const beforeUnit = view.progress ? unitWord(view.progress.unit_kind, view.progress.unit_label) : "";
  const afterUnit = basis ? unitWord(basis.kind, basis.label) : "";
  const value = (number: number | null, unit: string) => number === null ? "数値なし" : `${quantityText(number)}${unit}`;
  const snapshotBefore = view.progress ? `${snapshotText(view.progress)}・${totalText(view.progress.unit_kind, view.progress.unit_label, view.progress.total_quantity)}` : "なし";
  const snapshotAfter = draft.material === null ? "なし（進捗も消えます）" : refresh ? `今の教材「${draft.material.title}」の内容（${draft.material.detail}）で記録し直す` : "記録時点のまま";
  return [
    { label: "内容", before: view.learning.content, after: content.content, changed: view.learning.content !== content.content },
    { label: "理解メモ", before: noteText(view.learning.understanding_note), after: noteText(content.understanding_note), changed: !sameNote(view.learning.understanding_note, content.understanding_note) },
    pickRow("教材", base.material, draft.material),
    { label: "教材の記録時点の内容", before: snapshotBefore, after: snapshotAfter, changed: draft.material === null ? view.progress !== null : refresh },
    { label: "進捗の到達量", before: value(view.progress?.value ?? null, beforeUnit), after: value(content.progress_value, afterUnit), changed: (view.progress?.value ?? null) !== content.progress_value || beforeUnit !== afterUnit },
    pickRow("文脈", base.context, draft.context), pickRow("タスク", base.task, draft.task), pickRow("目標", base.goal, draft.goal), ...activityRows(view.activity, change),
  ];
}
/** What another operation changed between the read an edit began from and the latest read. */
export function workChangeRows(before: WorkView, after: WorkView): DiffRow[] {
  return [
    { label: "内容", before: before.work.content, after: after.work.content, changed: before.work.content !== after.work.content },
    { label: "成果メモ", before: noteText(before.work.result_note), after: noteText(after.work.result_note), changed: !sameNote(before.work.result_note, after.work.result_note) },
    { label: "プロジェクト", before: relatedText(before.project), after: relatedText(after.project), changed: JSON.stringify(before.project) !== JSON.stringify(after.project) },
    { label: "タスク", before: relatedText(before.task), after: relatedText(after.task), changed: JSON.stringify(before.task) !== JSON.stringify(after.task) },
    ...activityChangeRows(before.activity, after.activity),
  ];
}
export function learningChangeRows(before: LearningView, after: LearningView): DiffRow[] {
  return [
    { label: "内容", before: before.learning.content, after: after.learning.content, changed: before.learning.content !== after.learning.content },
    { label: "理解メモ", before: noteText(before.learning.understanding_note), after: noteText(after.learning.understanding_note), changed: !sameNote(before.learning.understanding_note, after.learning.understanding_note) },
    { label: "教材", before: before.material ? `${before.material.title}（${totalText(before.material.unit_kind, before.material.unit_label, before.material.total_quantity)}）` : "なし",
      after: after.material ? `${after.material.title}（${totalText(after.material.unit_kind, after.material.unit_label, after.material.total_quantity)}）` : "なし", changed: JSON.stringify(before.material) !== JSON.stringify(after.material) },
    { label: "進捗", before: progressText(before.progress), after: progressText(after.progress), changed: JSON.stringify(before.progress) !== JSON.stringify(after.progress) },
    { label: "文脈", before: relatedText(before.context), after: relatedText(after.context), changed: JSON.stringify(before.context) !== JSON.stringify(after.context) },
    { label: "タスク", before: relatedText(before.task), after: relatedText(after.task), changed: JSON.stringify(before.task) !== JSON.stringify(after.task) },
    { label: "目標", before: relatedText(before.goal), after: relatedText(after.goal), changed: JSON.stringify(before.goal) !== JSON.stringify(after.goal) },
    ...activityChangeRows(before.activity, after.activity),
  ];
}
function activityChangeRows(before: ActivityView, after: ActivityView): DiffRow[] {
  const a = domains.filter(domain => before.activity.domains.includes(domain)), b = domains.filter(domain => after.activity.domains.includes(domain));
  return [
    { label: "活動のタイトル", before: before.activity.title ?? "（タイトルなし）", after: after.activity.title ?? "（タイトルなし）", changed: before.activity.title !== after.activity.title },
    { label: "活動の時間", before: describeTime(before.activity.time), after: describeTime(after.activity.time), changed: !sameTime(before.activity.time, after.activity.time) },
    { label: "活動の領域", before: domainText(a), after: domainText(b), changed: a.join() !== b.join() },
    { label: "活動の状態", before: before.activity.status === "active" ? "有効" : "取消済み", after: after.activity.status === "active" ? "有効" : "取消済み", changed: before.activity.status !== after.activity.status },
  ];
}

// ---------- Materials ----------

export interface MaterialDraft { title: string; url: string; note: string; unitKind: UnitKind; unitLabel: string; total: string; totalUnknown: boolean; purchases: Picked[] }
export interface MaterialContent { title: string; url: string | null; note: string | null; unit_kind: UnitKind; unit_label: string | null; total_quantity: number | null; purchases: RecordRef[] }
export type MaterialErrors = Partial<Record<"title" | "url" | "note" | "unitLabel" | "total" | "purchases", string>>;
export const emptyMaterialDraft = (): MaterialDraft => ({ title: "", url: "", note: "", unitKind: "page", unitLabel: "", total: "", totalUnknown: true, purchases: [] });
export function materialDraftFrom(view: MaterialView): MaterialDraft {
  const m = view.material;
  return { title: m.title, url: m.url ?? "", note: m.note ?? "", unitKind: m.unit_kind, unitLabel: m.unit_label ?? "", total: m.total_quantity === null ? "" : quantityText(m.total_quantity), totalUnknown: m.total_quantity === null,
    purchases: view.purchases.map(line => ({ ref: { type: "purchase_line", id: line.id, revision: line.revision }, title: line.title, status: line.status, detail: "" })) };
}
export function buildMaterial(draft: MaterialDraft): { ok: true; value: MaterialContent } | { ok: false; errors: MaterialErrors } {
  const errors: MaterialErrors = {};
  const title = checkTitle(draft.title, true), url = checkUrl(draft.url), note = checkNote(draft.note);
  if (title) errors.title = title.replace("内容", "教材名");
  if (url) errors.url = url;
  if (note) errors.note = note;
  const label = draft.unitLabel.trim();
  if (draft.unitKind === "custom" && !label) errors.unitLabel = "単位名を入力してください（例: 問、レッスン）。";
  if (draft.unitKind === "custom" && [...label].length > 100) errors.unitLabel = "単位名は100文字以内で入力してください。";
  let total: number | null = null;
  if (draft.unitKind !== "unknown" && !draft.totalUnknown) {
    total = parseQuantity(draft.total);
    if (total === null) errors.total = "総量は0以上10億以下、小数点以下6桁までの数で入力してください。分からないときは「総量は不明」を選んでください。";
  }
  if (draft.purchases.length > 100) errors.purchases = "購入明細は100件までです。";
  if (new Set(draft.purchases.map(pick => pick.ref.id)).size !== draft.purchases.length) errors.purchases = "同じ購入明細を2回選ばないでください。";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { title: draft.title.trim(), url: draft.url || null, note: noteValue(draft.note), unit_kind: draft.unitKind, unit_label: draft.unitKind === "custom" ? label : null,
    total_quantity: draft.unitKind === "unknown" ? null : total, purchases: draft.purchases.map(pick => plain(pick.ref)) } };
}
const materialFields = (content: MaterialContent) => ({ title: content.title, url: content.url, note: content.note, unit_kind: content.unit_kind, unit_label: content.unit_label, total_quantity: content.total_quantity, purchases: content.purchases });
export const materialCreatePayload = (key: string, content: MaterialContent) => ({ operation_key: key, ...materialFields(content) });
export const materialCorrectPayload = (key: string, id: string, baseRefs: RecordRef[], content: MaterialContent) =>
  ({ operation_key: key, expected_revisions: mergeRefs(baseRefs, content.purchases), ...materialFields(content), material_id: id });
export const materialRetirePayload = (key: string, id: string, refs: RecordRef[]) => ({ operation_key: key, expected_revisions: refs.map(plain), material_id: id });
export function materialDiffRows(view: MaterialView, content: MaterialContent, purchases: Picked[]): DiffRow[] {
  const m = view.material;
  const before = view.purchases.map(line => line.title).join("、") || "なし", after = purchases.map(pick => pick.title).join("、") || "なし";
  return [
    { label: "教材名", before: m.title, after: content.title, changed: m.title !== content.title },
    { label: "URL", before: m.url ?? "なし", after: content.url ?? "なし", changed: m.url !== content.url },
    { label: "単位", before: unitName(m.unit_kind, m.unit_label), after: unitName(content.unit_kind, content.unit_label), changed: m.unit_kind !== content.unit_kind || m.unit_label !== content.unit_label },
    { label: "総量", before: totalText(m.unit_kind, m.unit_label, m.total_quantity), after: totalText(content.unit_kind, content.unit_label, content.total_quantity), changed: m.total_quantity !== content.total_quantity || m.unit_kind !== content.unit_kind },
    { label: "購入明細", before, after, changed: [...view.purchases.map(line => line.id)].sort().join() !== [...content.purchases.map(ref => ref.id)].sort().join() },
    { label: "メモ", before: noteText(m.note), after: noteText(content.note), changed: !sameNote(m.note, content.note) },
  ];
}
/** What another operation changed on a material between the read an edit began from and the latest read. */
export function materialChangeRows(before: MaterialView, after: MaterialView): DiffRow[] {
  const content: MaterialContent = { title: after.material.title, url: after.material.url, note: after.material.note, unit_kind: after.material.unit_kind, unit_label: after.material.unit_label,
    total_quantity: after.material.total_quantity, purchases: after.purchases.map(line => ({ type: "purchase_line", id: line.id, revision: line.revision })) };
  const rows = materialDiffRows(before, content, after.purchases.map(line => ({ ref: { type: "purchase_line", id: line.id, revision: line.revision }, title: line.title, status: line.status, detail: "" })));
  const lineStates = (view: MaterialView) => view.purchases.map(line => `${line.id}:${line.status}:${line.revision}`).sort().join();
  return [
    ...rows.map(row => row.label === "購入明細" ? { ...row, changed: row.changed || lineStates(before) !== lineStates(after) } : row),
    { label: "状態", before: before.material.status === "active" ? "使用中" : "使用終了", after: after.material.status === "active" ? "使用中" : "使用終了", changed: before.material.status !== after.material.status },
  ];
}

// ---------- Contexts ----------

export interface ContextDraft { name: string; kind: ContextKind; note: string; domains: Domain[] }
export interface ContextContent { name: string; context_kind: ContextKind; note: string; domains: Domain[] }
export type ContextErrors = Partial<Record<"name" | "note", string>>;
export const emptyContextDraft = (kind: ContextKind = "project"): ContextDraft => ({ name: "", kind, note: "", domains: [] });
export const contextDraftFrom = (context: Context): ContextDraft => ({ name: context.name, kind: context.context_kind, note: context.note, domains: domains.filter(domain => context.domains.includes(domain)) });
export function buildContext(draft: ContextDraft): { ok: true; value: ContextContent } | { ok: false; errors: ContextErrors } {
  const errors: ContextErrors = {};
  const name = checkTitle(draft.name, true), note = checkNote(draft.note);
  if (name) errors.name = name.replace("内容", "名前");
  if (note) errors.note = note;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name: draft.name.trim(), context_kind: draft.kind, note: draft.note, domains: domains.filter(domain => draft.domains.includes(domain)) } };
}
export const contextCreatePayload = (key: string, content: ContextContent) => ({ operation_key: key, name: content.name, context_kind: content.context_kind, note: content.note, domains: content.domains });
export const contextCorrectPayload = (key: string, id: string, refs: RecordRef[], content: ContextContent) =>
  ({ operation_key: key, name: content.name, context_kind: content.context_kind, note: content.note, domains: content.domains, context_id: id, expected_revisions: refs.map(plain) });
export const contextRetirePayload = (key: string, id: string, refs: RecordRef[]) => ({ operation_key: key, context_id: id, expected_revisions: refs.map(plain) });
/** The full set of generic links: every kept link and every added target, with the Context and each of them expected. */
export const contextRecordsPayload = (key: string, id: string, contextRefs: RecordRef[], records: RecordRef[]) =>
  ({ operation_key: key, context_id: id, records: records.map(plain), expected_revisions: mergeRefs(contextRefs, records) });
export function contextDiffRows(before: Context, after: ContextContent): DiffRow[] {
  const a = domains.filter(domain => before.domains.includes(domain)), b = after.domains;
  return [
    { label: "名前", before: before.name, after: after.name, changed: before.name !== after.name },
    { label: "種類", before: contextKindLabel(before.context_kind), after: contextKindLabel(after.context_kind), changed: before.context_kind !== after.context_kind },
    { label: "領域", before: domainText(a), after: domainText(b), changed: a.join() !== b.join() },
    { label: "メモ", before: before.note || "（なし）", after: after.note || "（なし）", changed: before.note !== after.note },
  ];
}
export function contextChangeRows(before: ContextDetail, after: ContextDetail): DiffRow[] {
  const content = { name: after.context.name, context_kind: after.context.context_kind, note: after.context.note, domains: domains.filter(domain => after.context.domains.includes(domain)) };
  return [
    ...contextDiffRows(before.context, content),
    { label: "状態", before: before.context.status === "active" ? "使用中" : "使用終了", after: after.context.status === "active" ? "使用中" : "使用終了", changed: before.context.status !== after.context.status },
    { label: "含まれる記録", before: `${before.records_total_count}件`, after: `${after.records_total_count}件`, changed: before.records_total_count !== after.records_total_count },
  ];
}

/**
 * Explicit links are authoritative in the union read. Session detail only enriches the label for
 * members that also name this Context on their own record; it never gates editing explicit links.
 */
export type Membership = "generic" | "canonical" | "both" | "added";
export const canonicalTypes = new Set(["work_session", "learning_session"]);
export const membershipLabels: Record<Membership, string> = { generic: "文脈で追加", canonical: "記録で選択", both: "記録で選択・文脈でも追加", added: "文脈で追加（記録側は未確認）" };
export const membershipHints: Record<Membership, string> = {
  generic: "この文脈の画面で追加した関連です。",
  canonical: "仕事の記録のプロジェクト、または学習の記録の文脈として、記録の側で選ばれています。記録の訂正で変えられます。",
  both: "記録の側で選択され、この文脈でも関連を追加しています。追加した関連を外しても、記録で選択したプロジェクト・文脈は残ります。",
  added: "この文脈で追加した関連です。記録の側でもこの文脈が選ばれているかは、詳細を読み込むまで分かりません。",
};
/** What one member's own Query says: its name, a short detail, and for a session the Context its FK names. */
export interface MemberSummary { title: string; detail: string; contextId?: string | null }
/** The detail Query of one member; null for a type that has no read by its own ID. */
export function memberReadUrl(member: { type: string; id: string }, today: string): string | null {
  const id = encodeURIComponent(member.id);
  switch (member.type) {
    case "activity": return `/api/lp2/activities?id=${id}`;
    case "schedule": return `/api/lp2/schedules?id=${id}`;
    case "task": return `/api/lp2/tasks?id=${id}`;
    case "routine": return `/api/lp2/routines?id=${id}&as_of=${today}`;
    case "goal": return `/api/lp2/goals?id=${id}`;
    case "procedure": return `/api/lp2/procedures?id=${id}`;
    case "purchase": return `/api/lp2/purchases?id=${id}`;
    case "work_session": return sessionUrl("work", member.id);
    case "learning_session": return sessionUrl("learning", member.id);
    case "learning_material": return materialUrl(member.id);
    default: return null;
  }
}
type Titled = { title: string | null };
export function memberSummary(type: string, data: unknown): MemberSummary {
  const value = data as Record<string, unknown>;
  switch (type) {
    case "activity": { const record = (value as unknown as ActivityView).activity; return { title: record.title ?? "（タイトルなし）", detail: describeTime(record.time) }; }
    case "schedule": { const record = value.schedule as Titled & { time: Content["time"] }; return { title: record.title ?? "（タイトルなし）", detail: describeTime(record.time) }; }
    case "task": { const record = value.task as Titled & { state: string }; return { title: record.title ?? "", detail: stateText(record.state) }; }
    case "goal": { const record = value.goal as Titled & { state: string }; return { title: record.title ?? "", detail: stateText(record.state) }; }
    case "routine": return { title: (value.routine as Titled).title ?? "", detail: "" };
    case "procedure": return { title: (value.procedure as Titled).title ?? "", detail: "" };
    case "purchase": { const record = value.purchase as { title: string; purchased_on: string | null }; return { title: record.title, detail: record.purchased_on ? formatDate(record.purchased_on) : "購入日不明" }; }
    case "work_session": { const view = value as unknown as WorkView; return { title: sessionDisplayTitle(view.activity.activity.title, view.work.content), detail: `${describeTime(view.activity.activity.time)}${view.activity.activity.title === null ? "" : `・${view.work.content}`}`, contextId: view.work.project_id }; }
    case "learning_session": { const view = value as unknown as LearningView; return { title: sessionDisplayTitle(view.activity.activity.title, view.learning.content), detail: `${describeTime(view.activity.activity.time)}${view.activity.activity.title === null ? "" : `・${view.learning.content}`}`, contextId: view.learning.context_id }; }
    case "learning_material": { const material = (value as unknown as MaterialView).material; return { title: material.title, detail: totalText(material.unit_kind, material.unit_label, material.total_quantity) }; }
    default: return { title: memberTypeLabel(type), detail: "" };
  }
}
/** Explicit-link origin comes from the union read; session detail can additionally confirm canonical membership. */
export function membershipOf(member: Member, summary: MemberSummary | null, contextId: string): Membership {
  if (!member.added_link) return "canonical";
  if (!canonicalTypes.has(member.type)) return "generic";
  if (!summary) return "added";
  return summary.contextId === contextId ? "both" : "generic";
}

// ---------- Query URLs ----------

export const listLimit = 20;
export interface SessionFilter { status: Status; from: string; to: string; tz: string }
export const monthStart = (day: string) => `${day.slice(0, 8)}01`;
export function checkSessionFilter(filter: SessionFilter): string | null {
  if (!isLocalDate(filter.from) || !isLocalDate(filter.to)) return "期間の日付を入力してください。";
  if (filter.from > filter.to) return "期間の終わりは始まり以降の日付にしてください。";
  if (dayCount(filter.from, filter.to) > 366) return "期間は366日以内にしてください。";
  if (!isValidTimezone(filter.tz)) return "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
  return null;
}
export const sessionFilterText = (filter: SessionFilter) => `${formatPeriod(filter.from, filter.to)}（${filter.tz}）・${sessionStatusLabels[filter.status]}`;
/** One canonical session FK the history can be narrowed to (the learning Query alone takes material and goal). */
export type SessionScope = { context?: string; task?: string; material?: string; goal?: string };
export function sessionListUrl(family: Family, filter: SessionFilter, limit = listLimit, scope: SessionScope = {}): string {
  const params = new URLSearchParams({ status: filter.status, from: filter.from, to: filter.to, tz: filter.tz, limit: String(limit) });
  for (const [key, value] of Object.entries(scope)) if (value) params.set(key, value);
  return `/api/lp2/${family === "work" ? "work" : "learning"}?${params}`;
}
export const sessionUrl = (family: Family, id: string) => `/api/lp2/${family === "work" ? "work" : "learning"}?id=${encodeURIComponent(id)}`;
export interface MaterialFilter { status: Status; q: string; unitKind: "" | UnitKind }
export const defaultMaterialFilter: MaterialFilter = { status: "active", q: "", unitKind: "" };
export function materialListUrl(filter: MaterialFilter, limit = listLimit): string {
  const params = new URLSearchParams({ status: filter.status });
  if (filter.q.trim()) params.set("q", filter.q.trim());
  if (filter.unitKind) params.set("unit_kind", filter.unitKind);
  params.set("limit", String(limit));
  return `/api/lp2/learning-materials?${params}`;
}
export const materialUrl = (id: string) => `/api/lp2/learning-materials?id=${encodeURIComponent(id)}`;
export interface ContextFilter { status: Status; kind: "" | ContextKind; domain: "" | Domain; q: string }
export const defaultContextFilter: ContextFilter = { status: "active", kind: "", domain: "", q: "" };
export function contextListUrl(filter: ContextFilter, limit = listLimit): string {
  const params = new URLSearchParams({ status: filter.status });
  if (filter.kind) params.set("kind", filter.kind);
  if (filter.domain) params.set("domain", filter.domain);
  if (filter.q.trim()) params.set("q", filter.q.trim());
  params.set("limit", String(limit));
  return `/api/lp2/contexts?${params}`;
}
export const contextUrl = (id: string) => `/api/lp2/contexts?id=${encodeURIComponent(id)}`;
export const contextRecordsUrl = (id: string, limit = 50) => `/api/lp2/context-records?${new URLSearchParams({ context_id: id, limit: String(limit) })}`;
export const taskSessionsUrl = (taskId: string, status: Status, limit = listLimit) => `/api/lp2/task-sessions?${new URLSearchParams({ task_id: taskId, status, limit: String(limit) })}`;
export const defaultPeriod = (today: string) => ({ from: monthStart(today), to: today });
export const lastDays = (today: string, days: number) => ({ from: addDays(today, -(days - 1)), to: today });

// ---------- Links and return targets ----------

const uuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const ownPath = new RegExp(`^(/domains/work|/domains/learning|/manage/contexts|/records/work/${uuidPattern}|/records/learning/${uuidPattern}|/records/learning-material/${uuidPattern}|/records/context/${uuidPattern})$`);
const withTz = (path: string, tz: string, extra: Record<string, string> = {}) => `${path}?${new URLSearchParams({ tz, ...extra })}`;
export const workspaceHref = (family: Family, tz: string, extra: Record<string, string> = {}) => withTz(`/domains/${family}`, tz, extra);
export const contextsHref = (tz: string, extra: Record<string, string> = {}) => withTz("/manage/contexts", tz, extra);
export const sessionHref = (family: Family, id: string, tz: string, returnTo: string) => withTz(`/records/${family}/${id}`, tz, { return: returnTo });
export const materialHref = (id: string, tz: string, returnTo: string) => withTz(`/records/learning-material/${id}`, tz, { return: returnTo });
export const contextHref = (id: string, tz: string, returnTo: string) => withTz(`/records/context/${id}`, tz, { return: returnTo });
export const activityHref = (id: string, tz: string, returnTo: string) => withTz(`/records/activity/${id}`, tz, { return: returnTo });
export const taskHref = (id: string, tz: string, returnTo: string) => withTz(`/records/task/${id}`, tz, { return: returnTo });
export const goalHref = (id: string, tz: string, returnTo: string) => withTz(`/records/goal/${id}`, tz, { return: returnTo });
/** These pages themselves, without their own return target, for the return of a page opened from them. */
export const selfHref = (path: string, tz: string) => withTz(path, tz);
/** The session detail a record type opens on; null for types without a page here. */
export function memberHref(member: { type: string; id: string }, tz: string, returnTo: string): string | null {
  switch (member.type) {
    case "work_session": return sessionHref("work", member.id, tz, returnTo);
    case "learning_session": return sessionHref("learning", member.id, tz, returnTo);
    case "learning_material": return materialHref(member.id, tz, returnTo);
    case "activity": return activityHref(member.id, tz, returnTo);
    case "task": return taskHref(member.id, tz, returnTo);
    case "goal": return goalHref(member.id, tz, returnTo);
    case "procedure": return withTz(`/records/procedure/${member.id}`, tz, { return: returnTo });
    case "schedule": return withTz(`/records/schedule/${member.id}`, tz, { return: returnTo });
    case "routine": return withTz(`/records/routine/${member.id}`, tz, { return: returnTo });
    case "purchase": return withTz(`/records/purchase/${member.id}`, tz, { return: returnTo });
    default: return null;
  }
}
/** A return target among these pages, rebuilt from its validated zone; else whatever the shared safeReturn accepts. */
export function ownReturn(raw: string | null | undefined, now: Date = new Date()): string | null {
  if (typeof raw !== "string" || raw.length > 1000 || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return null; }
  if (url.origin !== "http://lp2.invalid") return null;
  if (!ownPath.test(url.pathname)) return safeReturn(raw, now);
  const { state } = readPageState(url.pathname, key => url.searchParams.get(key), now);
  return withTz(url.pathname, state.tz);
}
