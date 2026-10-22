import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2HealthService } from "@/lp2/health";
import { Lp2ActivityService } from "@/lp2/activity";
import { createSession } from "@/platform/auth/session";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as sleep } from "@/app/api/lp2/sleep/route";
import { GET as measurements } from "@/app/api/lp2/measurements/route";

const store = new EmbeddedLp2Store();
const config = { password: "synthetic-health", secret: "synthetic-health-session-".repeat(3), localDevelopment: true };
const get = (path: string) => new Request(`http://localhost:3000/api/lp2/${path}`);
const command = (kind: string, payload: unknown, origin = "http://localhost:3000") => POST(new Request("http://localhost:3000/api/lp2/commands", {
  method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ kind, payload }),
}));
const period = "from=2026-10-16&to=2026-10-16&tz=Asia%2FTokyo";
beforeAll(async () => { await store.initialize(); context.runtime = { health: new Lp2HealthService(store), activities: new Lp2ActivityService(store) }; });
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("authenticated sleep and measurement API", () => {
  it("validates auth, origin and exact query before returning any owner facts", async () => {
    context.cookie = undefined;
    expect((await sleep(get(`sleep?${period}`))).status).toBe(401);
    expect((await measurements(get(`measurements?${period}`))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await command("sleep.create", {}, "https://foreign.example")).status).toBe(403);
    for (const query of ["id=bad", `id=${randomUUID()}&limit=1`, `${period}&from=2026-10-16`, `${period}&owner=other`, `${period}&limit=1e2`, `${period}&metric=condition`]) {
      expect((await sleep(get(`sleep?${query}`))).status).toBe(422);
    }
    expect((await measurements(get(`measurements?${period}&metric=other`))).status).toBe(422);
    expect((await measurements(get(`measurements?id=${randomUUID()}`))).status).toBe(404);
  });

  it("stores one sleep with canonical bed, replays, corrects with complete refs and cancels both", async () => {
    const payload = { operation_key: randomUUID(), sleep_date: "2026-10-16", timezone: "Asia/Tokyo", sleep_minutes: 420, quality: null, note: null,
      bed: { kind: "interval", start: "2026-10-15T23:00:00+09:00", end: "2026-10-16T07:00:00+09:00", timezone: "Asia/Tokyo" } };
    const response = await command("sleep.create", payload); expect(response.status).toBe(200);
    const created = await response.json();
    expect(await (await command("sleep.create", payload)).json()).toEqual(created);
    const detail = await (await sleep(get(`sleep?id=${created.sleep_id}`))).json();
    expect(detail.sleep).toMatchObject({ sleep_minutes: 420, quality: null });
    expect(detail.bed.activity.time.minutes).toBe(480);
    expect(JSON.stringify(detail)).not.toContain('"owner_id"');
    const list = await (await sleep(get(`sleep?${period}&limit=1`))).json();
    expect(list.summary).toMatchObject({ sleep_minutes_known: 420, quality_unknown_count: 1, bed_interval_union_minutes: 480 });
    expect((await command("sleep.correct", { ...payload, operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: [detail.refs[0]], sleep_minutes: 430 })).status).toBe(409);
    expect((await command("sleep.correct", { ...payload, operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: detail.refs, sleep_minutes: 430 })).status).toBe(200);
    const revised = await (await sleep(get(`sleep?id=${created.sleep_id}`))).json();
    expect(revised.sleep.id).toBe(created.sleep_id); expect(revised.sleep.sleep_minutes).toBe(430);
    expect((await command("sleep.cancel", { operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: revised.refs })).status).toBe(200);
    const cancelled = await (await sleep(get(`sleep?id=${created.sleep_id}`))).json();
    expect(cancelled.sleep.status).toBe("cancelled"); expect(cancelled.bed.activity.status).toBe("cancelled");
    expect((await (await sleep(get(`sleep?${period}`))).json()).total).toBe(0);
    expect((await (await sleep(get(`sleep?${period}&status=cancelled`))).json()).total).toBe(1);
  });

  it("preserves metric units and provenance and refuses invalid measurement precision", async () => {
    const payload = { operation_key: randomUUID(), measured_on: "2026-10-16", measured_at: null, timezone: "Asia/Tokyo", metric: "body_weight", value: 65.125, unit: "kg", method: "manual", source_label: null, note: "朝" };
    expect((await command("health.measurement.create", { ...payload, value: 65.1234 })).status).toBe(422);
    expect((await command("health.measurement.create", { ...payload, unit: "bpm" })).status).toBe(422);
    const response = await command("health.measurement.create", payload); expect(response.status).toBe(200);
    const result = await response.json();
    const detail = await (await measurements(get(`measurements?id=${result.measurement_id}`))).json();
    expect(detail.measurement).toMatchObject({ value: 65.125, unit: "kg", method: "manual", source_item_id: null });
    expect((await command("health.measurement.cancel", { operation_key: randomUUID(), measurement_id: result.measurement_id, expected_revisions: detail.refs })).status).toBe(200);
    expect((await (await measurements(get(`measurements?${period}&metric=body_weight&status=cancelled`))).json()).total).toBe(1);
  });
});
