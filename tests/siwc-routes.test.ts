import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { emptyState, DomainError } from "../src/contracts/domain";
import { SIWC_COOKIE, SIWC_PENDING_COOKIE } from "../src/platform/siwc";
import { SESSION_COOKIE } from "../src/platform/auth/session";
const mocks=vi.hoisted(()=>({jar:new Map<string,string>(),owner:vi.fn(),store:vi.fn(),execute:vi.fn()}));
vi.mock("next/headers",()=>({cookies:async()=>({get:(name:string)=>mocks.jar.has(name)?{value:mocks.jar.get(name)}:undefined})}));
vi.mock("@/platform/http",async(importOriginal)=>({...await importOriginal<typeof import("../src/platform/http")>(),requireOwner:mocks.owner}));
vi.mock("@/platform/database/store",()=>({getStore:mocks.store}));
vi.mock("@/platform/service",()=>({getService:()=>({execute:mocks.execute})}));
import { POST as connect, DELETE as disconnect } from "../src/app/api/assistant/chatgpt/route";
import { POST as callback, GET as landing } from "../src/app/api/assistant/chatgpt/callback/route";
import { POST as command } from "../src/app/api/commands/route";
import { POST as logout } from "../src/app/api/auth/logout/route";
const origin="https://synthetic.example";
let state=emptyState();
beforeEach(()=>{
  vi.clearAllMocks();mocks.jar.clear();state=emptyState();mocks.jar.set(SESSION_COOKIE,"synthetic-login");mocks.owner.mockResolvedValue("owner");mocks.execute.mockResolvedValue({revision:1});
  mocks.store.mockReturnValue({read:async()=>state,transact:async(_owner:string,work:(s:typeof state)=>unknown)=>work(state)});
  for(const [key,value] of Object.entries({LIFEPILOT_SIWC_ENABLED:"1",LIFEPILOT_SIWC_HOSTED_APPROVED:"1",LIFEPILOT_SIWC_COOKIE_APPROVED:"1",LIFEPILOT_SIWC_USAGE_CONFIRMED:"1",LIFEPILOT_SIWC_CLIENT_ID:"oaiapp_synthetic",LIFEPILOT_SIWC_MODEL:"synthetic-model",LIFEPILOT_SESSION_SECRET:"synthetic-routes-secret".repeat(3),LIFEPILOT_APP_ORIGIN:origin,VERCEL:""}))vi.stubEnv(key,value);
  vi.stubGlobal("fetch",vi.fn().mockRejectedValue(new Error("Live calls prohibited")));
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
function request(path:string,body:unknown={},method="POST",requestOrigin=origin){return new Request(`${origin}${path}`,{method,headers:{Origin:requestOrigin,"Content-Type":"application/json"},body:JSON.stringify(body)});}
it("connect requires owner and origin; disabled setup never starts OAuth",async()=>{
  let response=await connect(request("/api/assistant/chatgpt",{},"POST","https://other.example"));expect(response.status).toBe(403);expect(response.cookies.getAll()).toHaveLength(0);
  mocks.owner.mockRejectedValueOnce(new DomainError("UNAUTHENTICATED","synthetic",401));response=await connect(request("/api/assistant/chatgpt"));expect(response.status).toBe(401);
  vi.stubEnv("LIFEPILOT_SIWC_ENABLED","0");response=await connect(request("/api/assistant/chatgpt"));expect(response.status).toBe(503);expect(fetch).not.toHaveBeenCalled();
});
it("callback landing has CSP and no credential exchange; forged callbacks cannot clear cookies",async()=>{
  const html=await landing(new Request(`${origin}/api/assistant/chatgpt/callback?state=wrong&code=wrong`));expect(html.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");expect(await html.text()).toContain("method:'POST'");expect(fetch).not.toHaveBeenCalled();
  const started=await connect(request("/api/assistant/chatgpt"));mocks.jar.set(SIWC_PENDING_COOKIE,started.cookies.get(SIWC_PENDING_COOKIE)!.value);
  mocks.jar.set(SIWC_COOKIE,"synthetic-existing-cookie");
  for(const callbackOrigin of [origin,"https://other.example"]){const result=await callback(request("/api/assistant/chatgpt/callback",{callback:`${origin}/api/assistant/chatgpt/callback?state=wrong&code=wrong`},"POST",callbackOrigin));expect(result.cookies.getAll()).toHaveLength(0);expect(await result.json()).toMatchObject({connected:false});}
  expect(fetch).not.toHaveBeenCalled();
});
it("disconnect invalidates hosted consent; disconnect and owner logout clear both cookies",async()=>{
  const connection_id=randomUUID();state.assistant={consent:{version:1,provider:"chatgpt",model:"synthetic-model",terms_version:"a0-siwc-v1",connection_id,granted:true,confirmed_at:new Date().toISOString()},messages:[]};
  const result=await disconnect(request("/api/assistant/chatgpt",{},"DELETE"));expect(state.assistant.consent!.granted).toBe(false);expect(state.assistant.consent!.version).toBe(2);expect(result.cookies.get(SIWC_COOKIE)?.maxAge).toBe(0);
  expect(result.cookies.get(SIWC_PENDING_COOKIE)?.maxAge).toBe(0);
  const out=await logout(request("/api/auth/logout"));for(const name of [SESSION_COOKIE,SIWC_COOKIE,SIWC_PENDING_COOKIE])expect(out.cookies.get(name)?.maxAge).toBe(0);
});
it("logout deletes credentials without touching the database but rejects cross-site logout",async()=>{
  mocks.store.mockImplementation(()=>{throw new Error("Synthetic database failure");});
  const out=await logout(request("/api/auth/logout"));expect(out.status).toBe(200);expect(mocks.store).not.toHaveBeenCalled();
  for(const name of [SESSION_COOKIE,SIWC_COOKIE,SIWC_PENDING_COOKIE])expect(out.cookies.get(name)?.maxAge).toBe(0);
  const rejected=await logout(request("/api/auth/logout",{},"POST","https://other.example"));expect(rejected.status).toBe(403);expect(rejected.cookies.getAll()).toHaveLength(0);
});
it("hosted consent and candidate application cannot bypass connection checks via commands",async()=>{
  const connection_id=randomUUID(),id=randomUUID();
  const grant={kind:"assistant.consent",operation_key:randomUUID(),expected_version:0,payload:{provider:"chatgpt",model:"synthetic-model",terms_version:"a0-siwc-v1",connection_id,granted:true}};
  expect((await command(request("/api/commands",grant))).status).toBe(503);expect(mocks.execute).not.toHaveBeenCalled();
  state.assistant={consent:null,messages:[{id,provider:"chatgpt",model:"synthetic-model",connection_id} as never]};
  const apply={kind:"assistant.apply",operation_key:randomUUID(),expected_version:0,payload:{id,candidate_version:1,input_revision:0,consent_version:1,confirmed:true}};
  expect((await command(request("/api/commands",apply))).status).toBe(503);expect(mocks.execute).not.toHaveBeenCalled();
});
