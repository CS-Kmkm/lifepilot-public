import { describe, expect, it } from "vitest";
import { assertSameOrigin, checkPassword, createSession, verifySession } from "./session";
const config = {password:"owner-password",secret:"a".repeat(64),localDevelopment:false};
describe("owner authentication",()=>{
  it("validates password and rejects malformed candidates",()=>{expect(checkPassword("owner-password",config)).toBe(true);expect(checkPassword("wrong",config)).toBe(false);expect(checkPassword(null,config)).toBe(false);});
  it("rejects changed, expired, and another secret's sessions",()=>{
    const session=createSession(config,1000);expect(verifySession(session,config,2000)).toBe("lifepilot-owner");
    expect(verifySession(session+"x",config,2000)).toBeNull();expect(verifySession(session,config,40000000)).toBeNull();
    expect(verifySession(session,{...config,secret:"b".repeat(64)},2000)).toBeNull();
  });
  it("rejects cross-site mutations and missing origins",()=>{
    expect(()=>assertSameOrigin(new Request("http://localhost/api/commands",{headers:{origin:"https://evil.invalid"}}))).toThrow();
    expect(()=>assertSameOrigin(new Request("http://localhost/api/commands"))).toThrow();
    expect(()=>assertSameOrigin(new Request("http://localhost/api/commands",{headers:{origin:"http://localhost"}}))).not.toThrow();
    expect(()=>assertSameOrigin(new Request("http://localhost:3000/api/commands",{headers:{host:"127.0.0.1:3000",origin:"http://127.0.0.1:3000"}}))).not.toThrow();
    expect(()=>assertSameOrigin(new Request("http://localhost:3000/api/commands",{headers:{host:"127.0.0.1:3000",origin:"http://localhost:3000"}}))).toThrow();
  });
});
