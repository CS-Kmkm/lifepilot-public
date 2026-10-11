import { randomUUID } from "node:crypto";
import { emptyAssistant, type AssistantAction } from "../../contracts/assistant";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import type { ValidatedCommand } from "./commands";
import { createPlacements, localDate } from "../rules";

/** Due-today placements are proposals for explicit confirmation, never a change to the real deadline. */
export function assistantPlacements(state:AppState,date:string,horizon:Date) {
  const input={...state,tasks:state.tasks.map(t=>t.deadline.kind==="date"&&t.deadline.value===date?{...t,deadline:{kind:"none" as const}}:t)};
  return createPlacements(input,date,horizon).placements.map(p=>({...p,requires_deadline_confirmation:state.tasks.find(t=>t.id===p.task_id)?.deadline.kind==="date"&&
    (state.tasks.find(t=>t.id===p.task_id)?.deadline as {kind:"date";value:string}).value===date}));
}

export function assistantTombstones(state: AppState, deleted: ReadonlySet<string>, restoring = false): void {
  if (!state.assistant) return;
  state.assistant.messages = state.assistant.messages.filter(m => !deleted.has(m.id) && !m.context_ids.some(id => deleted.has(id)) &&
    !m.result_ids.some(id => deleted.has(id)) && !m.output?.actions.some(a => "id" in a.payload && deleted.has(a.payload.id)));
  for(const m of state.assistant.messages)if(m.replaces_id&&!state.assistant.messages.some(p=>p.id===m.replaces_id))m.replaces_id=null;
  if (restoring) {
    if (state.assistant.consent) state.assistant.consent.granted = false;
    for (const m of state.assistant.messages) if (["queued","processing","ready"].includes(m.status)) { m.status = "rejected"; m.version++; }
  }
}
export function assertAssistantAction(state: AppState, action: AssistantAction): void {
  if (action.kind === "task.add") return;
  if(action.kind === "action.undo") {
    const entry=state.journal.find(j=>j.id===action.payload.id&&!j.undone);
    if(!entry||!entry.refs.length||entry.refs.some(r=>!r.startsWith("task:")&&!r.startsWith("inbox:"))||action.expected_version!==state.revision)
      throw new DomainError("assistant_scope","タスク・メモの訂正可能な操作だけを取り消せます。",409);
    return;
  }
  const target = action.kind.startsWith("inbox.") ? state.inbox.find(i => i.id === action.payload.id && !i.deleted_at && i.status === "open")
    : state.tasks.find(t => t.id === action.payload.id && !t.deleted_at);
  if (!target || target.version !== action.expected_version) throw new DomainError("assistant_stale", "候補の対象や版を再確認してください。", 409);
  if (action.kind.startsWith("task.") && "routine_id" in target && target.routine_id && action.kind === "task.edit")
    throw new DomainError("assistant_scope", "ルーティンの変更は手動画面から行ってください。");
  if(action.kind === "inbox.link" && !state.tasks.some(t=>t.id===action.payload.task_id&&t.version===action.payload.task_version&&!t.deleted_at&&!t.inbox_id))
    throw new DomainError("assistant_stale","リンクするタスクを再確認してください。",409);
}
export function assertAssistantCandidate(state:AppState,actions:AssistantAction[],capturedAt:string,now:Date):void {
  const touched = new Set<string>();
  if(actions.some(a=>a.kind==="action.undo")&&actions.length!==1)
    throw new DomainError("assistant_input","Undoは他の変更と分けて確認してください。");
  for (const action of actions) {
    assertAssistantAction(state,action);
    if(action.kind === "task.place") {
      const p=action.payload,task=state.tasks.find(t=>t.id===p.id)!;
      const horizon=new Date(Date.parse(capturedAt)+2*60_000);
      const date=localDate(new Date(capturedAt),state.timezone);
      const placement=localDate(new Date(p.start),state.timezone)===date?assistantPlacements(state,date,horizon).find(p=>p.task_id===task.id):undefined;
      if(!placement||placement.start!==p.start||placement.end!==p.end||placement.preparation_minutes!==p.preparation_minutes||placement.requires_deadline_confirmation!==p.deadline_acknowledged||Date.parse(p.start)-(p.preparation_minutes??0)*60_000<=now.getTime())
        throw new DomainError("assistant_stale","配置候補の時間・準備・保護枠を再確認してください。",409);
    }
    if ("id" in action.payload) {if(touched.has(action.payload.id))throw new DomainError("assistant_input","同じ対象への複数の変更は一度に適用できません。");touched.add(action.payload.id);}
  }
}
export function applyAssistant(state: AppState, command: ValidatedCommand, now: Date,
  apply: (action: AssistantAction) => CommandResult): CommandResult | null {
  if (!command.kind.startsWith("assistant.")) return null;
  if (command.expected_version !== state.revision) throw new DomainError("version_conflict", "状態が変わりました。候補と差分を再確認してください。",409);
  const assistant = state.assistant ??= emptyAssistant();
  const p = command.payload;
  if (command.kind === "assistant.consent") {
    assistant.consent = {...command.payload,version:(assistant.consent?.version ?? 0)+1,confirmed_at:now.toISOString()};
    for (const message of assistant.messages) if (["queued","processing","ready"].includes(message.status)) {message.status="rejected";message.version++;}
    return {revision:state.revision};
  }
  if (command.kind === "assistant.request") {
    const consent = assistant.consent;
    if (!consent?.granted || consent.version !== command.payload.consent_version || consent.provider !== command.payload.provider || consent.model !== command.payload.model || consent.connection_id !== command.payload.connection_id)
      throw new DomainError("assistant_consent", "会話専用の送信条件を確認し、送信を許可してください。",409);
    if (assistant.messages.length >= 1000) throw new DomainError("assistant_limit","会話の上限です。不要な会話を削除してください。");
    const date=localDate(now,state.timezone),calls=assistant.daily_calls??=[];
    const today=calls.find(c=>c.date===date)??{date,count:0};
    if (today.count >= 20)
      throw new DomainError("assistant_limit","会話は1日20回までです。手動画面から続けられます。");
    if (assistant.messages.some(m => m.status === "queued" || m.status === "processing")) throw new DomainError("assistant_busy","会話を処理中です。結果を確認してから送信してください。",409);
    const previous = command.payload.replaces_id && assistant.messages.find(m => m.id === command.payload.replaces_id);
    if (command.payload.replaces_id && !previous) throw new DomainError("not_found","置き換える候補が見つかりません。",404);
    if (previous && previous.status === "ready") {previous.status="rejected";previous.version++;}
    const id = randomUUID();
    if(!calls.includes(today))calls.push(today);today.count++;assistant.daily_calls=calls.sort((a,b)=>a.date.localeCompare(b.date)).slice(-30);
    assistant.messages.push({id,version:1,...command.payload,captured_at:now.toISOString(),status:"queued",input_revision:state.revision+1,
      expires_at:new Date(now.getTime()+15*60_000).toISOString(),output:null,result_ids:[],context_ids:[]});
    return {revision:state.revision,id};
  }
  if (!("id" in p)) throw new DomainError("assistant_input","対象が必要です。");
  const message = assistant.messages.find(m => m.id === p.id);
  if (!message) throw new DomainError("not_found","会話が見つかりません。",404);
  if (command.kind === "assistant.delete") {
    assistant.messages = assistant.messages.filter(m => m.id !== message.id);
    state.deleted_ids = [...new Set([...state.deleted_ids,message.id])];
    return {revision:state.revision,id:message.id};
  }
  if (command.kind === "assistant.reject") {
    if (!["ready","queued","processing","failed"].includes(message.status)) throw new DomainError("assistant_state","候補は処理済みです。",409);
    message.status="rejected";message.version++;
    return {revision:state.revision,id:message.id};
  }
  if (command.kind !== "assistant.apply") return null;
  if (message.status !== "ready" || !message.output || message.version !== command.payload.candidate_version ||
      message.input_revision !== command.payload.input_revision || message.input_revision !== state.revision || message.expires_at <= now.toISOString())
    throw new DomainError("assistant_stale","候補が古くなりました。現在の状態から作り直してください。",409);
  const consent = assistant.consent;
  if (!consent?.granted || consent.version !== command.payload.consent_version || consent.version !== message.consent_version || consent.provider !== message.provider || consent.model !== message.model)
    throw new DomainError("assistant_consent","会話の送信許可が変わりました。再確認してください。",409);
  assertAssistantCandidate(state,message.output.actions,message.captured_at,now);
  message.result_ids = message.output.actions.map(action => apply(action).id).filter((id):id is string=>!!id);
  message.status="applied";message.version++;
  return {revision:state.revision,id:message.id,message:"確認した差分を適用しました。訂正は元の記録から行えます。"};
}
