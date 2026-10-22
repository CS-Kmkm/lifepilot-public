"use client";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import type { FinanceRow, FinanceView } from "@/contracts/lp2-finance";
import type { RecordRef } from "../api";
import { Field, CommandStatus } from "../fields";
import { useCommand, useView } from "../hooks";
import { domainLabels, domains } from "../model";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { useFreshRead } from "../wardrobe/hooks";
import { FocusedStatus } from "../wardrobe/parts";
import { FinancePicker } from "./FinancePicker";
import { financeHref, financeUrl, mergeRefs, rowTitle, yenText, type FinanceChoice, type FinanceKind } from "./model";

export type FinanceOperation="account"|"income"|"expense"|"transfer"|"budget"|"contract"|"bill"|"post"|"refund"|"cancel"|"match"|"unmatch"|"correct";
const labels:Record<FinanceOperation,string>={account:"口座を保存",income:"収入を記録",expense:"支出を記録",transfer:"振替を記録",budget:"予算を保存",contract:"契約を保存",bill:"請求を保存",post:"口座と支払を関連付ける",refund:"返金を記録",cancel:"取引を取り消す",match:"請求と既存の支出を照合",unmatch:"支払照合を解除",correct:"取引を訂正"};
type AllocationDraft={domain:string;category:string;amount:string;refund_of_allocation_id:string|null};
const ownKind=(op:FinanceOperation):FinanceKind=>({account:"accounts",budget:"budgets",contract:"contracts",bill:"bills",match:"bills",unmatch:"bills"} as Partial<Record<FinanceOperation,FinanceKind>>)[op]??"transactions";
const integer=(value:string,signed=false)=>{if(!/^-?\d+$/.test(value)||(!signed&&value.startsWith("-")))throw new Error("金額は円単位の整数で入力してください。");const n=Number(value);if(!Number.isSafeInteger(n))throw new Error("金額が扱える範囲を超えています。");return n;};
const rows=(value:unknown)=>Array.isArray(value)?value as FinanceRow[]:[];

export function FinanceEditor({operation,initial,onSaved,reportRef}:{operation:FinanceOperation;initial?:FinanceView;onSaved():void;reportRef?:RefObject<{dirty:boolean;locked:boolean}>}){
  const [base,setBase]=useState(initial),[rebase,setRebase]=useState<FinanceView|null>(null),item=base?.items[0],kind=ownKind(operation),command=useCommand(),reads=useFreshRead();
  const {state:shown}=useView(),titleDefault=item?rowTitle(item):"",today=shown.to,effectiveKind=operation==="correct"?String(item?.kind):operation,isTransfer=effectiveKind==="transfer";
  const [title,setTitle]=useState(titleDefault),[amount,setAmount]=useState(String(item?.amount??"")),[date,setDate]=useState(item&&!["post","refund"].includes(operation)?String(item.occurred_on??item.due_on??""):today),[initialAmount,setInitialAmount]=useState(item?.initial_amount===null?"":String(item?.initial_amount??"")),[initialOn,setInitialOn]=useState(String(item?.initial_on??today)),[paidDate,setPaidDate]=useState(today);
  const [from,setFrom]=useState(String(item?.from_on??today.slice(0,8)+"01")),[to,setTo]=useState(String(item?.to_on??today)),[category,setCategory]=useState(String(item?.category??"")),[domain,setDomain]=useState(String(item?.domain??"")),[state,setState]=useState(String(item?.state??(operation==="bill"?"open":"active")));
  const [account,setAccount]=useState<FinanceChoice|null>(null),[destination,setDestination]=useState<FinanceChoice|null>(null),[transaction,setTransaction]=useState<FinanceChoice|null>(null),[contract,setContract]=useState<FinanceChoice|null>(()=>{const id=item?.contract_id,ref=base?.refs.find(r=>r.id===id);return id&&ref?{row:{id:String(id),revision:ref.revision,status:"active",title:"関連する契約"},ref}:null;});
  const [allocations,setAllocations]=useState<AllocationDraft[]>(()=>operation==="correct"?rows(item?.allocations).filter(a=>a.status==="active").map(a=>({domain:String(a.domain??""),category:String(a.category??""),amount:String(a.amount),refund_of_allocation_id:null})):[]);
  const [matchId,setMatchId]=useState("");
  const [changed,setChanged]=useState(false),[saved,setSaved]=useState(false),[problem,setProblem]=useState(""),[savedId,setSavedId]=useState<string|null>(null);
  const locked=command.locked||reads.busy,dirty=changed&&!saved;
  useUnsaved(dirty);
  useEffect(()=>{if(reportRef)reportRef.current={dirty,locked};},[reportRef,dirty,locked]);
  const form=useRef<HTMLFormElement>(null);
  const edit=(work:()=>void)=>{work();setChanged(true);setProblem("");};
  const compareLatest=async()=>{
    if(!item||locked)return;
    const result=await reads.run(read=>read<FinanceView>(financeUrl(kind,item.id),"最新の記録"));
    if(!result)return;if(!result.ok){setProblem(result.message);return;}setRebase(result.value);
  };
  const freshChoice=async(read:<R>(url:string,what:string)=>Promise<R>,choice:FinanceChoice,choiceKind:FinanceKind)=>{
    const view=await read<FinanceView>(financeUrl(choiceKind,choice.row.id),"選んだ記録");
    const found=view.refs.find(r=>r.id===choice.ref.id);if(!found||found.revision!==choice.ref.revision)throw new Error("選んだ記録が変更されています。一覧を読み直し、選び直してください。");return view;
  };
  const submit=async(event:FormEvent)=>{
    event.preventDefault();if(locked||saved||!form.current?.reportValidity())return;setProblem("");
    let payload:Record<string,unknown>,commandKind:string;
    try{
      const money=()=>integer(amount),dateValue=date||null;
      const assigned=allocations.map(a=>({domain:a.domain||null,category:a.category.trim()||null,amount:integer(a.amount),refund_of_allocation_id:a.refund_of_allocation_id}));
      const postings=account?[{account_id:account.row.id,direction:effectiveKind==="income"||effectiveKind==="refund"?"in":"out",amount:money(),paid_on:operation==="post"?dateValue:paidDate||null}]:[];
      if(operation==="account"){commandKind="finance.account.save";payload={...(item?{id:item.id}:{}),name:title,initial_amount:initialAmount?integer(initialAmount,true):null,initial_on:initialAmount?initialOn||null:null};if(initialAmount&&!initialOn)throw new Error("初期残高の基準日を入力してください。");}
      else if(operation==="budget"){commandKind="finance.budget.save";payload={...(item?{id:item.id}:{}),title,from,to,amount:money(),category:category.trim()||null,domain:domain||null};}
      else if(operation==="contract"){commandKind="finance.contract.save";payload={...(item?{id:item.id}:{}),title,state};}
      else if(operation==="bill"){commandKind="finance.bill.save";payload={...(item?{id:item.id}:{}),title,contract_id:contract?.row.id??null,amount:money(),due_on:dateValue,state};}
      else if(operation==="post"){if(!account)throw new Error("関連付ける口座を選んでください。");commandKind="finance.transaction.post";payload={transaction_id:item!.id,postings:postings.map(p=>({...p,direction:item!.kind==="expense"?"out":"in"}))};}
      else if(operation==="cancel"){commandKind="finance.transaction.cancel";payload={transaction_id:item!.id};}
      else if(operation==="match"){if(!transaction)throw new Error("既存の支出を選んでください。");commandKind="finance.bill.match";payload={bill_id:item!.id,transaction_id:transaction.row.id,amount:money()};}
      else if(operation==="unmatch"){if(!matchId)throw new Error("解除する照合を選んでください。");commandKind="finance.bill.unmatch";payload={match_id:matchId};}
      else if(operation==="correct"){if(isTransfer){if(!account||!destination)throw new Error("出金口座と入金口座を選んでください。");postings.push({account_id:destination.row.id,direction:"in",amount:money(),paid_on:paidDate||null});}commandKind="finance.transaction.correct";payload={transaction_id:item!.id,title,occurred_on:dateValue,amount:money(),postings,allocations:assigned};}
      else {commandKind="finance.transaction.create";if(operation==="transfer"){if(!account||!destination)throw new Error("出金口座と入金口座を選んでください。");postings.push({account_id:destination.row.id,direction:"in",amount:money(),paid_on:paidDate||null});}payload={kind:operation==="refund"?"refund":operation,title:title||(operation==="refund"?`${titleDefault}の返金`:""),occurred_on:dateValue,amount:money(),postings,allocations:assigned,...(operation==="refund"?{refund_of:item!.id}:{})};}
      if("amount" in payload&&Number(payload.amount)<=0&&operation!=="budget"&&operation!=="bill")throw new Error("金額は1円以上で入力してください。");
      if(assigned.some(a=>a.amount<=0)||assigned.reduce((n,a)=>n+BigInt(a.amount),0n)>BigInt(amount||"0"))throw new Error("配分は1円以上、合計は取引額以下にしてください。");
    }catch(error){setProblem(error instanceof Error?error.message:"入力を確認してください。");return;}
    const prepared=await reads.run(async read=>{
      const groups:RecordRef[][]=[];
      if(base&&item){const latest=await read<FinanceView>(financeUrl(kind,item.id),"編集中の記録");if(JSON.stringify(latest.refs)!==JSON.stringify(base.refs))throw new Error("編集中の記録が変更されています。入力を残したまま、記録を開き直して変更内容を確かめてください。");groups.push(latest.refs);}
      const selected=await Promise.all(([account&&{choice:account,kind:"accounts" as FinanceKind},destination&&{choice:destination,kind:"accounts" as FinanceKind},transaction&&{choice:transaction,kind:"transactions" as FinanceKind},contract&&operation==="bill"&&{choice:contract,kind:"contracts" as FinanceKind}].filter(Boolean) as {choice:FinanceChoice;kind:FinanceKind}[]).map(async selected=>freshChoice(read,selected.choice,selected.kind)));
      groups.push(...selected.map(v=>v.refs));
      let refs=mergeRefs(...groups);
      if(operation==="match")refs=refs.filter(r=>r.type!=="finance_contract");
      if(operation==="unmatch"){const selectedMatch=rows(item?.matches).find(m=>m.id===matchId);if(!selectedMatch)throw new Error("照合を選び直してください。");const tv=await read<FinanceView>(financeUrl("transactions",String(selectedMatch.transaction_id)),"支出");refs=mergeRefs(tv.refs,base!.refs.filter(r=>r.id===item!.id||r.id===matchId));}
      return {...payload,expected_revisions:refs};
    });
    if(!prepared)return;if(!prepared.ok){setProblem(prepared.message);return;}
    command.reset();void command.send(commandKind,key=>({...prepared.value,operation_key:key}),result=>{const value=result as typeof result&{id?:string};setSavedId(value.id??null);setSaved(true);setChanged(false);onSaved();});
  };
  const transactionForm=["income","expense","transfer","refund","correct"].includes(operation),amountForm=!["account","contract","cancel","unmatch"].includes(operation),dateForm=transactionForm||operation==="post"||operation==="bill";
  return <section className="lp2-card lp2-stack" data-testid="finance-editor"><h2>{labels[operation]}</h2><p className="lp2-hint">{operation==="post"||operation==="match"?"既存の支出を使います。この操作で支出を追加しません。部分支払は今回の額だけを指定します。":operation==="contract"||operation==="bill"?"契約・請求・支払照合・Taskの状態は、それぞれ独立して保存します。":operation==="account"?"初期残高は基準日の開始時点の額です。その日以降の入出金を加減します。分からない場合は空欄のまま保存できます。":operation==="cancel"?"この取引と口座・用途配分の記録を取り消し、履歴を残します。購入・返金・照合への影響がある場合は保存を止めます。":operation==="correct"?"口座の関連と用途配分を、ここで指定した内容に置き換えます。以前の関連は取消履歴として残ります。":"購入で既に記録した支出は追加せず、一覧からその取引を開いて関連付けてください。"}</p>
    {saved?<FocusedStatus text="保存しました。" testId="finance-saved">{savedId&&<p><Link href={financeHref(operation==="refund"?"transactions":kind,operation==="match"||operation==="unmatch"?item?.id:savedId)}>保存した記録を開く</Link></p>}</FocusedStatus>:<form ref={form} onSubmit={submit} className="lp2-stack" onChange={()=>setChanged(true)}>
      <fieldset disabled={locked} className="finance-fields">
      {!["post","cancel","match","unmatch"].includes(operation)&&<Field id="finance-title" label={operation==="account"?"口座名":"内容"}><input id="finance-title" value={title} maxLength={500} required onChange={e=>edit(()=>setTitle(e.target.value))}/></Field>}
      {amountForm&&<Field id="finance-amount" label={operation==="post"||operation==="match"?"今回関連付ける額（円）":"金額（円）"}><input id="finance-amount" type="number" min={operation==="bill"||operation==="budget"?0:1} step={1} value={amount} required onChange={e=>edit(()=>setAmount(e.target.value))}/></Field>}
      {dateForm&&<Field id="finance-date" label={operation==="bill"?"支払期限（不明なら空欄）":operation==="post"?"支払日（不明なら空欄）":"出来事の日（不明なら空欄）"}><input id="finance-date" type="date" value={date} onChange={e=>edit(()=>setDate(e.target.value))}/></Field>}
      {operation==="account"&&<><Field id="finance-initial" label="初期残高（円・不明なら空欄）"><input id="finance-initial" type="number" step={1} value={initialAmount} onChange={e=>edit(()=>setInitialAmount(e.target.value))}/></Field><Field id="finance-initial-on" label="初期残高の基準日"><input id="finance-initial-on" type="date" value={initialOn} required={initialAmount!==""} onChange={e=>edit(()=>setInitialOn(e.target.value))}/></Field></>}
      {(transactionForm||operation==="post")&&<FinancePicker id="finance-account" kind="accounts" label={isTransfer?"出金口座":"口座（不明なら指定しない）"} value={account} onChange={v=>edit(()=>setAccount(v))} disabled={locked}/>}
      {isTransfer&&<FinancePicker id="finance-destination" kind="accounts" label="入金口座" value={destination} onChange={v=>edit(()=>setDestination(v))} disabled={locked}/>}
      {transactionForm&&account&&<Field id="finance-paid-on" label="実際の入出金日（不明なら空欄）"><input id="finance-paid-on" type="date" value={paidDate} onChange={e=>edit(()=>setPaidDate(e.target.value))}/></Field>}
      {operation==="bill"&&<FinancePicker id="finance-contract" kind="contracts" label="契約（任意）" value={contract} onChange={v=>edit(()=>setContract(v))} disabled={locked}/>}
      {operation==="match"&&<FinancePicker id="finance-transaction" kind="transactions" label="照合する既存の支出" value={transaction} onChange={v=>edit(()=>setTransaction(v))} disabled={locked} expensesOnly/>}
      {operation==="budget"&&<><Field id="finance-from" label="開始日"><input id="finance-from" type="date" required value={from} onChange={e=>edit(()=>setFrom(e.target.value))}/></Field><Field id="finance-to" label="終了日"><input id="finance-to" type="date" required value={to} onChange={e=>edit(()=>setTo(e.target.value))}/></Field><Field id="finance-category" label="費目（空欄なら全費目）"><input id="finance-category" maxLength={100} value={category} onChange={e=>edit(()=>setCategory(e.target.value))}/></Field><DomainField id="finance-domain" value={domain} onChange={v=>edit(()=>setDomain(v))}/><p className="lp2-hint">購入明細には現在、独立した費目の設定がありません。費目を絞ると、未分類の購入は含みません。領域で絞る場合は単一の確定領域へ配分した額を数えます。</p></>}
      {(operation==="contract"||operation==="bill")&&<Field id="finance-state" label={operation==="contract"?"契約の状態":"請求の状態"}><select id="finance-state" value={state} onChange={e=>edit(()=>setState(e.target.value))}>{Object.entries(operation==="contract"?{active:"有効",paused:"休止",ended:"終了"}:{open:"有効",cancelled:"取消"}).map(([key,label])=><option value={key} key={key}>{label}</option>)}</select></Field>}
      {transactionForm&&!isTransfer&&<div className="lp2-stack"><h3>用途配分（任意）</h3><p className="lp2-hint">金額を配分していない残りは未配分のまま残します。費目と生活領域は別々に設定できます。</p>{operation==="refund"?<>{rows(item?.allocations).filter(a=>a.status==="active").map(a=><button key={a.id} type="button" className="lp2-button" onClick={()=>edit(()=>setAllocations(current=>[...current,{domain:String(a.domain??""),category:String(a.category??""),amount:String(a.amount),refund_of_allocation_id:a.id}]))}>元の配分を返金対象に追加: {String(a.category??a.domain??"未分類")} {yenText(a.amount)}</button>)}</>:<button type="button" className="lp2-button" onClick={()=>edit(()=>setAllocations(current=>[...current,{domain:"",category:"",amount:"",refund_of_allocation_id:null}]))}>配分を追加</button>}{allocations.map((a,index)=><div key={index} className="lp2-card lp2-stack"><DomainField id={`finance-allocation-domain-${index}`} value={a.domain} disabled={operation==="refund"} onChange={v=>edit(()=>setAllocations(current=>current.map((r,i)=>i===index?{...r,domain:v}:r)))}/><Field id={`finance-allocation-category-${index}`} label="費目"><input id={`finance-allocation-category-${index}`} maxLength={100} disabled={operation==="refund"} value={a.category} onChange={e=>edit(()=>setAllocations(current=>current.map((r,i)=>i===index?{...r,category:e.target.value}:r)))}/></Field><Field id={`finance-allocation-amount-${index}`} label="配分額（円）"><input id={`finance-allocation-amount-${index}`} type="number" min={1} step={1} required value={a.amount} onChange={e=>edit(()=>setAllocations(current=>current.map((r,i)=>i===index?{...r,amount:e.target.value}:r)))}/></Field><button type="button" className="lp2-button" onClick={()=>edit(()=>setAllocations(current=>current.filter((_,i)=>i!==index)))}>この配分を外す</button></div>)}</div>}
      {operation==="unmatch"&&<Field id="finance-match" label="解除する照合"><select id="finance-match" value={matchId} required onChange={e=>edit(()=>setMatchId(e.target.value))}><option value="">選んでください</option>{rows(item?.matches).filter(m=>m.status==="active").map(m=><option key={m.id} value={m.id}>{yenText(m.amount)} · {m.id.slice(0,8)}</option>)}</select></Field>}
      </fieldset>
      <FocusedStatus text={problem} tone="warn"/>
      {item&&(problem||command.phase.kind==="rejected")&&<button type="button" className="lp2-button" onClick={()=>void compareLatest()} disabled={locked}>入力を残して、最新の元記録と比較</button>}
      {rebase&&<section className="lp2-card lp2-stack" aria-label="最新の記録との差分"><h3>最新の元記録</h3><p>{rowTitle(rebase.items[0])} · {rebase.items[0].status==="active"?"有効":"取消済み"}</p>{rebase.items[0].amount!==undefined&&<p>金額: {yenText(item?.amount)} → {yenText(rebase.items[0].amount)}</p>}{rebase.items[0].state!==undefined&&<p>状態: {String(item?.state??"不明")} → {String(rebase.items[0].state)}</p>}<p className="lp2-hint">入力した内容は保持します。関連する口座・配分・照合が変わっている場合は、上の元記録から履歴も確認してください。</p><Link href={financeHref(kind,item!.id)}>元記録の全体を確認する</Link><button type="button" className="lp2-button" disabled={locked} onClick={()=>{setBase(rebase);setRebase(null);setProblem("");command.reset();}}>変更を確認し、この元記録に対する入力として続ける</button></section>}
      <CommandStatus phase={command.phase} onRetry={()=>void command.retry()} onResolve={()=>void command.resolveUnknown()}/>
      <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{reads.busy?"最新の記録を確認しています…":labels[operation]}</button>
    </form>}
  </section>;
}
function DomainField({id,value,onChange,disabled=false}:{id:string;value:string;onChange(value:string):void;disabled?:boolean}){return <Field id={id} label="領域（任意）"><select id={id} value={value} disabled={disabled} onChange={e=>onChange(e.target.value)}><option value="">未分類・すべて</option>{domains.map(d=><option key={d} value={d}>{domainLabels[d]}</option>)}</select></Field>;}
