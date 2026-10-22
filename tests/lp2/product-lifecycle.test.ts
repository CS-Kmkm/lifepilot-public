import {randomUUID as key} from "node:crypto";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {EmbeddedLp2Store} from "../../src/lp2/store";
import {Lp2ProductService} from "../../src/lp2/products";
import {Lp2ProductLifecycleService} from "../../src/lp2/product-lifecycle";
import {Lp2InventoryService} from "../../src/lp2/inventory";
import {Lp2Service} from "../../src/lp2/service";
import {Lp2ReviewSearchService} from "../../src/lp2/review-search";
import {exportLp2,restoreLp2} from "../../src/lp2/recovery";
import type {ProductLifecycleContent} from "../../src/contracts/lp2-product-lifecycle";
describe("product lifecycle",()=>{
 const store=new EmbeddedLp2Store(),products=new Lp2ProductService(store),lifecycle=new Lp2ProductLifecycleService(store),inventory=new Lp2InventoryService(store),purchases=new Lp2Service(store);
 beforeAll(()=>store.initialize(),120000);afterAll(()=>store.close());
 const create=(owner:string,name="米")=>products.createProduct(owner,{operation_key:key(),name,unit:"個",product_kind:"material",domains:["food"]});
 async function change(owner:string,content:ProductLifecycleContent){const p=await lifecycle.preview(owner,content),input={operation_key:key(),content,expected_revisions:p.refs,impact_acknowledgement:p.acknowledgement};return {result:await lifecycle.apply(owner,input),input};}
 it("corrects and bulk classifies products without rewriting purchase allocations; replays and retains snapshots",async()=>{
  const owner=key(),a=await create(owner),b=await create(owner,"茶");
  await purchases.createPurchase(owner,{operation_key:key(),title:"購入",purchased_on:null,lines:[{product_id:a.product_id,name:"米",unit:"個",product_kind:"material",quantity:2,amount:300,domains:["food"]}]});
  const before=await exportLp2(store,owner);await change(owner,{action:"correct",product_id:a.product_id,name:"お米",unit:"個"});
  const {input,result}=await change(owner,{action:"classify",product_ids:[a.product_id,b.product_id],domains:["household"]});expect(await lifecycle.apply(owner,input)).toEqual(result);
  const after=await exportLp2(store,owner);expect(after.tables.purchase_lines).toEqual(before.tables.purchase_lines);expect(after.tables.allocations).toEqual(before.tables.allocations);expect(after.tables.stock_movements).toEqual(before.tables.stock_movements);
  expect((await lifecycle.detail(owner,a.product_id)).product.domains).toEqual(["household"]);expect((await lifecycle.detail(owner,a.product_id)).history.map(h=>h.name)).toEqual(["お米","お米","米"]);
 });
 it("retires selection identity while preserving stock operations and can explicitly reactivate",async()=>{
  const owner=key(),a=await create(owner);await change(owner,{action:"retire",product_ids:[a.product_id]});
  expect((await products.listProducts(owner,{})).items).toEqual([]);expect((await products.listProducts(owner,{status:"all"})).items).toHaveLength(1);
  const d=await inventory.getInventory(owner,a.product_id);await inventory.recordMovements(owner,{operation_key:key(),expected_revisions:d.refs,movements:[{product_id:a.product_id,movement_kind:"use",quantity:1,position:{kind:"before_first"}}]});
  await expect(purchases.createPurchase(owner,{operation_key:key(),title:"古い候補",purchased_on:null,lines:[{product_id:a.product_id,name:"米",unit:"個",product_kind:"material",quantity:1,amount:100,domains:[]}]})).rejects.toMatchObject({code:"product_lifecycle_conflict"});
  await change(owner,{action:"reactivate",product_ids:[a.product_id]});expect((await products.listProducts(owner,{})).items).toHaveLength(1);
 });
 it("merges identity explicitly while retaining independent observed ledgers, search aliases and restoration",async()=>{
  const owner=key(),a=await create(owner,"旧米"),b=await create(owner,"正本米");
  for(const [id,quantity] of [[a.product_id,4],[b.product_id,7]] as const){const impact=await inventory.previewImpact(owner,{action:"observation.record_current",product_id:id,value:{kind:"exact",quantity}});await inventory.recordCurrentObservation(owner,{operation_key:key(),product_id:id,value:{kind:"exact",quantity},covers_all_recorded_actuals:true,expected_revisions:impact.refs,impact_acknowledgement:impact.acknowledgement});}
  const before=await exportLp2(store,owner),p=await lifecycle.preview(owner,{action:"merge",source_id:a.product_id,target_id:b.product_id});expect(p.stocks.map(s=>s.quantity).sort()).toEqual(["4","7"]);
  await change(owner,{action:"merge",source_id:a.product_id,target_id:b.product_id});
  expect((await products.listProducts(owner,{})).items.map(p=>p.id)).toEqual([b.product_id]);const detail=await lifecycle.detail(owner,a.product_id);expect(detail.canonical.id).toBe(b.product_id);expect(detail.aliases.map(p=>p.id)).toEqual([a.product_id]);
  const hits=await new Lp2ReviewSearchService(store).search(owner,{q:"旧米",type:"product"});expect(hits.items.find(p=>p.id===b.product_id)?.href).toBe(`/manage/products?id=${b.product_id}`);
  const after=await exportLp2(store,owner);expect(after.tables.stock_movements).toEqual(before.tables.stock_movements);expect(after.tables.stock_observations).toEqual(before.tables.stock_observations);
  const dest=key();await restoreLp2(store,dest,after,owner);expect((await lifecycle.detail(dest,a.product_id)).canonical.id).toBe(b.product_id);expect((await inventory.getInventory(dest,a.product_id)).projection.current.quantity).toBe("4");expect((await inventory.getInventory(dest,b.product_id)).projection.current.quantity).toBe("7");
 });
 it("rejects changed impact, duplicate refs, stale refs and foreign owners atomically",async()=>{
  const owner=key(),a=await create(owner),c:ProductLifecycleContent={action:"retire",product_ids:[a.product_id]},p=await lifecycle.preview(owner,c),base={operation_key:key(),content:c,expected_revisions:p.refs,impact_acknowledgement:p.acknowledgement};
  const before=await exportLp2(store,owner);await expect(lifecycle.apply(owner,{...base,impact_acknowledgement:"0".repeat(64)})).rejects.toMatchObject({code:"impact_changed"});expect((await exportLp2(store,owner)).tables).toEqual(before.tables);
  await expect(lifecycle.apply(owner,{...base,expected_revisions:[...p.refs,p.refs[0]]})).rejects.toMatchObject({code:"revision_conflict"});await expect(lifecycle.detail(key(),a.product_id)).rejects.toMatchObject({code:"not_found"});
  await change(owner,{action:"classify",product_ids:[a.product_id],domains:[]});await expect(lifecycle.apply(owner,base)).rejects.toMatchObject({code:"revision_conflict"});
 });
 it("refuses incompatible units, merged chains and retirement of a live canonical group",async()=>{
  const owner=key(),a=await create(owner),b=await create(owner),c=await create(owner);await change(owner,{action:"merge",source_id:a.product_id,target_id:b.product_id});
  await expect(lifecycle.preview(owner,{action:"merge",source_id:b.product_id,target_id:c.product_id})).rejects.toMatchObject({code:"product_lifecycle_conflict"});await expect(lifecycle.preview(owner,{action:"retire",product_ids:[b.product_id]})).rejects.toMatchObject({code:"product_lifecycle_conflict"});
  await expect(lifecycle.preview(owner,{action:"merge",source_id:a.product_id,target_id:c.product_id})).rejects.toMatchObject({code:"product_lifecycle_conflict"});
  const d=await products.createProduct(owner,{operation_key:key(),name:"kg米",unit:"kg",product_kind:"material",domains:[]});await expect(lifecycle.preview(owner,{action:"merge",source_id:c.product_id,target_id:d.product_id})).rejects.toMatchObject({code:"product_lifecycle_conflict"});
 });
 it("guards SQL history and canonical invariants and rejects corrupt recovery",async()=>{
  const owner=key(),a=await create(owner),b=await create(owner);await change(owner,{action:"merge",source_id:a.product_id,target_id:b.product_id});const before=await exportLp2(store,owner);
  await expect(store.transact(owner,tx=>tx.query("UPDATE lp2.product_lifecycle SET canonical_id=$3 WHERE owner_id=$1 AND product_id=$2",[owner,a.product_id,a.product_id]))).rejects.toMatchObject({code:"23514"});
  await expect(store.transact(owner,tx=>tx.query("UPDATE lp2.products SET unit='kg' WHERE owner_id=$1 AND id=$2",[owner,b.product_id]))).rejects.toMatchObject({code:"23514"});
  await expect(store.transact(owner,tx=>tx.query("DELETE FROM lp2.product_lifecycle_history WHERE owner_id=$1",[owner]))).rejects.toMatchObject({code:"23514"});expect((await exportLp2(store,owner)).tables).toEqual(before.tables);
  const bad=structuredClone(before);bad.tables.product_lifecycle[0].canonical_id=bad.tables.product_lifecycle[0].product_id;await expect(restoreLp2(store,key(),bad,owner)).rejects.toMatchObject({code:"invalid_recovery_facts"});
 });
 it("refuses revision exhaustion before any partial write",async()=>{
  const owner=key(),a=await create(owner),b=await create(owner);await store.transact(owner,tx=>tx.query("UPDATE lp2.records SET revision=2147483647 WHERE owner_id=$1 AND id=$2",[owner,b.product_id]));const before=await exportLp2(store,owner);
  await expect(change(owner,{action:"classify",product_ids:[a.product_id,b.product_id],domains:["work"]})).rejects.toMatchObject({code:"revision_exhausted"});expect((await exportLp2(store,owner)).tables).toEqual(before.tables);
 });
});
