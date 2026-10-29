import { describe, expect, it } from "vitest";
import pg from "pg";
import { postgresPoolConfig } from "./connection";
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
