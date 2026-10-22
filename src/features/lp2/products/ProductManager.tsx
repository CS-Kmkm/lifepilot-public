"use client";
import {useSearchParams} from "next/navigation";
import {useState,useEffect} from "react";
import type {ProductDto,ProductPage} from "@/contracts/lp2-products";
import type {ProductIdentity,ProductLifecycleContent,ProductLifecycleDetail,ProductLifecyclePreview} from "@/contracts/lp2-product-lifecycle";
import type {Domain,RecordRef} from "@/lp2/types";
import {useLoad,useCommand,useView} from "../hooks";
import {GuardedLink as Link,useUnsaved,confirmDiscard,useGuardedNavigate} from "../Shell";
import {CommandStatus,DomainPicker,Field} from "../fields";
import {domainText,readProductLocation} from "../model";
import {LoadState,RefreshProblem} from "../detail";
import {usePaged,useFreshRead,ReadFailure} from "../wardrobe/hooks";
import {PagedFooter,PagedState,FocusedStatus} from "../wardrobe/parts";
import {postJson} from "../api";
import {ProductIdentity as IdentityLinks} from "./ProductIdentity";
const referenceNames:Record<string,string>={inventory_states:"在庫の管理情報",stock_movements:"入出庫の履歴",stock_observations:"残量確認",purchase_lines:"購入明細",food_parts:"食事の材料・完成品",household_product_links:"家事で使う物",household_task_products:"家事の使用記録",household_consumptions:"家事の実消費"};
const stockStatuses:Record<string,string>={exact:"数量を確認済み",unknown:"不明",not_observed:"残量未確認",inconsistent:"数量の不整合",level:"段階で確認",stale_level:"確認後に増減あり"};
const shape=(p:ProductPage)=>({items:p.items,total:p.total,cursor:p.next_cursor}),keyOf=(p:ProductDto)=>p.id;
const productRef=(p:{id:string;revision:number}):RecordRef=>({type:"product",id:p.id,revision:p.revision});
/** The selected Product and list range live in the validated URL, so reload and Back/Forward restore them with the return target. */
function useProductUrl(){
 const params=useSearchParams(),navigate=useGuardedNavigate(),{now}=useView();
 const {selected,status,back,href,invalid}=readProductLocation(params,now);
 const go=(patch:{id?:string|null;status?:string})=>{const q=new URLSearchParams();const id=patch.id===undefined?selected:patch.id,s=patch.status??status;if(id)q.set("id",id);if(s!=="all")q.set("status",s);if(back)q.set("return",back);return navigate(`/manage/products${q.size?`?${q}`:""}`);};
 return {selected,status,back,href,invalid,go};
}
export function ProductManager(){
 const location=useProductUrl();
 return <ProductWorkspace key={location.href} location={location}/>;
}
function ProductWorkspace({location}:{location:ReturnType<typeof useProductUrl>}){
 const {selected,status,back,go,invalid}=location;
 const [chosen,setChosen]=useState<ProductDto[]>([]),[epoch,setEpoch]=useState(0),[editing,setEditing]=useState(false),[blocked,setBlocked]=useState(false);
 const leave=()=>!blocked&&(!editing||confirmDiscard(true));
 const changeChosen=(next:ProductDto[])=>{if(leave()){setChosen(next);setEditing(false);}};
 const select=(id:string)=>{if(!blocked)go({id});};
 return <div className="lp2-stack"><h1>品目の整理</h1><p>登録情報の訂正、使用終了、重複の統合、まとめて分類を別々に行います。過去の支出や在庫を作り直しません。</p>{invalid&&<p role="alert">品目の対象・条件を確認できないため、すべての品目を表示しています。</p>}<Link href={back??"/manage/inventory"}>{back?"元の画面へ戻る":"在庫へ戻る"}</Link><Field id="product-list-state" label="一覧の範囲"><select id="product-list-state" value={status} disabled={blocked} onChange={e=>go({status:e.target.value})}><option value="all">使用終了・統合元を含むすべて</option><option value="active">新規購入で選べる品目</option></select></Field>
  <Catalog key={`${epoch}/${status}`} status={status} chosen={chosen} setChosen={changeChosen} onSelect={select} blocked={blocked} selected={selected}/>
  {chosen.length>0&&<ProductAction key={`bulk/${epoch}/${chosen.map(p=>p.id).join()}`} ids={chosen.map(p=>p.id)} basis={chosen.map(p=>p.ref)} onSaved={()=>{setEpoch(e=>e+1);setChosen([]);setEditing(false);}} onDirty={setEditing} onLock={setBlocked}/>}
  {selected&&chosen.length===0&&<Detail key={`${selected}/${epoch}`} id={selected} onSaved={()=>{setEpoch(e=>e+1);setEditing(false);}} onDirty={setEditing} onLock={setBlocked}/>}
 </div>;
}
function Catalog({status,chosen,setChosen,onSelect,blocked,selected}:{status:string;chosen:ProductDto[];setChosen(next:ProductDto[]):void;onSelect(id:string):void;blocked:boolean;selected:string|null}){
 const list=usePaged<ProductPage,ProductDto>(`/api/lp2/products?status=${status}&limit=30`,shape,keyOf);
 const on=(id:string)=>chosen.some(p=>p.id===id);
 return <section className="lp2-card lp2-stack"><h2>品目一覧</h2><PagedState list={list} noun="品目"/>{!list.loading&&!list.items.length&&<p>品目はまだありません。在庫から登録できます。</p>}<ul className="lp2-list">{list.items.map(p=><li key={p.id}><label><input type="checkbox" disabled={blocked} checked={on(p.id)} onChange={e=>setChosen(e.target.checked?[...chosen.filter(x=>x.id!==p.id),p]:chosen.filter(x=>x.id!==p.id))}/><span className="lp2-sr-only">{p.name}をまとめて分類する対象に選ぶ</span></label><button className="lp2-button" disabled={blocked} aria-current={selected===p.id?"true":undefined} onClick={()=>onSelect(p.id)}>{p.name}</button> · {p.unit}{p.lifecycle.canonical?` · 統合元（統合先: ${p.lifecycle.canonical.name}）`:p.lifecycle.retired?" · 使用終了":""}</li>)}</ul><PagedFooter list={list} noun="品目" unit="件"/></section>;
}
function Detail({id,onSaved,onDirty,onLock}:{id:string;onSaved():void;onDirty(value:boolean):void;onLock(value:boolean):void}){
 const read=useLoad<ProductLifecycleDetail>(`/api/lp2/product-lifecycle?id=${id}`);
 return <section className="lp2-stack"><RefreshProblem problem={read.problem} noun="品目" onReload={read.reload}/><LoadState outcome={read.current} noun="品目" back="/manage/products" onReload={read.reload}>{d=><><h2>{d.product.name}</h2><p>単位: {d.product.unit} · {d.product.canonical_id?"統合元":d.product.retired?"使用終了":"使用中"} · {domainText(d.product.domains)}</p><IdentityLinks id={id}/>{!d.product.canonical_id&&<ProductAction ids={[id]} initial={d.product} basis={[productRef(d.product)]} onSaved={onSaved} onDirty={onDirty} onLock={onLock}/>}<details><summary>登録情報の訂正・分類・統合履歴（{d.history.length}件）</summary><ol>{d.history.map(h=><li key={h.revision}>版{h.revision}: {h.name} / {h.unit} / {h.retired?"使用終了":"使用中"} / {domainText(h.domains)}{h.canonical_id?` / 統合先 ${h.canonical_id}`:""}</li>)}</ol></details></>}</LoadState></section>;
}
/**
 * One explicit lifecycle change. The draft keeps the Product refs it started from (the shown detail or the selected list
 * rows); the preview refuses a newer Product, and only an explicit rebase after comparing adopts the latest revisions.
 */
function ProductAction({ids,initial,basis:startBasis,onSaved,onDirty,onLock}:{ids:string[];initial?:ProductIdentity;basis:RecordRef[];onSaved():void;onDirty(value:boolean):void;onLock(value:boolean):void}){
 const [action,setAction]=useState(initial?"correct":"classify"),[name,setName]=useState(initial?.name??""),[unit,setUnit]=useState(initial?.unit??""),[domains,setDomains]=useState<Domain[]>(initial?.domains??[]),[target,setTarget]=useState<ProductDto|null>(null);
 const [preview,setPreview]=useState<{content:ProductLifecycleContent;impact:ProductLifecyclePreview}|null>(null),[problem,setProblem]=useState(""),[dirty,setDirty]=useState(false),[saved,setSaved]=useState(false);
 const [basis,setBasis]=useState(startBasis),[stale,setStale]=useState(false),[latest,setLatest]=useState<ProductIdentity[]|null>(null);
 const command=useCommand(),reads=useFreshRead(),locked=command.locked||reads.busy;
 const targets=usePaged<ProductPage,ProductDto>(initial&&action==="merge"?"/api/lp2/products?status=active&limit=30":null,shape,keyOf);
 useUnsaved(dirty&&!saved);
 useEffect(()=>{onLock(locked);return ()=>onLock(false);},[locked,onLock]);
 const edit=(fn:()=>void)=>{fn();setDirty(true);onDirty(true);setProblem("");setPreview(null);setLatest(null);command.reset();};
 const content=():ProductLifecycleContent=>action==="correct"?{action,product_id:ids[0],name,unit}:action==="merge"?{action,source_id:ids[0],target_id:target?.id??""}:action==="classify"?{action,product_ids:ids,domains}:{action:action as "retire"|"reactivate",product_ids:ids};
 const compare=async()=>{
  if(locked)return;setProblem("");const c=content();if(c.action==="merge"&&!target){setProblem("残す品目（統合先）を選んでください。");return;}
  const refs=[...basis,...(c.action==="merge"&&target?[target.ref]:[])];let conflict=false;
  const result=await reads.run(async()=>{const out=await postJson<ProductLifecyclePreview>("/api/lp2/product-lifecycle",{content:c,basis_refs:refs});if(out.kind==="rejected"&&out.code==="revision_conflict")conflict=true;if(out.kind!=="ok")throw new ReadFailure(out,"品目の変更影響");return out.data;});
  if(!result)return;setStale(conflict);
  if(result.ok)setPreview({content:c,impact:result.value});else setProblem(result.message);
 };
 const loadLatest=async()=>{
  const comparedIds=[...ids,...(action==="merge"&&target?[target.id]:[])];
  const result=await reads.run(async read=>Promise.all(comparedIds.map(async id=>(await read<ProductLifecycleDetail>(`/api/lp2/product-lifecycle?id=${id}`,"最新の品目")).product)));
  if(!result)return;if(result.ok)setLatest(result.value);else setProblem(result.message);
 };
 const rebase=()=>{if(!latest)return;setBasis(latest.filter(p=>ids.includes(p.id)).map(productRef));if(action==="merge"&&target){const next=latest.find(p=>p.id===target.id);if(next)setTarget({...target,name:next.name,unit:next.unit,ref:productRef(next),lifecycle:{retired:next.retired,canonical:next.canonical_id?{id:next.canonical_id,name:"統合先"}:null}});}setPreview(null);setLatest(null);setStale(false);setProblem("最新の品目を基準にしました。入力は変えていません。内容を確かめて影響を確認してください。");command.reset();};
 const save=()=>{if(!preview||locked)return;command.reset();void command.send("product.lifecycle",key=>({operation_key:key,content:preview.content,expected_revisions:preview.impact.refs,impact_acknowledgement:preview.impact.acknowledgement}),()=>{setSaved(true);setDirty(false);onDirty(false);onSaved();});};
 const shown=new Map([...basis,...(action==="merge"&&target?[target.ref]:[])].map(r=>[r.id,r.revision]));
 return <section className="lp2-card lp2-stack" data-testid="product-lifecycle-editor"><h3>{initial?"この品目の登録情報を変更":`選択した品目 ${ids.length}件をまとめて変更`}</h3>{saved?<FocusedStatus text="保存しました。"/>:<><fieldset disabled={locked||!!preview} style={{minWidth:0}}><legend>操作と変更内容</legend><Field id={`lifecycle-action-${ids[0]}`} label="品目の操作"><select id={`lifecycle-action-${ids[0]}`} value={action} onChange={e=>edit(()=>setAction(e.target.value))}>{initial&&<><option value="correct">登録情報を訂正</option><option value="merge">別の品目へ明示的に統合</option></>}<option value="retire">使用終了にする</option><option value="reactivate">再び選べるようにする</option><option value="classify">領域をまとめて分類</option></select></Field>
 {action==="correct"&&<><Field id="lifecycle-name" label="品目名"><input id="lifecycle-name" value={name} maxLength={500} onChange={e=>edit(()=>setName(e.target.value))}/></Field><Field id="lifecycle-unit" label="単位（履歴がある場合は変更できません）"><input id="lifecycle-unit" value={unit} maxLength={100} onChange={e=>edit(()=>setUnit(e.target.value))}/></Field></>}
 {action==="classify"&&<><DomainPicker id={`lifecycle-domains-${ids[0]}`} value={domains} onChange={v=>edit(()=>setDomains(v))}/><p>変更するのは選択した品目の分類です。過去の購入明細・支出配分・使用記録の分類は変更しません。</p></>}
 {action==="merge"&&<><Field id="lifecycle-target" label="残す品目（統合先）"><select id="lifecycle-target" value={target?.id??""} onChange={e=>edit(()=>setTarget(targets.items.find(p=>p.id===e.target.value)??null))}><option value="">選んでください</option>{targets.items.filter(p=>p.id!==ids[0]).map(p=><option key={p.id} value={p.id}>{p.name} · {p.unit}</option>)}</select></Field><PagedState list={targets} noun="統合先"/><PagedFooter list={targets} noun="統合先" unit="件"/><p>元の品目と履歴を別名として残します。在庫は別台帳のままです。単位と種類が同じ場合だけ統合できます。この画面では統合の解除や、統合先を別の品目へ再統合する操作はできません。</p></>}
 </fieldset>{(stale||command.phase.kind==="rejected")&&!latest&&<button type="button" className="lp2-button" disabled={locked} onClick={()=>void loadLatest()}>入力を残して、最新の品目と比べる</button>}
 {latest&&<div className="lp2-notice lp2-stack" data-testid="product-lifecycle-difference"><h4>入力のもとにした品目と最新の品目</h4><ul>{latest.map(p=><li key={p.id}>{p.name} · {p.unit} · {domainText(p.domains)} · {p.canonical_id?"統合元":p.retired?"使用終了":"使用中"}（版 {shown.get(p.id)??"?"} → 版 {p.revision}）</li>)}</ul><button type="button" className="lp2-button" disabled={locked} onClick={rebase}>入力を残し、最新の版を基準にする</button><button type="button" className="lp2-button lp2-quiet" disabled={locked} onClick={()=>setLatest(null)}>比較を閉じる</button></div>}
 {preview?<><p>{preview.impact.warning}</p><ul>{preview.impact.products.map(p=><li key={p.id}>{p.name}（版{p.revision}）</li>)}</ul><h4>既存の参照（すべて保持）</h4>{preview.impact.references.length?<ul>{preview.impact.references.map(r=><li key={`${r.product_id}/${r.table}`}>{preview.impact.products.find(p=>p.id===r.product_id)?.name}: {referenceNames[r.table]??"関連する記録"} {r.count}件</li>)}</ul>:<p>既存の参照なし</p>}<h4>台帳ごとの現在量（変更なし）</h4>{preview.impact.stocks.map(s=><p key={s.product_id}>{s.name}: {s.quantity??"数量不明"} {s.unit}（{stockStatuses[s.status]??"確認が必要"}） <Link href={`/manage/inventory/${s.product_id}`}>この台帳を開く</Link></p>)}<button className="lp2-button lp2-primary" disabled={locked} onClick={save}>この影響を確認して保存</button><button className="lp2-button" disabled={locked} onClick={()=>setPreview(null)}>入力を保持して影響を確認し直す</button></>:<button className="lp2-button lp2-primary" disabled={locked} onClick={()=>void compare()}>品目と在庫への影響を確認</button>}
 <FocusedStatus text={problem} tone="warn"/><CommandStatus phase={command.phase} onRetry={()=>void command.retry()} onResolve={()=>void command.resolveUnknown()}/></>}</section>;
}
