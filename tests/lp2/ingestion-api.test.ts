import {randomUUID as key} from 'node:crypto';
import {beforeAll,afterAll,beforeEach,it,expect,vi} from 'vitest';
import {EmbeddedLp2Store} from '../../src/lp2/store';
import {Lp2IngestionService} from '../../src/lp2/ingestion';
import {createSession} from '../../src/platform/auth/session';
const context=vi.hoisted(()=>({cookie:undefined as string|undefined,runtime:undefined as unknown}));
vi.mock('next/headers',()=>({cookies:async()=>({get:()=>context.cookie?{value:context.cookie}:undefined})}));
vi.mock('@/lp2/runtime',()=>({getLp2Runtime:async()=>context.runtime}));
import {POST as command} from '../../src/app/api/lp2/commands/route';
import {GET,POST as preview} from '../../src/app/api/lp2/ingestion/route';
import {GET as targets} from '../../src/app/api/lp2/ingestion-targets/route';
const origin='http://localhost:3000',config={password:'synthetic-local',secret:'synthetic-ingestion-http-'.repeat(3),localDevelopment:true},store=new EmbeddedLp2Store();
beforeAll(()=>store.initialize(),120000);beforeEach(()=>{vi.stubEnv('LIFEPILOT_PASSWORD',config.password);vi.stubEnv('LIFEPILOT_SESSION_SECRET',config.secret);context.cookie=createSession(config);context.runtime={store,ingestion:new Lp2IngestionService(store)};});afterAll(async()=>{vi.unstubAllEnvs();await store.close();});
const request=(kind:string,payload:object)=>new Request(`${origin}/api/lp2/commands`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({kind,payload:{operation_key:key(),...payload}})});
it('authenticates every read, binds owner server-side, validates source permission and replays through HTTP',async()=>{
  context.cookie=undefined;expect((await GET(new Request(`${origin}/api/lp2/ingestion`))).status).toBe(401);expect((await targets(new Request(`${origin}/api/lp2/ingestion-targets`))).status).toBe(401);context.cookie=createSession(config);
  const created=await command(request('ingestion.connection.save',{expected_revisions:[],name:'手入力',method:'manual',authorized:true,auto_apply:false,external_send:false}));expect(created.status).toBe(200);const connection=await created.json();
  expect((await command(request('ingestion.receive',{owner_id:'foreign'}))).status).toBe(422);
  const body={kind:'ingestion.receive',payload:{operation_key:key(),expected_revisions:[],connection_id:connection.id,external_id:'http-r1',source_revision:'1',raw_text:'米500円',observed_on:null,candidate:{kind:'purchase',content:{title:'HTTP買い物',purchased_on:null,lines:[{name:'米',unit:'袋',product_kind:'material',quantity:1,amount:500,domains:['food'],stock_effect:'none'}]}}}};
  const send=()=>command(new Request(`${origin}/api/lp2/commands`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)}));
  const response=await send();expect(response.status).toBe(200);const item=await response.json();expect(await(await send()).json()).toEqual(item);
  const p=await preview(new Request(`${origin}/api/lp2/ingestion`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({source_item_id:item.id})}));expect(p.status).toBe(200);const diff=await p.json();expect(diff.effects[0]).toContain('支出');
  const apply=await command(request('ingestion.apply',{source_item_id:item.id,expected_revisions:diff.refs,preview_digest:diff.digest}));expect(apply.status).toBe(200);
  const read=await GET(new Request(`${origin}/api/lp2/ingestion?id=${item.id}`));expect((await read.json()).effects.some((e:{href:string|null})=>e.href?.startsWith("/records/purchase/"))).toBe(true);
  const list=await GET(new Request(`${origin}/api/lp2/ingestion?kind=connections&limit=1`));const page=await list.json();expect(page.total_count).toBeGreaterThan(0);expect(page.items).toHaveLength(1);
  expect((await GET(new Request(`${origin}/api/lp2/ingestion?kind=items&kind=rules`))).status).toBe(422);
});

it('dispatches reversible source reconciliation through authenticated commands while preserving history',async()=>{
  const response=await command(request('ingestion.connection.save',{expected_revisions:[],name:'照合解除HTTP',method:'manual',authorized:true,auto_apply:false,external_send:false}));
  expect(response.status).toBe(200);const connection=await response.json(),external=key();
  const receive=async(revision:string)=>{const r=await command(request('ingestion.receive',{expected_revisions:[],connection_id:connection.id,external_id:external,source_revision:revision,raw_text:`HTTP-${revision}`,observed_on:null,candidate:{kind:'purchase',content:{title:'照合HTTP',purchased_on:null,lines:[{name:'米',unit:'袋',product_kind:'material',quantity:1,amount:500,domains:['food'],stock_effect:'none'}]}}}));expect(r.status).toBe(200);return r.json();};
  const diff=async(id:string)=>{const r=await preview(new Request(`${origin}/api/lp2/ingestion`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({source_item_id:id})}));expect(r.status).toBe(200);return r.json();};
  const first=await receive('1'),p=await diff(first.id);
  expect((await command(request('ingestion.apply',{source_item_id:first.id,expected_revisions:p.refs,preview_digest:p.digest,acknowledge_similar:true}))).status).toBe(200);
  const second=await receive('2'),q=await diff(second.id);
  expect((await command(request('ingestion.link',{source_item_id:second.id,expected_revisions:q.refs,preview_digest:q.digest}))).status).toBe(200);
  const linked=await(await GET(new Request(`${origin}/api/lp2/ingestion?id=${second.id}`))).json();
  expect((await command(request('ingestion.unlink',{source_item_id:second.id,expected_revisions:[linked.ref]}))).status).toBe(200);
  const undone=await(await GET(new Request(`${origin}/api/lp2/ingestion?id=${second.id}`))).json();
  expect(undone.state).toBe('needs_review');expect(undone.links).toEqual([]);expect(undone.link_history.length).toBeGreaterThan(0);expect(undone.link_decisions.map((d:{action:string})=>d.action)).toEqual(['link','unlink']);
});

