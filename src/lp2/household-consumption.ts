import { createHash } from "node:crypto";
import { z } from "zod";
import { cancelHouseholdConsumptionInput, previewHouseholdConsumptionInput, recordHouseholdConsumptionInput, type HouseholdConsumption, type HouseholdConsumptionCancelPreview, type HouseholdConsumptionPage, type HouseholdConsumptionPreview } from "../contracts/lp2-household-consumption";
import { assertRevisable } from "./fields";
import { Lp2HouseholdService } from "./household";
import { householdConsumptionCancellationPlan } from "./inventory";
import { anchorRows, bumpStates, checkedAnchor, confirmDomains, insertMovement, observationRefOf, productRefOf, stateRefOf, stateRows, stockTarget } from "./inventory-store";
import { assertRevisions, canonical, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { quantityToScaled, scaledToDecimal } from "./quantities";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

const refs = (rows: RecordRef[]) => [...new Map(rows.map(r => [r.id, r])).values()].sort((a, b) => a.id.localeCompare(b.id));
type Input = z.infer<typeof recordHouseholdConsumptionInput>;
type Row = { id: string; chore_id: string; task_id: string; activity_id: string | null; product_id: string; movement_id: string; product_name: string; unit: string; occurred_on: string; revision: number; status: "active" | "cancelled"; quantity: string | null; position_kind: "before_first" | "after_observation" | "unresolved"; anchor_observation_id: string | null; movement_revision: number; chore_title: string; chore_status: string; task_title: string; task_status: string; task_state: string; activity_title: string | null; activity_status: string | null };
const columns = `SELECT c.*,c.occurred_on::text,r.revision,r.status,m.quantity::text,m.position_kind,m.anchor_observation_id,mr.revision AS movement_revision,ch.name AS chore_title,chr.status AS chore_status,t.title AS task_title,tr.status AS task_status,t.state AS task_state,a.title AS activity_title,ar.status AS activity_status
 FROM lp2.household_consumptions c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id JOIN lp2.stock_movements m ON m.owner_id=c.owner_id AND m.id=c.movement_id JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id JOIN lp2.household_chores ch ON ch.owner_id=c.owner_id AND ch.id=c.chore_id JOIN lp2.records chr ON chr.owner_id=ch.owner_id AND chr.id=ch.id JOIN lp2.tasks t ON t.owner_id=c.owner_id AND t.id=c.task_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id LEFT JOIN lp2.activities a ON a.owner_id=c.owner_id AND a.id=c.activity_id LEFT JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id`;
const consumptionRef = (row: { id: string; revision: number }): RecordRef => ({ type: "household_consumption", id: row.id, revision: row.revision });
const dto = (r: Row): HouseholdConsumption => ({ id: r.id, ref: consumptionRef(r), status: r.status, chore_id: r.chore_id, task_id: r.task_id, activity_id: r.activity_id, product_id: r.product_id, product_name: r.product_name, unit: r.unit, quantity: r.quantity,
  position: r.position_kind === "after_observation" ? { kind: "after_observation", observation_id: r.anchor_observation_id! } : { kind: r.position_kind }, occurred_on: r.occurred_on, movement_id: r.movement_id, movement_ref: { type: "stock_movement", id: r.movement_id, revision: r.movement_revision },
  sources: { chore: { title: r.chore_title, status: r.chore_status }, task: { title: r.task_title, status: r.task_status, state: r.task_state }, activity: r.activity_id ? { title: r.activity_title, status: r.activity_status! } : null } });
async function load(tx: SqlConnection, owner: string, id: string) { const row = (await tx.query<Row>(`${columns} WHERE c.owner_id=$1 AND c.id=$2`, [owner, id])).rows[0]; if (!row) fail("not_found", "家事の実消費が見つかりません。", 404); return row; }
export class Lp2HouseholdConsumptionService {
  private readonly household: Lp2HouseholdService;
  constructor(private readonly store: Lp2Store) { this.household = new Lp2HouseholdService(store); }
  private async prepare(tx: SqlConnection, owner: string, input: Input) {
    const { consumptions, ...householdInput } = input;
    if (new Set(consumptions.map(c => c.product_id)).size !== consumptions.length) fail("invalid_input", "同じ消耗品の実消費はまとめて指定してください。", 422);
    if (consumptions.some(c => !input.products.some(p => p.id === c.product_id))) fail("household_consumption_conflict", "実際に使った品目を関連する消耗品にも選んでください。", 422);
    const states = await stateRows(tx, owner, consumptions.map(c => c.product_id));
    const anchors = await anchorRows(tx, owner, consumptions.flatMap(c => c.position.kind === "after_observation" ? [c.position.observation_id] : []));
    const stockRefs: RecordRef[] = [];
    for (const c of consumptions) { const state = stockTarget(states, c.product_id); const anchor = checkedAnchor(anchors, c.position, c.product_id); stockRefs.push(productRefOf(state), stateRefOf(state), ...(anchor ? [observationRefOf(anchor)] : [])); }
    const decision = await this.household.recordDecisionRefsInTransaction(tx, owner, householdInput);
    return { states, householdInput, stockRefs: refs(stockRefs), refs: refs([...decision, ...stockRefs]) };
  }
  preview(owner: string, raw: unknown): Promise<HouseholdConsumptionPreview> {
    const c = parse(previewHouseholdConsumptionInput, raw), input = { ...c, operation_key: "preview", expected_revisions: [] };
    return this.store.read(owner, async tx => { const p = await this.prepare(tx, owner, input); return { refs: p.refs, movement_count: c.consumptions.length, effects: c.consumptions.map(v => ({ product_id: v.product_id, quantity: v.quantity === null ? null : scaledToDecimal(quantityToScaled(v.quantity)!), position: v.position })) }; });
  }
  record(owner: string, raw: unknown) {
    const input = parse(recordHouseholdConsumptionInput, raw);
    return runCommand(this.store, owner, "household.record_with_consumption", input, async tx => {
      const p = await this.prepare(tx, owner, input); assertRevisions(p.refs, input.expected_revisions);
      const result = await this.household.recordInTransaction(tx, owner, p.householdInput, p.stockRefs);
      const bumped = await bumpStates(tx, owner, [...p.states.values()]), consumptions: HouseholdConsumption[] = [];
      for (const c of input.consumptions) {
        const state = p.states.get(c.product_id)!, id = await registerRecord(tx, owner, "household_consumption");
        const movementId = await insertMovement(tx, owner, { product_id: c.product_id, kind: "use", quantity: c.quantity, position: c.position, introduction_revision: bumped.get(c.product_id)!, coverage_revision: bumped.get(c.product_id)!, occurred_on: input.completed_on, domains: ["household"] });
        await tx.query("INSERT INTO lp2.household_consumptions(owner_id,id,chore_id,task_id,activity_id,product_id,movement_id,product_name,unit,occurred_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [owner, id, result.chore_id, result.task_id, result.activity_id, c.product_id, movementId, state.name, state.unit, input.completed_on]);
        await confirmDomains(tx, owner, id, ["household"]); consumptions.push(dto(await load(tx, owner, id)));
      }
      return { ...result, refs: refs([...result.refs, ...consumptions.map(c => c.ref)]), consumptions, inventory_refs: [...p.states.values()].map(s => ({ type: "inventory_state", id: s.state_id!, revision: bumped.get(s.product_id)! })) };
    });
  }
  private async cancelPlan(tx: SqlConnection, owner: string, consumptionId: string) {
    const c = await load(tx, owner, consumptionId);
    if (c.status !== "active") fail("household_consumption_conflict", "この実消費はすでに取消済みです。");
    const stock = await householdConsumptionCancellationPlan(tx, owner, c.id), decision = refs([...stock.impact.refs, consumptionRef(c)]);
    const acknowledgement = createHash("sha256").update(canonical({ kind: "household.consumption.cancel", consumption_id: c.id, refs: decision, stock_impact: stock.impact })).digest("hex").slice(0, 32);
    return { c, stock, decision, acknowledgement };
  }
  previewCancel(owner: string, raw: unknown): Promise<HouseholdConsumptionCancelPreview> {
    const id = parse(uuid, raw);
    return this.store.read(owner, async tx => { const p = await this.cancelPlan(tx, owner, id); return { ...p.stock.impact, refs: p.decision, acknowledgement: p.acknowledgement, consumption_id: p.c.id }; });
  }
  cancel(owner: string, raw: unknown) {
    const input = parse(cancelHouseholdConsumptionInput, raw);
    return runCommand(this.store, owner, "household.consumption.cancel", input, async tx => {
      const p = await this.cancelPlan(tx, owner, input.consumption_id); assertRevisions(p.decision, input.expected_revisions);
      if (p.acknowledgement !== input.impact_acknowledgement) fail("impact_changed", "実消費の取消による影響を確認し直してください。");
      assertRevisable(p.c.revision); assertRevisable(p.c.movement_revision);
      const bumped = await bumpStates(tx, owner, [p.stock.product]);
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [p.c.id, p.c.movement_id]]);
      return { consumption_id: p.c.id, refs: [consumptionRef({ id: p.c.id, revision: p.c.revision + 1 }), { type: "stock_movement", id: p.c.movement_id, revision: p.c.movement_revision + 1 }], inventory_refs: [{ type: "inventory_state", id: p.stock.product.state_id!, revision: bumped.get(p.c.product_id)! }] };
    });
  }
  get(owner: string, raw: string) { const id = parse(uuid, raw); return this.store.read(owner, async tx => dto(await load(tx, owner, id))); }
  async list(owner: string, raw: unknown): Promise<HouseholdConsumptionPage> {
    const q = parse(z.strictObject({ chore_id: uuid.optional(), task_id: uuid.optional(), status: z.enum(["active", "cancelled", "all"]).default("all"), limit: z.coerce.number().int().min(1).max(100).default(30), cursor: z.string().max(1000).optional() }), raw);
    const scope = createHash("sha256").update(canonical({ owner, chore_id: q.chore_id ?? null, task_id: q.task_id ?? null, status: q.status })).digest("hex");
    let after: string | null = null;
    if (q.cursor) { try { const decoded = JSON.parse(Buffer.from(q.cursor, "base64url").toString()); if (decoded.scope !== scope || !uuid.safeParse(decoded.id).success) throw new Error(); after = decoded.id; } catch { fail("invalid_cursor", "同じ条件で一覧を読み直してください。", 422); } }
    return this.store.read(owner, async tx => {
      const where = "c.owner_id=$1 AND ($2::uuid IS NULL OR c.chore_id=$2) AND ($3::uuid IS NULL OR c.task_id=$3) AND ($4='all' OR r.status=$4)", values = [owner, q.chore_id ?? null, q.task_id ?? null, q.status];
      const count = Number((await tx.query<{ count: string }>(`SELECT count(*) FROM (${columns} WHERE ${where}) matches`, values)).rows[0].count);
      const rows = (await tx.query<Row>(`${columns} WHERE ${where} AND ($5::uuid IS NULL OR c.id>$5) ORDER BY c.id LIMIT $6`, [...values, after, q.limit + 1])).rows;
      return { items: rows.slice(0, q.limit).map(dto), total_count: count, has_more: rows.length > q.limit, next_cursor: rows.length > q.limit ? Buffer.from(JSON.stringify({ scope, id: rows[q.limit - 1].id })).toString("base64url") : null };
    });
  }
}
