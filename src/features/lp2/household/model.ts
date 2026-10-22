import { choreFilterQuery, emptyChoreFilter, readChoreFilter, type ChoreFilter, type SchedulingFilter } from "./filter";
export { emptyChoreFilter, locationText, readChoreFilter, schedulingFilters, type ChoreFilter, type SchedulingFilter } from "./filter";
import type {
  HouseholdChoreDetail, HouseholdChoreListItem, HouseholdChoreResult, HouseholdCurrentRoutineSummary, HouseholdHistoryItem, HouseholdLocationDto, HouseholdMembership, HouseholdPage,
  HouseholdPerformanceDto, HouseholdProductDto, HouseholdRecordResult, HouseholdRoutineProjection,
} from "@/contracts/lp2-household";
import type { ProductDto, ProductPage } from "@/contracts/lp2-products";
import type { ActivityTime, CommandResult, RecordRef } from "../api";
import { buildContent, checkTitle, describeTime, type DiffRow, type FieldErrors, type TimeDraft, type TimeInput } from "../drafts";
import { formatDate, hrefWith, isLocalDate, isUuid, maximumReturnLength, readPageState, safeReturn, type Status, type ViewState } from "../model";
import { buildRoutine, emptyRoutineDraft, ruleText, type RoutineContent, type RoutineDraft, type RoutineErrors } from "../planning/planning";

// Household chores: read shapes, URLs, the workspace URL codec, drafts and the exact Command
// payloads built from them. Pure: no fetch, no DOM. The contract is imported for types only: its
// schemas are server code.
export type {
  HouseholdChoreDetail, HouseholdChoreListItem, HouseholdChoreResult, HouseholdCurrentRoutineSummary, HouseholdHistoryItem, HouseholdLocationDto, HouseholdMembership, HouseholdPage,
  HouseholdPerformanceDto, HouseholdProductDto, HouseholdRecordResult, HouseholdRoutineProjection, ProductDto, ProductPage,
};

/** Chore default Products, performance Products and Routine associations share one backend limit. */
export const maximumLinks = 100;
export const listLimit = 30;
const codePoints = (value: string) => [...value].length;

// ---------- URLs ----------
function withQuery(path: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, value);
  const text = search.toString();
  return text ? `${path}?${text}` : path;
}
export const schedulingFilterLabels: Record<SchedulingFilter, string> = { none: "繰返しなし", running: "繰返しを続けている", paused: "繰返しを休止中", retired: "繰返しを使用終了" };
export const choreStatusLabels: Record<Status, string> = { active: "使用中の家事のみ", cancelled: "使用終了した家事のみ", all: "使用終了も含める" };
/** Only the keys the list Query accepts are sent; empty conditions are left out, never sent blank. */
export const choreListUrl = (asOf: string, f: ChoreFilter, limit = listLimit) => withQuery("/api/lp2/household", {
  as_of: asOf, status: f.status, q: f.q || undefined, location: f.location || undefined, scheduling: f.scheduling || undefined, limit: String(limit),
});
export const choreUrl = (id: string, asOf: string) => withQuery("/api/lp2/household", { id, as_of: asOf });
export const locationsUrl = (q: string, limit = 50) => withQuery("/api/lp2/household-locations", { q: q || undefined, limit: String(limit) });
export const productUrl = (id: string) => withQuery("/api/lp2/products", { id });
export const productKinds = ["material", "prepared"] as const;
export type ConsumableKind = typeof productKinds[number];
/**
 * New candidates are active non-durable Products of one kind, so the total is the exact whole count. Consumption uses
 * stock ledgers, so retired and merged identities stay selectable under their own ID with their canonical Product named.
 */
export const productListUrl = (q: string, kind: ConsumableKind, limit = listLimit) => withQuery("/api/lp2/products", { status: "active", q: q || undefined, kind, limit: String(limit), purpose: "stock" });
export const taskUrl = (id: string) => withQuery("/api/lp2/tasks", { id });
export const activityUrl = (id: string) => withQuery("/api/lp2/activities", { id });

export const historyStates = ["todo", "completed", "skipped"] as const;
export type HistoryState = typeof historyStates[number];
export const memberships = ["standalone", "scheduled"] as const satisfies readonly HouseholdMembership[];
export const membershipLabels: Record<HouseholdMembership, string> = { standalone: "単発・追加の実施", scheduled: "繰返しの回" };
export interface HistoryFilter { status: Status; state: HistoryState | ""; membership: HouseholdMembership | ""; from: string; to: string }
/** History shows cancelled Tasks too by default: a cancellation is part of what happened to the chore. */
export const emptyHistoryFilter: HistoryFilter = { status: "all", state: "", membership: "", from: "", to: "" };
export const historyUrl = (choreId: string, f: HistoryFilter, limit = listLimit) => withQuery("/api/lp2/household-history", {
  chore_id: choreId, status: f.status, state: f.state || undefined, membership: f.membership || undefined, from: f.from || undefined, to: f.to || undefined, limit: String(limit),
});
export function checkHistoryFilter(f: HistoryFilter): string {
  if ((f.from && !isLocalDate(f.from)) || (f.to && !isLocalDate(f.to))) return "日付を1980-01-01から2199-12-31の範囲で入力するか、空欄にしてください。";
  if (f.from && f.to && f.from > f.to) return "終了日は開始日以降にしてください。";
  return "";
}

// ---------- Workspace URL state ----------
const uuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const workspacePath = "/domains/chores";
const householdPath = new RegExp(`^(/domains/chores|/records/household-chore/${uuidPattern})$`);
/** The shared view of a household page: its period and zone only (the page sets its own Domain). */
export const householdState = (state: ViewState): ViewState => ({ ...state, domains: [], status: "active" });
export function workspaceHref(state: ViewState, f: ChoreFilter = emptyChoreFilter): string {
  return hrefWith(workspacePath, householdState(state), {
    ...choreFilterQuery(f),
  });
}
/** The same view on another as-of day: a one-day period, so the as-of day is exactly that day. */
export const onDay = (state: ViewState, day: string): ViewState => ({ ...householdState(state), from: day, to: day });
export const choreHref = (id: string, state: ViewState, returnTo?: string) => hrefWith(`/records/household-chore/${id}`, householdState(state), { return: returnTo });
/**
 * A back target: a household path, rebuilt from its validated view and list conditions, or whatever
 * the shared safeReturn accepts. No external origin, scheme or unknown parameter survives.
 */
export function householdReturn(raw: string | null | undefined, now: Date): string | null {
  if (typeof raw !== "string" || raw.length > maximumReturnLength || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return null; }
  if (url.origin !== "http://lp2.invalid") return null;
  if (!householdPath.test(url.pathname)) return safeReturn(raw, now);
  const get = (key: string) => url.searchParams.get(key);
  const { state } = readPageState(url.pathname, get, now);
  if (url.pathname === workspacePath) return workspaceHref(state, readChoreFilter(get).filter);
  return hrefWith(url.pathname, householdState(state));
}
/** The planning detail routes keep only their zone and a return target. */
export const taskHref = (id: string, tz: string, returnTo: string) => withQuery(`/records/task/${id}`, { tz, return: returnTo });
export const routineHref = (id: string, tz: string, returnTo: string) => withQuery(`/records/routine/${id}`, { tz, return: returnTo });
export const activityHref = (id: string, tz: string, returnTo: string) => withQuery(`/records/activity/${id}`, { tz, return: returnTo });

// ---------- Display ----------
export const dateText = (date: string | null, unknown = "日付なし") => date ? formatDate(date) : unknown;
export const lastPerformedText = (date: string | null) => date ? formatDate(date) : "まだ実施の記録はありません";
type RoutineFacts = Pick<HouseholdCurrentRoutineSummary, "state" | "status">;
export const routineStateName = (routine: RoutineFacts) => routine.status !== "active" ? "使用終了" : routine.state === "paused" ? "休止中" : "続けている";
/** Detach or replace needs the current rule stopped first; the backend never pauses it on the person's behalf. */
export const isRunning = (routine: RoutineFacts | null) => routine !== null && routine.status === "active" && routine.state === "running";
/** The next step of a chore as of the shown day: a pending Task, a candidate date, or why there is none. */
export function nextText(routine: Pick<HouseholdCurrentRoutineSummary, "state" | "status" | "next_candidate" | "pending_task_id"> | null, asOf: string): string {
  if (!routine) return "繰返しはありません（予定は作りません）";
  if (routine.pending_task_id) return "未完了の予定回があります";
  if (routine.status !== "active") return "繰返しは使用終了しています（次の回はありません）";
  if (routine.state === "paused") return "繰返しは休止中です（次の回は用意しません）";
  if (!routine.next_candidate) return "次の候補はありません";
  return `次の候補: ${formatDate(routine.next_candidate)}（${formatDate(asOf)}の時点）`;
}
export const isDue = (candidate: string | null, day: string) => candidate !== null && isLocalDate(day) && candidate <= day;
/** The next step a Routine projection states, read as of its own as_of day. */
export const projectionNext = (view: HouseholdRoutineProjection) =>
  nextText({ state: view.routine.state, status: view.routine.status, next_candidate: view.next_candidate, pending_task_id: view.pending_task?.id ?? null }, view.as_of);
export const projectionRuleText = (view: HouseholdRoutineProjection) => ruleText(view.routine);
export const membershipLabel = (membership: HouseholdMembership) => membershipLabels[membership];

// ---------- Products ----------
/** A consumable reference as chosen: its identity at a revision, with what the person saw. It asserts no quantity. */
export interface ProductChoice { id: string; name: string; unit: string; kind: string; status: string; revision: number }
export const productChoiceOf = (product: HouseholdProductDto): ProductChoice => ({ id: product.id, name: product.name, unit: product.unit, kind: product.product_kind, status: product.status, revision: product.revision });
export const productChoiceFromDto = (product: ProductDto): ProductChoice => ({ id: product.id, name: product.name, unit: product.unit, kind: product.product_kind, status: product.status, revision: product.ref.revision });
export const productRef = (product: Pick<ProductChoice, "id" | "revision">): RecordRef => ({ type: "product", id: product.id, revision: product.revision });
export const productsText = (products: readonly ProductChoice[]) => products.length ? products.map(product => `${product.name}${product.status === "active" ? "" : "（使用終了・取消済み）"}`).join("、") : "なし";
/** Why a Product cannot be newly referenced, as the backend decides it; retained references may stay as they are. */
export function productProblem(product: ProductChoice, retained: ReadonlySet<string>): string | null {
  if (product.kind === "durable") return "耐久品は消耗品として関連付けられません";
  if (product.status !== "active" && !retained.has(product.id)) return "使用終了・取消済みの品目は新しく関連付けられません";
  return null;
}

// ---------- Refs ----------
/** One ref per record, the last read winning, in id order. */
export function unionRefs(...lists: readonly (readonly (RecordRef | null | undefined)[])[]): RecordRef[] {
  const byId = new Map<string, RecordRef>();
  for (const list of lists) for (const ref of list) if (ref) byId.set(ref.id, { type: ref.type, id: ref.id, revision: ref.revision });
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
export function sameRefSet(a: readonly RecordRef[], b: readonly RecordRef[]): boolean {
  return a.length === b.length && a.every(ref => b.some(other => other.type === ref.type && other.id === ref.id && other.revision === ref.revision));
}
export const refOf = (refs: readonly RecordRef[], id: string | null | undefined): RecordRef | null => id ? refs.find(ref => ref.id === id) ?? null : null;

// ---------- Chore drafts ----------
/** keep: no rule change (or none at creation). none: detach the current rule. replace: a new rule (or the first one). */
export type SchedulingMode = "keep" | "none" | "replace";
export interface ChoreDraft {
  name: string; location: string; note: string; products: ProductChoice[];
  scheduling: SchedulingMode; routine: RoutineDraft;
  /** Whether the rule title was already initialized from the chore name; it is never synchronized again. */
  routineTitled: boolean;
}
export type ChoreErrors = Partial<Record<"name" | "location" | "note" | "products", string>> & { routine?: RoutineErrors };
export const newRoutineDraft = (today: string, tz: string): RoutineDraft => ({ ...emptyRoutineDraft(today, tz), domains: ["household"] });
export const emptyChoreDraft = (today: string, tz: string): ChoreDraft => ({ name: "", location: "", note: "", products: [], scheduling: "keep", routine: newRoutineDraft(today, tz), routineTitled: false });
export function choreDraftOf(detail: HouseholdChoreDetail, today: string, tz: string): ChoreDraft {
  const chore = detail.chore;
  return { name: chore.name, location: chore.location ?? "", note: chore.note, products: detail.products.map(productChoiceOf), scheduling: "keep", routine: newRoutineDraft(today, tz), routineTitled: false };
}
/** Choosing a new rule fills its title from the chore name once; later name changes never touch it. */
export function withScheduling(draft: ChoreDraft, scheduling: SchedulingMode): ChoreDraft {
  if (scheduling !== "replace" || draft.routineTitled) return { ...draft, scheduling };
  const title = draft.routine.title || draft.name.trim();
  return { ...draft, scheduling, routine: { ...draft.routine, title }, routineTitled: title.length > 0 };
}
/** If scheduling was chosen before a name, finish the initial title while that first name is typed. */
export function withChoreName(draft: ChoreDraft, name: string): ChoreDraft {
  return draft.scheduling === "replace" && !draft.routineTitled
    ? { ...draft, name, routine: { ...draft.routine, title: name.trim() } }
    : { ...draft, name };
}
export type SchedulingContent = { mode: "keep" } | { mode: "none" } | { mode: "replace"; routine: RoutineContent };
export interface ChoreContent { name: string; location: string | null; note: string; products: ProductChoice[]; scheduling: SchedulingContent }
const maximumName = 500, maximumNote = 10_000, maximumLocation = 100;
export function buildChore(draft: ChoreDraft, retained: ReadonlySet<string> = new Set()): { ok: true; value: ChoreContent } | { ok: false; errors: ChoreErrors } {
  const errors: ChoreErrors = {};
  const name = draft.name.trim();
  if (!name) errors.name = "家事の名前を入力してください。";
  else if (codePoints(name) > maximumName || name.includes("\0")) errors.name = `家事の名前は${maximumName}文字以内で入力してください。`;
  const location = draft.location.trim();
  if (codePoints(location) > maximumLocation || draft.location.includes("\0")) errors.location = `場所は${maximumLocation}文字以内で入力するか、空欄にしてください。`;
  if (codePoints(draft.note) > maximumNote || draft.note.includes("\0")) errors.note = `メモは${maximumNote}文字以内で入力してください。`;
  if (draft.products.length > maximumLinks) errors.products = `関連する消耗品は${maximumLinks}件までです。`;
  else {
    const blocked = draft.products.filter(product => productProblem(product, retained));
    if (blocked.length) errors.products = `選べない品目があります: ${blocked.map(product => `${product.name}（${productProblem(product, retained)}）`).join("、")}。選択から外してください。`;
  }
  let scheduling: SchedulingContent = { mode: draft.scheduling === "none" ? "none" : "keep" };
  if (draft.scheduling === "replace") {
    const routine = buildRoutine(draft.routine);
    if (!routine.ok) errors.routine = routine.errors;
    else scheduling = { mode: "replace", routine: routine.value };
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, location: location || null, note: draft.note, products: draft.products, scheduling } };
}
const routineFields = (content: RoutineContent) => ({ title: content.title, note: content.note, rule: content.rule, domains: content.domains });
const byId = (refs: readonly RecordRef[]) => [...refs].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(ref => ({ type: "product" as const, id: ref.id, revision: ref.revision }));
export const createChorePayload = (key: string, content: ChoreContent, products: readonly RecordRef[]) => ({
  operation_key: key, expected_revisions: byId(products), name: content.name, note: content.note, location: content.location, products: byId(products),
  routine: content.scheduling.mode === "replace" ? routineFields(content.scheduling.routine) : null,
});
function schedulingPayload(scheduling: SchedulingContent) {
  return scheduling.mode === "replace" ? { mode: "replace" as const, routine: routineFields(scheduling.routine) } : { mode: scheduling.mode };
}
export const correctChorePayload = (key: string, choreId: string, content: ChoreContent, products: readonly RecordRef[], expected: readonly RecordRef[]) => ({
  operation_key: key, expected_revisions: unionRefs(expected), chore_id: choreId, name: content.name, note: content.note, location: content.location, products: byId(products), scheduling: schedulingPayload(content.scheduling),
});
export const retireChorePayload = (key: string, choreId: string, expected: readonly RecordRef[]) => ({ operation_key: key, expected_revisions: unionRefs(expected), chore_id: choreId });
const routineContentText = (content: RoutineContent) => `「${content.title}」${ruleText({ rule_kind: content.rule.kind, weekdays: content.rule.kind === "weekly" ? content.rule.weekdays : [], interval_days: content.rule.kind === "after_completion" ? content.rule.interval_days : null })}・${formatDate(content.rule.anchor_on)}から（${content.rule.timezone}）`;
export function schedulingText(scheduling: SchedulingContent, current: { title: string } | null): string {
  if (scheduling.mode === "keep") return current ? `今の繰返し「${current.title}」のまま` : "繰返しなし";
  if (scheduling.mode === "none") return current ? `繰返しを外す（「${current.title}」は履歴として残ります）` : "繰返しなし";
  return `${current ? `新しい繰返しに替える（「${current.title}」は履歴として残ります）: ` : "新しい繰返しを作る: "}${routineContentText(scheduling.routine)}`;
}
const row = (label: string, before: string, after: string, changed: boolean): DiffRow => ({ label, before, after, changed });
const sameProducts = (a: readonly ProductChoice[], b: readonly ProductChoice[]) => a.length === b.length && a.every(product => b.some(other => other.id === product.id));
/** Before/after rows of a chore correction; changed compares the values that are sent. */
export function choreDiffRows(detail: HouseholdChoreDetail, content: ChoreContent): DiffRow[] {
  const chore = detail.chore, before = detail.products.map(productChoiceOf), current = detail.current_routine?.routine ?? null;
  return [
    row("名前", chore.name, content.name, chore.name !== content.name),
    row("場所", chore.location ?? "未記録", content.location ?? "未記録", chore.location !== content.location),
    row("関連する消耗品（残量は変更しません）", productsText(before), productsText(content.products), !sameProducts(before, content.products)),
    row("繰返し", schedulingText({ mode: "keep" }, current), schedulingText(content.scheduling, current), content.scheduling.mode === "replace" || (content.scheduling.mode === "none" && current !== null)),
    row("メモ", chore.note || "なし", content.note || "なし", chore.note !== content.note),
  ];
}

// ---------- Performance drafts ----------
export type TargetKind = "ad_hoc" | "extra" | "pending" | "historical" | "materialize";
/** An explicitly chosen todo occurrence from the history; it is read again in full before sending. */
export interface HistoricalTask { id: string; title: string; revision: number; date: string | null; routine_id: string | null; products: ProductChoice[] }
export const historicalOf = (item: HouseholdHistoryItem): HistoricalTask => ({ id: item.id, title: item.title, revision: item.revision, date: item.occurrence_on ?? item.intended_on, routine_id: item.routine_id, products: item.products.map(productChoiceOf) });
export interface ActivityChoice { id: string; title: string; detail: string; revision: number }
export type ActivityAction = "none" | "create" | "existing";
export interface RecordDraft {
  target: TargetKind | null; historical: HistoricalTask | null; completedOn: string; title: string;
  activity: ActivityAction; activityTitle: string; time: TimeDraft; existing: ActivityChoice | null; products: ProductChoice[];
}
export type RecordErrors = Partial<Record<"target" | "completedOn" | "title" | "existing" | "products" | "activityTitle", string>> & { time?: FieldErrors };
/** The targets the backend allows for the current read, each with what it does. */
export interface Targets { adHoc: boolean; extra: boolean; pending: string | null; materialize: string | null }
export function targetsOf(detail: HouseholdChoreDetail): Targets {
  const current = detail.current_routine, active = detail.chore.status === "active";
  return {
    adHoc: active && !detail.chore.current_routine_id,
    extra: active && !!detail.chore.current_routine_id,
    pending: active && detail.action_refs.record_pending ? detail.action_refs.record_pending.task_id : null,
    materialize: active && detail.action_refs.record_materialize && current?.next_candidate ? current.next_candidate : null,
  };
}
export function checkRecord(draft: RecordDraft, targets: Targets, retained: ReadonlySet<string>): RecordErrors {
  const errors: RecordErrors = {};
  const allowed = draft.target === "ad_hoc" ? targets.adHoc : draft.target === "extra" ? targets.extra : draft.target === "pending" ? targets.pending !== null
    : draft.target === "materialize" ? targets.materialize !== null : draft.target === "historical" ? draft.historical !== null : false;
  if (!allowed) errors.target = "記録する対象を選んでください。";
  if (!isLocalDate(draft.completedOn)) errors.completedOn = "実施日を1980-01-01から2199-12-31の日付で入力してください。";
  else if (draft.target === "materialize" && targets.materialize && targets.materialize > draft.completedOn) {
    errors.target = `次の予定日（${formatDate(targets.materialize)}）は実施日より後なので、予定回として完了にできません。追加の実施として記録してください。`;
  }
  if (draft.target === "ad_hoc" || draft.target === "extra") { const title = checkTitle(draft.title, true); if (title) errors.title = title.replace("内容", "タスク名"); }
  if (draft.activity === "create") {
    const built = buildContent({ title: draft.activityTitle, time: draft.time, domains: ["household"] }, false);
    if (!built.ok) {
      const { title, ...time } = built.errors;
      if (title) errors.activityTitle = title.replace("内容", "活動の名前");
      if (Object.keys(time).length) errors.time = time;
    }
  }
  if (draft.activity === "existing" && !draft.existing) errors.existing = "結び付ける活動を選んでください。";
  if (draft.products.length > maximumLinks) errors.products = `関連する消耗品は${maximumLinks}件までです。`;
  else {
    const blocked = draft.products.filter(product => productProblem(product, retained));
    if (blocked.length) errors.products = `選べない品目があります: ${blocked.map(product => `${product.name}（${productProblem(product, retained)}）`).join("、")}。選択から外してください。`;
  }
  return errors;
}
export const hasErrors = (errors: RecordErrors) => Object.keys(errors).length > 0;
/** A performance Task: only the title is chosen; no date, estimate, deadline or time is invented. */
export const performanceTask = (title: string) => ({ title: title.trim(), note: "", intended_on: null, estimated_minutes: null, deadline: { kind: "none" as const }, domains: ["household" as const] });
export type RecordTarget =
  | { kind: "ad_hoc" | "extra"; task: ReturnType<typeof performanceTask> }
  | { kind: "occurrence"; task_id: string }
  | { kind: "materialize"; as_of: string };
export type ActivityPayload = { action: "none" } | { action: "create"; value: { title: string | null; time: TimeInput; domains: ["household"]; activity_kind: "generic" } } | { action: "existing"; activity: RecordRef };
export function activityPayload(draft: RecordDraft, existing: RecordRef | null): ActivityPayload {
  if (draft.activity === "existing" && existing) return { action: "existing", activity: { type: "activity", id: existing.id, revision: existing.revision } };
  if (draft.activity === "create") {
    const built = buildContent({ title: draft.activityTitle, time: draft.time, domains: ["household"] }, false);
    if (built.ok) return { action: "create", value: { title: built.value.title, time: built.value.time, domains: ["household"], activity_kind: "generic" } };
  }
  return { action: "none" };
}
export const recordChorePayload = (key: string, choreId: string, completedOn: string, target: RecordTarget, activity: ActivityPayload, products: readonly RecordRef[], expected: readonly RecordRef[]) => ({
  operation_key: key, expected_revisions: unionRefs(expected), chore_id: choreId, completed_on: completedOn, target, activity, products: byId(products),
});
export const targetLabels: Record<TargetKind, string> = {
  ad_hoc: "単発の実施として記録する", extra: "追加の実施として記録する（繰返しの次の回は変わりません）", pending: "未完了の予定回を完了にする",
  historical: "選んだ過去の予定回を完了にする", materialize: "次の予定回を作って完了にする",
};
export function activityText(draft: RecordDraft): string {
  if (draft.activity === "none") return "新しい活動は追加しません（既存の活動の関連や時間は変えません）";
  if (draft.activity === "existing") return draft.existing ? `記録済みの活動「${draft.existing.title}」（${draft.existing.detail}）を結び付けます。題名・時間・ほかの領域は変えません` : "未選択";
  const built = buildContent({ title: draft.activityTitle, time: draft.time, domains: ["household"] }, false);
  return built.ok ? `新しい活動${built.value.title ? `「${built.value.title}」` : ""}を記録します: ${describeTime(built.value.time)}` : "入力を確認してください";
}
export const activityTimeText = (time: ActivityTime) => describeTime(time);

export interface ConsumptionDraft { enabled: boolean; quantity: string; position: "unresolved" | "before_first" | "after_latest" }
export const emptyConsumptionDraft = (): ConsumptionDraft => ({ enabled: false, quantity: "", position: "unresolved" });
/** Empty means an explicitly unknown used amount; zero is never substituted. */
export function consumptionQuantity(raw: string): number | null {
  if (!raw.trim()) return null;
  if (!/^\d+(?:\.\d{1,6})?$/.test(raw.trim())) throw new Error("実際に使った量は小数6桁までの正の数で入力するか、量不明なら空欄にしてください。");
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000_000) throw new Error("実際に使った量は0より大きく10億以下で入力してください。");
  return value;
}

/** The id fields a household Command answers with, when they are well-formed. */
export function resultOf(result: CommandResult): { choreId: string | null; routineId: string | null; taskId: string | null; activityId: string | null } {
  const value = result as CommandResult & Partial<Record<"chore_id" | "routine_id" | "task_id" | "activity_id", unknown>>;
  const id = (raw: unknown) => typeof raw === "string" && isUuid(raw) ? raw : null;
  return { choreId: id(value.chore_id), routineId: id(value.routine_id), taskId: id(value.task_id), activityId: id(value.activity_id) };
}
