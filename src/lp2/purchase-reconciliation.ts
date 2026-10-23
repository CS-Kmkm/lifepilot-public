import { createHash } from "node:crypto";
import { reconciliationContent, reconciliationCommand, type PurchaseReconciliationContent, type PurchaseReconciliationPreview } from "../contracts/lp2-purchase-reconciliation";
import { assertRevisions, canonical, fail, parse, registerRecord, runCommand } from "./kernel";
import { assertRevisable } from "./fields";
import { Lp2Service } from "./service";
import { anchorRows, bumpStates, checkedAnchor, confirmDomains, insertMovement, observationRefOf, productRefOf, projectionFacts, stateRefOf, stateRows } from "./inventory-store";
import { project } from "./inventory-projection";
import { quantityToScaled } from "./quantities";
import { purchaseAmounts } from "./purchase-amounts";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";
import type { StockPosition } from "../contracts/lp2-inventory";
type Receipt = { id: string; purchase_line_id: string; product_id: string; quantity: number | null; position_kind: StockPosition["kind"]; anchor_observation_id: string | null; coverage_revision: number; introduction_revision: number };
const uniqueRefs = (refs: RecordRef[]) => [...new Map(refs.map(r => [r.id, r])).values()].sort((a,b) => a.id.localeCompare(b.id));
const conflict = (message: string): never => fail("inventory_reconciliation_required", message);
const sum = (values: number[]) => values.reduce((n, v) => n + BigInt(v), 0n);
function snapshot(store: Lp2Store, tx: SqlConnection): Lp2Store { return { initialize: async () => {}, close: async () => {}, transact: async () => fail("read_only", "読み取り専用です。"), read: async (_owner, fn) => fn(tx), query: async (_owner, sql, values) => tx.query(sql, values) }; }
/**
 * Observed or refunded Purchase correction/cancellation. Every old active line is mapped once to a replacement or removed;
 * a same-Product receiving replacement supersedes the old receipt keeping its cohort, position and anchor. Refunds keep
 * their amounts: their allocations move to the replacement of the line they refunded, and the expense may not fall below
 * what was refunded, posted to accounts or matched to bills. Nothing posted, matched or proved is changed silently:
 * such a correction is refused with the record to change first.
 */
export class Lp2PurchaseReconciliationService {
  constructor(private readonly store: Lp2Store) {}
  async preview(owner: string, raw: unknown) { const c = parse(reconciliationContent, raw); return this.store.read(owner, async tx => (await this.prepare(tx, owner, c)).preview); }
  private async prepare(tx: SqlConnection, owner: string, c: PurchaseReconciliationContent) {
    const facts = await new Lp2Service(snapshot(this.store, tx)).getPurchase(owner, c.purchase_id);
    assertRevisions(facts.refs, c.basis_refs);
    const lines = facts.lines.filter(l => l.status === "active"), transactions = facts.transactions.filter(t => t.status === "active"), allocations = facts.allocations.filter(a => a.status === "active");
    const expenses = transactions.filter(t => t.kind === "expense"), expense = expenses[0];
    const refunds = transactions.filter(t => t.kind === "refund");
    if (facts.purchase.status !== "active" || expenses.length !== 1 || refunds.some(r => r.refund_of !== expense.id) || expenses.length + refunds.length !== transactions.length) conflict("取消済み・複数支払の購入は、この照合では変更できません。");
    const refundIds = new Set(refunds.map(r => r.id)), refundAllocations = allocations.filter(a => refundIds.has(a.transaction_id));
    const money = (await tx.query<{ id: string; type: string; revision: number; transaction_id: string; amount: number; kind: "posting" | "match" }>(`SELECT p.id,'account_posting' AS type,r.revision,p.transaction_id,p.amount,'posting' AS kind FROM lp2.account_postings p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1 AND p.transaction_id=ANY($2::uuid[]) AND r.status='active'
      UNION ALL SELECT m.id,'bill_match',r.revision,m.transaction_id,m.amount,'match' FROM lp2.bill_matches m JOIN lp2.records r USING(owner_id,id) WHERE m.owner_id=$1 AND m.transaction_id=ANY($2::uuid[]) AND r.status='active' ORDER BY 1`, [owner, transactions.map(t => t.id)])).rows;
    const posted = sum(money.filter(m => m.kind === "posting" && m.transaction_id === expense.id).map(m => Number(m.amount))), matched = sum(money.filter(m => m.kind === "match").map(m => Number(m.amount)));
    const refunded = sum(refunds.map(r => r.amount));
    const proof = await tx.query("SELECT 1 FROM lp2.owned_items t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.purchase_line_id=ANY($2::uuid[]) AND r.status='active' LIMIT 1", [owner, lines.map(l => l.id)]);
    if (proof.rows.length) fail("acquisition_proof_conflict", "所有物の取得元を確認・解除してから購入を照合してください。");
    const receipts = (await tx.query<Receipt>(`SELECT m.id,m.purchase_line_id,m.product_id,m.quantity::float8,m.position_kind,m.anchor_observation_id,m.coverage_revision,m.introduction_revision FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.purchase_line_id WHERE m.owner_id=$1 AND l.purchase_id=$2 AND r.status='active' ORDER BY m.id`, [owner,c.purchase_id])).rows;
    const replacements = c.action === "correct" ? c.lines : [];
    const selected = replacements.flatMap(l => l.replaces_line_id ? [l.replaces_line_id] : []), removed = c.removed_line_ids;
    const complete = [...selected, ...removed];
    if (new Set(complete).size !== complete.length || complete.length !== lines.length || complete.some(id => !lines.some(l => l.id === id))) conflict("元の各明細を1回ずつ差替え先または削除へ明示的に対応付けてください。分割・統合はこの照合では扱えません。");
    if (c.action === "cancel" && removed.length !== lines.length) conflict("取消する元明細をすべて確認してください。");
    // The paid total, when given, is the expense; the lines share it as in an ordinary purchase (purchase-amounts.ts).
    const amounts = c.action === "cancel" ? { amount: 0, allocations: [] as number[] } : purchaseAmounts(c.lines.map(l => l.amount), c.paid_total);
    const total = BigInt(amounts.amount);
    if (c.action === "cancel") {
      if (money.some(m => m.kind === "posting")) conflict("口座に記帳した支払い・返金があります。購入の取消では記帳を変更しません。口座の記帳を確認してください。");
      if (matched > 0n) conflict("請求に照合した支払いです。請求の照合を解除してから取り消してください。");
    } else {
      if (total < refunded) conflict("返金済みの額より少ない金額には訂正できません。");
      if (total < posted) conflict("口座に記帳した額より少ない金額には訂正できません。");
      if (matched > total - refunded) conflict("請求に照合した額を下回ります。請求の照合を解除してから訂正してください。");
    }
    const states = await stateRows(tx, owner, [...receipts.map(m => m.product_id), ...replacements.map(l => l.product_id)]);
    const anchors = await anchorRows(tx, owner, replacements.flatMap(l => l.stock_position?.kind === "after_observation" ? [l.stock_position.observation_id] : []));
    const retired = new Set((await tx.query<{ product_id: string }>("SELECT product_id FROM lp2.product_lifecycle WHERE owner_id=$1 AND retired AND product_id=ANY($2::uuid[])", [owner, replacements.map(l => l.product_id)])).rows.map(r => r.product_id));
    const plans = replacements.map((l, index) => {
      const product = states.get(l.product_id); if (!product || product.product_status !== "active") return fail("not_found", "差替え先の品目が見つかりません。",404);
      if (retired.has(l.product_id) && !lines.some(old => old.product_id === l.product_id)) fail("product_lifecycle_conflict", "使用終了・統合済みの品目は新しい明細に使えません。統合先の品目を選んでください。");
      if (l.stock_effect === "receive" && product.product_kind === "durable") fail("invalid_stock_effect", "耐久品は入庫できません。",422);
      if (l.stock_effect === "none" && l.stock_position) conflict("入庫しない明細に在庫位置は指定できません。");
      const previous = receipts.find(m => m.purchase_line_id === l.replaces_line_id), inherits = !!previous && previous.product_id === l.product_id && l.stock_effect === "receive";
      const oldPosition: StockPosition | undefined = previous && (previous.position_kind === "after_observation" ? { kind: "after_observation", observation_id: previous.anchor_observation_id! } : { kind: previous.position_kind });
      if (inherits && l.stock_position && canonical(l.stock_position) !== canonical(oldPosition)) conflict("同じ品目の差替えは元の残量確認との関係を保持します。位置変更は別の照合が必要です。");
      if (l.stock_effect === "receive" && !inherits && !l.stock_position) conflict("新しい入庫先の残量確認との関係を明示してください。");
      const position = inherits ? oldPosition! : l.stock_position;
      if (position && !inherits) checkedAnchor(anchors.has(position.kind === "after_observation" ? position.observation_id : "") ? anchors : new Map(), position, l.product_id);
      return { line:l, index, product, previous: inherits ? previous! : null, position };
    });
    // A refund keeps its amount and moves with the line it refunded; a removed line cannot take its refund away.
    const moves = refundAllocations.map(r => {
      const original = allocations.find(a => a.id === r.refund_of_allocation_id), plan = original && plans.find(p => p.line.replaces_line_id === original.purchase_line_id);
      if (c.action === "correct" && !plan) conflict("返金を配分した明細は削除できません。差替え先の明細を指定してください。");
      return { refund: r, plan: plan ?? null };
    });
    for (const p of plans) if (sum(moves.filter(m => m.plan === p).map(m => m.refund.amount)) > BigInt(amounts.allocations[p.index])) conflict("返金済みの額が訂正後の明細に配分する金額を超えます。");
    const affected = [...new Map([...receipts.map(m => states.get(m.product_id)!), ...plans.filter(p => p.line.stock_effect === "receive").map(p => p.product)].map(s => [s.product_id,s])).values()];
    const allAnchors = await anchorRows(tx, owner, [...receipts.flatMap(m => m.anchor_observation_id ? [m.anchor_observation_id] : []), ...plans.flatMap(p => p.position?.kind === "after_observation" ? [p.position.observation_id] : [])]);
    const projection = await projectionFacts(tx, owner, affected.map(s => s.product_id));
    const refs = [...facts.refs, ...plans.map(p => productRefOf(p.product)), ...affected.map(stateRefOf), ...[...allAnchors.values()].map(observationRefOf), ...money.map(m => ({ type: m.type, id: m.id, revision: m.revision }))];
    const observations = (await tx.query<{ id: string; revision: number }>("SELECT o.id,r.revision FROM lp2.stock_observations o JOIN lp2.records r USING(owner_id,id) WHERE o.owner_id=$1 AND o.product_id=ANY($2::uuid[])",[owner,affected.map(s => s.product_id)])).rows;
    observations.forEach(o => refs.push({ type:"stock_observation",id:o.id,revision:o.revision }));
    const inventory = affected.map(s => {
      const data = projection.get(s.product_id)!;
      const movements = data.movements.filter(m => !receipts.some(r => r.id === m.id));
      for (const p of plans.filter(p => p.line.stock_effect === "receive" && p.product.product_id === s.product_id)) movements.push({ id: `proposed:${p.index}`, kind:"receive", quantity:p.line.quantity === null ? null : quantityToScaled(p.line.quantity)!, position_kind:p.position!.kind, anchor_sequence:p.position!.kind === "after_observation" ? allAnchors.get(p.position!.observation_id)!.sequence : null, coverage_revision:p.previous?.coverage_revision ?? s.state_revision!+1 });
      return { product_id:s.product_id,name:s.name,unit:s.unit,before:project(data.observations,data.movements),after:project(data.observations,movements) };
    });
    const mapping = [...plans.map(p => ({old_line_id:p.line.replaces_line_id,new_index:p.index,product_id:p.line.product_id,preserve_cohort:!!p.previous})), ...removed.map(id => ({old_line_id:id,new_index:null,product_id:lines.find(l=>l.id===id)!.product_id,preserve_cohort:false}))];
    const cancelledRefunds = c.action === "cancel" ? refunds : [];
    const result = { refs:uniqueRefs(refs), money:{ before:expense.amount, after:Number(total), refunded:Number(refunded), posted:Number(posted), matched:Number(matched) },
      refunds:{ moved: c.action === "correct" ? moves.length : 0, cancelled: cancelledRefunds.length, cancelled_amount: Number(sum(cancelledRefunds.map(r => r.amount))) }, inventory, mapping,
      warning:"残量確認の値は書き換えません。独立した使用・返品は残ります。元の明細・入庫・返金の配分は履歴として残ります。" };
    const acknowledgement = createHash("sha256").update(canonical({owner,content:c,...result})).digest("hex");
    const preview: PurchaseReconciliationPreview = { ...result, acknowledgement };
    return { facts,lines,expense,refunds,allocations,moves,receipts,plans,affected,preview,amounts };
  }
  reconcile(owner: string, raw: unknown) {
    const input = parse(reconciliationCommand, raw);
    return runCommand(this.store,owner,"purchase.reconcile",input,async tx => {
      const c = input.content, p = await this.prepare(tx,owner,c); assertRevisions(p.preview.refs,input.expected_revisions);
      if (p.preview.acknowledgement !== input.impact_acknowledgement) fail("impact_changed","在庫と金額への影響を確認し直してください。");
      const retire = [...p.lines.map(l=>l.id),...p.receipts.map(m=>m.id),...p.allocations.map(a=>a.id), ...(c.action === "cancel" ? p.refunds.map(r => r.id) : [])];
      const bumped = c.action === "correct" ? [c.purchase_id, p.expense.id, ...p.refunds.filter(r => p.moves.some(m => m.refund.transaction_id === r.id)).map(r => r.id)] : [c.purchase_id, p.expense.id];
      // Every revision this command raises is checked before any write, so exhaustion is a settled refusal.
      for (const r of p.preview.refs.filter(r => retire.includes(r.id) || bumped.includes(r.id))) assertRevisable(r.revision);
      const revisions = await bumpStates(tx,owner,p.affected);
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,retire]);
      const created = new Map<number, { line: string; allocation: string }>();
      for (const plan of p.plans) {
        const l = plan.line, id = await registerRecord(tx,owner,"purchase_line");
        await tx.query("INSERT INTO lp2.purchase_lines(owner_id,id,purchase_id,product_id,quantity,amount,stock_effect) VALUES($1,$2,$3,$4,$5,$6,$7)",[owner,id,c.purchase_id,l.product_id,l.quantity,l.amount,l.stock_effect]);
        await confirmDomains(tx,owner,id,l.domains);
        if (l.replaces_line_id) await tx.query("INSERT INTO lp2.purchase_line_replacements(owner_id,purchase_id,old_line_id,new_line_id) VALUES($1,$2,$3,$4)",[owner,c.purchase_id,l.replaces_line_id,id]);
        const allocation = await registerRecord(tx,owner,"allocation");
        await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount) VALUES($1,$2,$3,$4,$5)",[owner,allocation,p.expense.id,id,p.amounts.allocations[plan.index]]); await confirmDomains(tx,owner,allocation,l.domains);
        if (l.stock_effect === "receive") await insertMovement(tx,owner,{product_id:l.product_id,kind:"receive",quantity:l.quantity,position:plan.position!,introduction_revision:revisions.get(l.product_id)!,coverage_revision:plan.previous?.coverage_revision ?? revisions.get(l.product_id)!,purchase_line_id:id,supersedes_id:plan.previous?.id,occurred_on:null,domains:l.domains});
        created.set(plan.index, { line: id, allocation });
      }
      if (c.action === "correct") for (const move of p.moves) {
        const target = created.get(move.plan!.index)!, id = await registerRecord(tx,owner,"allocation");
        await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount,refund_of_allocation_id) VALUES($1,$2,$3,$4,$5,$6)",[owner,id,move.refund.transaction_id,target.line,move.refund.amount,target.allocation]);
        await confirmDomains(tx,owner,id,move.plan!.line.domains);
      }
      for (const id of c.removed_line_ids) await tx.query("INSERT INTO lp2.purchase_line_replacements(owner_id,purchase_id,old_line_id,new_line_id) VALUES($1,$2,$3,NULL)",[owner,c.purchase_id,id]);
      if (c.action === "correct") {
        await tx.query("UPDATE lp2.purchases SET title=$3,purchased_on=$4 WHERE owner_id=$1 AND id=$2",[owner,c.purchase_id,c.title,c.purchased_on]);
        await tx.query("UPDATE lp2.transactions SET amount=$3 WHERE owner_id=$1 AND id=$2",[owner,p.expense.id,p.preview.money.after]);
        await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,bumped]);
      } else await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,bumped]);
      return {purchase_id:c.purchase_id,transaction_id:p.expense.id,refs:(await new Lp2Service(snapshot(this.store,tx)).getPurchase(owner,c.purchase_id)).refs,inventory_refs:p.affected.map(s=>({type:"inventory_state",id:s.state_id!,revision:revisions.get(s.product_id)!}))};
    });
  }
}
