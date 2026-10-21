import type { FinanceRow, FinanceView } from "@/contracts/lp2-finance";
import type { RecordRef } from "../api";

export type FinanceKind = "accounts" | "transactions" | "budgets" | "contracts" | "bills";
export type FinanceTab = FinanceKind | "purchases";
export const financeLabels: Record<FinanceTab,string> = {accounts:"口座と残高",transactions:"収入・支出・振替",budgets:"予算",contracts:"契約",bills:"請求・支払照合",purchases:"購入日で見る支出"};
export const transactionLabels:Record<string,string>={income:"収入",expense:"支出",refund:"返金",transfer:"振替"};
export const yenText=(value:unknown)=>value===null||value===undefined?"不明":`${BigInt(String(value)).toLocaleString("ja-JP")}円`;
export const financeUrl=(kind:FinanceKind,id?:string,status="all")=>`/api/lp2/finance?kind=${kind}&status=${status}&limit=30${id?`&id=${encodeURIComponent(id)}`:""}`;
export const financeHref=(kind:FinanceTab,id?:string,status="active")=>`/manage/money?f-kind=${kind}&f-status=${status}${id?`&f-id=${encodeURIComponent(id)}`:""}`;
export const rowTitle=(row:FinanceRow)=>String(row.name??row.title??transactionLabels[String(row.kind)]??"記録");
export const rowRef=(kind:FinanceKind,row:FinanceRow):RecordRef=>({type:{accounts:"account",transactions:"transaction",budgets:"finance_budget",contracts:"finance_contract",bills:"finance_bill"}[kind],id:row.id,revision:row.revision});
export const mergeRefs=(...groups:RecordRef[][])=>[...new Map(groups.flat().map(r=>[r.id,r])).values()].sort((a,b)=>a.id.localeCompare(b.id));
export const pageShape=(data:FinanceView)=>({items:data.items,total:null,cursor:data.next_cursor});
export const keyOf=(row:FinanceRow)=>row.id;
export interface FinanceChoice { row:FinanceRow; ref:RecordRef }
