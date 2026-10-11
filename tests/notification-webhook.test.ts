import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { EmbeddedPostgresStore } from "../src/platform/database/store";
import { webhookSender } from "../src/platform/notification-webhook";
import { runMorningJob } from "../src/platform/notifications";
const stores:EmbeddedPostgresStore[]=[];
afterEach(async()=>{await Promise.all(stores.splice(0).map(s=>s.close()));});
const now=new Date("2026-10-10T23:00:00Z");
async function fixture(){const store=new EmbeddedPostgresStore();stores.push(store);await store.transact("lifepilot-owner",s=>{
  s.notification_settings={enabled:true,send_time:"08:00",timezone:"Asia/Tokyo",channel:"webhook",webhook_url:null};
  s.inbox.push({id:randomUUID(),raw_text:"PRIVATE_SYNTHETIC_MEMO",source:"app",captured_at:now.toISOString(),observed_at:null,status:"open",version:1,task_id:null,deleted_at:null});});return store;}
const env={LIFEPILOT_NOTIFICATION_WEBHOOK_URL:"https://notify.example/hook/synthetic-secret",LIFEPILOT_APP_ORIGIN:"https://app.example"};
it("concurrent jobs send once, counts only; acceptance is not device delivery",async()=>{const store=await fixture(),fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response(null,{status:204}));
  const sender=webhookSender(env,fetcher);await Promise.all([runMorningJob(now,store,sender),runMorningJob(now,store,sender)]);
  expect(fetcher).toHaveBeenCalledTimes(1);const body=String(fetcher.mock.calls[0][1]?.body);expect(body).not.toContain("PRIVATE_SYNTHETIC_MEMO");expect(body).not.toContain("synthetic-secret");
  expect((await store.read("lifepilot-owner")).notification_deliveries[0]).toMatchObject({state:"sent",counts:{inbox:1}});
},30000);
it("response loss remains uncertain and no job automatically retries",async()=>{const store=await fixture(),fetcher=vi.fn<typeof fetch>().mockRejectedValue(new Error("response lost"));const sender=webhookSender(env,fetcher);
  await runMorningJob(now,store,sender);await runMorningJob(now,store,sender);expect(fetcher).toHaveBeenCalledTimes(1);expect((await store.read("lifepilot-owner")).notification_deliveries[0].state).toBe("pending");
},30000);
it("disabled/empty/suppressed slots never send; invalid configuration is rejected",async()=>{const store=await fixture(),send=vi.fn();await store.transact("lifepilot-owner",s=>{s.notification_settings.enabled=false;});
  await runMorningJob(now,store,{send});expect(send).not.toHaveBeenCalled();
  for(const url of ["http://notify.example","https://127.0.0.1/hook","https://localhost/hook","https://notify.example/#secret"])
    expect(()=>webhookSender({...env,LIFEPILOT_NOTIFICATION_WEBHOOK_URL:url})).toThrow();
  await store.transact("lifepilot-owner",s=>{s.notification_settings.enabled=true;s.suppress_notifications_on="2026-10-11";});await runMorningJob(now,store,{send});expect(send).not.toHaveBeenCalled();
  await store.transact("lifepilot-owner",s=>{s.suppress_notifications_on=null;s.inbox=[];});expect((await runMorningJob(now,store,{send})).delivery?.state).toBe("skipped_empty");expect(send).not.toHaveBeenCalled();
},30000);

it("distinguishes explicit rejection and pre-connect failure from uncertainty without automatic retry",async()=>{
  for(const response of [new Response(null,{status:403}),new TypeError("connection refused",{cause:{code:"ECONNREFUSED"}})]){
    const store=await fixture(),fetcher=vi.fn<typeof fetch>();if(response instanceof Response)fetcher.mockResolvedValue(response);else fetcher.mockRejectedValue(response);
    const sender=webhookSender(env,fetcher);await runMorningJob(now,store,sender);await runMorningJob(now,store,sender);
    expect(fetcher).toHaveBeenCalledTimes(1);expect((await store.read("lifepilot-owner")).notification_deliveries[0].state).toBe("failed");
  }
  const store=await fixture();vi.stubEnv("LIFEPILOT_NOTIFICATION_WEBHOOK_URL","");
  try{expect((await runMorningJob(now,store)).delivery).toMatchObject({state:"failed",detail:expect.stringContaining("送信は開始していません")});expect((await runMorningJob(now,store)).delivery).toBeNull();}finally{vi.unstubAllEnvs();}
},30000);