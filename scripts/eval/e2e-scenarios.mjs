// #231 A07 (2026-11-24 revision): the E2E benchmark follows the #229 scenario manifest. One generation from the seed
// writes the scenario set (scenarios/manifest.json, fixtures, ie/docs.jsonl) into the run directory; the benchmark's
// gold corpus must be that set's diary docs (checked by hash), and the background scenarios below are seeded through
// Commands before any configuration runs, so every configuration starts from the manifest's seeded state and must end
// (after undo) in it again. The scenarios define no diary input of their own, so manual, rerecord and natural input are
// compared on the set's diary docs; their gold is the end-state delta.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inputHash } from "./compare.mjs";
import { generate, writeScenarioSet } from "./scenarios/generate.mjs";
import { seedScenarios, session } from "./scenarios/seed.mjs";

/** Scenarios seeded as the benchmark's start state: a full day across areas, and plan versus actual (#229 A03). */
export const BACKGROUND_SCENARIOS = ["SC-DAY-ALL-AREAS", "SC-PLAN-VS-ACTUAL"];

/**
 * Generates and writes the scenario set into `dir/scenarios` and returns {report, seed(ctx, log)}: `report` names the
 * manifest (path, sha256, generator version, the ie docs file hash) and whether the benchmark corpus is exactly its
 * diary docs of `splits`/`dataKinds`; `seed` seeds BACKGROUND_SCENARIOS on the app (seed-report.json) and fails on any
 * failed step or check.
 */
export function generateScenarioBackground({ dir, seed, atus, splits, dataKinds, corpus = null, password = "lifepilot-local" }) {
  const generated = generate({ seed, atus });
  const manifest = writeScenarioSet(join(dir, "scenarios"), { seed, ...generated });
  const path = join(dir, "scenarios", "manifest.json");
  const docs = generated.docs.filter(doc => splits.includes(doc.split) && dataKinds.includes(doc.data_kind));
  const fixtures = generated.fixtures.filter(fixture => BACKGROUND_SCENARIOS.includes(fixture.id));
  const report = {
    path: "scenarios/manifest.json", sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), generator_version: manifest.generator_version, seed,
    ie_docs_sha256: manifest.files["ie/docs.jsonl"], ie_docs: docs.length, ie_input_hash: inputHash(docs.map(doc => ({ doc_id: doc.doc_id, split: doc.split, text: doc.text }))),
    corpus_matches: null, start_state: fixtures.map(fixture => fixture.id), seeded: null,
  };
  if (corpus) report.corpus_matches = inputHash(corpus.map(doc => ({ doc_id: doc.doc_id, split: doc.split, text: doc.text }))) === report.ie_input_hash;
  return {
    report,
    /** Seeds the background scenarios (the driver calls it before its connections exist) and checks the corpus. */
    async seed(ctx, log = () => {}, benchmarkCorpus = null) {
      if (benchmarkCorpus) report.corpus_matches = inputHash(benchmarkCorpus.map(doc => ({ doc_id: doc.doc_id, split: doc.split, text: doc.text }))) === report.ie_input_hash;
      if (report.corpus_matches === false) throw new Error("the benchmark corpus is not the scenario set's diary docs (input_hash differs)");
      const http = session(ctx.origin);
      await http.login(password);
      const seeded = await seedScenarios(http, fixtures, { log });
      writeFileSync(join(dir, "seed-report.json"), `${JSON.stringify({ ...seeded, seed }, null, 2)}\n`);
      report.seeded = { ok: seeded.ok, totals: seeded.totals };
      if (!seeded.ok) throw new Error("seeding the background scenarios failed (see seed-report.json)");
    },
  };
}
