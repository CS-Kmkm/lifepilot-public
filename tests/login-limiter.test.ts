import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store, PgLp2Store } from "@/lp2/store";
import { dropTestDatabase } from "./postgres-database";

const password = "synthetic-limiter-password";
type Post = (request: Request) => Promise<Response>;
const context = vi.hoisted(() => ({ store: undefined as unknown }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => ({ store: context.store }) }));
const attempt = (POST: Post, candidate: string) => POST(new Request("http://127.0.0.1:3000/api/auth/login", { method: "POST",
  headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" }, body: JSON.stringify({ password: candidate }) }));

describe("owner login limiter", () => {
  // An in-memory LP2 store keeps any configured database untouched.
  let store: EmbeddedLp2Store;
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("LIFEPILOT_PASSWORD", password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", "s".repeat(64));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-06T00:00:00Z"));
    store = new EmbeddedLp2Store(); await store.initialize(); context.store = store;
  });
  afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); context.store = undefined; await store.close(); });

  // The browser helper waits out this limit, so pin the limit itself here. Twelve deliberately slow password checks can exceed the 5s default under full-suite load.
  it("accepts ten attempts per minute, counting correct ones, then accepts again after the window", async () => {
    const { POST } = await import("@/app/api/auth/login/route");
    for (let i = 0; i < 10; i++) expect((await attempt(POST, i % 2 ? password : "wrong")).status).toBe(i % 2 ? 200 : 401);
    expect((await attempt(POST, password)).status).toBe(429);
    vi.setSystemTime(new Date("2026-10-06T00:01:01Z"));
    expect((await attempt(POST, password)).status).toBe(200);
  }, 30000);

  // Serverless instances load the route separately; the limit must live in the shared database, not module memory.
  it("shares one limit between independently loaded route instances, including concurrent attempts", async () => {
    const first = (await import("@/app/api/auth/login/route")).POST;
    vi.resetModules();
    const second = (await import("@/app/api/auth/login/route")).POST;
    expect(second).not.toBe(first);
    const statuses = await Promise.all(Array.from({ length: 14 }, (_, i) => attempt(i % 2 ? first : second, "wrong").then(r => r.status)));
    expect(statuses.filter(s => s === 401)).toHaveLength(10);
    expect(statuses.filter(s => s === 429)).toHaveLength(4);
    expect((await attempt(first, password)).status).toBe(429);
  }, 30000);

  it("keeps the window outside owner scopes", async () => {
    const { POST } = await import("@/app/api/auth/login/route");
    await attempt(POST, "wrong");
    expect((await store.query("probe", "SELECT owner_id FROM lp2.owner_scopes")).rows).toEqual([]);
    expect((await store.query<{ count: number }>("probe", "SELECT jsonb_array_length(attempts) AS count FROM lp2.rate_limits")).rows).toEqual([{ count: 1 }]);
  });
});

describe("owner login limiter on PostgreSQL", () => {
  const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
  it.skipIf(!url)("admits exactly the limit when separate pools race on real PostgreSQL", async () => {
    const admin = new Pool({ connectionString: url, max: 1 });
    const name = `lifepilot_lp2_limiter_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const target = new URL(url!); target.pathname = `/${name}`;
    const stores = [0, 1].map(() => new PgLp2Store(new Pool({ connectionString: target.toString(), max: 4 })));
    try {
      await stores[0].initialize(); await stores[1].initialize();
      const now = Date.parse("2026-10-06T00:00:00Z");
      const results = await Promise.all(Array.from({ length: 14 }, (_, i) => stores[i % 2].consumeAttempt("login:synthetic", now, 10, 60_000)));
      expect(results.filter(Boolean)).toHaveLength(10);
    } finally {
      await Promise.all(stores.map(store => store.close()));
      await dropTestDatabase(admin, name); await admin.end();
    }
  }, 60_000);
});
