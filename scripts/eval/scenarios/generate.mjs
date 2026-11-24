// Scenario generation (#229 A03): the UI fixture plans of the catalog and the IE diary corpus, from one seed.
// Pure: no database, no network. The same seed and the same ATUS input give byte-identical files.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCENARIOS, buildPlan } from "./catalog.mjs";
import { atusDocs, syntheticDocs } from "./diary.mjs";
import { DEFAULT_SEED, canonicalJson, sha256, stream } from "./util.mjs";

export const GENERATOR_VERSION = "1";
export const SET_SCHEMA = "lifepilot.eval.scenario-set/v1";
export const FIXTURE_SCHEMA = "lifepilot.eval.scenario-fixture/v1";
/** ATUS respondent-days seeded into SC-ATUS-DAYS (from the fixed sample, dev split only: UI fixtures are not test data). */
const ATUS_UI_DAYS = 3;

/** The converted ATUS fixed sample (A02), or why it is unavailable. Never replaced by other data. */
export function loadAtus(dataDir) {
  const dir = join(dataDir, "converted", "atus-2025", "v1");
  const manifestPath = join(dir, "manifest.json"), samplePath = join(dir, "sample.jsonl");
  if (!existsSync(manifestPath) || !existsSync(samplePath)) return { available: false, reason: `not converted: run pnpm eval:datasets --dataset atus-2025 (looked in ${dir})`, days: [] };
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const bytes = readFileSync(samplePath);
  // A sample that does not match its manifest is an error of the cache, not a reason to use whatever is there.
  if (manifest.sample_sha256 !== createHash("sha256").update(bytes).digest("hex")) return { available: false, reason: "sample.jsonl does not match the sample_sha256 of its manifest", days: [] };
  const text = bytes.toString("utf8");
  const days = text.split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { available: true, reason: null, days, sample_sha256: manifest.sample_sha256, record_schema: manifest.record_schema ?? null, version: manifest.version ?? null };
}

/**
 * Generates every plan and doc. `atus` is loadAtus()'s result; when it is unavailable, SC-ATUS-DAYS is `unavailable`
 * and the corpus has no semi-synthetic docs (reported, not replaced).
 */
export function generate({ seed = DEFAULT_SEED, atus = { available: false, reason: "not loaded", days: [] }, only = null } = {}) {
  const selected = only ? SCENARIOS.filter(scenario => only.includes(scenario.id)) : SCENARIOS;
  const unknown = only?.filter(id => !SCENARIOS.some(scenario => scenario.id === id)) ?? [];
  if (unknown.length) throw new Error(`unknown scenario: ${unknown.join(", ")}`);
  const uiDays = atus.available ? stream(seed, "atus/ui").sample(atus.days.filter(day => day.split === "dev"), ATUS_UI_DAYS).sort((a, b) => a.id.localeCompare(b.id)) : [];
  const fixtures = selected.map(scenario => {
    const head = { schema: FIXTURE_SCHEMA, id: scenario.id, title: scenario.title, data_kind: scenario.data_kind, coverage: scenario.coverage, relates_to: scenario.relates_to, requires: scenario.requires, note: scenario.note ?? null, seed, window: scenario.year ? { from: `${scenario.year}-04-01` } : null };
    if (scenario.requires.includes("atus") && !atus.available) return { ...head, status: "unavailable", reason: atus.reason, steps: [], checks: [] };
    const plan = buildPlan(scenario, { seed, rng: stream(seed, `scenario/${scenario.id}`), atus: { days: uiDays } });
    const provenance = scenario.requires.includes("atus") ? { dataset: "atus-2025", record_ids: uiDays.map(day => day.id), synthetic_fields: ["date", "title", "domains"] } : null;
    return { ...head, status: "ready", provenance, ...plan };
  });
  const docs = [...syntheticDocs(seed), ...(atus.available ? atusDocs(seed, atus.days) : [])];
  return { fixtures, docs, atus: { available: atus.available, reason: atus.reason, sample_sha256: atus.sample_sha256 ?? null, ui_days: uiDays.map(day => day.id) } };
}

const tally = (items, key) => items.reduce((counts, item) => { const value = key(item); counts[value] = (counts[value] ?? 0) + 1; return counts; }, {});

/** Writes scenarios/{manifest.json, fixtures/SC-*.json, ie/docs.jsonl}; returns the manifest. */
export function writeScenarioSet(dir, { seed, fixtures, docs, atus }) {
  mkdirSync(join(dir, "fixtures"), { recursive: true });
  mkdirSync(join(dir, "ie"), { recursive: true });
  const files = {};
  const write = (name, text) => { writeFileSync(join(dir, name), text); files[name] = sha256(text); };
  for (const fixture of fixtures) write(`fixtures/${fixture.id}.json`, `${JSON.stringify(fixture, null, 2)}\n`);
  write("ie/docs.jsonl", docs.map(doc => `${canonicalJson(doc)}\n`).join(""));
  const manifest = {
    schema: SET_SCHEMA, generator_version: GENERATOR_VERSION, seed, atus,
    scenarios: fixtures.map(({ id, title, data_kind, status, coverage, relates_to, requires, steps, checks }) => ({ id, title, data_kind, status, coverage, relates_to, requires, steps: steps.length, checks: checks.length })),
    // Report series are kept apart: synthetic and semi-synthetic are counted separately, never summed.
    ie: Object.fromEntries(Object.entries(Object.groupBy(docs, doc => doc.data_kind)).map(([kind, group]) => [kind, { docs: group.length, events: group.reduce((sum, doc) => sum + doc.events.length, 0), splits: tally(group, doc => doc.split), phenomena: tally(group.flatMap(doc => doc.phenomena), value => value) }])),
    files,
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
