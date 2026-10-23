import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2Service } from "../../src/lp2/service";
import { readRecordProvenance } from "../../src/lp2/provenance";
import type { IngestionCandidate } from "../../src/contracts/lp2-ingestion";

describe("local acquisition and atomic reconciliation",()=>{
  const store=new EmbeddedLp2Store(), ingestion=new Lp2IngestionService(store),finance=new Lp2FinanceService(store);
  beforeAll(()=>store.initialize(),120000);afterAll(()=>store.close());
  const connection=async(owner:string,auto=false)=>(await ingestion.saveConnection(owner,{operation_key:key(),expected_revisions:[],name:"合成レシート",method:"synthetic",authorized:true,auto_apply:auto,external_send:false})).id;
  const purchase=(day="2026-10-20",product?:string):IngestionCandidate=>({kind:"purchase",content:{title:"買い物",purchased_on:day,lines:[{...(product?{product_id:product}:{}),name:"米",unit:"袋",product_kind:"material",quantity:1,amount:500,domains:["food"],stock_effect:"none"}]}});
  const receive=async(owner:string,c:string,candidate:IngestionCandidate,external:string=key(),revision="1",raw:string=key())=>ingestion.receive(owner,{operation_key:key(),expected_revisions:[],connection_id:c,external_id:external,source_revision:revision,raw_text:raw,observed_on:"2026-10-20",candidate});
  const apply=async(owner:string,id:string,ack=true)=>{const p=await ingestion.preview(owner,{source_item_id:id});return ingestion.apply(owner,{operation_key:key(),source_item_id:id,expected_revisions:p.refs,preview_digest:p.digest,acknowledge_similar:ack});};
  it("receipt then partial payment creates exactly one expense, stable replay preserves provenance",async()=>{
    const owner=key(),c=await connection(owner),candidate=purchase(),external=key(),raw="receipt one";
    const receipt=await receive(owner,c,candidate,external,"1",raw);await apply(owner,receipt.id);
    const account=await finance.saveAccount(owner,{operation_key:key(),expected_revisions:[],name:"財布",initial_amount:null,initial_on:null});
    const bundle=await exportLp2(store,owner),transaction=bundle.tables.transactions[0].id;
    const payment=await receive(owner,c,{kind:"payment",amount:200,paid_on:"2026-10-20",transaction_id:null,account_id:null});
    expect((await ingestion.preview(owner,{source_item_id:payment.id})).conflict).toBe(true);
    expect((await exportLp2(store,owner)).tables.transactions).toHaveLength(1);
    const selected:IngestionCandidate={kind:"payment",amount:200,paid_on:"2026-10-20",transaction_id:transaction,account_id:account.id};
    const preview=await ingestion.preview(owner,{source_item_id:payment.id,candidate:selected});
    await ingestion.apply(owner,{operation_key:key(),source_item_id:payment.id,candidate:selected,expected_revisions:preview.refs,preview_digest:preview.digest});
    const after=await exportLp2(store,owner);expect(after.tables.transactions).toHaveLength(1);expect(after.tables.account_postings).toHaveLength(1);
    expect(after.tables.ingestion_interpretations.filter(v=>v.source_item_id===payment.id)).toHaveLength(2);
    expect(after.tables.records.find(r=>r.id===account.id)?.source_item_id).toBeNull();
    expect((await receive(owner,c,candidate,external,"1",raw))).toMatchObject({id:receipt.id,duplicate:true,state:"applied"});
  });
  it("no stable ID keeps two events pending and requires explicit acknowledgement",async()=>{
    const owner=key(),c=await connection(owner);const raw={operation_key:key(),expected_revisions:[],connection_id:c,external_id:null,source_revision:null,raw_text:"same",observed_on:null,candidate:purchase()};
    const first=await ingestion.receive(owner,raw);await apply(owner,first.id);
    const second=await ingestion.receive(owner,{...raw,operation_key:key()});expect(second.id).not.toBe(first.id);
    await expect(apply(owner,second.id,false)).rejects.toMatchObject({code:"source_similar"});
    await apply(owner,second.id,true);expect((await exportLp2(store,owner)).tables.transactions).toHaveLength(2);
  });
  it("same identity changed version never overwrites previously edited facts",async()=>{
    const owner=key(),c=await connection(owner),external=key(),first=await receive(owner,c,purchase(),external);await apply(owner,first.id);
    const before=await exportLp2(store,owner),purchaseId=before.tables.purchases[0].id;
    await store.transact(owner,async tx=>{await tx.query("UPDATE lp2.purchases SET title='本人の訂正' WHERE owner_id=$1 AND id=$2",[owner,purchaseId]);await tx.query("UPDATE lp2.records SET revision=revision+1 WHERE owner_id=$1 AND id=$2",[owner,purchaseId]);});
    const next=await receive(owner,c,purchase(),external,"2");expect((await ingestion.preview(owner,{source_item_id:next.id})).conflict).toBe(true);
    await expect(apply(owner,next.id)).rejects.toMatchObject({code:"source_conflict"});expect((await exportLp2(store,owner)).tables.purchases[0].title).toBe("本人の訂正");
  });
  it("bounded rule applies qualifying new event without confirmation; limit conflict stays pending",async()=>{
    const owner=key(),c=await connection(owner,true),products=new Lp2ProductService(store);
    const product=(await products.createProduct(owner,{operation_key:key(),name:"米",unit:"袋",product_kind:"material",domains:["food"]})).product_id;
    await expect(ingestion.saveRule(owner,{operation_key:key(),expected_revisions:[],connection_id:c,product_ids:[product],max_amount:500,max_quantity:1,valid_from:"2026-10-01",valid_to:"2026-10-31",enabled:true})).rejects.toMatchObject({code:"source_rule_unconfirmed"});
    const first=await receive(owner,c,purchase("2026-10-20",product));await apply(owner,first.id);
    await ingestion.saveRule(owner,{operation_key:key(),expected_revisions:[],connection_id:c,product_ids:[product],max_amount:500,max_quantity:1,valid_from:"2026-10-01",valid_to:"2026-10-31",enabled:true});
    const second=await receive(owner,c,purchase("2026-10-21",product));expect(second.state).toBe("applied");
    const large=purchase("2026-10-22",product);if(large.kind==='purchase')large.content.lines[0].amount=501;
    const third=await receive(owner,c,large);expect(third.state).toBe("needs_review");expect((await exportLp2(store,owner)).tables.transactions).toHaveLength(2);
  });
  it("lists received items newest first and continues by time and id without repeats or gaps",async()=>{
    const owner=key(),c=await connection(owner),received=[];for(let n=0;n<5;n++)received.push((await receive(owner,c,purchase())).id);
    const first=await ingestion.list(owner,{kind:'items',limit:2});expect(first.total_count).toBe(5);expect(first.has_more).toBe(true);
    const second=await ingestion.list(owner,{kind:'items',limit:2,cursor:first.next_cursor!}),third=await ingestion.list(owner,{kind:'items',limit:2,cursor:second.next_cursor!});
    expect([...first.items,...second.items,...third.items].map(i=>i.id)).toEqual([...received].reverse());expect(third.has_more).toBe(false);
    // A continuation belongs to its query: another state filter or owner refuses it.
    await expect(ingestion.list(owner,{kind:'items',state:'needs_review',limit:2,cursor:first.next_cursor!})).rejects.toMatchObject({status:422});
    await expect(ingestion.list(key(),{kind:'items',limit:2,cursor:first.next_cursor!})).rejects.toMatchObject({status:422});
    // Same query, impossible time: refused as a stale continuation, never sent to SQL.
    const forged=(at:string)=>Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(first.next_cursor!,'base64url').toString()),at})).toString('base64url');
    for(const at of ['2026-99-99 99:99:99+99','2026-02-31 00:00:00+00','2026-10-22 24:00:00+09'])await expect(ingestion.list(owner,{kind:'items',limit:2,cursor:forged(at)})).rejects.toMatchObject({status:422,code:'invalid_input'});
  });
  it("judges a candidate with a paid total by what was paid: the rule cap and the similar-purchase check",async()=>{
    const owner=key(),c=await connection(owner,true),products=new Lp2ProductService(store);
    const product=(await products.createProduct(owner,{operation_key:key(),name:"米",unit:"袋",product_kind:"material",domains:["food"]})).product_id;
    const first=await receive(owner,c,purchase("2026-10-20",product));await apply(owner,first.id);
    await ingestion.saveRule(owner,{operation_key:key(),expected_revisions:[],connection_id:c,product_ids:[product],max_amount:500,max_quantity:1,valid_from:"2026-10-01",valid_to:"2026-10-31",enabled:true});
    // 500 of lines paid as 540 exceeds the 500 cap: it waits for review instead of applying automatically.
    const taxed=purchase("2026-10-21",product);if(taxed.kind==='purchase')taxed.content.paid_total=540;
    const received=await receive(owner,c,taxed);expect(received.state).toBe("needs_review");
    await apply(owner,received.id);
    // The stored 540 expense is found as similar for another 540 paid on the same day, not compared with its 500 of lines.
    const again=await receive(owner,c,taxed);const preview=await ingestion.preview(owner,{source_item_id:again.id});
    expect(preview.similar.some(s=>s.amount==="540")).toBe(true);
  });
  it("revocation blocks queued apply; rejection and retry preserve raw; other owner cannot read",async()=>{
    const owner=key(),c=await connection(owner),item=await receive(owner,c,purchase());const preview=await ingestion.preview(owner,{source_item_id:item.id});
    await ingestion.saveConnection(owner,{id:c,operation_key:key(),expected_revisions:preview.refs.filter(r=>r.type==='source_connection'),name:"停止",method:"synthetic",authorized:false,auto_apply:false,external_send:false});
    await expect(ingestion.apply(owner,{operation_key:key(),source_item_id:item.id,expected_revisions:preview.refs,preview_digest:preview.digest})).rejects.toMatchObject({code:"revision_conflict"});
    await expect(ingestion.get(key(),item.id)).rejects.toMatchObject({code:"not_found"});
    await ingestion.reject(owner,{operation_key:key(),source_item_id:item.id,expected_revisions:[(await ingestion.get(owner,item.id)).ref]});
    expect((await ingestion.get(owner,item.id)).state).toBe("rejected");
  });
  it("cancels only newly sourced facts atomically and redacts raw separately; command retry replays",async()=>{
    const owner=key(),c=await connection(owner),item=await receive(owner,c,purchase());await apply(owner,item.id);
    const preview=await ingestion.cancelPreview(owner,item.id),payload={operation_key:key(),source_item_id:item.id,expected_revisions:preview.refs,preview_digest:preview.digest};
    const result=await ingestion.cancel(owner,payload);expect(await ingestion.cancel(owner,payload)).toEqual(result);
    const cancelled=await ingestion.get(owner,item.id);expect(cancelled.raw_text).not.toBe('');expect(cancelled.effects.every(e=>e.status==='cancelled')).toBe(true);
    await ingestion.redact(owner,{operation_key:key(),source_item_id:item.id,expected_revisions:[cancelled.ref]});
    expect((await ingestion.get(owner,item.id)).raw_text).toBe('');expect((await exportLp2(store,owner)).tables.transactions).toHaveLength(1);
    for(const candidate of [{kind:'activity',content:{title:'散歩',activity_kind:'generic',time:{kind:'duration',local_date:'2026-10-20',duration_minutes:20},domains:['exercise']}},{kind:'food',content:{kind:'intake',title:'外食',occurred_on:'2026-10-20',note:'',ingredients:[],outputs:[],items:[{kind:'external',description:'定食',quantity:null,unit:'食'}],recipe_id:null,recipe_revision:null,nutrition:null}}] as IngestionCandidate[]) {
      const next=await receive(owner,c,candidate);await apply(owner,next.id);const p=await ingestion.cancelPreview(owner,next.id);await ingestion.cancel(owner,{operation_key:key(),source_item_id:next.id,expected_revisions:p.refs,preview_digest:p.digest});expect((await ingestion.get(owner,next.id)).effects.every(e=>e.status==='cancelled')).toBe(true);
    }
  });
  it("redacting only the raw text keeps the confirmed facts active and counted and shows the evidence as removed",async()=>{
    const owner=key(),c=await connection(owner),item=await receive(owner,c,purchase());await apply(owner,item.id);
    const applied=await ingestion.get(owner,item.id),purchased=applied.effects.find(e=>e.type==='purchase')!;
    const before=await new Lp2Service(store).summary(owner);expect(before).toMatchObject({total:500,by_domain:{food:500}});
    await ingestion.redact(owner,{operation_key:key(),source_item_id:item.id,expected_revisions:[applied.ref]});
    const redacted=await ingestion.get(owner,item.id);expect(redacted.raw_text).toBe('');expect(redacted.state).toBe('applied');
    expect(redacted.effects.length).toBeGreaterThan(0);expect(redacted.effects.every(e=>e.status==='active')).toBe(true);
    expect(await new Lp2Service(store).summary(owner)).toEqual(before);
    expect((await readRecordProvenance(store,owner,purchased.id)).sources.find(s=>s.id===item.id)).toMatchObject({raw_available:false});
  });
  it("fully erases a received item: raw text and candidates go, the re-import identity and confirmed facts stay",async()=>{
    const owner=key(),c=await connection(owner),external=key(),raw=`秘密の原文 ${key()}`;
    const item=await receive(owner,c,purchase(),external,"1",raw);await apply(owner,item.id);
    const applied=await ingestion.get(owner,item.id),before=await new Lp2Service(store).summary(owner);
    await ingestion.erase(owner,{operation_key:key(),source_item_id:item.id,expected_revisions:[applied.ref]});
    const erased=await ingestion.get(owner,item.id);
    expect(erased).toMatchObject({raw_text:"",candidate:null,state:"applied",external_id:external,source_revision:"1",content_hash:applied.content_hash});
    expect(erased.effects.every(e=>e.status==="active")).toBe(true);
    expect(await new Lp2Service(store).summary(owner)).toEqual(before);
    // No copy of the raw text remains anywhere in the owner's data, including interpretations and operation results.
    const bundle=await exportLp2(store,owner);
    expect(bundle.tables.ingestion_interpretations.filter(v=>v.source_item_id===item.id).every(v=>v.candidate===null)).toBe(true);
    expect(JSON.stringify(bundle)).not.toContain(raw);
    const results=await store.read(owner,tx=>tx.query<{result:unknown}>("SELECT result FROM lp2.operations WHERE owner_id=$1",[owner]));
    expect(results.rows.length).toBeGreaterThan(0);expect(JSON.stringify(results.rows)).not.toContain(raw);
    // The kept identity still recognizes the same source: it replays the stored item instead of a second purchase.
    expect(await receive(owner,c,purchase(),external,"1",raw)).toMatchObject({id:item.id,duplicate:true});
    expect((await exportLp2(store,owner)).tables.transactions).toHaveLength(1);
    // A waiting item has nothing left to review once erased: it is closed as rejected.
    const waiting=await receive(owner,c,purchase());const pending=await ingestion.get(owner,waiting.id);
    await ingestion.erase(owner,{operation_key:key(),source_item_id:waiting.id,expected_revisions:[pending.ref]});
    expect(await ingestion.get(owner,waiting.id)).toMatchObject({state:"rejected",raw_text:"",candidate:null});
    // Nothing is left to reprocess: a retry without a new candidate is refused instead of reopening an empty review.
    const closed=await ingestion.get(owner,waiting.id);
    await expect(ingestion.retry(owner,{operation_key:key(),source_item_id:waiting.id,expected_revisions:[closed.ref]})).rejects.toMatchObject({code:"source_empty"});
    // Without an identifier the kept hash only warns about the same content; it does not prevent a second item.
    const anonymous=`識別子なし ${key()}`,first=await ingestion.receive(owner,{operation_key:key(),expected_revisions:[],connection_id:c,external_id:null,source_revision:null,raw_text:anonymous,observed_on:"2026-10-20",candidate:purchase()});
    const firstItem=await ingestion.get(owner,first.id);await ingestion.erase(owner,{operation_key:key(),source_item_id:first.id,expected_revisions:[firstItem.ref]});
    const again=await ingestion.receive(owner,{operation_key:key(),expected_revisions:[],connection_id:c,external_id:null,source_revision:null,raw_text:anonymous,observed_on:"2026-10-20",candidate:purchase()});
    expect(again.id).not.toBe(first.id);expect((await ingestion.get(owner,again.id)).reason).toContain("同じ内容の取得があります");
    // Only emptying a candidate passes the immutability rule; any other change is still refused by the database.
    await expect(store.transact(owner,tx=>tx.query("UPDATE lp2.ingestion_interpretations SET candidate='{}'::jsonb WHERE owner_id=$1 AND source_item_id=$2",[owner,item.id]))).rejects.toThrow(/immutable/);
    // The erased bundle restores as it is.
    const target=key();await restoreLp2(store,target,bundle,owner);
    expect(await ingestion.get(target,item.id)).toMatchObject({raw_text:"",candidate:null});
  });
  it("pages source coverage truthfully and binds continuation to owner and family",async()=>{
    const owner=key();await connection(owner);await connection(owner);const first=await ingestion.list(owner,{kind:'coverage',limit:1});expect(first.total_count).toBe(2);expect(first.items).toHaveLength(1);expect(first.has_more).toBe(true);const second=await ingestion.list(owner,{kind:'coverage',limit:1,cursor:first.next_cursor});expect(second.items).toHaveLength(1);expect(second.items[0].id).not.toBe(first.items[0].id);await expect(ingestion.list(owner,{kind:'rules',cursor:first.next_cursor})).rejects.toMatchObject({code:'invalid_input'});
  });
  it("restores into an independent fresh store with connections and rules stopped; rejects tampered effects",async()=>{
    const owner=key(),c=await connection(owner),item=await receive(owner,c,purchase());await apply(owner,item.id);
    const bundle=await exportLp2(store,owner),fresh=new EmbeddedLp2Store();await fresh.initialize();
    try {await restoreLp2(fresh,key(),bundle,owner); const restored=await fresh.query<{authorized:boolean}>(key(),"SELECT authorized FROM lp2.source_connections");expect(restored.rows.every(r=>r.authorized===false)).toBe(true);}finally{await fresh.close();}
    const tampered=structuredClone(bundle);tampered.tables.ingestion_effects[0].applied_revision=999;
    await expect(restoreLp2(store,key(),tampered,owner)).rejects.toMatchObject({code:"invalid_recovery_facts"});
  },120000);
  it("never re-runs a processed source item after restore, even with the connection and rule re-enabled",async()=>{
    const owner=key(),target=key(),c=await connection(owner,true),products=new Lp2ProductService(store);
    const product=(await products.createProduct(owner,{operation_key:key(),name:"米",unit:"袋",product_kind:"material",domains:["food"]})).product_id;
    const sources=[{external:key(),raw:key(),day:"2026-10-20"},{external:key(),raw:key(),day:"2026-10-21"}];
    const manual=await receive(owner,c,purchase(sources[0].day,product),sources[0].external,"1",sources[0].raw);await apply(owner,manual.id);
    const rule=await ingestion.saveRule(owner,{operation_key:key(),expected_revisions:[],connection_id:c,product_ids:[product],max_amount:500,max_quantity:1,valid_from:"2026-10-01",valid_to:"2026-10-31",enabled:true});
    const automatic=await receive(owner,c,purchase(sources[1].day,product),sources[1].external,"1",sources[1].raw);expect(automatic.state).toBe("applied");
    const history=(b:Awaited<ReturnType<typeof exportLp2>>)=>({effects:b.tables.ingestion_effects.map(({owner_id:_,...e})=>e).sort((x,y)=>`${x.source_item_id}${x.record_id}`.localeCompare(`${y.source_item_id}${y.record_id}`)),
      applications:b.tables.ingestion_rule_applications.map(({owner_id:_,...a})=>a),items:b.tables.source_items.map(s=>[s.id,s.state]).sort(),purchases:b.tables.purchases.length,transactions:b.tables.transactions.length});
    const bundle=await exportLp2(store,owner),before=history(bundle);
    expect(before).toMatchObject({items:[manual.id,automatic.id].sort().map(id=>[id,"applied"]),purchases:2,transactions:2});expect(before.applications).toHaveLength(1);
    await restoreLp2(store,target,bundle,owner);
    const restored=await exportLp2(store,target);expect(history(restored)).toEqual(before);
    for(const id of [manual.id,automatic.id]) await expect(apply(target,id)).rejects.toMatchObject({code:"source_conflict"});
    // Re-enable everything that restore stopped; the processed items must still replay as stored, never apply again.
    const revision=(id:string)=>restored.tables.records.find(r=>r.id===id)!.revision;
    await ingestion.saveConnection(target,{operation_key:key(),expected_revisions:[{type:"source_connection",id:c,revision:revision(c)}],id:c,name:"合成レシート",method:"synthetic",authorized:true,auto_apply:true,external_send:false});
    await ingestion.saveRule(target,{operation_key:key(),expected_revisions:[{type:"source_rule",id:rule.id,revision:revision(rule.id)}],id:rule.id,connection_id:c,product_ids:[product],max_amount:500,max_quantity:1,valid_from:"2026-10-01",valid_to:"2026-10-31",enabled:true});
    for(const [i,id] of [manual.id,automatic.id].entries()) expect(await receive(target,c,purchase(sources[i].day,product),sources[i].external,"1",sources[i].raw)).toMatchObject({id,duplicate:true,state:"applied"});
    for(const id of [manual.id,automatic.id]) await expect(apply(target,id)).rejects.toMatchObject({code:"source_conflict"});
    expect(history(await exportLp2(store,target))).toEqual(before);
  },120000);
});

