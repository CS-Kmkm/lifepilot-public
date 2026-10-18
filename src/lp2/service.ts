import { quantityToScaled } from "./schema";
import { z } from "zod";
import { DomainError } from "../contracts/domain";
import { domains, type Lp2Store, type RecordRef, type SqlConnection } from "./types";
import { assertRevisions, compare, expectedRevisions, fail, operationKey, operationResult, parse, registerRecord, requestLabels, runCommand, text, uuid, type RequestLabel } from "./kernel";

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const line = z.object({ product_id: uuid.optional(), name: text(500), unit: text(100), product_kind: z.enum(["material", "prepared", "durable"]), quantity: z.number().finite().positive().refine(v => quantityToScaled(v) !== null).nullable(), amount: money, domains: z.array(z.enum(domains)).max(7).transform(v => [...new Set(v)].sort()) }).strict();
const purchaseFields = { operation_key: operationKey, title: text(500), purchased_on: z.iso.date().nullable(), lines: z.array(line).min(1).max(200) };
export const purchaseInputSchema = z.object(purchaseFields).strict();
export const correctPurchaseInputSchema = z.object({ ...purchaseFields, purchase_id: uuid, expected_revisions: expectedRevisions }).strict();
export const cancelPurchaseInputSchema = z.object({ operation_key: operationKey, purchase_id: uuid, expected_revisions: expectedRevisions }).strict();
export const refundInputSchema = z.object({ operation_key: operationKey, transaction_id: uuid, amount: money.refine(v => v > 0), allocations: z.array(z.object({ allocation_id: uuid, amount: money.refine(v => v > 0) }).strict()).max(200).transform(v => [...v].sort((a, b) => compare(a.allocation_id, b.allocation_id))).optional(), expected_revisions: expectedRevisions }).strict();
type PurchaseInput = z.infer<typeof purchaseInputSchema>;
interface Result { purchase_id: string; transaction_id: string; refs: RecordRef[] }
interface Metadata { id: string; record_type: string; revision: number; status: string }
interface LineFact { status: string; id: string; purchase_id: string; product_id: string; quantity: number | string | null; amount: number | string; name: string; unit: string; product_kind: string; domains: string[] }
interface TransactionFact { status: string; id: string; purchase_id: string; account_id: string | null; kind: string; amount: number | string; refund_of: string | null }
interface AllocationFact { status: string; id: string; transaction_id: string; purchase_line_id: string; refund_of_allocation_id: string | null; amount: number | string }
interface MovementFact { status: string; id: string; product_id: string; purchase_line_id: string; quantity: number | string }
function total(lines: PurchaseInput["lines"]): number { const sum = lines.reduce((n, l) => n + l.amount, 0); if (!Number.isSafeInteger(sum)) fail("invalid_amount", "合計金額が扱える範囲を超えています。", 422); return sum; }

export class Lp2Service {
  constructor(private readonly store: Lp2Store) {}
  private command(owner: string, kind: RequestLabel, input: { operation_key: string }, work: (tx: SqlConnection) => Promise<Result>): Promise<Result> { return runCommand(this.store, owner, kind, input, work); }
  private record(tx: SqlConnection, owner: string, type: string): Promise<string> { return registerRecord(tx, owner, type); }
  private async facts(tx: SqlConnection, owner: string, id: string, includeCancelled = false) {
    const purchase = (await tx.query<{ id: string; title: string; purchased_on: string | null; status: string }>("SELECT p.id,p.title,p.purchased_on::text AS purchased_on,r.status FROM lp2.purchases p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1 AND p.id=$2", [owner, id])).rows[0];
    if (!purchase) fail("not_found", "購入が見つかりません。", 404);
    const lines = (await tx.query<LineFact>("SELECT l.id,l.purchase_id,l.product_id,l.quantity,l.amount,r.status,p.name,p.unit,p.product_kind,ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=l.owner_id AND d.record_id=l.id AND d.confirmed ORDER BY d.domain) AS domains FROM lp2.purchase_lines l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.id WHERE l.owner_id=$1 AND l.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY l.id", [owner, id, includeCancelled])).rows;
    const transactions = (await tx.query<TransactionFact>("SELECT t.id,t.purchase_id,t.account_id,t.kind,t.amount,t.refund_of,r.status FROM lp2.transactions t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY t.id", [owner, id, includeCancelled])).rows;
    const allocations = (await tx.query<AllocationFact>("SELECT a.id,a.transaction_id,a.purchase_line_id,a.refund_of_allocation_id,a.amount,r.status FROM lp2.allocations a JOIN lp2.transactions t ON t.owner_id=a.owner_id AND t.id=a.transaction_id JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id WHERE a.owner_id=$1 AND t.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY a.id", [owner, id, includeCancelled])).rows;
    const stock_movements = (await tx.query<MovementFact>("SELECT m.id,m.product_id,m.purchase_line_id,m.quantity,r.status FROM lp2.stock_movements m JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.purchase_line_id JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND l.purchase_id=$2 AND (r.status='active' OR $3::boolean) ORDER BY m.id", [owner, id, includeCancelled])).rows;
    const ids = [...new Set([id, ...lines.filter(l => l.status === "active").flatMap(l => [l.id, l.product_id]), ...transactions.filter(t => t.status === "active").flatMap(t => [t.id, ...(t.account_id ? [t.account_id] : [])]), ...allocations.filter(a => a.status === "active").map(a => a.id), ...stock_movements.filter(m => m.status === "active").map(m => m.id)])];
    const records = (await tx.query<Metadata>("SELECT id,record_type,revision,status FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [owner, ids])).rows;
    const refs = records.filter(r => r.status === "active" || r.id === id).map(r => ({ type: r.record_type, id: r.id, revision: r.revision }));
    return { purchase, lines: lines.map(l => ({ ...l, quantity: l.quantity === null ? null : Number(l.quantity), amount: Number(l.amount) })), transactions: transactions.map(t => ({ ...t, amount: Number(t.amount) })), allocations: allocations.map(a => ({ ...a, amount: Number(a.amount) })), stock_movements: stock_movements.map(m => ({ ...m, quantity: Number(m.quantity) })), refs };
  }
  private revisions(actual: RecordRef[], supplied: RecordRef[]) { assertRevisions(actual, supplied); }
  private async addLines(tx: SqlConnection, owner: string, purchase: string, transaction: string, lines: PurchaseInput["lines"]) {
    for (const l of lines) {
      let product = l.product_id;
      if (product) {
        const existing = (await tx.query<{ name: string; unit: string; product_kind: string }>("SELECT p.name,p.unit,p.product_kind FROM lp2.products p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1 AND p.id=$2 AND r.status='active'", [owner, product])).rows[0];
        if (!existing) fail("not_found", "商品が見つかりません。", 404);
        if (existing.name !== l.name || existing.unit !== l.unit || existing.product_kind !== l.product_kind) fail("product_conflict", "既存商品の名前・単位・種類を確認してください。");
      } else { product = await this.record(tx, owner, "product"); await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,$3,$4,$5)", [owner, product, l.name, l.unit, l.product_kind]); }
      const lineId = await this.record(tx, owner, "purchase_line");
      await tx.query("INSERT INTO lp2.purchase_lines(owner_id,id,purchase_id,product_id,quantity,amount) VALUES($1,$2,$3,$4,$5,$6)", [owner, lineId, purchase, product, l.quantity, l.amount]);
      const allocation = await this.record(tx, owner, "allocation");
      await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount) VALUES($1,$2,$3,$4,$5)", [owner, allocation, transaction, lineId, l.amount]);
      for (const domain of l.domains) for (const record of [lineId, allocation]) await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,$3,'user',true)", [owner, record, domain]);
      if (l.quantity !== null && l.product_kind !== "durable") { const movement = await this.record(tx, owner, "stock_movement"); await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,purchase_line_id,quantity) VALUES($1,$2,$3,$4,$5)", [owner, movement, product, lineId, l.quantity]); }
    }
  }
  async createPurchase(owner: string, raw: unknown): Promise<Result> {
    const input = parse(purchaseInputSchema, raw); const amount = total(input.lines);
    return this.command(owner, requestLabels["purchase.create"], input, async tx => {
      const purchase = await this.record(tx, owner, "purchase"); await tx.query("INSERT INTO lp2.purchases(owner_id,id,title,purchased_on) VALUES($1,$2,$3,$4)", [owner, purchase, input.title, input.purchased_on]);
      const transaction = await this.record(tx, owner, "transaction"); await tx.query("INSERT INTO lp2.transactions(owner_id,id,purchase_id,account_id,kind,amount,refund_of) VALUES($1,$2,$3,NULL,'expense',$4,NULL)", [owner, transaction, purchase, amount]);
      await this.addLines(tx, owner, purchase, transaction, input.lines);
      return { purchase_id: purchase, transaction_id: transaction, refs: (await this.facts(tx, owner, purchase)).refs };
    });
  }
  private async editable(tx: SqlConnection, owner: string, purchase: string, expected: RecordRef[]) {
    const facts = await this.facts(tx, owner, purchase); this.revisions(facts.refs, expected);
    if (facts.purchase.status !== "active" || facts.transactions.length !== 1 || facts.transactions[0].kind !== "expense") fail("purchase_conflict", "購入は取消済みか、返金などの後続取引があります。");
    const products = [...new Set(facts.lines.map(l => l.product_id))];
    const outside = (await tx.query<{ id: string }>("SELECT m.id FROM lp2.stock_movements m JOIN lp2.records r USING(owner_id,id) WHERE m.owner_id=$1 AND m.product_id=ANY($2::uuid[]) AND r.status='active' AND NOT(m.id=ANY($3::uuid[])) AND (m.quantity<0 OR m.purchase_line_id IS NULL) LIMIT 1", [owner, products, facts.stock_movements.map(m => m.id)])).rows;
    if (outside.length) fail("stock_conflict", "消費・在庫調整への影響を確認してから訂正してください。");
    return facts;
  }
  private async nonnegative(tx: SqlConnection, owner: string, products: string[]) {
    const invalid = (await tx.query<{ product_id: string }>("SELECT m.product_id FROM lp2.stock_movements m JOIN lp2.records r USING(owner_id,id) WHERE m.owner_id=$1 AND m.product_id=ANY($2::uuid[]) AND r.status='active' GROUP BY m.product_id HAVING sum(m.quantity)<0 OR sum(m.quantity)>='Infinity'::float8", [owner, products])).rows;
    if (invalid.length) fail("stock_conflict", "訂正後の在庫量を確認してください。");
  }
  private async retire(tx: SqlConnection, owner: string, ids: string[]) { await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, ids]); }
  async correctPurchase(owner: string, raw: unknown): Promise<Result> {
    const input = parse(correctPurchaseInputSchema, raw); const amount = total(input.lines);
    return this.command(owner, requestLabels["purchase.correct"], input, async tx => {
      const old = await this.editable(tx, owner, input.purchase_id, input.expected_revisions); const transaction = old.transactions[0].id;
      const proof = await tx.query("SELECT 1 FROM lp2.owned_items t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.purchase_line_id=ANY($2::uuid[]) AND r.status='active' LIMIT 1", [owner, old.lines.map(line => line.id)]);
      if (proof.rows.length) fail("acquisition_proof_conflict", "この購入明細は所有物の取得元です。所有物の取得元を確認・解除してから購入を訂正してください。購入の取消は取得元の履歴を保持します。");
      await this.retire(tx, owner, [...old.lines.map(l => l.id), ...old.stock_movements.map(m => m.id), ...old.allocations.map(a => a.id)]);
      await tx.query("UPDATE lp2.purchases SET title=$3,purchased_on=$4 WHERE owner_id=$1 AND id=$2", [owner, input.purchase_id, input.title, input.purchased_on]);
      await tx.query("UPDATE lp2.transactions SET amount=$3 WHERE owner_id=$1 AND id=$2", [owner, transaction, amount]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [input.purchase_id, transaction]]);
      await this.addLines(tx, owner, input.purchase_id, transaction, input.lines);
      const replacement = await this.facts(tx, owner, input.purchase_id);
      await this.nonnegative(tx, owner, [...old.lines.map(l => l.product_id), ...replacement.lines.map(l => l.product_id)]);
      return { purchase_id: input.purchase_id, transaction_id: transaction, refs: (await this.facts(tx, owner, input.purchase_id)).refs };
    });
  }
  async cancelPurchase(owner: string, raw: unknown): Promise<Result> {
    const input = parse(cancelPurchaseInputSchema, raw);
    return this.command(owner, requestLabels["purchase.cancel"], input, async tx => {
      const old = await this.editable(tx, owner, input.purchase_id, input.expected_revisions);
      const ids = old.refs.filter(r => !["product", "account"].includes(r.type)).map(r => r.id); await this.retire(tx, owner, ids);
      await this.nonnegative(tx, owner, old.lines.map(l => l.product_id));
      const changed = (await tx.query<Metadata>("SELECT id,record_type,revision FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [owner, ids])).rows;
      return { purchase_id: input.purchase_id, transaction_id: old.transactions[0].id, refs: changed.map(r => ({ type: r.record_type, id: r.id, revision: r.revision })) };
    });
  }
  async refund(owner: string, raw: unknown): Promise<Result> {
    const input = parse(refundInputSchema, raw);
    return this.command(owner, requestLabels["transaction.refund"], input, async tx => {
      const original = (await tx.query<TransactionFact>("SELECT t.id,t.purchase_id,t.account_id,t.kind,t.amount,t.refund_of,r.status FROM lp2.transactions t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2 AND t.kind='expense' AND r.status='active'", [owner, input.transaction_id])).rows[0];
      if (!original) fail("not_found", "元の支払いが見つかりません。", 404);
      if (!original.purchase_id) fail("unsupported_refund", "購入に関連する支払いのみ返金できます。", 422);
      const facts = await this.facts(tx, owner, original.purchase_id); this.revisions(facts.refs, input.expected_revisions);
      const refunded = facts.transactions.filter(t => t.refund_of === original.id).reduce((n, t) => n + t.amount, 0);
      if (input.amount > Number(original.amount) - refunded) fail("refund_exceeds_original", "返金の合計が元の支払いを超えています。");
      const id = await this.record(tx, owner, "transaction");
      await tx.query("INSERT INTO lp2.transactions(owner_id,id,purchase_id,account_id,kind,amount,refund_of) VALUES($1,$2,$3,$4,'refund',$5,$6)", [owner, id, original.purchase_id, original.account_id, input.amount, original.id]);
      const selected = input.allocations ?? [];
      if (new Set(selected.map(a => a.allocation_id)).size !== selected.length || (input.allocations && selected.reduce((n, a) => n + a.amount, 0) !== input.amount)) fail("invalid_refund_allocation", "返金配分の合計と対象を確認してください。", 422);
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
      return { purchase_id: original.purchase_id, transaction_id: id, refs: (await this.facts(tx, owner, original.purchase_id)).refs };
    });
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
