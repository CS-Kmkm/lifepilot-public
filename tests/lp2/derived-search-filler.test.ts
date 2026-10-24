import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkFiller, evalInputWords, fillerCounts, generateFiller } from "../../scripts/derived-search/latency-filler.mjs";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { dispatchCommand, type CommandKind, type Lp2Services } from "../../src/lp2/commands";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2HealthService } from "../../src/lp2/health";
import { Lp2LearningService } from "../../src/lp2/learning";
import { Lp2ReviewSearchService } from "../../src/lp2/review-search";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store } from "../../src/lp2/types";
import { Lp2WorkService } from "../../src/lp2/work";

// #102: the latency set's filler is fixed by version; its hash is recorded in the evaluation-set document.
const pinned = "7cc23f3c352362930f56d07843ba3fbe644e8e028fff7e1a5aab40bf01d2d6b7";

describe("derived-search latency filler (filler-v1)", () => {
  const filler = generateFiller();
  it("is fixed: 10,000 units in the documented counts and the recorded hash", async () => {
    expect(filler.units).toHaveLength(10000);
    expect(Object.values(fillerCounts).reduce((sum, n) => sum + n, 0)).toBe(10000);
    expect(new Set(filler.units.map(unit => unit.input.operation_key)).size).toBe(10000);
    expect(filler.sha256).toBe(pinned);
    expect(generateFiller().sha256).toBe(pinned);
    // --out writes exactly this string, so the written file's SHA-256 is the recorded one.
    expect(createHash("sha256").update(JSON.stringify(filler.units)).digest("hex")).toBe(pinned);
    const doc = await readFile(new URL("../../docs/refactoring/derived-search-eval-set-20261023.md", import.meta.url), "utf8");
    expect(doc).toContain(pinned);
  });
  it("uses exactly the document's input words and rejects a unit containing one", async () => {
    const doc = await readFile(new URL("../../docs/refactoring/derived-search-eval-set-20261023.md", import.meta.url), "utf8");
    const rows = doc.split("\n").filter(line => /^\| Q\d{2} \|/.test(line)).map(line => line.split("|")[5].trim());
    expect(rows).toHaveLength(47);
    expect(new Set(evalInputWords)).toEqual(new Set(rows.filter(cell => cell !== "—").flatMap(cell => cell.split(/\s+/))));
    expect(() => checkFiller([{ id: "x", command: "task.create", input: { operation_key: "x", title: "粗大ゴミ前の確認", intended_on: "2029-01-01" } }])).not.toThrow();
    expect(() => checkFiller([{ id: "x", command: "task.create", input: { operation_key: "x", title: "ｶﾚｰの準備", intended_on: "2029-01-01" } }])).toThrow(/カレー/);
    expect(() => checkFiller([{ id: "x", command: "task.create", input: { operation_key: "x", title: "書類", intended_on: "2030-10-01" } }])).toThrow(/2029/);
  });

  describe("runs through the public Commands", () => {
    let store: Lp2Store; let services: Lp2Services;
    beforeAll(async () => {
      store = new EmbeddedLp2Store(); await store.initialize();
      services = { food: new Lp2FoodService(store), work: new Lp2WorkService(store), learning: new Lp2LearningService(store), tasks: new Lp2TaskService(store), activities: new Lp2ActivityService(store),
        exercise: new Lp2ExerciseService(store), schedules: new Lp2ScheduleService(store), service: new Lp2Service(store), health: new Lp2HealthService(store) } as unknown as Lp2Services;
    }, 60_000);
    afterAll(async () => { await store?.close(); });
    it("creates the first units of every kind and time shape, and no input word finds them", async () => {
      const owner = randomUUID(), shapes = new Set<string>();
      // The first four units of each Command, plus the first unit of every time kind it uses (interval, duration, unknown, date).
      const sample = filler.units.filter((unit, index) => {
        const shape = `${unit.command}:${JSON.stringify(unit.input, (key, value) => (key === "" || key === "kind" || (typeof value === "object" && value !== null) ? value : undefined))}`;
        const first = !shapes.has(shape); shapes.add(shape);
        return first || filler.units.findIndex(other => other.command === unit.command) + 4 > index;
      });
      expect(new Set(sample.map(unit => unit.command)).size).toBe(Object.keys(fillerCounts).length);
      for (const unit of sample) await expect(dispatchCommand(services, owner, unit.command as CommandKind, unit.input), unit.id).resolves.toBeDefined();
      const search = new Lp2ReviewSearchService(store);
      expect((await search.search(owner, { status: "all", limit: 100 })).items.length).toBeGreaterThanOrEqual(sample.length);
      for (const word of evalInputWords) expect((await search.search(owner, { q: word, status: "all" })).items, word).toEqual([]);
    }, 120_000);
  });
});
