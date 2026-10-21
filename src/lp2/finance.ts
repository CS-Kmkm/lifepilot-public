import { z } from "zod";
import { financeAccountInput, financeBillInput, financeBudgetInput, financeCancelInput, financeContractInput, financeCorrectInput, financeMatchInput, financePostInput, financePostingInput, financeQuery, financeTransactionInput, financeUnmatchInput, type FinanceResult, type FinanceRow, type FinanceView } from "../contracts/lp2-finance";
import { assertRevisions, fail, parse, registerRecord, runCommand, type RequestLabel } from "./kernel";
import { assertRevisable } from "./fields";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";
import { decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint } from "./contexts";

type Posting = z.infer<typeof financePostingInput>;
type Transaction = { id: string; kind: string; amount: number; purchase_id: string | null; refund_of: string | null; account_id: string | null };
const ref = (r: { id: string; record_type: string; revision: number }): RecordRef => ({ type: r.record_type, id: r.id, revision: r.revision });
const sum = (values: number[]) => values.reduce((n,v)=>n+BigInt(v),0n);

export class Lp2FinanceService {
  constructor(private readonly store: Lp2Store) {}
  private command<T extends { operation_key: string }>(owner: string, label: RequestLabel, input: T, work: (tx: SqlConnection)=>Promise<FinanceResult>) { return runCommand(this.store,owner,label,input,work); }
  private async refs(tx: SqlConnection, owner: string, ids: string[]): Promise<RecordRef[]> {
    const unique=[...new Set(ids)].sort();
    const rows=(await tx.query<{id:string;record_type:string;revision:number;status:string}>("SELECT id,record_type,revision,status FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id",[owner,unique])).rows;
    if(rows.length!==unique.length) fail("not_found","関連する記録が見つかりません。",404);
    return rows.map(ref);
  }
  private async require(tx: SqlConnection,owner:string,id:string,type:string) {
    const rows=(await tx.query<{id:string;record_type:string;revision:number;status:string}>("SELECT id,record_type,revision,status FROM lp2.records WHERE owner_id=$1 AND id=$2",[owner,id])).rows;
    if(!rows.length||rows[0].record_type!==type) fail("not_found","記録が見つかりません。",404);
    if(rows[0].status!=="active") fail("finance_conflict","取消済みの記録は変更できません。");
    return ref(rows[0]);
  }
  private async transaction(tx: SqlConnection,owner:string,id:string) {
    await this.require(tx,owner,id,"transaction");
    return (await tx.query<Transaction>("SELECT * FROM lp2.transactions WHERE owner_id=$1 AND id=$2",[owner,id])).rows[0];
  }
  private async related(tx:SqlConnection,owner:string,id:string):Promise<string[]> {
    return [id,...(await tx.query<{id:string}>(`SELECT refund_of AS id FROM lp2.transactions WHERE owner_id=$1 AND id=$2 AND refund_of IS NOT NULL UNION SELECT id FROM lp2.account_postings WHERE owner_id=$1 AND transaction_id=$2 UNION SELECT account_id AS id FROM lp2.account_postings WHERE owner_id=$1 AND transaction_id=$2 UNION SELECT id FROM lp2.transaction_domain_allocations WHERE owner_id=$1 AND transaction_id=$2 UNION SELECT id FROM lp2.transactions WHERE owner_id=$1 AND refund_of=$2 UNION SELECT id FROM lp2.bill_matches WHERE owner_id=$1 AND transaction_id=$2 UNION SELECT bill_id AS id FROM lp2.bill_matches WHERE owner_id=$1 AND transaction_id=$2`,[owner,id])).rows.map(r=>r.id)];
  }
  /** Every revision change is checked before SQL, so an exhausted record is a settled refusal, not an overflow. */
  private async revisable(tx:SqlConnection,owner:string,ids:string[]) {
    for(const r of (await tx.query<{revision:number}>("SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,[...new Set(ids)]])).rows) assertRevisable(r.revision);
  }
  private async bump(tx:SqlConnection,owner:string,ids:string[]) { if(!ids.length)return; await this.revisable(tx,owner,ids); await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,[...new Set(ids)]]); }
  /** Cancels the active postings/allocations of a transaction (and optionally the transaction), keeping history. */
  private async retire(tx:SqlConnection,owner:string,transaction:string,includeTransaction:boolean) {
    const ids=(await tx.query<{id:string}>("SELECT r.id FROM lp2.records r WHERE r.owner_id=$1 AND r.status='active' AND (($3::boolean AND r.id=$2) OR r.id IN (SELECT id FROM lp2.account_postings WHERE owner_id=$1 AND transaction_id=$2 UNION SELECT id FROM lp2.transaction_domain_allocations WHERE owner_id=$1 AND transaction_id=$2))",[owner,transaction,includeTransaction])).rows.map(r=>r.id);
    if(!ids.length)return; await this.revisable(tx,owner,ids);
    await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,ids]);
  }
  private async insert(tx:SqlConnection,owner:string,table:string,type:string,values:Record<string,unknown>) {
    const id=await registerRecord(tx,owner,type),keys=Object.keys(values);
    await tx.query(`INSERT INTO lp2.${table}(owner_id,id,${keys.join(",")}) VALUES($1,$2,${keys.map((_,i)=>`$${i+3}`).join(",")})`,[owner,id,...Object.values(values)]);
    return id;
  }
  private async posting(tx:SqlConnection,owner:string,id:string,kind:string,amount:number,postings:Posting[],existing=0n) {
    for(const p of postings) await this.require(tx,owner,p.account_id,"account");
    if(kind==="transfer") {
      if(postings.length!==2||new Set(postings.map(p=>p.account_id)).size!==2||postings.filter(p=>p.direction==="in").length!==1||postings.some(p=>p.amount!==amount)) fail("invalid_transfer","振替は異なる2口座の同額の入出金を指定してください。",422);
    } else if(postings.some(p=>p.direction!==(kind==="expense"?"out":"in"))||sum(postings.map(p=>p.amount))+existing>BigInt(amount)) fail("invalid_posting","口座の入出金方向・合計を確認してください。",422);
    const ids:string[]=[];
    for(const p of postings) ids.push(await this.insert(tx,owner,"account_postings","account_posting",{transaction_id:id,...p}));
    return ids;
  }
  async saveAccount(owner:string,payload:unknown) {
    const input=parse(financeAccountInput,payload);
    return this.command(owner,"finance.account.save",input,async tx=>{
      const actual=input.id?[await this.require(tx,owner,input.id,"account")]:[]; assertRevisions(actual,input.expected_revisions);
      const id=input.id??await this.insert(tx,owner,"accounts","account",{name:input.name});
      if(input.id) { await tx.query("UPDATE lp2.accounts SET name=$3 WHERE owner_id=$1 AND id=$2",[owner,id,input.name]); await this.bump(tx,owner,[id]); }
      await tx.query("INSERT INTO lp2.account_initial_balances(owner_id,id,initial_amount,initial_on) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,id) DO UPDATE SET initial_amount=EXCLUDED.initial_amount,initial_on=EXCLUDED.initial_on",[owner,id,input.initial_amount,input.initial_on]);
      return {id,refs:await this.refs(tx,owner,[id])};
    });
  }
  async createTransaction(owner:string,payload:unknown) {
    const input=parse(financeTransactionInput,payload);
    return this.command(owner,"finance.transaction.create",input,async tx=>{
      const ids=input.postings.map(p=>p.account_id);
      let original:Transaction|undefined;
      if(input.refund_of) { original=await this.transaction(tx,owner,input.refund_of); if(original.kind!=="expense") fail("invalid_refund","支出の取引を指定してください。",422); ids.push(...await this.related(tx,owner,original.id)); }
      assertRevisions(await this.refs(tx,owner,ids),input.expected_revisions);
      if(input.kind==="transfer"&&input.allocations.length) fail("invalid_allocation","振替に支出配分は設定できません。",422);
      if(sum(input.allocations.map(a=>a.amount))>BigInt(input.amount)) fail("invalid_allocation","配分の合計が金額を超えています。",422);
      if(original?.purchase_id) fail("purchase_refund_required","購入の返金は購入の返金操作を使ってください。",422);
      const id=await this.insert(tx,owner,"transactions","transaction",{purchase_id:null,account_id:null,kind:input.kind,amount:input.amount,refund_of:input.refund_of??null});
      await tx.query("INSERT INTO lp2.finance_transaction_details(owner_id,id,title,occurred_on) VALUES($1,$2,$3,$4)",[owner,id,input.title,input.occurred_on]);
      await this.posting(tx,owner,id,input.kind,input.amount,input.postings);
      for(const a of input.allocations) await this.insert(tx,owner,"transaction_domain_allocations","transaction_domain_allocation",{transaction_id:id,...a});
      if(original) await this.bump(tx,owner,[original.id]);
      return {id,refs:await this.refs(tx,owner,await this.related(tx,owner,id))};
    });
  }
  async postTransaction(owner:string,payload:unknown) {
    const input=parse(financePostInput,payload);
    return this.command(owner,"finance.transaction.post",input,tx=>this.postInTransaction(tx,owner,input));
  }
  /** Read the exact finance decision refs in the caller's existing snapshot. */
  async postRefsInTransaction(tx:SqlConnection,owner:string,transaction_id:string,account_ids:string[]):Promise<RecordRef[]> {
    await this.transaction(tx,owner,transaction_id);
    for(const id of [...new Set(account_ids)])await this.require(tx,owner,id,"account");
    return this.refs(tx,owner,[...await this.related(tx,owner,transaction_id),...account_ids]);
  }
  /** Caller owns the outer owner transaction and operation; no nested Command or commit. */
  async postInTransaction(tx:SqlConnection,owner:string,payload:z.infer<typeof financePostInput>) {
      const input=parse(financePostInput,payload);
      const t=await this.transaction(tx,owner,input.transaction_id);
      assertRevisions(await this.postRefsInTransaction(tx,owner,t.id,input.postings.map(p=>p.account_id)),input.expected_revisions);
      if(t.kind==="transfer"||t.account_id!==null) fail("finance_conflict","既存の振替または旧口座関連は追加照合できません。");
      const existing=(await tx.query<{amount:number}>("SELECT p.amount FROM lp2.account_postings p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE p.owner_id=$1 AND p.transaction_id=$2 AND r.status='active'",[owner,t.id])).rows;
      const posting_ids=await this.posting(tx,owner,t.id,t.kind,t.amount,input.postings,sum(existing.map(p=>p.amount))); await this.bump(tx,owner,[t.id]);
      return {id:t.id,posting_ids,refs:await this.refs(tx,owner,await this.related(tx,owner,t.id))};
  }
  async cancelTransaction(owner:string,payload:unknown) {
    const input=parse(financeCancelInput,payload);
    return this.command(owner,"finance.transaction.cancel",input,async tx=>{
      const t=await this.transaction(tx,owner,input.transaction_id),ids=await this.related(tx,owner,t.id); assertRevisions(await this.refs(tx,owner,ids),input.expected_revisions);
      if(t.purchase_id) fail("purchase_correction_required","購入に関連する取引は購入から訂正してください。");
      if((await tx.query("SELECT t.id FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.owner_id=$1 AND t.refund_of=$2 AND r.status='active' UNION SELECT m.id FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND m.transaction_id=$2 AND r.status='active'",[owner,t.id])).rows.length) fail("finance_conflict","有効な返金・請求照合を先に解除してください。");
      if(t.refund_of) await this.revisable(tx,owner,[t.refund_of]);
      await this.retire(tx,owner,t.id,true);
      if(t.refund_of) await this.bump(tx,owner,[t.refund_of]);
      return {id:t.id,refs:await this.refs(tx,owner,ids)};
    });
  }
  async correctTransaction(owner:string,payload:unknown) {
    const i=parse(financeCorrectInput,payload);return this.command(owner,"finance.transaction.correct",i,async tx=>{
      const t=await this.transaction(tx,owner,i.transaction_id),ids=[...await this.related(tx,owner,t.id),...i.postings.map(p=>p.account_id)];assertRevisions(await this.refs(tx,owner,ids),i.expected_revisions);
      if(t.purchase_id||t.kind==="refund")fail("finance_conflict","購入・返金の取引はこの操作で金額訂正できません。");
      if((await tx.query("SELECT t.id FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.owner_id=$1 AND t.refund_of=$2 AND r.status='active' UNION SELECT m.id FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND m.transaction_id=$2 AND r.status='active'",[owner,t.id])).rows.length)fail("finance_conflict","有効な返金・請求照合がある取引は金額訂正できません。");
      if(sum(i.allocations.map(a=>a.amount))>BigInt(i.amount)||(t.kind==="transfer"&&i.allocations.length))fail("invalid_allocation","配分の合計を確認してください。",422);
      await this.revisable(tx,owner,[t.id]); await this.retire(tx,owner,t.id,false);
      await tx.query("UPDATE lp2.transactions SET amount=$3 WHERE owner_id=$1 AND id=$2",[owner,t.id,i.amount]);
      await tx.query("INSERT INTO lp2.finance_transaction_details(owner_id,id,title,occurred_on) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,id) DO UPDATE SET title=EXCLUDED.title,occurred_on=EXCLUDED.occurred_on",[owner,t.id,i.title,i.occurred_on]);
      await this.posting(tx,owner,t.id,t.kind,i.amount,i.postings);for(const a of i.allocations)await this.insert(tx,owner,"transaction_domain_allocations","transaction_domain_allocation",{transaction_id:t.id,...a});await this.bump(tx,owner,[t.id]);return {id:t.id,refs:await this.refs(tx,owner,await this.related(tx,owner,t.id))};
    });
  }
  async saveBudget(owner:string,payload:unknown) {
    const i=parse(financeBudgetInput,payload);return this.save(owner,"finance.budget.save","finance_budgets","finance_budget",i,{title:i.title,from_on:i.from,to_on:i.to,amount:i.amount,category:i.category,domain:i.domain});
  }
  async saveContract(owner:string,payload:unknown) {const i=parse(financeContractInput,payload);return this.save(owner,"finance.contract.save","finance_contracts","finance_contract",i,{title:i.title,state:i.state});}
  async saveBill(owner:string,payload:unknown) {
    const i=parse(financeBillInput,payload);return this.save(owner,"finance.bill.save","finance_bills","finance_bill",i,{title:i.title,contract_id:i.contract_id,amount:i.amount,due_on:i.due_on,state:i.state},i.contract_id?[i.contract_id]:[]);
  }
  private save(owner:string,label:RequestLabel,table:string,type:string,i:{operation_key:string;id?:string;expected_revisions:RecordRef[]},fields:Record<string,unknown>,dependencies:string[]=[]) {
    return this.command(owner,label,i,async tx=>{
      if(i.id) await this.require(tx,owner,i.id,type);
      const kept=table==="finance_bills"&&i.id?(await tx.query<{contract_id:string|null}>("SELECT contract_id FROM lp2.finance_bills WHERE owner_id=$1 AND id=$2",[owner,i.id])).rows[0]?.contract_id??null:null;
      for(const id of dependencies) if(id!==kept) await this.require(tx,owner,id,"finance_contract");
      const ids=[...(i.id?[i.id]:[]),...dependencies];
      // An existing bill's decision covers its matches and the contract it is detached from or kept on,
      // exactly as its detail shows them; only a newly chosen contract must be active.
      if(table==="finance_bills"&&i.id) ids.push(...(await tx.query<{id:string}>("SELECT id FROM lp2.bill_matches WHERE owner_id=$1 AND bill_id=$2 UNION SELECT contract_id AS id FROM lp2.finance_bills WHERE owner_id=$1 AND id=$2 AND contract_id IS NOT NULL",[owner,i.id])).rows.map(r=>r.id));
      assertRevisions(await this.refs(tx,owner,[...new Set(ids)]),i.expected_revisions);
      const id=i.id??await this.insert(tx,owner,table,type,fields);
      if(i.id){ const keys=Object.keys(fields); await tx.query(`UPDATE lp2.${table} SET ${keys.map((k,n)=>`${k}=$${n+3}`).join(",")} WHERE owner_id=$1 AND id=$2`,[owner,id,...Object.values(fields)]); await this.bump(tx,owner,[id]); }
      return {id,refs:await this.refs(tx,owner,[...new Set([...ids,id])])};
    });
  }
  async matchBill(owner:string,payload:unknown) {
    const i=parse(financeMatchInput,payload);return this.command(owner,"finance.bill.match",i,async tx=>{
      await this.require(tx,owner,i.bill_id,"finance_bill");const t=await this.transaction(tx,owner,i.transaction_id);
      const ids=[i.bill_id,...await this.related(tx,owner,t.id),...(await tx.query<{id:string}>("SELECT id FROM lp2.bill_matches WHERE owner_id=$1 AND bill_id=$2",[owner,i.bill_id])).rows.map(r=>r.id)];assertRevisions(await this.refs(tx,owner,ids),i.expected_revisions);
      if(t.kind!=="expense") fail("invalid_match","請求には既存の支出を指定してください。",422);
      const id=await this.insert(tx,owner,"bill_matches","bill_match",{bill_id:i.bill_id,transaction_id:t.id,amount:i.amount});await this.bump(tx,owner,[i.bill_id,t.id]);return {id,refs:await this.refs(tx,owner,[...ids,id])};
    });
  }
  async unmatchBill(owner:string,payload:unknown) {
    const i=parse(financeUnmatchInput,payload);return this.command(owner,"finance.bill.unmatch",i,async tx=>{
      await this.require(tx,owner,i.match_id,"bill_match"); const m=(await tx.query<{bill_id:string;transaction_id:string}>("SELECT bill_id,transaction_id FROM lp2.bill_matches WHERE owner_id=$1 AND id=$2",[owner,i.match_id])).rows[0];const ids=[i.match_id,m.bill_id,...await this.related(tx,owner,m.transaction_id)];assertRevisions(await this.refs(tx,owner,ids),i.expected_revisions);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2",[owner,i.match_id]);await this.bump(tx,owner,[i.match_id,m.bill_id,m.transaction_id]);return {id:i.match_id,refs:await this.refs(tx,owner,ids)};
    });
  }
  async query(owner:string,payload:unknown):Promise<FinanceView> {
    const q=parse(financeQuery,payload),fingerprint=planningQueryFingerprint({owner,family:"finance",kind:q.kind,id:q.id??null,status:q.status,sort:"id_asc",limit:q.limit}),after=decodePlanningCursor(q.cursor,fingerprint);
    return this.store.read(owner,async tx=>{
      const table={accounts:"accounts",transactions:"transactions",budgets:"finance_budgets",contracts:"finance_contracts",bills:"finance_bills"}[q.kind];
      const extra=q.kind==="bills"?",t.due_on::text AS due_on":q.kind==="budgets"?",t.from_on::text AS from_on,t.to_on::text AS to_on":"";
      const items=(await tx.query<FinanceRow>(`SELECT t.*,r.revision,r.status${extra} FROM lp2.${table} t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.owner_id=$1 AND ($2::uuid IS NULL OR t.id=$2) AND ($3='all' OR r.status=$3) AND ($4::uuid IS NULL OR t.id>$4) ORDER BY t.id LIMIT $5`,[owner,q.id??null,q.status,after,q.limit+1])).rows;
      const next=items.length>q.limit?encodePlanningCursor(fingerprint,items[q.limit-1].id):null;items.splice(q.limit);
      if(q.id&&!items.length)fail("not_found","記録が見つかりません。",404);
      const pageIds=items.map(i=>i.id),ids=[...pageIds];
      if(q.kind==="accounts"){
        const [initials,postings]=await Promise.all([
          tx.query<{id:string;initial_amount:number|null;initial_on:string|null}>("SELECT id,initial_amount,initial_on::text FROM lp2.account_initial_balances WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,pageIds]),
          tx.query<{account_id:string;direction:string;amount:number;paid_on:string|null}>("SELECT p.account_id,p.direction,p.amount,p.paid_on::text FROM lp2.account_postings p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE p.owner_id=$1 AND p.account_id=ANY($2::uuid[]) AND r.status='active'",[owner,pageIds])
        ]);
        const initialById=new Map(initials.rows.map(i=>[i.id,i]));
        for(const item of items){const initial=initialById.get(item.id),changes=postings.rows.filter(p=>p.account_id===item.id),change=(p:{direction:string;amount:number})=>(p.direction==="in"?1n:-1n)*BigInt(p.amount);
          item.initial_amount=initial?.initial_amount??null;item.initial_on=initial?.initial_on??null;item.recorded_change=changes.reduce((n,p)=>n+change(p),0n).toString();
          item.balance=initial?.initial_amount!==null&&initial?.initial_amount!==undefined&&!changes.some(p=>p.paid_on===null)?(BigInt(initial.initial_amount)+changes.filter(p=>p.paid_on!>=initial.initial_on!).reduce((n,p)=>n+change(p),0n)).toString():null;
        }
      }
      if(q.kind==="transactions"){
        const [details,postings,allocations,related]=await Promise.all([
          tx.query<{id:string;title:string|null;occurred_on:string|null}>("SELECT t.id,COALESCE(d.title,p.title) title,COALESCE(d.occurred_on,CASE WHEN t.kind='expense' THEN p.purchased_on END)::text occurred_on FROM lp2.transactions t LEFT JOIN lp2.finance_transaction_details d ON d.owner_id=t.owner_id AND d.id=t.id LEFT JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])",[owner,pageIds]),
          tx.query<FinanceRow>("SELECT p.*,p.paid_on::text AS paid_on,a.name AS account_name,r.revision,r.status FROM lp2.account_postings p JOIN lp2.accounts a ON a.owner_id=p.owner_id AND a.id=p.account_id JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE p.owner_id=$1 AND p.transaction_id=ANY($2::uuid[]) ORDER BY p.id",[owner,pageIds]),
          tx.query<FinanceRow>("SELECT a.*,r.revision,r.status FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id WHERE a.owner_id=$1 AND a.transaction_id=ANY($2::uuid[]) ORDER BY a.id",[owner,pageIds]),
          tx.query<{id:string}>("SELECT refund_of id FROM lp2.transactions WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND refund_of IS NOT NULL UNION SELECT id FROM lp2.transactions WHERE owner_id=$1 AND refund_of=ANY($2::uuid[]) UNION SELECT id FROM lp2.bill_matches WHERE owner_id=$1 AND transaction_id=ANY($2::uuid[]) UNION SELECT bill_id id FROM lp2.bill_matches WHERE owner_id=$1 AND transaction_id=ANY($2::uuid[])",[owner,pageIds])
        ]);
        ids.push(...related.rows.map(r=>r.id),...postings.rows.flatMap(p=>[p.id,String(p.account_id)]),...allocations.rows.map(a=>a.id));
        const detailsById=new Map(details.rows.map(d=>[d.id,d]));
        for(const item of items){const d=detailsById.get(item.id);item.title=d?.title??"取引";item.occurred_on=d?.occurred_on??null;item.postings=postings.rows.filter(p=>p.transaction_id===item.id);item.allocations=allocations.rows.filter(a=>a.transaction_id===item.id);item.posted_amount=postings.rows.filter(p=>p.transaction_id===item.id&&p.status==="active").reduce((n,p)=>n+BigInt(Number(p.amount)),0n).toString();}
      }
      if(q.kind==="bills"){
        const matches=(await tx.query<FinanceRow>("SELECT m.*,r.status,r.revision FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND m.bill_id=ANY($2::uuid[]) ORDER BY m.id",[owner,pageIds])).rows;
        ids.push(...matches.map(m=>m.id),...items.filter(i=>i.contract_id).map(i=>String(i.contract_id)));
        for(const item of items){const own=matches.filter(m=>m.bill_id===item.id);item.matches=own;item.paid_amount=own.filter(m=>m.status==="active").reduce((n,m)=>n+BigInt(Number(m.amount)),0n).toString();item.outstanding_amount=(BigInt(Number(item.amount))-BigInt(String(item.paid_amount))).toString();item.payment_state=item.paid_amount==="0"?"unpaid":item.outstanding_amount==="0"?"paid":"partial";}
      }
      if(q.kind==="budgets"){
        const actuals=(await tx.query<{id:string;amount:string}>(`WITH spending AS (SELECT t.*,CASE WHEN t.kind='refund' THEN -1 ELSE 1 END sign,COALESCE(d.occurred_on,CASE WHEN t.kind='expense' THEN p.purchased_on END) fact_on FROM lp2.transactions t JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id LEFT JOIN lp2.finance_transaction_details d ON d.owner_id=t.owner_id AND d.id=t.id LEFT JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id WHERE t.owner_id=$1 AND tr.status='active' AND t.kind IN ('expense','refund')), assigned AS (SELECT a.transaction_id,a.amount,a.category,a.domain FROM lp2.transaction_domain_allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id WHERE a.owner_id=$1 AND ar.status='active' UNION ALL SELECT a.transaction_id,a.amount,NULL::text,CASE WHEN (SELECT count(*) FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.confirmed)=1 THEN (SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.confirmed LIMIT 1) ELSE NULL END FROM lp2.allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id WHERE a.owner_id=$1 AND ar.status='active') SELECT b.id,COALESCE(sum(s.sign*CASE WHEN b.category IS NULL AND b.domain IS NULL THEN s.amount::bigint::numeric ELSE (SELECT COALESCE(sum(a.amount::bigint::numeric),0) FROM assigned a WHERE a.transaction_id=s.id AND (b.category IS NULL OR a.category=b.category) AND (b.domain IS NULL OR a.domain=b.domain)) END),0)::text amount FROM lp2.finance_budgets b LEFT JOIN spending s ON s.fact_on BETWEEN b.from_on AND b.to_on WHERE b.owner_id=$1 AND b.id=ANY($2::uuid[]) GROUP BY b.id`,[owner,pageIds])).rows;
        const byId=new Map(actuals.map(r=>[r.id,r.amount]));for(const item of items)item.actual_amount=byId.get(item.id)??"0";
      }
      const totals=(await tx.query<{income:string;spending:string;unposted:string}>(`SELECT COALESCE(sum(t.amount::bigint::numeric) FILTER(WHERE t.kind='income'),0)::text income,COALESCE(sum(CASE WHEN t.kind='expense' THEN t.amount::bigint::numeric WHEN t.kind='refund' THEN -t.amount::bigint::numeric ELSE 0 END),0)::text spending,COALESCE(sum(CASE WHEN t.kind='transfer' THEN 0 ELSE t.amount::bigint::numeric-(SELECT COALESCE(sum(p.amount::bigint::numeric),0) FROM lp2.account_postings p JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id WHERE p.owner_id=t.owner_id AND p.transaction_id=t.id AND pr.status='active') END),0)::text unposted FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.owner_id=$1 AND r.status='active'`,[owner])).rows[0];
      return {items,next_cursor:next,refs:await this.refs(tx,owner,ids),totals,deadlines:q.kind==="bills"?items.filter(i=>i.state==="open"&&i.status==="active"&&i.outstanding_amount!=="0").map(i=>({record_ref:{type:"finance_bill",id:i.id,revision:i.revision},title:String(i.title),due:i.due_on?{kind:"date" as const,date:String(i.due_on)}:{kind:"unknown" as const},outstanding_amount:String(i.outstanding_amount),detail_url:`/manage/money?f-kind=bills&f-id=${i.id}`})):[]};
    });
  }
}


