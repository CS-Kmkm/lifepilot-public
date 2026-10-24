import { afterEach, expect, it, vi } from "vitest";
import { finishSiwc, readSiwcSession, siwcBinding, siwcConfig, startSiwc, type SiwcConfig } from "../src/platform/siwc";
import { siwcInfer } from "../src/platform/siwc-inference";
import { assistantProviders } from "../src/platform/assistant-providers";
import { assistantCommands } from "../src/contracts/assistant";
import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
const now=Date.now(),binding=siwcBinding("synthetic-app-session");
const config:SiwcConfig={client:"oaiapp_synthetic",model:"synthetic-model",origin:"https://synthetic.example",secret:"synthetic-cookie-secret".repeat(3)};
const env={LIFEPILOT_SIWC_ENABLED:"1",LIFEPILOT_SIWC_HOSTED_APPROVED:"1",LIFEPILOT_SIWC_COOKIE_APPROVED:"1",LIFEPILOT_SIWC_USAGE_CONFIRMED:"1",
  LIFEPILOT_SIWC_CLIENT_ID:config.client,LIFEPILOT_SIWC_MODEL:config.model,LIFEPILOT_APP_ORIGIN:config.origin,LIFEPILOT_SESSION_SECRET:config.secret};
afterEach(()=>vi.unstubAllGlobals());
async function flow(){const start=await startSiwc(config,binding,now),authorize=new URL(start.url),callback=new URL(`${config.origin}/api/assistant/chatgpt/callback`);
  callback.search=new URLSearchParams({state:authorize.searchParams.get("state")!,code:"synthetic-code"}).toString();
  const data={access_token:"synthetic-access",id_token:"synthetic-id",token_type:"Bearer",scope:"resource.invoke chatgpt.tokens.use.direct",expires_in:3600,refresh_token:"DO_NOT_SAVE_SYNTHETIC_REFRESH"};
  const fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(data)));
  const verifier=vi.fn(async(token:string)=>token==="synthetic-id"?{sub:"synthetic-sub",nonce:authorize.searchParams.get("nonce")!}:{sub:"synthetic-sub",client_id:config.client,scope:data.scope,exp:Math.floor(now/1000)+3600});
  return {start,authorize,callback,data,fetcher,verifier};}
it("requires all hosted gates and fixed HTTPS client configuration; preview cannot activate",()=>{
  expect(siwcConfig({})).toBeNull();expect(siwcConfig(env)).toMatchObject({client:config.client});
  for(const name of ["LIFEPILOT_SIWC_ENABLED","LIFEPILOT_SIWC_HOSTED_APPROVED","LIFEPILOT_SIWC_COOKIE_APPROVED","LIFEPILOT_SIWC_USAGE_CONFIRMED"])expect(siwcConfig({...env,[name]:"0"})).toBeNull();
  expect(siwcConfig({...env,VERCEL:"1",VERCEL_ENV:"preview"})).toBeNull();
  expect(siwcConfig({...env,LIFEPILOT_SIWC_CLIENT_ID:"dynamic_agent_client"})).toBeNull();
  expect(siwcConfig({...env,LIFEPILOT_APP_ORIGIN:"https://synthetic.example/"})).toBeNull();
  expect(assistantProviders({}).find(p=>p.id==="chatgpt")?.available).toBe(false);
});
it("uses PKCE and exact callback, validates grants, seals tokens, and drops renewable credentials",async()=>{
  const f=await flow();expect(f.authorize.searchParams.get("code_challenge_method")).toBe("S256");expect(f.authorize.searchParams.get("scope")).not.toContain("offline_access");
  const result=await finishSiwc(f.callback,f.start.cookie,binding,config,f.fetcher,f.verifier,now);
  const recovered=await readSiwcSession(result.cookie,binding,config,now);expect(recovered?.access_token).toBe("synthetic-access");
  expect(JSON.stringify(recovered)).not.toContain("refresh");expect(result.cookie).not.toContain("synthetic-access");
  const params=new URLSearchParams(f.fetcher.mock.calls[0][1]!.body as string);expect(params.get("redirect_uri")).toBe(`${config.origin}/api/assistant/chatgpt/callback`);
  expect(f.verifier.mock.calls.map(c=>c[0])).toEqual(["synthetic-id","synthetic-access"]);
  expect(await readSiwcSession(result.cookie,siwcBinding("another-login"),config,now)).toBeNull();
  expect(await readSiwcSession(result.cookie,binding,{...config,model:"changed"},now)).toBeNull();
  expect(await readSiwcSession(result.cookie,binding,config,now+3600_001)).toBeNull();
  expect(await readSiwcSession(result.cookie.slice(1),binding,config,now)).toBeNull();
});
it.each(["state","denied","client","expired","binding"])("rejects %s before code exchange",async(which)=>{
  const f=await flow();if(which==="state")f.callback.searchParams.set("state","wrong");if(which==="denied")f.callback.searchParams.set("error","access_denied");if(which==="client")f.callback.searchParams.set("client_id","oaiapp_other");
  await expect(finishSiwc(f.callback,f.start.cookie,which==="binding"?"wrong":binding,config,f.fetcher,f.verifier,which==="expired"?now+600_001:now)).rejects.toBeDefined();expect(f.fetcher).not.toHaveBeenCalled();
});
it.each(["scope","nonce","subject","access-scope"])("rejects invalid %s after exchange",async(which)=>{
  const f=await flow();if(which==="scope")f.fetcher.mockResolvedValue(new Response(JSON.stringify({...f.data,scope:"openid"})));
  const verifier=async(token:string)=>{const value:Record<string,unknown>=await f.verifier(token);if(which==="nonce"&&token==="synthetic-id")value.nonce="wrong";if(which==="subject"&&token==="synthetic-access")value.sub="other";if(which==="access-scope"&&token==="synthetic-access")value.scope="openid";return value;};
  await expect(finishSiwc(f.callback,f.start.cookie,binding,config,f.fetcher,verifier,now)).rejects.toBeDefined();
});
const output={reply:"合成の次の一歩",next_step:"用紙を探す",reason:"短い作業",actions:[]};
// Chunks are produced on demand: enqueuing tens of thousands of small chunks up front makes Node's stream queue,
// not the parser, take seconds (measured on Node 22.18: 72,858 chunks took 11 s queued and 0.2 s pulled).
function stream(events:unknown[],crlf=false,step=7){const raw=events.map(e=>`data: ${JSON.stringify(e)}\n\n`).join(""),bytes=new TextEncoder().encode(crlf?raw.replaceAll("\n","\r\n"):raw);let i=0;
  return new Response(new ReadableStream({pull(c){if(i>=bytes.length)return c.close();c.enqueue(bytes.slice(i,i+step));i+=step;}}),{headers:{"Content-Type":"text/event-stream"}});}
const completed=(value:unknown=output)=>({type:"response.completed",response:{status:"completed",output:[{type:"message",content:[{type:"output_text",text:JSON.stringify(value)}]}]}});
async function session(){const f=await flow();return (await finishSiwc(f.callback,f.start.cookie,binding,config,f.fetcher,f.verifier,now)).session;}
it("uses fixed Responses transport with no tools, paid key, retries or unsupported knobs",async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValue(stream([completed()],true));expect(await siwcInfer(await session(),config.model,"No tools.",{raw_text:"合成相談"},fetcher)).toEqual(output);
  expect(fetcher).toHaveBeenCalledTimes(1);expect(fetcher.mock.calls[0][0]).toBe("https://api.openai.com/v1/responses");
  const body=JSON.parse(fetcher.mock.calls[0][1]!.body as string);expect(body).toMatchObject({store:false,stream:true});
  for(const field of ["tools","temperature","max_output_tokens","previous_response_id"])expect(body).not.toHaveProperty(field);
});
it("parses CRLF and LF frames split at every chunk edge",async()=>{
  for(const crlf of [false,true])for(let step=1;step<=9;step++)expect(await siwcInfer(await session(),config.model,"",{},vi.fn<typeof fetch>().mockResolvedValue(stream([{type:"response.output_text.delta",delta:"合"},completed()],crlf,step)))).toEqual(output);
});
it("accepts a realistic delta envelope larger than 256 KiB and preserves the typed output limit",async()=>{
  const candidate={...output,reply:"合".repeat(3000)};
  const events=[...Array.from({length:3000},(_,sequence_number)=>({type:"response.output_text.delta",item_id:"synthetic-response-item-with-envelope",output_index:0,content_index:0,sequence_number,delta:"合"})),completed(candidate)];
  await expect(siwcInfer(await session(),config.model,"No tools.",{},vi.fn<typeof fetch>().mockResolvedValue(stream(events)))).resolves.toEqual(candidate);
});
it.each(["failed","incomplete","interrupted","invalid","large"])("does not publish %s output",async(which)=>{
  const events=which==="failed"?[{type:"response.failed",response:{error:{code:"subscription_sharing_usage_limit_exceeded"}}}]:which==="incomplete"?[{type:"response.incomplete"}]:which==="interrupted"?[{type:"response.output_text.delta",delta:JSON.stringify(output)}]:[completed(which==="large"?{...output,reply:"x".repeat(300000)}:{...output,actions:[{kind:"data.clear"}]})];
  await expect(siwcInfer(await session(),config.model,"No tools.",{},vi.fn<typeof fetch>().mockResolvedValue(stream(events)))).rejects.toBeDefined();
});
it("stops expired sessions and oversized context before sending",async()=>{
  const fetcher=vi.fn<typeof fetch>(),s=await session();
  await expect(siwcInfer({...s,expires_at:Date.now()},config.model,"",{},fetcher)).rejects.toMatchObject({code:"assistant_auth"});
  await expect(siwcInfer(s,config.model,"",{raw_text:"x".repeat(65537)},fetcher)).rejects.toBeDefined();expect(fetcher).not.toHaveBeenCalled();
});
it("keeps the sanitized assistant error when the response body errors during reading and cancellation",async()=>{
  const broken=new Response(new ReadableStream({start(controller){controller.error(new Error("Synthetic stream error"));}}),{headers:{"Content-Type":"text/event-stream"}});
  await expect(siwcInfer(await session(),config.model,"",{},vi.fn<typeof fetch>().mockResolvedValue(broken))).rejects.toMatchObject({code:"assistant_provider"});
});
it("requires versioned hosted consent and connection binding while accepting legacy local consent",()=>{
  const command={kind:"assistant.consent",operation_key:randomUUID(),expected_version:0,payload:{provider:"chatgpt",model:config.model,terms_version:"a0-siwc-v1",granted:true}};
  expect(assistantCommands[0].safeParse(command).success).toBe(false);
  expect(assistantCommands[0].safeParse({...command,payload:{...command.payload,connection_id:randomUUID()}}).success).toBe(true);
  expect(assistantCommands[0].safeParse({...command,payload:{provider:"local",model:"synthetic",terms_version:"a0-v1",granted:true}}).success).toBe(true);
});
it("verifies real signed JWTs and rejects a mismatched signature using only synthetic JWKS",async()=>{
  const f=await flow(),pair=await generateKeyPair("RS256"),jwk=await exportJWK(pair.publicKey);
  const sign=async(audience:string,extra:Record<string,unknown>,privateKey=pair.privateKey)=>new SignJWT(extra).setProtectedHeader({alg:"RS256",kid:"synthetic-jwk"}).setIssuer("https://auth.openai.com").setSubject("synthetic-sub").setAudience(audience).setIssuedAt(Math.floor(now/1000)).setExpirationTime(Math.floor(now/1000)+3600).sign(privateKey);
  const id=await sign(config.client,{nonce:f.authorize.searchParams.get("nonce")}),access=await sign("https://api.openai.com/v1",{client_id:config.client,scope:f.data.scope});
  vi.stubGlobal("fetch",vi.fn<typeof fetch>().mockImplementation(async()=>new Response(JSON.stringify({keys:[{...jwk,kid:"synthetic-jwk",alg:"RS256",use:"sig"}]}))));
  const exchange=vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({...f.data,id_token:id,access_token:access})));
  await expect(finishSiwc(f.callback,f.start.cookie,binding,config,exchange,undefined,now)).resolves.toHaveProperty("cookie");
  const other=await generateKeyPair("RS256");exchange.mockResolvedValue(new Response(JSON.stringify({...f.data,id_token:await sign(config.client,{nonce:f.authorize.searchParams.get("nonce")},other.privateKey),access_token:access})));
  await expect(finishSiwc(f.callback,f.start.cookie,binding,config,exchange,undefined,now)).rejects.toBeDefined();
  for(const token of [await sign("wrong-audience",{nonce:f.authorize.searchParams.get("nonce")}),await new SignJWT({nonce:f.authorize.searchParams.get("nonce")}).setProtectedHeader({alg:"RS256",kid:"synthetic-jwk"}).setIssuer("https://wrong.example").setSubject("synthetic-sub").setAudience(config.client).setIssuedAt().setExpirationTime("1h").sign(pair.privateKey)]) {
    exchange.mockResolvedValue(new Response(JSON.stringify({...f.data,id_token:token,access_token:access})));
    await expect(finishSiwc(f.callback,f.start.cookie,binding,config,exchange,undefined,now)).rejects.toBeDefined();
  }
});
