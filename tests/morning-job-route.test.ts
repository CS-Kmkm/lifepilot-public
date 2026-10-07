import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedPostgresStore, type ManagedStore } from "@/platform/database/store";
import { GET, POST } from "@/app/api/jobs/morning/route";

const runtime = globalThis as typeof globalThis & { lifePilotStore?: ManagedStore };
const cronSecret = "synthetic-cron-secret-".repeat(2), jobSecret = "synthetic-job-secret-".repeat(2);
const call = (handler: typeof GET, bearer?: string) => handler(new Request("http://127.0.0.1:3000/api/jobs/morning", bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}));

describe("morning job route", () => {
  let store: EmbeddedPostgresStore;
  beforeEach(async () => {
    vi.stubEnv("CRON_SECRET", cronSecret); vi.stubEnv("LIFEPILOT_JOB_SECRET", jobSecret);
    // 23:00 UTC is 08:00 in Asia/Tokyo, the default send_time; the vercel.json schedule depends on this.
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-02T23:00:00Z"));
    store = new EmbeddedPostgresStore(); runtime.lifePilotStore = store;
    await store.transact("lifepilot-owner", state => {
      state.notification_settings.enabled = true;
      state.tasks.push({ id: "synthetic-task", title: "合成タスク", state: "scheduled", intended_on: "2026-10-03", deadline: { kind: "none" }, duration_minutes: 30, preparation_minutes: 0,
        planned_start: null, planned_end: null, priority: 0, version: 1, completed_at: null, routine_id: null, occurrence_key: null, inbox_id: null, deleted_at: null });
    });
  });
  afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); delete runtime.lifePilotStore; await store.close(); });

  it("accepts the Vercel Cron bearer on GET and keeps one delivery when the slot runs twice", async () => {
    const first = await call(GET, cronSecret);
    expect(first.status).toBe(200);
    expect((await first.json()).delivery.state).toBe("sent");
    const second = await call(GET, jobSecret);
    expect(second.status).toBe(200);
    expect((await second.json()).delivery).toBeNull();
    expect((await store.read("lifepilot-owner")).notification_deliveries).toHaveLength(1);
  }, 30000);

  it("rejects missing or wrong bearers, short secrets and CRON_SECRET on POST", async () => {
    expect((await call(GET)).status).toBe(401);
    expect((await call(GET, `${cronSecret}x`)).status).toBe(401);
    expect((await call(POST, cronSecret)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "short");
    expect((await call(GET, jobSecret)).status).toBe(503);
    vi.stubEnv("CRON_SECRET", ""); vi.stubEnv("LIFEPILOT_JOB_SECRET", "");
    expect((await call(GET, cronSecret)).status).toBe(503);
    expect((await store.read("lifepilot-owner")).notification_deliveries).toHaveLength(0);
  }, 30000);
});
