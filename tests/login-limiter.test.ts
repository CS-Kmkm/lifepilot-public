import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedPostgresStore, type ManagedStore } from "@/platform/database/store";

const password = "synthetic-limiter-password";
type Post = (request: Request) => Promise<Response>;
const runtime = globalThis as typeof globalThis & { lifePilotStore?: ManagedStore };
const attempt = (POST: Post, candidate: string) => POST(new Request("http://127.0.0.1:3000/api/auth/login", { method: "POST",
  headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" }, body: JSON.stringify({ password: candidate }) }));

describe("owner login limiter", () => {
  // An in-memory store keeps the developer's .data directory and any configured DATABASE_URL untouched.
  let store: EmbeddedPostgresStore;
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("LIFEPILOT_PASSWORD", password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", "s".repeat(64));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-06T00:00:00Z"));
    store = new EmbeddedPostgresStore(); runtime.lifePilotStore = store;
  });
  afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); delete runtime.lifePilotStore; await store.close(); });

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
});
