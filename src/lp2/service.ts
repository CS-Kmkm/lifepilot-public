import { quantityToScaled } from "./quantities";
import { z } from "zod";
import { DomainError } from "../contracts/domain";
import type { StockEffect, StockPosition } from "../contracts/lp2-inventory";
import { domains, type Lp2Store, type RecordRef, type SqlConnection } from "./types";
import { assertRevisions, compare, expectedRevisions, fail, operationKey, operationResult, parse, recordRef, registerRecord, requestLabels, runCommand, text, uuid, type RequestLabel } from "./kernel";
import { stockEffect } from "./inventory-schema";
import { purchaseAmounts } from "./purchase-amounts";
import { anchorRows, bumpStates, checkedAnchor, createInventoryState, insertMovement, stateRows, stockPositionInput, type StateRow } from "./inventory-store";

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
// stock_effect is independent of quantity: receive creates exactly one owned receipt even when the quantity is unknown.
// Omitted, it is receive for a consumable and none for a durable. stock_position is required for a Product that has
// ever been observed; otherwise before_first is the ordinary default. No position is ever inferred from a date.
const line = z.object({ product_id: uuid.optional(), name: text(500), unit: text(100), product_kind: z.enum(["material", "prepared", "durable"]), quantity: z.number().finite().positive().refine(v => quantityToScaled(v) !== null).nullable(), amount: money, domains: z.array(z.enum(domains)).max(7).transform(v => [...new Set(v)].sort()),
  stock_effect: stockEffect.optional(), stock_position: stockPositionInput.optional() }).strict();
/** Exact inventory-state refs of existing receiving Products: required once a Product has any observation row. */
const inventoryStates = z.array(recordRef).max(200).transform(v => [...v].sort((a, b) => compare(a.id, b.id)));
// paid_total: what was actually paid, when tax, fees or a discount make it differ from the line sum (purchase-amounts.ts).
const purchaseFields = { operation_key: operationKey, title: text(500), purchased_on: z.iso.date().nullable(), lines: z.array(line).min(1).max(200), inventory_states: inventoryStates.optional(), paid_total: money.nullable().optional() };
export const purchaseInputSchema = z.object(purchaseFields).strict();
export const correctPurchaseInputSchema = z.object({ ...purchaseFields, purchase_id: uuid, expected_revisions: expectedRevisions }).strict();
export const cancelPurchaseInputSchema = z.object({ operation_key: operationKey, purchase_id: uuid, expected_revisions: expectedRevisions }).strict();
export const refundInputSchema = z.object({ operation_key: operationKey, transaction_id: uuid, amount: money.refine(v => v > 0), allocations: z.array(z.object({ allocation_id: uuid, amount: money.refine(v => v > 0) }).strict()).max(200).transform(v => [...v].sort((a, b) => compare(a.allocation_id, b.allocation_id))).optional(), expected_revisions: expectedRevisions }).strict();
type PurchaseInput = z.infer<typeof purchaseInputSchema>;
type LineInput = PurchaseInput["lines"][number];
/** inventory_refs: the post-command refs of every inventory state this command created or revised. */
interface Result { purchase_id: string; transaction_id: string; refs: RecordRef[]; inventory_refs: RecordRef[] }
interface Metadata { id: string; record_type: string; revision: number; status: string }
interface LineFact { status: string; id: string; purchase_id: string; product_id: string; quantity: number | string | null; amount: number | string; stock_effect: StockEffect; name: string; unit: string; product_kind: string; domains: string[] }
interface TransactionFact { status: string; id: string; purchase_id: string; account_id: string | null; kind: string; amount: number | string; refund_of: string | null }
interface AllocationFact { status: string; id: string; transaction_id: string; purchase_line_id: string; refund_of_allocation_id: string | null; amount: number | string }
interface MovementFact { status: string; id: string; product_id: string; purchase_line_id: string; quantity: number | string | null }
interface LinePlan { input: LineInput; effect: StockEffect; existing: StateRow | null; position: StockPosition }
const amountsOf = (input: Pick<PurchaseInput, "lines" | "paid_total">) => purchaseAmounts(input.lines.map(l => l.amount), input.paid_total);
const effectOf = (l: LineInput): StockEffect => l.stock_effect ?? (l.product_kind === "durable" ? "none" : "receive");
const stateRef = (id: string, revision: number): RecordRef => ({ type: "inventory_state", id, revision });

export class Lp2Service {
  constructor(private readonly store: Lp2Store) {}
  private command(owner: string, kind: RequestLabel, input: { operation_key: string }, work: (tx: SqlConnection) => Promise<Result>): Promise<Result> { return runCommand(this.store, owner, kind, input, work); }
  private record(tx: SqlConnection, owner: string, type: string): Promise<string> { return registerRecord(tx, owner, type); }
  private async facts(tx: SqlConnection, owner: string, id: string, includeCancelled = false) {
    const purchase = (await tx.query<{ id: string; title: string; purchased_on: string | null; status: string }>("SELECT p.id,p.title,p.purchased_on::text AS purchased_on,r.status FROM lp2.purchases p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1 AND p.id=$2", [owner, id])).rows[0];
    if (!purchase) fail("not_found", "購入が見つかりません。", 404);
    const lines = (await tx.query<LineFact>("SELECT l.id,l.purchase_id,l.product_id,l.quantity,l.amount,l.stock_effect,r.status,p.name,p.unit,p.product_kind,ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=l.owner_id AND d.record_id=l.id AND d.confirmed ORDER BY d.domain) AS domains FROM lp2.purchase_lines l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.id WHERE l.owner_id=$1 AND l.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY l.id", [owner, id, includeCancelled])).rows;
    const transactions = (await tx.query<TransactionFact>("SELECT t.id,t.purchase_id,t.account_id,t.kind,t.amount,t.refund_of,r.status FROM lp2.transactions t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY t.id", [owner, id, includeCancelled])).rows;
    const allocations = (await tx.query<AllocationFact>("SELECT a.id,a.transaction_id,a.purchase_line_id,a.refund_of_allocation_id,a.amount,r.status FROM lp2.allocations a JOIN lp2.transactions t ON t.owner_id=a.owner_id AND t.id=a.transaction_id JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id WHERE a.owner_id=$1 AND t.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY a.id", [owner, id, includeCancelled])).rows;
    const stock_movements = (await tx.query<MovementFact>("SELECT m.id,m.product_id,m.purchase_line_id,m.quantity,r.status FROM lp2.stock_movements m JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.purchase_line_id JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND l.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY m.id", [owner, id, includeCancelled])).rows;
    const ids = [...new Set([id, ...lines.filter(l => l.status === "active").flatMap(l => [l.id, l.product_id]), ...transactions.filter(t => t.status === "active").flatMap(t => [t.id, ...(t.account_id ? [t.account_id] : [])]), ...allocations.filter(a => a.status === "active").map(a => a.id), ...stock_movements.filter(m => m.status === "active").map(m => m.id)])];
    const records = (await tx.query<Metadata>("SELECT id,record_type,revision,status FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [owner, ids])).rows;
    const refs = records.filter(r => r.status === "active" || r.id === id).map(r => ({ type: r.record_type, id: r.id, revision: r.revision }));
    return { purchase, lines: lines.map(l => ({ ...l, quantity: l.quantity === null ? null : Number(l.quantity), amount: Number(l.amount) })), transactions: transactions.map(t => ({ ...t, amount: Number(t.amount) })), allocations: allocations.map(a => ({ ...a, amount: Number(a.amount) })), stock_movements: stock_movements.map(m => ({ ...m, quantity: m.quantity === null ? null : Number(m.quantity) })), refs };
  }
  private revisions(actual: RecordRef[], supplied: RecordRef[]) { assertRevisions(actual, supplied); }
  /**
   * Validates every line, Product, stock effect, placement and supplied state context before any write.
   * Several lines of one Product share the one original context; nothing here mutates.
   */
  private async plan(tx: SqlConnection, owner: string, lines: PurchaseInput["lines"], contexts: RecordRef[] | undefined): Promise<LinePlan[]> {
    const rows = await stateRows(tx, owner, lines.flatMap(l => l.product_id ? [l.product_id] : []));
    const plans = lines.map((l): LinePlan => {
      const effect = effectOf(l);
      if (l.product_kind === "durable" && effect === "receive") fail("invalid_stock_effect", "衣服・耐久品の購入は消耗品の在庫に入庫できません。", 422);
      if (effect === "none" && l.stock_position) fail("invalid_stock_effect", "入庫しない明細には在庫の前後関係を指定できません。", 422);
      let existing: StateRow | null = null;
      if (l.product_id) {
        existing = rows.get(l.product_id) ?? null;
        if (!existing || existing.product_status !== "active") fail("not_found", "商品が見つかりません。", 404);
        if (existing!.name !== l.name || existing!.unit !== l.unit || existing!.product_kind !== l.product_kind) fail("product_conflict", "既存商品の名前・単位・種類を確認してください。");
        // An observed Product needs an explicit placement: a purchase date never decides whether an observation included it.
        if (effect === "receive" && existing!.observation_rows > 0 && !l.stock_position) fail("inventory_context_required", "残量確認のある品目の入庫は、確認との前後関係と在庫状態の版を指定してください。");
      }
      return { input: l, effect, existing, position: l.stock_position ?? { kind: "before_first" } };
    });
    const receiving = new Map(plans.flatMap(p => p.effect === "receive" && p.existing ? [[p.existing.product_id, p.existing] as const] : []));
    const supplied = contexts ?? [];
    if (new Set(supplied.map(ref => ref.id)).size !== supplied.length) fail("revision_conflict", "在庫状態の版を重複なく指定してください。");
    for (const ref of supplied) if (![...receiving.values()].some(row => row.state_id === ref.id && ref.type === "inventory_state" && row.state_revision === ref.revision)) fail("revision_conflict", "入庫する品目の最新の在庫状態の版を指定してください。");
    for (const row of receiving.values()) if (row.observation_rows > 0 && !supplied.some(ref => ref.id === row.state_id)) fail("inventory_context_required", "残量確認のある品目の入庫は、確認との前後関係と在庫状態の版を指定してください。");
    const anchors = await anchorRows(tx, owner, plans.flatMap(p => p.effect === "receive" && p.position.kind === "after_observation" ? [p.position.observation_id] : []));
    for (const p of plans) if (p.effect === "receive") {
      if (!p.existing && p.position.kind === "after_observation") fail("inventory_conflict", "新しい品目の入庫は残量確認を基準にできません。");
      if (p.existing) checkedAnchor(anchors, p.position, p.existing.product_id);
    }
    return plans;
  }
  /** Writes planned lines; each receive line gets exactly one owned receipt at its Product's single post-bump revision. */
  private async addLines(tx: SqlConnection, owner: string, purchase: string, transaction: string, plans: LinePlan[], revisions: Map<string, number>, allocated: readonly number[]): Promise<RecordRef[]> {
    const created: RecordRef[] = [];
    for (const [index, { input: l, effect, existing, position }] of plans.entries()) {
      let product = existing?.product_id, introduction = existing ? revisions.get(existing.product_id) : 1;
      if (!product) {
        product = await this.record(tx, owner, "product"); await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,$3,$4,$5)", [owner, product, l.name, l.unit, l.product_kind]);
        // A new consumable gets its metadata state in the same transaction; a none-only Product is catalog-only, not phantom stock.
        if (l.product_kind !== "durable") created.push(await createInventoryState(tx, owner, product, effect === "receive" ? "tracked" : "catalog_only"));
        introduction = 1;
      }
      const lineId = await this.record(tx, owner, "purchase_line");
      await tx.query("INSERT INTO lp2.purchase_lines(owner_id,id,purchase_id,product_id,quantity,amount,stock_effect) VALUES($1,$2,$3,$4,$5,$6,$7)", [owner, lineId, purchase, product, l.quantity, l.amount, effect]);
      const allocation = await this.record(tx, owner, "allocation");
      await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount) VALUES($1,$2,$3,$4,$5)", [owner, allocation, transaction, lineId, allocated[index]]);
      for (const domain of l.domains) for (const record of [lineId, allocation]) await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,$3,'user',true)", [owner, record, domain]);
      if (effect === "receive") await insertMovement(tx, owner, { product_id: product, kind: "receive", quantity: l.quantity, position, introduction_revision: introduction!, coverage_revision: introduction!, purchase_line_id: lineId, occurred_on: null, domains: l.domains });
    }
    return created;
  }
  private bumpedRefs(rows: StateRow[], revisions: Map<string, number>, created: RecordRef[]): RecordRef[] {
    return [...rows.map(row => stateRef(row.state_id!, revisions.get(row.product_id)!)), ...created].sort((a, b) => compare(a.id, b.id));
  }
  async createPurchase(owner: string, raw: unknown): Promise<Result> {
    const input = parse(purchaseInputSchema, raw); const amounts = amountsOf(input);
    return this.command(owner, requestLabels["purchase.create"], input, tx => this.applyCreatePurchase(tx, owner, input, amounts));
  }
  /** Compose a canonical Purchase under the caller's owner transaction and single operation journal. */
  async createPurchaseInTransaction(tx: SqlConnection, owner: string, rawWithoutOperationKey: unknown): Promise<Result> {
    const content = parse(purchaseInputSchema.omit({ operation_key: true }), rawWithoutOperationKey);
    return this.applyCreatePurchase(tx, owner, { ...content, operation_key: "composed" }, amountsOf(content));
  }
  private async applyCreatePurchase(tx: SqlConnection, owner: string, input: PurchaseInput, amounts: ReturnType<typeof purchaseAmounts>): Promise<Result> {
      const plans = await this.plan(tx, owner, input.lines, input.inventory_states);
      const receiving = [...new Map(plans.flatMap(p => p.effect === "receive" && p.existing ? [[p.existing.product_id, p.existing] as const] : [])).values()];
      const purchase = await this.record(tx, owner, "purchase"); await tx.query("INSERT INTO lp2.purchases(owner_id,id,title,purchased_on) VALUES($1,$2,$3,$4)", [owner, purchase, input.title, input.purchased_on]);
      const transaction = await this.record(tx, owner, "transaction"); await tx.query("INSERT INTO lp2.transactions(owner_id,id,purchase_id,account_id,kind,amount,refund_of) VALUES($1,$2,$3,NULL,'expense',$4,NULL)", [owner, transaction, purchase, amounts.amount]);
      const revisions = await bumpStates(tx, owner, receiving);
      const created = await this.addLines(tx, owner, purchase, transaction, plans, revisions, amounts.allocations);
      return { purchase_id: purchase, transaction_id: transaction, refs: (await this.facts(tx, owner, purchase)).refs, inventory_refs: this.bumpedRefs(receiving, revisions, created) };
  }
  private async editable(tx: SqlConnection, owner: string, purchase: string, expected: RecordRef[]) {
    const facts = await this.facts(tx, owner, purchase); this.revisions(facts.refs, expected);
    if (facts.purchase.status !== "active" || facts.transactions.length !== 1 || facts.transactions[0].kind !== "expense") fail("purchase_conflict", "購入は取消済みか、返金などの後続取引があります。");
    return facts;
  }
  /**
   * Purchase-wide staged refusal until line/movement matching exists: the Products of the current owned receipts
   * and of every receive line of the proposed result are refused when any of them has ever been observed (cancelled
   * observations included). None-only lines on both sides change no inventory and are excluded. Standalone
   * use/discard/return and return-proof links never block; they stay as recorded facts.
   */
  private async assertUnobserved(tx: SqlConnection, owner: string, products: string[]) {
    const observed = (await tx.query("SELECT 1 FROM lp2.stock_observations WHERE owner_id=$1 AND product_id=ANY($2::uuid[]) LIMIT 1", [owner, [...new Set(products)]])).rows;
    if (observed.length) fail("inventory_reconciliation_required", "残量確認のある品目の入庫を含む購入は、明細と在庫の照合ができるまで訂正・取消できません。");
  }
  private async retire(tx: SqlConnection, owner: string, ids: string[]) { await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, ids]); }
  async correctPurchase(owner: string, raw: unknown): Promise<Result> {
    const input = parse(correctPurchaseInputSchema, raw); const amounts = amountsOf(input);
    return this.command(owner, requestLabels["purchase.correct"], input, async tx => {
      const old = await this.editable(tx, owner, input.purchase_id, input.expected_revisions); const transaction = old.transactions[0].id;
      const receipts = old.stock_movements.filter(m => m.status === "active");
      await this.assertUnobserved(tx, owner, [...receipts.map(m => m.product_id), ...input.lines.flatMap(l => l.product_id && effectOf(l) === "receive" ? [l.product_id] : [])]);
      const proof = await tx.query("SELECT 1 FROM lp2.owned_items t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.purchase_line_id=ANY($2::uuid[]) AND r.status='active' LIMIT 1", [owner, old.lines.map(line => line.id)]);
      if (proof.rows.length) fail("acquisition_proof_conflict", "この購入明細は所有物の取得元です。所有物の取得元を確認・解除してから購入を訂正してください。購入の取消は取得元の履歴を保持します。");
      const plans = await this.plan(tx, owner, input.lines, input.inventory_states);
      // Old receipt Products and new receiving Products: every affected state is bumped once for the whole correction.
      const affected = [...new Map([...(await stateRows(tx, owner, receipts.map(m => m.product_id))).values(), ...plans.flatMap(p => p.effect === "receive" && p.existing ? [p.existing] : [])].map(row => [row.product_id, row] as const)).values()];
      await this.retire(tx, owner, [...old.lines.map(l => l.id), ...receipts.map(m => m.id), ...old.allocations.map(a => a.id)]);
      await tx.query("UPDATE lp2.purchases SET title=$3,purchased_on=$4 WHERE owner_id=$1 AND id=$2", [owner, input.purchase_id, input.title, input.purchased_on]);
      await tx.query("UPDATE lp2.transactions SET amount=$3 WHERE owner_id=$1 AND id=$2", [owner, transaction, amounts.amount]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [input.purchase_id, transaction]]);
      const revisions = await bumpStates(tx, owner, affected);
      const created = await this.addLines(tx, owner, input.purchase_id, transaction, plans, revisions, amounts.allocations);
      return { purchase_id: input.purchase_id, transaction_id: transaction, refs: (await this.facts(tx, owner, input.purchase_id)).refs, inventory_refs: this.bumpedRefs(affected, revisions, created) };
    });
  }
  async cancelPurchase(owner: string, raw: unknown): Promise<Result> {
    const input = parse(cancelPurchaseInputSchema, raw);
    return this.command(owner, requestLabels["purchase.cancel"], input, tx => this.cancelPurchaseInTransaction(tx, owner, input));
  }
  /** Exact decision refs of a Purchase in the caller's snapshot. */
  async purchaseRefsInTransaction(tx: SqlConnection, owner: string, id: string) { return (await this.facts(tx, owner, id)).refs; }
  /** Caller owns the outer owner transaction and operation; same guards as the public cancellation, no nested Command. */
  async cancelPurchaseInTransaction(tx: SqlConnection, owner: string, raw: unknown): Promise<Result> {
    const input = parse(cancelPurchaseInputSchema, { ...raw as object, operation_key: "internal" });
    const old = await this.editable(tx, owner, input.purchase_id, input.expected_revisions);
    const receipts = old.stock_movements.filter(m => m.status === "active");
    await this.assertUnobserved(tx, owner, receipts.map(m => m.product_id));
    const affected = [...(await stateRows(tx, owner, receipts.map(m => m.product_id))).values()];
    // Only this Purchase's own facts end; external actual movements and historical return proofs remain.
    const ids = old.refs.filter(r => !["product", "account"].includes(r.type)).map(r => r.id); await this.retire(tx, owner, ids);
    const revisions = await bumpStates(tx, owner, affected);
    const changed = (await tx.query<Metadata>("SELECT id,record_type,revision FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [owner, ids])).rows;
    return { purchase_id: input.purchase_id, transaction_id: old.transactions[0].id, refs: changed.map(r => ({ type: r.record_type, id: r.id, revision: r.revision })), inventory_refs: this.bumpedRefs(affected, revisions, []) };
  }
  async refund(owner: string, raw: unknown): Promise<Result> {
    const input = parse(refundInputSchema, raw);
    return this.command(owner, requestLabels["transaction.refund"], input, tx => this.refundInTransaction(tx, owner, input));
  }
  /** Caller owns the outer owner transaction and operation; no nested Command or commit (#180: a refund from a payment log). */
  async refundInTransaction(tx: SqlConnection, owner: string, input: z.infer<typeof refundInputSchema>): Promise<Result> {
    const original = (await tx.query<TransactionFact>("SELECT t.id,t.purchase_id,t.account_id,t.kind,t.amount,t.refund_of,r.status FROM lp2.transactions t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2 AND t.kind='expense' AND r.status='active'", [owner, input.transaction_id])).rows[0];
    if (!original) fail("not_found", "元の支払いが見つかりません。", 404);
    if (!original.purchase_id) fail("unsupported_refund", "購入に関連する支払いのみ返金できます。", 422);
    const facts = await this.facts(tx, owner, original.purchase_id); this.revisions(facts.refs, input.expected_revisions);
    const refunded = facts.transactions.filter(t => t.refund_of === original.id).reduce((n, t) => n + t.amount, 0);
    if (input.amount > Number(original.amount) - refunded) fail("refund_exceeds_original", "返金の合計が元の支払いを超えています。");
    const id = await this.record(tx, owner, "transaction");
    await tx.query("INSERT INTO lp2.transactions(owner_id,id,purchase_id,account_id,kind,amount,refund_of) VALUES($1,$2,$3,$4,'refund',$5,$6)", [owner, id, original.purchase_id, original.account_id, input.amount, original.id]);
    const selected = input.allocations ?? [];
    // With explicit allocations, any rest of the refund returns money outside the lines (tax, fees left unallocated)
    // and may not exceed what of it is still unrefunded; without them the whole refund stays unallocated as before.
    const allocatedTo = (transaction: string) => facts.allocations.filter(a => a.status === "active" && a.transaction_id === transaction).reduce((n, a) => n + Number(a.amount), 0);
    const outside = Number(original.amount) - allocatedTo(original.id)
      - facts.transactions.filter(t => t.status === "active" && t.refund_of === original.id).reduce((n, t) => n + Number(t.amount) - allocatedTo(t.id), 0);
    const rest = input.amount - selected.reduce((n, a) => n + a.amount, 0);
    if (new Set(selected.map(a => a.allocation_id)).size !== selected.length || (input.allocations && (rest < 0 || rest > Math.max(0, outside)))) fail("invalid_refund_allocation", "返金配分の合計と対象を確認してください。", 422);
    for (const requested of selected) {
      const allocation = facts.allocations.find(a => a.id === requested.allocation_id && a.transaction_id === original.id);
      if (!allocation) throw new DomainError("invalid_refund_allocation", "元の支払い配分が見つかりません。", 422);
      const used = facts.allocations.filter(a => a.refund_of_allocation_id === allocation.id).reduce((n, a) => n + a.amount, 0);
      if (requested.amount > allocation.amount - used) fail("refund_allocation_exceeded", "配分への返金が元の金額を超えています。");
      const aid = await this.record(tx, owner, "allocation");
      await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount,refund_of_allocation_id) VALUES($1,$2,$3,$4,$5,$6)", [owner, aid, id, allocation.purchase_line_id, requested.amount, allocation.id]);
      await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) SELECT owner_id,$3,domain,basis,confirmed FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2", [owner, allocation.id, aid]);
    }
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, original.id]);
    // A refund is money only: it never changes stock.
    return { purchase_id: original.purchase_id, transaction_id: id, refs: (await this.facts(tx, owner, original.purchase_id)).refs, inventory_refs: [] };
  }
  async getPurchase(owner: string, id: string) { const normalized = parse(uuid, id); return this.store.read(owner, tx => this.facts(tx, owner, normalized, true)); }
  async operationResult(owner: string, key: string) { return operationResult(this.store, owner, key); }
  async summary(owner: string) {
    return this.store.read(owner, async tx => {
      const transactions = (await tx.query<TransactionFact>("SELECT t.id,t.purchase_id,t.account_id,t.kind,t.amount,t.refund_of,r.status FROM lp2.transactions t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND r.status='active' AND t.kind IN ('expense','refund')", [owner])).rows;
      const allocations = (await tx.query<AllocationFact & { domains: string[] }>("SELECT a.id,a.transaction_id,a.purchase_line_id,a.refund_of_allocation_id,a.amount,r.status,ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.confirmed ORDER BY d.domain) AS domains FROM lp2.allocations a JOIN lp2.records r USING(owner_id,id) WHERE a.owner_id=$1 AND r.status='active'", [owner])).rows;
      const buckets = { single_domain: BigInt(0), unclassified_assigned: BigInt(0), multi_domain_unallocated: BigInt(0), amount_unallocated: BigInt(0) }; const by_domain: Record<string, bigint> = {}; let total = BigInt(0); let unknown_account_amount = BigInt(0);
      for (const t of transactions) {
        const sign = t.kind === "refund" ? BigInt(-1) : BigInt(1); const amount = BigInt(t.amount); total += sign * amount; if (!t.account_id) unknown_account_amount += sign * amount;
        let assigned = BigInt(0); for (const a of allocations.filter(a => a.transaction_id === t.id)) { const n = sign * BigInt(a.amount); assigned += BigInt(a.amount); if (a.domains.length === 1) { buckets.single_domain += n; by_domain[a.domains[0]] = (by_domain[a.domains[0]] ?? BigInt(0)) + n; } else if (a.domains.length === 0) buckets.unclassified_assigned += n; else buckets.multi_domain_unallocated += n; }
        buckets.amount_unallocated += sign * (amount - assigned);
      }
      if (![total, unknown_account_amount, ...Object.values(buckets), ...Object.values(by_domain)].every(v => v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER))) fail("summary_overflow", "集計金額が扱える範囲を超えています。", 422);
      return { total: Number(total), unknown_account_amount: Number(unknown_account_amount), buckets: { single_domain: Number(buckets.single_domain), unclassified_assigned: Number(buckets.unclassified_assigned), multi_domain_unallocated: Number(buckets.multi_domain_unallocated), amount_unallocated: Number(buckets.amount_unallocated) }, by_domain: Object.fromEntries(Object.entries(by_domain).map(([k, v]) => [k, Number(v)])) };
    });
  }
}
