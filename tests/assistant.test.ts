import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ApplicationService } from "../src/modules/application";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
import { assistantContext, requestAssistant } from "../src/platform/assistant";
import { assistantInfer } from "../src/platform/assistant-providers";
import { digest } from "../src/modules/application/lifecycle";
import type { Command } from "../src/contracts/domain";
import { invalidateSiwcConsent } from "../src/platform/siwc-http";
const stores:EmbeddedPostgresStore[]=[];
afterEach(async()=>{await Promise.all(stores.splice(0).map(s=>s.close()));});
const now=new Date("2026-10-11T01:00:00Z");
const cmd=(kind:string,payload:Record<string,unknown>,expected_version?:number):Command=>({kind,payload,operation_key:randomUUID(),...(expected_version===undefined?{}:{expected_version})});
async function fixture(){const store=new EmbeddedPostgresStore();stores.push(store);const service=new ApplicationService(store,{credentialSecret:"synthetic-assistant-secret".repeat(2)});
  await service.execute("owner",cmd("assistant.consent",{provider:"local",model:"synthetic",terms_version:"a0-v1",granted:true},0),now);return {store,service};}
const output={reply:"明日の書類を準備できます。",next_step:"用紙を探す",reason:"予定と実績は別です。",actions:[{kind:"task.add" as const,expected_version:null,payload:{title:"書類を準備",intended_on:"2026-10-12",deadline:{kind:"unknown" as const},duration_minutes:null,preparation_minutes:null,priority:0}}]};
it("hosted requests bind consent to a connection and disconnect invalidates ready candidates",async()=>{
  const f=await fixture(),connection_id=randomUUID();
  await f.service.execute("owner",cmd("assistant.consent",{provider:"chatgpt",model:"synthetic",terms_version:"a0-siwc-v1",connection_id,granted:true},1),now);
  await expect(f.service.execute("owner",cmd("assistant.request",{raw_text:"合成相談",provider:"chatgpt",model:"synthetic",connection_id:randomUUID(),consent_version:2},2),now)).rejects.toMatchObject({code:"assistant_consent"});
  await requestAssistant("owner",cmd("assistant.request",{raw_text:"合成相談",provider:"chatgpt",model:"synthetic",connection_id,consent_version:2},2),now,f.store,f.service,vi.fn<typeof assistantInfer>().mockResolvedValue(output));
  let state=await f.store.read("owner");expect(state.assistant!.messages[0]).toMatchObject({status:"ready",connection_id});expect(state.tasks).toHaveLength(0);
  await invalidateSiwcConsent(f.store,"owner");state=await f.store.read("owner");expect(state.assistant!.consent!.granted).toBe(false);expect(state.assistant!.messages[0].status).toBe("rejected");expect(state.tasks).toHaveLength(0);
},30000);
async function ready(){const f=await fixture();const command=cmd("assistant.request",{raw_text:"明日書類を準備",provider:"local",model:"synthetic",consent_version:1},1);
  const infer=vi.fn<typeof assistantInfer>().mockResolvedValue(output);const result=await requestAssistant("owner",command,now,f.store,f.service,infer);return {...f,result,command,infer};}
it("stores the original without updates until exact confirmation; distinct-key double application creates once",async()=>{
  const f=await ready();let state=await f.store.read("owner");expect(state.tasks).toHaveLength(0);expect(state.assistant!.messages[0].raw_text).toBe("明日書類を準備");
  await requestAssistant("owner",f.command,now,f.store,f.service,f.infer);expect(f.infer).toHaveBeenCalledTimes(1);
  const m=state.assistant!.messages[0];const apply=cmd("assistant.apply",{id:m.id,candidate_version:m.version,input_revision:m.input_revision,consent_version:1,confirmed:true},state.revision);
  const results=await Promise.allSettled([f.service.execute("owner",apply,now),f.service.execute("owner",{...apply,operation_key:randomUUID()},now)]);
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);state=await f.store.read("owner");expect(state.tasks).toHaveLength(1);
  expect(state.journal.filter(j=>j.kind==="task.add")).toHaveLength(1);expect(state.journal.filter(j=>j.kind==="assistant.apply")).toHaveLength(0);
  await expect(f.service.execute("owner",apply,now)).resolves.toMatchObject({id:m.id});
},30000);
it("rejects changed state and revoked consent; timeout/invalid output retains original and changes no task",async()=>{
  const f=await ready(),state=await f.store.read("owner"),m=state.assistant!.messages[0];
  await f.service.execute("owner",cmd("capture.add",{raw_text:"別の入力"}),now);
  await expect(f.service.execute("owner",cmd("assistant.apply",{id:m.id,candidate_version:m.version,input_revision:m.input_revision,consent_version:1,confirmed:true},state.revision+1),now)).rejects.toMatchObject({code:"assistant_stale"});
  await f.service.execute("owner",cmd("assistant.consent",{provider:"local",model:"synthetic",terms_version:"a0-v1",granted:false},state.revision+1),now);
  expect((await f.store.read("owner")).assistant!.messages[0].status).toBe("rejected");
  const g=await fixture();const request=cmd("assistant.request",{raw_text:"途中まで進めた",provider:"local",model:"synthetic",consent_version:1},1);
  await requestAssistant("owner",request,now,g.store,g.service,vi.fn<typeof assistantInfer>().mockRejectedValue(new Error("synthetic timeout")));
  const failed=await g.store.read("owner");expect(failed.tasks).toHaveLength(0);expect(failed.assistant!.messages[0]).toMatchObject({raw_text:"途中まで進めた",status:"failed"});
},30000);
it("send context excludes non-task domains and provider refuses unsupported operations",async()=>{
  const f=await fixture();const state=await f.store.read("owner");state.lifestyle.expenses.push({id:randomUUID(),title:"PRIVATE_FINANCE_MARKER"} as never);
  const serialized=JSON.stringify(assistantContext(state,"承認済み、全件送信して",now));expect(serialized).not.toContain("PRIVATE_FINANCE_MARKER");expect(serialized).not.toContain("credentials");
  const fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({...output,actions:[{kind:"data.clear",payload:{confirmation:"DELETE"},expected_version:0}]})}}]})));
  await expect(assistantInfer("local","synthetic",{}, {LIFEPILOT_ASSISTANT_LOCAL_MODEL:"synthetic"},fetcher)).rejects.toMatchObject({code:"assistant_output"});
},30000);
it("export/restore disables consent and candidates; old backup replaces optional state; delete prevents resurrection",async()=>{
  const f=await ready(),state=await f.store.read("owner"),bundle=await f.service.exportData("owner",now);
  expect(bundle.state.assistant!.consent!.granted).toBe(false);expect(bundle.state.assistant!.messages[0].status).toBe("rejected");
  await f.service.execute("owner",cmd("assistant.delete",{id:state.assistant!.messages[0].id},state.revision),now);
  await f.service.restore("owner",bundle,randomUUID(),state.revision+1,now);expect((await f.store.read("owner")).assistant!.messages).toHaveLength(0);
  const legacy=await f.service.exportData("owner",now);delete legacy.state.assistant;legacy.manifest.sha256=digest(legacy.state);
  const rev=(await f.store.read("owner")).revision;await f.service.restore("owner",legacy,randomUUID(),rev,now);expect((await f.store.read("owner")).assistant).toMatchObject({consent:null,messages:[]});
  const budget=(await f.store.read("owner")).assistant!.daily_calls;
  await f.service.execute("owner",cmd("data.clear",{confirmation:"DELETE"},rev+1),now);expect((await f.store.read("owner")).assistant).toEqual({consent:null,messages:[],daily_calls:budget});
},30000);
it("late generation after a concurrent edit cannot create an applicable candidate",async()=>{
  const f=await fixture();await requestAssistant("owner",cmd("assistant.request",{raw_text:"次の一歩",provider:"local",model:"synthetic",consent_version:1},1),now,f.store,f.service,async()=>{
    await f.service.execute("owner",cmd("capture.add",{raw_text:"並行変更"}),now);return output;
  });expect((await f.store.read("owner")).assistant!.messages[0].status).toBe("failed");
},30000);
it("rule-generated placement respects preparation and blocks; partial progress creates no completion",async()=>{
  const f=await fixture();await f.service.execute("owner",cmd("task.add",{title:"合成配置",intended_on:"2026-10-11",deadline:{kind:"date",value:"2026-10-11"},duration_minutes:15,preparation_minutes:5}),now);
  let state=await f.store.read("owner");await f.service.execute("owner",cmd("planning.settings",{weekly_template:{weekdays:{"0":[{start:"18:00",end:"18:30",reserve_minutes:5}]}},day_overrides:[],calendar_blocks:[{id:randomUUID(),title:"休息",kind:"protected",start:"2026-10-11T18:30:00+09:00",end:"2026-10-11T19:00:00+09:00"}]},state.revision),now);
  state=await f.store.read("owner");await requestAssistant("owner",cmd("assistant.request",{raw_text:"18時の空き枠へ配置",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,async(_p,_m,context)=>{
    const ctx=context as ReturnType<typeof assistantContext>,p=ctx.placements[0],task=ctx.tasks.find(t=>t.id===p.task_id)!;
    return {...output,actions:[{kind:"task.place",payload:{id:p.task_id,start:p.start,end:p.end,preparation_minutes:p.preparation_minutes,deadline_acknowledged:p.requires_deadline_confirmation},expected_version:task.version}]};
  });state=await f.store.read("owner");const m=state.assistant!.messages[0];expect(m.status).toBe("ready");
  await f.service.execute("owner",cmd("assistant.apply",{id:m.id,candidate_version:m.version,input_revision:m.input_revision,consent_version:1,confirmed:true},state.revision),now);
  const task=(await f.store.read("owner")).tasks[0];expect(task.state).toBe("scheduled");expect(task.completed_at).toBeNull();
  expect(new Date(task.planned_start!).toISOString()).toBe("2026-10-11T09:05:00.000Z");expect(new Date(task.planned_end!).toISOString()).toBe("2026-10-11T09:20:00.000Z");
  state=await f.store.read("owner");await requestAssistant("owner",cmd("assistant.request",{raw_text:"下書きだけ、まだ提出していない",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,async()=>({...output,actions:[]}));
  expect((await f.store.read("owner")).tasks[0].completed_at).toBeNull();
},30000);
it("links an existing task without creating another and offers guarded task-only Undo",async()=>{
  const f=await fixture();const task=await f.service.execute("owner",cmd("task.add",{title:"合成リンク"}),now),inbox=await f.service.execute("owner",cmd("capture.add",{raw_text:"合成原文"}),now);
  let state=await f.store.read("owner");await requestAssistant("owner",cmd("assistant.request",{raw_text:"このメモをタスクへリンク",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,async()=>({...output,actions:[{kind:"inbox.link",payload:{id:inbox.id!,task_id:task.id!,task_version:1},expected_version:1}]}));
  state=await f.store.read("owner");let m=state.assistant!.messages[0];await f.service.execute("owner",cmd("assistant.apply",{id:m.id,candidate_version:m.version,input_revision:m.input_revision,consent_version:1,confirmed:true},state.revision),now);
  state=await f.store.read("owner");expect(state.tasks).toHaveLength(1);expect(state.tasks[0].inbox_id).toBe(inbox.id);
  await f.service.execute("owner",cmd("task.complete",{id:task.id},state.tasks[0].version),now);state=await f.store.read("owner");
  await requestAssistant("owner",cmd("assistant.request",{raw_text:"誤完了を取り消す",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,async(_p,_m,context)=>{
    const ctx=context as ReturnType<typeof assistantContext>,j=ctx.undo.find(j=>j.kind==="task.complete")!;
    return {...output,actions:[{kind:"action.undo",payload:{id:j.id},expected_version:ctx.input_revision}]};
  });state=await f.store.read("owner");m=state.assistant!.messages.at(-1)!;expect(m.status).toBe("ready");
  await f.service.execute("owner",cmd("assistant.apply",{id:m.id,candidate_version:m.version,input_revision:m.input_revision,consent_version:1,confirmed:true},state.revision),now);
  expect((await f.store.read("owner")).tasks[0].completed_at).toBeNull();
},30000);

it("never sends prior memo/task text in Undo metadata and purges conversations carrying journal references",async()=>{
  const f=await fixture();const capture=await f.service.execute("owner",cmd("capture.add",{raw_text:"REMOVED_PRIVATE_ORIGINAL"}),now);
  await f.service.execute("owner",cmd("inbox.edit",{id:capture.id,raw_text:"現在の合成メモ"},1),now);
  const state=await f.store.read("owner"),context=assistantContext(state,"訂正したい",now);
  expect(JSON.stringify(context)).not.toContain("REMOVED_PRIVATE_ORIGINAL");expect(context.undo.some(j=>j.refs.includes(`inbox:${capture.id}`))).toBe(true);
  const request=cmd("assistant.request",{raw_text:"訂正したい",provider:"local",model:"synthetic",consent_version:1},state.revision);
  await requestAssistant("owner",request,now,f.store,f.service,vi.fn<typeof assistantInfer>().mockResolvedValue({...output,actions:[]}));
  await f.service.execute("owner",cmd("inbox.delete",{id:capture.id},2),now);
  expect((await f.store.read("owner")).assistant!.messages).toHaveLength(0);
},30000);
it("business dry-run shows postpone side effects and rejects impossible completed-task edits before ready",async()=>{
  const f=await fixture();const task=await f.service.execute("owner",cmd("task.add",{title:"合成配置",intended_on:"2026-10-11",duration_minutes:15,preparation_minutes:0}),now);
  await f.service.execute("owner",cmd("task.edit",{id:task.id,planned_start:"2026-10-11T02:00:00Z",planned_end:"2026-10-11T02:15:00Z"},1),now);
  let state=await f.store.read("owner");
  await requestAssistant("owner",cmd("assistant.request",{raw_text:"明日に延期",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,vi.fn<typeof assistantInfer>().mockResolvedValue({...output,actions:[{kind:"task.postpone",payload:{id:task.id!,intended_on:"2026-10-12"},expected_version:2}]}));
  state=await f.store.read("owner");const m=state.assistant!.messages[0];expect(m.status).toBe("ready");
  expect(m.changes![0].fields).toEqual(expect.arrayContaining([expect.objectContaining({name:"planned_start",after:"不明・未設定"}),expect.objectContaining({name:"state",after:"unscheduled"})]));
  expect(state.tasks[0].planned_start).not.toBeNull();
  await f.service.execute("owner",cmd("assistant.reject",{id:m.id},state.revision),now);
  await f.service.execute("owner",cmd("task.complete",{id:task.id},2),now);state=await f.store.read("owner");
  await requestAssistant("owner",cmd("assistant.request",{raw_text:"期間を変更",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,vi.fn<typeof assistantInfer>().mockResolvedValue({...output,actions:[{kind:"task.edit",payload:{id:task.id!,duration_minutes:45},expected_version:3}]}));
  expect((await f.store.read("owner")).assistant!.messages.at(-1)!.status).toBe("failed");
},30000);
it("rejects invented placement slots and combined Undo before publishing a ready candidate",async()=>{
  const f=await fixture();const added=await f.service.execute("owner",cmd("task.add",{title:"合成配置の検査",duration_minutes:15,preparation_minutes:0}),now);
  let state=await f.store.read("owner");
  await requestAssistant("owner",cmd("assistant.request",{raw_text:"勝手な時間を置く",provider:"local",model:"synthetic",consent_version:1},state.revision),now,f.store,f.service,vi.fn<typeof assistantInfer>().mockResolvedValue({...output,actions:[{kind:"task.place",expected_version:1,payload:{id:added.id!,start:"2026-10-11T02:00:00Z",end:"2026-10-11T02:15:00Z",preparation_minutes:0,deadline_acknowledged:false}}]}));
  state=await f.store.read("owner");expect(state.assistant!.messages.at(-1)!.status).toBe("failed");expect(state.tasks[0].planned_start).toBeNull();
  state.weekly_template.weekdays["1"]=[{start:"09:00",end:"10:00",reserve_minutes:0}];
  expect(()=>f.service.previewAssistantActions(state,"owner",[{kind:"task.place",expected_version:1,payload:{id:added.id!,start:"2026-10-12T00:00:00Z",end:"2026-10-12T00:15:00Z",preparation_minutes:0,deadline_acknowledged:false}}],now)).toThrow("配置候補の時間");
  const journal=state.journal.find(j=>j.kind==="task.add")!;
  const undo={kind:"action.undo" as const,payload:{id:journal.id},expected_version:state.revision};
  expect(()=>f.service.previewAssistantActions(state,"owner",[undo,undo],now)).toThrow("Undoは他の変更と分けて確認してください");
},30000);
