"use client";
import { useEffect, useState } from "react";
import type { AppSnapshot, CommandResult } from "../contracts/domain";
import type { AssistantAction, assistantProvider } from "../contracts/assistant";
import type { z } from "zod";
import type { AssistantProviderInfo } from "../platform/assistant-providers";

type Run = (kind:string,payload:Record<string,unknown>,version?:number,success?:(result:CommandResult)=>void)=>void;
const names:Record<string,string>={"task.add":"タスクを追加","task.edit":"タスクを訂正","task.complete":"完了にする","task.reopen":"完了を訂正して再開","task.skip":"今回を見送る","task.postpone":"今回を延期","task.place":"時間を配置","action.undo":"操作を取り消す","inbox.organize":"メモをタスクにする","inbox.link":"既存タスクへメモをリンク"};
const fields:Record<string,string>={title:"名前",raw_text:"メモ原文",state:"状態",status:"整理状態",task_id:"関連タスク",inbox_id:"関連メモ",intended_on:"予定日",deadline:"期限",duration_minutes:"所要分",preparation_minutes:"準備分",priority:"優先度",start:"作業開始",end:"作業終了",planned_start:"配置の開始",planned_end:"配置の終了",completed_at:"完了確認",deleted_at:"削除",last_completed_on:"前回の完了日",next_confirmation_on:"次の確認日"};
function value(v:unknown):string {if(v===null||v===undefined)return "不明・未設定";if(v&&typeof v==="object"&&"kind" in v){const d=v as {kind:string;value?:string};return d.value??(d.kind==="none"?"期限なし":"期限不明");}return typeof v==="object"?JSON.stringify(v):String(v);}
function Difference({action,snapshot}:{action:AssistantAction;snapshot:AppSnapshot}) {
  const targetId="id" in action.payload?action.payload.id:null;
  const target=targetId? [...snapshot.state.tasks,...snapshot.state.inbox].find(t=>t.id===targetId):undefined;
  const journal=action.kind==="action.undo"?snapshot.state.journal.find(j=>j.id===action.payload.id):undefined;
  return <article className="lp-panel"><h4>{names[action.kind]}{target&&`：${"title" in target?target.title:target.raw_text}`}</h4>
    {["task.complete","task.reopen","task.skip"].includes(action.kind)&&<p>状態を「{action.kind==="task.complete"?"完了":action.kind==="task.reopen"?"未完了":"見送り"}」へ変更します。</p>}
    {action.kind==="inbox.link"&&<p>リンク先：{snapshot.state.tasks.find(t=>t.id===action.payload.task_id)?.title}</p>}
    {action.kind==="task.place"&&action.payload.deadline_acknowledged&&<p>期限当日の配置です。この時間で進めることを本人が確認して適用します。期限は変更しません。</p>}
    {journal&&Object.entries(journal.before).map(([ref,before])=>{
      const id=ref.slice(ref.indexOf(":")+1),current=[...snapshot.state.tasks,...snapshot.state.inbox].find(t=>t.id===id);
      const old=before as Record<string,unknown>|null,now=current as unknown as Record<string,unknown>|undefined;
      return <div key={ref}><p>{value(old?.title??old?.raw_text??now?.title??now?.raw_text)}：{old?"操作前へ戻す":"追加した記録を取り消す"}</p>
        {old&&Object.entries(old).filter(([key,v])=>!["id","version","updated_at"].includes(key)&&JSON.stringify(now?.[key])!==JSON.stringify(v)).map(([key,v])=><p key={key}>{fields[key]??key}：{value(now?.[key])} → {value(v)}</p>)}
      </div>;
    })}
    {Object.entries(action.payload).filter(([key])=>!["id","task_id","task_version","deadline_acknowledged"].includes(key)).map(([key,v])=><p key={key}>{fields[key]??key}：{target&&key in target?`${value((target as unknown as Record<string,unknown>)[key])} → `:""}{value(v)}</p>)}
  </article>;
}
export function AssistantPage({snapshot,disabled,command}:{snapshot:AppSnapshot;disabled:boolean;command:Run}) {
  const [providers,setProviders]=useState<AssistantProviderInfo[]>([]),[provider,setProvider]=useState<z.infer<typeof assistantProvider>>("local"),[text,setText]=useState(""),[consentChecked,setConsentChecked]=useState(false),[error,setError]=useState("");
  useEffect(()=>{let active=true;void fetch("/api/assistant",{cache:"no-store"}).then(async r=>{if(!r.ok)throw new Error();const data=await r.json();if(active){setProviders(data.providers);setProvider(data.providers.find((p:AssistantProviderInfo)=>p.available)?.id??"local");}}).catch(()=>{if(active)setError("会話用の接続設定を読み込めませんでした。手動画面から続けられます。");});return()=>{active=false;};},[]);
  const selected=providers.find(p=>p.id===provider),consent=snapshot.state.assistant?.consent;
  const available=selected?.available;
  const allowed=consent?.granted&&consent.provider===provider&&consent.model===selected?.model;
  const messages=snapshot.state.assistant?.messages??[];
  return <><section className="lp-panel"><h2>次の一歩を相談</h2><p>タスク・未整理メモ・時間の制約だけを使って候補を作ります。候補を確認するまで予定や実績は変わりません。</p>
    {error&&<p role="alert">{error}</p>}
    <label className="lp-field"><span>会話の接続先</span><select value={provider} disabled={disabled} onChange={e=>{setProvider(e.target.value as z.infer<typeof assistantProvider>);setConsentChecked(false);}}>{providers.map(p=><option key={p.id} value={p.id}>{p.label} · {p.available?p.model:"未設定"}</option>)}</select></label>
    <p>送信内容：この入力、タスク名・版・予定・期限・所要時間、未整理メモの原文、ルーティンの種類、固定予定・保護枠・空き枠、直近のタスク／メモ操作の種類・参照ID・変更項目名・版（訂正前の本文は含みません）。食事・金銭・健康・資格情報は送りません。会話はアプリに保存し、削除・JSON出力できます。</p>
    <p>{provider==="local"?"このPC上のローカルモデルで処理します。":"OpenAIへ送信し、既存ChatGPT利用枠を使います。利用中アカウントのデータ保持・学習設定を確認してください。追加クレジットや利用枠を確認できない場合は停止します。"} 自動再送・有料APIへの切替はありません。1日20回・1回120秒までです。</p>
    {!allowed&&<><label className="lp-checkbox"><input type="checkbox" checked={consentChecked} disabled={disabled} onChange={e=>setConsentChecked(e.target.checked)}/>この接続先・モデルと送信範囲、利用条件を確認し、会話の送信を許可する</label><button className="lp-button secondary" disabled={disabled||!consentChecked||!available} onClick={()=>command("assistant.consent",{provider,model:selected!.model,terms_version:selected!.terms_version,granted:true},snapshot.state.revision)}>会話の許可を保存</button></>}
    {consent?.granted&&<button className="lp-text-button" disabled={disabled} onClick={()=>command("assistant.consent",{provider:consent.provider,model:consent.model,terms_version:consent.terms_version,granted:false},snapshot.state.revision)}>送信許可を取り消す（未適用の候補も無効化）</button>}
    <form className="lp-form" onSubmit={e=>{e.preventDefault();if(!allowed||!available||!selected||!consent)return;command("assistant.request",{raw_text:text,provider,model:selected.model,consent_version:consent.version},snapshot.state.revision,()=>setText(""));}}><label className="lp-field"><span>相談・状況の変化</span><textarea value={text} maxLength={10000} required disabled={disabled} onChange={e=>setText(e.target.value)} placeholder="今は15分あります。何から始めればよいですか？"/></label><button className="lp-button" disabled={disabled||!allowed||!available||!text.trim()}>相談して候補を作る</button></form>
  </section>{[...messages].reverse().map(m=><section className="lp-panel" key={m.id}><p className="lp-original">{m.raw_text}</p><p>{m.provider==="local"?"ローカル":"Codex"} · {m.model}</p>
    {m.output&&<><p>{m.output.reply}</p>{m.output.next_step&&<p><strong>最初の一歩：</strong>{m.output.next_step}</p>}{m.output.reason&&<p>理由：{m.output.reason}</p>}{m.output.actions.map((a,i)=><Difference key={i} action={a} snapshot={snapshot}/>)}</>}
    {m.changes&&<div><h3>既存の操作で確認した変更の全体</h3>{m.changes.map((change,i)=><article className="lp-panel" key={i}><h4>{change.label}</h4>{change.fields.map(f=><p key={f.name}>{fields[f.name]??f.name}：{f.before} → {f.after}</p>)}</article>)}</div>}
    {m.status==="ready"&&<><p>確認した上の差分だけを適用します。候補作成後に状態が変わった場合は、作り直してください。</p><button className="lp-button" disabled={disabled||m.input_revision!==snapshot.state.revision||!consent?.granted} onClick={()=>command("assistant.apply",{id:m.id,candidate_version:m.version,input_revision:m.input_revision,consent_version:m.consent_version,confirmed:true},snapshot.state.revision)}>この差分を確認して適用</button><button className="lp-text-button" disabled={disabled} onClick={()=>command("assistant.reject",{id:m.id},snapshot.state.revision)}>候補を見送る</button></>}
    {["queued","processing"].includes(m.status)&&<><p>処理中です。結果を確認できない場合も自動では再送しません。元の相談は保存されています。</p><button className="lp-text-button" disabled={disabled} onClick={()=>command("assistant.reject",{id:m.id},snapshot.state.revision)}>この候補を無効にする</button></>}
    {m.status==="failed"&&<p role="status">{m.failure_code==="quota"?"ChatGPTの利用枠を使えませんでした。ChatGPT設定で使用量・アプリの利用上限を確認してください。":m.failure_code==="auth"?"ChatGPTへ接続し直してください。":"会話候補を取得できませんでした。"} 元の相談は保存されています。自動では再送しません。手動画面から続けられます。</p>}
    {m.status==="applied"&&<p>適用済み。訂正・Undoはタスクや設定画面から行えます。</p>}{m.status==="rejected"&&<p>候補は無効です。予定・実績は変更していません。</p>}
    <button className="lp-text-button danger-text" disabled={disabled} onClick={()=>{if(window.confirm("この相談・候補を完全に削除します。適用したタスクは保持します。"))command("assistant.delete",{id:m.id},snapshot.state.revision);}}>相談と候補を削除</button>
  </section>)}</>;
}
