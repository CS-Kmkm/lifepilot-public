import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2Service } from "../../src/lp2/service";
import { exportLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, maximumTransactionAttempts, PgLp2Store, retryDelayMs } from "../../src/lp2/store";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

const tokyo = (time: string) => `2026-10-14T${time}:00+09:00`;
const walk = (key = randomUUID()) => ({ operation_key: key, title: "散歩", time: { kind: "interval", start: tokyo("07:00"), end: tokyo("07:30"), timezone: "Asia/Tokyo" }, domains: ["exercise"] });
const plan = () => ({ operation_key: randomUUID(), title: "運動", time: { kind: "interval", start: tokyo("18:00"), end: tokyo("18:30"), timezone: "Asia/Tokyo" }, domains: ["exercise"] });
const day = { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo" };
const countIn = async (tx: SqlConnection, owner: string, table: string) => Number((await tx.query<{ n: string | number }>(`SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);
const scope = async (store: Lp2Store, owner: string) => (await store.query<{ xmin: string }>(owner, "SELECT xmin::text AS xmin FROM lp2.owner_scopes WHERE owner_id=$1", [owner])).rows;
/** Fails instead of hanging when a read waits behind a lock. Shorter than lock_timeout, so blocking cannot pass as a slow success. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`read did not finish within ${ms}ms`)), ms); })]); }
  finally { clearTimeout(timer); }
}

function suite(name: string, factory: () => Lp2Store, concurrent: boolean) {
  describe(name, () => {
    let store: Lp2Store; let activities: Lp2ActivityService; let schedules: Lp2ScheduleService; let purchases: Lp2Service;
    beforeAll(async () => { store = factory(); await store.initialize(); activities = new Lp2ActivityService(store); schedules = new Lp2ScheduleService(store); purchases = new Lp2Service(store); }, 60_000);
    afterAll(async () => { await store?.close(); });

    it("answers every read of an owner without data as empty or not found and never creates its scope", async () => {
      const owner = randomUUID();
      expect((await purchases.summary(owner)).total).toBe(0);
      expect((await activities.timeSummary(owner, day)).totals.recorded_count).toBe(0);
      expect((await exportLp2(store, owner)).tables.records).toEqual([]);
      await expect(activities.getActivity(owner, randomUUID())).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(schedules.getSchedule(owner, randomUUID())).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(purchases.getPurchase(owner, randomUUID())).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(purchases.operationResult(owner, "missing")).rejects.toMatchObject({ code: "not_found", status: 404 });
      expect(await scope(store, owner)).toEqual([]);
    });

    it("refuses writes through the read path without leaving rows", async () => {
      const owner = randomUUID();
      await expect(store.read(owner, tx => tx.query("INSERT INTO lp2.owner_scopes(owner_id) VALUES($1)", [owner]))).rejects.toThrow(/read-only/);
      await expect(store.query(owner, "INSERT INTO lp2.owner_scopes(owner_id) VALUES($1)", [owner])).rejects.toThrow(/read-only/);
      expect(await scope(store, owner)).toEqual([]);
      // The mutating path is unchanged: it establishes the scope and commits.
      await activities.createActivity(owner, walk());
      expect(await scope(store, owner)).toHaveLength(1);
    });

    it("serves eight parallel same-owner reads without writing the owner scope", async () => {
      const owner = randomUUID();
      const activity = await activities.createActivity(owner, walk());
      const schedule = await schedules.createSchedule(owner, plan());
      const before = await scope(store, owner);
      expect(before).toHaveLength(1);
      const results = await Promise.allSettled([
        activities.getActivity(owner, activity.activity_id), schedules.getSchedule(owner, schedule.schedule_id), activities.timeSummary(owner, day), activities.timeSummary(owner, day),
        purchases.summary(owner), exportLp2(store, owner), purchases.operationResult(owner, "missing").catch(error => error.code), store.read(owner, tx => countIn(tx, owner, "records")),
      ]);
      expect(results.filter(result => result.status === "rejected")).toEqual([]);
      expect(results.map(result => result.status === "fulfilled" && result.value).slice(6)).toEqual(["not_found", 2]);
      // Unchanged xmin: no read inserted, updated or re-established the scope row.
      expect(await scope(store, owner)).toEqual(before);
    });

    it("keeps each read snapshot consistent and replays one key during a read/write burst", async () => {
      const owner = randomUUID(); await activities.createActivity(owner, walk());
      const replayed = walk();
      // Every command here writes one Activity and one operation, so any consistent snapshot has equal counts.
      const snapshot = () => store.read(owner, async tx => [await countIn(tx, owner, "activities"), await countIn(tx, owner, "operations")]);
      const reads = Array.from({ length: 6 }, (_, index) => index % 2 ? snapshot() : exportLp2(store, owner).then(bundle => [bundle.tables.activities.length, bundle.tables.operations.length]));
      const writes = [activities.createActivity(owner, replayed), activities.createActivity(owner, replayed), activities.createActivity(owner, walk())];
      const [seen, written] = await Promise.all([Promise.all(reads), Promise.all(writes)]);
      for (const [activityCount, operationCount] of seen) { expect(activityCount).toBe(operationCount); expect(activityCount).toBeGreaterThanOrEqual(1); expect(activityCount).toBeLessThanOrEqual(3); }
      expect(written[1]).toEqual(written[0]);
      expect(await snapshot()).toEqual([3, 3]);
      expect((await activities.timeSummary(owner, day)).totals.recorded_count).toBe(3);
    });

    it.skipIf(!concurrent)("keeps one snapshot across queries while a concurrent same-owner write commits", async () => {
      const owner = randomUUID(); await activities.createActivity(owner, walk());
      const seen = await store.read(owner, async tx => {
        const first = await countIn(tx, owner, "activities");
        await activities.createActivity(owner, walk());
        const committed = await store.read(owner, fresh => countIn(fresh, owner, "activities"));
        return { first, committed, again: await countIn(tx, owner, "activities"), operations: await countIn(tx, owner, "operations") };
      });
      expect(seen).toEqual({ first: 1, committed: 2, again: 1, operations: 1 });
      expect(await store.read(owner, tx => countIn(tx, owner, "activities"))).toBe(2);
    });

    it.skipIf(!concurrent)("reads committed data while a same-owner write holds its locks", async () => {
      const owner = randomUUID(), request = walk();
      const created = await activities.createActivity(owner, request);
      const schedule = await schedules.createSchedule(owner, plan());
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
      const writer = store.transact(owner, async tx => {
        await tx.query("UPDATE lp2.activities SET title='保留中の訂正' WHERE owner_id=$1 AND id=$2", [owner, created.activity_id]);
        await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, created.activity_id]);
        entered(); await gate;
      });
      try {
        await Promise.race([started, writer]);
        const [activity, ...others] = await within(Promise.all([
          activities.getActivity(owner, created.activity_id), schedules.getSchedule(owner, schedule.schedule_id), activities.timeSummary(owner, day),
          purchases.summary(owner), exportLp2(store, owner), purchases.operationResult(owner, request.operation_key),
        ]), 3_000);
        expect(activity.activity).toMatchObject({ title: "散歩", revision: 1 });
        expect(others[others.length - 1]).toEqual(created);
        expect(others).toHaveLength(5);
      } finally { release(); await writer; }
      expect((await activities.getActivity(owner, created.activity_id)).activity).toMatchObject({ title: "保留中の訂正", revision: 2 });
    });
  });
}

suite("LP2 embedded snapshot reads", () => new EmbeddedLp2Store(), false);
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
// Real PostgreSQL only when the dedicated test database is configured; never substituted by PGlite.
if (url) suite("LP2 PostgreSQL snapshot reads", () => new PgLp2Store(new Pool({ connectionString: url })), true);

/** Records client checkout, statements, release and backoff waits in order. */
function mockedPool(fail: (sql: string, attempt: number) => unknown) {
  const events: string[] = []; let attempt = 0, outstanding = 0;
  const pool = { connect: async () => {
    attempt++; outstanding++; const current = attempt; events.push(`connect ${current}`);
    return {
      query: async (sql: string) => { events.push(sql); const error = fail(sql, current); if (error) throw error; return { rows: [] }; },
      release: (error?: Error) => { outstanding--; events.push(error ? `discard ${current}` : `release ${current}`); },
    };
  } } as unknown as Pool;
  const sleep = async (ms: number) => { events.push(`sleep ${ms} outstanding=${outstanding}`); };
  return { pool, events, sleep, attempts: () => attempt };
}
const conflict = (code = "40001") => Object.assign(new Error(code === "40001" ? "could not serialize access" : "deadlock detected"), { code });

describe("LP2 PostgreSQL read transaction and retry ordering", () => {
  it("reads in one read-only repeatable-read transaction without owner scope statements", async () => {
    const mock = mockedPool(() => undefined);
    const rows = await new PgLp2Store(mock.pool, { sleep: mock.sleep }).read("owner", async tx => { await tx.query("SELECT 1"); return (await tx.query("SELECT 2")).rows; });
    expect(rows).toEqual([]);
    expect(mock.events).toEqual(["connect 1", "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "SET LOCAL statement_timeout='30s'", "SET LOCAL lock_timeout='5s'", "SELECT 1", "SELECT 2", "COMMIT", "release 1"]);
    expect(mock.events.some(event => event.includes("owner_scopes"))).toBe(false);
  });
  it("rolls back and releases a failed read and rethrows the original error without retrying", async () => {
    const original = Object.assign(new Error("relation missing"), { code: "42P01" });
    const mock = mockedPool(sql => sql === "SELECT broken" ? original : undefined);
    await expect(new PgLp2Store(mock.pool, { sleep: mock.sleep }).query("owner", "SELECT broken")).rejects.toBe(original);
    expect(mock.events.slice(-2)).toEqual(["ROLLBACK", "release 1"]);
    expect(mock.attempts()).toBe(1);
  });
  it("refuses a blank owner before checking out a client", async () => {
    const mock = mockedPool(() => undefined);
    await expect(new PgLp2Store(mock.pool).read(" ", async () => undefined)).rejects.toThrow(/owner is required/);
    expect(mock.events).toEqual([]);
  });
  it("establishes the owner on writes and retries conflicts only after rollback and release, with growing bounded delays", async () => {
    const mock = mockedPool((sql, attempt) => attempt < 3 && sql.startsWith("UPDATE lp2.owner_scopes") ? conflict(attempt === 1 ? "40001" : "40P01") : undefined);
    const result = await new PgLp2Store(mock.pool, { sleep: mock.sleep, random: () => 0 }).transact("owner", async () => "committed");
    expect(result).toBe("committed");
    const attempt = (n: number) => [`connect ${n}`, "BEGIN ISOLATION LEVEL REPEATABLE READ", "SET LOCAL statement_timeout='30s'", "SET LOCAL lock_timeout='5s'", "INSERT INTO lp2.owner_scopes(owner_id) VALUES($1) ON CONFLICT DO NOTHING", "UPDATE lp2.owner_scopes SET owner_id=owner_id WHERE owner_id=$1"];
    expect(mock.events).toEqual([
      ...attempt(1), "ROLLBACK", "release 1", "sleep 25 outstanding=0",
      ...attempt(2), "ROLLBACK", "release 2", "sleep 50 outstanding=0",
      ...attempt(3), "COMMIT", "release 3",
    ]);
  });
  it(`gives up after ${maximumTransactionAttempts} attempts with the last conflict and never waits holding a client`, async () => {
    const thrown: Error[] = [];
    const mock = mockedPool(sql => {
      if (sql !== "SELECT work") return undefined;
      const error = conflict(); thrown.push(error); return error;
    });
    const failure = await new PgLp2Store(mock.pool, { sleep: mock.sleep, random: () => 0.999 }).transact("owner", tx => tx.query("SELECT work")).catch((error: unknown) => error);
    expect(thrown).toHaveLength(maximumTransactionAttempts);
    expect(failure).toBe(thrown[thrown.length - 1]);
    expect(mock.attempts()).toBe(maximumTransactionAttempts);
    expect(mock.events.filter(event => event.startsWith("sleep"))).toEqual(["sleep 49 outstanding=0", "sleep 74 outstanding=0", "sleep 124 outstanding=0", "sleep 224 outstanding=0"]);
    expect(mock.events.filter(event => event.startsWith("release"))).toHaveLength(maximumTransactionAttempts);
  });
  it("does not retry domain, constraint or unknown failures", async () => {
    for (const original of [Object.assign(new Error("unique"), { code: "23505" }), new Error("unknown")]) {
      const mock = mockedPool(() => undefined);
      await expect(new PgLp2Store(mock.pool, { sleep: mock.sleep }).transact("owner", async () => { throw original; })).rejects.toBe(original);
      expect(mock.attempts()).toBe(1);
      expect(mock.events.filter(event => event.startsWith("sleep"))).toEqual([]);
    }
  });
  it("discards a client whose rollback fails and does not retry on it", async () => {
    const original = conflict();
    const mock = mockedPool(sql => sql === "ROLLBACK" ? new Error("connection lost") : sql === "SELECT work" ? original : undefined);
    await expect(new PgLp2Store(mock.pool, { sleep: mock.sleep }).transact("owner", tx => tx.query("SELECT work"))).rejects.toBe(original);
    expect(mock.events.slice(-1)).toEqual(["discard 1"]);
    expect(mock.attempts()).toBe(1);
  });
  it("bounds every retry delay", () => {
    for (let retry = 1; retry < 20; retry++) {
      expect(retryDelayMs(retry, () => 0)).toBeGreaterThanOrEqual(25);
      expect(retryDelayMs(retry, () => 0.999)).toBeLessThan(425);
    }
    expect(retryDelayMs(3, () => 0)).toBe(100);
  });
});
