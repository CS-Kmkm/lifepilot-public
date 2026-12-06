// IE evaluation runner (#229 A05): builds the task inputs, runs the systems under test, hands gold + predictions to
// the Python scorers (evaluation/, `lpeval ie score`) and writes ie-report.json. The design is in docs/evaluation/ie.md.
// Splits: dev + validation by default (with per-doc details). `final` scores test + challenge with aggregates only; its
// gold, predictions and details live in a temporary directory removed afterwards. Independence of the final score is
// not claimed: the generator and its wording are in the repository the improving agent reads.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "../scenarios/generate.mjs";
import { canonicalJson } from "../scenarios/util.mjs";
import { challengeDocs } from "./challenge.mjs";
import { repoRoot } from "../lib.mjs";
import { SYSTEMS, TASKS, predictAll } from "./systems.mjs";

export const IE_REPORT_SCHEMA = "lifepilot.eval.ie-report/v1";
export const DEV_SPLITS = ["dev", "validation"];
export const FINAL_SPLITS = ["test", "challenge"];
const DIARY_SPLITS = [...DEV_SPLITS, ...FINAL_SPLITS];
/** MASSIVE's official splits for each mode (its `train` is never scored). JaWildText has only its official `train`. */
const MASSIVE_SPLITS = { dev: ["validation"], final: ["test"] };

export const INDEPENDENCE = {
  claimed: false,
  reason: "the diary generator, its wording pools and the public gold are readable in the same repository and data cache as the improving agent; final runs only keep test/challenge details out of the run directory",
};
export const CONTAMINATION = {
  "diary-synthetic": { public_test_contamination_possible: false, note: "generated locally; the generator code is public in the repository" },
  "atus-2025": { public_test_contamination_possible: true, note: "public BLS microdata; the Japanese diary text is generated, the times are ATUS values" },
  "jawildtext-receipt-kie": { public_test_contamination_possible: true, note: "public on Hugging Face (2025-); a model may have seen the receipts" },
  "massive-ja-jp": { public_test_contamination_possible: true, note: "public since 2022, including its test split" },
};

/**
 * Whether a dataset may go to external inference, from the registry (`usage.external_inference`). Generated synthetic
 * text has no registry entry and is "allowed"; it still reaches an external endpoint only with --allow-external.
 */
export function externalInference(registryPath = join(repoRoot, "evaluation", "registry", "datasets.json")) {
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  const entries = Array.isArray(registry) ? registry : registry.datasets;
  return { synthetic: "allowed", ...Object.fromEntries(entries.map(entry => [entry.id, entry.usage?.external_inference === "approved" ? "allowed" : "not-approved"])) };
}

/** Which splits a run scores: dev+validation, or test+challenge with `final`. Asking for a held-out split without `final` is an error. */
export function resolveSplits({ final = false, split = null } = {}) {
  const allowed = final ? FINAL_SPLITS : DEV_SPLITS;
  if (split === null) return allowed;
  const wanted = [split].flat().flatMap(value => String(value).split(",")).filter(Boolean);
  const unknown = wanted.filter(value => !DIARY_SPLITS.includes(value));
  if (unknown.length) throw new Error(`unknown split ${unknown.join(", ")}; known: ${DIARY_SPLITS.join(", ")}`);
  const held = wanted.filter(value => !allowed.includes(value));
  if (held.length) throw new Error(final ? `--final scores only ${FINAL_SPLITS.join(", ")}` : `${held.join(", ")} is held out: score it with --final (aggregates only)`);
  return wanted;
}

/** The converted fixed sample of a public dataset (A02), checked against its manifest; never replaced by other data. */
export function loadPublic(dataDir, id) {
  const dir = join(dataDir, "converted", id, "v1");
  const manifestPath = join(dir, "manifest.json"), samplePath = join(dir, "sample.jsonl");
  if (!existsSync(manifestPath) || !existsSync(samplePath)) return { available: false, reason: `not converted: run pnpm eval:datasets --dataset ${id}`, records: [] };
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const bytes = readFileSync(samplePath);
  if (manifest.sample_sha256 !== createHash("sha256").update(bytes).digest("hex")) return { available: false, reason: "sample.jsonl does not match the sample_sha256 of its manifest", records: [] };
  return { available: true, reason: null, records: bytes.toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)), sample_sha256: manifest.sample_sha256, revision: manifest.revision ?? null, partial: manifest.partial ?? false, license: manifest.license ?? null };
}

/** Task inputs: `gold` records (written for the scorer) and `items` ({doc_id, text, gold}) for the systems. */
export const DATA_KINDS = ["synthetic", "semi-synthetic"];

export function buildTasks({ seed, atus, dataDir, splits, final, tasks = TASKS, permissions = externalInference(), dataKinds = DATA_KINDS }) {
  const built = {};
  if (tasks.includes("diary")) {
    // --data-kind narrows the diary corpus (e.g. synthetic only when a model may receive only synthetic text).
    const docs = [...generate({ seed, atus }).docs, ...challengeDocs(seed)].filter(doc => splits.includes(doc.split) && dataKinds.includes(doc.data_kind));
    built.diary = { available: true, reason: null, gold: docs, items: docs.map(doc => ({ doc_id: doc.doc_id, text: doc.text, gold: doc, external_inference: permissions[doc.data_kind === "synthetic" ? "synthetic" : doc.source?.dataset] ?? "not-approved" })), source: { seed, atus: atus.available ? { sample_sha256: atus.sample_sha256 } : { unavailable: atus.reason } } };
  }
  if (tasks.includes("receipt")) {
    const data = loadPublic(dataDir, "jawildtext-receipt-kie");
    // Receipts are images: text systems get no text (null); image input is Phase 4.
    built.receipt = { ...data, gold: data.records, items: data.records.map(record => ({ doc_id: record.id, text: null, image: record.image?.path ?? null, gold: record.gold })), source: { dataset: "jawildtext-receipt-kie", sample_sha256: data.sample_sha256 ?? null, revision: data.revision ?? null, partial: data.partial ?? null } };
  }
  if (tasks.includes("massive")) {
    const data = loadPublic(dataDir, "massive-ja-jp");
    const wanted = MASSIVE_SPLITS[final ? "final" : "dev"];
    const records = data.records.filter(record => wanted.includes(record.split));
    built.massive = { ...data, gold: records, items: records.map(record => ({ doc_id: record.id, text: record.utt, gold: record, external_inference: permissions["massive-ja-jp"] ?? "not-approved" })), source: { dataset: "massive-ja-jp", splits: wanted, sample_sha256: data.sample_sha256 ?? null } };
  }
  for (const value of Object.values(built)) delete value.records;
  return built;
}

const jsonl = records => records.map(record => `${canonicalJson(record)}\n`).join("");
const sha = text => createHash("sha256").update(text).digest("hex");

/**
 * #230 C02: totals of the prediction lines' `c02` records (extracted/failed documents, extractor issues by code, what the
 * mapping to ie-output/v2 dropped by reason, failures by kind), or null when the system is not a C02 system. #230 C03:
 * with resolver records (`c02.c03`), `c03` adds their totals (resolved documents, attribute statuses, rules, confirmation
 * reasons, derived values, event checks); absent otherwise.
 */
export function c02Totals(lines) {
  const records = lines.map(line => line.c02).filter(Boolean);
  if (!records.length) return null;
  const sum = (target, source) => { for (const [key, value] of Object.entries(source ?? {})) target[key] = (target[key] ?? 0) + value; return target; };
  const totals = { docs: lines.length, extracted: 0, failed: 0, chunks: 0, events: 0, issues: {}, dropped: {}, failures: {} };
  let c03 = null;
  for (const record of records) {
    totals[record.status === "extracted" ? "extracted" : "failed"]++;
    totals.chunks += record.chunks; totals.events += record.events;
    sum(totals.issues, record.issues); sum(totals.dropped, record.dropped);
    if (record.error) sum(totals.failures, { [record.error.kind]: 1 });
    if (record.c03) {
      c03 ??= { version: record.c03.version, resolved: 0, statuses: {}, rules: {}, reasons: {}, derived: {}, checks: {} };
      c03.resolved++;
      for (const key of ["statuses", "rules", "reasons", "derived", "checks"]) sum(c03[key], record.c03[key]);
    }
  }
  return c03 ? { ...totals, c03 } : totals;
}

/** One-line summary of a scored series for the console and the report. */
export function headline(task, series) {
  const f = value => (value === null || value === undefined ? "n/a" : value.toFixed(3));
  if (task === "diary") return `events F1 ${f(series.events.micro.f1)}, strict ${f(series.events_strict.micro.f1)}, attributes F1 ${f(series.attributes.micro.f1)}, exact ${f(series.exact.micro.f1)}${series.relations?.micro ? `, relations F1 ${f(series.relations.micro.f1)}` : ""}, failures ${series.docs - (series.outcomes.ok ?? 0)}/${series.docs}`;
  if (task === "receipt") return `official F1 ${f(series.official.score)} (parse errors ${series.official.parse_error_count}), LP line items F1 ${f(series.lp.events.micro.f1)}${series.lp.header ? `, LP header F1 ${f(series.lp.header.micro.f1)}` : ""}`;
  return `official-style slot F1 ${f(series.official_style.micro.f1)}, LP proxy F1 ${f(series.lp.micro.f1)}, failures ${series.docs - (series.outcomes.ok ?? 0)}/${series.docs}`;
}

/**
 * Runs every (task, system) pair and scores it. `scorer({task, gold, predictions, out, details})` returns an exit code
 * (the CLI passes `uv run lpeval ie score`). A scorer exit != 0 is a harness failure and fails the run.
 */
export async function runIe({ dir, runId = null, seed, atus, dataDir, final = false, split = null, systems = ["oracle", "empty", "rule"], extraSystems = [], unevaluatedSystems = [], limits = null, replay = null, tasks = TASKS, dataKinds = DATA_KINDS, scorer, log = () => {}, registerCleanup = () => {} }) {
  const splits = resolveSplits({ final, split });
  const built = buildTasks({ seed, atus, dataDir, splits, final, tasks, dataKinds });
  // Final runs keep gold, predictions and details out of the run directory (removed after scoring).
  const work = final ? mkdtempSync(join(tmpdir(), "lp-ie-final-")) : join(dir, "ie");
  mkdirSync(work, { recursive: true });
  // An interrupt exits through the run's cleanups, not through the finally below: register the removal there too
  // (the CLI stops child processes first, so a scorer still running cannot hold or recreate the directory).
  if (final) registerCleanup(() => rmSync(work, { recursive: true, force: true }));
  const results = [], unavailable = [];
  try {
    for (const [task, input] of Object.entries(built)) {
      if (!input.available) { unavailable.push({ task, reason: input.reason }); log(`${task}: unavailable (${input.reason})`); continue; }
      const goldText = jsonl(input.gold);
      const goldPath = join(work, `gold-${task}.jsonl`);
      writeFileSync(goldPath, goldText);
      const runs = [...systems.map(name => SYSTEMS[name]), ...extraSystems].filter(system => system.tasks.includes(task)).map(system => ({ system, lines: null }));
      if (replay?.[task]) runs.push({ system: { ...replay[task][0].system, replay: replay.path }, lines: replay[task] });
      for (const { system, lines: given } of runs) {
        const lines = given ?? await predictAll(system, task, input.items);
        // Replayed names are prefixed so a replay called "oracle" never overwrites the mock's files.
        const label = `${task}-${given ? "replay-" : ""}${system.name}`;
        const predictionsText = jsonl(lines);
        const predictions = join(work, `predictions-${label}.jsonl`), out = join(work, `score-${label}.json`);
        writeFileSync(predictions, predictionsText);
        const code = await scorer({ task, gold: goldPath, predictions, out, details: final ? null : join(work, `details-${label}.jsonl`) });
        if (code !== 0) throw new Error(`scorer exited ${code} for ${label}`);
        const score = JSON.parse(readFileSync(out, "utf8"));
        const series = Object.fromEntries(Object.entries(score.series).map(([key, value]) => [key, { ...value, headline: headline(task, value) }]));
        for (const [key, value] of Object.entries(series)) log(`${label} ${key}: ${value.headline}`);
        results.push({ task, system: { name: system.name, version: system.version ?? null, kind: given ? "replay" : system.kind, note: system.note ?? null, replay: system.replay ?? null, adapter: system.descriptor ?? null },
          gold_sha256: sha(goldText), predictions: { sha256: sha(predictionsText), lines: lines.length, unknown_doc_ids: score.predictions.unknown_count, contract_validation_failures: lines.filter(line => line.validation?.kind === "schema_error").length }, ...(c02Totals(lines) ? { c02: c02Totals(lines) } : {}), series });
      }
    }
  } finally {
    if (final) rmSync(work, { recursive: true, force: true });
  }
  const report = {
    schema: IE_REPORT_SCHEMA, run_id: runId, seed, final, splits, data_kinds: dataKinds, massive_splits: MASSIVE_SPLITS[final ? "final" : "dev"],
    details: final ? "omitted: final run (test/challenge details are not kept)" : "ie/details-<task>-<system>.jsonl",
    independence: INDEPENDENCE, contamination: CONTAMINATION,
    data: Object.fromEntries(Object.entries(built).map(([task, input]) => [task, { available: input.available, reason: input.reason, docs: input.gold.length, ...input.source }])),
    results, unavailable,
    systems_unevaluated: unevaluatedSystems,
    limits: limits ? { ...limits.state } : null,
    unevaluated: [
      // The runner cannot tell an approved real model from a stand-in on the same endpoint: it lists what ran and never
      // marks the real-model baseline as done.
      results.some(result => result.system.kind === "model")
        ? `real-model baseline: not decided by the runner; model systems in this run: ${[...new Set(results.filter(result => result.system.kind === "model").map(result => `${result.system.name} (${result.system.adapter?.destination}, model ${result.system.adapter?.model})`))].join(", ")}`
        : "real models: no model adapter ran in this run (see systems_unevaluated)",
      "receipt images are not sent to any system (Phase 4); receipt scores come from oracle/empty/replay only",
      "linking/relations: gold only for `uses` (activity -> purchased item) in the synthetic `linked` docs of dev/validation/test; other relation types, the challenge split, ATUS docs and receipts have none; relation evidence spans are not scored",
      "MASSIVE intent: LP systems do not predict intents",
    ],
  };
  writeFileSync(join(dir, "ie-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
