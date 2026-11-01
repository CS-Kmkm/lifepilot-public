import { z } from "zod";
import { domains } from "./types";
import { fail } from "./kernel";
import { yen } from "../contracts/lp2-finance";

export const financeDetailTypes = { account_postings: "account_posting", transaction_domain_allocations: "transaction_domain_allocation", finance_budgets: "finance_budget", finance_contracts: "finance_contract", finance_bills: "finance_bill", bill_matches: "bill_match" } as const;
export const financeRecoveryTables = ["account_initial_balances", "finance_transaction_details", "account_postings", "transaction_domain_allocations", "finance_budgets", "finance_contracts", "finance_bills", "bill_matches"] as const;
const base = { owner_id: z.string().min(1), id: z.uuid() }, detail = z.string().trim().min(1).max(500).nullable(), date = z.iso.date().nullable(), nullableId = z.uuid().nullable(), title = z.string().trim().min(1).max(500), domain = z.enum(domains).nullable();
export const financeRecoveryRows = {
  account_initial_balances: z.strictObject({ ...base, initial_amount: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable(), initial_on: date }).refine(v => (v.initial_amount === null) === (v.initial_on === null)),
  finance_transaction_details: z.strictObject({ ...base, title, occurred_on: date }),
  account_postings: z.strictObject({ ...base, transaction_id: z.uuid(), account_id: z.uuid(), direction: z.enum(["in", "out"]), amount: yen.refine(v => v > 0), paid_on: date, counterparty: detail, description: detail, method: detail }),
  transaction_domain_allocations: z.strictObject({ ...base, transaction_id: z.uuid(), domain, category: z.string().trim().min(1).max(100).nullable(), amount: yen.refine(v => v > 0), refund_of_allocation_id: nullableId }),
  finance_budgets: z.strictObject({ ...base, title, from_on: z.iso.date(), to_on: z.iso.date(), amount: yen, category: z.string().trim().min(1).max(100).nullable(), domain }).refine(v => v.from_on <= v.to_on),
  finance_contracts: z.strictObject({ ...base, title, state: z.enum(["active", "paused", "ended"]) }),
  finance_bills: z.strictObject({ ...base, title, contract_id: nullableId, amount: yen, due_on: date, state: z.enum(["open", "cancelled"]) }),
  bill_matches: z.strictObject({ ...base, bill_id: z.uuid(), transaction_id: z.uuid(), amount: yen.refine(v => v > 0) }),
};
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const table = (name: string, fields: string, parent = "records") => `CREATE TABLE IF NOT EXISTS lp2.${name}(owner_id text NOT NULL,id uuid NOT NULL,${fields},PRIMARY KEY(owner_id,id),${fk("id", parent)});`;
const amount = "amount double precision NOT NULL CHECK(amount>0 AND amount<=9007199254740991 AND amount=floor(amount))";
const nonnegative = "amount double precision NOT NULL CHECK(amount>=0 AND amount<=9007199254740991 AND amount=floor(amount))";
/** #180: a payment log's counterparty, description and method of one movement; NULL when not known (physical schema 33). */
export const postingDetailsSql = ["counterparty", "description", "method"].map(column => `${column} text CHECK(length(btrim(${column})) BETWEEN 1 AND 500)`).join(",");
const titleSql = "title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 500)";
const domainSql = "domain text CHECK(domain IN ('food','sleep','exercise','household','wardrobe','work','learning')),category text CHECK(length(btrim(category)) BETWEEN 1 AND 100)";
export const financeSchemaSql = `
${table("account_initial_balances", "initial_amount double precision CHECK(abs(initial_amount)<=9007199254740991 AND initial_amount=floor(initial_amount)),initial_on date,CHECK((initial_amount IS NULL)=(initial_on IS NULL))", "accounts")}
${table("finance_transaction_details", `${titleSql},occurred_on date`, "transactions")}
${table("account_postings", `transaction_id uuid NOT NULL,account_id uuid NOT NULL,direction text NOT NULL CHECK(direction IN ('in','out')),${amount},paid_on date,${fk("transaction_id", "transactions")},${fk("account_id", "accounts")},${postingDetailsSql}`)}
${table("transaction_domain_allocations", `transaction_id uuid NOT NULL,${domainSql},${amount},refund_of_allocation_id uuid,CHECK(id IS DISTINCT FROM refund_of_allocation_id),${fk("transaction_id", "transactions")},${fk("refund_of_allocation_id", "transaction_domain_allocations")}`)}
${table("finance_budgets", `${titleSql},from_on date NOT NULL,to_on date NOT NULL,CHECK(from_on<=to_on),${nonnegative},${domainSql}`)}
${table("finance_contracts", `${titleSql},state text NOT NULL CHECK(state IN ('active','paused','ended'))`)}
${table("finance_bills", `${titleSql},contract_id uuid,${nonnegative},due_on date,state text NOT NULL CHECK(state IN ('open','cancelled')),${fk("contract_id", "finance_contracts")}`)}
${table("bill_matches", `bill_id uuid NOT NULL,transaction_id uuid NOT NULL,${amount},${fk("bill_id", "finance_bills")},${fk("transaction_id", "transactions")}`)}
${[["account_postings","transaction_id"],["account_postings","account_id"],["transaction_domain_allocations","transaction_id"],["transaction_domain_allocations","refund_of_allocation_id"],["bill_matches","transaction_id"],["bill_matches","bill_id"],["finance_bills","contract_id"]].map(([table,column])=>`CREATE INDEX IF NOT EXISTS ${table}_${column}_idx ON lp2.${table}(owner_id,${column});`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.check_finance(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id JOIN lp2.transactions t ON t.owner_id=a.owner_id AND t.id=a.transaction_id LEFT JOIN lp2.transaction_domain_allocations o ON o.owner_id=a.owner_id AND o.id=a.refund_of_allocation_id LEFT JOIN lp2.records ore ON ore.owner_id=o.owner_id AND ore.id=o.id WHERE a.owner_id=scope AND (a.transaction_id=target OR a.id=target) AND r.status='active' AND ((t.kind='refund' AND (o.id IS NULL OR ore.status<>'active' OR o.transaction_id IS DISTINCT FROM t.refund_of OR o.domain IS DISTINCT FROM a.domain OR o.category IS DISTINCT FROM a.category)) OR (t.kind<>'refund' AND a.refund_of_allocation_id IS NOT NULL))) OR EXISTS(SELECT 1 FROM lp2.transaction_domain_allocations a WHERE a.owner_id=scope AND (a.transaction_id=target OR a.id=target) AND (SELECT COALESCE(sum(f.amount::bigint::numeric),0) FROM lp2.transaction_domain_allocations f JOIN lp2.records fr ON fr.owner_id=f.owner_id AND fr.id=f.id WHERE f.owner_id=a.owner_id AND f.refund_of_allocation_id=a.id AND fr.status='active')>a.amount::bigint::numeric) THEN RAISE EXCEPTION 'LP2 finance invariant: refund allocation' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.account_postings p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id JOIN lp2.transactions t ON t.owner_id=p.owner_id AND t.id=p.transaction_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id JOIN lp2.records ar ON ar.owner_id=p.owner_id AND ar.id=p.account_id WHERE p.owner_id=scope AND (p.transaction_id=target OR p.account_id=target) AND r.status='active' AND (tr.status<>'active' OR ar.status<>'active' OR t.account_id IS NOT NULL OR (t.kind='expense' AND p.direction<>'out') OR (t.kind IN ('income','refund') AND p.direction<>'in'))) THEN RAISE EXCEPTION 'LP2 finance invariant: posting parent or direction' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id LEFT JOIN LATERAL (SELECT COALESCE(sum(p.amount::bigint::numeric) FILTER(WHERE p.direction='in'),0) incoming,COALESCE(sum(p.amount::bigint::numeric) FILTER(WHERE p.direction='out'),0) outgoing,count(DISTINCT p.account_id) accounts,count(*) legs FROM lp2.account_postings p JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id WHERE p.owner_id=t.owner_id AND p.transaction_id=t.id AND pr.status='active') p ON true WHERE t.owner_id=scope AND t.id=target AND r.status='active' AND ((t.kind='transfer' AND (p.incoming<>t.amount::bigint::numeric OR p.outgoing<>t.amount::bigint::numeric OR p.accounts<>2 OR p.legs<>2)) OR (t.kind<>'transfer' AND p.incoming+p.outgoing>t.amount::bigint::numeric))) THEN RAISE EXCEPTION 'LP2 finance invariant: posting total' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id JOIN lp2.transactions t ON t.owner_id=a.owner_id AND t.id=a.transaction_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id WHERE a.owner_id=scope AND (a.transaction_id=target OR a.id=target) AND r.status='active' AND (tr.status<>'active' OR t.purchase_id IS NOT NULL OR t.kind='transfer')) OR EXISTS(SELECT 1 FROM lp2.transactions t WHERE t.owner_id=scope AND t.id=target AND (SELECT COALESCE(sum(a.amount::bigint::numeric),0) FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id WHERE a.owner_id=t.owner_id AND a.transaction_id=t.id AND r.status='active')>t.amount::bigint::numeric) THEN RAISE EXCEPTION 'LP2 finance invariant: allocation' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id JOIN lp2.finance_bills b ON b.owner_id=m.owner_id AND b.id=m.bill_id JOIN lp2.records br ON br.owner_id=b.owner_id AND br.id=b.id JOIN lp2.transactions t ON t.owner_id=m.owner_id AND t.id=m.transaction_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id WHERE m.owner_id=scope AND (m.transaction_id=target OR m.bill_id=target) AND r.status='active' AND (br.status<>'active' OR b.state<>'open' OR tr.status<>'active' OR t.kind<>'expense')) THEN RAISE EXCEPTION 'LP2 finance invariant: match parent' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.finance_bills b WHERE b.owner_id=scope AND b.id=target AND (SELECT COALESCE(sum(m.amount::bigint::numeric),0) FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=b.owner_id AND m.bill_id=b.id AND r.status='active')>b.amount::bigint::numeric) OR EXISTS(SELECT 1 FROM lp2.transactions t WHERE t.owner_id=scope AND t.id=target AND (SELECT COALESCE(sum(m.amount::bigint::numeric),0) FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=t.owner_id AND m.transaction_id=t.id AND r.status='active')>t.amount::bigint::numeric-(SELECT COALESCE(sum(f.amount::bigint::numeric),0) FROM lp2.transactions f JOIN lp2.records r ON r.owner_id=f.owner_id AND r.id=f.id WHERE f.owner_id=t.owner_id AND f.refund_of=t.id AND r.status='active')) THEN RAISE EXCEPTION 'LP2 finance invariant: match total' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_finance_affected(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ DECLARE affected uuid; BEGIN
 FOR affected IN SELECT target UNION SELECT transaction_id FROM lp2.account_postings WHERE owner_id=scope AND id=target UNION SELECT transaction_id FROM lp2.transaction_domain_allocations WHERE owner_id=scope AND (id=target OR refund_of_allocation_id=target) UNION SELECT transaction_id FROM lp2.bill_matches WHERE owner_id=scope AND id=target UNION SELECT bill_id FROM lp2.bill_matches WHERE owner_id=scope AND id=target UNION SELECT refund_of FROM lp2.transactions WHERE owner_id=scope AND id=target AND refund_of IS NOT NULL
 LOOP PERFORM lp2.check_finance(scope,affected); END LOOP;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_finance_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE fact jsonb; key text; BEGIN
 IF TG_OP<>'DELETE' THEN fact:=to_jsonb(NEW); FOR key IN SELECT DISTINCT value FROM jsonb_each_text(fact) WHERE jsonb_each_text.key IN ('id','transaction_id','account_id','bill_id','refund_of','refund_of_allocation_id') AND value IS NOT NULL LOOP PERFORM lp2.check_finance_affected(NEW.owner_id,key::uuid); END LOOP; END IF;
 IF TG_OP<>'INSERT' THEN fact:=to_jsonb(OLD); FOR key IN SELECT DISTINCT value FROM jsonb_each_text(fact) WHERE jsonb_each_text.key IN ('id','transaction_id','account_id','bill_id','refund_of','refund_of_allocation_id') AND value IS NOT NULL LOOP PERFORM lp2.check_finance_affected(OLD.owner_id,key::uuid); END LOOP; END IF; RETURN NULL;
END $$;
${["records", "transactions", ...financeRecoveryTables].map(name => `DROP TRIGGER IF EXISTS finance_rules ON lp2.${name}; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${name} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();`).join("\n")}
`;

type Rows = { [K in keyof typeof financeRecoveryRows]: z.infer<(typeof financeRecoveryRows)[K]>[] };
export function validateFinanceRecovery(rows: Rows & { records: { id: string; owner_id: string; record_type: string; status: string }[]; transactions: { id: string; owner_id: string; kind: string; amount: number; purchase_id: string | null; account_id: string | null; refund_of: string | null }[] }) {
  const invalid = () => fail("invalid_recovery_facts", "金銭の記録・関係・状態が一致しません。", 422);
  const registry = new Map(rows.records.map(r => [r.id, r]));
  const transactions = new Map(rows.transactions.map(r => [r.id, r]));
  const active = (id: string) => registry.get(id)?.status === "active";
  const typed = (owner: string, id: string, type: string) => { const r = registry.get(id); if (!r || r.owner_id !== owner || r.record_type !== type) invalid(); };
  for (const name of financeRecoveryTables) { const seen = new Set<string>(); for (const row of rows[name]) { if (seen.has(row.id)) invalid(); seen.add(row.id); typed(row.owner_id, row.id, name === "account_initial_balances" ? "account" : name === "finance_transaction_details" ? "transaction" : financeDetailTypes[name]); } }
  for (const p of rows.account_postings) { typed(p.owner_id,p.transaction_id,"transaction"); typed(p.owner_id,p.account_id,"account"); const t = transactions.get(p.transaction_id)!; if (active(p.id) && (!active(t.id) || !active(p.account_id) || t.account_id !== null || (t.kind === "expense" && p.direction !== "out") || (["income","refund"].includes(t.kind) && p.direction !== "in"))) invalid(); }
  for (const t of rows.transactions) {
    const postings = rows.account_postings.filter(p => p.transaction_id === t.id && active(p.id));
    const incoming = postings.filter(p => p.direction === "in").reduce((n,p) => n+BigInt(p.amount),0n), outgoing = postings.filter(p => p.direction === "out").reduce((n,p) => n+BigInt(p.amount),0n);
    if (active(t.id) && (t.kind === "transfer" ? incoming !== BigInt(t.amount) || outgoing !== BigInt(t.amount) || new Set(postings.map(p => p.account_id)).size !== 2 || postings.length !== 2 : incoming+outgoing > BigInt(t.amount))) invalid();
    const allocations = rows.transaction_domain_allocations.filter(a => a.transaction_id === t.id && active(a.id));
    if (allocations.reduce((n,a) => n+BigInt(a.amount),0n)>BigInt(t.amount) || (allocations.length && (!active(t.id) || t.purchase_id !== null || t.kind === "transfer"))) invalid();
    const matched = rows.bill_matches.filter(m => m.transaction_id === t.id && active(m.id)).reduce((n,m) => n+BigInt(m.amount),0n);
    const refunded = rows.transactions.filter(f => f.refund_of === t.id && active(f.id)).reduce((n,f) => n+BigInt(f.amount),0n);
    if (matched>BigInt(t.amount)-refunded) invalid();
  }
  for (const a of rows.transaction_domain_allocations) {
    typed(a.owner_id,a.transaction_id,"transaction"); const t=transactions.get(a.transaction_id)!;
    if(a.refund_of_allocation_id)typed(a.owner_id,a.refund_of_allocation_id,"transaction_domain_allocation");
    if(active(a.id)){
      const original=rows.transaction_domain_allocations.find(o=>o.id===a.refund_of_allocation_id);
      if(t.kind==="refund" ? !original||!active(original.id)||original.transaction_id!==t.refund_of||original.domain!==a.domain||original.category!==a.category : a.refund_of_allocation_id!==null)invalid();
      const refunded=rows.transaction_domain_allocations.filter(f=>f.refund_of_allocation_id===a.id&&active(f.id)).reduce((n,f)=>n+BigInt(f.amount),0n);if(refunded>BigInt(a.amount))invalid();
    }
  }
  for (const b of rows.finance_bills) { if (b.contract_id) typed(b.owner_id,b.contract_id,"finance_contract"); const matched=rows.bill_matches.filter(m=>m.bill_id===b.id&&active(m.id)).reduce((n,m)=>n+BigInt(m.amount),0n); if(matched>BigInt(b.amount)) invalid(); }
  for (const m of rows.bill_matches) { typed(m.owner_id,m.transaction_id,"transaction"); typed(m.owner_id,m.bill_id,"finance_bill"); const b=rows.finance_bills.find(b=>b.id===m.bill_id)!; if(active(m.id)&&(!active(b.id)||b.state!=="open"||!active(m.transaction_id)||transactions.get(m.transaction_id)?.kind!=="expense")) invalid(); }
}


