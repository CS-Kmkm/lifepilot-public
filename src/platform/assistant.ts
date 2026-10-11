import type { Command, AppState } from "../contracts/domain";
import { DomainError } from "../contracts/domain";
import { assistantOutputSchema, assistantChangesSchema } from "../contracts/assistant";
import type { StateStore } from "../contracts/ports";
import { ApplicationService } from "../modules/application";
import { assertAssistantAction, assistantPlacements } from "../modules/application/assistant";
import { localDate } from "../modules/rules";
import { validateCommand } from "../modules/application/commands";
import { assistantInfer } from "./assistant-providers";

/** An allowlisted, bounded context. No health, money, credentials, unrelated history or conversation replay. */
export function assistantContext(state:AppState,raw_text:string,now:Date) {
  const tasks=state.tasks.filter(t=>!t.deleted_at).slice(-200).map(t=>({id:t.id,title:t.title,version:t.version,state:t.state,intended_on:t.intended_on,deadline:t.deadline,
    duration_minutes:t.duration_minutes,preparation_minutes:t.preparation_minutes,planned_start:t.planned_start,planned_end:t.planned_end,routine_id:t.routine_id,prerequisite_ids:t.prerequisite_ids??[]}));
  const inbox=state.inbox.filter(i=>!i.deleted_at&&i.status==="open").slice(-100).map(i=>({id:i.id,raw_text:i.raw_text,version:i.version}));
  const date=localDate(now,state.timezone);
  return {raw_text,date,now:now.toISOString(),timezone:state.timezone,input_revision:state.revision+1,tasks,inbox,
    placements:assistantPlacements(state,date,new Date(now.getTime()+2*60_000)).filter(p=>tasks.some(t=>t.id===p.task_id)),
    undo:state.journal.filter(j=>!j.undone&&j.refs.length&&j.refs.every(r=>r.startsWith("task:")||r.startsWith("inbox:"))).slice(-10).map(j=>({id:j.id,kind:j.kind,refs:j.refs,changed_fields:Object.fromEntries(Object.entries(j.before).map(([ref,before])=>[ref,before?Object.keys(before).filter(k=>!["raw_text","title"].includes(k)):[]])),after_versions:j.after_versions})),
    routines:state.routines.slice(-100).map(r=>({id:r.id,kind:r.kind,active:r.active,weekdays:r.weekdays,interval_days:r.interval_days})),
    weekly_template:state.weekly_template,day_overrides:state.day_overrides.filter(d=>d.date>=localDate(now,state.timezone)).slice(0,14),
    calendar_blocks:state.calendar_blocks.filter(b=>b.end>=now.toISOString()).slice(0,100)};
}
export async function requestAssistant(owner:string,command:Command,now:Date,store:StateStore,service:ApplicationService,
  infer:typeof assistantInfer=assistantInfer) {
  const validated=validateCommand(command);
  if(validated.kind!=="assistant.request")throw new DomainError("assistant_input","会話の送信操作を指定してください。");
  const result=await service.execute(owner,validated,now);
  const claimed=await store.transact(owner,state=>{
    const m=state.assistant?.messages.find(m=>m.id===result.id),consent=state.assistant?.consent;
    if(!m||m.status!=="queued")return null;
    if(!consent?.granted||consent.version!==m.consent_version||m.input_revision!==state.revision){m.status="failed";m.version++;state.revision++;return null;}
    const context=assistantContext(state,m.raw_text,now);
    if(Buffer.byteLength(JSON.stringify(context))>64*1024){m.status="failed";m.version++;state.revision++;return null;}
    m.context_ids=[...new Set([...context.tasks.map(t=>t.id),...context.inbox.map(i=>i.id),...context.routines.map(r=>r.id),...context.calendar_blocks.map(b=>b.id),...context.undo.flatMap(j=>[j.id,...j.refs.map(r=>r.slice(r.indexOf(":")+1))])])];
    if(m.context_ids.length>1000){m.context_ids=[];m.status="failed";m.version++;state.revision++;return null;}
    m.status="processing";m.version++;state.revision++;m.input_revision=state.revision;
    return {id:m.id,revision:state.revision,provider:m.provider,model:m.model,context,consent_version:m.consent_version};
  });
  if(!claimed)return result;
  try {
    const output=assistantOutputSchema.parse(await infer(claimed.provider,claimed.model,claimed.context));
    await store.transact(owner,state=>{
      const m=state.assistant?.messages.find(m=>m.id===claimed.id),consent=state.assistant?.consent;
      if(!m||m.status!=="processing")return;
      if(state.revision!==claimed.revision||!consent?.granted||consent.version!==claimed.consent_version){m.status="failed";m.version++;state.revision++;return;}
      for(const action of output.actions) {
        if ("id" in action.payload && !m.context_ids.includes(action.payload.id)) throw new DomainError("assistant_scope","送信した対象以外の候補は適用できません。");
        if(action.kind==="inbox.link"&&!m.context_ids.includes(action.payload.task_id))throw new DomainError("assistant_scope","送信したタスク以外へリンクできません。");
        assertAssistantAction(state,action);
      }
      m.changes=assistantChangesSchema.parse(service.previewAssistantActions(state,owner,output.actions,now,m.captured_at));
      for(const action of output.actions)if(action.kind==="action.undo")action.expected_version=state.revision+1;
      m.output=output;m.status="ready";m.version++;state.revision++;m.input_revision=state.revision;
    });
  } catch (error) {
    await store.transact(owner,state=>{const m=state.assistant?.messages.find(m=>m.id===claimed.id);if(m?.status==="processing"){m.status="failed";m.failure_code=error instanceof DomainError&&error.code==="assistant_quota"?"quota":error instanceof DomainError&&error.code==="assistant_auth"?"auth":"provider";m.version++;state.revision++;}});
  }
  return {id:result.id,revision:(await store.read(owner)).revision,message:"会話結果を確認してください。記録はまだ変更していません。"};
}
