import { physicalSchemaVersion } from "../../src/lp2/schema";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";
import { quantityToScaled, schemaSql } from "../../src/lp2/schema";

async function record(tx: SqlConnection, owner: string, id: string, type: string) {
  await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
}
/** A none-effect line: money only, so the consumable Product has a catalog-only metadata state and no receipt. */
async function purchase(store: Lp2Store, owner: string) {
  const ids = { product: randomUUID(), purchase: randomUUID(), line: randomUUID(), transaction: randomUUID(), allocation: randomUUID(), state: randomUUID() };
  await store.transact(owner, async tx => {
    for (const [type, id] of Object.entries(ids)) await record(tx, owner, id, type === "line" ? "purchase_line" : type === "state" ? "inventory_state" : type);
    await tx.query("INSERT INTO lp2.products VALUES($1,$2,'Rice','kg','material')", [owner, ids.product]);
    await tx.query("INSERT INTO lp2.inventory_states(owner_id,id,product_id,tracking) VALUES($1,$2,$3,'catalog_only')", [owner, ids.state, ids.product]);
    await tx.query("INSERT INTO lp2.purchases VALUES($1,$2,'Market','2026-10-14')", [owner, ids.purchase]);
    await tx.query("INSERT INTO lp2.purchase_lines VALUES($1,$2,$3,$4,NULL,1000,'none')", [owner, ids.line, ids.purchase, ids.product]);
    await tx.query("INSERT INTO lp2.transactions VALUES($1,$2,$3,NULL,'expense',1000,NULL)", [owner, ids.transaction, ids.purchase]);
    await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount) VALUES($1,$2,$3,$4,1000)", [owner, ids.allocation, ids.transaction, ids.line]);
  });
  return ids;
}
/** Standalone movements of one command: bump the state once, enable tracking, insert root instances at the new revision. */
async function movements(tx: SqlConnection, owner: string, ids: { product: string; state: string }, values: [string, number | null][]) {
  await tx.query("UPDATE lp2.records SET revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, ids.state]);
  await tx.query("UPDATE lp2.inventory_states SET tracking='tracked' WHERE owner_id=$1 AND id=$2", [owner, ids.state]);
  const revision = (await tx.query<{ revision: number }>("SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, ids.state])).rows[0].revision;
  for (const [kind, quantity] of values) {
    const id = randomUUID(); await record(tx, owner, id, "stock_movement");
    await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,movement_kind,quantity,position_kind,introduction_revision,coverage_revision) VALUES($1,$2,$3,$4,$5,'before_first',$6,$6)", [owner, id, ids.product, kind, quantity, revision]);
  }
}

function databaseSuite(name: string, factory: () => Lp2Store, enabled = true) {
  describe.skipIf(!enabled)(name, () => {
    let store: Lp2Store;
    beforeAll(async () => { store = factory(); await store.initialize(); await store.initialize(); }, 30_000);
    afterAll(async () => { await store?.close(); });
    it("rolls back partial changes and constrains detail types and owner FKs", async () => {
      const owner = randomUUID();
      const ids = await purchase(store, owner);
      await expect(store.transact(owner, async tx => {
        const id = randomUUID(); await record(tx, owner, id, "account");
        await tx.query("INSERT INTO lp2.products VALUES($1,$2,'Bad','g','material')", [owner, id]);
      })).rejects.toThrow();
      const other = randomUUID();
      await expect(store.transact(other, async tx => {
        const id = randomUUID(); await record(tx, other, id, "purchase_line");
        await tx.query("INSERT INTO lp2.purchase_lines VALUES($1,$2,$3,$4,1,100,'none')", [other, id, ids.purchase, ids.product]);
      })).rejects.toThrow();
      expect((await exportLp2(store, owner)).tables.records).toHaveLength(6);
      expect((await exportLp2(store, other)).tables.records).toHaveLength(0);
      await store.transact(other, async tx => {
        const connection = randomUUID();
        await record(tx, other, connection, "source_connection");
        await record(tx, other, ids.product, "source_item");
        await tx.query("INSERT INTO lp2.source_connections VALUES($1,$2,'Other',false,false,false)", [other, connection]);
        await tx.query("INSERT INTO lp2.source_items VALUES($1,$2,$3,NULL,NULL,'hash','Other owner original','received')", [other, ids.product, connection]);
      });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET source_item_id=$2 WHERE owner_id=$1 AND id=$3", [owner, ids.product, ids.purchase]))).rejects.toThrow();
    });
    it("rejects invalid quantities, fractional JPY, excessive allocations and refunds at the database boundary", async () => {
      const owner = randomUUID(); const ids = await purchase(store, owner);
      for (const sql of ["UPDATE lp2.purchase_lines SET quantity=0 WHERE owner_id=$1", "UPDATE lp2.purchase_lines SET quantity='Infinity'::float8 WHERE owner_id=$1", "UPDATE lp2.purchase_lines SET amount=1.5 WHERE owner_id=$1", "UPDATE lp2.transactions SET amount=-1 WHERE owner_id=$1", "UPDATE lp2.transactions SET amount='NaN'::float8 WHERE owner_id=$1", "UPDATE lp2.transactions SET amount='Infinity'::float8 WHERE owner_id=$1", "UPDATE lp2.allocations SET amount=1001 WHERE owner_id=$1"]) {
        await expect(store.transact(owner, tx => tx.query(sql, [owner]))).rejects.toThrow();
      }
      await expect(store.transact(owner, async tx => {
        const id = randomUUID(); await record(tx, owner, id, "transaction");
        await tx.query("INSERT INTO lp2.transactions VALUES($1,$2,$3,NULL,'refund',1001,$4)", [owner, id, ids.purchase, ids.transaction]);
      })).rejects.toThrow();
      await store.transact(owner, async tx => {
        const refund = randomUUID(), allocation = randomUUID();
        await record(tx, owner, refund, "transaction"); await record(tx, owner, allocation, "allocation");
        await tx.query("INSERT INTO lp2.transactions VALUES($1,$2,$3,NULL,'refund',200,$4)", [owner, refund, ids.purchase, ids.transaction]);
        await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount,refund_of_allocation_id) VALUES($1,$2,$3,$4,200,$5)", [owner, allocation, refund, ids.line, ids.allocation]);
      });
      expect((await exportLp2(store, owner)).tables.transactions).toHaveLength(2);
      expect((await exportLp2(store, owner)).tables.stock_movements).toHaveLength(0);
      await expect(store.transact(owner, async tx => {
        const refund = randomUUID(), allocation = randomUUID();
        await record(tx, owner, refund, "transaction"); await record(tx, owner, allocation, "allocation");
        await tx.query("INSERT INTO lp2.transactions VALUES($1,$2,$3,NULL,'refund',200,$4)", [owner, refund, ids.purchase, ids.transaction]);
        await tx.query("INSERT INTO lp2.allocations(owner_id,id,transaction_id,purchase_line_id,amount) VALUES($1,$2,$3,$4,200)", [owner, allocation, refund, ids.line]);
      })).rejects.toThrow();
    });
    it("round trips provenance, Coverage, source text and operations while disabling connections", async () => {
      const owner = randomUUID(); const ids = await purchase(store, owner);
      const connection = randomUUID(), source = randomUUID(), coverage = randomUUID();
      await store.transact(owner, async tx => {
        await tx.query("UPDATE lp2.purchases SET purchased_on=NULL WHERE owner_id=$1", [owner]);
        await record(tx, owner, connection, "source_connection"); await record(tx, owner, source, "source_item"); await record(tx, owner, coverage, "coverage");
        await tx.query("INSERT INTO lp2.source_connections VALUES($1,$2,'Synthetic',true,true,true)", [owner, connection]);
        await tx.query("INSERT INTO lp2.source_items VALUES($1,$2,$3,'receipt-1','1','hash','Original 原文','applied')", [owner, source, connection]);
        await tx.query("INSERT INTO lp2.coverage VALUES($1,$2,$3,'receipt','2026-10-01','2026-10-14','partial')", [owner, coverage, connection]);
        await tx.query("UPDATE lp2.records SET source_item_id=$2 WHERE owner_id=$1 AND id=$3", [owner, source, ids.purchase]);
        await tx.query("INSERT INTO lp2.operations VALUES($1,'retained-key','hash',$2)", [owner, JSON.stringify({ purchase_id: ids.purchase })]);
      });
      const bundle = await exportLp2(store, owner); const target = randomUUID();
      await restoreLp2(store, target, bundle, owner);
      const restored = await exportLp2(store, target);
      expect(restored.tables.source_connections[0]).toMatchObject({ id: connection, authorized: false, auto_apply: false, external_send: false });
      expect(restored.tables.source_items[0]).toMatchObject({ id: source, raw_text: "Original 原文", state: "applied" });
      expect(restored.tables.coverage[0]).toMatchObject({ id: coverage, state: "partial" });
      expect(restored.tables.operations[0].result).toEqual({ purchase_id: ids.purchase });
      expect(restored.tables.purchases[0].purchased_on).toBeNull();
      expect(restored.tables.records.find(r => r.id === ids.purchase)?.source_item_id).toBe(source);
      await expect(restoreLp2(store, target, bundle, owner)).rejects.toMatchObject({ code: "restore_target_not_empty", status: 409 });
      await expect(restoreLp2(store, randomUUID(), { ...bundle, schema_version: 999 }, owner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
      await expect(restoreLp2(store, randomUUID(), bundle, "wrong-owner")).rejects.toMatchObject({ code: "invalid_owner_mapping", status: 422 });
      await expect(restoreLp2(store, randomUUID(), { ...bundle, extra: true }, owner)).rejects.toThrow();
      const broken = structuredClone(bundle); broken.tables.purchase_lines[0].product_id = randomUUID();
      const failedTarget = randomUUID();
      await expect(restoreLp2(store, failedTarget, broken, owner)).rejects.toThrow();
      expect((await exportLp2(store, failedTarget)).tables.records).toEqual([]);
    });
    it("serializes same-owner commands so concurrent retries observe the stored result", async () => {
      const owner = randomUUID();
      // Established scopes reproduce the RR stale-snapshot bug hidden by racing
      // first-time scope INSERTs. Hold T1 long enough for the waiters to snapshot.
      await store.transact(owner, async () => undefined);
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const first = store.transact(owner, async tx => {
        entered(); await gate;
        await tx.query("INSERT INTO lp2.operations VALUES($1,'same','hash','{\"ok\":true}')", [owner]);
        return { ok: true };
      });
      await started;
      const waiters = Array.from({ length: 3 }, () => store.transact(owner, async tx => {
        const prior = await tx.query<{ result: unknown }>("SELECT result FROM lp2.operations WHERE owner_id=$1 AND operation_key='same'", [owner]);
        if (prior.rows[0]) return prior.rows[0].result;
        await tx.query("INSERT INTO lp2.operations VALUES($1,'same','hash','{\"ok\":true}')", [owner]);
        return { ok: true };
      }));
      await new Promise(resolve => setTimeout(resolve, 50)); release();
      const results = await Promise.all([first, ...waiters]);
      expect(results).toEqual(Array(4).fill({ ok: true }));
      expect((await exportLp2(store, owner)).tables.operations).toHaveLength(1);
    });
    it("rejects inconsistent restore facts, oversized revisions and NUL text atomically", async () => {
      const source = randomUUID(); const ids = await purchase(store, source);
      const pristine = await exportLp2(store, source);
      const variants = [
        (b: typeof pristine) => { b.tables.products = []; },
        (b: typeof pristine) => { b.tables.records.find(row => row.id === ids.purchase)!.status = "cancelled"; },
        (b: typeof pristine) => { b.tables.records[0].revision = 2147483648; },
        (b: typeof pristine) => { b.tables.products[0].name = "bad\0text"; },
        (b: typeof pristine) => {
          // A signed magnitude is not a movement: the sign belongs to the kind.
          const id = randomUUID();
          b.tables.records.push({ ...b.tables.records[0], id, record_type: "stock_movement" });
          b.tables.stock_movements.push({ owner_id: source, id, product_id: ids.product, purchase_line_id: null, movement_kind: "use", quantity: -1, position_kind: "before_first", anchor_observation_id: null, introduction_revision: 1, coverage_revision: 1, supersedes_id: null, return_proof_line_id: null, occurred_on: null });
        },
        (b: typeof pristine) => { b.tables.inventory_states = []; },
      ];
      for (const mutate of variants) {
        const bundle = structuredClone(pristine); mutate(bundle); const target = randomUUID();
        await expect(restoreLp2(store, target, bundle, source)).rejects.toMatchObject({ status: 422 });
        expect((await exportLp2(store, target)).tables.records).toEqual([]);
      }
    });
    it("rechecks indexed affected-key invariants after immediate constraints and subsequent DML", async () => {
      const owner = randomUUID(); const ids = await purchase(store, owner);
      await expect(store.transact(owner, async tx => {
        await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
        await tx.query("UPDATE lp2.allocations SET amount=1001 WHERE owner_id=$1 AND id=$2", [owner, ids.allocation]);
      })).rejects.toThrow();
      expect((await exportLp2(store, owner)).tables.allocations[0].amount).toBe(1000);
      // A movement introduced after its state revision, without a state bump, has no write context: refused at insertion.
      await expect(store.transact(owner, async tx => {
        const id = randomUUID(); await record(tx, owner, id, "stock_movement");
        await tx.query("UPDATE lp2.inventory_states SET tracking='tracked' WHERE owner_id=$1 AND id=$2", [owner, ids.state]);
        await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,movement_kind,quantity,position_kind,introduction_revision,coverage_revision) VALUES($1,$2,$3,'use',1,'unresolved',2,2)", [owner, id, ids.product]);
      })).rejects.toThrow(/LP2 inventory invariant: write context/);
      expect((await exportLp2(store, owner)).tables.stock_movements).toHaveLength(0);
    });
    it("preserves an exact fractional zero recorded change through export and restore, rejecting excessive precision and range", async () => {
      const owner = randomUUID(); const ids = await purchase(store, owner);
      await store.transact(owner, tx => movements(tx, owner, ids, [["receive", 0.1], ["receive", 0.7], ["use", 0.8]]));
      const original = await exportLp2(store, owner); const target = randomUUID();
      await restoreLp2(store, target, original, owner);
      const total = await store.query<{ quantity: string }>(target, "SELECT sum(CASE WHEN movement_kind='receive' THEN quantity ELSE -quantity END)::text AS quantity FROM lp2.stock_movements WHERE owner_id=$1", [target]);
      expect(Number(total.rows[0].quantity)).toBe(0);
      expect((await exportLp2(store, target)).tables.stock_movements.map(row => row.quantity).sort()).toEqual(original.tables.stock_movements.map(row => row.quantity).sort());
      for (const bad of [1e308, 1_000_000_001, 0.0000001, 1.1234567]) {
        await expect(store.transact(owner, tx => tx.query("UPDATE lp2.purchase_lines SET quantity=$2 WHERE owner_id=$1", [owner, bad]))).rejects.toThrow();
        const bundle = structuredClone(original); bundle.tables.purchase_lines[0].quantity = bad;
        await expect(restoreLp2(store, randomUUID(), bundle, owner)).rejects.toMatchObject({ status: 422 });
      }
    });
    it("constrains Activity time shapes, minutes, ranges, kinds and owners at the database boundary", async () => {
      const owner = randomUUID();
      const insert = (columns: string, sleep = columns.includes("'bed_interval'")) => store.transact(owner, async tx => {
        const id = randomUUID(); await record(tx, owner, id, "activity");
        await tx.query(`INSERT INTO lp2.activities(owner_id,id,title,activity_kind,time_kind,start_at,end_at,timezone,local_date,duration_minutes) VALUES($1,$2,${columns})`, [owner, id]);
        if (sleep) await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,'sleep','user',true)", [owner, id]);
        return id;
      });
      const valid = await insert("'Walk','generic','interval','2026-10-14T11:00:00Z','2026-10-14T11:30:00Z','Asia/Tokyo',NULL,NULL");
      await insert("'Sleep','bed_interval','interval','2026-10-13T14:00:00Z','2026-10-13T22:00:00Z','Asia/Tokyo',NULL,NULL");
      await insert("'Minutes','generic','duration',NULL,NULL,NULL,'2026-10-14',20");
      await insert("'Unknown','generic','unknown',NULL,NULL,NULL,'2026-10-14',NULL");
      await insert("NULL,'bed_interval','interval','2026-10-12T14:00:00Z','2026-10-12T22:00:00Z','Asia/Tokyo',NULL,NULL");
      for (const columns of [
        "'No zone','generic','interval','2026-10-14T11:00:00Z','2026-10-14T11:30:00Z',NULL,NULL,NULL",
        "'Mixed','generic','interval','2026-10-14T11:00:00Z','2026-10-14T11:30:00Z','Asia/Tokyo','2026-10-14',NULL",
        "'Reversed','generic','interval','2026-10-14T11:30:00Z','2026-10-14T11:30:00Z','Asia/Tokyo',NULL,NULL",
        "'Seconds','generic','interval','2026-10-14T11:00:30Z','2026-10-14T11:30:00Z','Asia/Tokyo',NULL,NULL",
        "'Too long','generic','interval','2026-09-01T00:00:00Z','2026-10-02T00:01:00Z','Asia/Tokyo',NULL,NULL",
        "'Too early','generic','interval','1979-12-31T23:00:00Z','1980-01-01T01:00:00Z','UTC',NULL,NULL",
        "'Offset zone','generic','interval','2026-10-14T11:00:00Z','2026-10-14T11:30:00Z','+09:00',NULL,NULL",
        "'Timed minutes','generic','duration','2026-10-14T11:00:00Z',NULL,NULL,'2026-10-14',20",
        "'Zero','generic','duration',NULL,NULL,NULL,'2026-10-14',0",
        "'Day overflow','generic','duration',NULL,NULL,NULL,'2026-10-14',1441",
        "'Unknown minutes','generic','unknown',NULL,NULL,NULL,'2026-10-14',20",
        "'Undated','generic','unknown',NULL,NULL,NULL,NULL,NULL",
        "'Bed minutes','bed_interval','duration',NULL,NULL,NULL,'2026-10-14',480",
        "'Other kind','sleep','interval','2026-10-14T11:00:00Z','2026-10-14T11:30:00Z','UTC',NULL,NULL",
        "'','generic','unknown',NULL,NULL,NULL,'2026-10-14',NULL",
        "NULL,'generic','unknown',NULL,NULL,NULL,'2026-10-14',NULL",
      ]) await expect(insert(columns)).rejects.toThrow();
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='deleted' WHERE owner_id=$1 AND id=$2", [owner, valid]))).rejects.toThrow();
      await expect(insert("'Unclassified bed','bed_interval','interval','2026-10-11T14:00:00Z','2026-10-11T22:00:00Z','Asia/Tokyo',NULL,NULL", false)).rejects.toThrow();
      await expect(store.transact(owner, async tx => {
        const id = randomUUID(); await record(tx, owner, id, "purchase");
        await tx.query("INSERT INTO lp2.activities(owner_id,id,title,activity_kind,time_kind,local_date) VALUES($1,$2,'Wrong type','generic','unknown','2026-10-14')", [owner, id]);
      })).rejects.toThrow();
      const other = randomUUID();
      await expect(store.transact(other, tx => tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,'work','user',true)", [other, valid]))).rejects.toThrow();
      expect((await exportLp2(store, owner)).tables.activities).toHaveLength(5);
    });
    it("restores four thousand typed synthetic rows within a generous timing bound", async () => {
      const source = randomUUID(); await purchase(store, source);
      const template = await exportLp2(store, source);
      const bundle = structuredClone(template);
      for (const table of ["records", "products", "inventory_states", "purchases", "purchase_lines", "transactions", "allocations"] as const) bundle.tables[table] = [];
      for (let index = 0; index < 400; index++) {
        const map = new Map(template.tables.records.map(row => [row.id, randomUUID()]));
        const remap = (key: string) => map.get(key)!;
        bundle.tables.records.push(...template.tables.records.map(row => ({ ...row, id: remap(row.id) })));
        bundle.tables.products.push(...template.tables.products.map(row => ({ ...row, id: remap(row.id) })));
        bundle.tables.inventory_states.push(...template.tables.inventory_states.map(row => ({ ...row, id: remap(row.id), product_id: remap(row.product_id) })));
        bundle.tables.purchases.push(...template.tables.purchases.map(row => ({ ...row, id: remap(row.id) })));
        bundle.tables.purchase_lines.push(...template.tables.purchase_lines.map(row => ({ ...row, id: remap(row.id), purchase_id: remap(row.purchase_id), product_id: remap(row.product_id) })));
        bundle.tables.transactions.push(...template.tables.transactions.map(row => ({ ...row, id: remap(row.id), purchase_id: remap(row.purchase_id!) })));
        bundle.tables.allocations.push(...template.tables.allocations.map(row => ({ ...row, id: remap(row.id), transaction_id: remap(row.transaction_id), purchase_line_id: remap(row.purchase_line_id) })));
      }
      const target = randomUUID(); const started = performance.now();
      await restoreLp2(store, target, bundle, source);
      const elapsed = performance.now() - started;
      console.info(`${name}: 4000 typed-row restore ${Math.round(elapsed)}ms`);
      expect(elapsed).toBeLessThan(45_000);
      expect((await exportLp2(store, target)).tables.records).toHaveLength(2400);
    }, 60_000);
  });
}
databaseSuite("LP2 embedded database", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
databaseSuite("LP2 real PostgreSQL database", () => new PgLp2Store(new Pool({ connectionString: url })), Boolean(url));

describe("LP2 physical schema version guard", () => {
  it("rejects unversioned schemas without silently backfilling", async () => {
    const db = new PGlite();
    try {
      await db.exec("CREATE SCHEMA lp2; CREATE TABLE lp2.previous_layout(id text)");
      await expect(db.exec(schemaSql)).rejects.toThrow(/unversioned schema/);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename='previous_layout'")).rows).toHaveLength(1);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename='schema_version'")).rows).toHaveLength(0);
    } finally { await db.close(); }
  });
  it("rejects future physical schemas while preserving their version", async () => {
    const db = new PGlite();
    try {
      await db.exec(schemaSql);
      await db.exec("UPDATE lp2.schema_version SET version=999");
      await expect(db.exec(schemaSql)).rejects.toThrow(/version is incompatible/);
      expect((await db.query<{ version: number }>("SELECT version FROM lp2.schema_version")).rows[0].version).toBe(999);
    } finally { await db.close(); }
  }, 20000); // Full integrated DDL initialization is included in this guard check.
  it("refuses the purchase-only version 2 layout without adding Activity tables", async () => {
    const db = new PGlite();
    try {
      await db.exec("CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY,version integer); INSERT INTO lp2.schema_version VALUES(true,2)");
      await expect(db.exec(schemaSql)).rejects.toThrow(/version is incompatible/);
      expect((await db.query<{ version: number }>("SELECT version FROM lp2.schema_version")).rows[0].version).toBe(2);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename='activities'")).rows).toHaveLength(0);
    } finally { await db.close(); }
  });
  it("refuses the Activity-only version 3 layout without adding Schedule tables", async () => {
    const db = new PGlite();
    try {
      await db.exec("CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY,version integer); INSERT INTO lp2.schema_version VALUES(true,3)");
      await expect(db.exec(schemaSql)).rejects.toThrow(/version is incompatible/);
      expect((await db.query<{ version: number }>("SELECT version FROM lp2.schema_version")).rows[0].version).toBe(3);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename IN ('schedules','schedule_activity_links')")).rows).toHaveLength(0);
    } finally { await db.close(); }
  });
  it("refuses an unreleased draft with permanent session uniqueness without changing its data", async () => {
    const db = new PGlite();
    try {
      await db.exec(`CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY,version integer); INSERT INTO lp2.schema_version VALUES(true,${physicalSchemaVersion}); CREATE TABLE lp2.work_sessions(owner_id text, id uuid, activity_id uuid, UNIQUE(owner_id,activity_id));`);
      await expect(db.exec(schemaSql)).rejects.toThrow(/draft permanent session uniqueness is incompatible/);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename='owner_scopes'")).rows).toHaveLength(0);
      expect((await db.query("SELECT 1 FROM pg_constraint WHERE conrelid='lp2.work_sessions'::regclass AND contype='u'")).rows).toHaveLength(1);
    } finally { await db.close(); }
  });
  it("rejects the earlier float-quantity version without silently converting data", async () => {
    const db = new PGlite();
    try {
      await db.exec("CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY,version integer); INSERT INTO lp2.schema_version VALUES(true,1)");
      await expect(db.exec(schemaSql)).rejects.toThrow(/version is incompatible/);
      expect((await db.query<{ version: number }>("SELECT version FROM lp2.schema_version")).rows[0].version).toBe(1);
    } finally { await db.close(); }
  });
});

describe("LP2 exact public quantity contract", () => {
  it("accepts exact six-place decimals and scientific notation without rounding", () => {
    expect(quantityToScaled(0.1)).toBe(100000n);
    expect(quantityToScaled(0.000001)).toBe(1n);
    expect(quantityToScaled(1_000_000_000)).toBe(1_000_000_000_000_000n);
    expect(quantityToScaled(999_999_999.999999)).toBe(999_999_999_999_999n);
    expect(quantityToScaled(Number.MAX_SAFE_INTEGER)).toBeNull();
    expect(quantityToScaled(0.0000001)).toBeNull();
    expect(quantityToScaled(1.1234567)).toBeNull();
    expect(quantityToScaled(1e308)).toBeNull();
    expect(quantityToScaled(Infinity)).toBeNull();
  });
});

describe("LP2 PostgreSQL failure handling", () => {
  it("preserves the original failure and discards a client whose rollback fails", async () => {
    const original = new Error("original connection failure");
    let released: Error | undefined;
    const pool = { connect: async () => ({
      query: async (sql: string) => { if (sql === "ROLLBACK") throw new Error("rollback failure"); return { rows: [] }; },
      release: (error?: Error) => { released = error; },
    }) } as unknown as Pool;
    await expect(new PgLp2Store(pool).transact("owner", async () => { throw original; })).rejects.toBe(original);
    expect(released).toBe(original);
  });
  it("retries a deadlock with a new transaction and releases each checked-out client", async () => {
    let connected = 0, released = 0, called = 0;
    const pool = { connect: async () => {
      connected++;
      return { query: async () => ({ rows: [] }), release: () => { released++; } };
    } } as unknown as Pool;
    const result = await new PgLp2Store(pool).transact("owner", async () => {
      if (called++ === 0) throw Object.assign(new Error("deadlock"), { code: "40P01" });
      return "replayed";
    });
    expect(result).toBe("replayed"); expect(connected).toBe(2); expect(released).toBe(2);
  });
});
