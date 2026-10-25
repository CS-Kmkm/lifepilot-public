import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddedLp2Store } from "../../../src/lp2/store";
import type { Lp2Store } from "../../../src/lp2/types";
import { searchAllPages } from "./baseline";
import { auxiliaryUnits, buildFixedSet, createServices, Fixture, fixtureUnits, ownerA, ownerB } from "./fixture";
import { evalSetDocUrl, type Question } from "./questions";

/** S labels of the 合成記録 table (its rows have 9 cells), with S15 and S16 written as their one unit and S40–S51 expanded. */
function tableUnits(doc: string) {
  const ids = doc.split(/\r?\n/).filter(line => /^\| S\d{2}/.test(line) && line.split("|").length === 11).map(line => line.split("|")[1].trim());
  return ids.flatMap(id => {
    const range = /^S(\d{2})–S(\d{2})$/.exec(id);
    if (range) return Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => `S${Number(range[1]) + i}`);
    return [id === "S15" || id === "S16" ? "S15/S16" : id];
  });
}

describe("eval-set-v1 fixed set", () => {
  let store: Lp2Store; let fixture: Fixture;
  beforeAll(async () => {
    store = new EmbeddedLp2Store(); await store.initialize();
    const built = await buildFixedSet(createServices(store), store);
    // The change steps run on a fixture restored from the saved unit map, as a method run does over a creation's copy.
    fixture = Fixture.restore(built.services, store, structuredClone(built.units));
    expect(fixture.units).toEqual(built.units);
    await fixture.c1(); await fixture.c2(); await fixture.c3();
  }, 60_000);
  afterAll(async () => { await store?.close(); });

  const status = async (owner: string, id: string) => (await store.query<{ status: string; revision: number }>(owner, "SELECT status,revision FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];

  it("maps every unit of the 合成記録 table, and every created record, to exactly one unit", async () => {
    const doc = await readFile(evalSetDocUrl, "utf8");
    const labels = new Set(tableUnits(doc));
    expect(labels.size).toBe(52);
    for (const label of labels) expect(fixtureUnits, label).toContain(label);
    expect(new Set(Object.keys(fixture.units))).toEqual(new Set([...fixtureUnits, ...auxiliaryUnits]));
    for (const [label, unit] of Object.entries(fixture.units)) expect(unit.members.length, label).toBeGreaterThan(0);
    const members = Object.values(fixture.units).flatMap(unit => unit.members.map(m => m.id));
    expect(new Set(members).size).toBe(members.length);
    for (const [key, owner] of [["A", ownerA], ["B", ownerB]] as const) {
      const rows = (await store.query<{ id: string; record_type: string }>(owner, "SELECT id,record_type FROM lp2.records WHERE owner_id=$1 AND record_type<>'owner_settings'", [owner])).rows;
      for (const row of rows) {
        const label = fixture.labelOf(row.id);
        expect(label, `${row.record_type} ${row.id}`).not.toBeNull();
        expect(fixture.units[label!].owner).toBe(key);
      }
      expect(rows.length).toBe(Object.values(fixture.units).filter(unit => unit.owner === key).flatMap(unit => unit.members).length);
    }
  });

  it("keeps the unit memberships of 前提と表記", () => {
    const types = (label: string) => fixture.units[label].members.map(m => m.type).sort();
    expect(types("S06")).toEqual(["food_entry", "schedule"]);
    expect(types("S15/S16")).toEqual(["activity", "exercise_entry"]);
    expect(types("S17")).toEqual(["exercise_entry", "schedule"]);
    expect(types("S26")).toEqual(["activity", "work_session"]);
    expect(types("S30")).toEqual(["activity", "learning_session"]);
    expect(types("S10")).toEqual(["allocation", "purchase", "purchase_line", "stock_movement", "transaction"]);
    expect(types("S11")).toEqual(["allocation", "purchase", "purchase_line", "stock_movement", "transaction"]);
    for (const label of ["S10p", "S11p", "S13p", "S14p", "S09", "S52", "S53"]) expect(types(label), label).toEqual(["inventory_state", "product"]);
    expect(types("S02")).toEqual(["food_entry", "stock_movement"]);
    // C1 supersedes S03's output movement; both movements stay in S03.
    expect(types("S03")).toEqual(["food_entry", "stock_movement", "stock_movement"]);
    expect(types("S12")).toEqual(["source_item"]);
    expect(types("S36")).toEqual(["activity"]);
    expect(types("S36s")).toEqual(["source_item"]);
  });

  it("has the 状態・版 of the table after C1-C3", async () => {
    const id = (label: string, type: string) => fixture.memberId(label, type);
    for (const [label, type] of [["S13", "purchase"], ["S19", "activity"], ["S25", "task"], ["S32", "learning_session"], ["S32", "activity"], ["S04", "food_entry"]])
      expect((await status(ownerA, id(label, type))).status, label).toBe("cancelled");
    for (const [label, type] of [["S13p", "product"], ["S11", "purchase"], ["S02", "food_entry"], ["S36", "activity"]])
      expect((await status(ownerA, id(label, type))).status, label).toBe("active");
    expect(await status(ownerA, id("S03", "food_entry"))).toEqual({ status: "active", revision: 2 });
    const task = (await store.query<{ state: string }>(ownerA, "SELECT state FROM lp2.tasks WHERE owner_id=$1 AND id=$2", [ownerA, id("S23", "task")])).rows[0];
    expect(task.state).toBe("completed");
    const source = (await store.query<{ raw_text: string }>(ownerA, "SELECT raw_text FROM lp2.source_items WHERE owner_id=$1 AND id=$2", [ownerA, id("S12", "source_item")])).rows[0];
    expect(source.raw_text).toBe("");
    const version = (await store.query<{ title: string; note: string }>(ownerA, "SELECT v.title,v.note FROM lp2.food_versions v WHERE v.owner_id=$1 AND v.entry_id=$2 AND v.revision=2", [ownerA, id("S03", "food_entry")])).rows[0];
    expect(version).toEqual({ title: "ハヤシライス", note: "デミグラスで煮込んだ" });
  });

  it("lets the baseline read every page of the current search", async () => {
    const all: Question = { id: "all", category: "structured", text: "", conditions: { undated: true, status: "all" }, input: null, expected: [], forbiddenUnits: [], forbiddenTerms: [], setting: "P0" };
    const result = await searchAllPages({ store, services: fixture.services, owner: ownerA, db: null }, all, 7);
    const ids = (await store.query<{ id: string }>(ownerA, "SELECT id FROM lp2.records WHERE owner_id=$1 AND record_type<>'owner_settings'", [ownerA])).rows.map(row => row.id);
    expect(ids.length).toBeGreaterThan(7 * 10);
    expect(result.records.map(r => r.id).sort()).toEqual(ids.sort());
    expect(result.count).toBe(ids.length);
  });

  it("switches the settings P1, P2 and back to P0 (C4, C5)", async () => {
    const services = fixture.services;
    for (const [setting, work, health] of [["P1", false, true], ["P2", true, false], ["P0", true, true]] as const) {
      await fixture.setting(setting);
      const { config } = await services.settings.get(ownerA);
      expect([config.search_work, config.search_health], setting).toEqual([work, health]);
    }
    expect((await services.settings.get(ownerA)).revision).toBe(3);
  });
});
