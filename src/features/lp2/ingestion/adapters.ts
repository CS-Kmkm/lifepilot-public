import type { IngestionCandidate } from "@/contracts/lp2-ingestion";
import { isPaypayCsv, paypayFile, type PaypayFile } from "./paypay";

/** Small, explicit local format: no provider or model call and no silent interpretation of missing fields. */
export function shortTextCandidate(raw: string, date: string | null): IngestionCandidate | null {
  const match=raw.trim().match(/^(.+?)\s+(\d+)円(?:\s+(\d+(?:\.\d+)?)\s*(\S+))?$/);
  if(!match)return null;
  const result=({kind:"purchase",content:{title:match[1],purchased_on:date,lines:[{name:match[1],unit:match[4]??"個",product_kind:"material",quantity:match[3]?Number(match[3]):null,amount:Number(match[2]),domains:[],stock_effect:"none"}]}});
  return result as IngestionCandidate;
}
/** The most rows one file may hold; a larger file is refused whole, never truncated. */
export const maximumFileRows = 500;
/**
 * One row to receive. A row with no candidate (#180: a PayPay row that is neither a payment nor a refund) is kept as raw
 * text waiting for the owner, with the reason; observed_on is the row's own date when the file gives one.
 */
export interface FileRow { external_id: string | null; revision: string | null; raw: string; candidate: IngestionCandidate | null; observed_on?: string | null; note?: string | null }
/**
 * Every row of a local JSON or payment CSV file, each kept with its own raw text and stable identity so it is received,
 * replayed and reviewed as its own source item. Any unreadable row refuses the whole file with its row number.
 */
export function fileCandidates(raw:string,filename:string): FileRow[] {
  if(raw.length>200000)throw new Error("ファイルは200KB以内にしてください。");
  if(filename.toLowerCase().endsWith('.json')) {
    let parsed:unknown;try{parsed=JSON.parse(raw);}catch{throw new Error("JSONとして読み取れません。");}
    const values=Array.isArray(parsed)?parsed:[parsed];
    if(!values.length)throw new Error("取り込む候補がありません。");
    if(values.length>maximumFileRows)throw new Error(`一度に取り込めるのは${maximumFileRows}件までです（${values.length}件）。ファイルを分けてください。`);
    return values.map((value,index)=>{if(!value||typeof value!=='object')throw new Error(`${index+1}件目の候補の形式を確認してください。`);const v=value as Record<string,unknown>;return {external_id:typeof v.external_id==='string'?v.external_id:null,revision:typeof v.revision==='string'?v.revision:null,raw:JSON.stringify(value),candidate:(v.candidate??value) as IngestionCandidate};});
  }
  if(isPaypayCsv(raw))return paypayFile(raw,filename,maximumFileRows).rows;
  // CSV payment log. Quotes/embedded newlines are refused instead of being misread.
  const lines=raw.trim().split(/\r?\n/);
  if(raw.includes('"'))throw new Error("CSVに引用符は使用できません。");
  if(lines.length<2)throw new Error("CSVは見出しと1件以上の明細にしてください。");
  if(lines.length-1>maximumFileRows)throw new Error(`一度に取り込めるのは${maximumFileRows}件までです（${lines.length-1}件）。ファイルを分けてください。`);
  if(lines[0].split(',').map(s=>s.trim()).join(',')!=='external_id,revision,amount,paid_on')throw new Error("CSVの見出しは external_id,revision,amount,paid_on にしてください。");
  return lines.slice(1).map((line,index)=>{
    const values=line.split(',').map(s=>s.trim()),amount=Number(values[2]);
    if(values.length!==4||!/^\d+$/.test(values[2]??"")||!Number.isSafeInteger(amount)||amount<1||(values[3]&&!/^\d{4}-\d{2}-\d{2}$/.test(values[3])))throw new Error(`${index+2}行目を確認してください（external_id,revision,金額（円・整数）,支払日 YYYY-MM-DD または空欄）。`);
    return {external_id:values[0]||null,revision:values[1]||null,raw:`${lines[0]}\n${line}`,candidate:({kind:'payment',amount,paid_on:values[3]||null,transaction_id:null,account_id:null}) as IngestionCandidate};
  });
}

/** A local file read for import: its rows, and for an official PayPay CSV what it covers (#180). */
export function readImportFile(raw:string,filename:string):{rows:FileRow[];paypay:PaypayFile|null} {
  if(raw.length>200000)throw new Error("ファイルは200KB以内にしてください。");
  if(!filename.toLowerCase().endsWith('.json')&&isPaypayCsv(raw)){const paypay=paypayFile(raw,filename,maximumFileRows);return {rows:paypay.rows,paypay};}
  return {rows:fileCandidates(raw,filename),paypay:null};
}
