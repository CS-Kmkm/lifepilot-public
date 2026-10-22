"use client";
import type { FinanceRow, FinanceView } from "@/contracts/lp2-finance";
import { Field } from "../fields";
import { usePaged } from "../wardrobe/hooks";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import { financeUrl, keyOf, pageShape, rowRef, rowTitle, yenText, type FinanceChoice, type FinanceKind } from "./model";

export function FinancePicker({id,label,kind,value,onChange,disabled,expensesOnly=false}:{id:string;label:string;kind:FinanceKind;value:FinanceChoice|null;onChange(value:FinanceChoice|null):void;disabled:boolean;expensesOnly?:boolean}) {
  const list=usePaged<FinanceView,FinanceRow>(financeUrl(kind,undefined,"active"),pageShape,keyOf);
  const choices=list.items.filter(r=>!expensesOnly||r.kind==="expense");
  const options=value&&!choices.some(r=>r.id===value.row.id)?[value.row,...choices]:choices;
  const latest=value?choices.find(r=>r.id===value.row.id):null;
  return <div className="lp2-stack lp2-stack-tight"><Field id={id} label={label}><select id={id} value={value?.row.id??""} disabled={disabled} onChange={event=>{const row=options.find(r=>r.id===event.target.value);onChange(row?{row,ref:rowRef(kind,row)}:null);}}><option value="">指定しない</option>{options.map(row=><option key={row.id} value={row.id}>{rowTitle(row)}{row.amount!==undefined?` · ${yenText(row.amount)}`:""}</option>)}</select></Field><PagedState list={list} noun={label}/><PagedFooter list={list} noun={label} unit="件"/><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={disabled}>{label}の候補を読み直す</button>{latest&&value&&latest.revision!==value.ref.revision&&<div role="alert"><p>選んだ記録が変更されています。最新の内容: {rowTitle(latest)} {latest.amount!==undefined?yenText(latest.amount):""}</p><button type="button" className="lp2-button" disabled={disabled} onClick={()=>onChange({row:latest,ref:rowRef(kind,latest)})}>この内容で選び直す</button></div>}</div>;
}
