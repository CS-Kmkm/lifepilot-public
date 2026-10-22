import { createHash } from "node:crypto";
import { productLifecycleContent,productLifecycleInput,type ProductIdentity,type ProductLifecycleContent,type ProductLifecycleDetail,type ProductLifecyclePreview } from "../contracts/lp2-product-lifecycle";
import { z } from "zod";
import { assertRevisions,canonical,fail,parse,recordRef,runCommand,uuid } from "./kernel";
import { assertRevisable,replaceConfirmedDomains } from "./fields";
import { Lp2InventoryService } from "./inventory";
import type { Lp2Store,RecordRef,SqlConnection } from "./types";
const previewInput=z.object({content:productLifecycleContent,basis_refs:z.array(recordRef).max(51)}).strict();
const unique=(refs:RecordRef[])=>[...new Map(refs.map(r=>[r.id,r])).values()].sort((a,b)=>a.id.localeCompare(b.id));
const conflict=(message:string):never=>fail("product_lifecycle_conflict",message);
const snapshot=(tx:SqlConnection):Lp2Store=>({initialize:async()=>{},close:async()=>{},transact:async()=>fail("read_only","読み取り専用です。"),read:async(_o,fn)=>fn(tx),query:async(_o,s,v)=>tx.query(s,v)});
const productSql=`SELECT p.id,p.name,p.unit,p.product_kind,r.revision,coalesce(l.retired,false) AS retired,l.canonical_id,
 ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=p.owner_id AND d.record_id=p.id AND d.confirmed ORDER BY d.domain) AS domains
 FROM lp2.products p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id LEFT JOIN lp2.product_lifecycle l ON l.owner_id=p.owner_id AND l.product_id=p.id`;
async function product(tx:SqlConnection,owner:string,id:string):Promise<ProductIdentity>{const row=(await tx.query<ProductIdentity>(`${productSql} WHERE p.owner_id=$1 AND p.id=$2 AND r.status='active'`,[owner,id])).rows[0];if(!row)return fail("not_found","品目が見つかりません。",404);return row;}
const ref=(p:ProductIdentity):RecordRef=>({type:"product",id:p.id,revision:p.revision});
export class Lp2ProductLifecycleService{
 constructor(private readonly store:Lp2Store){}
 async detail(owner:string,raw:unknown):Promise<ProductLifecycleDetail>{const id=parse(uuid,raw);return this.store.read(owner,async tx=>{
  const p=await product(tx,owner,id),c=p.canonical_id?await product(tx,owner,p.canonical_id):p;
  const aliases=(await tx.query<ProductIdentity>(`${productSql} WHERE p.owner_id=$1 AND l.canonical_id=$2 ORDER BY p.id`,[owner,c.id])).rows;
  const history=(await tx.query<ProductLifecycleDetail["history"][number]>("SELECT revision,action,name,unit,retired,canonical_id,domains FROM lp2.product_lifecycle_history WHERE owner_id=$1 AND product_id=$2 ORDER BY revision DESC",[owner,id])).rows;
  return {product:p,canonical:c,aliases,history,refs:unique([p,c,...aliases].map(ref))};
 });}
 private async prepare(tx:SqlConnection,owner:string,c:ProductLifecycleContent){
  const ids=c.action==="correct"?[c.product_id]:c.action==="merge"?[c.source_id,c.target_id]:c.product_ids;
  const ps=await Promise.all(ids.map(id=>product(tx,owner,id)));
  if(ps.some(p=>p.canonical_id))conflict("統合済みの品目は履歴として保持します。統合先の品目を選んでください。");
  const incoming=(await tx.query<{canonical_id:string}>("SELECT canonical_id FROM lp2.product_lifecycle WHERE owner_id=$1 AND canonical_id=ANY($2::uuid[])",[owner,ids])).rows;
  if(c.action==="retire"&&incoming.length)conflict("統合元を持つ品目は使用終了にできません。各在庫の履歴を維持してください。");
  if(c.action==="merge"){
   if(c.source_id===c.target_id||ps.some(p=>p.retired))conflict("使用中の異なる2品目を選んでください。");
   if(ps[0].unit!==ps[1].unit||ps[0].product_kind!==ps[1].product_kind)conflict("単位と種類が同じ品目だけを統合できます。数量の換算は行いません。");
   if(incoming.some(p=>p.canonical_id===c.source_id))conflict("既に統合先となっている品目の再統合は、この操作では扱えません。");
  }
  // Enumerate typed FK-bearing tables from the installed schema, never from user input.
  const tables=(await tx.query<{table_name:string}>("SELECT table_name FROM information_schema.columns WHERE table_schema='lp2' AND column_name='product_id' AND table_name NOT IN ('product_lifecycle','product_lifecycle_history') ORDER BY table_name")).rows.map(r=>r.table_name);
  const references:ProductLifecyclePreview["references"]=[],refs:RecordRef[]=ps.map(ref);
  for(const table of tables){if(!/^[a-z_]+$/.test(table))throw Error("Invalid internal table");
   const counts=(await tx.query<{product_id:string;n:string}>(`SELECT product_id,count(*)::text AS n FROM lp2.${table} WHERE owner_id=$1 AND product_id=ANY($2::uuid[]) GROUP BY product_id`,[owner,ids])).rows;
   references.push(...counts.map(r=>({product_id:r.product_id,table,count:Number(r.n)})));
   const hasId=(await tx.query("SELECT 1 FROM information_schema.columns WHERE table_schema='lp2' AND table_name=$1 AND column_name='id'",[table])).rows.length;
   if(hasId)refs.push(...(await tx.query<RecordRef>(`SELECT r.record_type AS type,r.id,r.revision FROM lp2.${table} t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.owner_id=$1 AND t.product_id=ANY($2::uuid[])`,[owner,ids])).rows);
  }
  if(c.action==="correct"&&c.unit!==ps[0].unit&&(incoming.length||references.some(r=>r.table!=="inventory_states")))conflict("使用履歴・参照のある品目の単位は変更できません。新しい品目を登録してください。");
  const stocks:ProductLifecyclePreview["stocks"]=[];
  const inventory=new Lp2InventoryService(snapshot(tx));
  for(const p of ps)if(p.product_kind!=="durable"){
   const d=await inventory.getInventory(owner,p.id);refs.push(...d.refs);
   stocks.push({product_id:p.id,name:p.name,unit:p.unit,quantity:d.projection.current.quantity,status:d.projection.current.status});
  }
  const result={products:ps,references:references.sort((a,b)=>a.product_id.localeCompare(b.product_id)||a.table.localeCompare(b.table)),stocks,refs:unique(refs),warning:"変更は品目の登録情報だけです。過去の購入・用途配分・在庫移動・残量確認は書き換えません。統合後も元の在庫は別々の台帳です。数量を足したり、同じ在庫と推定したりしません。新規購入の候補には統合先だけを表示します。元の台帳で使用・残量確認・履歴訂正を続けられます。"};
  const acknowledgement=createHash("sha256").update(canonical({owner,content:c,...result})).digest("hex");
  return {products:ps,preview:{...result,acknowledgement} satisfies ProductLifecyclePreview};
 }
 /**
  * The UI sends the Product refs its input was drafted from; a Product changed since then is refused here, so a stale
  * name/unit/domain draft is never previewed against (and silently saved over) a newer revision. Content alone is a fresh read.
  */
 async preview(owner:string,raw:unknown){
  const based=previewInput.safeParse(raw),c=based.success?based.data.content:parse(productLifecycleContent,raw),basis=based.success?based.data.basis_refs:[];
  return this.store.read(owner,async tx=>{const p=await this.prepare(tx,owner,c);
   if(new Set(basis.map(b=>b.id)).size!==basis.length||basis.some(b=>!p.products.some(x=>x.id===b.id&&b.type==="product"&&x.revision===b.revision)))fail("revision_conflict","表示していた品目が更新されています。入力は残したまま最新の内容と比べてください。");
   return p.preview;});
 }
 private async history(tx:SqlConnection,owner:string,p:ProductIdentity,action:string){
  await tx.query(`INSERT INTO lp2.product_lifecycle_history(owner_id,product_id,revision,action,name,unit,product_kind,retired,canonical_id,domains) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
   ON CONFLICT(owner_id,product_id,revision) DO NOTHING`,[owner,p.id,p.revision,action,p.name,p.unit,p.product_kind,p.retired,p.canonical_id,p.domains]);
 }
 apply(owner:string,raw:unknown){const input=parse(productLifecycleInput,raw);return runCommand(this.store,owner,"product.lifecycle",input,async tx=>{
  const c=input.content,p=await this.prepare(tx,owner,c);assertRevisions(p.preview.refs,input.expected_revisions);
  if(p.preview.acknowledgement!==input.impact_acknowledgement)fail("impact_changed","品目と在庫への影響を確認し直してください。");
  for(const old of p.products){assertRevisable(old.revision);await this.history(tx,owner,old,"baseline");
   const next={...old,revision:old.revision+1};let action:string=c.action;
   if(c.action==="correct"){next.name=c.name;next.unit=c.unit;await tx.query("UPDATE lp2.products SET name=$3,unit=$4 WHERE owner_id=$1 AND id=$2",[owner,old.id,next.name,next.unit]);}
   if(c.action==="classify"){next.domains=c.domains;await replaceConfirmedDomains(tx,owner,old.id,c.domains);}
   if(c.action==="retire"||c.action==="reactivate")next.retired=c.action==="retire";
   if(c.action==="merge"){if(old.id===c.source_id){next.retired=true;next.canonical_id=c.target_id;}else action="merge_target";}
   await tx.query("INSERT INTO lp2.product_lifecycle(owner_id,product_id,retired,canonical_id) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,product_id) DO UPDATE SET retired=EXCLUDED.retired,canonical_id=EXCLUDED.canonical_id",[owner,old.id,next.retired,next.canonical_id]);
   await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,old.id]);await this.history(tx,owner,next,action);
  }
  return {product_ids:p.products.map(p=>p.id),refs:p.products.map(p=>({...ref(p),revision:p.revision+1})),canonical_id:c.action==="merge"?c.target_id:null};
 });}
}
