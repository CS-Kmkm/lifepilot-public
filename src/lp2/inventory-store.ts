import { z } from "zod";
import type { MovementKind, PositionKind, StockPosition, TrackingMode } from "../contracts/lp2-inventory";
import { observationLevels } from "../contracts/lp2-inventory";
import type { ProductKind } from "../contracts/lp2-products";
import { assertRevisable } from "./fields";
import type { ProjectionMovement, ProjectionObservation } from "./inventory-projection";
import { fail, registerRecord, uuid } from "./kernel";
import { decimalToScaled, quantityToScaled } from "./quantities";
import type { Domain, RecordRef, SqlConnection } from "./types";

// Owner-transaction helpers shared by the Purchase and inventory writers and readers. Every read is a
// set read over the supplied keys; nothing here infers a date, a placement or a quantity.

/** One positive public magnitude within the single-input bound, or explicit null. */
export const movementQuantity = z.number().finite().positive().refine(value => quantityToScaled(value) !== null);
/** A measured amount: zero is a real measurement only when entered as exact 0. */
export const observedQuantity = z.number().finite().min(0).refine(value => quantityToScaled(value) !== null);
export const stockPositionInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("before_first") }).strict(),
  z.object({ kind: z.literal("after_observation"), observation_id: uuid }).strict(),
  z.object({ kind: z.literal("unresolved") }).strict(),
]);
export const observationValueInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exact"), quantity: observedQuantity }).strict(),
  z.object({ kind: z.literal("level"), level: z.enum(observationLevels) }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
]);
export type ObservationValueInput = z.infer<typeof observationValueInput>;

export interface StateRow {
  product_id: string; name: string; unit: string; product_kind: ProductKind; product_revision: number; product_status: string;
  state_id: string | null; tracking: TrackingMode | null; state_revision: number | null;
  /** Every observation row of the Product, cancelled ones included. */
  observation_rows: number;
}
export const productRefOf = (row: StateRow): RecordRef => ({ type: "product", id: row.product_id, revision: row.product_revision });
export const stateRefOf = (row: StateRow): RecordRef => ({ type: "inventory_state", id: row.state_id!, revision: row.state_revision! });

/** Products and their states in one owner-bound read; a missing key is simply absent. */
export async function stateRows(tx: SqlConnection, owner: string, productIds: readonly string[]): Promise<Map<string, StateRow>> {
  if (!productIds.length) return new Map();
  const rows = (await tx.query<StateRow>(`SELECT p.id AS product_id,p.name,p.unit,p.product_kind,pr.revision AS product_revision,pr.status AS product_status,
    s.id AS state_id,s.tracking,sr.revision AS state_revision,
    (SELECT count(*) FROM lp2.stock_observations o WHERE o.owner_id=p.owner_id AND o.product_id=p.id)::int AS observation_rows
    FROM lp2.products p JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id
    LEFT JOIN lp2.inventory_states s ON s.owner_id=p.owner_id AND s.product_id=p.id LEFT JOIN lp2.records sr ON sr.owner_id=s.owner_id AND sr.id=s.id
    WHERE p.owner_id=$1 AND p.id=ANY($2::uuid[])`, [owner, [...new Set(productIds)]])).rows;
  return new Map(rows.map(row => [row.product_id, { ...row, observation_rows: Number(row.observation_rows) }]));
}
/** The consumable stock target of a new fact: present, active and not durable. */
export function stockTarget(rows: ReadonlyMap<string, StateRow>, productId: string): StateRow {
  const row = rows.get(productId);
  if (!row) return fail("not_found", "品目が見つかりません。", 404);
  if (row.product_kind === "durable" || !row.state_id) return fail("inventory_conflict", "耐久品は消耗品の在庫として記録できません。");
  if (row.product_status !== "active") return fail("inventory_conflict", "使用終了・取消済みの品目には新しい在庫の記録を追加できません。");
  return row;
}
export async function createInventoryState(tx: SqlConnection, owner: string, productId: string, tracking: TrackingMode): Promise<RecordRef> {
  const id = await registerRecord(tx, owner, "inventory_state");
  await tx.query("INSERT INTO lp2.inventory_states(owner_id,id,product_id,tracking) VALUES($1,$2,$3,$4)", [owner, id, productId, tracking]);
  return { type: "inventory_state", id, revision: 1 };
}
/**
 * Bumps each affected state exactly once for the whole command and enables tracking; returns the shared
 * post-bump introduction revision by Product. Callers validate every original basis before calling this.
 */
export async function bumpStates(tx: SqlConnection, owner: string, rows: readonly StateRow[]): Promise<Map<string, number>> {
  const unique = [...new Map(rows.map(row => [row.product_id, row])).values()];
  if (!unique.length) return new Map();
  for (const row of unique) assertRevisable(row.state_revision!);
  const ids = unique.map(row => row.state_id!);
  await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, ids]);
  await tx.query("UPDATE lp2.inventory_states SET tracking='tracked' WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND tracking<>'tracked'", [owner, ids]);
  return new Map(unique.map(row => [row.product_id, row.state_revision! + 1]));
}
export async function confirmDomains(tx: SqlConnection, owner: string, recordId: string, values: readonly Domain[]) {
  for (const domain of values) await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,$3,'user',true)", [owner, recordId, domain]);
}
/** Confirmed Product Domains, the default classification of a new stock fact; never money allocations. */
export async function productDomains(tx: SqlConnection, owner: string, productIds: readonly string[]): Promise<Map<string, Domain[]>> {
  if (!productIds.length) return new Map();
  const rows = (await tx.query<{ record_id: string; domains: Domain[] }>("SELECT record_id,array_agg(domain ORDER BY domain) AS domains FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=ANY($2::uuid[]) AND confirmed GROUP BY record_id", [owner, [...new Set(productIds)]])).rows;
  return new Map(rows.map(row => [row.record_id, row.domains]));
}

export interface MovementValues {
  product_id: string; kind: MovementKind; quantity: number | null; position: StockPosition;
  introduction_revision: number; coverage_revision: number; purchase_line_id?: string | null; supersedes_id?: string | null;
  return_proof_line_id?: string | null; occurred_on: string | null; domains: readonly Domain[];
}
export async function insertMovement(tx: SqlConnection, owner: string, values: MovementValues): Promise<string> {
  const id = await registerRecord(tx, owner, "stock_movement");
  await tx.query(`INSERT INTO lp2.stock_movements(owner_id,id,product_id,purchase_line_id,movement_kind,quantity,position_kind,anchor_observation_id,introduction_revision,coverage_revision,supersedes_id,return_proof_line_id,occurred_on)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [owner, id, values.product_id, values.purchase_line_id ?? null, values.kind, values.quantity, values.position.kind,
    values.position.kind === "after_observation" ? values.position.observation_id : null, values.introduction_revision, values.coverage_revision, values.supersedes_id ?? null, values.return_proof_line_id ?? null, values.occurred_on]);
  await confirmDomains(tx, owner, id, values.domains);
  return id;
}

export interface AnchorRow { id: string; product_id: string; sequence: number; introduction_revision: number; revision: number; status: string }
export const observationRefOf = (row: { id: string; revision: number }): RecordRef => ({ type: "stock_observation", id: row.id, revision: row.revision });
/** Observation anchors of any status: a cancelled anchor is still a historical position. */
export async function anchorRows(tx: SqlConnection, owner: string, ids: readonly string[]): Promise<Map<string, AnchorRow>> {
  if (!ids.length) return new Map();
  const rows = (await tx.query<AnchorRow>("SELECT o.id,o.product_id,o.sequence,o.introduction_revision,r.revision,r.status FROM lp2.stock_observations o JOIN lp2.records r ON r.owner_id=o.owner_id AND r.id=o.id WHERE o.owner_id=$1 AND o.id=ANY($2::uuid[])", [owner, [...new Set(ids)]])).rows;
  return new Map(rows.map(row => [row.id, row]));
}
/** The anchor of a new placement: it must already exist for the same Product. */
export function checkedAnchor(anchors: ReadonlyMap<string, AnchorRow>, position: StockPosition, productId: string): AnchorRow | null {
  if (position.kind !== "after_observation") return null;
  const anchor = anchors.get(position.observation_id);
  if (!anchor) return fail("not_found", "基準にする残量確認が見つかりません。", 404);
  if (anchor.product_id !== productId) return fail("inventory_conflict", "別の品目の残量確認を基準にはできません。");
  return anchor;
}
export interface ProofRow { id: string; product_id: string; revision: number; status: string; purchase_id: string }
/** Optional return evidence: any purchase line of the same Product, ended ones included. */
export async function proofRows(tx: SqlConnection, owner: string, ids: readonly string[]): Promise<Map<string, ProofRow>> {
  if (!ids.length) return new Map();
  const rows = (await tx.query<ProofRow>("SELECT l.id,l.product_id,l.purchase_id,r.revision,r.status FROM lp2.purchase_lines l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.id WHERE l.owner_id=$1 AND l.id=ANY($2::uuid[])", [owner, [...new Set(ids)]])).rows;
  return new Map(rows.map(row => [row.id, row]));
}
export function checkedProof(proofs: ReadonlyMap<string, ProofRow>, lineId: string | null, productId: string): ProofRow | null {
  if (lineId === null) return null;
  const proof = proofs.get(lineId);
  if (!proof) return fail("not_found", "返品の根拠にする購入明細が見つかりません。", 404);
  if (proof.product_id !== productId) return fail("inventory_conflict", "返品の根拠は同じ品目の購入明細にしてください。");
  return proof;
}
export const lineRefOf = (row: { id: string; revision: number }): RecordRef => ({ type: "purchase_line", id: row.id, revision: row.revision });

export type ProjectionFacts = { observations: ProjectionObservation[]; movements: (ProjectionMovement & { id: string })[] };
interface ObservationFactRow { product_id: string; id: string; sequence: number; covered_through_revision: number; value_kind: "exact" | "level" | "unknown"; quantity: string | null; level: (typeof observationLevels)[number] | null; observed_on: string | null }
interface MovementFactRow { product_id: string; id: string; movement_kind: MovementKind; quantity: string | null; position_kind: PositionKind; anchor_sequence: number | null; coverage_revision: number }
export const scaledValue = (row: { value_kind: string; quantity: string | null; level: (typeof observationLevels)[number] | null }) =>
  row.value_kind === "exact" ? { kind: "exact" as const, quantity: decimalToScaled(row.quantity!) } : row.value_kind === "level" ? { kind: "level" as const, level: row.level! } : { kind: "unknown" as const };
/** Active observations and active movement instances of many Products in two set reads. */
export async function projectionFacts(tx: SqlConnection, owner: string, productIds: readonly string[]): Promise<Map<string, ProjectionFacts>> {
  const result = new Map<string, ProjectionFacts>(productIds.map(id => [id, { observations: [], movements: [] }]));
  if (!productIds.length) return result;
  const observations = (await tx.query<ObservationFactRow>(`SELECT o.product_id,o.id,o.sequence,o.covered_through_revision,o.value_kind,o.quantity::text AS quantity,o.level,to_char(o.observed_on,'YYYY-MM-DD') AS observed_on
    FROM lp2.stock_observations o JOIN lp2.records r ON r.owner_id=o.owner_id AND r.id=o.id WHERE o.owner_id=$1 AND o.product_id=ANY($2::uuid[]) AND r.status='active'`, [owner, productIds])).rows;
  for (const row of observations) result.get(row.product_id)?.observations.push({ id: row.id, sequence: Number(row.sequence), active: true, covered_through_revision: Number(row.covered_through_revision), value: scaledValue(row), observed_on: row.observed_on });
  const movements = (await tx.query<MovementFactRow>(`SELECT m.product_id,m.id,m.movement_kind,m.quantity::text AS quantity,m.position_kind,a.sequence AS anchor_sequence,m.coverage_revision
    FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id LEFT JOIN lp2.stock_observations a ON a.owner_id=m.owner_id AND a.id=m.anchor_observation_id
    WHERE m.owner_id=$1 AND m.product_id=ANY($2::uuid[]) AND r.status='active'`, [owner, productIds])).rows;
  for (const row of movements) result.get(row.product_id)?.movements.push({ id: row.id, kind: row.movement_kind, quantity: row.quantity === null ? null : decimalToScaled(row.quantity), position_kind: row.position_kind, anchor_sequence: row.anchor_sequence === null ? null : Number(row.anchor_sequence), coverage_revision: Number(row.coverage_revision) });
  return result;
}
