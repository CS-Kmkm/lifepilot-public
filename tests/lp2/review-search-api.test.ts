import { beforeAll, afterAll, beforeEach, it, expect, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { createSession } from "@/platform/auth/session";
const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { GET as search } from "@/app/api/lp2/search/route";
import { GET as review } from "@/app/api/lp2/review/route";
import { GET as deadlines } from "@/app/api/lp2/deadlines/route";
const store = new EmbeddedLp2Store(), origin = "http://localhost:3000";
const config = { password: "synthetic-local", secret: "synthetic-review-search-".repeat(3), localDevelopment: true };
const routes = [[search, "search", ""], [review, "review", "anchor=2026-10-20&period=week"], [deadlines, "deadlines", "from=2026-10-20&to=2026-10-20"]] as const;
beforeAll(() => store.initialize(), 120000);
beforeEach(() => { vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret); context.cookie = createSession(config); context.runtime = { store }; });
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });
it("requires authentication and rejects ambiguous queries/forged owners without creating an owner scope", async () => {
  for (const [get, path, good] of routes) {
    context.cookie = undefined;
    expect((await get(new Request(`${origin}/api/lp2/${path}?${good}`))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await get(new Request(`https://foreign.example/api/lp2/${path}?${good}`))).status).toBe(403);
    for (const bad of ["owner_id=foreign", "unknown=1", "limit=1&limit=2", "id=bad"]) expect((await get(new Request(`${origin}/api/lp2/${path}?${good}&${bad}`))).status).toBe(422);
    const response = await get(new Request(`${origin}/api/lp2/${path}?${good}`));
    expect(response.status, await response.clone().text()).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect((await store.query("lifepilot-owner", "SELECT owner_id FROM lp2.owner_scopes")).rows).toEqual([]);
});
it("rejects malformed dates, unknown types, excessive deadline ranges and malformed cursors", async () => {
  for (const bad of ["from=2026-02-30", "type=not_a_record", "limit=101", "undated=maybe", "cursor=%25"]) expect((await search(new Request(`${origin}/api/lp2/search?${bad}`))).status).toBe(422);
  expect((await review(new Request(`${origin}/api/lp2/review?anchor=2026-10-20&period=year`))).status).toBe(422);
  expect((await deadlines(new Request(`${origin}/api/lp2/deadlines?from=2026-01-01&to=2028-01-01`))).status).toBe(422);
  expect((await search(new Request(`${origin}/api/lp2/search?q=&type=&certainty=&context=&from=&to=`))).status).toBe(200);
});
