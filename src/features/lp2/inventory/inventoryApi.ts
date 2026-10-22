import type { ImpactAction, InventoryImpact, InventoryMovementDto, InventoryObservationDto, InventoryProjection, InventoryReason, MovementKind, MovementPlacement, ObservationLevel, ObservationValue, PositionKind, StockPosition } from "@/contracts/lp2-inventory";
import type { CommandResult, RecordRef } from "../api";
import type { DiffRow } from "../drafts";
import { domains, formatDate, formatQuantity, hrefWith, isUuid, type Domain, type ViewState } from "../model";
import { currentStockText, levelLabels, purchaseHref, recordedChangeText, signedQuantityText } from "../resources/resourceApi";
import { inventoryFilterQuery, type ClassifiedFilter, type InventoryFilter } from "./filter";

// Read URLs, exact Command payloads and display text of the Stock workspace. Pure: no fetch, no DOM.
// Quantities read from the API are exact decimal strings and are only ever shown as text; a typed
// single input becomes a number only after it is proven to survive the conversion unchanged.
export type { InventoryDetailDto, InventoryImpact, InventoryItemDto, InventoryMovementDetail, InventoryMovementDto, InventoryObservationDetail, InventoryObservationDto, InventoryPage, InventoryProjection, MovementKind, ObservationLevel, ObservationValue, PositionKind, StockPosition } from "@/contracts/lp2-inventory";
export { movementKinds, observationLevels } from "@/contracts/lp2-inventory";
export { levelLabels };

/** Page size of every inventory read; the cursor reaches the rest. */
export const inventoryLimit = 100;

// ---------- Page URLs ----------
export const inventoryListHref = (state: ViewState, filter: InventoryFilter) => hrefWith("/manage/inventory", { ...state, status: "active" }, inventoryFilterQuery(filter));
/** A Product detail carrying the shown view and where its back link leads. */
export const inventoryHref = (productId: string, state: ViewState, returnTo: string) => hrefWith(`/manage/inventory/${productId}`, { ...state, status: "active" }, { return: returnTo });
export { purchaseHref };

// ---------- Query URLs ----------
/** GET /api/lp2/inventory: only the keys the Query accepts; a detail read (?id) never carries them. */
export function inventoryListUrl(filter: InventoryFilter, selected: readonly Domain[]): string {
  const params = new URLSearchParams({ tracking: filter.tracking });
  if (filter.q) params.set("q", filter.q);
  if (filter.kind) params.set("kind", filter.kind);
  if (selected.length) params.set("domains", domains.filter(domain => selected.includes(domain)).join(","));
  if (filter.classified) params.set("classified", filter.classified);
  params.set("limit", String(inventoryLimit));
  return `/api/lp2/inventory?${params}`;
}
export const inventoryDetailUrl = (id: string) => `/api/lp2/inventory?id=${encodeURIComponent(id)}`;
export const observationDetailUrl = (id: string) => `/api/lp2/inventory-observations?id=${encodeURIComponent(id)}`;

export type HistoryStatus = "all" | "active" | "cancelled";
export type DatedFilter = "" | "dated" | "undated";
export interface ObservationFilter { status: HistoryStatus; dated: DatedFilter; classified: ClassifiedFilter | "" }
export interface MovementFilter extends ObservationFilter { kind: MovementKind | ""; position: PositionKind | "" }
/** Histories include cancelled and undated facts unless the person narrows them. */
export const allObservations: ObservationFilter = { status: "all", dated: "", classified: "" };
export const allMovements: MovementFilter = { ...allObservations, kind: "", position: "" };
function historyParams(productId: string, filter: ObservationFilter) {
  const params = new URLSearchParams({ product_id: productId });
  if (filter.status !== "all") params.set("status", filter.status);
  if (filter.dated) params.set("undated", filter.dated === "undated" ? "true" : "false");
  if (filter.classified) params.set("classified", filter.classified);
  return params;
}
export function movementsUrl(productId: string, filter: MovementFilter): string {
  const params = historyParams(productId, filter);
  if (filter.kind) params.set("kind", filter.kind);
  if (filter.position) params.set("position", filter.position);
  params.set("limit", String(inventoryLimit));
  return `/api/lp2/inventory-movements?${params}`;
}
export function observationsUrl(productId: string, filter: ObservationFilter): string {
  const params = historyParams(productId, filter);
  params.set("limit", String(inventoryLimit));
  return `/api/lp2/inventory-observations?${params}`;
}
export const isFiltered = (filter: ObservationFilter | MovementFilter) => JSON.stringify(filter) !== JSON.stringify("kind" in filter ? allMovements : allObservations);

// ---------- Exact quantity input ----------
export const maximumQuantityText = "1000000000";
export type QuantityCheck = { ok: true; text: string } | { ok: false; error: string };
const halfWidth = (text: string) => text.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[．。]/g, ".");
/**
 * A typed amount as canonical decimal text, refused rather than rounded: digits with at most six
 * decimals, no sign or exponent, at most 1,000,000,000. zero is allowed only for a measured amount.
 */
export function checkQuantity(raw: string, allowZero: boolean): QuantityCheck {
  const value = halfWidth(raw.trim());
  if (!value) return { ok: false, error: "数量を入力してください。" };
  if (/^[+\-−]/.test(value)) return { ok: false, error: "符号は付けずに入力してください。増えたか減ったかは種類で決まります。" };
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return { ok: false, error: "数量は 3 や 0.5 のように数字で入力してください。" };
  const fraction = match[2] ?? "";
  if (fraction.length > 6) return { ok: false, error: "小数は6桁までです。丸めずに残すため、6桁以内で入力してください。" };
  const whole = match[1].replace(/^0+(?=\d)/, ""), shown = fraction.replace(/0+$/, "");
  const text = shown ? `${whole}.${shown}` : whole;
  if (whole.length > 10 || (whole.length === 10 && (whole > maximumQuantityText || (whole === maximumQuantityText && shown)))) return { ok: false, error: "1件の数量は10億までです。" };
  if (text === "0" && !allowZero) return { ok: false, error: "0より大きい数を入力してください。量が分からないときは「数量が分からない」を選んでください。" };
  if (String(Number(text)) !== text) return { ok: false, error: "この数量は正確に残せません。桁数を減らしてください。" };
  return { ok: true, text };
}

// ---------- Drafts ----------
export type DateMode = "known" | "unknown";
export type PositionChoice = "" | "before_first" | "after_observation" | "unresolved";
export interface MovementDraft {
  kind: MovementKind | ""; quantity: string; quantityUnknown: boolean;
  dateMode: DateMode; date: string; position: PositionChoice; anchorId: string; domains: Domain[];
}
export interface ObservationDraft { valueKind: "" | "exact" | "level" | "unknown"; quantity: string; level: ObservationLevel | ""; dateMode: DateMode; date: string; domains: Domain[] }
export const draftSignature = (draft: MovementDraft | ObservationDraft) => JSON.stringify(draft);
export const emptyMovementDraft = (today: string, productDomains: readonly Domain[]): MovementDraft => ({ kind: "", quantity: "", quantityUnknown: false, dateMode: "known", date: today, position: "", anchorId: "", domains: [...productDomains] });
export const emptyObservationDraft = (today: string, productDomains: readonly Domain[]): ObservationDraft => ({ valueKind: "", quantity: "", level: "", dateMode: "known", date: today, domains: [...productDomains] });
export function movementDraftOf(movement: InventoryMovementDto): MovementDraft {
  return {
    kind: movement.movement_kind, quantity: movement.quantity ?? "", quantityUnknown: movement.quantity === null,
    dateMode: movement.occurred_on ? "known" : "unknown", date: movement.occurred_on ?? "",
    position: movement.position.kind, anchorId: movement.position.observation_id ?? "", domains: [...movement.domains],
  };
}
export function observationDraftOf(observation: InventoryObservationDto): ObservationDraft {
  const value = observation.value;
  return {
    valueKind: value.kind, quantity: value.kind === "exact" ? value.quantity : "", level: value.kind === "level" ? value.level : "",
    dateMode: observation.observed_on ? "known" : "unknown", date: observation.observed_on ?? "", domains: [...observation.domains],
  };
}

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
export type MovementField = "kind" | "quantity" | "date" | "position" | "anchor";
export interface MovementContent { movement_kind: MovementKind; quantity: string | null; position: StockPosition; occurred_on: string | null; domains: Domain[] }
export type Checked<T, F extends string> = { ok: true; value: T } | { ok: false; errors: Partial<Record<F, string>> };
export function checkMovement(draft: MovementDraft): Checked<MovementContent, MovementField> {
  const errors: Partial<Record<MovementField, string>> = {};
  if (!draft.kind) errors.kind = "種類を選んでください。";
  let quantity: string | null = null;
  if (!draft.quantityUnknown) {
    const checked = checkQuantity(draft.quantity, false);
    if (checked.ok) quantity = checked.text; else errors.quantity = checked.error;
  }
  if (draft.dateMode === "known" && !isDate(draft.date)) errors.date = "日付を入力するか、「日付は分からない」を選んでください。";
  let position: StockPosition | null = null;
  if (draft.position === "before_first" || draft.position === "unresolved") position = { kind: draft.position };
  else if (draft.position === "after_observation") {
    if (isUuid(draft.anchorId)) position = { kind: "after_observation", observation_id: draft.anchorId };
    else errors.anchor = "どの残量確認の後かを選んでください。";
  } else errors.position = "残量確認との前後を選んでください。分からないときは「前後は分からない」を選べます。";
  if (Object.keys(errors).length || !draft.kind || !position) return { ok: false, errors };
  return { ok: true, value: { movement_kind: draft.kind, quantity, position, occurred_on: draft.dateMode === "known" ? draft.date : null, domains: sortDomains(draft.domains) } };
}
export type ObservationField = "valueKind" | "quantity" | "level" | "date";
export interface ObservationContent { value: ObservationValue; observed_on: string | null; domains: Domain[] }
export function checkObservation(draft: ObservationDraft): Checked<ObservationContent, ObservationField> {
  const errors: Partial<Record<ObservationField, string>> = {};
  let value: ObservationValue | null = null;
  if (draft.valueKind === "exact") {
    const checked = checkQuantity(draft.quantity, true);
    if (checked.ok) value = { kind: "exact", quantity: checked.text }; else errors.quantity = checked.error;
  } else if (draft.valueKind === "level") {
    if (draft.level) value = { kind: "level", level: draft.level }; else errors.level = "どのくらい残っているかを選んでください。";
  } else if (draft.valueKind === "unknown") value = { kind: "unknown" };
  else errors.valueKind = "残量の表し方を選んでください。";
  if (draft.dateMode === "known" && !isDate(draft.date)) errors.date = "確認した日を入力するか、「日付は記録しない」を選んでください。";
  if (Object.keys(errors).length || !value) return { ok: false, errors };
  return { ok: true, value: { value, observed_on: draft.dateMode === "known" ? draft.date : null, domains: sortDomains(draft.domains) } };
}
export const sortDomains = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));

// ---------- Impact Query ----------
export type ImpactProposal =
  | { action: "observation.record_current"; product_id: string; value: ObservationValue }
  | { action: "observation.correct"; observation_id: string; value: ObservationValue }
  | { action: "observation.cancel"; observation_id: string }
  | { action: "movement.cancel"; movement_id: string }
  | { action: "movement.replace"; movement_id: string; replacement: { movement_kind: MovementKind; quantity: string | null; position: StockPosition; proof_id: string | null } };
function valueParams(params: URLSearchParams, value: ObservationValue) {
  params.set("value_kind", value.kind);
  if (value.kind === "exact") params.set("quantity", value.quantity);
  if (value.kind === "level") params.set("level", value.level);
}
/** GET /api/lp2/inventory-impact with exactly the parameters of one action (no inventory. prefix). */
export function impactUrl(proposal: ImpactProposal): string {
  const params = new URLSearchParams({ action: proposal.action });
  switch (proposal.action) {
    case "observation.record_current": params.set("product_id", proposal.product_id); valueParams(params, proposal.value); break;
    case "observation.correct": params.set("observation_id", proposal.observation_id); valueParams(params, proposal.value); break;
    case "observation.cancel": params.set("observation_id", proposal.observation_id); break;
    case "movement.cancel": params.set("movement_id", proposal.movement_id); break;
    case "movement.replace": {
      const { replacement } = proposal;
      params.set("movement_id", proposal.movement_id);
      params.set("movement_kind", replacement.movement_kind);
      // A replacement without quantity proposes an explicitly unknown magnitude.
      if (replacement.quantity !== null) params.set("quantity", replacement.quantity);
      params.set("position", replacement.position.kind);
      if (replacement.position.kind === "after_observation") params.set("anchor_id", replacement.position.observation_id);
      if (replacement.proof_id) params.set("proof_id", replacement.proof_id);
      break;
    }
  }
  return `/api/lp2/inventory-impact?${params}`;
}

// ---------- Command payloads ----------
const strip = (ref: RecordRef): RecordRef => ({ type: ref.type, id: ref.id, revision: ref.revision });
/** Each record once, as read; the server compares the set. */
export const uniqueRefs = (refs: readonly RecordRef[]) => [...new Map(refs.map(ref => [ref.id, strip(ref)])).values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** The number of a checked canonical decimal; checkQuantity proved it converts unchanged. */
const amount = (text: string) => Number(text);
const numericValue = (value: ObservationValue) => value.kind === "exact" ? { kind: "exact" as const, quantity: amount(value.quantity) } : value;
const movementBody = (content: MovementContent) => ({
  movement_kind: content.movement_kind, quantity: content.quantity === null ? null : amount(content.quantity), position: content.position,
  occurred_on: content.occurred_on, domains: content.domains,
});
export interface ProductContent { name: string; unit: string; product_kind: "material" | "prepared"; tracking: "tracked" | "catalog_only"; domains: Domain[] }
export const productCreatePayload = (key: string, content: ProductContent) => ({ operation_key: key, ...content });
/** A standalone Product: kind and tracking intent are chosen explicitly, never defaulted; no money or stock fact. */
export interface ProductDraft { name: string; unit: string; kind: "" | ProductContent["product_kind"]; tracking: "" | ProductContent["tracking"]; domains: Domain[] }
export const emptyProductDraft: ProductDraft = { name: "", unit: "", kind: "", tracking: "", domains: [] };
export type ProductField = "name" | "unit" | "kind" | "tracking";
const plainText = (value: string, max: number) => { const trimmed = value.trim(); return trimmed.length >= 1 && trimmed.length <= max && !trimmed.includes("\0") ? trimmed : null; };
export function checkProduct(draft: ProductDraft): Checked<ProductContent, ProductField> {
  const errors: Partial<Record<ProductField, string>> = {};
  const name = plainText(draft.name, 500), unit = plainText(draft.unit, 100);
  if (!name) errors.name = draft.name.trim() ? "品名は500文字以内で入力してください。" : "品名を入力してください。";
  if (!unit) errors.unit = draft.unit.trim() ? "単位は100文字以内で入力してください。" : "個・本・g のように単位を入力してください。";
  if (!draft.kind) errors.kind = "どんな物かを選んでください。";
  if (!draft.tracking) errors.tracking = "在庫を管理するか、品目の登録だけにするかを選んでください。";
  if (!name || !unit || !draft.kind || !draft.tracking) return { ok: false, errors };
  return { ok: true, value: { name, unit, product_kind: draft.kind, tracking: draft.tracking, domains: sortDomains(draft.domains) } };
}
/** A new actual movement: the detail's exact refs plus the chosen anchor's ref. */
export const movementRecordPayload = (key: string, productId: string, refs: readonly RecordRef[], content: MovementContent) => ({
  operation_key: key, expected_revisions: uniqueRefs(refs), movements: [{ product_id: productId, ...movementBody(content) }],
});
/** The replacement keeps an existing return proof unchanged; the impact preview was asked with the same proof. */
export const movementReplacePayload = (key: string, movementId: string, impact: InventoryImpact, content: MovementContent, proofLineId: string | null) => ({
  operation_key: key, expected_revisions: uniqueRefs(impact.refs), movement_id: movementId,
  replacement: { ...movementBody(content), return_proof: proofLineId ? { purchase_line_id: proofLineId } : null }, impact_acknowledgement: impact.acknowledgement,
});
export const movementCancelPayload = (key: string, movementId: string, impact: InventoryImpact) => ({
  operation_key: key, expected_revisions: uniqueRefs(impact.refs), movement_id: movementId, impact_acknowledgement: impact.acknowledgement,
});
/** covers_all_recorded_actuals is only ever built from the person's explicit affirmation. */
export const observationRecordPayload = (key: string, productId: string, impact: InventoryImpact, content: ObservationContent, affirmed: true) => ({
  operation_key: key, expected_revisions: uniqueRefs(impact.refs), product_id: productId, covers_all_recorded_actuals: affirmed,
  value: numericValue(content.value), observed_on: content.observed_on, domains: content.domains, impact_acknowledgement: impact.acknowledgement,
});
export const observationCorrectPayload = (key: string, observationId: string, impact: InventoryImpact, content: ObservationContent) => ({
  operation_key: key, expected_revisions: uniqueRefs(impact.refs), observation_id: observationId,
  value: numericValue(content.value), observed_on: content.observed_on, domains: content.domains, impact_acknowledgement: impact.acknowledgement,
});
export const observationCancelPayload = (key: string, observationId: string, impact: InventoryImpact) => ({
  operation_key: key, expected_revisions: uniqueRefs(impact.refs), observation_id: observationId, impact_acknowledgement: impact.acknowledgement,
});
/** A well-formed id a Command answers with under key, else null. */
export function resultId(result: CommandResult, key: "product_id" | "movement_id" | "observation_id"): string | null {
  const value = (result as CommandResult & Record<string, unknown>)[key];
  return typeof value === "string" && isUuid(value) ? value : null;
}
/** The decision basis of a preview: the inventory state revision it was computed from. */
export const stateRevisionOf = (refs: readonly RecordRef[]) => refs.find(ref => ref.type === "inventory_state")?.revision ?? null;
/** Refusals that mean the stored facts moved on since the decision basis was read. */
export const staleCodes = new Set(["revision_conflict", "impact_changed", "inventory_conflict"]);

// ---------- Display ----------
export const movementKindLabels: Record<MovementKind, string> = { receive: "入庫", use: "使用", discard: "廃棄", return: "返品" };
export const movementKindHints: Record<MovementKind, string> = { receive: "買った・もらったなどで増えた", use: "使った・食べた", discard: "捨てた・傷んだ", return: "店などへ返した" };
export const valueKindLabels = { exact: "数で確認", level: "おおよその量", unknown: "量は分からない" } as const;
export const trackingLabels = { tracked: "在庫を管理中", catalog_only: "品目の登録のみ" } as const;
export const dateText = (date: string | null, missing = "日付不明") => date ? formatDate(date) : missing;
export function observationValueText(value: ObservationValue, unit: string): string {
  if (value.kind === "exact") return `${formatQuantity(value.quantity)}${unit}`;
  if (value.kind === "level") return `「${levelLabels[value.level]}」`;
  return "量は分からない";
}
/** Signed exact change of one movement, or its explicit unknown magnitude. */
export const movementAmountText = (movement: Pick<InventoryMovementDto, "quantity" | "signed_quantity">, unit: string) =>
  movement.signed_quantity === null ? "数量不明" : signedQuantityText(movement.signed_quantity, unit);
export function positionText(position: InventoryMovementDto["position"]): string {
  if (position.kind === "before_first") return "最初の残量確認より前";
  if (position.kind === "unresolved") return "残量確認との前後は分からない";
  const ended = position.observation_status && position.observation_status !== "active" ? "・取消済みの確認" : "";
  return `${position.observation_sequence ?? "?"}回目の残量確認の後（次の確認まで）${ended}`;
}
export const placementLabels: Record<MovementPlacement, string> = {
  covered: "今の基準の確認に含まれます", historical: "今の基準の確認より前の出来事", post_base: "今の基準の確認の後に数えます",
  unresolved: "確認との前後が未確定（今の量を計算できません）", no_observation: "残量確認がないため記録上の増減だけに数えます",
};
export const observationLabel = (observation: Pick<InventoryObservationDto, "sequence" | "value" | "observed_on" | "status">, unit: string) =>
  `${observation.sequence}回目の確認・${observationValueText(observation.value, unit)}・${dateText(observation.observed_on, "確認日なし")}${observation.status === "active" ? "" : "（取消済み）"}`;

const reasonTexts: Record<InventoryReason, string> = {
  no_observation: "まだ残量を確認していないため、最初にあった量が分かりません。",
  unknown_observation: "最後の残量確認で「量は分からない」と記録しています。",
  post_base_unknown_quantity: "最後の確認の後に、数量が分からない入出庫があります。",
  unresolved_placement: "残量確認との前後が分からない入出庫があります。前後が決まるまで今の量は計算できません。",
  post_base_change: "「おおよその量」で確認した後に入出庫があり、今も同じ量とは言えません。",
  absence_conflict: "「ない」と確認した後に、入庫なしで使用・廃棄の記録があります。記録か確認を見直してください。",
  negative_result: "確認した量からその後の記録を引くと0より少なくなり、記録が合いません。",
};
/** Why the current amount is not a plain number, one sentence per reason, in projection order. */
export const reasonSentences = (projection: InventoryProjection) => projection.reasons.map(reason => reasonTexts[reason]);
export { currentStockText, recordedChangeText };
/** The negative computed figure is evidence of a mismatch, never a stock amount. */
export const computedText = (projection: InventoryProjection, unit: string) =>
  projection.current.computed_quantity !== null ? `計算では${signedQuantityText(projection.current.computed_quantity, unit)}（在庫の数ではありません）` : null;
export function baseText(projection: InventoryProjection, unit: string): string {
  const base = projection.base;
  if (!base) return "残量の確認はまだありません";
  return `${base.sequence}回目の確認・${observationValueText(base.value, unit)}・${dateText(base.observed_on, "確認日なし")}`;
}
export function afterBaseText(projection: InventoryProjection, unit: string): string {
  const post = projection.post_base;
  if (!projection.base) return "—";
  if (post.count === 0) return "なし";
  const known = post.count > post.unknown_quantity_count ? `分かっている分 ${signedQuantityText(post.known_delta, unit)}` : "";
  const unknown = post.unknown_quantity_count > 0 ? `数量不明 ${post.unknown_quantity_count}件` : "";
  return `${post.count}件（${[known, unknown].filter(Boolean).join("・")}）`;
}
export const openingText = (projection: InventoryProjection) => projection.opening === "observed" ? "残量確認から分かります" : "分かりません（残量の確認がないため）";
export const lifetimeUnknownText = (projection: InventoryProjection) => projection.recorded.unknown_quantity_count > 0 ? `${projection.recorded.unknown_quantity_count}件（全期間・増減に含めていません）` : "なし";

/** The single most useful next step for the current state. */
export function nextStep(projection: InventoryProjection): { text: string; observe: boolean } {
  const status = projection.current.status;
  if (status === "not_observed") return { observe: true, text: "今ある量を数えて「今の残量を確認」で記録すると、ここから今の在庫が分かるようになります。" };
  if (projection.reasons.includes("unresolved_placement")) return { observe: true, text: "前後が分からない記録は、履歴から訂正して前後を選ぶか、今の残量を確認すると、そこから先を計算できます。" };
  if (status === "exact" || status === "level") return { observe: false, text: "使ったり買い足したりしたら「入出庫を記録」で残します。" };
  return { observe: true, text: "今の残量を確認すると、それを基準にここから先を計算します。" };
}

/** The before/after facts of an impact the person confirms; changed compares values, not wording. */
export function impactRows(impact: Pick<InventoryImpact, "before" | "after" | "changes">, unit: string): DiffRow[] {
  const { before, after } = impact;
  const row = (label: string, a: string, b: string): DiffRow => ({ label, before: a, after: b, changed: a !== b });
  const reasons = (projection: InventoryProjection) => projection.reasons.length ? reasonSentences(projection).join(" ") : "なし";
  return [
    { ...row("今の在庫", currentStockText(before, unit), currentStockText(after, unit)), changed: impact.changes.current },
    { ...row("計算の基準", baseText(before, unit), baseText(after, unit)), changed: impact.changes.base },
    row("基準の後の入出庫", afterBaseText(before, unit), afterBaseText(after, unit)),
    row("前後が分からない記録", `${before.unresolved_count}件`, `${after.unresolved_count}件`),
    row("今の量が分からない理由", reasons(before), reasons(after)),
    row("記録上の増減（全期間）", recordedChangeText(before, unit), recordedChangeText(after, unit)),
  ];
}
export const impactTitles: Record<ImpactAction, string> = {
  "observation.record_current": "残量確認の影響", "observation.correct": "確認の訂正の影響", "observation.cancel": "確認の取消の影響",
  "movement.replace": "入出庫の訂正の影響", "movement.cancel": "入出庫の取消の影響",
};
