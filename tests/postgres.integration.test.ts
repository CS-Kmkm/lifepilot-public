import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { PostgresStore } from "@/platform/database/store";
import { applicationTables } from "@/platform/database/schema";
import { ApplicationService } from "@/modules/application";
import type { Command } from "@/contracts/domain";

// Never fall back to PGlite: CI must explicitly supply its disposable service URL.
const url = process.env.LIFEPILOT_TEST_DATABASE_URL;
const stores: PostgresStore[] = [];
const owners: string[] = [];
const limiterKeys: string[] = [];
const now = new Date("2026-10-05T01:00:00Z");
function owner() { const id = `ci-${randomUUID()}`; owners.push(id); return id; }
function store() { const value = new PostgresStore(url!); stores.push(value); return value; }
function cmd(kind: string, payload: Record<string, unknown>, expected_version?: number): Command {
  return { kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) };
}
afterEach(async () => {
  await Promise.all(stores.splice(0).map(value => value.close()));
  if (url && (owners.length || limiterKeys.length)) {
    const cleanup = new pg.Pool({ connectionString: url });
    try {
      await cleanup.query("DELETE FROM lifepilot_state WHERE owner_id = ANY($1::text[])", [owners.splice(0)]);
      await cleanup.query("DELETE FROM lifepilot_rate_limits WHERE limiter_key = ANY($1::text[])", [limiterKeys.splice(0)]);
    } finally { await cleanup.end(); }
  }
});

describe.skipIf(!url)("real PostgreSQL owner-row transactions", () => {
  it("rolls back failed transactions and isolates owners", async () => {
    const db = store(), a = owner(), b = owner();
    await db.transact(a, state => { state.revision = 1; state.timezone = "UTC"; });
    await expect(db.transact(a, state => { state.revision = 2; state.timezone = "Asia/Tokyo"; throw new Error("synthetic abort"); })).rejects.toThrow("synthetic abort");
    expect((await db.read(a)).revision).toBe(1);
    expect((await db.read(a)).timezone).toBe("UTC");
    expect((await db.read(b)).revision).toBe(0);
  }, 30_000);
  it("serializes independent pools without lost updates", async () => {
    const first = store(), second = store(), id = owner();
    await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 ? first : second).transact(id, async state => {
      await new Promise(resolve => setTimeout(resolve, 10)); state.revision++;
    })));
    expect((await first.read(id)).revision).toBe(10);
  }, 30_000);
  it("replays commands once, rejects changed payloads and restores without credentials", async () => {
    const db = store(), first = new ApplicationService(db, { credentialSecret: "synthetic-test-secret-".repeat(3) });
    const second = new ApplicationService(store(), { credentialSecret: "synthetic-test-secret-".repeat(3) });
    const a = owner(), b = owner(), capture = cmd("capture.add", { raw_text: "合成データ：申請する" });
    const results = await Promise.all([first.execute(a, capture, now), second.execute(a, capture, now)]);
    expect(results[0].id).toBe(results[1].id);
    await expect(first.execute(a, { ...capture, payload: { raw_text: "合成データ：別の原文" } }, now)).rejects.toMatchObject({ status: 409 });
    const created = await first.execute(a, cmd("credential.create", { label: "synthetic append-only" }), now);
    const bundle = await first.exportData(a, now);
    expect(JSON.stringify(bundle)).not.toContain(created.token!);
    expect(JSON.stringify(bundle)).not.toContain("secret_hash");
    await second.restore(b, bundle, randomUUID(), 0, now);
    const snapshot = await second.snapshot(b, now);
    expect(snapshot.state.inbox).toHaveLength(1);
    expect(snapshot.credentials).toHaveLength(0);
    expect(snapshot.state.notification_settings.enabled).toBe(false);
  }, 30_000);
  it("shares one attempt limit across independent pools without exceeding it", async () => {
    const first = store(), second = store(), key = `ci-login-${randomUUID()}`, at = now.valueOf();
    limiterKeys.push(key);
    const results = await Promise.all(Array.from({ length: 16 }, (_, index) => (index % 2 ? first : second).consumeAttempt(key, at, 10, 60_000)));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await first.consumeAttempt(key, at + 60_001, 10, 60_000)).toBe(true);
  }, 30_000);
  it("enables row level security on every application table while the owner keeps access", async () => {
    const db = store(), id = owner();
    await db.transact(id, state => { state.revision = 1; });
    expect((await db.read(id)).revision).toBe(1);
    const check = new pg.Pool({ connectionString: url });
    try {
      const result = await check.query<{ relname: string; relrowsecurity: boolean }>("SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY($1::text[])", [[...applicationTables]]);
      expect(result.rows.filter(row => row.relrowsecurity).map(row => row.relname).sort()).toEqual([...applicationTables].sort());
    } finally { await check.end(); }
  }, 30_000);
});
