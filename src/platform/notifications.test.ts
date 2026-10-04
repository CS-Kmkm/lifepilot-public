import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { EmbeddedPostgresStore } from "./database/store";
import { runMorningJob } from "./notifications";

it("morning job materializes routines without opening the app and commits only one local preview", async () => {
  const store = new EmbeddedPostgresStore();
  try {
    await store.transact("lifepilot-owner", state => {
      state.notification_settings.enabled = true;
      state.routines.push({ id: randomUUID(), title: "合成定期タスク", kind: "weekly", weekdays: [6], interval_days: 7, anchor_on: "2026-10-03", active: true, version: 1 });
    });
    const now = new Date("2026-10-02T23:00:00Z");
    const result = await runMorningJob(now, store);
    expect(result.mode).toBe("local_preview");
    expect(result.delivery?.state).toBe("sent");
    expect(result.delivery?.counts.today).toBe(1);
    expect((await runMorningJob(now, store)).delivery).toBeNull();
    expect((await store.read("lifepilot-owner")).notification_deliveries).toHaveLength(1);
  } finally { await store.close(); }
}, 30000);
