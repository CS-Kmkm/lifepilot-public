import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const password = "synthetic-limiter-password";
type Post = (request: Request) => Promise<Response>;
const attempt = (POST: Post, candidate: string) => POST(new Request("http://127.0.0.1:3000/api/auth/login", { method: "POST",
  headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" }, body: JSON.stringify({ password: candidate }) }));

describe("owner login limiter", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("LIFEPILOT_PASSWORD", password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", "s".repeat(64));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-06T00:00:00Z"));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  // The browser helper waits out this limit, so pin the limit itself here. Twelve deliberately slow password checks can exceed the 5s default under full-suite load.
  it("accepts ten attempts per minute, counting correct ones, then accepts again after the window", async () => {
    const { POST } = await import("@/app/api/auth/login/route");
    for (let i = 0; i < 10; i++) expect((await attempt(POST, i % 2 ? password : "wrong")).status).toBe(i % 2 ? 200 : 401);
    expect((await attempt(POST, password)).status).toBe(429);
    vi.setSystemTime(new Date("2026-10-06T00:01:01Z"));
    expect((await attempt(POST, password)).status).toBe(200);
  }, 30000);
});
