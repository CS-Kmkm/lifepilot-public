import { afterEach, describe, expect, it } from "vitest";
import { EmbeddedPostgresStore } from "./store";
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
