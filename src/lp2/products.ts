import { Lp2ProductLifecycleService } from "./product-lifecycle";
import { z } from "zod";
import { trackingModes } from "../contracts/lp2-inventory";
import { productKinds, type ProductDto, type ProductPage } from "../contracts/lp2-products";
import { decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint } from "./contexts";
import { domainList } from "./fields";
import { confirmDomains, createInventoryState } from "./inventory-store";
import { fail, operationKey, parse, registerRecord, requestLabels, runCommand, text, uuid } from "./kernel";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

const listInput = z.object({
  status: z.enum(["active", "cancelled", "all"]).default("active"), q: text(100).optional(),
  kind: z.enum(productKinds).optional(), limit: z.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
  // purchase: canonical Products a new acquisition may name. stock: every ledger identity whose own stock can still be
  // used or observed, retired and merged ones included under their own ID and labelled with their canonical Product.
  purpose: z.enum(["purchase", "stock"]).default("purchase"),
}).strict();
/**
 * A standalone Product: no purchase, payment or stock fact is invented. A consumable gets its inventory state
 * in the same transaction, tracked unless catalog_only is chosen; a durable gets none and accepts no tracking.
 */
export const createProductInput = z.object({ operation_key: operationKey, name: text(500), unit: text(100), product_kind: z.enum(productKinds), domains: domainList.default([]), tracking: z.enum(trackingModes).optional() }).strict();
export interface ProductCreateResult { product_id: string; inventory_state_id: string | null; refs: RecordRef[] }
type Row = Omit<ProductDto, "ref" | "lifecycle"> & { revision: number; retired: boolean | null; canonical_id: string | null; canonical_name: string | null };
const select = `SELECT p.id,p.name,p.unit,p.product_kind,r.status,r.revision,l.retired,l.canonical_id,c.name AS canonical_name FROM lp2.products p JOIN lp2.records r USING(owner_id,id)
 LEFT JOIN lp2.product_lifecycle l ON l.owner_id=p.owner_id AND l.product_id=p.id LEFT JOIN lp2.products c ON c.owner_id=l.owner_id AND c.id=l.canonical_id`;
const dto = ({ revision, retired, canonical_id, canonical_name, ...row }: Row): ProductDto => ({ ...row, ref: { type: "product", id: row.id, revision },
  lifecycle: { retired: retired ?? false, canonical: canonical_id ? { id: canonical_id, name: canonical_name! } : null } });
export class Lp2ProductService {
  constructor(private readonly store: Lp2Store) {}
  lifecycle(owner: string, raw: unknown) { return new Lp2ProductLifecycleService(this.store).apply(owner, raw); }
  async createProduct(owner: string, raw: unknown): Promise<ProductCreateResult> {
    const input = parse(createProductInput, raw);
    if (input.product_kind === "durable" && input.tracking) fail("invalid_input", "衣服・耐久品は在庫の管理対象にできません。", 422);
    return runCommand(this.store, owner, requestLabels["product.create"], input, async tx => {
      const id = await registerRecord(tx, owner, "product");
      await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,$3,$4,$5)", [owner, id, input.name, input.unit, input.product_kind]);
      await confirmDomains(tx, owner, id, input.domains);
      const state = input.product_kind === "durable" ? null : await createInventoryState(tx, owner, id, input.tracking ?? "tracked");
      return { product_id: id, inventory_state_id: state?.id ?? null, refs: [{ type: "product", id, revision: 1 }, ...(state ? [state] : [])] };
    });
  }
  async getProduct(owner: string, rawId: unknown): Promise<ProductDto> {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const row = (await tx.query<Row>(`${select} WHERE p.owner_id=$1 AND p.id=$2`, [owner, id])).rows[0];
      if (!row) return fail("not_found", "品目が見つかりません。", 404);
      return dto(row);
    });
  }
  async listProducts(owner: string, raw: unknown): Promise<ProductPage> {
    const { cursor, ...query } = parse(listInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "products", ...query });
    const after = decodePlanningCursor(cursor, fingerprint);
    return this.store.read(owner, async (tx: SqlConnection) => {
      const where = "p.owner_id=$1 AND ($2<>'active' OR $5='stock' OR NOT EXISTS(SELECT 1 FROM lp2.product_lifecycle l WHERE l.owner_id=p.owner_id AND l.product_id=p.id AND l.retired)) AND ($2='all' OR r.status=$2) AND ($3::text IS NULL OR strpos(lower(p.name),lower($3))>0 OR EXISTS(SELECT 1 FROM lp2.product_lifecycle al JOIN lp2.products ap ON ap.owner_id=al.owner_id AND ap.id=al.product_id WHERE al.owner_id=p.owner_id AND al.canonical_id=p.id AND strpos(lower(ap.name),lower($3))>0)) AND ($4::text IS NULL OR p.product_kind=$4)";
      const args = [owner, query.status, query.q ?? null, query.kind ?? null, query.purpose];
      const total = Number((await tx.query<{ total: string }>(`SELECT count(*)::text AS total FROM lp2.products p JOIN lp2.records r USING(owner_id,id) WHERE ${where}`, args)).rows[0].total);
      const rows = (await tx.query<Row>(`${select} WHERE ${where} AND ($6::uuid IS NULL OR p.id>$6::uuid) ORDER BY p.id LIMIT $7`, [...args, after, query.limit + 1])).rows;
      const has_more = rows.length > query.limit, items = rows.slice(0, query.limit).map(dto);
      return { items, total, has_more, next_cursor: has_more ? encodePlanningCursor(fingerprint, items.at(-1)!.id) : null };
    });
  }
}
