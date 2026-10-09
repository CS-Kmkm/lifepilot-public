import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { createHash } from "node:crypto";
import { emptyState, type AppState } from "@/contracts/domain";
import { EmbeddedPostgresStore, mutateState, postgresPoolConfig } from "./store";
import { applicationTables, schemaSql } from "./schema";
const stores: EmbeddedPostgresStore[]=[];
afterEach(async()=>{await Promise.all(stores.splice(0).map(s=>s.close()));});
function create(){const s=new EmbeddedPostgresStore();stores.push(s);return s;}
describe("embedded PostgreSQL transactions",()=>{
  it("isolates owners and rolls back all fields when callback fails",async()=>{
    const store=create();await store.transact("a",s=>{s.revision=1;s.timezone="UTC";});
    await expect(store.transact("a",s=>{s.revision=2;s.timezone="Asia/Tokyo";throw new Error("abort");})).rejects.toThrow("abort");
    expect((await store.read("a")).revision).toBe(1);expect((await store.read("a")).timezone).toBe("UTC");expect((await store.read("b")).revision).toBe(0);
  },30000);
  it("serializes concurrent aggregate changes without losing an update",async()=>{
    const store=create();await Promise.all(Array.from({length:8},()=>store.transact("a",async s=>{await Promise.resolve();s.revision++;})));
    expect((await store.read("a")).revision).toBe(8);
  },30000);
});
describe("state row writes",()=>{
  async function withDb(run:(db:import("@electric-sql/pglite").PGlite)=>Promise<void>){const {PGlite}=await import("@electric-sql/pglite");const db=new PGlite();try{await db.exec(schemaSql);await run(db);}finally{await db.close();}}
  const xmin=async(db:import("@electric-sql/pglite").PGlite)=>(await db.query<{xmin:string}>("SELECT xmin::text AS xmin FROM lifepilot_state WHERE owner_id='a'")).rows[0].xmin;
  it("leaves the row untouched when the work changes nothing, so reads create no dead tuples",async()=>{
    await withDb(async db=>{
      await db.transaction(tx=>mutateState(tx,"a",s=>{s.revision=1;}));const written=await xmin(db);
      expect((await db.transaction(tx=>mutateState(tx,"a",()=>"read"))).written).toBe(false);
      expect(await xmin(db)).toBe(written);
      expect((await db.transaction(tx=>mutateState(tx,"a",s=>{s.revision=2;}))).written).toBe(true);
      expect(await xmin(db)).not.toBe(written);
    });
  },30000);
  it("moves originals that the first pilot kept inside the state row into original storage",async()=>{
    await withDb(async db=>{
      const bytes=Buffer.from([255,216,255,1,2,3]),sha256=createHash("sha256").update(bytes).digest("hex");
      const state={...emptyState(),receipts:[{original:{name:"a.jpg",mime:"image/jpeg",sha256,base64:bytes.toString("base64")}}]};
      await db.query("INSERT INTO lifepilot_state (owner_id, state) VALUES ('a', $1::jsonb)",[JSON.stringify(state)]);
      await db.transaction(tx=>mutateState(tx,"a",()=>undefined));
      const stored=(await db.query<{state:AppState}>("SELECT state FROM lifepilot_state WHERE owner_id='a'")).rows[0].state;
      expect(stored.receipts![0].original).toEqual({name:"a.jpg",mime:"image/jpeg",sha256,size:6});
      const row=(await db.query<{bytes:Uint8Array}>("SELECT bytes FROM lifepilot_receipt_originals WHERE owner_id='a' AND sha256=$1",[sha256])).rows[0];
      expect(Buffer.from(row.bytes).equals(bytes)).toBe(true);
    });
  },30000);
});
describe("shared attempt limiter",()=>{
  it("admits exactly the limit under concurrency, keys independently and reopens after the window",async()=>{
    const store=create(),now=Date.parse("2026-10-06T00:00:00Z");
    const results=await Promise.all(Array.from({length:15},()=>store.consumeAttempt("login:a",now,10,60000)));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await store.consumeAttempt("login:b",now,10,60000)).toBe(true);
    expect(await store.consumeAttempt("login:a",now+60000,10,60000)).toBe(false);
    expect(await store.consumeAttempt("login:a",now+60001,10,60000)).toBe(true);
  },30000);
});
describe("schema hardening",()=>{
  it("enables row level security on every table and stays idempotent",async()=>{
    const {PGlite}=await import("@electric-sql/pglite");const db=new PGlite();
    try {
      await db.exec(schemaSql);await db.exec(schemaSql);
      const result=await db.query<{relname:string;relrowsecurity:boolean}>("SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY($1::text[])",[[...applicationTables]]);
      expect(result.rows.map(r=>r.relname).sort()).toEqual([...applicationTables].sort());
      expect(result.rows.every(r=>r.relrowsecurity)).toBe(true);
    } finally {await db.close();}
  },30000);
});
describe("PostgreSQL pool configuration",()=>{
  const remote="postgresql://synthetic:synthetic-only@db.example.test:6543/postgres";
  // pg lets URL parameters override the explicit ssl option, so assert what a client would actually use.
  const effective=(config:pg.PoolConfig)=>{const params=(new pg.Client(config) as unknown as {connectionParameters:{host:string;ssl:unknown}}).connectionParameters;return {host:params.host,ssl:params.ssl};};
  it("keeps local connections as given and caps the pool at two by default",()=>{
    const local="postgresql://synthetic:synthetic-only@127.0.0.1:5432/lifepilot_ci";
    expect(postgresPoolConfig(local,{})).toEqual({max:2,connectionTimeoutMillis:5000,idleTimeoutMillis:30000,connectionString:local});
    expect(postgresPoolConfig(remote,{LIFEPILOT_DB_POOL_MAX:"4"}).max).toBe(4);
    expect(()=>postgresPoolConfig(remote,{LIFEPILOT_DB_POOL_MAX:"0"})).toThrow("LIFEPILOT_DB_POOL_MAX");
    expect(()=>postgresPoolConfig("not a url",{})).toThrow("postgres:// URL");
  });
  it("always verifies TLS for remote hosts whatever TLS parameters the URL carries",()=>{
    for(const query of ["","?sslmode=require","?sslmode=no-verify","?ssl=no-verify","?uselibpqcompat=true&sslmode=require","?uselibpqcompat=true","?sslmode=","?sslmode=disable","?ssl=false","?sslrootcert=system&sslmode=verify-full","?application_name=lifepilot"]){
      const config=postgresPoolConfig(`${remote}${query}`,{});
      expect(config.connectionString).not.toMatch(/ssl|libpq/);
      expect(effective(config)).toEqual({host:"db.example.test",ssl:{rejectUnauthorized:true}});
    }
  });
  it("refuses URL parameters that can move the effective host or are not understood",()=>{
    for(const query of ["?host=localhost&host=evil.example.test","?host=127.0.0.1","?hostaddr=10.0.0.1","?port=5432","?options=-c%20search_path%3Dpublic"]) expect(()=>postgresPoolConfig(`${remote}${query}`,{})).toThrow("DATABASE_URL");
    expect(()=>postgresPoolConfig("postgresql://synthetic:synthetic-only@localhost:5432/lifepilot_ci?host=evil.example.test",{})).toThrow("DATABASE_URL");
  });
  it("pins a supplied CA with verification, accepting one-line PEM values",()=>{
    const pem="-----BEGIN CERTIFICATE-----\nsynthetic\n-----END CERTIFICATE-----";
    const config=postgresPoolConfig(`${remote}?sslmode=no-verify`,{LIFEPILOT_DATABASE_CA:pem.replace(/\n/g,"\\n")});
    expect(config.connectionString).toBe(remote);
    expect(effective(config)).toEqual({host:"db.example.test",ssl:{ca:pem,rejectUnauthorized:true}});
  });
});
