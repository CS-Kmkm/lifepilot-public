import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import type { Command } from "@/contracts/domain";
const stores: EmbeddedPostgresStore[]=[];
afterEach(async()=>{await Promise.all(stores.splice(0).map(store=>store.close()));});
const now=new Date("2026-10-03T01:00:00Z");
function fixture(){const store=new EmbeddedPostgresStore();stores.push(store);return {store,service:new ApplicationService(store,{credentialSecret:"test-secret-".repeat(4)})};}
function command(kind:string,payload:Record<string,unknown>,expected_version?:number):Command{return {kind,payload,operation_key:randomUUID(),...(expected_version===undefined?{}:{expected_version})};}
describe("SQL application boundaries",()=>{
  it("concurrent identical Capture is saved once and different payload is rejected",async()=>{
    const {service}=fixture();const capture=command("capture.add",{raw_text:"金曜までに申請"});
    const results=await Promise.all(Array.from({length:5},()=>service.execute("owner",capture,now)));
    expect(new Set(results.map(r=>r.id)).size).toBe(1);
    expect((await service.snapshot("owner",now)).state.inbox).toHaveLength(1);
    await expect(service.execute("owner",{...capture,payload:{raw_text:"変更した原文"}},now)).rejects.toMatchObject({status:409});
    expect((await service.snapshot("another-owner",now)).state.inbox).toHaveLength(0);
  },30000);
  it("organize and complete are atomic; distinct concurrent completion keys cannot create two actuals",async()=>{
    const {service}=fixture();const capture=await service.execute("owner",command("capture.add",{raw_text:"書類を出す"}),now);
    const organized=await service.execute("owner",command("inbox.organize",{id:capture.id,title:"書類を出す",intended_on:"2026-10-03",deadline:{kind:"none"}},1),now);
    const snapshot=await service.snapshot("owner",now);const task=snapshot.state.tasks.find(t=>t.id===organized.id)??snapshot.state.tasks[0];
    expect(snapshot.today.counts).toEqual({today:1,overdue:0,carryover:0,inbox:0});
    const a=command("task.complete",{id:task.id},task.version),b=command("task.complete",{id:task.id},task.version);
    const results=await Promise.allSettled([service.execute("owner",a,now),service.execute("owner",b,now)]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const result=await service.snapshot("owner",now);expect(result.state.tasks.filter(t=>t.state==="completed")).toHaveLength(1);
    const winner=results[0].status==="fulfilled"?a:b;await expect(service.execute("owner",winner,now)).resolves.toMatchObject({id:task.id});
  },30000);
  it("a portable export restores to another SQL owner without credentials or automatic notifications",async()=>{
    const {service}=fixture();await service.execute("owner",command("capture.add",{raw_text:"復元する原文"}),now);
    const created=await service.execute("owner",command("credential.create",{label:"追加のみ"}),now);expect(created.token).toBeTruthy();
    const bundle=await service.exportData("owner",now);expect(JSON.stringify(bundle)).not.toContain(created.token!);expect(JSON.stringify(bundle)).not.toContain("secret_hash");
    await service.restore("new-owner",bundle,randomUUID(),0,now);const restored=await service.snapshot("new-owner",now);
    expect(restored.state.inbox).toHaveLength(1);expect(restored.credentials).toHaveLength(0);expect(restored.state.notification_settings.enabled).toBe(false);expect(restored.state.suppress_notifications_on).toBe("2026-10-03");
  },30000);
  it("active-window proposals allow human review time and reject elapsed preparation starts",async()=>{
    for (const elapsed of [60_000,180_000]) {
      const {service}=fixture();
      await service.execute("owner",command("task.add",{title:"確認してから配置",intended_on:"2026-10-03",deadline:{kind:"none"},duration_minutes:30,preparation_minutes:5}),now);
      const revision=(await service.snapshot("owner",now)).state.revision;
      await service.execute("owner",command("planning.settings",{weekly_template:{weekdays:{"6":[{start:"08:00",end:"18:00",reserve_minutes:0}]}},day_overrides:[],calendar_blocks:[]},revision),now);
      const proposal=(await service.execute("owner",command("planning.propose",{date:"2026-10-03"}),now)).proposal!;
      expect(proposal.placements).toHaveLength(1);
      const acceptance=service.execute("owner",command("planning.apply",{id:proposal.id,input_revision:proposal.input_revision}),new Date(now.valueOf()+elapsed));
      if(elapsed===60_000)await expect(acceptance).resolves.toMatchObject({id:proposal.id});
      else await expect(acceptance).rejects.toMatchObject({code:"proposal_start_elapsed",status:409});
      expect((await service.snapshot("owner",new Date(now.valueOf()+elapsed))).state.tasks[0].state).toBe(elapsed===60_000?"scheduled":"unscheduled");
    }
  },30000);
});
