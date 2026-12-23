import type { IngestionCandidate, IngestionItem, IngestionPreview } from "@/contracts/lp2-ingestion";
import type { DiaryProvenance } from "@/contracts/lp2-diary-ingestion";
import { diaryConfirmationWarningCodes, diaryManualReviewWarningCodes, ingestionReviewFlags, type IngestionReviewFlag } from "@/contracts/lp2-ingestion-review";

/**
 * #231 B09: one review model for /records/review (received ingestion items) and /capture (diary candidates). It is pure and
 * domain-agnostic, so both screens sort, gate batch confirmation and mark certainty by the same rules. Nothing here confirms
 * anything: a candidate is applied only by the person, one by one or in a batch they chose, after the server's preview.
 */
export type ReviewOrigin = "ingestion" | "diary";
export type ReviewStatus = "received" | "parsed" | "needs_review" | "ready" | "applied" | "reconciled" | "rejected" | "failed";
/** Review order, most urgent first. settled = applied, reconciled or rejected: nothing to decide now. */
export type ReviewPriority = "conflict" | "ambiguous" | "needs_review" | "clear" | "settled";
export type ReviewReasonCode = "conflict" | "similar" | "version" | "duplicate" | "manual_input" | "missing_fields" | "confirm_value" | "related" | "failed" | "check" | "settled";
export type ReviewReason = { code: ReviewReasonCode; text: string };
/** confirmed: decided by the person (applied); estimated: proposed and not yet confirmed; unknown: no value at all (never 0). */
export type Certainty = "confirmed" | "estimated" | "unknown";
export type ReviewField = { key: string; label: string; value: string | number | null; unit?: string; certainty: Certainty };
export type ReviewEvidence = { quote: string; start: number | null; end: number | null };
export type ReviewRelation = "similar" | "version" | "linked" | "related" | "applied";
export type ReviewRelated = { id: string; relation: ReviewRelation; label: string; href: string | null };
/** Why a candidate was held back from a batch, from its own preview. */
export type ReviewHold = { code: "conflict" | "similar" | "version" | "unreadable"; text: string };
export type ReviewActionKey = "open" | "confirm" | "edit" | "reject" | "undo" | "retry";

export type ReviewCandidate = {
  id: string;
  origin: ReviewOrigin;
  title: string;
  status: ReviewStatus;
  statusLabel: string;
  /** Where it came from (取得元・日記の版), shown beside the status. */
  provenance: string;
  priority: ReviewPriority;
  reasons: ReviewReason[];
  /** Quoted spans of the source (a diary's evidence); shown inline. */
  evidence: ReviewEvidence[];
  /** The whole stored source text, when there are no spans; one disclosure away. */
  rawText: string | null;
  fields: ReviewField[];
  related: ReviewRelated[];
  /** The previewed effects (what applying changes), when a preview was read. */
  diff: string[] | null;
  /** true/false once a preview or a batch check answered; null while not yet checked. */
  conflict: boolean | null;
  ambiguous: boolean;
  unresolvedDuplicate: boolean;
  manualOnly: boolean;
  hasCandidate: boolean;
  /** A withdrawn candidate that applied nothing and still has its text or candidate: it can be processed again. */
  restorable: boolean;
};

const statuses: readonly ReviewStatus[] = ["received", "parsed", "needs_review", "ready", "applied", "reconciled", "rejected", "failed"];
export const asReviewStatus = (state: string): ReviewStatus => (statuses as readonly string[]).includes(state) ? state as ReviewStatus : "needs_review";
const settledStatuses = new Set<ReviewStatus>(["applied", "reconciled", "rejected"]);
const pendingStatuses = new Set<ReviewStatus>(["received", "parsed", "needs_review", "ready", "failed"]);
export const isSettled = (status: ReviewStatus) => settledStatuses.has(status);

/** The state words each screen already uses; a diary item is 除外 where a received item is 中止. */
export const reviewStatusLabels: Readonly<Record<ReviewOrigin, Record<ReviewStatus, string>>> = {
  ingestion: { received: "取得済み", parsed: "解釈済み", needs_review: "確認待ち", ready: "反映可能", applied: "反映済み", reconciled: "既存の記録と照合済み", rejected: "中止・取消済み", failed: "再処理待ち" },
  diary: { received: "取得済み", parsed: "解釈済み", needs_review: "確認待ち", ready: "反映可能", applied: "反映済み", reconciled: "既存の記録と照合済み", rejected: "除外・取消済み", failed: "再処理待ち" },
};
export const certaintyLabels: Readonly<Record<Certainty, string>> = { confirmed: "確定", estimated: "推定・未確認", unknown: "不明" };
export const priorityLabels: Readonly<Record<ReviewPriority, string>> = { conflict: "衝突あり", ambiguous: "要比較", needs_review: "要確認", clear: "明確", settled: "処理済み" };
/** What the person is asked to do, per priority (the conflict-resolution guidance). */
export const reviewGuidance: Readonly<Record<Exclude<ReviewPriority, "clear" | "settled">, string>> = {
  conflict: "過去の反映または不足情報と衝突しています。まとめて反映せず、1件ずつ内容を確認して訂正するか、反映を中止してください。正本は変更していません。",
  ambiguous: "似た記録や別の版があります。既処理の記録と比べてから、1件ずつ反映するか中止してください。",
  needs_review: "記録に必要な値や注意点があります。内容を確認・入力してから反映してください。",
};
const priorityRank: Readonly<Record<ReviewPriority, number>> = { conflict: 0, ambiguous: 1, needs_review: 2, clear: 3, settled: 4 };

/** A field's value for display: an unknown value reads 不明 and is never shown as 0; a real 0 stays 0. */
export function formatReviewValue(field: Pick<ReviewField, "value" | "unit">): string {
  if (field.value === null || field.value === "") return certaintyLabels.unknown;
  return `${field.value}${field.unit ?? ""}`;
}
const field = (key: string, label: string, value: string | number | null | undefined, base: Exclude<Certainty, "unknown">, unit?: string): ReviewField =>
  ({ key, label, value: value === undefined || value === "" ? null : value, ...(unit ? { unit } : {}), certainty: value === null || value === undefined || value === "" ? "unknown" : base });

/** The values a candidate proposes, each with its certainty. base is "confirmed" only once the person applied it. */
export function candidateFields(candidate: IngestionCandidate, base: Exclude<Certainty, "unknown">): ReviewField[] {
  switch (candidate.kind) {
    case "purchase": return [field("date", "日付", candidate.content.purchased_on, base),
      ...candidate.content.lines.flatMap((line, i) => [field(`line-${i}-name`, `品目${i + 1}`, line.name, base), field(`line-${i}-quantity`, `品目${i + 1}の数量`, line.quantity, base, line.unit),
        field(`line-${i}-amount`, `品目${i + 1}の金額`, line.amount, base, "円")])];
    case "payment": return [field("amount", "金額", candidate.amount, base, "円"), field("date", "日付", candidate.paid_on, base),
      field("transaction", "購入の支出", candidate.transaction_id ? "選択済み" : null, base), field("account", "口座", candidate.account_id ? "選択済み" : null, base)];
    case "refund": return [field("amount", "金額", candidate.amount, base, "円"), field("date", "日付", candidate.refunded_on, base),
      field("transaction", "返金された購入", candidate.transaction_id ? "選択済み" : null, base), field("account", "口座", candidate.account_id ? "選択済み" : null, base)];
    case "activity": { const time = candidate.content.time;
      return [field("title", "内容", candidate.content.title, base), field("date", "日付", time.kind === "interval" ? time.start.slice(0, 10) : time.local_date, base),
        time.kind === "interval" ? field("duration", "時刻", `${time.start.slice(11, 16)}〜${time.end.slice(11, 16)}`, base) : field("duration", "時間", time.kind === "duration" ? time.duration_minutes : null, base, "分")]; }
    case "food": return [field("title", "内容", candidate.content.title, base), field("date", "日付", candidate.content.occurred_on, base)];
    case "sleep": return [field("date", "睡眠日", candidate.content.sleep_date, base), field("minutes", "睡眠時間", candidate.content.sleep_minutes, base, "分")];
    case "measurement": return [field("metric", "計測項目", candidate.content.metric, base), field("value", "値", candidate.content.value, base, candidate.content.unit), field("date", "日付", candidate.content.measured_on, base)];
  }
}

/** The queue's title for a received item, as /records/review has always shown it. */
export function ingestionTitle(candidate: IngestionCandidate | null): string {
  return candidate?.kind === "purchase" ? candidate.content.title : candidate?.kind === "activity" ? candidate.content.title ?? "活動" : candidate?.kind === "food" ? candidate.content.title
    : candidate?.kind === "refund" ? "返金" : "支払・原文";
}

/** Folds the flags into one priority: anything to decide stays above what is clear; settled items go last. */
export function reviewPriority(c: Pick<ReviewCandidate, "status" | "conflict" | "ambiguous" | "unresolvedDuplicate" | "manualOnly" | "hasCandidate" | "reasons">): ReviewPriority {
  if (isSettled(c.status)) return "settled";
  if (c.conflict) return "conflict";
  if (c.ambiguous || c.unresolvedDuplicate) return "ambiguous";
  if (c.manualOnly || !c.hasCandidate || c.status === "failed" || c.reasons.some(r => r.code === "missing_fields" || r.code === "confirm_value")) return "needs_review";
  return "clear";
}

/**
 * Whether a candidate may be put in a batch. Only a clear waiting candidate with content: a conflict, an ambiguity, an
 * unresolved duplicate, a missing value or a value the source asks to check (needs review) is decided one by one. The batch
 * still previews each one and holds back what the server finds, and the server refuses any that is not clear.
 */
export function canBatchConfirm(c: Pick<ReviewCandidate, "status" | "priority" | "conflict" | "ambiguous" | "unresolvedDuplicate" | "manualOnly" | "hasCandidate">): boolean {
  return c.status === "needs_review" && c.priority === "clear" && c.hasCandidate && !c.manualOnly && c.conflict !== true && !c.ambiguous && !c.unresolvedDuplicate;
}

/**
 * The review order: conflict, ambiguous, needs-review, then the clear ones (batchable last within a rank), then settled.
 * Stable, so the screen's own order (newest first) is kept inside each group.
 */
export function sortCandidatesForReview<T extends ReviewCandidate>(list: readonly T[]): T[] {
  return list.map((c, index) => ({ c, index })).sort((a, b) => priorityRank[a.c.priority] - priorityRank[b.c.priority]
    || Number(canBatchConfirm(a.c)) - Number(canBatchConfirm(b.c)) || a.index - b.index).map(e => e.c);
}

/** The waiting candidates split into those a batch may take and those decided one by one. */
export function partitionForBatch<T extends ReviewCandidate>(list: readonly T[]): { clear: T[]; individual: T[] } {
  const pending = list.filter(c => pendingStatuses.has(c.status));
  return { clear: pending.filter(canBatchConfirm), individual: pending.filter(c => !canBatchConfirm(c)) };
}

/**
 * The actions a candidate offers in its state. open is always there when the screen has a detail. A withdrawn candidate that
 * applied nothing can be processed again (back to waiting); one whose facts were undone keeps its history only.
 */
export function reviewActions(c: Pick<ReviewCandidate, "status" | "hasCandidate" | "manualOnly"> & { restorable?: boolean }): ReviewActionKey[] {
  if (c.status === "applied" || c.status === "reconciled") return ["open", "undo"];
  if (c.status === "rejected") return c.restorable ? ["open", "retry"] : ["open"];
  if (c.status === "failed") return ["open", "retry", "reject"];
  return c.hasCandidate && !c.manualOnly ? ["open", "confirm", "edit", "reject"] : ["open", "edit", "reject"];
}

/** A batch check of one preview: clean, or why it must be reviewed on its own. */
export function batchPreviewVerdict(preview: Pick<IngestionPreview, "conflict" | "similar" | "version_selection_required">): ReviewHold | null {
  if (preview.conflict) return { code: "conflict", text: "不足情報や過去の反映との衝突があります" };
  if (preview.similar.length) return { code: "similar", text: "似た記録があります" };
  if (preview.version_selection_required) return { code: "version", text: "訂正版の選択が必要です" };
  return null;
}

/** A held-back candidate's flags, so it moves to the top and leaves the batch. */
export function applyHold<T extends ReviewCandidate>(c: T, hold: ReviewHold | undefined): T {
  if (!hold || isSettled(c.status)) return c;
  const next = { ...c, conflict: hold.code === "conflict" ? true : c.conflict, ambiguous: c.ambiguous || hold.code === "version" || hold.code === "unreadable", unresolvedDuplicate: c.unresolvedDuplicate || hold.code === "similar",
    reasons: [...c.reasons.filter(r => r.code !== hold.code), { code: hold.code === "unreadable" ? "check" as const : hold.code, text: hold.text }] };
  return { ...next, priority: hold.code === "unreadable" ? (c.priority === "clear" ? "needs_review" : c.priority) : reviewPriority(next) };
}

/** What a preview adds: the diff, conflict, similar records and versions. */
function withPreview(c: ReviewCandidate, preview: IngestionPreview | null | undefined): ReviewCandidate {
  if (!preview) return c;
  const related: ReviewRelated[] = [...c.related,
    ...preview.similar.map(s => ({ id: s.id, relation: "similar" as const, label: `${s.title || "過去の記録"}${s.amount ? ` ${s.amount}円` : ""}`, href: s.href })),
    ...preview.versions.map(v => ({ id: v.id, relation: "version" as const, label: `別の取得版（${v.source_revision ?? "なし"}）`, href: `/records/review?source=${encodeURIComponent(v.id)}` }))];
  const hold = batchPreviewVerdict(preview);
  const next = { ...c, diff: preview.effects, related, conflict: preview.conflict, ambiguous: c.ambiguous || preview.version_selection_required, unresolvedDuplicate: c.unresolvedDuplicate || preview.similar.length > 0,
    reasons: hold ? [...c.reasons, { code: hold.code === "unreadable" ? "check" as const : hold.code, text: hold.text }] : c.reasons };
  return { ...next, priority: reviewPriority(next) };
}

/** What each stored review flag asks of the person (#231 B09); the flag, not the reason text, decides the priority. */
export const reviewFlagTexts: Readonly<Record<IngestionReviewFlag, string>> = {
  applied_effects: "この取得から反映した記録があります。",
  superseded_version: "同じ識別子の新しい版が届いています。最後に受け取った版で確認してください。",
  prior_version_facts: "同じ識別子の前の版から反映した記録があります。比べて照合するか、記録の詳細で訂正してください。",
  missing_match: "購入の支出と口座がまだ選ばれていません。",
  changed_version: "同じ識別子の別の版があります。比べてから1件ずつ決めてください。",
  duplicate_content: "同じ内容の取得があります。既処理と比べてください。",
  diary_manual_review: "日記の前の版の記録と比べて、手で反映する候補です。",
  no_candidate: "記録の候補がありません。内容を入力してください。",
  failed: "処理に失敗しました。再処理してください。",
  diary_missing_fields: "日記に書かれていない必要な値があります。",
  diary_confirmation: "日記で確認が必要とされた値があります。",
};
const flagReasonCodes: Readonly<Record<IngestionReviewFlag, ReviewReasonCode>> = {
  applied_effects: "conflict", superseded_version: "conflict", prior_version_facts: "conflict", missing_match: "conflict", changed_version: "version",
  duplicate_content: "duplicate", diary_manual_review: "confirm_value", no_candidate: "manual_input", failed: "failed", diary_missing_fields: "missing_fields", diary_confirmation: "confirm_value",
};
/**
 * The model's flags from the server's stored review flags. skip leaves out flags a screen already says in its own words
 * (the diary's warnings and missing values on /capture; a missing candidate and a failure, said by the state and reason).
 */
function structural(item: IngestionItem, settled: boolean, skip: ReadonlySet<IngestionReviewFlag>) {
  const flags = settled ? [] : (item.review?.flags ?? []);
  const conflict = flags.some(f => ingestionReviewFlags[f] === "conflict");
  return {
    conflict: conflict ? true as const : null,
    ambiguous: flags.includes("changed_version") || flags.includes("diary_manual_review"),
    unresolvedDuplicate: flags.includes("duplicate_content"),
    reasons: flags.filter(f => !skip.has(f)).map(f => ({ code: flagReasonCodes[f], text: reviewFlagTexts[f] })),
  };
}
const restorable = (item: IngestionItem, status: ReviewStatus) => status === "rejected" && item.effects.length === 0 && (!!item.candidate || !!item.raw_text);

/** A received item on /records/review: the server's reason, and the stored review flags that decide its priority. */
export function fromIngestionItem(item: IngestionItem, options: { title?: string; preview?: IngestionPreview | null } = {}): ReviewCandidate {
  const status = asReviewStatus(item.state), settled = isSettled(status), candidate = item.candidate;
  const flags = structural(item, settled, new Set(["no_candidate", "failed"]));
  const reasons: ReviewReason[] = [{ code: settled ? "settled" : status === "failed" ? "failed" : candidate ? "check" : "manual_input", text: item.reason }, ...flags.reasons];
  const related: ReviewRelated[] = [...item.effects.map(e => ({ id: e.id, relation: "applied" as const, label: "反映した記録", href: e.href })),
    ...item.links.map(l => ({ id: l.id, relation: "linked" as const, label: "照合した既存の記録", href: l.href }))];
  const base: ReviewCandidate = { id: item.id, origin: "ingestion", title: options.title ?? ingestionTitle(candidate), status, statusLabel: reviewStatusLabels.ingestion[status],
    provenance: item.connection_name, priority: "clear", reasons, evidence: [], rawText: item.raw_text || null,
    fields: candidate ? candidateFields(candidate, status === "applied" || status === "reconciled" ? "confirmed" : "estimated") : [], related, diff: null, conflict: flags.conflict,
    ambiguous: flags.ambiguous, unresolvedDuplicate: flags.unresolvedDuplicate, manualOnly: !candidate, hasCandidate: !!candidate, restorable: restorable(item, status) };
  return withPreview({ ...base, priority: reviewPriority(base) }, options.preview);
}

/** Diary warnings that ask for a value to be checked, as opposed to ones that only point at a related event. */
const confirmationWarnings = new Set<string>(diaryConfirmationWarningCodes);
/** A diary warning that makes the candidate one to compare and apply by hand. */
const manualWarnings = new Set<string>(diaryManualReviewWarningCodes);
/** On /capture the diary's own warnings and missing values say these flags in its words. */
const diarySaid = new Set<IngestionReviewFlag>(["diary_missing_fields", "diary_confirmation", "diary_manual_review", "no_candidate", "failed"]);

/** A diary candidate on /capture: its evidence spans, warnings, missing fields and related events of the same diary. */
export function fromDiaryCandidate(p: DiaryProvenance, item: IngestionItem, options: { title: string; kindLabel?: string; fieldNames?: Record<string, string>; related?: ReviewRelated[]; preview?: IngestionPreview | null }): ReviewCandidate {
  const status = asReviewStatus(item.state), settled = isSettled(status), candidate = item.candidate, names = options.fieldNames ?? {};
  const manualOnly = p.disposition === "manual_only" || !candidate, flags = structural(item, settled, diarySaid);
  const reasons: ReviewReason[] = [
    ...(manualOnly && !settled ? [{ code: "manual_input" as const, text: "日記から記録の候補を作れませんでした。手入力が必要です。" }] : []),
    ...(p.missing_fields.length && !settled ? [{ code: "missing_fields" as const, text: `不足：${p.missing_fields.map(f => names[f] ?? f).join("・")}` }] : []),
    ...p.warnings.map(w => ({ code: confirmationWarnings.has(w.code) || manualWarnings.has(w.code) ? "confirm_value" as const : "related" as const, text: w.detail })),
    ...flags.reasons,
  ];
  const fields = candidate ? candidateFields(candidate, status === "applied" || status === "reconciled" ? "confirmed" : "estimated") : [];
  // A required value the diary did not give is listed as unknown, never filled in.
  const fieldKeyAlias: Record<string, string> = { duration_minutes: "duration", local_date: "date" };
  const missing = p.missing_fields.filter(f => !fields.some(x => x.key === f || x.key === fieldKeyAlias[f])).map(f => field(`missing-${f}`, names[f] ?? f, null, "estimated"));
  const base: ReviewCandidate = { id: item.id, origin: "diary", title: options.title, status, statusLabel: reviewStatusLabels.diary[status], provenance: `${options.kindLabel ? `${options.kindLabel} · ` : ""}日記の版${p.diary_source_revision}`,
    priority: "clear", reasons, evidence: p.evidence_spans.map(s => ({ quote: s.quote, start: s.start, end: s.end })), rawText: null, fields: [...fields, ...missing],
    related: [...(options.related ?? []), ...item.effects.map(e => ({ id: e.id, relation: "applied" as const, label: "反映した記録", href: e.href }))], diff: null, conflict: flags.conflict,
    ambiguous: !settled && (flags.ambiguous || p.warnings.some(w => manualWarnings.has(w.code))), unresolvedDuplicate: flags.unresolvedDuplicate, manualOnly, hasCandidate: !!candidate, restorable: restorable(item, status) };
  return withPreview({ ...base, priority: reviewPriority(base) }, options.preview);
}
