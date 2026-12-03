import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { createSession } from "@/platform/auth/session";
const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { GET } from "@/app/api/lp2/today/route";

// #213: GET /api/lp2/today validates its two parameters strictly, like the other Home reads.
const store = new EmbeddedLp2Store(), origin = "http://localhost:3000";
const config = { password: "synthetic-local", secret: "synthetic-today-query-".repeat(3), localDevelopment: true };
const get = (query: string, base = origin) => GET(new Request(`${base}/api/lp2/today?${query}`));
beforeAll(() => store.initialize(), 120000);
beforeEach(() => { vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret); context.cookie = createSession(config); context.runtime = { store }; });
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

it("requires a session and a same-origin request, and creates no owner scope when refused", async () => {
  context.cookie = undefined;
  expect((await get("date=2026-10-20&tz=Asia%2FTokyo")).status).toBe(401);
  context.cookie = createSession(config);
  expect((await get("date=2026-10-20&tz=Asia%2FTokyo", "https://foreign.example")).status).toBe(403);
  expect((await store.query("lifepilot-owner", "SELECT owner_id FROM lp2.owner_scopes")).rows).toEqual([]);
});

it("refuses missing, unknown, repeated and malformed parameters with 422", async () => {
  for (const bad of ["", "date=2026-10-20", "tz=Asia%2FTokyo", "date=2026-10-20&tz=Asia%2FTokyo&date=2026-10-21", "date=2026-10-20&tz=Asia%2FTokyo&tz=UTC",
    "date=2026-10-20&tz=Asia%2FTokyo&owner_id=foreign", "date=2026-10-20&tz=Asia%2FTokyo&limit=5", "date=2026-02-30&tz=Asia%2FTokyo", "date=2200-01-01&tz=Asia%2FTokyo",
    "date=20261020&tz=Asia%2FTokyo", "date=2026-10-20&tz=Mars%2FBase", "id=bad", `id=${crypto.randomUUID()}`]) {
    const response = await get(bad);
    expect(response.status, bad).toBe(422);
    expect(Object.keys(await response.json()).sort(), bad).toEqual(["code", "message", "request_id"]);
  }
});

it("answers an empty day with empty rows, a zero review count and no cache", async () => {
  const response = await get("date=2026-10-20&tz=Asia%2FTokyo");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ date: "2026-10-20", timezone: "Asia/Tokyo", restricted: false, review: { count: 0 },
    schedules: { items: [], has_more: false }, tasks: { items: [], has_more: false }, habits: { items: [], has_more: false }, chores: { items: [], has_more: false }, bills: { items: [], has_more: false } });
});
