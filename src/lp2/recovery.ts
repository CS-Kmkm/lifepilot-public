import { z } from "zod";
import type { Lp2Store } from "./types";
import { DomainError } from "../contracts/domain";
import { detailTypes, quantityToScaled } from "./schema";

const id = z.uuid().transform(value => value.toLowerCase());
const owner_id = z.string().min(1);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const quantity = z.number().refine(value => quantityToScaled(value) !== null, "Quantity exceeds supported range or six decimal places");
const base = { owner_id, id };
const rowSchemas = {
  records: z.strictObject({ ...base, record_type: z.enum(["product", "purchase", "purchase_line", "stock_movement", "account", "transaction", "allocation", "source_connection", "source_item", "coverage"]), revision: z.number().int().positive().max(2147483647), status: z.enum(["active", "cancelled", "deleted"]), certainty: z.enum(["unknown", "estimated", "observed", "user_confirmed"]), source_item_id: id.nullable(), created_at: timestamp, updated_at: timestamp }),
  products: z.strictObject({ ...base, name: z.string(), unit: z.string(), product_kind: z.enum(["material", "prepared"]) }),
  purchases: z.strictObject({ ...base, title: z.string(), purchased_on: date.nullable() }),
  purchase_lines: z.strictObject({ ...base, purchase_id: id, product_id: id, quantity: quantity.refine(value => value > 0).nullable(), amount }),
  stock_movements: z.strictObject({ ...base, product_id: id, purchase_line_id: id.nullable(), quantity: quantity.refine(value => value !== 0) }),
  accounts: z.strictObject({ ...base, name: z.string() }),
  transactions: z.strictObject({ ...base, purchase_id: id.nullable(), account_id: id.nullable(), kind: z.enum(["income", "expense", "refund", "transfer"]), amount, refund_of: id.nullable() }),
  allocations: z.strictObject({ ...base, transaction_id: id, purchase_line_id: id, amount, refund_of_allocation_id: id.nullable() }),
  domain_assignments: z.strictObject({ owner_id, record_id: id, domain: z.enum(["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"]), basis: z.enum(["user", "explicit_context", "confirmed_relation", "rule_candidate"]), confirmed: z.boolean() }),
  operations: z.strictObject({ owner_id, operation_key: z.string().min(1), request_hash: z.string(), result: z.json() }),
  source_connections: z.strictObject({ ...base, name: z.string(), authorized: z.boolean(), auto_apply: z.boolean(), external_send: z.boolean() }),
  source_items: z.strictObject({ ...base, connection_id: id, external_id: z.string().nullable(), source_revision: z.string().nullable(), content_hash: z.string(), raw_text: z.string(), state: z.enum(["received", "parsed", "needs_review", "ready", "applied", "rejected", "failed"]) }),
  coverage: z.strictObject({ ...base, connection_id: id, data_type: z.string(), from_date: date, to_date: date, state: z.enum(["unconnected", "success", "partial", "failed", "stopped"]) }),
};
const tablesSchema = z.strictObject({
  records: rowSchemas.records.array(), products: rowSchemas.products.array(), purchases: rowSchemas.purchases.array(),
  purchase_lines: rowSchemas.purchase_lines.array(), stock_movements: rowSchemas.stock_movements.array(),
  accounts: rowSchemas.accounts.array(), transactions: rowSchemas.transactions.array(), allocations: rowSchemas.allocations.array(),
  domain_assignments: rowSchemas.domain_assignments.array(), operations: rowSchemas.operations.array(),
  source_connections: rowSchemas.source_connections.array(), source_items: rowSchemas.source_items.array(), coverage: rowSchemas.coverage.array(),
});
export const recoveryBundleSchema = z.strictObject({ schema_version: z.literal(1), source_owner: owner_id, exported_at: timestamp, tables: tablesSchema });
export type Lp2Export = z.infer<typeof recoveryBundleSchema>;
// Dependency ordering is fixed here, never taken from untrusted export keys.
const tables = ["records", "products", "purchases", "purchase_lines", "stock_movements", "accounts", "transactions", "allocations", "domain_assignments", "operations", "source_connections", "source_items", "coverage"] as const;

function validateFacts(bundle: Lp2Export) {
  const invalid = (): never => { throw new DomainError("invalid_recovery_facts", "復元データの記録・関係・状態に不整合があります。", 422); };
  const noNul = (value: unknown): void => {
    if (typeof value === "string" && value.includes("\0")) invalid();
    if (Array.isArray(value)) value.forEach(noNul);
    else if (value && typeof value === "object") Object.entries(value).forEach(([key, child]) => { noNul(key); noNul(child); });
  };
  noNul(bundle);
  const registry = new Map(bundle.tables.records.map(row => [row.id, row]));
  if (registry.size !== bundle.tables.records.length) invalid();
  const detailed = new Set<string>();
  for (const [table, type] of Object.entries(detailTypes) as [keyof typeof detailTypes, string][]) {
    for (const row of bundle.tables[table]) {
      if (detailed.has(row.id) || registry.get(row.id)?.record_type !== type) invalid();
      detailed.add(row.id);
    }
  }
  if (detailed.size !== registry.size) invalid();
  const active = (key: string) => registry.get(key)?.status === "active";
  const parent = (child: string, key: string | null) => { if (active(child) && key !== null && !active(key)) invalid(); };
  const transactions = new Map(bundle.tables.transactions.map(row => [row.id, row]));
  for (const row of bundle.tables.purchase_lines) { parent(row.id, row.purchase_id); parent(row.id, row.product_id); }
  const balances = new Map<string, bigint>();
  for (const row of bundle.tables.stock_movements) {
    parent(row.id, row.product_id); parent(row.id, row.purchase_line_id);
    if (active(row.id)) balances.set(row.product_id, (balances.get(row.product_id) ?? 0n) + quantityToScaled(row.quantity)!);
  }
  if ([...balances.values()].some(value => value < 0n)) invalid();
  for (const row of bundle.tables.transactions) {
    parent(row.id, row.purchase_id); parent(row.id, row.account_id); parent(row.id, row.refund_of);
    if (active(row.id) && row.kind === "refund" && transactions.get(row.refund_of ?? "")?.kind !== "expense") invalid();
  }
  for (const row of bundle.tables.allocations) { parent(row.id, row.transaction_id); parent(row.id, row.purchase_line_id); parent(row.id, row.refund_of_allocation_id); }
  for (const row of bundle.tables.source_items) parent(row.id, row.connection_id);
  for (const row of bundle.tables.coverage) parent(row.id, row.connection_id);
}

export async function exportLp2(store: Lp2Store, owner: string): Promise<Lp2Export> {
  return store.transact(owner, async tx => {
    const exported: Record<string, unknown> = {};
    for (const table of tables) {
      const result = await tx.query<{ row: unknown }>(`SELECT row_to_json(t) AS row FROM lp2.${table} t WHERE owner_id=$1 ORDER BY ${table === "operations" ? "operation_key" : table === "domain_assignments" ? "record_id,domain" : "id"}`, [owner]);
      exported[table] = result.rows.map(value => value.row);
    }
    return recoveryBundleSchema.parse({ schema_version: 1, source_owner: owner, exported_at: new Date().toISOString(), tables: exported });
  });
}

export async function restoreLp2(store: Lp2Store, owner: string, input: unknown, confirmedSourceOwner: string) {
  const parsed = recoveryBundleSchema.safeParse(input);
  if (!parsed.success) throw new DomainError("invalid_recovery_bundle", "復元形式・版・値を確認してください。", 422);
  const bundle = parsed.data;
  validateFacts(bundle);
  if (confirmedSourceOwner !== bundle.source_owner) throw new DomainError("invalid_owner_mapping", "復元元の所有者との対応を確認してください。", 422);
  for (const table of tables) {
    for (const row of bundle.tables[table]) {
      if (row.owner_id !== bundle.source_owner) throw new DomainError("invalid_recovery_owner", "復元データに別の所有者の記録が含まれています。", 422);
    }
  }
  try { return await store.transact(owner, async tx => {
    for (const table of tables) {
      const existing = await tx.query(`SELECT 1 FROM lp2.${table} WHERE owner_id=$1 LIMIT 1`, [owner]);
      if (existing.rows.length) throw new DomainError("restore_target_not_empty", "復元先には既存データがあります。空の所有者領域を指定してください。", 409);
    }
    // All same-owner FKs, including provenance and refund references, are checked at commit.
    await tx.query("SET CONSTRAINTS ALL DEFERRED");
    let recordCount = 0;
    for (const table of tables) {
      for (const original of bundle.tables[table]) {
        const row: Record<string, unknown> = { ...original, owner_id: owner };
        if (table === "source_connections") Object.assign(row, { authorized: false, auto_apply: false, external_send: false });
        const columns = Object.keys(rowSchemas[table].shape);
        await tx.query(`INSERT INTO lp2.${table} (${columns.join(",")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")})`, columns.map(column => column === "result" ? JSON.stringify(row[column]) : row[column]));
        if (table === "records") recordCount++;
      }
    }
    return { owner_id: owner, record_count: recordCount };
  }); } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && /^(22|23)/.test(error.code)) {
      throw new DomainError("invalid_recovery_relations", "復元データの参照・金額・数量を確認してください。", 422);
    }
    throw error;
  }
}
