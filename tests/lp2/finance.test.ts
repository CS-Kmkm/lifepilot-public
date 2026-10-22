import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";
const key=()=>randomUUID(), date="2026-10-20";
const merge=(...refs:RecordRef[][])=>[...new Map(refs.flat().map(r=>[r.id,r])).values()];
function suite(name:string,factory:()=>Lp2Store){describe(name,()=>{
  let store:Lp2Store,finance:Lp2FinanceService,purchases:Lp2Service;
  beforeAll(async()=>{store=factory();await store.initialize();finance=new Lp2FinanceService(store);purchases=new Lp2Service(store);},120000);
  afterAll(async()=>{await store?.close();});
  const account=(owner:string,initial_amount:number|null=10000)=>finance.saveAccount(owner,{operation_key:key(),expected_revisions:[],name:"口座",initial_amount,initial_on:initial_amount===null?null:date});
  const view=(owner:string,id:string)=>finance.query(owner,{kind:"transactions",id});
  const make=(owner:string,change:Record<string,unknown>={})=>finance.createTransaction(owner,{operation_key:key(),expected_revisions:[],kind:"expense",title:"支出",occurred_on:date,amount:1000,postings:[],allocations:[],...change});
  it("posts a purchase once, preserves replay and partial account assignment",async()=>{
    const owner=key(),a=await account(owner);
    const p=await purchases.createPurchase(owner,{operation_key:key(),title:"混在購入",purchased_on:date,lines:[{name:"食材",unit:"個",product_kind:"material",quantity:1,amount:800,domains:["food"]},{name:"洗剤",unit:"個",product_kind:"material",quantity:1,amount:200,domains:["household"]}]});
    const before=await view(owner,p.transaction_id),input={operation_key:key(),transaction_id:p.transaction_id,postings:[{account_id:a.id,direction:"out",amount:600,paid_on:date}],expected_revisions:merge(before.refs,a.refs)};
    const posted=await finance.postTransaction(owner,input);expect(await finance.postTransaction(owner,input)).toEqual(posted);
    expect((await view(owner,p.transaction_id)).totals).toEqual({income:"0",spending:"1000",unposted:"400"});
    expect((await finance.query(owner,{kind:"accounts",id:a.id})).items[0].balance).toBe("9400");
    expect((await store.query<{n:string}>(owner,"SELECT count(*)::text n FROM lp2.transactions WHERE owner_id=$1",[owner])).rows[0].n).toBe("1");
    await expect(finance.postTransaction(owner,{...input,operation_key:key()})).rejects.toMatchObject({code:"revision_conflict"});
  });
  it("keeps unknown opening balance unknown while exposing recorded change",async()=>{
    const owner=key(),a=await account(owner,null);await make(owner,{kind:"income",postings:[{account_id:a.id,direction:"in",amount:1000,paid_on:date}],expected_revisions:a.refs});
    const item=(await finance.query(owner,{kind:"accounts",id:a.id})).items[0];expect(item.balance).toBeNull();expect(item.recorded_change).toBe("1000");
  });
  it("creates paired transfer without spending and rolls back invalid transfer",async()=>{
    const owner=key(),a=await account(owner),b=await account(owner);
    await make(owner,{kind:"transfer",postings:[{account_id:a.id,direction:"out",amount:1000,paid_on:date},{account_id:b.id,direction:"in",amount:1000,paid_on:date}],expected_revisions:merge(a.refs,b.refs)});
    expect((await finance.query(owner,{kind:"transactions"})).totals.spending).toBe("0");
    await expect(make(owner,{kind:"transfer"})).rejects.toMatchObject({code:"invalid_transfer"});
    expect((await finance.query(owner,{kind:"transactions"})).items).toHaveLength(1);
  });
  it("preserves independent contract, bill and payment states and partial reconciliation",async()=>{
    const owner=key(),contract=await finance.saveContract(owner,{operation_key:key(),expected_revisions:[],title:"契約",state:"active"});
    const bill=await finance.saveBill(owner,{operation_key:key(),expected_revisions:contract.refs,title:"請求",contract_id:contract.id,amount:1000,due_on:date,state:"open"});
    const expense=await make(owner,{amount:400});
    const match=await finance.matchBill(owner,{operation_key:key(),expected_revisions:merge(bill.refs.filter(r=>r.id===bill.id),expense.refs),bill_id:bill.id,transaction_id:expense.id,amount:400});
    const b=(await finance.query(owner,{kind:"bills",id:bill.id}));expect(b.items[0].payment_state).toBe("partial");expect(b.deadlines[0].outstanding_amount).toBe("600");
    await finance.saveContract(owner,{operation_key:key(),expected_revisions:contract.refs,id:contract.id,title:"契約",state:"ended"});
    expect((await finance.query(owner,{kind:"bills",id:bill.id})).items[0].state).toBe("open");
    await expect(finance.cancelTransaction(owner,{operation_key:key(),transaction_id:expense.id,expected_revisions:(await view(owner,expense.id)).refs})).rejects.toMatchObject({code:"finance_conflict"});
    await finance.unmatchBill(owner,{operation_key:key(),match_id:match.id,expected_revisions:(await view(owner,expense.id)).refs});
    expect((await finance.query(owner,{kind:"bills",id:bill.id})).items[0].payment_state).toBe("unpaid");
  });
  it("rejects excess matching and refunds atomically",async()=>{
    const owner=key(),expense=await make(owner);
    const refund=await make(owner,{kind:"refund",amount:300,refund_of:expense.id,expected_revisions:expense.refs});
    expect((await view(owner,expense.id)).totals.spending).toBe("700");
    await expect(make(owner,{kind:"refund",amount:701,refund_of:expense.id,expected_revisions:(await view(owner,expense.id)).refs})).rejects.toMatchObject({code:"finance_conflict"});
    await expect(finance.cancelTransaction(owner,{operation_key:key(),transaction_id:expense.id,expected_revisions:(await view(owner,expense.id)).refs})).rejects.toMatchObject({code:"finance_conflict"});
    await finance.cancelTransaction(owner,{operation_key:key(),transaction_id:refund.id,expected_revisions:(await view(owner,refund.id)).refs});
    expect((await view(owner,expense.id)).totals.spending).toBe("1000");
  });
  it("uses independent category/domain allocation and exact large totals",async()=>{
    const owner=key();await make(owner,{amount:Number.MAX_SAFE_INTEGER});await make(owner,{amount:Number.MAX_SAFE_INTEGER});
    expect((await finance.query(owner,{kind:"transactions"})).totals.spending).toBe("18014398509481982");
    const other=key();await make(other,{allocations:[{domain:"food",category:"groceries",amount:800}]});
    const b=await finance.saveBudget(other,{operation_key:key(),expected_revisions:[],title:"食費",from:date,to:date,amount:2000,category:"groceries",domain:"food"});
    expect((await finance.query(other,{kind:"budgets",id:b.id})).items[0].actual_amount).toBe("800");
  });
  it("separates owners, preserves cancelled history, and paginates",async()=>{
    const owner=key(),t=await make(owner);await make(owner);await expect(view(key(),t.id)).rejects.toMatchObject({code:"not_found"});
    const page=await finance.query(owner,{kind:"transactions",limit:1});expect(page.next_cursor).toBeTruthy();expect((await finance.query(owner,{kind:"transactions",limit:1,cursor:page.next_cursor})).items[0].id).not.toBe(page.items[0].id);
    await finance.cancelTransaction(owner,{operation_key:key(),transaction_id:t.id,expected_revisions:t.refs});expect((await finance.query(owner,{kind:"transactions",status:"cancelled"})).items[0].id).toBe(t.id);
  });
  it("restores all finance families into an empty independent owner and rejects corrupt balances",async()=>{
    const owner=key(),a=await account(owner),t=await make(owner,{postings:[{account_id:a.id,direction:"out",amount:1000,paid_on:date}],expected_revisions:a.refs});
    const bundle=await exportLp2(store,owner),dest=key();await restoreLp2(store,dest,bundle,owner);
    expect((await finance.query(dest,{kind:"accounts",id:a.id})).items[0].balance).toBe("9000");expect((await view(dest,t.id)).totals.spending).toBe("1000");
    const bad=structuredClone(bundle);bad.tables.account_postings[0].amount=1001;await expect(restoreLp2(store,key(),bad,owner)).rejects.toMatchObject({code:"invalid_recovery_facts"});
  });
  it("binds continuation cursors to owner, family, status and page size",async()=>{
    const owner=key();await make(owner);await make(owner);const first=await finance.query(owner,{kind:"transactions",limit:1});
    for(const query of [{kind:"accounts",limit:1},{kind:"transactions",limit:1,status:"all"},{kind:"transactions",limit:2}])await expect(finance.query(owner,{...query,cursor:first.next_cursor})).rejects.toMatchObject({code:"invalid_cursor"});
    await expect(finance.query(key(),{kind:"transactions",limit:1,cursor:first.next_cursor})).rejects.toMatchObject({code:"invalid_cursor"});
  });
  it("counts the opening day's postings and preserves unknown posting dates",async()=>{
    const owner=key(),a=await account(owner);await make(owner,{amount:100,expected_revisions:a.refs,postings:[{account_id:a.id,direction:"out",amount:100,paid_on:"2026-10-19"}]});
    await make(owner,{amount:200,expected_revisions:a.refs,postings:[{account_id:a.id,direction:"out",amount:200,paid_on:date}]});
    expect((await finance.query(owner,{kind:"accounts",id:a.id})).items[0].balance).toBe("9800");
    await make(owner,{amount:300,expected_revisions:a.refs,postings:[{account_id:a.id,direction:"out",amount:300,paid_on:null}]});
    expect((await finance.query(owner,{kind:"accounts",id:a.id})).items[0].balance).toBeNull();
  });
  it("reuses purchase allocations in budgets including unallocated money",async()=>{
    const owner=key();await purchases.createPurchase(owner,{operation_key:key(),title:"予算の購入",purchased_on:date,lines:[{name:"食材",unit:"個",product_kind:"material",quantity:1,amount:800,domains:["food"]},{name:"洗剤",unit:"個",product_kind:"material",quantity:1,amount:200,domains:["household"]}]});
    await make(owner,{amount:300});const budget=await finance.saveBudget(owner,{operation_key:key(),expected_revisions:[],title:"全体",from:date,to:date,amount:2000,category:null,domain:null});expect((await finance.query(owner,{kind:"budgets",id:budget.id})).items[0].actual_amount).toBe("1300");
    const food=await finance.saveBudget(owner,{operation_key:key(),expected_revisions:[],title:"食事",from:date,to:date,amount:2000,category:null,domain:"food"});expect((await finance.query(owner,{kind:"budgets",id:food.id})).items[0].actual_amount).toBe("800");
  });
  it("links partial refund allocations to the original and refuses changed categories",async()=>{
    const owner=key(),expense=await make(owner,{allocations:[{domain:"food",category:"groceries",amount:800}]});
    const original=(await view(owner,expense.id)).items[0].allocations as {id:string}[];
    await make(owner,{kind:"refund",amount:300,refund_of:expense.id,expected_revisions:(await view(owner,expense.id)).refs,allocations:[{domain:"food",category:"groceries",amount:300,refund_of_allocation_id:original[0].id}]});
    await expect(make(owner,{kind:"refund",amount:100,refund_of:expense.id,expected_revisions:(await view(owner,expense.id)).refs,allocations:[{domain:"work",category:"groceries",amount:100,refund_of_allocation_id:original[0].id}]})).rejects.toMatchObject({code:"finance_conflict"});
    const b=await finance.saveBudget(owner,{operation_key:key(),expected_revisions:[],title:"食費",from:date,to:date,amount:2000,category:"groceries",domain:"food"});expect((await finance.query(owner,{kind:"budgets",id:b.id})).items[0].actual_amount).toBe("500");
  });
  it("preserves cancelled posting and allocation facts during standalone correction",async()=>{
    const owner=key(),a=await account(owner),expense=await make(owner,{postings:[{account_id:a.id,direction:"out",amount:1000,paid_on:date}],expected_revisions:a.refs,allocations:[{domain:"food",category:"groceries",amount:800}]});
    await finance.correctTransaction(owner,{operation_key:key(),transaction_id:expense.id,expected_revisions:(await view(owner,expense.id)).refs,title:"訂正",occurred_on:date,amount:500,postings:[{account_id:a.id,direction:"out",amount:500,paid_on:date}],allocations:[]});
    const latest=await view(owner,expense.id);expect(latest.totals.spending).toBe("500");expect((latest.items[0].postings as {status:string}[]).map(p=>p.status).sort()).toEqual(["active","cancelled"]);expect((await finance.query(owner,{kind:"accounts",id:a.id})).items[0].balance).toBe("9500");
  });
  it("rejects bill overmatch atomically and restores independent bill states",async()=>{
    const owner=key(),expense=await make(owner),bill=await finance.saveBill(owner,{operation_key:key(),expected_revisions:[],title:"請求",contract_id:null,amount:700,due_on:null,state:"open"});
    const before=await exportLp2(store,owner);await expect(finance.matchBill(owner,{operation_key:key(),bill_id:bill.id,transaction_id:expense.id,amount:701,expected_revisions:merge(bill.refs,expense.refs)})).rejects.toMatchObject({code:"finance_conflict"});expect((await exportLp2(store,owner)).tables).toEqual(before.tables);
    await finance.matchBill(owner,{operation_key:key(),bill_id:bill.id,transaction_id:expense.id,amount:600,expected_revisions:merge(bill.refs,expense.refs)});
    const bundle=await exportLp2(store,owner),dest=key();await restoreLp2(store,dest,bundle,owner);expect((await finance.query(dest,{kind:"bills",id:bill.id})).items[0].payment_state).toBe("partial");
  });
  it("exposes an atomic internal posting writer whose outer transaction controls rollback",async()=>{
    const owner=key(),a=await account(owner),expense=await make(owner),payload={operation_key:key(),transaction_id:expense.id,expected_revisions:merge(a.refs,expense.refs),postings:[{account_id:a.id,direction:"out" as const,amount:1000,paid_on:date}]};
    await expect(store.transact(owner,async tx=>{const result=await finance.postInTransaction(tx,owner,payload);expect(result.posting_ids).toHaveLength(1);throw new Error("synthetic outer failure");})).rejects.toThrow("synthetic outer failure");
    expect((await view(owner,expense.id)).items[0].posted_amount).toBe("0");expect((await finance.query(owner,{kind:"accounts",id:a.id})).items[0].balance).toBe("10000");
    const refs=await store.read(owner,tx=>finance.postRefsInTransaction(tx,owner,expense.id,[a.id]));expect(refs).toEqual(merge(a.refs,expense.refs).sort((a,b)=>a.id.localeCompare(b.id)));
  });
  it("enforces finance invariants for direct SQL mutations and rollback",async()=>{
    const owner=key(),a=await account(owner),expense=await make(owner,{postings:[{account_id:a.id,direction:"out",amount:1000,paid_on:date}],expected_revisions:a.refs});
    const before=await exportLp2(store,owner);
    await expect(store.transact(owner,tx=>tx.query("UPDATE lp2.account_postings SET direction='in' WHERE owner_id=$1 AND transaction_id=$2",[owner,expense.id]))).rejects.toMatchObject({code:"23514"});
    await expect(store.transact(owner,tx=>tx.query("UPDATE lp2.transactions SET amount=999 WHERE owner_id=$1 AND id=$2",[owner,expense.id]))).rejects.toMatchObject({code:"23514"});
    expect((await exportLp2(store,owner)).tables).toEqual(before.tables);
    const bad=structuredClone(before);bad.tables.account_postings[0].direction="in";await expect(restoreLp2(store,key(),bad,owner)).rejects.toMatchObject({code:"invalid_recovery_facts"});
  });
});}
suite("finance embedded",()=>new EmbeddedLp2Store());
if(process.env.LIFEPILOT_LP2_TEST_DATABASE_URL)suite("finance real PostgreSQL",()=>new PgLp2Store(new Pool({connectionString:process.env.LIFEPILOT_LP2_TEST_DATABASE_URL,max:4})));


