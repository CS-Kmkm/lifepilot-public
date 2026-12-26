import { createHash } from "node:crypto";
import { z } from "zod";
import { movementKinds, positionKinds, type ImpactAction, type InventoryDetailDto, type InventoryImpact, type InventoryItemDto, type InventoryMovementDetail, type InventoryMovementDto, type InventoryObservationDetail, type InventoryObservationDto, type InventoryPage, type MovementKind, type ObservationLevel, type PositionKind, type StockPosition, type TrackingMode } from "../contracts/lp2-inventory";
import { planningDate } from "../contracts/lp2-planning";
import { planningQueryFingerprint } from "./contexts";
import { assertRevisable, confirmedDomains, domainList, replaceConfirmedDomains } from "./fields";
import { placementOf, project, publicValue, signed, type ProjectionMovement, type ProjectionObservation, type ScaledObservationValue } from "./inventory-projection";
import { anchorRows, bumpStates, checkedAnchor, checkedProof, confirmDomains, insertMovement, lineRefOf, movementQuantity, observationRefOf, observationValueInput, productDomains, productRefOf, projectionFacts, proofRows, scaledValue, stateRefOf, stateRows, stockPositionInput, stockTarget, type AnchorRow, type ObservationValueInput, type ProjectionFacts, type ProofRow, type StateRow } from "./inventory-store";
import { assertRevisions, canonical, compare, expectedRevisions, fail, operationKey, parse, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { decimalToScaled, quantityToScaled, scaledToDecimal } from "./quantities";
import { domains, type Domain, type Lp2Store, type RecordRef, type SqlConnection } from "./types";

const acknowledgement = z.string().regex(/^[0-9a-f]{32}$/);
const returnProof = z.object({ purchase_line_id: uuid }).strict();
/** A movement's own facts. Its sign comes from its kind; placement is always explicit; a return proof only belongs to a return. */
const movementContent = z.object({
  movement_kind: z.enum(movementKinds), quantity: movementQuantity.nullable(), position: stockPositionInput,
  occurred_on: planningDate.nullable().default(null), domains: domainList.optional(), return_proof: returnProof.nullable().default(null),
}).strict();
const proofBelongs = (value: { movement_kind: MovementKind; return_proof: unknown }) => value.return_proof === null || value.movement_kind === "return";
export const recordMovementsInput = z.object({ operation_key: operationKey, expected_revisions: expectedRevisions,
  movements: z.array(movementContent.safeExtend({ product_id: uuid }).refine(proofBelongs)).min(1).max(100) }).strict();
export const replaceMovementInput = z.object({ operation_key: operationKey, expected_revisions: expectedRevisions, movement_id: uuid, replacement: movementContent.refine(proofBelongs), impact_acknowledgement: acknowledgement }).strict();
export const cancelMovementInput = z.object({ operation_key: operationKey, expected_revisions: expectedRevisions, movement_id: uuid, impact_acknowledgement: acknowledgement }).strict();
/** The person affirms the measured stock is after every actual movement already recorded for this Product. */
export const recordObservationInput = z.object({ operation_key: operationKey, expected_revisions: expectedRevisions, product_id: uuid, covers_all_recorded_actuals: z.literal(true),
  value: observationValueInput, observed_on: planningDate.nullable().default(null), domains: domainList.optional(), impact_acknowledgement: acknowledgement }).strict();
/** Same ID, sequence and frontier; Domains are explicitly edited or preserved by the caller. */
export const correctObservationInput = z.object({ operation_key: operationKey, expected_revisions: expectedRevisions, observation_id: uuid,
  value: observationValueInput, observed_on: planningDate.nullable(), domains: domainList, impact_acknowledgement: acknowledgement }).strict();
export const cancelObservationInput = z.object({ operation_key: operationKey, expected_revisions: expectedRevisions, observation_id: uuid, impact_acknowledgement: acknowledgement }).strict();

const replacementProposal = z.object({ movement_kind: z.enum(movementKinds), quantity: movementQuantity.nullable(), position: stockPositionInput, return_proof_line_id: uuid.nullable() }).strict();
export const impactQueryInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("observation.record_current"), product_id: uuid, value: observationValueInput }).strict(),
  z.object({ action: z.literal("observation.correct"), observation_id: uuid, value: observationValueInput }).strict(),
  z.object({ action: z.literal("observation.cancel"), observation_id: uuid }).strict(),
  z.object({ action: z.literal("movement.cancel"), movement_id: uuid }).strict(),
  z.object({ action: z.literal("movement.replace"), movement_id: uuid, replacement: replacementProposal.refine(value => value.return_proof_line_id === null || value.movement_kind === "return") }).strict(),
]);
type Proposal = z.infer<typeof impactQueryInput>;

const limit = z.number().int().min(1).max(100).default(30);
const cursor = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/).optional();
const domainFilter = z.array(z.enum(domains)).min(1).max(7).transform(values => [...new Set(values)].sort()).optional();
export const inventoryListInput = z.object({ tracking: z.enum(["tracked", "catalog_only", "all"]).default("tracked"), q: z.string().trim().min(1).max(100).refine(v => !v.includes("\0")).optional(),
  kind: z.enum(["material", "prepared"]).optional(), domains: domainFilter, classified: z.enum(["classified", "unclassified"]).optional(), limit, cursor }).strict();
const historyFilters = { product_id: uuid, status: z.enum(["active", "cancelled", "all"]).default("all"), undated: z.boolean().optional(), classified: z.enum(["classified", "unclassified"]).optional(), limit, cursor };
export const movementListInput = z.object({ ...historyFilters, kind: z.enum(movementKinds).optional(), position: z.enum(positionKinds).optional() }).strict();
export const observationListInput = z.object(historyFilters).strict();

// Keyset cursors carry the exact visible sort values and are bound to owner and conditions.
const cursorPayload = z.object({ v: z.literal(1), f: z.string().regex(/^[0-9a-f]{32}$/), k: z.array(z.string().max(4000)).min(1).max(2) }).strict();
const encodeCursor = (fingerprint: string, values: string[]) => Buffer.from(JSON.stringify({ v: 1, f: fingerprint, k: values })).toString("base64url");
function decodeCursor(value: string | undefined, fingerprint: string, check: (values: string[]) => boolean): string[] | null {
  if (value === undefined) return null;
  let raw: unknown;
  try { const decoded = Buffer.from(value, "base64url"); if (decoded.toString("base64url") !== value) throw new Error("Noncanonical cursor"); raw = JSON.parse(decoded.toString("utf8")); }
  catch { return fail("invalid_cursor", "続きの位置を確認できません。条件を確認して最初から読み込み直してください。", 422); }
  const parsed = cursorPayload.safeParse(raw);
  if (!parsed.success || parsed.data.f !== fingerprint || !check(parsed.data.k)) return fail("invalid_cursor", "別の条件の続き位置は使えません。最初から読み込み直してください。", 422);
  return parsed.data.k;
}
const isUuid = (value: string | undefined) => value !== undefined && uuid.safeParse(value).success;
const isCount = (value: string | undefined) => value !== undefined && /^[1-9][0-9]{0,9}$/.test(value);
const uniqueRefs = (refs: RecordRef[]) => [...new Map(refs.map(ref => [ref.id, ref])).values()].sort((a, b) => compare(a.id, b.id));
const toScaled = (value: ObservationValueInput): ScaledObservationValue => value.kind === "exact" ? { kind: "exact", quantity: quantityToScaled(value.quantity)! } : value;
const scaledOrNull = (quantity: number | null) => quantity === null ? null : quantityToScaled(quantity)!;

interface MovementRow { household_consumption_id: string | null; food_owned: boolean; id: string; product_id: string; revision: number; status: string; movement_kind: MovementKind; purchase_line_id: string | null; coverage_revision: number }
interface ObservationRow { id: string; product_id: string; revision: number; status: string }
async function movementRow(tx: SqlConnection, owner: string, id: string): Promise<MovementRow> {
  const row = (await tx.query<MovementRow>("SELECT (SELECT c.id FROM lp2.household_consumptions c WHERE c.owner_id=m.owner_id AND c.movement_id=m.id) AS household_consumption_id,EXISTS(SELECT 1 FROM lp2.food_parts f WHERE f.owner_id=m.owner_id AND f.movement_id=m.id) AS food_owned,m.id,m.product_id,r.revision,r.status,m.movement_kind,m.purchase_line_id,m.coverage_revision FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND m.id=$2", [owner, id])).rows[0];
  if (!row) return fail("not_found", "在庫の記録が見つかりません。", 404);
  return { ...row, coverage_revision: Number(row.coverage_revision) };
}
async function observationRow(tx: SqlConnection, owner: string, id: string): Promise<ObservationRow> {
  const row = (await tx.query<ObservationRow>("SELECT o.id,o.product_id,r.revision,r.status FROM lp2.stock_observations o JOIN lp2.records r ON r.owner_id=o.owner_id AND r.id=o.id WHERE o.owner_id=$1 AND o.id=$2", [owner, id])).rows[0];
  if (!row) return fail("not_found", "残量確認が見つかりません。", 404);
  return row;
}
const movementRef = (row: { id: string; revision: number }): RecordRef => ({ type: "stock_movement", id: row.id, revision: row.revision });
/** An instance that is cancelled, superseded or owned by a Purchase cannot be changed by a generic movement Command. */
function changeableMovement(row: MovementRow, consumptionId?: string) {
  if (row.household_consumption_id && row.household_consumption_id !== consumptionId) fail("household_consumption_conflict", "家事の実消費は元の実消費の影響確認から取り消してください。");
  if (row.food_owned) fail("food_conflict", "食事が所有する在庫記録は食事の詳細から変更してください。");
  if (row.status !== "active") fail("inventory_conflict", "取消・訂正済みの在庫の記録は変更できません。");
  if (row.purchase_line_id !== null) fail("inventory_conflict", "購入の入庫は、その購入の訂正・取消で変更してください。");
}

interface ImpactPlan { product: StateRow; target: MovementRow | ObservationRow | null; anchor: AnchorRow | null; proof: ProofRow | null; impact: InventoryImpact }
/**
 * The single read-only decision of an impact: validates the proposal against the exact current facts and
 * projects before and after. The Query returns it; the Command recomputes it in its owner transaction.
 */
async function planImpact(tx: SqlConnection, owner: string, proposal: Proposal, consumptionId?: string): Promise<ImpactPlan> {
  let target: MovementRow | ObservationRow | null = null, targetRef: RecordRef | null = null, anchor: AnchorRow | null = null, proof: ProofRow | null = null, productId: string;
  if (proposal.action === "observation.record_current") productId = proposal.product_id;
  else if (proposal.action === "observation.correct" || proposal.action === "observation.cancel") {
    const observation = await observationRow(tx, owner, proposal.observation_id);
    if (observation.status !== "active") fail("inventory_conflict", "取消済みの残量確認は変更できません。");
    target = observation; targetRef = observationRefOf(observation); productId = observation.product_id;
  } else {
    const movement = await movementRow(tx, owner, proposal.movement_id);
    changeableMovement(movement, consumptionId);
    target = movement; targetRef = movementRef(movement); productId = movement.product_id;
  }
  const product = stockTarget(await stateRows(tx, owner, [productId]), productId);
  if (proposal.action === "movement.replace") {
    const movement = target as MovementRow, replacement = proposal.replacement;
    anchor = checkedAnchor(await anchorRows(tx, owner, replacement.position.kind === "after_observation" ? [replacement.position.observation_id] : []), replacement.position, productId);
    // The replacement inherits the covered event's cohort: it may not move the event after an observation that already covered it.
    if (anchor && anchor.introduction_revision >= movement.coverage_revision) fail("inventory_conflict", "この出来事は既に残量確認に含まれています。確認より後の出来事への変更は、照合ができるまで訂正できません。");
    proof = checkedProof(await proofRows(tx, owner, replacement.return_proof_line_id ? [replacement.return_proof_line_id] : []), replacement.return_proof_line_id, productId);
  }
  const facts: ProjectionFacts = (await projectionFacts(tx, owner, [productId])).get(productId)!;
  const before = project(facts.observations, facts.movements);
  let observations: ProjectionObservation[] = facts.observations, movements: ProjectionMovement[] = facts.movements;
  if (proposal.action === "observation.record_current") {
    // The new observation's frontier is the current state revision: every active movement is inside it.
    observations = [...observations, { id: null, sequence: product.observation_rows + 1, active: true, covered_through_revision: product.state_revision!, value: toScaled(proposal.value), observed_on: null }];
  } else if (proposal.action === "observation.correct") observations = observations.map(row => row.id === target!.id ? { ...row, value: toScaled(proposal.value) } : row);
  else if (proposal.action === "observation.cancel") observations = observations.filter(row => row.id !== target!.id);
  else if (proposal.action === "movement.cancel") movements = facts.movements.filter(row => row.id !== target!.id);
  else movements = facts.movements.map(row => row.id === target!.id ? { kind: proposal.replacement.movement_kind, quantity: scaledOrNull(proposal.replacement.quantity), position_kind: proposal.replacement.position.kind, anchor_sequence: anchor?.sequence ?? null, coverage_revision: (target as MovementRow).coverage_revision } : row);
  const after = project(observations, movements);
  const refs = uniqueRefs([productRefOf(product), stateRefOf(product), ...(targetRef ? [targetRef] : []), ...(anchor ? [observationRefOf(anchor)] : []), ...(proof ? [lineRefOf(proof)] : [])]);
  const digest = createHash("sha256").update(canonical({ action: proposal.action, product_id: productId, refs, before, after })).digest("hex").slice(0, 32);
  const changes = { base: canonical(before.base) !== canonical(after.base), current: canonical(before.current) !== canonical(after.current), unresolved_count: after.unresolved_count - before.unresolved_count, post_base_count: after.post_base.count - before.post_base.count };
  return { product, target, anchor, proof, impact: { action: proposal.action as ImpactAction, product_id: productId, refs, before, after, changes, acknowledgement: digest } };
}
/** Internal narrow ownership route: the caller cannot select or bypass another source's movement. */
export async function householdConsumptionCancellationPlan(tx: SqlConnection, owner: string, consumptionId: string) {
  const c = (await tx.query<{ movement_id: string }>("SELECT movement_id FROM lp2.household_consumptions WHERE owner_id=$1 AND id=$2", [owner, consumptionId])).rows[0];
  if (!c) fail("not_found", "家事の実消費が見つかりません。", 404);
  return planImpact(tx, owner, { action: "movement.cancel", movement_id: c.movement_id }, consumptionId);
}
/** Exact refs first, then the acknowledged consequence recomputed under the same state revision. */
function checkPlan(plan: ImpactPlan, expected: RecordRef[], acknowledged: string) {
  assertRevisions(plan.impact.refs, expected);
  if (plan.impact.acknowledgement !== acknowledged) fail("impact_changed", "在庫への影響が確認した内容と異なります。影響を確認し直してください。");
}

interface ScopeRow {
  id: string; name: string; unit: string; product_kind: "material" | "prepared"; product_revision: number; product_status: string; product_domains: Domain[];
  state_id: string; tracking: TrackingMode; state_revision: number; domains: Domain[]; observation_count: number; active_observation_count: number;
}
const active = (alias: string) => `JOIN lp2.records ${alias}_r ON ${alias}_r.owner_id=${alias}.owner_id AND ${alias}_r.id=${alias}.id AND ${alias}_r.status='active'`;
/** History stays readable for any Product that has an inventory state, whatever its current status. */
async function historyProduct(tx: SqlConnection, owner: string, productId: string) {
  if (!(await stateRows(tx, owner, [productId])).get(productId)?.state_id) fail("not_found", "在庫の対象の品目が見つかりません。", 404);
}
/**
 * Every inventory state with its Product and Domain eligibility: confirmed Product Domains plus confirmed Domains of
 * active purchase lines, movements and observations. Cancelled facts alone never make a Product eligible.
 * The array inside the lateral join makes the planner look the Domains up record by record. As `record_id IN (those
 * records)`, or as a plain join, a planner without statistics (a database just filled or restored) tried every
 * assignment of the owner for every Product and ran past the 30 s limit (#266).
 */
const inventoryScope = `WITH scope AS (SELECT p.id,p.name,p.unit,p.product_kind,pr.revision AS product_revision,pr.status AS product_status,${confirmedDomains("p")} AS product_domains,
 s.id AS state_id,s.tracking,sr.revision AS state_revision,
 ARRAY(SELECT DISTINCT u.domain FROM (SELECT p.id AS record_id
  UNION ALL SELECT l.id FROM lp2.purchase_lines l ${active("l")} WHERE l.owner_id=p.owner_id AND l.product_id=p.id
  UNION ALL SELECT m.id FROM lp2.stock_movements m ${active("m")} WHERE m.owner_id=p.owner_id AND m.product_id=p.id
  UNION ALL SELECT o.id FROM lp2.stock_observations o ${active("o")} WHERE o.owner_id=p.owner_id AND o.product_id=p.id) f
  CROSS JOIN LATERAL unnest(ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=p.owner_id AND d.record_id=f.record_id AND d.confirmed)) AS u(domain) ORDER BY 1) AS domains,
 (SELECT count(*) FROM lp2.stock_observations o WHERE o.owner_id=p.owner_id AND o.product_id=p.id)::int AS observation_count,
 (SELECT count(*) FROM lp2.stock_observations o ${active("o")} WHERE o.owner_id=p.owner_id AND o.product_id=p.id)::int AS active_observation_count
 FROM lp2.inventory_states s JOIN lp2.records sr ON sr.owner_id=s.owner_id AND sr.id=s.id
 JOIN lp2.products p ON p.owner_id=s.owner_id AND p.id=s.product_id JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id WHERE s.owner_id=$1)`;
export interface InventoryScopeOptions { tracking: TrackingMode | "all"; q?: string | null; kind?: "material" | "prepared" | null; domains?: Domain[] | null; classified?: "classified" | "unclassified" | null; productId?: string | null; limit: number; after?: string[] | null }
function itemDto(row: ScopeRow, facts: ProjectionFacts): InventoryItemDto {
  return {
    product: { id: row.id, name: row.name, unit: row.unit, product_kind: row.product_kind, status: row.product_status, domains: row.product_domains, ref: { type: "product", id: row.id, revision: row.product_revision } },
    state: { id: row.state_id, product_id: row.id, tracking: row.tracking, revision: row.state_revision, ref: { type: "inventory_state", id: row.state_id, revision: row.state_revision } },
    domains: row.domains, projection: project(facts.observations, facts.movements),
    observation_count: Number(row.observation_count), active_observation_count: Number(row.active_observation_count),
  };
}
/**
 * One complete page of inventory items in a constant number of set reads (count, page, observations, movements),
 * whatever the page size. Order is the Product name in byte order, then id; the total covers every match.
 */
export async function inventoryPage(tx: SqlConnection, owner: string, options: InventoryScopeOptions): Promise<{ items: InventoryItemDto[]; total: number; has_more: boolean; last: string[] | null }> {
  const values: unknown[] = [owner, options.tracking, options.q ?? null, options.kind ?? null, options.domains ?? null, options.productId ?? null, options.classified ?? null];
  const where = "($2='all' OR tracking=$2) AND ($3::text IS NULL OR strpos(lower(name),lower($3::text))>0) AND ($4::text IS NULL OR product_kind=$4::text) AND ($5::text[] IS NULL OR domains && $5::text[]) AND ($6::uuid IS NULL OR id=$6::uuid) AND ($7::text IS NULL OR ($7::text='classified')=(cardinality(domains)>0))";
  const total = Number((await tx.query<{ n: string | number }>(`${inventoryScope} SELECT count(*) AS n FROM scope WHERE ${where}`, values)).rows[0].n);
  const after = options.after ?? null;
  const rows = (await tx.query<ScopeRow>(`${inventoryScope} SELECT * FROM scope WHERE ${where} AND ($8::text IS NULL OR name COLLATE "C">$8::text COLLATE "C" OR (name COLLATE "C"=$8::text COLLATE "C" AND id>$9::uuid)) ORDER BY name COLLATE "C",id LIMIT $10`,
    [...values, after?.[0] ?? null, after?.[1] ?? null, options.limit + 1])).rows;
  const page = rows.slice(0, options.limit), facts = await projectionFacts(tx, owner, page.map(row => row.id));
  const last = page.at(-1);
  return { items: page.map(row => itemDto(row, facts.get(row.id)!)), total, has_more: rows.length > options.limit, last: last ? [last.name, last.id] : null };
}

interface MovementHistoryRow {
  id: string; type: "stock_movement"; product_id: string; status: string; certainty: string; source_item_id: string | null; revision: number;
  movement_kind: MovementKind; quantity: string | null; position_kind: PositionKind; anchor_observation_id: string | null; anchor_sequence: number | null; anchor_status: string | null;
  introduction_revision: number; coverage_revision: number; supersedes_id: string | null; superseded_by_id: string | null;
  purchase_line_id: string | null; receipt_purchase_id: string | null; receipt_status: string | null; receipt_title: string | null; receipt_purchased_on: string | null;
  return_proof_line_id: string | null; proof_purchase_id: string | null; proof_status: string | null; proof_title: string | null; proof_purchased_on: string | null;
  occurred_on: string | null; domains: Domain[];
}
const movementHistory = `h AS (SELECT m.id,'stock_movement' AS type,m.product_id,r.status,r.certainty,r.source_item_id,r.revision,m.movement_kind,m.quantity::text AS quantity,
 m.position_kind,m.anchor_observation_id,a.sequence AS anchor_sequence,ar.status AS anchor_status,m.introduction_revision,m.coverage_revision,m.supersedes_id,
 (SELECT n.id FROM lp2.stock_movements n WHERE n.owner_id=m.owner_id AND n.supersedes_id=m.id) AS superseded_by_id,
 m.purchase_line_id,rl.purchase_id AS receipt_purchase_id,rlr.status AS receipt_status,rp.title AS receipt_title,to_char(rp.purchased_on,'YYYY-MM-DD') AS receipt_purchased_on,
 m.return_proof_line_id,pl.purchase_id AS proof_purchase_id,plr.status AS proof_status,pp.title AS proof_title,to_char(pp.purchased_on,'YYYY-MM-DD') AS proof_purchased_on,
 to_char(m.occurred_on,'YYYY-MM-DD') AS occurred_on,${confirmedDomains("m")} AS domains
 FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id
 LEFT JOIN lp2.stock_observations a ON a.owner_id=m.owner_id AND a.id=m.anchor_observation_id LEFT JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 LEFT JOIN lp2.purchase_lines rl ON rl.owner_id=m.owner_id AND rl.id=m.purchase_line_id LEFT JOIN lp2.records rlr ON rlr.owner_id=rl.owner_id AND rlr.id=rl.id
 LEFT JOIN lp2.purchases rp ON rp.owner_id=rl.owner_id AND rp.id=rl.purchase_id
 LEFT JOIN lp2.purchase_lines pl ON pl.owner_id=m.owner_id AND pl.id=m.return_proof_line_id LEFT JOIN lp2.records plr ON plr.owner_id=pl.owner_id AND plr.id=pl.id
 LEFT JOIN lp2.purchases pp ON pp.owner_id=pl.owner_id AND pp.id=pl.purchase_id
 WHERE m.owner_id=$1 AND m.product_id=$2)`;
type Frontier = { sequence: number; covered_through_revision: number } | null;
function movementDto(row: MovementHistoryRow, base: Frontier): InventoryMovementDto {
  const quantity = row.quantity === null ? null : decimalToScaled(row.quantity);
  const projected: ProjectionMovement = { kind: row.movement_kind, quantity, position_kind: row.position_kind, anchor_sequence: row.anchor_sequence === null ? null : Number(row.anchor_sequence), coverage_revision: Number(row.coverage_revision) };
  return {
    id: row.id, type: "stock_movement", product_id: row.product_id, status: row.status, certainty: row.certainty, source_item_id: row.source_item_id, revision: row.revision, ref: movementRef(row),
    movement_kind: row.movement_kind, quantity: quantity === null ? null : scaledToDecimal(quantity), signed_quantity: quantity === null ? null : scaledToDecimal(signed(row.movement_kind, quantity)),
    position: { kind: row.position_kind, observation_id: row.anchor_observation_id, observation_sequence: projected.anchor_sequence, observation_status: row.anchor_status },
    introduction_revision: Number(row.introduction_revision), coverage_revision: projected.coverage_revision, supersedes_id: row.supersedes_id, superseded_by_id: row.superseded_by_id,
    receipt: row.purchase_line_id ? { purchase_line_id: row.purchase_line_id, purchase_id: row.receipt_purchase_id!, status: row.receipt_status!, title: row.receipt_title!, purchased_on: row.receipt_purchased_on } : null,
    return_proof: row.return_proof_line_id ? { purchase_line_id: row.return_proof_line_id, purchase_id: row.proof_purchase_id!, status: row.proof_status!, title: row.proof_title!, purchased_on: row.proof_purchased_on } : null,
    occurred_on: row.occurred_on, domains: row.domains, placement: row.status === "active" ? placementOf(projected, base) : null,
  };
}
interface ObservationHistoryRow { id: string; type: "stock_observation"; product_id: string; status: string; certainty: string; source_item_id: string | null; revision: number; sequence: number; value_kind: "exact" | "level" | "unknown"; quantity: string | null; level: ObservationLevel | null; observed_on: string | null; introduction_revision: number; covered_through_revision: number; domains: Domain[] }
const observationHistory = `h AS (SELECT o.id,'stock_observation' AS type,o.product_id,r.status,r.certainty,r.source_item_id,r.revision,o.sequence,o.value_kind,o.quantity::text AS quantity,o.level,
 to_char(o.observed_on,'YYYY-MM-DD') AS observed_on,o.introduction_revision,o.covered_through_revision,${confirmedDomains("o")} AS domains
 FROM lp2.stock_observations o JOIN lp2.records r ON r.owner_id=o.owner_id AND r.id=o.id WHERE o.owner_id=$1 AND o.product_id=$2)`;
const observationDto = (row: ObservationHistoryRow, base: Frontier): InventoryObservationDto => ({
  id: row.id, type: "stock_observation", product_id: row.product_id, status: row.status, certainty: row.certainty, source_item_id: row.source_item_id, revision: row.revision, ref: observationRefOf(row),
  sequence: Number(row.sequence), value: publicValue(scaledValue(row)), observed_on: row.observed_on, introduction_revision: Number(row.introduction_revision),
  covered_through_revision: Number(row.covered_through_revision), domains: row.domains, is_base: base !== null && base.sequence === Number(row.sequence),
});
async function baseFrontier(tx: SqlConnection, owner: string, productId: string): Promise<Frontier> {
  const row = (await tx.query<{ sequence: number; covered_through_revision: number }>(`SELECT o.sequence,o.covered_through_revision FROM lp2.stock_observations o ${active("o")} WHERE o.owner_id=$1 AND o.product_id=$2 ORDER BY o.sequence DESC LIMIT 1`, [owner, productId])).rows[0];
  return row ? { sequence: Number(row.sequence), covered_through_revision: Number(row.covered_through_revision) } : null;
}
/** History filters shared by movements and observations ($1 owner, $2 Product); returns the WHERE text over h. */
function historyWhere(values: unknown[], input: { status: string; undated?: boolean; classified?: string }, extra: [string, unknown][] = []) {
  const where = ["true"], add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace("?", `$${values.length}`)); };
  if (input.status !== "all") add("h.status=?::text", input.status);
  if (input.undated !== undefined) where.push(input.undated ? "h.observed_or_occurred IS NULL" : "h.observed_or_occurred IS NOT NULL");
  if (input.classified) where.push(input.classified === "classified" ? "cardinality(h.domains)>0" : "cardinality(h.domains)=0");
  for (const [sql, value] of extra) add(sql, value);
  return where;
}

export class Lp2InventoryService {
  constructor(private readonly store: Lp2Store) {}

  /** One or more actual movements; several for one Product share its single post-bump revision. */
  async recordMovements(owner: string, raw: unknown) {
    const input = parse(recordMovementsInput, raw);
    return runCommand(this.store, owner, requestLabels["inventory.movement.record"], input, async tx => {
      const rows = await stateRows(tx, owner, input.movements.map(m => m.product_id));
      const targets = input.movements.map(m => stockTarget(rows, m.product_id));
      const anchors = await anchorRows(tx, owner, input.movements.flatMap(m => m.position.kind === "after_observation" ? [m.position.observation_id] : []));
      const proofs = await proofRows(tx, owner, input.movements.flatMap(m => m.return_proof ? [m.return_proof.purchase_line_id] : []));
      const decision: RecordRef[] = [];
      input.movements.forEach((m, index) => {
        const anchor = checkedAnchor(anchors, m.position, m.product_id), proof = checkedProof(proofs, m.return_proof?.purchase_line_id ?? null, m.product_id);
        decision.push(productRefOf(targets[index]), stateRefOf(targets[index]), ...(anchor ? [observationRefOf(anchor)] : []), ...(proof ? [lineRefOf(proof)] : []));
      });
      // Every original basis is validated before the first write; an insufficient recorded balance is never a refusal.
      assertRevisions(uniqueRefs(decision), input.expected_revisions);
      const defaults = await productDomains(tx, owner, input.movements.filter(m => !m.domains).map(m => m.product_id));
      const revisions = await bumpStates(tx, owner, targets);
      const ids: string[] = [];
      for (const m of input.movements) {
        const introduction = revisions.get(m.product_id)!;
        ids.push(await insertMovement(tx, owner, { product_id: m.product_id, kind: m.movement_kind, quantity: m.quantity, position: m.position as StockPosition, introduction_revision: introduction, coverage_revision: introduction,
          return_proof_line_id: m.return_proof?.purchase_line_id ?? null, occurred_on: m.occurred_on, domains: m.domains ?? defaults.get(m.product_id) ?? [] }));
      }
      const states = [...new Map(targets.map(row => [row.product_id, row])).values()];
      return { movement_ids: ids, refs: uniqueRefs([...ids.map(id => ({ type: "stock_movement", id, revision: 1 })), ...states.map(productRefOf), ...states.map(row => ({ ...stateRefOf(row), revision: revisions.get(row.product_id)! }))]) };
    });
  }
  /** Atomic cancel-and-replace: same Product, typed supersedes link, inherited coverage cohort, explicit new placement. */
  async replaceMovement(owner: string, raw: unknown) {
    const input = parse(replaceMovementInput, raw);
    return runCommand(this.store, owner, requestLabels["inventory.movement.replace"], input, async tx => {
      const replacement = input.replacement;
      const plan = await planImpact(tx, owner, { action: "movement.replace", movement_id: input.movement_id, replacement: { movement_kind: replacement.movement_kind, quantity: replacement.quantity, position: replacement.position as StockPosition, return_proof_line_id: replacement.return_proof?.purchase_line_id ?? null } });
      checkPlan(plan, input.expected_revisions, input.impact_acknowledgement);
      const old = plan.target as MovementRow; assertRevisable(old.revision);
      const defaults = replacement.domains ? null : await productDomains(tx, owner, [old.product_id]);
      const introduction = (await bumpStates(tx, owner, [plan.product])).get(old.product_id)!;
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, old.id]);
      const id = await insertMovement(tx, owner, { product_id: old.product_id, kind: replacement.movement_kind, quantity: replacement.quantity, position: replacement.position as StockPosition, introduction_revision: introduction,
        coverage_revision: old.coverage_revision, supersedes_id: old.id, return_proof_line_id: replacement.return_proof?.purchase_line_id ?? null, occurred_on: replacement.occurred_on, domains: replacement.domains ?? defaults?.get(old.product_id) ?? [] });
      return { movement_id: id, replaced_movement_id: old.id, impact: plan.impact,
        refs: uniqueRefs([{ type: "stock_movement", id, revision: 1 }, { ...movementRef(old), revision: old.revision + 1 }, productRefOf(plan.product), { ...stateRefOf(plan.product), revision: introduction }]) };
    });
  }
  async cancelMovement(owner: string, raw: unknown) {
    const input = parse(cancelMovementInput, raw);
    return runCommand(this.store, owner, requestLabels["inventory.movement.cancel"], input, async tx => {
      const plan = await planImpact(tx, owner, { action: "movement.cancel", movement_id: input.movement_id });
      checkPlan(plan, input.expected_revisions, input.impact_acknowledgement);
      const old = plan.target as MovementRow; assertRevisable(old.revision);
      const revision = (await bumpStates(tx, owner, [plan.product])).get(old.product_id)!;
      // A covered movement's cancellation never rewrites the observation that measured it.
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, old.id]);
      return { movement_id: old.id, impact: plan.impact, refs: uniqueRefs([{ ...movementRef(old), revision: old.revision + 1 }, productRefOf(plan.product), { ...stateRefOf(plan.product), revision }]) };
    });
  }
  /** A current snapshot appended at the end of the Product's logical sequence; its frontier is the pre-command state revision. */
  async recordCurrentObservation(owner: string, raw: unknown) {
    const input = parse(recordObservationInput, raw);
    return runCommand(this.store, owner, requestLabels["inventory.observation.record_current"], input, async tx => {
      const plan = await planImpact(tx, owner, { action: "observation.record_current", product_id: input.product_id, value: input.value });
      checkPlan(plan, input.expected_revisions, input.impact_acknowledgement);
      const product = plan.product, defaults = input.domains ? null : await productDomains(tx, owner, [product.product_id]);
      const introduction = (await bumpStates(tx, owner, [product])).get(product.product_id)!;
      const id = await registerRecord(tx, owner, "stock_observation"), value = input.value;
      await tx.query("INSERT INTO lp2.stock_observations(owner_id,id,product_id,sequence,introduction_revision,covered_through_revision,value_kind,quantity,level,observed_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [owner, id, product.product_id, product.observation_rows + 1, introduction, introduction - 1, value.kind, value.kind === "exact" ? value.quantity : null, value.kind === "level" ? value.level : null, input.observed_on]);
      await confirmDomains(tx, owner, id, input.domains ?? defaults?.get(product.product_id) ?? []);
      return { observation_id: id, impact: plan.impact, refs: uniqueRefs([{ type: "stock_observation", id, revision: 1 }, productRefOf(product), { ...stateRefOf(product), revision: introduction }]) };
    });
  }
  /** Value and date under the same ID, sequence and frontier; it never absorbs movements entered since the original. */
  async correctObservation(owner: string, raw: unknown) {
    const input = parse(correctObservationInput, raw);
    return runCommand(this.store, owner, requestLabels["inventory.observation.correct"], input, async tx => {
      const plan = await planImpact(tx, owner, { action: "observation.correct", observation_id: input.observation_id, value: input.value });
      checkPlan(plan, input.expected_revisions, input.impact_acknowledgement);
      const observation = plan.target as ObservationRow, value = input.value; assertRevisable(observation.revision);
      const revision = (await bumpStates(tx, owner, [plan.product])).get(observation.product_id)!;
      await tx.query("UPDATE lp2.stock_observations SET value_kind=$3,quantity=$4,level=$5,observed_on=$6 WHERE owner_id=$1 AND id=$2", [owner, observation.id, value.kind, value.kind === "exact" ? value.quantity : null, value.kind === "level" ? value.level : null, input.observed_on]);
      await replaceConfirmedDomains(tx, owner, observation.id, input.domains);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, observation.id]);
      return { observation_id: observation.id, impact: plan.impact, refs: uniqueRefs([{ ...observationRefOf(observation), revision: observation.revision + 1 }, productRefOf(plan.product), { ...stateRefOf(plan.product), revision }]) };
    });
  }
  /** The ID, sequence, frontier and every historical reference stay; dependent movements are never reassigned. */
  async cancelObservation(owner: string, raw: unknown) {
    const input = parse(cancelObservationInput, raw);
    return runCommand(this.store, owner, requestLabels["inventory.observation.cancel"], input, async tx => {
      const plan = await planImpact(tx, owner, { action: "observation.cancel", observation_id: input.observation_id });
      checkPlan(plan, input.expected_revisions, input.impact_acknowledgement);
      const observation = plan.target as ObservationRow; assertRevisable(observation.revision);
      const revision = (await bumpStates(tx, owner, [plan.product])).get(observation.product_id)!;
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, observation.id]);
      return { observation_id: observation.id, impact: plan.impact, refs: uniqueRefs([{ ...observationRefOf(observation), revision: observation.revision + 1 }, productRefOf(plan.product), { ...stateRefOf(plan.product), revision }]) };
    });
  }

  /** Read-only impact preview: never journals, never mutates. */
  async previewImpact(owner: string, raw: unknown): Promise<InventoryImpact> {
    const proposal = parse(impactQueryInput, raw);
    return this.store.read(owner, async tx => (await planImpact(tx, owner, proposal)).impact);
  }
  async listInventory(owner: string, raw: unknown): Promise<InventoryPage<InventoryItemDto>> {
    const { cursor: token, limit: size, ...conditions } = parse(inventoryListInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "inventory", tracking: conditions.tracking, q: conditions.q ?? null, kind: conditions.kind ?? null, domains: conditions.domains ?? null, classified: conditions.classified ?? null });
    const after = decodeCursor(token, fingerprint, values => values.length === 2 && isUuid(values[1]));
    return this.store.read(owner, async tx => {
      const page = await inventoryPage(tx, owner, { ...conditions, limit: size, after });
      return { items: page.items, total_count: page.total, has_more: page.has_more, next_cursor: page.has_more ? encodeCursor(fingerprint, page.last!) : null };
    });
  }
  /** Detail of any consumable Product's state, catalog-only included, with the refs a new movement or observation sends. */
  async getInventory(owner: string, rawId: unknown): Promise<InventoryDetailDto> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const page = await inventoryPage(tx, owner, { tracking: "all", productId: id, limit: 1 });
      const item = page.items[0];
      if (!item) return fail("not_found", "在庫の対象の品目が見つかりません。", 404);
      const counts = (await tx.query<{ total: string | number; active: string | number; receipts: string | number }>(`SELECT count(*) AS total,count(*) FILTER (WHERE r.status='active') AS active,count(*) FILTER (WHERE r.status='active' AND m.purchase_line_id IS NOT NULL) AS receipts
        FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND m.product_id=$2`, [owner, id])).rows[0];
      return { ...item, movement_count: Number(counts.total), active_movement_count: Number(counts.active), active_receipt_count: Number(counts.receipts), refs: uniqueRefs([item.product.ref, item.state.ref]) };
    });
  }
  async listMovements(owner: string, raw: unknown): Promise<InventoryPage<InventoryMovementDto>> {
    const { cursor: token, limit: size, ...conditions } = parse(movementListInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "inventory_movements", ...conditions, undated: conditions.undated ?? null, classified: conditions.classified ?? null, kind: conditions.kind ?? null, position: conditions.position ?? null });
    const after = decodeCursor(token, fingerprint, values => values.length === 2 && isCount(values[0]) && isUuid(values[1]));
    return this.store.read(owner, async tx => {
      await historyProduct(tx, owner, conditions.product_id);
      const base = await baseFrontier(tx, owner, conditions.product_id);
      const values: unknown[] = [owner, conditions.product_id];
      const where = historyWhere(values, conditions, [...(conditions.kind ? [["h.movement_kind=?::text", conditions.kind] as [string, unknown]] : []), ...(conditions.position ? [["h.position_kind=?::text", conditions.position] as [string, unknown]] : [])]);
      const scope = `WITH ${movementHistory}, d AS (SELECT h.*,h.occurred_on AS observed_or_occurred FROM h) SELECT %s FROM d h WHERE ${where.join(" AND ")}`;
      const total = Number((await tx.query<{ n: string | number }>(scope.replace("%s", "count(*) AS n"), values)).rows[0].n);
      if (after) { values.push(Number(after[0]), after[1]); where.push(`(h.introduction_revision<$${values.length - 1}::int OR (h.introduction_revision=$${values.length - 1}::int AND h.id<$${values.length}::uuid))`); }
      values.push(size + 1);
      const rows = (await tx.query<MovementHistoryRow>(`WITH ${movementHistory}, d AS (SELECT h.*,h.occurred_on AS observed_or_occurred FROM h) SELECT * FROM d h WHERE ${where.join(" AND ")} ORDER BY h.introduction_revision DESC,h.id DESC LIMIT $${values.length}`, values)).rows;
      const page = rows.slice(0, size), last = page.at(-1);
      return { items: page.map(row => movementDto(row, base)), total_count: total, has_more: rows.length > size, next_cursor: rows.length > size && last ? encodeCursor(fingerprint, [String(last.introduction_revision), last.id]) : null };
    });
  }
  async getMovement(owner: string, rawId: unknown): Promise<InventoryMovementDetail> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const target = await movementRow(tx, owner, id);
      const product = (await stateRows(tx, owner, [target.product_id])).get(target.product_id)!;
      const row = (await tx.query<MovementHistoryRow>(`WITH ${movementHistory} SELECT * FROM h WHERE h.id=$3`, [owner, target.product_id, id])).rows[0];
      return { movement: movementDto(row, await baseFrontier(tx, owner, target.product_id)), refs: uniqueRefs([movementRef(target), productRefOf(product), stateRefOf(product)]) };
    });
  }
  async listObservations(owner: string, raw: unknown): Promise<InventoryPage<InventoryObservationDto>> {
    const { cursor: token, limit: size, ...conditions } = parse(observationListInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "inventory_observations", ...conditions, undated: conditions.undated ?? null, classified: conditions.classified ?? null });
    const after = decodeCursor(token, fingerprint, values => values.length === 1 && isCount(values[0]));
    return this.store.read(owner, async tx => {
      await historyProduct(tx, owner, conditions.product_id);
      const base = await baseFrontier(tx, owner, conditions.product_id);
      const values: unknown[] = [owner, conditions.product_id], where = historyWhere(values, conditions);
      const from = `WITH ${observationHistory}, d AS (SELECT h.*,h.observed_on AS observed_or_occurred FROM h)`;
      const total = Number((await tx.query<{ n: string | number }>(`${from} SELECT count(*) AS n FROM d h WHERE ${where.join(" AND ")}`, values)).rows[0].n);
      if (after) { values.push(Number(after[0])); where.push(`h.sequence<$${values.length}::int`); }
      values.push(size + 1);
      const rows = (await tx.query<ObservationHistoryRow>(`${from} SELECT * FROM d h WHERE ${where.join(" AND ")} ORDER BY h.sequence DESC LIMIT $${values.length}`, values)).rows;
      const page = rows.slice(0, size), last = page.at(-1);
      return { items: page.map(row => observationDto(row, base)), total_count: total, has_more: rows.length > size, next_cursor: rows.length > size && last ? encodeCursor(fingerprint, [String(last.sequence)]) : null };
    });
  }
  async getObservation(owner: string, rawId: unknown): Promise<InventoryObservationDetail> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const target = await observationRow(tx, owner, id);
      const product = (await stateRows(tx, owner, [target.product_id])).get(target.product_id)!;
      const row = (await tx.query<ObservationHistoryRow>(`WITH ${observationHistory} SELECT * FROM h WHERE h.id=$3`, [owner, target.product_id, id])).rows[0];
      return { observation: observationDto(row, await baseFrontier(tx, owner, target.product_id)), refs: uniqueRefs([observationRefOf(target), productRefOf(product), stateRefOf(product)]) };
    });
  }
}

const impactParameters: Record<string, readonly string[]> = {
  "observation.record_current": ["product_id", "value_kind", "quantity", "level"], "observation.correct": ["observation_id", "value_kind", "quantity", "level"],
  "observation.cancel": ["observation_id"], "movement.cancel": ["movement_id"], "movement.replace": ["movement_id", "movement_kind", "quantity", "position", "anchor_id", "proof_id"],
};
/**
 * Flat HTTP parameters of the impact Query mapped onto its strict proposal shape. A parameter that does not
 * belong to the action, or to the chosen value or position kind, stays in the shape so the strict schema refuses it.
 * A replacement without quantity proposes an explicitly unknown magnitude.
 */
export function impactProposalFromQuery(query: Record<string, unknown>): unknown {
  const action = typeof query.action === "string" ? query.action : "", allowed = impactParameters[action];
  if (!allowed || Object.keys(query).some(key => key !== "action" && !allowed.includes(key))) return fail("invalid_input", "影響を確認する条件を確認してください。", 422);
  const { value_kind, quantity, level, movement_kind, position, anchor_id, proof_id, product_id, observation_id, movement_id } = query;
  const number = (text: unknown) => typeof text === "string" && /^\d{1,10}(\.\d{1,6})?$/.test(text) ? Number(text) : text;
  const present = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
  const target = present({ product_id, observation_id, movement_id });
  if (action === "movement.replace") return { action, ...target, replacement: { movement_kind, quantity: quantity === undefined ? null : number(quantity), position: present({ kind: position, observation_id: anchor_id }), return_proof_line_id: proof_id ?? null } };
  if (action === "observation.record_current" || action === "observation.correct") return { action, ...target, value: present({ kind: value_kind, quantity: number(quantity), level }) };
  return { action, ...target };
}
