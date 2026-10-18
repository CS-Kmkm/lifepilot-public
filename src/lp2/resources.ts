import { z } from "zod";
import type { ResourceInventory, ResourceList, ResourceMoneySection, ResourcePurchase, ResourceView } from "../contracts/lp2-resources";
import { fail, parse } from "./kernel";
import { canonicalTimezone, checkLocalDate, dateToMinute, maximumPeriodDays } from "./time";
import { domains, type Domain, type Lp2Store, type SqlConnection } from "./types";

export const resourceQuerySchema = z.object({
  from: z.string().max(10), to: z.string().max(10), tz: z.string().max(64),
  domains: z.array(z.enum(domains)).min(1).max(7).transform(values => [...new Set(values)].sort()).optional(),
  limit: z.number().int().min(1).max(100).default(30),
}).strict();
const safe = (value: string | number): number => {
  const integer = BigInt(value);
  if (integer > BigInt(Number.MAX_SAFE_INTEGER) || integer < BigInt(Number.MIN_SAFE_INTEGER)) fail("summary_overflow", "集計値が扱える範囲を超えています。", 422);
  return Number(integer);
};
const page = <T>(items: T[], total: number): ResourceList<T> => ({ items, total, has_more: total > items.length });
const ref = (type: string, id: string, revision: number) => ({ type, id, revision });

// Convert supported float8 JPY integers through bigint, then numeric BEFORE summing.
// A direct float8->numeric cast can lose a significant digit near MAX_SAFE_INTEGER.
// The DB returns decimal text, so aggregation never rounds through a JS Number.
const queryScope = "query_scope AS (SELECT $1::text AS owner,$2::date AS from_date,$3::date AS to_date,$4::text[] AS domains),";
const purchaseBase = `WITH ${queryScope} line_facts AS (
 SELECT l.*,ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=l.owner_id AND d.record_id=l.id AND d.confirmed ORDER BY d.domain) AS domains
 FROM lp2.purchase_lines l JOIN lp2.records lr ON lr.owner_id=l.owner_id AND lr.id=l.id
 WHERE l.owner_id=$1 AND lr.status='active'
), purchase_facts AS (
 SELECT p.id,p.title,p.purchased_on::text AS purchased_on,r.revision,
 (SELECT count(*) FROM line_facts l WHERE l.purchase_id=p.id) AS line_count,
 (SELECT count(*) FROM line_facts l WHERE l.purchase_id=p.id AND l.quantity IS NULL) AS unknown_quantity_count,
 ARRAY(SELECT DISTINCT unnest(l.domains) FROM line_facts l WHERE l.purchase_id=p.id ORDER BY 1) AS domains,
 COALESCE((SELECT sum(CASE WHEN t.kind='refund' THEN -t.amount::bigint::numeric ELSE t.amount::bigint::numeric END) FROM lp2.transactions t JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id WHERE t.owner_id=$1 AND t.purchase_id=p.id AND tr.status='active' AND t.kind IN ('expense','refund')),0)::text AS net_amount
 FROM lp2.purchases p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id
 WHERE p.owner_id=$1 AND r.status='active'
 AND ($4::text[] IS NULL OR EXISTS(SELECT 1 FROM line_facts l WHERE l.purchase_id=p.id AND l.domains && $4::text[]))
)`;
interface PurchaseRow { id: string; title: string; purchased_on: string | null; revision: number; line_count: string; unknown_quantity_count: string; domains: Domain[]; net_amount: string }

const moneyBase = (undated: boolean) => `WITH ${queryScope} allocation_facts AS (
 SELECT a.*,ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.confirmed ORDER BY d.domain) AS domains
 FROM lp2.allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id WHERE a.owner_id=$1 AND ar.status='active'
), money_facts AS (
 SELECT t.id,t.purchase_id,p.title,p.purchased_on::text AS purchased_on,t.kind,t.amount,t.account_id,r.revision,
 CASE WHEN t.kind='refund' THEN -1 ELSE 1 END AS sign,
 COALESCE(a.named,0) AS named,COALESCE(a.single,0) AS single,COALESCE(a.multi,0) AS multi,
 COALESCE(a.unclassified,0) AS unclassified,t.amount::bigint::numeric-COALESCE(a.assigned,0) AS unallocated,
 COALESCE(a.named_count,0) AS named_count,COALESCE(a.unclassified_count,0) AS unclassified_count
 FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id
 JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id
 JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id
 LEFT JOIN LATERAL (
 SELECT sum(a.amount::bigint::numeric) AS assigned,
 count(*) FILTER (WHERE cardinality(a.domains)>0 AND ($4::text[] IS NULL OR a.domains && $4::text[])) AS named_count,
 count(*) FILTER (WHERE cardinality(a.domains)=0) AS unclassified_count,
 sum(CASE WHEN cardinality(a.domains)=0 THEN a.amount::bigint::numeric ELSE 0 END) AS unclassified,
 sum(CASE WHEN cardinality(a.domains)>0 AND ($4::text[] IS NULL OR a.domains && $4::text[]) THEN a.amount::bigint::numeric ELSE 0 END) AS named,
 sum(CASE WHEN cardinality(a.domains)=1 AND ($4::text[] IS NULL OR a.domains && $4::text[]) THEN a.amount::bigint::numeric ELSE 0 END) AS single,
 sum(CASE WHEN cardinality(a.domains)>1 AND ($4::text[] IS NULL OR a.domains && $4::text[]) THEN a.amount::bigint::numeric ELSE 0 END) AS multi
 FROM allocation_facts a WHERE a.transaction_id=t.id
 ) a ON true
 WHERE t.owner_id=$1 AND r.status='active' AND pr.status='active' AND t.kind IN ('expense','refund')
 AND ${undated ? "p.purchased_on IS NULL" : "p.purchased_on BETWEEN $2::date AND $3::date"}
)`;
interface TotalsRow { all_total: string; total: string; named: string; single: string; multi: string; unclassified: string; unallocated: string; unknown_account: string; count: string }
interface TransactionRow { id: string; purchase_id: string; title: string; purchased_on: string | null; kind: "expense" | "refund"; amount: number; account_id: string | null; revision: number; selected_amount: string; unresolved_amount: string }

const inventoryBase = `WITH ${queryScope} active_lines AS (
 SELECT l.*,ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=l.owner_id AND d.record_id=l.id AND d.confirmed ORDER BY d.domain) AS domains
 FROM lp2.purchase_lines l JOIN lp2.records lr ON lr.owner_id=l.owner_id AND lr.id=l.id
 JOIN lp2.records pr ON pr.owner_id=l.owner_id AND pr.id=l.purchase_id
 WHERE l.owner_id=$1 AND lr.status='active' AND pr.status='active'
), active_movements AS (
 SELECT m.* FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id
 WHERE m.owner_id=$1 AND r.status='active'
), inventory_facts AS (
 SELECT p.id AS product_id,p.name,p.unit,p.product_kind,r.revision,
 (SELECT sum(m.quantity)::text FROM active_movements m WHERE m.product_id=p.id) AS known_quantity,
 (SELECT count(*) FROM active_lines l WHERE l.product_id=p.id AND l.quantity IS NULL) AS unknown_quantity_count,
 ARRAY(SELECT DISTINCT unnest(l.domains) FROM active_lines l WHERE l.product_id=p.id ORDER BY 1) AS domains
 FROM lp2.products p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id
 WHERE p.owner_id=$1 AND r.status='active'
 AND p.product_kind<>'durable'
 AND (EXISTS(SELECT 1 FROM active_lines l WHERE l.product_id=p.id) OR EXISTS(SELECT 1 FROM active_movements m WHERE m.product_id=p.id))
 AND ($4::text[] IS NULL OR EXISTS(SELECT 1 FROM active_lines l WHERE l.product_id=p.id AND l.domains && $4::text[]))
)`;
interface InventoryRow { product_id: string; name: string; unit: string; product_kind: "material" | "prepared"; revision: number; known_quantity: string | null; unknown_quantity_count: string; domains: Domain[]; source_total: string; sources: ResourceInventory["sources"]["items"] }

export class Lp2ResourceService {
  constructor(private readonly store: Lp2Store) {}
  async overview(owner: string, raw: unknown): Promise<ResourceView> {
    const query = parse(resourceQuerySchema, raw);
    const from = checkLocalDate(query.from), to = checkLocalDate(query.to), timezone = canonicalTimezone(query.tz);
    if (from > to || (dateToMinute(to) - dateToMinute(from)) / 1440 + 1 > maximumPeriodDays) fail("invalid_period", "期間は開始日から366日以内で指定してください。", 422);
    const values: unknown[] = [owner, from, to, query.domains ?? null, query.limit];
    return this.store.read(owner, async tx => ({
      period: { from, to, timezone },
      scope: { domains: query.domains ?? [], limit: query.limit, currency: "JPY", money_date_basis: "purchase_date", inventory: "current_all_time_recorded" },
      purchases: await this.purchases(tx, values, false), undated_purchases: await this.purchases(tx, values, true),
      money: { dated: await this.money(tx, values, false), undated: await this.money(tx, values, true) },
      inventory: await this.inventory(tx, values),
    }));
  }
  private async purchases(tx: SqlConnection, values: unknown[], undated: boolean): Promise<ResourceList<ResourcePurchase>> {
    const where = undated ? "purchased_on IS NULL" : "purchased_on::date BETWEEN $2::date AND $3::date";
    const total = safe((await tx.query<{ total: string }>(`${purchaseBase} SELECT count(*)::text AS total FROM purchase_facts WHERE ${where}`, values.slice(0, 4))).rows[0].total);
    const rows = (await tx.query<PurchaseRow>(`${purchaseBase} SELECT * FROM purchase_facts WHERE ${where} ORDER BY purchased_on DESC NULLS LAST,id LIMIT $5`, values)).rows;
    return page(rows.map(row => ({ ...row, line_count: safe(row.line_count), unknown_quantity_count: safe(row.unknown_quantity_count), net_amount: safe(row.net_amount), ref: ref("purchase", row.id, row.revision) })), total);
  }
  private async money(tx: SqlConnection, values: unknown[], undated: boolean): Promise<ResourceMoneySection> {
    const base = moneyBase(undated);
    const selected = "CASE WHEN $4::text[] IS NULL THEN amount::bigint::numeric ELSE named END";
    const visible = "($4::text[] IS NULL OR named_count>0 OR unclassified_count>0 OR unallocated<>0)";
    const sum = (value: string) => `COALESCE(sum(sign*(${value})),0)::text`;
    const row = (await tx.query<TotalsRow>(`${base} SELECT ${sum("amount::bigint::numeric")} AS all_total,${sum(selected)} AS total,${sum("named")} AS named,${sum("single")} AS single,${sum("multi")} AS multi,${sum("unclassified")} AS unclassified,${sum("unallocated")} AS unallocated,${sum(`CASE WHEN account_id IS NULL THEN ${selected} ELSE 0 END`)} AS unknown_account,(SELECT count(*)::text FROM money_facts WHERE ${visible}) AS count FROM money_facts`, values.slice(0, 4))).rows[0];
    const byDomain = (await tx.query<{ domain: Domain; amount: string }>(`${base} SELECT a.domains[1] AS domain,sum(m.sign*a.amount::bigint::numeric)::text AS amount FROM money_facts m JOIN allocation_facts a ON a.transaction_id=m.id WHERE cardinality(a.domains)=1 AND ($4::text[] IS NULL OR a.domains && $4::text[]) GROUP BY a.domains[1] ORDER BY 1`, values.slice(0, 4))).rows;
    const entries = (await tx.query<TransactionRow>(`${base} SELECT id,purchase_id,title,purchased_on,kind,amount,account_id,revision,(sign*(${selected}))::text AS selected_amount,(sign*(unclassified+unallocated))::text AS unresolved_amount FROM money_facts WHERE ${visible} ORDER BY purchased_on DESC NULLS LAST,id LIMIT $5`, values)).rows;
    return {
      totals: { all_domains_total: safe(row.all_total), total: safe(row.total), named: { total: safe(row.named), single_domain: safe(row.single), multi_domain_unallocated: safe(row.multi), by_domain: Object.fromEntries(byDomain.map(item => [item.domain, safe(item.amount)])) }, unresolved: { total: safe((BigInt(row.unclassified) + BigInt(row.unallocated)).toString()), unclassified_assigned: safe(row.unclassified), amount_unallocated: safe(row.unallocated) }, unknown_account_amount: safe(row.unknown_account) },
      transactions: page(entries.map(({ revision, ...item }) => ({ ...item, selected_amount: safe(item.selected_amount), unresolved_amount: safe(item.unresolved_amount), ref: ref("transaction", item.id, revision) })), safe(row.count)),
    };
  }
  private async inventory(tx: SqlConnection, values: unknown[]): Promise<ResourceList<ResourceInventory>> {
    const total = safe((await tx.query<{ total: string }>(`${inventoryBase} SELECT count(*)::text AS total FROM inventory_facts`, values.slice(0, 4))).rows[0].total);
    const rows = (await tx.query<InventoryRow>(`${inventoryBase} SELECT i.*,
      (SELECT count(DISTINCT l.purchase_id)::text FROM active_lines l WHERE l.product_id=i.product_id) AS source_total,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('purchase_id',s.id,'title',s.title,'purchased_on',s.purchased_on,'ref',jsonb_build_object('type','purchase','id',s.id,'revision',s.revision)) ORDER BY s.purchased_on DESC NULLS LAST,s.id)
        FROM (SELECT DISTINCT p.id,p.title,p.purchased_on::text AS purchased_on,r.revision FROM active_lines l JOIN lp2.purchases p ON p.owner_id=$1 AND p.id=l.purchase_id JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE l.product_id=i.product_id ORDER BY purchased_on DESC NULLS LAST,p.id LIMIT $5) s),'[]'::jsonb) AS sources
      FROM inventory_facts i ORDER BY i.name,i.product_id LIMIT $5`, values)).rows;
    return page(rows.map(({ revision, source_total, sources, ...item }) => ({ ...item, unknown_quantity_count: safe(item.unknown_quantity_count), ref: ref("product", item.product_id, revision), sources: page(sources, safe(source_total)) })), total);
  }
}
