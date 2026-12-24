"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { readIngestionLocation, todayIn } from "../model";
import type { IngestionCandidate, IngestionItem, IngestionPage, IngestionPreview, IngestionCancelPreview } from "@/contracts/lp2-ingestion";
import type { ProductDto, ProductPage } from "@/contracts/lp2-products";
import { postJson, type CommandResult } from "../api";
import { useCommand, useLoad, useView } from "../hooks";
import { AfterLoad } from "../detail";
import { CommandStatus, Field } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { GuardedLink as Link, confirmDiscard, useGuardedNavigate, useUnsaved } from "../Shell";
import { ReadFailure, useFreshRead, usePaged, type Paged } from "../wardrobe/hooks";
import { maximumFileRows, readImportFile, shortTextCandidate, type FileRow } from "./adapters";
import type { PaypayFile } from "./paypay";
import { HealthExportError, healthDataLabels, healthDataTypes, healthExportDate, healthRows, healthStepSources, maximumHealthRows, openHealthExport, scanHealthExport, type HealthDataType, type HealthScan, type HealthSource } from "./apple-health";
import { addDays, localDateAt, minuteMs } from "@/lp2/time";
import { AttachExerciseForm } from "../exercise/AttachExerciseForm";
import { splitZoned } from "../zoned";
import { DiaryCapturePanel } from "./DiaryCapturePanel";
import { CandidateBatchBar, useCandidateBatch } from "./CandidateBatchBar";
import { CandidateBadges, CandidateReviewCard, ReviewGuidance, type CandidateReviewCardProps } from "./CandidateReviewCard";
import { applyHold, canBatchConfirm, fromIngestionItem, isSettled, partitionForBatch, sortCandidatesForReview, type ReviewCandidate } from "./ReviewCandidateModel";
import { Button } from "../primitives";
import "../resources/resources.css";
type Connection={id:string;name:string;method:'manual'|'file'|'synthetic';authorized:boolean;auto_apply:boolean;revision:number;pending_count:number;last_received_at:string|null;coverage_state:string;received_count:number;observed_from:string|null;observed_to:string|null};
const healthMetricNames:Record<string,string>={body_weight:"体重",body_temperature:"体温",resting_heart_rate:"安静時心拍数",condition:"体調",step_count:"歩数"};
const summary=(c:IngestionCandidate|null)=>!c?'内容未入力':c.kind==='purchase'?`購入「${c.content.title}」${c.content.purchased_on??'日付不明'} · ${c.content.lines.map(l=>`${l.name} ${l.quantity??'数量不明'}${l.unit} ${l.amount}円`).join('、')}`:c.kind==='payment'?`支払 ${c.amount}円 · ${c.paid_on??'日付不明'}${c.counterparty?` · ${c.counterparty}`:''}`:c.kind==='refund'?`返金 ${c.amount}円 · ${c.refunded_on??'日付不明'}${c.counterparty?` · ${c.counterparty}`:''}`:c.kind==='activity'?`活動「${c.content.title??'就床'}」`:c.kind==='sleep'?`睡眠 ${c.content.sleep_date} · ${c.content.sleep_minutes??'不明'}分`:c.kind==='measurement'?`計測 ${healthMetricNames[c.content.metric]??c.content.metric} ${c.content.value} · ${c.content.measured_on}`:`食事「${c.content.title}」${c.content.occurred_on??'日付不明'}`;
const pageShape=<T,>(p:IngestionPage<T>)=>({items:p.items,total:p.total_count,cursor:p.has_more?p.next_cursor:null});
const keyOf=(p:{id:string})=>p.id;
const stateNames:Record<string,string>={received:"取得済み",parsed:"解釈済み",needs_review:"確認待ち",ready:"反映可能",applied:"反映済み",reconciled:"既存の記録と照合済み",rejected:"中止・取消済み",failed:"再処理待ち"};
const effectNames:Record<string,string>={sleep_observation:"睡眠",health_measurement:"計測",purchase:"購入",purchase_line:"購入明細",transaction:"支出",allocation:"金額の配分",stock_movement:"在庫の動き",activity:"活動",food_entry:"食事",exercise_entry:"運動の実績",schedule:"予定",account_posting:"口座の出入金"};
/** /capture: receiving raw text, files and candidates, with a source made on the spot. Permissions live at /settings/connections. */
export function CaptureView(){
  const connections=usePaged<IngestionPage<Connection>,Connection>('/api/lp2/ingestion?kind=coverage&limit=30',pageShape,keyOf);
  const rows=connections.items,pending=rows.reduce((n,c)=>n+c.pending_count,0),[diarySettled,setDiarySettled]=useState(false);
  return <div className="lp2-stack lp2-stack-loose"><header><p className="lp2-eyebrow">記録の入口</p><h1>取り込み</h1><p>原文と候補を保存します。内容の確認と反映は「確認待ち」で行います。</p><p className="lp2-hint">手入力・ファイル・合成データ専用。外部サービスやAIへの送信はありません。</p><p><Link href="/records/review" data-testid="capture-review-link">確認待ちを開く（{connections.hasMore?`${pending}件以上`:`${pending}件`}）</Link></p></header>
    <DiaryCapturePanel onChanged={connections.reload} onSettled={setDiarySettled}/>
    <AfterLoad settled={diarySettled&&!connections.loading}>
    <section className="lp2-card lp2-stack" aria-labelledby="capture-sources-title"><HeadingHelp id="capture-sources-title" title="取得元の作成と管理" name="取得元" topic="管理の場所" testId="capture-sources-help" className="lp2-panel-head" after={<Link className="lp2-panel-link" href="/settings/connections" data-testid="capture-connections-link">取得元と許可</Link>}><p>取得の許可・停止・自動反映と取得範囲は「取得元と許可」で管理します。新しい取得元はここでも作れます。</p></HeadingHelp><SourceCreateForm done={connections.reload}/>{connections.hasMore&&<button className="lp2-button" disabled={connections.busy} onClick={()=>void connections.more()}>取得元の続きを表示</button>}</section>
    <CaptureForm connections={rows} done={connections.reload}/>
    </AfterLoad>
  </div>;
}
/** /settings/connections: each source's permission, automation and received range (UX-01 settings, #83/#107). A source acted on
 * becomes the selected one (?source=), so it stays in view while the list reads again from its first page. */
export function ConnectionsView(){
  const {params,now}=useView(),{source,back}=readIngestionLocation("/settings/connections",params,now),router=useRouter();
  const connections=usePaged<IngestionPage<Connection>,Connection>('/api/lp2/ingestion?kind=coverage&limit=30',pageShape,keyOf);
  const selected=usePaged<IngestionPage<Connection>,Connection>(source?`/api/lp2/ingestion?kind=coverage&connection_id=${encodeURIComponent(source)}&limit=1`:null,pageShape,keyOf);
  const reload=()=>{connections.reload();selected.reload();};
  // Selecting stays on this page and keeps any typed source name: it replaces the URL instead of adding a step to leave.
  const select=(id:string)=>{const query=new URLSearchParams({source:id,...(back?{return:back}:{})});router.replace(`/settings/connections?${query}`);};
  return <div className="lp2-stack lp2-stack-loose"><header><p className="lp2-eyebrow">設定</p><h1>取得元と許可</h1><p>取得元ごとに、取得の許可と停止、限定規則による自動反映、受け取った原文の範囲を確認・変更します。</p><p className="lp2-hint">原文の取り込みは<Link href="/capture">取り込み</Link>、内容の確認は<Link href="/records/review">確認待ち</Link>で行います。</p></header>
    {source&&<section className="lp2-card lp2-stack" aria-label="選んだ取得元"><h2>選んだ取得元</h2>{selected.failure&&<p role="alert">取得元を読み込めませんでした。</p>}<ConnectionList rows={selected.items} done={reload}/></section>}
    <AfterLoad settled={!selected.loading}>
    <section className="lp2-card lp2-stack" aria-label="取得元の一覧"><h2>取得元</h2>{connections.loading&&<p>読み込み中…</p>}{connections.failure&&<p role="alert">取得元を読み込めませんでした。</p>}{!connections.loading&&!connections.failure&&connections.items.length===0&&<p>取得元はまだありません。</p>}<ConnectionList rows={connections.items.filter(c=>c.id!==source)} done={reload} acted={select}/>{connections.hasMore&&<button className="lp2-button" disabled={connections.busy} onClick={()=>void connections.more()}>取得元の続きを表示</button>}</section>
    <AfterLoad settled={!connections.loading}><section className="lp2-card lp2-stack" aria-label="取得元の作成"><h2>取得元を作成</h2><SourceCreateForm done={reload}/></section></AfterLoad>
    </AfterLoad>
  </div>;
}
/** /records/review: the items waiting for the person, every received item as history, and the review of one of them. */
export function ReviewQueueView(){const {params,now}=useView(),{source,back}=readIngestionLocation("/records/review",params,now);return <ReviewWorkspace selected={source} back={back}/>;}
/** The open item lives in the URL (?source=), so Reload, Back and a shared link show the same review. */
function ReviewWorkspace({selected,back}:{selected:string|null;back:string|null}) {
  const navigate=useGuardedNavigate();
  const hrefFor=(source:string|null)=>{const query=new URLSearchParams({...(source?{source}:{}),...(back?{return:back}:{})});return `/records/review${query.size?`?${query}`:''}`;};
  // #231 B09: the queue is ordered by review priority on the server, so its first page holds what must be decided by hand.
  // That order is computed per read: when the queue's total has changed, 続きを表示 reads the first page again instead.
  const pending=usePaged<IngestionPage<IngestionItem>,IngestionItem>('/api/lp2/ingestion?state=needs_review&order=review&limit=30',pageShape,keyOf,{restartOnTotalChange:true});
  const all=usePaged<IngestionPage<IngestionItem>,IngestionItem>('/api/lp2/ingestion?limit=30',pageShape,keyOf);
  const detail=useLoad<IngestionItem>(selected?`/api/lp2/ingestion?id=${encodeURIComponent(selected)}`:null);
  const shown=detail.current?.kind==='ok'?detail.current.data:null;
  // #231 B05/B06: focus follows the review. Opening it, or an action that redraws it, moves focus to its heading; closing it
  // returns focus to the 内容を確認 button that opened it (or the queue heading when that item has left the queue).
  const focusDetail=useRef(false),returnTo=useRef<string|null>(null);
  const reload=()=>{focusDetail.current=true;pending.reload();all.reload();detail.reload();};
  const open=(id:string)=>{focusDetail.current=true;returnTo.current=id;navigate(hrefFor(id));};
  const close=()=>{returnTo.current??=selected;navigate(hrefFor(null));};
  useEffect(()=>{if(selected||!returnTo.current)return;const id=returnTo.current;returnTo.current=null;(document.getElementById(openButtonId(id))??document.getElementById('review-queue-title'))?.focus();},[selected]);
  return <div className="lp2-stack lp2-stack-loose"><header><p className="lp2-eyebrow">記録</p><h1>確認待ち</h1><p>取り込んだ原文と候補を、似た記録と差分を確認して購入・支払・活動・食事に反映します。</p><p className="lp2-hint">原文の取り込みは<Link href="/capture">取り込み</Link>、取得の許可と停止は<Link href="/settings/connections">取得元と許可</Link>で行います。</p></header>
    <section className="lp2-card lp2-stack" aria-label="確認待ちの記録"><h2 id="review-queue-title" tabIndex={-1}>確認待ち</h2><ReviewQueue list={pending} open={open} done={reload}/></section>
    <AfterLoad settled={!pending.loading}><details className="lp2-card lp2-disclosure"><summary>取得した記録すべて（反映済み・中止を含む）</summary><ItemList list={all} open={open} empty="取得した記録はありません。"/></details></AfterLoad>
    {/* Mounted once the queue has loaded, so it is not pushed down and its heading takes focus where it stays. */}
    {shown&&!pending.loading&&<CandidateReview key={`${shown.id}:${shown.ref.revision}`} item={shown} done={reload} close={close} focusOnMountRef={focusDetail}/>}
  </div>;
}
/** The id of a queue card's 内容を確認 button, so focus can return to it. */
const openButtonId=(id:string)=>`review-open-${id}`;
/**
 * #231 B09: the waiting items in review order (conflict, ambiguous, needs review, then clear), drawn by the rules /capture
 * shares. Clear items can be chosen and applied together; each is previewed first and any the server finds a conflict or a
 * similar record for is held back, moved up and left for its own review. Nothing is chosen or applied automatically.
 */
function ReviewQueue({list,open,done}:{list:Paged<IngestionItem>;open(id:string):void;done():void}) {
  const [checked,setChecked]=useState<string[]>([]),batch=useCandidateBatch(done,'「内容を確認」で1件ずつ確認してください。');
  const rows=sortCandidatesForReview(list.items.map(item=>applyHold(fromIngestionItem(item),batch.holds[item.id])));
  const {clear,individual}=partitionForBatch(rows),chosen=checked.filter(id=>clear.some(c=>c.id===id));
  const confirm=()=>void batch.run(chosen.map(id=>({id,label:rows.find(r=>r.id===id)?.title??'候補'})),()=>setChecked([]));
  // The first read: one loading line in place of the bar and the list, so neither moves the other when it answers (#231 B11).
  if(list.loading&&!rows.length)return <p>読み込み中…</p>;
  // The bar stays while its batch has something to say, so the apply button that was pressed is never removed with the last row.
  return <>{(rows.length>0||batch.command.phase.kind!=='idle'||batch.held.length>0)&&<CandidateBatchBar testIdPrefix="review" clearCount={clear.length} individualCount={individual.length} partial={list.hasMore} selectedCount={chosen.length} onConfirm={confirm} onSelectAll={()=>setChecked(clear.map(c=>c.id))} onClearSelection={()=>setChecked([])} busy={batch.busy} checking={batch.checking} held={batch.held} problem={batch.problem}><CommandStatus phase={batch.command.phase} onRetry={batch.command.retry} onResolve={batch.command.resolveUnknown} success="選んだ候補を反映しました。原文と反映先を履歴から確認できます。"/></CandidateBatchBar>}
    <ItemList list={list} rows={rows} open={open} empty="確認待ちの記録はありません。" selection={c=>canBatchConfirm(c)?{checked:checked.includes(c.id),disabled:batch.busy,onChange:on=>setChecked(ids=>on?[...ids,c.id]:ids.filter(id=>id!==c.id))}:undefined}/></>;
}
/** Received items as shared review cards; rows is the queue's order, otherwise the list's own (newest first). */
function ItemList({list,open,empty,rows,selection}:{list:Paged<IngestionItem>;open(id:string):void;empty:string;rows?:ReviewCandidate[];selection?(c:ReviewCandidate):CandidateReviewCardProps['selection']}) {
  const shown=rows??list.items.map(item=>fromIngestionItem(item));
  // 続きを表示 goes away when a restarted queue fits one page: focus moves to the notice instead of dropping to the page.
  const moreFocused=useRef(false),noticeRef=useRef<HTMLParagraphElement>(null);
  useEffect(()=>{if(!list.hasMore&&moreFocused.current){moreFocused.current=false;if(list.notice)noticeRef.current?.focus();}},[list.hasMore,list.notice]);
  return <div className="lp2-stack">{list.loading&&<p>読み込み中…</p>}{list.failure&&<p role="alert">取得した記録を読み込めませんでした。</p>}{!list.loading&&!list.failure&&list.items.length===0&&<p>{empty}</p>}{shown.map(c=><CandidateReviewCard key={c.id} candidate={c} testIdPrefix="review" selection={selection?.(c)} actions={{open:{onAction:()=>open(c.id),...(rows?{id:openButtonId(c.id)}:{})}}} renderLink={(href,label)=><Link href={href}>{label}</Link>}/>)}<p role="status" ref={noticeRef} tabIndex={-1} className={list.notice?undefined:'lp2-visually-hidden'} data-testid="review-list-notice">{list.notice}</p>{list.hasMore&&<Button loading={list.busy} onFocus={()=>{moreFocused.current=true;}} onBlur={()=>{moreFocused.current=false;}} onClick={()=>void list.more()}>続きを表示</Button>}{list.error&&<p role="alert">{list.error}</p>}</div>;
}
function ConnectionList({rows,done,acted}:{rows:Connection[];done():void;acted?(id:string):void}) {
  const command=useCommand();
  // acted runs once the answer has settled (no send in flight), so selecting the source is not asked as leaving an unconfirmed send.
  const settled=useRef<string|null>(null);
  useEffect(()=>{const id=settled.current;if(id&&!command.locked){settled.current=null;acted?.(id);}},[command.phase,command.locked,acted]);
  const save=(c:Connection,authorized:boolean,auto:boolean)=>{command.reset();return command.send('ingestion.connection.save',operation_key=>({operation_key,id:c.id,name:c.name,method:c.method,authorized,auto_apply:auto,external_send:false,expected_revisions:[{id:c.id,type:'source_connection',revision:c.revision}]}),()=>{done();settled.current=c.id;});};
  return <div className="lp2-stack">{rows.map(c=><article key={c.id}><h3>{c.name}</h3><p>{c.authorized?'取得許可あり':'停止・再認可待ち'} · 確認待ち{c.pending_count}件 · 最終取得 {c.last_received_at??'未取得'}</p><p data-testid="source-coverage">取り込んだ原文 {c.received_count}件{c.observed_from?` · 原文の日付 ${c.observed_from}〜${c.observed_to}`:''}</p><p className="lp2-hint">範囲はここで受け取った原文だけです。その期間の外部の全件を取得したことは意味せず、件数が少なくても記録がなかったとは限りません。</p><div className="lp2-actions"><button className="lp2-button" disabled={command.locked} onClick={()=>save(c,!c.authorized,false)}>{c.authorized?'取得・反映を停止':'再認可する'}</button>{c.authorized&&<button className="lp2-button" disabled={command.locked} onClick={()=>save(c,true,!c.auto_apply)}>{c.auto_apply?'自動反映を停止':'限定規則の自動反映を許可'}</button>}</div></article>)}
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/></div>;
}
function SourceCreateForm({done}:{done():void}) {
  const [name,setName]=useState(''),command=useCommand();useUnsaved(name.length>0);
  return <form className="lp2-stack" onSubmit={e=>{e.preventDefault();command.send('ingestion.connection.save',operation_key=>({operation_key,expected_revisions:[],name,method:'manual',authorized:true,auto_apply:false,external_send:false}),()=>{setName('');done();});}}><Field id="source-name" label="取得元の名前"><input id="source-name" required maxLength={200} value={name} disabled={command.locked} onChange={e=>setName(e.target.value)}/></Field><button className="lp2-button" disabled={command.locked}>取得元を作成・取得を許可</button><CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="取得元を作成しました。"/></form>;
}
function CaptureForm({connections,done}:{connections:Connection[];done():void}) {
  const [connection,setConnection]=useState(''),[raw,setRaw]=useState(''),[date,setDate]=useState(''),[title,setTitle]=useState(''),[amount,setAmount]=useState(''),[quantity,setQuantity]=useState(''),[kind,setKind]=useState('purchase'),[minutes,setMinutes]=useState(''),[file,setFile]=useState<FileRow|null>(null),[batch,setBatch]=useState<FileRow[]|null>(null),[paypay,setPaypay]=useState<{file:PaypayFile;modified:number}|null>(null),[health,setHealth]=useState<HealthFile|null>(null),[importing,setImporting]=useState(false),[problem,setProblem]=useState('');
  const command=useCommand(),fresh=useFreshRead();useUnsaved(!!raw||!!title||!!file||!!batch);
  const candidate=():IngestionCandidate|null=>file?.candidate??(kind==='activity'?{kind:'activity',content:{title:title||raw||null,activity_kind:'generic',time:minutes?{kind:'duration',local_date:date,duration_minutes:Number(minutes)}:{kind:'unknown',local_date:date},domains:[]}}:kind==='food'?{kind:'food',content:{kind:'intake',title:title||raw,occurred_on:date||null,note:'',ingredients:[],outputs:[],items:[{kind:'external',description:title||raw,quantity:quantity?Number(quantity):null,unit:'食'}],recipe_id:null,recipe_revision:null,plan_id:null,nutrition:null}}:amount?{kind:'purchase',content:{title:title||'買い物',purchased_on:date||null,lines:[{name:title||'品目未確認',unit:'個',product_kind:'material',amount:Number(amount),quantity:quantity?Number(quantity):null,domains:[],stock_effect:'none'}]}}:shortTextCandidate(raw,date||null));
  return <section className="lp2-card lp2-stack"><h2>原文・記録を取り込む</h2><form className="lp2-stack" onSubmit={e=>{e.preventDefault();setProblem('');command.send('ingestion.receive',operation_key=>({operation_key,expected_revisions:[],connection_id:connection,external_id:file?.external_id??null,source_revision:file?.revision??null,raw_text:raw||title,observed_on:date||null,candidate:candidate()}),()=>{setRaw('');setTitle('');setFile(null);done();});}}><fieldset disabled={command.locked||fresh.busy||importing} className="lp2-stack">
    <Field id="capture-source" label="取得元"><select id="capture-source" required value={connection} onChange={e=>setConnection(e.target.value)}><option value="">選択してください</option>{connections.filter(c=>c.authorized).map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
    <Field id="capture-raw" label="原文・短文" hint="例：米 500円 1袋。解釈できない短文も原文として保存できます。"><textarea id="capture-raw" maxLength={200000} value={raw} onChange={e=>{setRaw(e.target.value);setFile(null);}}/></Field>
    <Field id="capture-file" label="JSON・決済CSV・ヘルスケアの書き出し"><input id="capture-file" type="file" accept=".json,.csv,.zip,.xml" onChange={e=>{const selected=e.target.files?.[0];if(!selected)return;
      // #200: a health export is read here in the browser only; no 200KB limit applies to the file itself.
      if(/\.(zip|xml)$/i.test(selected.name)){void fresh.run(async()=>{const source=await openHealthExport(selected,selected.name);return {source,name:selected.name,exported:await healthExportDate(source)};}).then(result=>{if(!result)return;if(!result.ok){setProblem(result.message);return;}setProblem('');setHealth(result.value);setPaypay(null);setBatch(null);setFile(null);setRaw('');});return;}
      void fresh.run(async()=>{if(selected.size>200000)throw new Error('200KB以内のファイルを選択してください。');const text=await selected.text();return {text,modified:selected.lastModified,...readImportFile(text,selected.name)};}).then(result=>{if(!result)return;if(!result.ok){setProblem(result.message);return;}setProblem('');const {text,rows,paypay:official,modified}=result.value;setHealth(null);if(official){setPaypay({file:official,modified});setBatch(null);setFile(null);setRaw('');}else if(rows.length===1){setPaypay(null);setRaw(text);setFile(rows[0]);setBatch(null);}else{setPaypay(null);setBatch(rows);setFile(null);setRaw('');}});}}/></Field><p className="lp2-hint">PayPayの取引履歴CSV（公式の形式のまま）、またはLP2の決済CSV（見出し：external_id,revision,amount,paid_on）。複数行（{maximumFileRows}件まで）は1行ずつ別の原文として取り込み、それぞれ購入の支出と口座を選んで関連付けます。同じ識別子・版の行を再度取り込んでも重複しません。iPhoneのヘルスケアの書き出し（zip、または中のexport.xml）は、この端末の中だけで読み、選んだデータ種と期間の分だけを取り込みます。</p>
    <Field id="capture-kind" label="記録の種類"><select id="capture-kind" value={kind} onChange={e=>{setKind(e.target.value);setFile(null);}}><option value="purchase">購入</option><option value="activity">活動</option><option value="food">外食・食事</option></select></Field>
    <Field id="capture-title" label="内容・品目"><input id="capture-title" value={title} onChange={e=>setTitle(e.target.value)}/></Field><Field id="capture-date" label="日付（不明なら空欄）"><input id="capture-date" type="date" value={date} onChange={e=>setDate(e.target.value)}/></Field>
    {kind==='purchase'&&<Field id="capture-amount" label="金額（円）"><input id="capture-amount" type="number" min={0} step={1} value={amount} onChange={e=>setAmount(e.target.value)}/></Field>}{kind==='activity'?<Field id="capture-minutes" label="活動時間（分・不明なら空欄）"><input id="capture-minutes" type="number" min={1} value={minutes} onChange={e=>setMinutes(e.target.value)}/></Field>:<Field id="capture-quantity" label="数量（不明なら空欄）"><input id="capture-quantity" type="number" min={0.000001} step="any" value={quantity} onChange={e=>setQuantity(e.target.value)}/></Field>}
    <button type="button" className="lp2-button" onClick={()=>{setRaw('合成レシート: 米 500円');setTitle('米');setAmount('500');setQuantity('1');setKind('purchase');setFile(null);}}>合成レシートを試す</button><button className="lp2-button lp2-button-primary" disabled={!!batch||!!paypay||!!health}>原文と候補を保存</button></fieldset></form>{paypay&&<PaypayImport key={`${paypay.modified}:${paypay.file.rows.length}:${paypay.file.rows[0].raw}`} paypay={paypay.file} modified={paypay.modified} connection={connection} importing={setImporting} done={()=>{setImporting(false);setPaypay(null);done();}} cancel={()=>{setImporting(false);setPaypay(null);}}/>}{health&&<HealthImport key={`${health.name}:${health.exported?.at??''}`} file={health} connection={connection} importing={setImporting} done={()=>{setImporting(false);setHealth(null);done();}} cancel={()=>{setImporting(false);setHealth(null);}}/>}{batch&&<BatchImport key={`${batch.length}:${batch[0].raw}`} rows={batch} connection={connection} date={date} done={()=>{setBatch(null);done();}} cancel={()=>setBatch(null)}/>}{problem&&<p role="alert">{problem}</p>}<CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="候補を保存しました。「確認待ち」で内容を確認してください。"/></section>;
}
type Target={id:string;name?:string;title?:string;amount?:number;purchase_id?:string|null;kind?:string};
function CandidateReview({item,done,close,closeLabel='閉じる',confirmClose=false,focusOnMountRef}:{item:IngestionItem;done():void;close():void;closeLabel?:string;confirmClose?:boolean;focusOnMountRef?:RefObject<boolean>}) {
  // #180: a payment with exactly one purchase of the same amount and day, nothing posted to it yet, opens with it chosen.
  const proposal=useLoad<{items:{id:string;title:string;amount:number}[]}>(item.candidate?.kind==='payment'&&!item.candidate.transaction_id&&item.state==='needs_review'?`/api/lp2/ingestion?match=${encodeURIComponent(item.id)}`:null);
  const proposed=proposal.current?.kind==='ok'&&proposal.current.data.items.length===1?proposal.current.data.items[0]:null;
  // base is what the review opened with: the received candidate, or it with the proposed purchase; edits replace it.
  const base=useMemo(()=>proposed&&item.candidate?.kind==='payment'&&!item.candidate.transaction_id?{...item.candidate,transaction_id:proposed.id}:item.candidate,[proposed,item.candidate]);
  const [edited,setEdited]=useState<IngestionCandidate|null>(null),candidate=edited??base;
  const [preview,setPreview]=useState<IngestionPreview|null>(null),[ack,setAck]=useState(false),[ackVersions,setAckVersions]=useState(false),[problem,setProblem]=useState('');
  const [manualTitle,setManualTitle]=useState(''),[manualAmount,setManualAmount]=useState('');
  const command=useCommand(),fresh=useFreshRead(),[action,setAction]=useState<'retry'|'reject'|null>(null);useUnsaved(command.locked||!!preview||JSON.stringify(candidate)!==JSON.stringify(base));
  const products=usePaged<ProductPage,ProductDto>('/api/lp2/products?limit=100&status=active',p=>({items:p.items,total:p.total,cursor:p.has_more?p.next_cursor:null}),keyOf);
  const targets=usePaged<IngestionPage<Target>,Target>('/api/lp2/ingestion-targets?kind=transactions&limit=30',pageShape,keyOf),accounts=usePaged<IngestionPage<Target>,Target>('/api/lp2/ingestion-targets?kind=accounts&limit=30',pageShape,keyOf);
  const listed=targets.items.filter(t=>t.kind==='expense'&&t.purchase_id);
  // The account a candidate already names (chosen per 取引方法 at import) is an option even when it is on a later page.
  const namedAccount=(candidate?.kind==='payment'||candidate?.kind==='refund')&&candidate.account_id&&!accounts.loading&&!accounts.items.some(a=>a.id===candidate.account_id)?candidate.account_id:null;
  const accountRead=useLoad<IngestionPage<Target>>(namedAccount?`/api/lp2/ingestion-targets?kind=accounts&id=${encodeURIComponent(namedAccount)}`:null);
  const accountReading=(candidate?.kind==='payment'||candidate?.kind==='refund')&&!!candidate.account_id&&(accounts.loading||!!namedAccount&&!accountRead.current);
  const accountOptions=[...(accountRead.current?.kind==='ok'?accountRead.current.data.items.filter(a=>!accounts.items.some(b=>b.id===a.id)):[]),...accounts.items].map(t=><option key={t.id} value={t.id}>{t.name}</option>);
  // The proposed purchase is an option even before the page of the list that holds it has been read.
  const purchaseOptions=[...(proposed&&!listed.some(t=>t.id===proposed.id)?[{id:proposed.id,title:proposed.title,amount:proposed.amount}]:[]),...listed].map(t=><option key={t.id} value={t.id}>{t.title??'購入'} · {t.amount}円</option>);
  const change=(next:IngestionCandidate)=>{setEdited(next);setPreview(null);setAck(false);setAckVersions(false);};
  const updateLine=(index:number,patch:{name?:string;amount?:number;quantity?:number|null})=>{if(candidate?.kind!=='purchase')return;const lines=[...candidate.content.lines];lines[index]={...lines[index],...patch};change({...candidate,content:{...candidate.content,lines}});};
  const prepare=async()=>{const result=await fresh.run(async()=>{const outcome=await postJson<IngestionPreview>('/api/lp2/ingestion',{source_item_id:item.id,...(candidate?{candidate}:{})});if(outcome.kind!=='ok')throw new ReadFailure(outcome,'候補の反映差分');return outcome.data;});if(!result)return;if(result.ok){setPreview(result.value);setProblem('');}else setProblem(result.message);};
  // #231 B09: the same status and priority badges as the queue and /capture, with what to do for an item to decide by hand.
  const model=fromIngestionItem(item,{preview});
  // #231 B05/B06: a review opened or redrawn by an action takes focus at its heading; the diff takes it when it is read (the
  // button that asked for it sits in the form that locks while the diff is shown); 入力に戻る returns it to that button.
  const heading=useRef<HTMLHeadingElement>(null),diffRegion=useRef<HTMLDivElement>(null),backToForm=useRef(false),diffButtonId=`review-diff-${item.id}`;
  useEffect(()=>{if(focusOnMountRef?.current){focusOnMountRef.current=false;heading.current?.focus();}},[focusOnMountRef]);
  useEffect(()=>{if(preview)diffRegion.current?.focus();else if(backToForm.current){backToForm.current=false;document.getElementById(diffButtonId)?.focus();}},[preview,diffButtonId]);
  return <section className="lp2-card lp2-stack" aria-label="取り込み内容の確認"><h2 ref={heading} tabIndex={-1}>取り込み内容の確認</h2><p className="lp2-headed" data-testid="review-detail-state" data-priority={model.priority}><CandidateBadges candidate={model}/></p>{!isSettled(model.status)&&model.priority!=='clear'&&model.priority!=='settled'&&<ReviewGuidance priority={model.priority} testId="review-detail-guidance"/>}<p>{item.connection_name} · {item.reason}</p><details><summary>保存した原文・版</summary><p>取得識別子 {item.external_id??'なし'} · 取得版 {item.source_revision??'なし'} · 解釈版 {item.interpretation_revision}</p><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.raw_text}</pre></details>
    <fieldset disabled={command.locked||fresh.busy||!!preview} className="lp2-stack">{candidate?.kind==='purchase'&&candidate.content.lines.map((line,index)=><div key={index} className="lp2-stack"><Field id={`candidate-product-${index}`} label={`品目 ${index+1} の商品対応`}><select id={`candidate-product-${index}`} value={line.product_id??''} onChange={e=>{const product=products.items.find(p=>p.id===e.target.value),lines=[...candidate.content.lines];const {product_id:_id,...rest}=line;void _id;lines[index]=product?{...line,product_id:product.id,name:product.name,unit:product.unit,product_kind:product.product_kind}:rest;change({...candidate,content:{...candidate.content,lines}});}}><option value="">新しい品目</option>{products.items.map(p=><option key={p.id} value={p.id}>{p.name}（{p.unit}）</option>)}</select></Field><Field id={`candidate-name-${index}`} label={`品目 ${index+1} の名前`}><input id={`candidate-name-${index}`} value={line.name} disabled={!!line.product_id} onChange={e=>updateLine(index,{name:e.target.value})}/></Field><Field id={`candidate-amount-${index}`} label={`品目 ${index+1} の金額（円）`}><input id={`candidate-amount-${index}`} type="number" min={0} value={line.amount} onChange={e=>updateLine(index,{amount:Number(e.target.value)})}/></Field><Field id={`candidate-quantity-${index}`} label={`品目 ${index+1} の数量（不明なら空欄）`}><input id={`candidate-quantity-${index}`} type="number" min={0.000001} step="any" value={line.quantity??''} onChange={e=>updateLine(index,{quantity:e.target.value?Number(e.target.value):null})}/></Field><p>{line.name} · {line.quantity??'数量不明'}{line.unit} · {line.amount}円 · {line.stock_effect==='none'?'在庫の変更なし':'指定した入庫'}</p></div>)}
    {candidate?.kind==='payment'&&<><p>{candidate.amount}円の支払（{candidate.paid_on??'日付不明'}）。新しい支出は作成しません。</p><LogDetails candidate={candidate}/><Field id="payment-transaction" label="購入の支出" hint={proposed&&candidate.transaction_id===proposed.id?'金額と日付が同じで、まだ支払を記録していない購入が1件あるため選んでいます。違う場合は選び直してください。':undefined}><select id="payment-transaction" data-proposal={proposal.current?'read':item.candidate?.kind==='payment'&&!item.candidate.transaction_id&&item.state==='needs_review'?'reading':'none'} value={candidate.transaction_id??''} onChange={e=>change({...candidate,transaction_id:e.target.value||null})}><option value="">購入を選択</option>{purchaseOptions}</select></Field><Field id="payment-account" label="支払口座"><select id="payment-account" data-account={accountReading?'reading':'read'} value={candidate.account_id??''} onChange={e=>change({...candidate,account_id:e.target.value||null})}><option value="">口座を選択</option>{accountOptions}</select></Field></>}
    {candidate?.kind==='refund'&&<><p>{candidate.amount}円の返金（{candidate.refunded_on??'日付不明'}）。返金された購入と、入金した口座を選びます。購入の支出から差し引き、新しい支出は作成せず、在庫は変わりません。</p><LogDetails candidate={candidate}/><Field id="refund-transaction" label="返金された購入の支出"><select id="refund-transaction" value={candidate.transaction_id??''} onChange={e=>change({...candidate,transaction_id:e.target.value||null})}><option value="">購入を選択</option>{purchaseOptions}</select></Field><Field id="refund-account" label="入金した口座"><select id="refund-account" data-account={accountReading?'reading':'read'} value={candidate.account_id??''} onChange={e=>change({...candidate,account_id:e.target.value||null})}><option value="">口座を選択</option>{accountOptions}</select></Field></>}
    {candidate?.kind==='activity'&&candidate.content.activity_kind==='generic'&&<CandidateExercise candidate={candidate} change={change}/>}
    {products.hasMore&&<button className="lp2-button" onClick={()=>void products.more()}>商品の続きを表示</button>}{(candidate?.kind==='payment'||candidate?.kind==='refund')&&<><button className="lp2-button" disabled={!targets.hasMore||targets.busy} onClick={()=>void targets.more()}>購入の続きを表示</button><button className="lp2-button" disabled={!accounts.hasMore||accounts.busy} onClick={()=>void accounts.more()}>口座の続きを表示</button></>}
</fieldset>
    {/* Outside the form's fieldset, so reading the diff never disables (and unfocuses) the button that asked for it. */}
    <div className="lp2-actions"><Button id={diffButtonId} aria-disabled={!candidate||item.state==='applied'||!!preview||command.locked||undefined} loading={fresh.busy} onClick={()=>void prepare()}>反映する差分を確認</Button></div>
    {preview&&<div className="lp2-stack" role="region" aria-label="反映する差分" ref={diffRegion} tabIndex={-1}><h3>反映する差分</h3><ul>{preview.effects.map((effect,i)=><li key={i}>{effect}</li>)}</ul>{preview.similar.length>0&&<><h3>既処理・似た記録</h3>{preview.similar.map((s,i)=><p key={`${s.id}-${i}`}><Link href={s.href}>{s.title||'過去の記録'} {s.amount&&`${s.amount}円`}</Link></p>)}<label><input type="checkbox" checked={ack} disabled={command.locked} onChange={e=>setAck(e.target.checked)}/> 既処理と比べ、別の出来事として追加します</label></>}{preview.version_selection_required&&preview.latest_version_id===item.id&&<label><input type="checkbox" checked={ackVersions} disabled={command.locked} onChange={e=>setAckVersions(e.target.checked)}/> 比較したこの候補を採用し、他の未反映の版を中止します</label>}{preview.conflict&&<p role="alert">過去の反映または不足情報との衝突があります。正本は変更せず、確認待ちに残します。</p>}{preview.versions.length>0&&<VersionReview preview={preview} item={item} done={()=>{setPreview(null);done();}}/>}<Button variant="primary" aria-disabled={preview.conflict||!!preview.similar.length&&!ack||preview.version_selection_required&&!ackVersions||undefined} loading={command.locked} onClick={()=>command.send('ingestion.apply',operation_key=>({operation_key,source_item_id:item.id,candidate,expected_revisions:preview.refs,preview_digest:preview.digest,acknowledge_similar:ack,acknowledge_versions:ackVersions}),()=>{setPreview(null);done();})}>確認した内容で反映</Button><Button aria-disabled={command.locked||undefined} onClick={()=>{backToForm.current=true;setPreview(null);setAckVersions(false);}}>入力に戻る</Button></div>}
    {erasedItem(item)&&<p className="lp2-notice" data-testid="ingestion-erased">この取得には原文も候補も残っていません（完全消去・伏字のため）。再処理はできません。反映した記録と、再取込を見分ける情報は残っています。</p>}
    {!candidate&&!erasedItem(item)&&<div className="lp2-stack"><Field id="review-manual-title" label="購入した品目"><input id="review-manual-title" value={manualTitle} onChange={e=>setManualTitle(e.target.value)}/></Field><Field id="review-manual-amount" label="確認した金額（円）"><input id="review-manual-amount" type="number" min={0} value={manualAmount} onChange={e=>setManualAmount(e.target.value)}/></Field><button className="lp2-button" disabled={!manualTitle||!manualAmount} onClick={()=>change({kind:'purchase',content:{title:manualTitle,purchased_on:item.observed_on,lines:[{name:manualTitle,unit:'個',product_kind:'material',quantity:null,amount:Number(manualAmount),domains:[],stock_effect:'none'}]}})}>購入候補を入力</button></div>}
    {item.rule_application&&<p data-testid="ingestion-rule-evidence">限定規則（版 {item.rule_application.rule_revision}）で確認なしに反映: 金額上限 {item.rule_application.max_amount}円・数量上限 {item.rule_application.max_quantity}・期間 {item.rule_application.valid_from}〜{item.rule_application.valid_to}・対象品目 {item.rule_application.product_ids.length}件</p>}
    {item.links.length>0&&<div><h3>照合した既存の記録</h3>{item.links.map(l=><p key={l.id}>{l.href?<Link href={l.href}>{effectNames[l.type]??'関連記録'}</Link>:effectNames[l.type]??'関連記録'}（照合時 版{l.linked_revision}・現在 版{l.revision}）</p>)}</div>}
    {item.link_decisions.length>0&&<LinkDecisionHistory item={item}/>} {item.state==='reconciled'&&<UnlinkReviewed item={item} done={done}/>}
    {item.effects.length>0&&<div><h3>反映した記録</h3>{item.effects.map(e=><p key={e.id}>{e.href?<Link href={e.href}>{e.type==='transaction'&&item.candidate?.kind==='refund'?'返金':effectNames[e.type]??"関連記録"}（反映時の版 {e.applied_revision}・現在 {e.revision}）</Link>:<span>{effectNames[e.type]??"関連記録"} · {e.status==="active"?"有効":"取消済み"}</span>}</p>)}</div>}{item.state==='applied'&&<CancelApplied item={item} done={done}/>}<RedactRaw item={item} done={done}/><EraseSource item={item} done={done}/>
    <div className="lp2-actions">{!erasedItem(item)&&<Button aria-disabled={item.state==='applied'||item.state==='reconciled'||undefined} loading={command.locked&&action==='retry'} onClick={()=>{if(command.locked)return;setAction('retry');command.send('ingestion.retry',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:[item.ref],...(candidate?{candidate}:{})}),done);}}>候補を訂正・再処理</Button>}<Button aria-disabled={item.state==='applied'||item.state==='reconciled'||undefined} loading={command.locked&&action==='reject'} onClick={()=>{if(command.locked)return;setAction('reject');command.send('ingestion.reject',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:[item.ref]}),done);}}>候補の反映を中止</Button><Button aria-disabled={command.locked||undefined} onClick={()=>{if(!confirmClose||confirmDiscard(!!preview||JSON.stringify(candidate)!==JSON.stringify(base)))close();}}>{closeLabel}</Button></div>{problem&&<p role="alert">{problem}</p>}<CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="保存しました。原文と反映先を履歴から確認できます。"/>
    {candidate?.kind==='purchase'&&item.state==='applied'&&<RuleForm item={item} done={done}/>}
  </section>;
}
/** #180: a payment log's own words, stored on the account posting as given; お店 is explained, never replaced. */
function LogDetails({candidate}:{candidate:Extract<IngestionCandidate,{kind:'payment'|'refund'}>}) {
  if(!candidate.counterparty&&!candidate.description&&!candidate.method) return null;
  return <div className="lp2-stack" data-testid="log-details"><p>{[candidate.counterparty&&`取引先 ${candidate.counterparty}`,candidate.description&&`取引内容 ${candidate.description}`,candidate.method&&`取引方法 ${candidate.method}`].filter(Boolean).join(' · ')}</p>{candidate.counterparty==='お店'&&<p className="lp2-hint">PayPayカード（プラスチックのカード）で払った取引は、取引先が「お店」になります。店名はPayPayの取引履歴の画面で確かめてください。</p>}</div>;
}
/** #161: an observed Activity confirmed as an exercise actual in the same apply, from a pending plan, a menu or one item. */
function CandidateExercise({candidate,change}:{candidate:Extract<IngestionCandidate,{kind:'activity'}>;change(next:IngestionCandidate):void}) {
  const {state}=useView(),[open,setOpen]=useState(false),time=candidate.content.time;
  const day=time.kind==='interval'?splitZoned(time.start).date:time.local_date,zone=time.kind==='interval'?time.timezone:state.tz;
  const {exercise,...plain}=candidate;
  if(exercise) return <div className="lp2-stack" data-testid="candidate-exercise"><p>運動の実績としても記録します（{exercise.plan?'予定の種目':exercise.menu_ref?'メニューの種目':`種目: ${exercise.items?.map(i=>i.name).join('、')}`}）。</p><button type="button" className="lp2-button" onClick={()=>change(plain)}>運動の実績にしない</button></div>;
  return open?<AttachExerciseForm id="candidate-exercise" date={day} tz={zone} locked={false} submitLabel="この内容で運動の実績にする" onSubmit={detail=>{setOpen(false);change({...candidate,exercise:detail});}} onCancel={()=>setOpen(false)}/>
    :<button type="button" className="lp2-button" onClick={()=>setOpen(true)}>運動の実績としても記録する</button>;
}
/** Raw text and every candidate gone: what full erasure leaves (a never-interpreted, redacted item looks the same). */
const erasedItem=(item:IngestionItem)=>item.raw_text===''&&item.candidate===null;
/**
 * Full erasure (DATA-05) with what is kept and why: the identity used to recognize a re-import, for as long as the item
 * exists, and its limits. Confirmed facts are cancelled separately ("反映した事実の取消").
 */
function EraseSource({item,done}:{item:IngestionItem;done():void}) {
  const [confirm,setConfirm]=useState(false),command=useCommand();useUnsaved(confirm||command.locked);
  return <section className="lp2-stack" aria-label="完全消去と再取込の判定" data-testid="ingestion-retention">
    <details><summary>再取込を見分けるために残す情報</summary>
      <p>同じ取得をもう一度取り込んだときに既処理と分かるよう、取得元・取得識別子・取得版・原文の内容から作ったハッシュ（原文そのものではありません）を、この取得を残している間保持します。ハッシュは出力ファイルにも含まれ、短く推測しやすい原文なら推測した文と照合できるため、出力ファイルは原文と同じように扱ってください。LP2には取得を削除する操作がないため、記録を残す限り保持します。</p>
      <p>完全消去の後も、同じ識別子・版・内容の取得は既処理として示し、二重に取り込みません。識別子のない取得は内容のハッシュで「同じ内容の取得があります」と知らせるだけで、別の出来事として反映することもできます。内容が少しでも違えば知らせません。完全消去より前に出力したバックアップから復元すると、消去した原文と候補が戻ります。</p>
    </details>
    {!erasedItem(item)&&<button type="button" className="lp2-button" disabled={command.locked} onClick={()=>setConfirm(true)}>原文と候補を完全消去</button>}
    {confirm&&<><p>原文と、解釈したすべての候補を消去します。反映した記録は消えません（取り消すには「反映した事実の取消」を使います）。確認待ちの場合は中止になります。消去した内容は戻せません。</p>
      <button type="button" className="lp2-button" disabled={command.locked} onClick={()=>command.send('ingestion.erase',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:[item.ref]}),()=>{setConfirm(false);done();})}>完全消去する</button>
      <button type="button" className="lp2-button" disabled={command.locked} onClick={()=>setConfirm(false)}>消去をやめる</button></>}
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/>
  </section>;
}
function RedactRaw({item,done}:{item:IngestionItem;done():void}) {
  const [confirm,setConfirm]=useState(false),command=useCommand();useUnsaved(confirm||command.locked);
  return <div className="lp2-stack">{item.raw_text&&<button className="lp2-button" disabled={command.locked} onClick={()=>setConfirm(true)}>保存した原文を削除</button>}{confirm&&<><p>原文を空にします。取得識別子・解釈・反映履歴と確定した事実は残ります。この原文は戻せません。</p><button className="lp2-button" disabled={command.locked} onClick={()=>command.send('ingestion.raw.redact',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:[item.ref]}),()=>{setConfirm(false);done();})}>事実を残して原文を削除する</button><button className="lp2-button" disabled={command.locked} onClick={()=>setConfirm(false)}>削除をやめる</button></>}<CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/></div>;
}
function CancelApplied({item,done}:{item:IngestionItem;done():void}) {
  const fresh=useFreshRead(),command=useCommand(),[preview,setPreview]=useState<IngestionCancelPreview|null>(null),[problem,setProblem]=useState('');
  useUnsaved(!!preview||command.locked);
  return <div className="lp2-stack"><button className="lp2-button" disabled={fresh.busy||command.locked} onClick={()=>void fresh.run(read=>read<IngestionCancelPreview>(`/api/lp2/ingestion-cancel-preview?id=${item.id}`,'反映した事実の取消')).then(result=>{if(!result)return;if(result.ok){setPreview(result.value);setProblem('');}else setProblem(result.message);})}>反映した事実の取消を確認</button>{preview&&<><p>{preview.effects.join(' ')}</p>
    {preview.food&&<section aria-label="食事の取消と在庫への影響" className="lp2-stack"><h3>食事の取消と在庫への影響</h3>{preview.food.impacts.map(p=><p key={p.product_id}>{p.name}: 現在量 {p.before.current.quantity??'不明'} → {p.after.current.quantity??'不明'} {p.unit}／記録した増減 {p.before.recorded.known_delta} → {p.after.recorded.known_delta}</p>)}
      {preview.food.blocking?<><p role="alert">{preview.food.blocking.message}</p>{preview.food.blocking.records.map(r=><Link key={r.id} href={`/domains/food?entry=${r.id}&return=${encodeURIComponent(`/records/review?source=${item.id}`)}`}>{r.title}を確認する</Link>)}</>:preview.food.consequences.dependent_ids.length>0&&<p>関連する食事 {preview.food.consequences.dependent_ids.length}件への影響も確認しました。記録はそのまま残ります。</p>}
    </section>}
    <button className="lp2-button" disabled={command.locked||!!preview.food?.blocking} onClick={()=>command.send('ingestion.cancel',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:preview.refs,preview_digest:preview.digest}),()=>{setPreview(null);done();})}>原文を残して事実を取り消す</button></>}{problem&&<p role="alert">{problem}</p>}<CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/></div>;
}
function UnlinkReviewed({item,done}:{item:IngestionItem;done():void}) {
  const [confirm,setConfirm]=useState(false),command=useCommand();useUnsaved(confirm||command.locked);
  return <section className="lp2-stack" aria-label="照合の解除"><button type="button" className="lp2-button" disabled={command.locked} onClick={()=>setConfirm(true)}>既存の記録との照合を解除する</button>{confirm&&<><p>照合だけを解除して確認待ちに戻します。確定した事実と、比較した記録の版はそのまま残ります。</p><button type="button" className="lp2-button" disabled={command.locked} onClick={()=>command.send('ingestion.unlink',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:[item.ref]}),done)}>事実を残して照合を解除</button><button type="button" className="lp2-button" disabled={command.locked} onClick={()=>setConfirm(false)}>解除をやめる</button></>}<CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/></section>;
}
function LinkDecisionHistory({item}:{item:IngestionItem}) {
  return <details><summary>照合・解除の履歴</summary>{item.link_decisions.map(d=><div key={d.decision_revision}><p>取得項目の版 {d.decision_revision}: {d.action==='link'?'既存の記録と照合':'照合を解除'}</p>{item.link_history.filter(l=>l.decision_revision===d.decision_revision).map(l=><p key={l.id}>{l.href?<Link href={l.href}>{effectNames[l.type]??'関連記録'}</Link>:effectNames[l.type]??'関連記録'}（比較した版 {l.linked_revision}）</p>)}</div>)}</details>;
}
/**
 * Several file rows, received one by one as separate source items after one explicit start. Each row keeps its own
 * identity, so a resend or a re-import replays instead of duplicating; an unknown or refused row stops the sequence there.
 */
function BatchImport({rows,connection,date,done,cancel}:{rows:FileRow[];connection:string;date:string;done():void;cancel():void}) {
  const [index,setIndex]=useState(0),[running,setRunning]=useState(false),[duplicates,setDuplicates]=useState(0);
  useUnsaved(index<rows.length);
  const finished=index>=rows.length;
  return <section className="lp2-notice lp2-stack" aria-label="ファイルの複数行の取り込み" data-testid="ingestion-batch"><h3>ファイルの{rows.length}件を取り込みます</h3>
    <p>{rows.slice(0,5).map(r=>summary(r.candidate)).join(' / ')}{rows.length>5?` ほか${rows.length-5}件`:''}</p>
    <p role="status">{finished?`${rows.length}件を取り込みました（うち既に取り込み済み ${duplicates}件）。「確認待ち」でそれぞれ確認してください。`:`${index}/${rows.length}件を取り込み済み`}</p>
    {!connection&&<p role="alert">取り込む取得元を選んでください。</p>}
    {running&&!finished&&<RowSender key={index} row={rows[index]} connection={connection} date={date} onDone={duplicate=>{if(duplicate)setDuplicates(n=>n+1);setIndex(i=>i+1);}} onStop={()=>setRunning(false)}/>}
    <div className="lp2-actions">{!running&&!finished&&<button type="button" className="lp2-button lp2-primary" disabled={!connection} onClick={()=>setRunning(true)}>{index?`残り${rows.length-index}件を続けて取り込む`:`${rows.length}件を順に取り込む`}</button>}{finished?<button type="button" className="lp2-button" onClick={done}>一覧を更新する</button>:!running&&<button type="button" className="lp2-button lp2-quiet" onClick={cancel}>取り込みをやめる</button>}</div>
  </section>;
}
/**
 * #180: an official PayPay CSV. Shows what the file covers and leaves out, takes one account per 取引方法, receives every
 * row as its own source item, then confirms its payments and refunds here one by one (the same review, without leaving
 * the page). Rows that are neither stay waiting with no candidate; nothing is applied without its own confirmation.
 */
function PaypayImport({paypay,modified,connection:selected,importing,done,cancel}:{paypay:PaypayFile;modified:number;connection:string;importing(locked:boolean):void;done():void;cancel():void}) {
  const accounts=usePaged<IngestionPage<Target>,Target>('/api/lp2/ingestion-targets?kind=accounts&limit=30',pageShape,keyOf);
  // The source the import started with: every row goes there, even if the form's choice could change meanwhile.
  const [started,setStarted]=useState<string|null>(null),connection=started??selected;
  // #180: granted points are left out unless asked for; they are not money in an LP2 account.
  const [includePoints,setIncludePoints]=useState(false);
  const [chosen,setChosen]=useState<Record<string,string>>({}),[index,setIndex]=useState(0),[running,setRunning]=useState(false),[received,setReceived]=useState<{id:string;duplicate:boolean}[]>([]),[reviewed,setReviewed]=useState(0);
  const rows=useMemo(()=>paypay.rows.filter(r=>includePoints||!r.points).map(r=>r.candidate&&r.method&&chosen[r.method]?{...r,candidate:{...r.candidate,account_id:chosen[r.method]}}:r),[paypay,chosen,includePoints]);
  const finished=index>=rows.length;
  // Payments and refunds received now (a replayed row was already received before), in file order.
  const queue=finished?received.flatMap((r,i)=>!r.duplicate&&rows[i].candidate?[r.id]:[]):[];
  const current=queue[reviewed]??null,named=paypay.named;
  // The panel alone says whether leaving loses anything: rows not yet received, or a payment or refund not yet reviewed.
  useUnsaved(!finished||!!current);
  const onDone=useCallback((duplicate:boolean,id:string)=>{setReceived(list=>[...list,{id,duplicate}]);setIndex(i=>i+1);},[]);
  return <section className="lp2-notice lp2-stack" aria-label="PayPayの取引履歴の取り込み" data-testid="paypay-import"><h3>PayPayの取引履歴（{paypay.rows.length}件）</h3>
    <dl className="lp2-stack">
      {named&&<div><dt>ファイル名の期間</dt><dd>{named.from}〜{named.to}</dd></div>}
      <div><dt>取引日の範囲</dt><dd data-testid="paypay-observed">{paypay.observed.from}〜{paypay.observed.to}</dd></div>
      <div><dt>ファイルの更新日時</dt><dd>{new Date(modified).toLocaleString('ja-JP')}（この端末に保存された時刻。PayPayが履歴を作った時点はCSVに含まれません）</dd></div>
      <div><dt>内訳</dt><dd data-testid="paypay-counts">支払い {paypay.counts.payment}件・返金 {paypay.counts.refund}件・確認待ちに残す {paypay.counts.waiting}件{paypay.counts.points?`・ポイントの獲得 ${paypay.counts.points}件`:''}</dd></div>
    </dl>
    <p className="lp2-hint">PayPayに書き出しを申請した時点の履歴です。処理中・失敗・期限切れ・取消の取引と、給与受取の自動送金は含まれません。このファイルにない取引を、既存の記録から消すことはありません。支払い・返金以外の取引（チャージ・受け取り・ポイントなど）と海外での利用は、支出や収入にせず確認待ちに残します。</p>
    {paypay.methods.length>0&&<fieldset disabled={running||index>0} className="lp2-stack"><legend>取引方法ごとの口座（選ばなければ確認のときに選びます）</legend>{paypay.methods.map((method,i)=><Field key={method} id={`paypay-account-${i}`} label={`「${method}」の口座`}><select id={`paypay-account-${i}`} value={chosen[method]??''} onChange={e=>setChosen(c=>({...c,[method]:e.target.value}))}><option value="">確認のときに選ぶ</option>{accounts.items.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>)}{accounts.hasMore&&<button type="button" className="lp2-button" disabled={accounts.busy} onClick={()=>void accounts.more()}>口座の続きを表示</button>}</fieldset>}
    {paypay.counts.points>0&&<div className="lp2-stack"><p className="lp2-hint" data-testid="paypay-points">{includePoints?`ポイントの獲得 ${paypay.counts.points}件も、候補なしで確認待ちに取り込みます。`:`ポイントの獲得 ${paypay.counts.points}件は取り込みません。ポイントは口座の記録に入らないためです。`}</p><label><input type="checkbox" checked={includePoints} disabled={started!==null} onChange={e=>setIncludePoints(e.target.checked)}/> ポイントの獲得の行も確認待ちに取り込む</label></div>}
    {!connection&&<p role="alert">取り込む取得元を選んでください。</p>}
    {running&&!finished&&<RowSender key={index} row={rows[index]} connection={connection} date="" onDone={onDone} onStop={()=>setRunning(false)}/>}
    <p role="status" data-testid="paypay-progress">{finished?`${rows.length}件を取り込みました（うち既に取り込み済み ${received.filter(r=>r.duplicate).length}件）。`:`${index}/${rows.length}件を取り込み済み`}</p>
    {!finished&&<div className="lp2-actions">{!running&&<button type="button" className="lp2-button lp2-primary" disabled={!connection} onClick={()=>{setStarted(connection);importing(true);setRunning(true);}}>{index?`残り${rows.length-index}件を続けて取り込む`:`${rows.length}件を取り込む`}</button>}{!running&&index===0&&<button type="button" className="lp2-button lp2-quiet" onClick={cancel}>取り込みをやめる</button>}</div>}
    {current&&<><p>支払い・返金の確認 {reviewed+1}/{queue.length}</p><InlineReview key={current} id={current} next={()=>setReviewed(n=>n+1)}/></>}
    {finished&&!current&&<><p data-testid="paypay-review-done">{queue.length?`支払い・返金 ${queue.length}件の確認を終えました。`:'新しく確認する支払い・返金はありません。'}{rows.length-queue.length-received.filter(r=>r.duplicate).length>0?`確認待ちに残した ${rows.length-queue.length-received.filter(r=>r.duplicate).length}件は「確認待ち」で扱えます。`:''}</p><button type="button" className="lp2-button" onClick={done}>一覧を更新する</button></>}
  </section>;
}
type HealthFile={source:HealthSource;name:string;exported:{at:string;ms:number}|null};
type CoveredPeriod={id:string;data_type:string;to_date:string;state:string;source_label:string|null};
/**
 * #200: an Apple Health export, read in this browser only. The owner picks the data types, the period (by default from the
 * day after the last import, or the last 31 days the first time) and the timezone, then one source for steps. Only those
 * rows are received, each with the samples it came from; what was read is recorded as coverage, an empty period included.
 * Candidates with nothing to compare are applied together after one check; the rest are reviewed here one by one.
 */
function HealthImport({file,connection:selected,importing,done,cancel}:{file:HealthFile;connection:string;importing(locked:boolean):void;done():void;cancel():void}) {
  const {state,now}=useView(),[started,setStarted]=useState<string|null>(null),connection=started??selected;
  const periods=useLoad<IngestionPage<CoveredPeriod>>(connection?`/api/lp2/ingestion?kind=periods&connection_id=${encodeURIComponent(connection)}`:null);
  const loaded=periods.current,covered=useMemo(()=>loaded?.kind==='ok'?loaded.data.items:[],[loaded]);
  const [types,setTypes]=useState<HealthDataType[]>([...healthDataTypes]),[zone,setZone]=useState(state.tz),[range,setRange]=useState<{from:string;to:string}|null>(null);
  const exportDay=useMemo(()=>{try{return file.exported?localDateAt(Math.floor(file.exported.ms/minuteMs),zone):null;}catch{return null;}},[file.exported,zone]);
  // Each type continues a day before its last covered day (two when that day was read before it ended): single samples are
  // dated in their own zone, which can be up to 26 hours from the chosen one. Re-read rows replay without adding records.
  // A type never imported starts 31 days before the end.
  const defaults=useMemo(()=>{const to=exportDay??(()=>{try{return todayIn(zone,now);}catch{return todayIn(state.tz,now);}})(),starts=types.map(t=>{const last=covered.find(p=>p.data_type===t);return last?addDays(last.to_date,last.state==='partial'?-2:-1):addDays(to,-30);}).sort();const from=starts[0]??addDays(to,-30);return {from:from>to?to:from,to};},[covered,exportDay,now,state.tz,types,zone]);
  const period=range??defaults;
  const [scan,setScan]=useState<HealthScan|null>(null),[reading,setReading]=useState(false),[progress,setProgress]=useState(0),[problem,setProblem]=useState('');
  const [stepChoice,setStepChoice]=useState<string|null>(null);
  const remembered=covered.find(p=>p.data_type==='step_count')?.source_label??null,sources=useMemo(()=>{try{return scan?healthStepSources(scan):[];}catch{return [];}},[scan]);
  const stepSource=stepChoice??(sources.some(s=>s.source===remembered)?remembered:sources.length===1?sources[0].source:null);
  const result=useMemo(()=>{if(!scan)return null;try{return {ok:true as const,value:healthRows(scan,stepSource)};}catch(e){return {ok:false as const,message:e instanceof HealthExportError?e.message:'書き出しを読めませんでした。'};}},[scan,stepSource]);
  const rows=useMemo(()=>result?.ok?result.value.rows.map(r=>({external_id:r.external_id,revision:null,raw:r.raw,observed_on:r.observed_on,candidate:r.candidate,note:r.note})):[],[result]);
  const [index,setIndex]=useState(0),[running,setRunning]=useState(false),[received,setReceived]=useState<{id:string;duplicate:boolean;state?:string}[]>([]),[coverageSaved,setCoverageSaved]=useState(false);
  const finished=started!==null&&index>=rows.length;
  const reset=()=>{setScan(null);setStepChoice(null);setProblem('');};
  const read=async()=>{setReading(true);setProblem('');setProgress(0);try{setScan(await scanHealthExport(file.source,{types,from:period.from,to:period.to,timezone:zone},setProgress));}catch(e){setProblem(e instanceof HealthExportError?e.message:'書き出しを読めませんでした。タイムゾーンと期間を確かめてください。');}finally{setReading(false);}};
  const onDone=useCallback((duplicate:boolean,id:string,itemState?:string)=>{setReceived(list=>[...list,{id,duplicate,state:itemState}]);setIndex(i=>i+1);},[]);
  // Candidates received now and waiting: the rest were replays, or a changed version that replaced its untouched facts.
  const waiting=finished?received.flatMap((r,i)=>!r.duplicate&&r.state==='needs_review'&&rows[i].candidate?[r.id]:[]):[];
  const replaced=received.filter(r=>!r.duplicate&&r.state==='applied').length;
  useUnsaved(started!==null&&(!finished||!coverageSaved));
  const tooMany=rows.length>maximumHealthRows;
  return <section className="lp2-notice lp2-stack" aria-label="ヘルスケアの書き出しの取り込み" data-testid="health-import"><h3>ヘルスケアの書き出し（{file.name}）</h3>
    <p className="lp2-hint">ファイルはこの端末の中だけで読み、選んだデータ種と期間の分だけを取り込みます。書き出しにない期間を、記録がなかったとはみなしません。{file.exported?`書き出した日時：${file.exported.at}（その日の歩数・睡眠は途中の値のことがあり、次の書き出しで値が変われば自動で更新します）。`:'書き出した日時がファイルにありません。'}</p>
    <fieldset disabled={reading||started!==null} className="lp2-stack"><legend>取り込む範囲</legend>
      <div className="lp2-actions">{healthDataTypes.map(t=><label key={t}><input type="checkbox" checked={types.includes(t)} onChange={e=>{reset();setTypes(list=>e.target.checked?healthDataTypes.filter(x=>x===t||list.includes(x)):list.filter(x=>x!==t));}}/> {healthDataLabels[t]}</label>)}</div>
      <Field id="health-from" label="開始日" hint={range?undefined:'前回取り込んだ最後の日の前日から（取り込み済みの分は重複しません。初めてのデータ種は終了日の30日前から）'}><input id="health-from" type="date" value={period.from} onChange={e=>{reset();setRange({...period,from:e.target.value});}}/></Field>
      <Field id="health-to" label="終了日"><input id="health-to" type="date" value={period.to} onChange={e=>{reset();setRange({...period,to:e.target.value});}}/></Field>
      <Field id="health-zone" label="タイムゾーン" hint="日付の区切りに使います。時差が合わないサンプルは候補にせず確認待ちに残します。"><input id="health-zone" value={zone} onChange={e=>{reset();setZone(e.target.value);}}/></Field>
      {!scan&&<button type="button" className="lp2-button" disabled={!types.length||period.from>period.to} onClick={()=>void read()}>この範囲を読み込む</button>}
    </fieldset>
    {reading&&<p role="status">読み込み中…（{progress}件のサンプルを確認）</p>}
    {scan&&result?.ok&&<>
      <dl className="lp2-stack" data-testid="health-counts">{scan.options.types.map(t=>{const c=result.value.counts[t];return <div key={t}><dt>{healthDataLabels[t]}</dt><dd>{t==='step_count'&&!stepSource?`サンプル ${c.samples}件（作成元を選んでください）`:c.samples?`サンプル ${c.samples}件 → 候補 ${c.candidates}件${c.waiting?`・確認待ちに残す ${c.waiting}件`:''}`:'この期間のサンプルはありません（記録なしとして取得範囲に残します）'}</dd></div>;})}</dl>
      {sources.length>0&&<Field id="health-step-source" label="歩数に使う作成元" hint="iPhoneとApple Watchの歩数は重なるため、作成元をまたいで足しません。選んだ作成元は次回の既定になります。"><select id="health-step-source" disabled={started!==null} value={stepSource??''} onChange={e=>setStepChoice(e.target.value||null)}><option value="">選んでください</option>{sources.map(s=><option key={s.source} value={s.source}>{s.source}（{s.days}日・合計{s.total}歩）</option>)}</select></Field>}
      {tooMany&&<p role="alert">候補が{rows.length}件あり、1回に取り込める{maximumHealthRows}件を超えます。期間を狭めてください。</p>}
      {!connection&&<p role="alert">取り込む取得元を選んでください。</p>}
      {started===null&&<div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" disabled={!connection||tooMany||types.includes('step_count')&&sources.length>0&&!stepSource} onClick={()=>{setStarted(connection);importing(true);setRunning(true);}}>{rows.length}件を取り込む</button><button type="button" className="lp2-button lp2-quiet" onClick={cancel}>取り込みをやめる</button></div>}
    </>}
    {result&&!result.ok&&<p role="alert">{result.message}</p>}{problem&&<p role="alert">{problem}</p>}
    {running&&!finished&&<RowSender key={index} row={rows[index]} connection={connection} date="" onDone={onDone} onStop={()=>setRunning(false)}/>}
    {started!==null&&<p role="status" data-testid="health-progress">{finished?`${rows.length}件を取り込みました（うち既に取り込み済み ${received.filter(r=>r.duplicate).length}件${replaced?`・書き出し直しの新しい値で更新 ${replaced}件`:''}）。`:`${index}/${rows.length}件を取り込み済み`}</p>}
    {!running&&started!==null&&!finished&&<button type="button" className="lp2-button lp2-primary" onClick={()=>setRunning(true)}>残り{rows.length-index}件を続けて取り込む</button>}
    {finished&&!coverageSaved&&result?.ok&&<CoverageSender connection={connection} periods={result.value.coverage} onDone={()=>setCoverageSaved(true)}/>}
    {finished&&coverageSaved&&<HealthBatchReview ids={waiting} done={done}/>}
  </section>;
}
/** Records what the import covered, once, after every row was received. */
function CoverageSender({connection,periods,onDone}:{connection:string;periods:ReturnType<typeof healthRows>["coverage"];onDone():void}) {
  const command=useCommand(),sent=useRef(false);
  useEffect(()=>{if(sent.current)return;sent.current=true;void command.send('ingestion.coverage.record',operation_key=>({operation_key,expected_revisions:[],connection_id:connection,periods}),onDone);},[command,connection,periods,onDone]);
  return <div><p>取得範囲を記録しています…</p><CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/></div>;
}
/**
 * #200: the received candidates split by their previews. Those with no similar record, no other version and nothing missing
 * are listed and applied together with one confirmation (in parts of 100); the others are reviewed one by one.
 */
function HealthBatchReview({ids,done}:{ids:string[];done():void}) {
  const [previews,setPreviews]=useState<IngestionPreview[]|null>(null),[failed,setFailed]=useState(false),[part,setPart]=useState(0),[reviewed,setReviewed]=useState(0),[round,setRound]=useState(0),command=useCommand();
  useEffect(()=>{let live=true;void (async()=>{const list:IngestionPreview[]=[];for(const id of ids){const outcome=await postJson<IngestionPreview>('/api/lp2/ingestion',{source_item_id:id});if(!live)return;if(outcome.kind!=='ok'){setFailed(true);return;}if(outcome.data.item.state==='needs_review')list.push(outcome.data);}setPreviews(list);setPart(0);})();return ()=>{live=false;};},[ids,round]);
  const ready=useMemo(()=>{const clear=previews?.filter(p=>!p.conflict&&!p.similar.length&&!p.version_selection_required)??[],seen=new Map<string,number>();
    for(const p of clear) for(const k of similarityKeys(p.candidate)) seen.set(k,(seen.get(k)??0)+1);
    const spans=clear.flatMap(p=>p.candidate.kind==='activity'&&p.candidate.content.time.kind==='interval'?[{id:p.item.id,start:Date.parse(p.candidate.content.time.start),end:Date.parse(p.candidate.content.time.end)}]:[]);
    const overlapping=new Set(spans.flatMap(a=>spans.some(b=>b.id!==a.id&&a.start<b.end&&b.start<a.end)?[a.id]:[]));
    return clear.filter(p=>!overlapping.has(p.item.id)&&similarityKeys(p.candidate).every(k=>seen.get(k)===1));},[previews]);
  const check=useMemo(()=>previews?.filter(p=>!ready.includes(p)).map(p=>p.item.id)??[],[previews,ready]);
  const parts=Math.ceil(ready.length/100),applied=part>=parts,current=applied?check[reviewed]??null:null;
  useUnsaved(!applied||!!current);
  if(failed) return <p role="alert">候補の差分を読み込めませんでした。「確認待ち」でそれぞれ確認できます。<button type="button" className="lp2-button" onClick={done}>一覧を更新する</button></p>;
  if(!previews) return <p role="status">候補の差分を確認しています…（{ids.length}件）</p>;
  const chunk=ready.slice(part*100,part*100+100);
  return <div className="lp2-stack" data-testid="health-batch">
    {!applied&&<><h4>まとめて反映する候補（{ready.length}件{parts>1?`、${part+1}/${parts}回目`:''}）</h4><p className="lp2-hint">似た記録・訂正版・不足のない候補です。内容を確かめてから反映してください。</p>
      <ul>{chunk.map(p=><li key={p.item.id}>{summary(p.candidate)}</li>)}</ul>
      <button type="button" className="lp2-button lp2-primary" disabled={command.locked} onClick={()=>{command.reset();void command.send('ingestion.apply_batch',operation_key=>({operation_key,expected_revisions:[],items:chunk.map(p=>({source_item_id:p.item.id,preview_digest:p.digest}))}),()=>setPart(n=>n+1));}}>{chunk.length}件をまとめて反映</button>
      {command.phase.kind==='rejected'&&<button type="button" className="lp2-button" onClick={()=>{command.reset();setPreviews(null);setRound(n=>n+1);}}>差分を確認し直す</button>}
      <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={()=>setPart(parts)}>まとめて反映せず、確認待ちに残す</button>
      <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/></>}
    {current&&<><p>1件ずつの確認 {reviewed+1}/{check.length}（似た記録・訂正版があります）</p><InlineReview key={current} id={current} next={()=>setReviewed(n=>n+1)}/></>}
    {applied&&!current&&<><p data-testid="health-review-done">{ready.length?`${ready.length}件の確認を終えました。`:''}{check.length?`1件ずつ確認する ${check.length}件を終えました。`:''}確認待ちに残したものは「確認待ち」で扱えます。</p><button type="button" className="lp2-button" onClick={done}>一覧を更新する</button></>}
  </div>;
}
/**
 * Keys under which two candidates of one import would be similar records of each other once either is applied (the same
 * night, or the same metric on the same day); overlapping workouts are found by their intervals. Such candidates are
 * reviewed one by one.
 */
function similarityKeys(c:IngestionCandidate):string[] {
  if(c.kind==='sleep') return [`sleep:${c.content.sleep_date}`];
  if(c.kind==='measurement') return [`measurement:${c.content.metric}:${c.content.measured_on}`];
  if(c.kind==='activity'&&c.content.time.kind!=='interval') return [`activity:${c.content.time.local_date}`];
  return [];
}
/** One received item's review inside the PayPay panel; any settled decision, or setting it aside, moves to the next. */
function InlineReview({id,next}:{id:string;next():void}) {
  const detail=useLoad<IngestionItem>(`/api/lp2/ingestion?id=${encodeURIComponent(id)}`),item=detail.current?.kind==='ok'?detail.current.data:null;
  if(!item) return <p>{detail.current&&detail.current.kind!=='ok'?'取得した記録を読み込めませんでした。':'読み込み中…'}</p>;
  return <CandidateReview item={item} done={next} close={next} closeLabel="あとで確認する" confirmClose/>;
}
function RowSender({row,connection,date,onDone,onStop}:{row:FileRow;connection:string;date:string;onDone(duplicate:boolean,id:string,state?:string):void;onStop():void}) {
  const command=useCommand(),sent=useRef(false);
  useEffect(()=>{if(sent.current)return;sent.current=true;void command.send('ingestion.receive',operation_key=>({operation_key,expected_revisions:[],connection_id:connection,external_id:row.external_id,source_revision:row.revision,raw_text:row.raw,observed_on:row.observed_on!==undefined?row.observed_on:row.candidate?.kind==='payment'?row.candidate.paid_on:date||null,candidate:row.candidate}),result=>{const r=result as CommandResult&{duplicate?:boolean;id:string;state?:string};onDone(!!r.duplicate,r.id,r.state);});},[command,connection,date,onDone,row]);
  const stopped=command.phase.kind==='rejected'||command.phase.kind==='unknown';
  return <div><p>{summary(row.candidate)} を取り込んでいます…</p><CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/>{stopped&&<button type="button" className="lp2-button" disabled={command.locked} onClick={onStop}>ここで一時停止する</button>}</div>;
}
/** A changed source version beside the earlier versions and the facts they created; user edits since then are marked. */
function VersionReview({preview,item,done}:{preview:IngestionPreview;item:IngestionItem;done():void}) {
  const command=useCommand();
  return <section className="lp2-stack" aria-label="訂正版と既存の記録" data-testid="ingestion-versions"><h3>同じ識別子の取得版</h3>
    <p>この版: {summary(preview.candidate)}（取得版 {item.source_revision??'なし'}）</p>
    {preview.version_selection_required&&<><p>取得版の文字列から新旧は判断しません。最後に受け取った未反映の候補を選んで比較します。最後の候補を中止した場合は、残る未反映の候補を比較できます。</p>{preview.latest_version_id!==item.id&&<p><Link href={`/records/review?source=${preview.latest_version_id}`}>最後に受け取った未反映の候補を開く</Link></p>}</>}{preview.versions.map(v=><div key={v.id} className="lp2-card lp2-stack"><p>別の取得版（取得版 {v.source_revision??'なし'} · {stateNames[v.state]??v.state}）: {summary(v.candidate)}</p>
      {preview.version_selection_required&&['needs_review','ready','failed','parsed','received'].includes(v.state)&&<p>この候補を採用すると、この未反映の版を中止します。</p>}{v.effects.length?<ul>{v.effects.map(e=><li key={e.id}>{e.href?<Link href={e.href}>{effectNames[e.type]??'関連記録'}</Link>:effectNames[e.type]??'関連記録'} · {e.status==='active'?'有効':'取消済み'}{e.revision!==e.applied_revision?` · 反映後に本人が訂正（反映時 版${e.applied_revision} → 現在 版${e.revision}）`:''}</li>)}</ul>:<p className="lp2-hint">この版から作成した記録はありません。</p>}
    </div>)}
    <p className="lp2-hint">訂正版で記録を上書きすることはありません。記録を直す場合は、上の各記録の詳細（購入は「照合して訂正・取消する」）で訂正してください。本人の訂正はそのまま残ります。</p>
    {preview.linkable&&<button type="button" className="lp2-button" disabled={command.locked} onClick={()=>command.send('ingestion.link',operation_key=>({operation_key,source_item_id:item.id,expected_revisions:preview.refs,preview_digest:preview.digest}),done)}>確認した既存の記録と照合済みにする（記録は変更しません）</button>}
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="照合済みにしました。比較した記録の版を保存しました。"/>
  </section>;
}
function RuleForm({item,done}:{item:IngestionItem;done():void}) {
  const [amount,setAmount]=useState(''),[quantity,setQuantity]=useState(''),[from,setFrom]=useState(''),[to,setTo]=useState(''),[enabled,setEnabled]=useState(false),command=useCommand();
  const saved=command.phase.kind==='done';
  useUnsaved(!saved&&(!!amount||!!quantity||!!from||!!to));
  const products=[...new Set(item.candidate?.kind==='purchase'?item.candidate.content.lines.flatMap(l=>l.product_id?[l.product_id]:[]):[])];
  return <form className="lp2-stack" onSubmit={e=>{e.preventDefault();command.send('ingestion.rule.save',operation_key=>({operation_key,expected_revisions:[],connection_id:item.connection_id,product_ids:products,max_amount:Number(amount),max_quantity:Number(quantity),valid_from:from,valid_to:to,enabled}),done);}}><h3>確認済みの商品対応を限定規則にする</h3><p>この取得元・商品だけの新規購入が対象です。在庫を変更せず、曖昧な記録・本人訂正・上限外は確認待ちになります。</p><fieldset disabled={command.locked||saved} className="lp2-stack"><Field id="rule-amount" label="金額の上限（円）"><input id="rule-amount" type="number" min={1} required value={amount} onChange={e=>setAmount(e.target.value)}/></Field><Field id="rule-quantity" label="数量の上限"><input id="rule-quantity" type="number" min={0.000001} step="any" required value={quantity} onChange={e=>setQuantity(e.target.value)}/></Field><Field id="rule-from" label="規則の開始日"><input id="rule-from" type="date" required value={from} onChange={e=>setFrom(e.target.value)}/></Field><Field id="rule-to" label="規則の終了日"><input id="rule-to" type="date" required value={to} onChange={e=>setTo(e.target.value)}/></Field><label><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/> この範囲の自動反映を許可する</label><button className="lp2-button" disabled={!products.length}>限定規則を保存</button></fieldset><CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="限定規則を保存しました。条件に合う新規の候補だけを自動反映します。"/></form>;
}





