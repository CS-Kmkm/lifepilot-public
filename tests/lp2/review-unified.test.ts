import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { IngestionCandidate, IngestionItem, IngestionPreview } from "@/contracts/lp2-ingestion";
import type { DiaryProvenance } from "@/contracts/lp2-diary-ingestion";
import {
  applyHold, batchPreviewVerdict, canBatchConfirm, candidateFields, formatReviewValue, fromDiaryCandidate, fromIngestionItem, partitionForBatch, reviewActions,
  reviewGuidance, sortCandidatesForReview, type ReviewCandidate,
} from "@/features/lp2/ingestion/ReviewCandidateModel";
import { CandidateReviewCard } from "@/features/lp2/ingestion/CandidateReviewCard";
import { CandidateBatchBar } from "@/features/lp2/ingestion/CandidateBatchBar";

// #231 B09: one review model and one card for /records/review (received items) and /capture (diary candidates). The model is
// pure; the card and the batch bar are rendered on the server (the first paint's HTML) so their structure is checked here.
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const noop = () => {};

const purchase = (title: string, lines: { name: string; quantity: number | null; amount: number }[]) =>
  ({ kind: "purchase", content: { title, purchased_on: "2187-05-01", lines: lines.map(l => ({ ...l, unit: "個", product_kind: "material", domains: [], stock_effect: "none" })) } }) as IngestionCandidate;
const activity = (title: string) => ({ kind: "activity", content: { title, activity_kind: "generic", time: { kind: "unknown", local_date: "2187-05-01" }, domains: [] } }) as IngestionCandidate;
const item = (id: string, patch: Partial<IngestionItem> = {}): IngestionItem => ({
  id, connection_id: "c", connection_name: "合成の取得元", method: "synthetic", state: "needs_review", external_id: null, source_revision: null, content_hash: "h",
  raw_text: `原文 ${id}`, observed_on: null, received_at: "2187-05-01T00:00:00.000Z", candidate: purchase(`購入 ${id}`, [{ name: "米", quantity: 1, amount: 500 }]),
  interpretation_revision: 1, reason: "内容を確認してください。", effects: [], ref: { type: "source_item", id, revision: 1 }, review: { priority: "clear", flags: [] }, rule_application: null, links: [], link_decisions: [], link_history: [], ...patch,
});
const preview = (of: IngestionItem, patch: Partial<IngestionPreview> = {}): IngestionPreview => ({
  item: of, candidate: of.candidate!, refs: [], similar: [], effects: ["購入・明細・支出を一緒に追加（日付 2187-05-01）"], conflict: false, digest: "a".repeat(64),
  versions: [], linkable: false, version_selection_required: false, latest_version_id: of.id, ...patch,
});
const provenance = (id: string, patch: Partial<DiaryProvenance> = {}): DiaryProvenance => ({
  source_item_id: id, diary_source_id: "d", diary_source_revision: 2, job_id: "j", event_fingerprint: id, event_classification: "activity", disposition: "candidate", reason: null,
  missing_fields: [], evidence_spans: [{ start: 11, end: 16, quote: "散歩をした" }], warnings: [], related_fingerprints: [], source_item_state: "needs_review", ...patch,
});
const ids = (list: readonly ReviewCandidate[]) => list.map(c => c.id);

describe("unknown is never 0", () => {
  it("formats a missing value as 不明 and keeps a real 0 as 0", () => {
    expect(formatReviewValue({ value: null })).toBe("不明");
    expect(formatReviewValue({ value: "" })).toBe("不明");
    expect(formatReviewValue({ value: 0, unit: "円" })).toBe("0円");
    expect(formatReviewValue({ value: 0 })).toBe("0");
  });
  it("marks a missing quantity unknown and a 0 amount estimated, confirmed only once applied", () => {
    const fields = candidateFields(purchase("買い物", [{ name: "見慣れない品", quantity: null, amount: 0 }]), "estimated");
    expect(fields.find(f => f.key === "line-0-quantity")).toMatchObject({ value: null, certainty: "unknown" });
    expect(fields.find(f => f.key === "line-0-amount")).toMatchObject({ value: 0, certainty: "estimated" });
    expect(fromIngestionItem(item("w")).fields.every(f => f.certainty !== "confirmed")).toBe(true);
    expect(fromIngestionItem(item("a", { state: "applied" })).fields.filter(f => f.value !== null).every(f => f.certainty === "confirmed")).toBe(true);
  });
});

describe("review priority and batch eligibility", () => {
  const clearNew = fromIngestionItem(item("clear-new"));
  const settled = fromIngestionItem(item("settled", { state: "applied", reason: "本人確認で反映" }));
  const manual = fromIngestionItem(item("manual", { candidate: null }));
  const version = fromIngestionItem(item("version", { reason: "同じ識別子の訂正版です。比較してください。", review: { priority: "ambiguous", flags: ["changed_version"] } }));
  const conflictItem = item("conflict");
  const conflict = fromIngestionItem(conflictItem, { preview: preview(conflictItem, { conflict: true }) });
  const clearOld = fromIngestionItem(item("clear-old"));
  const duplicate = fromIngestionItem(item("duplicate", { reason: "同じ内容の取得があります。", review: { priority: "ambiguous", flags: ["duplicate_content"] } }));
  const failed = fromIngestionItem(item("failed", { state: "failed", reason: "解釈に失敗しました。" }));
  const list = [clearNew, settled, manual, version, conflict, clearOld, duplicate, failed];

  it("sorts conflict, ambiguous and needs-review items above clear ones, settled last, keeping the screen's order inside a group", () => {
    expect(conflict.priority).toBe("conflict");
    expect([version.priority, duplicate.priority]).toEqual(["ambiguous", "ambiguous"]);
    expect([manual.priority, failed.priority]).toEqual(["needs_review", "needs_review"]);
    expect([clearNew.priority, clearOld.priority, settled.priority]).toEqual(["clear", "clear", "settled"]);
    expect(ids(sortCandidatesForReview(list))).toEqual(["conflict", "version", "duplicate", "manual", "failed", "clear-new", "clear-old", "settled"]);
    // The input is not reordered in place.
    expect(ids(list)[0]).toBe("clear-new");
  });
  it("lets only clear waiting candidates join a batch: conflicts, ambiguity, duplicates and manual input are decided one by one", () => {
    expect(canBatchConfirm(clearNew)).toBe(true);
    for (const c of [conflict, version, duplicate, manual, failed, settled]) expect(canBatchConfirm(c), c.id).toBe(false);
    // Not yet previewed (conflict unknown) is still clear: the batch previews it and holds it back if the server finds one.
    expect(clearNew.conflict).toBeNull();
    const { clear, individual } = partitionForBatch(list);
    expect(ids(clear)).toEqual(["clear-new", "clear-old"]);
    expect(ids(individual).sort()).toEqual(["conflict", "duplicate", "failed", "manual", "version"]);
  });
  it("moves a candidate the batch held back to the top and out of the batch", () => {
    const held = applyHold(clearOld, batchPreviewVerdict(preview(conflictItem, { conflict: true })) ?? undefined);
    expect(held).toMatchObject({ priority: "conflict", conflict: true });
    expect(held.reasons.at(-1)).toEqual({ code: "conflict", text: "不足情報や過去の反映との衝突があります" });
    expect(canBatchConfirm(held)).toBe(false);
    expect(ids(sortCandidatesForReview([clearNew, held]))).toEqual(["clear-old", "clear-new"]);
    const similar = applyHold(clearOld, batchPreviewVerdict(preview(conflictItem, { similar: [{ id: "s", title: "前の購入", amount: "500", href: "/purchases/s" }] })) ?? undefined);
    expect(similar).toMatchObject({ priority: "ambiguous", unresolvedDuplicate: true });
    expect(applyHold(clearOld, batchPreviewVerdict(preview(conflictItem, { version_selection_required: true })) ?? undefined)).toMatchObject({ priority: "ambiguous", ambiguous: true });
    // An unreadable preview asks for a look but does not invent a conflict; a settled candidate is never changed.
    const unreadable = applyHold(clearOld, { code: "unreadable", text: "差分を確認できませんでした。" });
    expect(unreadable).toMatchObject({ priority: "needs_review", conflict: null });
    expect(applyHold(settled, { code: "conflict", text: "x" })).toBe(settled);
    expect(batchPreviewVerdict(preview(conflictItem))).toBeNull();
  });
  it("offers the actions each state allows: undo for applied, retry for failed, nothing to apply once rejected", () => {
    expect(reviewActions(clearNew)).toEqual(["open", "confirm", "edit", "reject"]);
    expect(reviewActions(manual)).toEqual(["open", "edit", "reject"]);
    expect(reviewActions(settled)).toEqual(["open", "undo"]);
    expect(reviewActions(failed)).toEqual(["open", "retry", "reject"]);
    expect(reviewActions({ ...fromIngestionItem(item("r", { state: "rejected" })), restorable: false })).toEqual(["open"]);
  });
  it("reads conflict and ambiguity from the stored review flags, never from the reason text", () => {
    // The first version of a corrected item has a plain reason, yet the server refuses it: it is a conflict, never batchable.
    const superseded = fromIngestionItem(item("v1", { reason: "反映前に内容を確認してください。", review: { priority: "conflict", flags: ["superseded_version", "changed_version"] } }));
    expect(superseded).toMatchObject({ priority: "conflict", conflict: true, ambiguous: true });
    expect(superseded.reasons.map(r => r.code)).toEqual(["check", "conflict", "version"]);
    expect(canBatchConfirm(superseded)).toBe(false);
    // A retried changed version keeps its flags although its reason no longer says so.
    const retried = fromIngestionItem(item("v2", { reason: "再処理の内容を確認してください", review: { priority: "ambiguous", flags: ["changed_version"] } }));
    expect(retried).toMatchObject({ priority: "ambiguous", ambiguous: true });
    // A payment with no expense or account chosen yet is a conflict before any preview.
    const payment = fromIngestionItem(item("pay", { candidate: { kind: "payment", amount: 500, paid_on: null, transaction_id: null, account_id: null }, review: { priority: "conflict", flags: ["missing_match"] } }));
    expect(payment).toMatchObject({ priority: "conflict", conflict: true });
    expect(payment.reasons.at(-1)?.text).toBe("購入の支出と口座がまだ選ばれていません。");
    // A diary value to check, seen on /records/review: needs review, not batchable.
    const taxExcluded = fromIngestionItem(item("tax", { review: { priority: "needs_review", flags: ["diary_confirmation"] } }));
    expect(taxExcluded.priority).toBe("needs_review");
    expect(canBatchConfirm(taxExcluded)).toBe(false);
    // The reason text alone never makes an item ambiguous.
    expect(fromIngestionItem(item("text", { reason: "同じ識別子の訂正版です。" })).priority).toBe("clear");
    // Once settled, the flags no longer matter.
    expect(fromIngestionItem(item("done", { state: "rejected", review: { priority: "settled", flags: ["superseded_version"] } })).reasons.map(r => r.code)).toEqual(["settled"]);
  });
  it("offers 再処理 for a withdrawn item that applied nothing, and not once its facts were undone", () => {
    const withdrawn = fromIngestionItem(item("w", { state: "rejected" }));
    expect(withdrawn.restorable).toBe(true);
    expect(reviewActions(withdrawn)).toEqual(["open", "retry"]);
    const undone = fromIngestionItem(item("u", { state: "rejected", effects: [{ id: "e", type: "purchase", revision: 2, status: "cancelled", applied_revision: 1, href: null }] }));
    expect(reviewActions(undone)).toEqual(["open"]);
    expect(fromIngestionItem(item("erased", { state: "rejected", raw_text: "", candidate: null })).restorable).toBe(false);
  });
  it("reads a preview's diff, similar records and versions into the candidate", () => {
    const of = item("p");
    const c = fromIngestionItem(of, { preview: preview(of, { similar: [{ id: "s", title: "前の購入", amount: "500", href: "/purchases/s" }], versions: [{ id: "v", source_revision: "1", candidate: null, state: "applied", effects: [], links: [] }] }) });
    expect(c.diff).toEqual(["購入・明細・支出を一緒に追加（日付 2187-05-01）"]);
    expect(c.related).toEqual(expect.arrayContaining([
      { id: "s", relation: "similar", label: "前の購入 500円", href: "/purchases/s" },
      { id: "v", relation: "version", label: "別の取得版（1）", href: "/records/review?source=v" },
    ]));
    expect(c).toMatchObject({ priority: "ambiguous", unresolvedDuplicate: true, conflict: false });
  });
});

describe("diary candidates in the same model", () => {
  it("keeps the diary's evidence, lists a missing value as unknown and uses the diary's state words", () => {
    const c = fromDiaryCandidate(provenance("d1", { missing_fields: ["duration_minutes", "time"] }), item("d1", { candidate: activity("散歩") }), { title: "活動「散歩」", kindLabel: "活動", fieldNames: { time: "時刻", duration_minutes: "時間" } });
    expect(c).toMatchObject({ origin: "diary", provenance: "活動 · 日記の版2", evidence: [{ quote: "散歩をした", start: 11, end: 16 }], priority: "needs_review" });
    expect(c.fields.find(f => f.key === "missing-time")).toMatchObject({ label: "時刻", value: null, certainty: "unknown" });
    expect(c.fields.find(f => f.key === "duration")).toMatchObject({ value: null, certainty: "unknown" });
    expect(c.reasons[0]).toEqual({ code: "missing_fields", text: "不足：時間・時刻" });
    // A diary item that misses a value is decided by hand: it never joins a batch.
    expect(canBatchConfirm(c)).toBe(false);
    expect(fromDiaryCandidate(provenance("x"), item("x", { state: "rejected" }), { title: "t" }).statusLabel).toBe("除外・取消済み");
    expect(fromIngestionItem(item("x", { state: "rejected" })).statusLabel).toBe("中止・取消済み");
  });
  it("makes a manual-only event and a health revision ones to decide by hand", () => {
    const manual = fromDiaryCandidate(provenance("m", { event_classification: "stock_change", disposition: "manual_only", evidence_spans: [] }), item("m", { candidate: null }), { title: "在庫の増減" });
    expect(manual).toMatchObject({ manualOnly: true, priority: "needs_review" });
    expect(manual.reasons[0].code).toBe("manual_input");
    expect(canBatchConfirm(manual)).toBe(false);
    const health = fromDiaryCandidate(provenance("h", { warnings: [{ code: "health_revision_requires_review", detail: "以前の版の計測と比べてください。" }] }), item("h", { candidate: activity("計測") }), { title: "計測" });
    expect(health).toMatchObject({ ambiguous: true, priority: "ambiguous" });
    expect(canBatchConfirm(health)).toBe(false);
  });
  it("never batches a diary value to check, and reads the server's structural flags for a diary item too", () => {
    const tax = fromDiaryCandidate(provenance("t", { event_classification: "purchase", warnings: [{ code: "tax_excluded_amount", detail: "税抜の金額です。支払った総額は確認してください。" }] }),
      item("t", { review: { priority: "needs_review", flags: ["diary_confirmation"] } }), { title: "購入" });
    expect(tax).toMatchObject({ priority: "needs_review" });
    expect(tax.reasons).toEqual([{ code: "confirm_value", text: "税抜の金額です。支払った総額は確認してください。" }]);
    expect(canBatchConfirm(tax)).toBe(false);
    const { clear, individual } = partitionForBatch([tax, fromDiaryCandidate(provenance("ok"), item("ok", { candidate: activity("散歩") }), { title: "散歩" })]);
    expect([ids(clear), ids(individual)]).toEqual([["ok"], ["t"]]);
    // A diary payment with no expense or account chosen: a conflict on /capture as on /records/review.
    const pay = fromDiaryCandidate(provenance("p", { event_classification: "payment" }), item("p", { candidate: { kind: "payment", amount: 290, paid_on: null, transaction_id: null, account_id: null }, review: { priority: "conflict", flags: ["missing_match"] } }), { title: "支払" });
    expect(pay).toMatchObject({ priority: "conflict", conflict: true });
    expect(canBatchConfirm(pay)).toBe(false);
  });
});

describe("CandidateReviewCard", () => {
  const all = { open: { onAction: noop }, confirm: { onAction: noop }, edit: { onAction: noop }, reject: { onAction: noop }, undo: { onAction: noop }, retry: { onAction: noop } };
  it("shows a diary quote inline and the received raw text one press away (no nested disclosure)", () => {
    const diary = html(createElement(CandidateReviewCard, { candidate: fromDiaryCandidate(provenance("d"), item("d", { candidate: activity("散歩") }), { title: "活動「散歩」" }), testIdPrefix: "diary", headingLevel: 4 }));
    expect(diary).toMatch(/<blockquote data-testid="diary-evidence"[^>]*>「散歩をした」<\/blockquote>/);
    expect(diary).toContain('<h4 id="');
    const received = html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("r", { raw_text: "合成レシート: 米 500円" })) }));
    expect(received).toMatch(/data-testid="review-evidence" data-open="false"/);
    expect(received).toMatch(/<button[^>]*aria-expanded="false"[^>]*>原文（根拠）を表示<\/button>/);
    expect(received).not.toContain("<summary");
    expect(received).not.toContain("合成レシート");
  });
  it("shows the previewed diff inline, one step from the correction that asked for it", () => {
    const of = item("p");
    const markup = html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(of, { preview: preview(of) }) }));
    expect(markup).toMatch(/data-testid="review-diff"[^>]*><h4>反映される内容<\/h4><ul><li>購入・明細・支出を一緒に追加（日付 2187-05-01）<\/li><\/ul>/);
  });
  it("says confirmed, estimated and unknown in words, and never renders unknown as 0", () => {
    const waiting = html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("u", { candidate: purchase("買い物", [{ name: "見慣れない品", quantity: null, amount: 0 }]) })) }));
    expect(waiting).toMatch(/data-field="line-0-quantity" data-certainty="unknown">.*?<span data-value="unknown">不明<\/span>.*?不明<\/span><\/span><\/dd>/);
    expect(waiting).toMatch(/data-field="line-0-amount" data-certainty="estimated">.*?<span data-value="0">0円<\/span>.*?推定・未確認/);
    expect(waiting).not.toMatch(/data-field="line-0-quantity"[^]*?data-value="0"[^]*?data-field="line-0-amount"/);
    const applied = html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("a", { state: "applied", reason: "本人確認で反映" })) }));
    expect(applied).toMatch(/data-certainty="confirmed">.*?確定/);
  });
  it("marks status and priority with words, explains a conflict and decides it one by one", () => {
    const of = item("c");
    const markup = html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(of, { preview: preview(of, { conflict: true }) }), actions: all }));
    expect(markup).toContain('data-priority="conflict"');
    expect(markup).toContain("lp2-panel-attention");
    expect(markup).toMatch(/<span data-testid="review-candidate-state">確認待ち<\/span>/);
    expect(markup).toContain("問題あり：</span><span>衝突あり</span>");
    expect(markup).toContain('data-testid="review-guidance"');
    expect(markup).toContain(reviewGuidance.conflict);
    // Fixed guidance is part of the card, not a live region: a list of conflicts never mounts several alerts.
    expect(markup).not.toMatch(/role="(alert|status)"/);
    expect(markup).toMatch(/data-tone="warning" data-testid="review-guidance"><span class="lp2-notification-mark" aria-hidden="true">!<\/span>/);
    expect(markup).toContain('data-batchable="false"');
    expect(markup).not.toContain("review-candidate-check");
  });
  it("shows only the actions the state allows: undo once applied, retry when failed", () => {
    const actions = (markup: string) => [...markup.matchAll(/data-action="(\w+)"/g)].map(m => m[1]);
    expect(actions(html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("w")), actions: all })))).toEqual(["open", "confirm", "edit", "reject"]);
    expect(actions(html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("a", { state: "applied" })), actions: all })))).toEqual(["open", "undo"]);
    expect(actions(html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("f", { state: "failed" })), actions: all })))).toEqual(["open", "retry", "reject"]);
    // Only the screen's handlers appear, with its own labels and hooks.
    const diary = html(createElement(CandidateReviewCard, { candidate: fromIngestionItem(item("w")), testIdPrefix: "diary", actions: { edit: { label: "確認・修正", testId: "diary-preview-item", onAction: noop } } }));
    expect(actions(diary)).toEqual(["edit"]);
    expect(diary).toMatch(/<button data-testid="diary-preview-item" data-action="edit" type="button" class="lp2-button">確認・修正<\/button>/);
  });
  it("offers a batch checkbox only when the screen allows it, never pre-checked, and keeps a screen's own hook names", () => {
    const candidate = fromDiaryCandidate(provenance("d", { warnings: [{ code: "time_not_recorded", detail: "時刻が書かれていません。" }] }), item("d", { candidate: activity("散歩") }), { title: "活動「散歩」" });
    const markup = html(createElement(CandidateReviewCard, { candidate, testIdPrefix: "diary", testIds: { reasons: "diary-warnings" }, selection: { checked: false, onChange: noop }, attributes: { "data-classification": "activity" } },
      createElement("p", { "data-testid": "screen-step" }, "画面の確認手順")));
    expect(markup).toContain('data-testid="diary-candidate"');
    expect(markup).toContain('data-classification="activity"');
    expect(markup).toContain('data-batchable="true"');
    expect(markup).toMatch(/<input type="checkbox" data-testid="diary-candidate-check"\/>/);
    expect(markup).toMatch(/<ul data-testid="diary-warnings"><li data-code="confirm_value">時刻が書かれていません。<\/li><\/ul>/);
    expect(markup).toContain('<p data-testid="screen-step">画面の確認手順</p>');
  });
});

describe("CandidateBatchBar", () => {
  it("shows the batchable count beside those decided one by one, and applies nothing until the person selects", () => {
    const markup = html(createElement(CandidateBatchBar, { testIdPrefix: "diary", clearCount: 2, individualCount: 3, selectedCount: 0, onConfirm: noop, onSelectAll: noop, onClearSelection: noop }));
    expect(markup).toMatch(/data-testid="diary-batch-counts" data-clear="2" data-individual="3"/);
    expect(markup).toContain("まとめて反映できる 2件");
    expect(markup).toContain("1件ずつ確認 3件");
    expect(markup).toContain("自動では反映しません。");
    // Unavailable controls stay focusable (aria-disabled, never native disabled) and on the page.
    expect(markup).toMatch(/<button data-testid="diary-batch-apply" aria-disabled="true" type="button" class="lp2-button lp2-primary">選んだ候補をまとめて反映（0件）<\/button>/);
    expect(markup).toMatch(/<button data-testid="diary-batch-select-all" type="button" class="lp2-button">/);
    expect(markup).toMatch(/<button data-testid="diary-batch-clear" aria-disabled="true" type="button"/);
    expect(markup).not.toMatch(/ disabled=""/);
    expect(markup).not.toContain("diary-batch-partial");
  });
  it("keeps the pressed control in place: select-all once everything is selected, and apply while the batch runs", () => {
    const markup = html(createElement(CandidateBatchBar, { testIdPrefix: "review", clearCount: 2, individualCount: 0, selectedCount: 2, onConfirm: noop, onSelectAll: noop, onClearSelection: noop, busy: true, partial: true }));
    expect(markup).toMatch(/<button data-testid="review-batch-select-all" aria-disabled="true" type="button"/);
    const apply = markup.match(/<button data-testid="review-batch-apply"[^>]*>.*?<\/button>/)?.[0] ?? "";
    expect(apply).toContain('aria-busy="true"');
    expect(apply).toContain('aria-disabled="true"');
    expect(apply).toContain('class="lp2-spinner"');
    expect(markup).not.toMatch(/ disabled=""/);
    // The counts say they cover the loaded candidates only.
    expect(markup).toContain('data-testid="review-batch-partial"');
    // The status line is always there, so its text is announced when it changes.
    expect(markup).toMatch(/<p role="status" class="lp2-visually-hidden"><\/p>/);
  });
  it("lists what the last batch held back for its own review", () => {
    const markup = html(createElement(CandidateBatchBar, { testIdPrefix: "review", clearCount: 0, individualCount: 1, selectedCount: 1, onConfirm: noop, onSelectAll: noop, held: ["支払 500円：不足情報や過去の反映との衝突があります。「内容を確認」で1件ずつ確認してください。"] }));
    expect(markup).not.toContain("review-batch-select-all");
    expect(markup).toMatch(/<button data-testid="review-batch-apply" type="button" class="lp2-button lp2-primary">選んだ候補をまとめて反映（1件）<\/button>/);
    expect(markup).toMatch(/data-testid="review-batch-blocked"><p>次の候補はまとめて反映しませんでした。<\/p><ul><li>支払 500円：不足情報/);
  });
});
