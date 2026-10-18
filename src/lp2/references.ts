import { z } from "zod";
import type { ReferencePage, ReferencePurchaseDto, ReferenceTransactionDto, TransactionReferenceView } from "../contracts/lp2-references";
import { decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint } from "./contexts";
import { fail, parse, text, uuid } from "./kernel";
import { checkLocalDate } from "./time";
import type { Lp2Store } from "./types";

const date = z.string().max(10).transform(checkLocalDate);
const filters = {
  status: z.enum(["active", "cancelled", "all"]).default("active"), q: text(100).optional(),
  from: date.optional(), to: date.optional(), undated: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(30), cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
};
const period = (value: { from?: string; to?: string; undated?: boolean }) => !(value.from && value.to && value.from > value.to) && !(value.undated === true && (value.from || value.to));
export const referencePurchaseQuery = z.object(filters).strict().refine(period);
export const referenceTransactionQuery = z.object({ ...filters, kind: z.enum(["income", "expense", "refund", "transfer"]).optional(), purchase_id: uuid.optional() }).strict().refine(period);
const purchaseColumns = "p.id,'purchase' AS type,r.revision,r.status,r.certainty,r.source_item_id,p.title,to_char(p.purchased_on,'YYYY-MM-DD') AS purchased_on";
const transactionColumns = "t.id,'transaction' AS type,r.revision,r.status,r.certainty,r.source_item_id,t.kind,t.amount,t.refund_of,t.purchase_id,p.title,to_char(p.purchased_on,'YYYY-MM-DD') AS purchased_on,t.account_id";

/** Read-only canonical references, including cancelled evidence; never another money or stock ledger. */
export class Lp2ReferenceService {
  constructor(private readonly store: Lp2Store) {}
  async purchases(owner: string, raw: unknown = {}): Promise<ReferencePage<ReferencePurchaseDto>> {
    const input = parse(referencePurchaseQuery, raw);
    return this.page<ReferencePurchaseDto>(owner, input, "reference_purchases");
  }
  async transactions(owner: string, raw: unknown = {}): Promise<ReferencePage<ReferenceTransactionDto>> {
    const input = parse(referenceTransactionQuery, raw);
    return this.page<ReferenceTransactionDto>(owner, input, "reference_transactions");
  }
  private async page<T>(owner: string, input: z.infer<typeof referenceTransactionQuery>, family: "reference_purchases" | "reference_transactions"): Promise<ReferencePage<T>> {
    const { cursor, limit } = input;
    const fingerprint = planningQueryFingerprint({ owner, family, status: input.status, q: input.q ?? null, from: input.from ?? null, to: input.to ?? null, undated: input.undated ?? null, kind: input.kind ?? null, purchase_id: input.purchase_id ?? null });
    const after = decodePlanningCursor(cursor, fingerprint);
    return this.store.read(owner, async tx => {
      const values: unknown[] = [owner], where = [family === "reference_purchases" ? "p.owner_id=$1" : "t.owner_id=$1"];
      const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace("?", `$${values.length}`)); };
      if (input.status !== "all") add("r.status=?", input.status);
      if (input.q) add("position(lower(?) in lower(COALESCE(p.title,'')))>0", input.q);
      if (input.undated !== undefined) where.push(input.undated ? "p.purchased_on IS NULL" : "p.purchased_on IS NOT NULL");
      if (input.from) add("p.purchased_on>=?::date", input.from);
      if (input.to) add("p.purchased_on<=?::date", input.to);
      if (family === "reference_transactions" && input.kind) add("t.kind=?", input.kind);
      if (family === "reference_transactions" && input.purchase_id) add("t.purchase_id=?::uuid", input.purchase_id);
      const id = family === "reference_purchases" ? "p.id" : "t.id";
      const from = family === "reference_purchases"
        ? "lp2.purchases p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id"
        : "lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id LEFT JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id";
      const count = (await tx.query<{ count: string }>(`SELECT count(*) FROM ${from} WHERE ${where.join(" AND ")}`, values)).rows[0].count;
      if (after) add(`${id}>?::uuid`, after);
      values.push(limit + 1);
      const rows = (await tx.query<T & { id: string }>(`SELECT ${family === "reference_purchases" ? purchaseColumns : transactionColumns} FROM ${from} WHERE ${where.join(" AND ")} ORDER BY ${id} LIMIT $${values.length}`, values)).rows;
      return { items: rows.slice(0, limit), total_count: Number(count), has_more: rows.length > limit, next_cursor: rows.length > limit ? encodePlanningCursor(fingerprint, rows[limit - 1].id) : null };
    });
  }
  async transaction(owner: string, rawId: string): Promise<TransactionReferenceView> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const transaction = (await tx.query<ReferenceTransactionDto>(`SELECT ${transactionColumns} FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id LEFT JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id WHERE t.owner_id=$1 AND t.id=$2`, [owner, id])).rows[0];
      if (!transaction) fail("not_found", "取引が見つかりません。", 404);
      const purchase = transaction.purchase_id === null ? null : (await tx.query<ReferencePurchaseDto>(`SELECT ${purchaseColumns} FROM lp2.purchases p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE p.owner_id=$1 AND p.id=$2`, [owner, transaction.purchase_id])).rows[0];
      if (purchase === undefined) fail("not_found", "取得元の購入が見つかりません。", 404);
      return { transaction, purchase, refs: [{ type: "transaction", id, revision: transaction.revision }] };
    });
  }
}
