"use client";
import { useEffect, useRef, useState } from "react";
import type { FinanceRow, FinanceView as FinanceDto } from "@/contracts/lp2-finance";
import { LoadState, RefreshProblem, StatusBadge } from "../detail";
import { useLoad, useView } from "../hooks";
import { hrefWith, safeReturn } from "../model";
import { confirmDiscard, GuardedLink as Link } from "../Shell";
import { MoneyView } from "../resources/MoneyView";
import { usePaged } from "../wardrobe/hooks";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import { FinanceEditor, type FinanceOperation } from "./FinanceEditor";
import { financeHref, financeLabels, financeUrl, keyOf, pageShape, rowTitle, transactionLabels, yenText, type FinanceKind, type FinanceTab } from "./model";
import "./finance.css";

export function FinanceView(){
  const {params,state}=useView(),raw=params.get("f-kind"),tab:FinanceTab=raw&&Object.hasOwn(financeLabels,raw)?raw as FinanceTab:"purchases",id=params.get("f-id"),status=["active","cancelled","all"].includes(params.get("f-status")??"")?params.get("f-status")!:"active";
  const source=sourceReturn(params.get("return"));
  const tabs=<nav aria-label="お金の管理" className="lp2-actions">{(Object.keys(financeLabels) as FinanceTab[]).map(kind=><Link key={kind} className={`lp2-button${kind===tab?" lp2-primary":""}`} aria-current={kind===tab?"page":undefined} href={hrefWith("/manage/money",state,{"f-kind":kind,"f-status":"active"})}>{financeLabels[kind]}</Link>)}</nav>;
  if(tab==="purchases")return <div className="lp2-stack">{tabs}<MoneyView/></div>;
  return <div className="lp2-stack lp2-stack-loose"><header><p className="lp2-eyebrow">全体管理</p><h1>お金の管理</h1><p className="lp2-lede">口座、毎日の収支、予算と請求をまとめて確認します。</p></header>{tabs}<Workspace key={`${tab}/${id??"list"}`} kind={tab} id={id} status={status} source={source}/></div>;
}
const sourceLabels:Record<string,string>={"/search":"検索結果に戻る","/review":"振り返りに戻る","/manage/calendar":"予定に戻る"};
/** Only the validated search, review or calendar view that opened this record. */
function sourceReturn(raw:string|null){const back=safeReturn(raw);if(!back)return null;const path=back.split("?")[0];return Object.hasOwn(sourceLabels,path)?{href:back,label:sourceLabels[path]}:null;}
function Workspace({kind,id,status,source}:{kind:FinanceKind;id:string|null;status:string;source:{href:string;label:string}|null}){
  const [version,setVersion]=useState(0),[operation,setOperation]=useState<FinanceOperation|null>(null);
  const panel=useRef({dirty:false,locked:false}); const [opened,setOpened]=useState(0);
  const choose=(next:FinanceOperation)=>{if(!panel.current.locked&&confirmDiscard(panel.current.dirty)){panel.current={dirty:false,locked:false};setOperation(next);setOpened(v=>v+1);}};
  const onSaved=()=>setVersion(v=>v+1);
  if(id)return <Detail kind={kind} id={id} status={status} source={source} version={version} onSaved={onSaved}/>;
  const defaults:Record<FinanceKind,FinanceOperation>={accounts:"account",transactions:"expense",budgets:"budget",contracts:"contract",bills:"bill"};
  return <><FinanceTotals key={version}/><div className="lp2-panel-head"><h2>{financeLabels[kind]}</h2><button className="lp2-button lp2-primary" onClick={()=>choose(defaults[kind])}>新しく記録</button></div>{kind==="transactions"&&<div className="lp2-actions">{(["income","expense","transfer"] as const).map(op=><button className="lp2-button" key={op} onClick={()=>choose(op)}>{transactionLabels[op]}を記録</button>)}</div>}{operation&&<FinanceEditor key={`${operation}/${opened}`} operation={operation} onSaved={onSaved} reportRef={panel}/>}<div className="lp2-actions" aria-label="記録の状態">{(["active","cancelled","all"] as const).map(s=><Link className="lp2-button" key={s} aria-current={status===s?"page":undefined} href={financeHref(kind,undefined,s)}>{{active:"有効",cancelled:"取消済み",all:"すべて"}[s]}</Link>)}</div><FinanceList key={version} kind={kind} status={status}/></>;
}
function FinanceTotals(){const read=useLoad<FinanceDto>("/api/lp2/finance?kind=transactions&limit=1");return <section className="lp2-card lp2-stack"><h2>記録した全期間の収支</h2><RefreshProblem problem={read.problem} noun="収支" onReload={read.reload}/><LoadState outcome={read.current} noun="収支" back={financeHref("transactions")} onReload={read.reload}>{data=><><dl className="lp2-facts"><div><dt>収入</dt><dd>{yenText(data.totals.income)}</dd></div><div><dt>支出（返金差引後）</dt><dd>{yenText(data.totals.spending)}</dd></div></dl><p className="lp2-hint">購入を含む確定した取引を一度ずつ数えます。振替は支出に含めません。日付不明も含みます。未取得・未記録の期間の収支は分かりません。</p></>}</LoadState></section>;}
function FinanceRelations({kind,item}:{kind:FinanceKind;item:FinanceRow}){
  const entries=(value:unknown)=>Array.isArray(value)?value as FinanceRow[]:[];
  if(kind==="transactions")return <div className="lp2-stack"><h3>口座の入出金・訂正履歴</h3>{entries(item.postings).length?<ul className="lp2-list">{entries(item.postings).map(p=><li key={p.id}><Link href={financeHref("accounts",String(p.account_id))}>{String(p.account_name??"口座")}</Link> · {p.direction==="in"?"入金":"出金"} {yenText(p.amount)} · {String(p.paid_on??"支払日不明")}{[p.counterparty&&`取引先 ${String(p.counterparty)}`,p.description&&`取引内容 ${String(p.description)}`,p.method&&`取引方法 ${String(p.method)}`].filter(Boolean).map(text=>` · ${text}`).join("")} <StatusBadge status={p.status}/></li>)}</ul>:<p className="lp2-muted">口座は未割当です。</p>}<h3>用途配分</h3>{entries(item.allocations).length?<ul className="lp2-list">{entries(item.allocations).map(a=><li key={a.id}>{String(a.category??"費目未分類")} / {String(a.domain??"領域未分類")} · {yenText(a.amount)} <StatusBadge status={a.status}/>{a.refund_of_allocation_id?" · 元の支出配分への返金":""}</li>)}</ul>:<p className="lp2-muted">{item.purchase_id?"購入明細の確定配分は、元の購入から確認できます。":"用途への金額配分は未確定です。"}</p>}{item.refund_of?<Link href={financeHref("transactions",String(item.refund_of))}>返金元の支出を見る</Link>:null}</div>;
  if(kind==="bills")return <div className="lp2-stack">{item.contract_id?<Link href={financeHref("contracts",String(item.contract_id))}>関連する契約を見る</Link>:null}<h3>支払照合・解除履歴</h3>{entries(item.matches).length?<ul className="lp2-list">{entries(item.matches).map(m=><li key={m.id}><Link href={financeHref("transactions",String(m.transaction_id))}>支出の記録</Link> · {yenText(m.amount)} <StatusBadge status={m.status}/></li>)}</ul>:<p className="lp2-muted">まだ支出と照合していません。</p>}</div>;
  return null;
}
function FinanceList({kind,status}:{kind:FinanceKind;status:string}){
  const list=usePaged<FinanceDto,FinanceRow>(financeUrl(kind,undefined,status),pageShape,keyOf);
  return <section className="lp2-stack" data-testid="finance-list"><PagedState list={list} noun={financeLabels[kind]}/>{!list.loading&&!list.failure&&!list.items.length&&<p className="lp2-muted">記録はまだありません。</p>}<div className="finance-grid">{list.items.map(item=><article key={item.id} className="lp2-card lp2-stack"><div className="lp2-panel-head"><h3><Link href={financeHref(kind,item.id,status)}>{rowTitle(item)}</Link></h3><StatusBadge status={item.status}/></div><FinanceFacts kind={kind} item={item}/></article>)}</div><PagedFooter list={list} noun={financeLabels[kind]} unit="件"/></section>;
}
function Detail({kind,id,status,source,version,onSaved}:{kind:FinanceKind;id:string;status:string;source:{href:string;label:string}|null;version:number;onSaved():void}){
  const read=useLoad<FinanceDto>(financeUrl(kind,id)),reload=read.reload;
  useEffect(()=>{if(version)reload();},[version,reload]);
  const [operation,setOperation]=useState<FinanceOperation|null>(null);
  const panel=useRef({dirty:false,locked:false}); const [opened,setOpened]=useState(0);
  const choose=(next:FinanceOperation)=>{if(!panel.current.locked&&confirmDiscard(panel.current.dirty)){panel.current={dirty:false,locked:false};setOperation(next);setOpened(v=>v+1);}};
  return <div className="lp2-stack"><div className="lp2-actions">{source&&<Link href={source.href}>← {source.label}</Link>}<Link href={financeHref(kind,undefined,status)}>← {financeLabels[kind]}の一覧</Link></div><RefreshProblem problem={read.problem} noun="記録" onReload={read.reload}/><LoadState outcome={read.current} noun="記録" back={source?.href??financeHref(kind,undefined,status)} onReload={read.reload}>{data=>{const item=data.items[0];return <><article className="lp2-card lp2-stack"><div className="lp2-panel-head"><h2>{rowTitle(item)}</h2><StatusBadge status={item.status}/></div><FinanceFacts kind={kind} item={item}/><FinanceRelations kind={kind} item={item}/>{kind==="transactions"&&item.purchase_id?<Link href={`/records/purchase/${item.purchase_id}?return=${encodeURIComponent(financeHref(kind,id))}`}>元の購入・明細と配分を見る</Link>:null}<div className="lp2-actions">{item.status==="active"&&(kind==="transactions"?<>{item.kind!=="transfer"&&<button className="lp2-button" onClick={()=>choose("post")}>口座と支払を関連付ける</button>}{item.kind==="expense"&&!item.purchase_id&&<button className="lp2-button" onClick={()=>choose("refund")}>返金を記録</button>}{!item.purchase_id&&item.kind!=="refund"&&<button className="lp2-button" onClick={()=>choose("correct")}>取引を訂正</button>}{!item.purchase_id&&<button className="lp2-button" onClick={()=>choose("cancel")}>取引を取り消す</button>}</>:<button className="lp2-button" onClick={()=>choose(({accounts:"account",budgets:"budget",contracts:"contract",bills:"bill"} as const)[kind])}>内容・状態を変更</button>)}{kind==="bills"&&Array.isArray(item.matches)&&item.matches.some((m:{status:string})=>m.status==="active")&&<button className="lp2-button" onClick={()=>choose("unmatch")}>支払照合を解除</button>}{kind==="bills"&&item.state==="open"&&<button className="lp2-button lp2-primary" onClick={()=>choose("match")}>既存の支出と照合</button>}</div></article>{operation&&<FinanceEditor key={`${id}/${operation}/${opened}`} operation={operation} initial={data} onSaved={onSaved} reportRef={panel}/>}</>;}}</LoadState></div>;
}
export function FinanceFacts({kind,item}:{kind:FinanceKind;item:FinanceRow}){
  return <dl className="lp2-facts">{kind==="accounts"?<><div><dt>残高</dt><dd>{yenText(item.balance)}</dd></div><div><dt>初期残高</dt><dd>{yenText(item.initial_amount)} {item.initial_on?`（${item.initial_on}の開始時点）`:""}</dd></div><div><dt>記録した入出金の差額</dt><dd>{yenText(item.recorded_change)}</dd></div></>:kind==="transactions"?<><div><dt>種類・金額</dt><dd>{transactionLabels[String(item.kind)]} {yenText(item.amount)}</dd></div><div><dt>出来事の日</dt><dd>{String(item.occurred_on??"不明")}</dd></div><div><dt>口座に関連付けた額</dt><dd>{yenText(item.posted_amount)}{item.kind==="transfer"?"（入金・出金の両側の合計）":""}</dd></div></>:kind==="budgets"?<><div><dt>予算 / 実績</dt><dd>{yenText(item.amount)} / {yenText(item.actual_amount)}</dd></div><div><dt>期間</dt><dd>{String(item.from_on)}〜{String(item.to_on)}</dd></div><div><dt>費目・領域</dt><dd>{String(item.category??"すべて")} / {String(item.domain??"すべて")}</dd></div></>:kind==="contracts"?<div><dt>契約の状態</dt><dd>{{active:"有効",paused:"休止",ended:"終了"}[String(item.state)]}</dd></div>:<><div><dt>請求額 / 照合済み</dt><dd>{yenText(item.amount)} / {yenText(item.paid_amount)}</dd></div><div><dt>残額</dt><dd>{yenText(item.outstanding_amount)} · {{unpaid:"未照合",partial:"一部照合",paid:"照合完了"}[String(item.payment_state)]}</dd></div><div><dt>期限 / 請求の状態</dt><dd>{String(item.due_on??"不明")} / {item.state==="open"?"有効":"取消"}</dd></div></>}</dl>;
}



