#!/usr/bin/env node
// Evaluation runner entry (#229 A01). One command per stage, each non-interactive, each writing a run directory
// .ai/eval-runs/<run-id>/ with run.json (schema lifepilot.eval.run/v1, docs/evaluation/README.md). Every resource a
// run starts (disposable PostgreSQL, app server) is stopped and removed when it ends, also on failure or Ctrl+C.
//   pnpm eval:doctor            preflight (exit 1 when a required item is missing)
//   pnpm eval:setup             install the pinned Chromium for Playwright
//   pnpm eval:env               disposable PostgreSQL (+ --server) held until Ctrl+C; prints the manifest path
//   pnpm eval:test [files]      vitest against a fresh disposable PostgreSQL (real-PostgreSQL tests no longer skip)
//   pnpm eval:ui [--suite s]    build, start on fresh databases, run the UI evaluation suite, summarise, clean up
//   pnpm eval:datasets [action] public dataset fetch/convert/verify via evaluation/ (uv); --offline, --full, --dataset id
//   pnpm eval:scenarios [generate|seed]  scenario fixtures + IE diary corpus (seed: through Commands on a fresh server)
//   pnpm eval:ie [--final]      IE evaluation: diary corpus + public gold, mock/replay systems, Python scorers (no DB)
//   pnpm eval:compare           IE system comparison on dev/validation (--final-test: test, aggregates only); no DB
//   pnpm eval:e2e               E2E benchmark: input -> extraction -> candidate -> correction -> apply -> query/undo through
//                               the LP2 API on a fresh server (--driver in-memory: the unit-test model, no DB)
//   pnpm eval:smoke [--python]  network-free checks of the evaluation tooling (CI runs it without --python)
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { doctor, format } from "./doctor.mjs";
import { RUN_SCHEMA, createRunDirectory, freePort, gitInfo, isolatedEnv, localEnvFiles, makeRunId, parseArgs, repoRoot, run, stopAll, strippedEnvNames, waitFor, writeJson } from "./lib.mjs";
import { startDisposablePostgres } from "./postgres.mjs";
import { SUITES, summarizePlaywright } from "./ui.mjs";
import { generate, loadAtus, writeScenarioSet } from "./scenarios/generate.mjs";
import { seedScenarios, session } from "./scenarios/seed.mjs";
import { buildUiReport, renderUiReportHtml } from "./report.mjs";
import { DEFAULT_SEED } from "./scenarios/util.mjs";
import { DATA_KINDS, resolveSplits, runIe } from "./ie/run.mjs";
import { DEFAULT_SYSTEMS, SYSTEMS, TASKS, readReplay } from "./ie/systems.mjs";
import { MODEL_SYSTEMS, limitsOf, modelSystems } from "./ie/models.mjs";
import { DEFAULT_SELECTION, reviewCaptures, selectCaptures } from "./vision.mjs";
import { stopCliChildren } from "./adapters/cli.mjs";
import { DEFAULT_COMPARE_SYSTEMS, METRICS, compareSystems, manifestTemperature, promptHash, resolveCompareSplits, runCompare } from "./compare.mjs";
import { DEFAULT_EXPERIMENT, appendLedger, experimentState, readLedger, systemVariables, variableCheck } from "./compare-iterations.mjs";
import { DEFAULT_BASELINE, DEFAULT_IMPROVED, E2E_REPLAY_SYSTEMS, E2E_SYSTEMS, ENTRY_PATHS, IN_MEMORY_DRIVER, POLICY_NAMES, runE2eBenchmark } from "./e2e-benchmark.mjs";
import { createAppDriver } from "./e2e-app-driver.mjs";
import { generateScenarioBackground } from "./e2e-scenarios.mjs";

const node = process.execPath;
/** The append-only iteration ledger of eval:compare (gitignored with the runs; compare-iterations.mjs). */
const COMPARE_LEDGER = join(repoRoot, ".ai", "eval-runs", "compare-iterations.jsonl");
const uvCommand = process.platform === "win32" ? "uv.exe" : "uv";
const bin = { next: join(repoRoot, "node_modules/next/dist/bin/next"), playwright: join(repoRoot, "node_modules/@playwright/test/cli.js"), vitest: join(repoRoot, "node_modules/vitest/vitest.mjs") };

/** Creates the run, records run.json before and after `body`, and always runs cleanups. Returns the exit code. */
async function withRun(command, options, body) {
  const git = gitInfo();
  const runId = makeRunId(new Date(), git.commit ?? "nocommit");
  const dir = createRunDirectory(runId);
  const record = {
    schema: RUN_SCHEMA, run_id: runId, command, options, status: "running", exit_code: null,
    started_at: new Date().toISOString(), finished_at: null, git,
    environment: {
      os: process.platform, arch: process.arch, node: process.versions.node,
      host_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // Names only: inherited variables the runner did not pass on, and local .env files whose keys it blanked.
      stripped_env: strippedEnvNames(), local_env_files: localEnvFiles(),
    },
    fixed: null, steps: [], results: null, errors: [],
  };
  const save = () => writeJson(join(dir, "run.json"), record);
  const cleanups = [];
  const step = async (name, action) => {
    const entry = { name, status: "running", started_at: new Date().toISOString(), duration_ms: null };
    record.steps.push(entry); save();
    const start = Date.now();
    // A child's exit code is the step's outcome: non-zero fails the step even though the caller decides what follows.
    try { const value = await action(); entry.status = typeof value === "number" && value !== 0 ? "failed" : "passed"; if (entry.status === "failed") entry.exit_code = value; return value; }
    catch (error) { entry.status = "failed"; entry.error = String(error?.message ?? error); throw error; }
    finally { entry.duration_ms = Date.now() - start; save(); }
  };
  // Every caller waits for the same cleanup: an interrupt and a body that fails because of it must not race to exit.
  let interrupted = null;
  let finishing = null;
  const finish = code => finishing ??= (async () => {
    for (const cleanup of cleanups.reverse()) { try { await cleanup(); } catch (error) { record.errors.push(`cleanup: ${error.message}`); } }
    await stopAll();
    const exit = interrupted ? 130 : code;
    record.exit_code = exit; record.status = interrupted ? "interrupted" : exit === 0 ? "passed" : "failed"; record.finished_at = new Date().toISOString();
    save();
    return exit;
  })();
  // A second signal quits at once (escape hatch if cleanup hangs); the first runs the shared cleanup.
  const interrupt = signal => { if (interrupted) { console.error("second interrupt: exiting without waiting for cleanup"); process.exit(130); } interrupted = signal; record.errors.push(`interrupted by ${signal}`); finish(130).then(exit => process.exit(exit)); };
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt);
  console.log(`run ${runId} -> ${dir}`);
  let code = 1;
  try { code = await body({ dir, runId, record, step, cleanups, save }); }
  catch (error) { if (!interrupted) { record.errors.push(String(error?.message ?? error)); console.error(`eval ${command}: ${error?.message ?? error}`); } code = 1; }
  const exit = await finish(code);
  console.log(`run ${runId}: ${record.status} (exit ${exit})`);
  return exit;
}

async function preflight(step, record, needs) {
  return step("doctor", async () => {
    const result = await doctor({ needs });
    record.doctor = result.checks.map(({ name, ok, required, detail }) => ({ name, ok, required, detail }));
    console.log(format(result));
    if (!result.ok) throw new Error(`missing: ${result.missing.join(", ")}`);
    record.environment.chromium = result.checks.find(check => check.name === "chromium")?.detail ?? null;
    record.environment.pnpm = result.checks.find(check => check.name === "pnpm")?.detail.match(/found (\S+);/)?.[1] ?? null;
  });
}

async function startPostgres({ dir, step, cleanups, record }, keep) {
  // The stop is registered before the cluster starts, so an interrupt during initdb or startup still removes it.
  const postgres = await step("postgres", () => startDisposablePostgres(dir, { register: stop => cleanups.push(() => stop({ keep })) }));
  record.environment.postgres = postgres.version;
  record.databases = Object.fromEntries(Object.entries(postgres.urls).map(([purpose, url]) => [purpose, new URL(url).pathname.slice(1)]));
  return postgres;
}

async function startServer({ dir, step, cleanups }, databaseUrl, { timezone = null, seed = null } = {}, logName = "server.log") {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  // LIFEPILOT_APP_ORIGIN is the eval origin: a value from a local .env file must not reject the same-origin check.
  const env = { ...isolatedEnv(process.env, { timezone, seed }), NODE_ENV: "production", LIFEPILOT_LOCAL_ONLY: "1", LIFEPILOT_APP_ORIGIN: origin, LIFEPILOT_LP2_DATABASE_URL: databaseUrl, LIFEPILOT_PASSWORD: "lifepilot-local", LIFEPILOT_SESSION_SECRET: randomBytes(32).toString("hex") };
  const server = run(node, [bin.next, "start", "--hostname", "127.0.0.1", "--port", String(port)], { env, log: join(dir, logName), wait: false });
  cleanups.push(() => server.stop());
  await step("server", async () => {
    let exited = false; server.exited.then(() => { exited = true; });
    await waitFor(async () => {
      if (exited) throw new Error(`server exited before readiness (see ${logName})`);
      return (await fetch(`${origin}/api/auth/status`)).status < 500;
    }, { timeoutMs: 120_000, what: "app server" }).catch(error => { if (exited) throw new Error(`server exited before readiness (see ${logName})`); throw error; });
  });
  return { origin, port, exited: server.exited };
}

/** production build unless --reuse-build finds one. */
async function build({ dir, step, record }, options, fixed = {}) {
  if (!(options["reuse-build"] && existsSync(join(repoRoot, ".next", "BUILD_ID")))) {
    await step("build", async () => { const code = await run(node, [bin.next, "build"], { env: isolatedEnv(process.env, fixed), log: join(dir, "build.log") }); if (code !== 0) throw new Error(`next build exited ${code} (see build.log)`); });
  } else record.steps.push({ name: "build", status: "skipped", detail: "--reuse-build" });
}

async function commandUi(options) {
  const suite = SUITES[options.suite ?? "baseline"];
  if (!suite) { console.error(`unknown suite ${options.suite}; known: ${Object.keys(SUITES).join(", ")}`); return 2; }
  // --compare <run-id>: checked before anything starts, so a typo does not cost a build and two servers.
  let compareDir = null;
  if (options.compare !== undefined) {
    if (typeof options.compare !== "string" || !/^[0-9A-Za-z-]+$/.test(options.compare)) { console.error("--compare needs the run id of an earlier capture run"); return 2; }
    compareDir = join(repoRoot, ".ai", "eval-runs", options.compare, "captures");
    if (!existsSync(compareDir)) { console.error(`--compare ${options.compare}: no captures in ${compareDir}`); return 2; }
  }
  return withRun("ui", options, async context => {
    const { dir, step, record } = context;
    const fixed = { timezone: suite.fixed.timezone, seed: suite.fixed.seed };
    record.fixed = suite.fixed;
    await preflight(step, record, ["app", "browser", "postgres"]);
    await build(context, options, fixed);
    const postgres = await startPostgres(context, Boolean(options.keep));
    const { origin } = await startServer(context, postgres.urls.live, fixed);
    const extra = compareDir ? { LIFEPILOT_EVAL_COMPARE_DIR: compareDir } : {};
    if (suite.servers?.includes("empty")) {
      // A second server on the `tests` database, which nothing is ever written to: the empty (first use) state.
      const empty = await startServer({ ...context, step: (name, action) => step(`${name}-empty`, action) }, postgres.urls.tests, fixed, "server-empty.log");
      extra.LIFEPILOT_EVAL_EMPTY_ORIGIN = empty.origin;
    }
    if (suite.seed) {
      const seed = suite.fixed.seed;
      const generated = await step("generate", () => generate({ seed, atus: loadAtus(dataDirOf(options)) }));
      writeScenarioSet(join(dir, "scenarios"), { seed, ...generated });
      const seeded = await step("seed", async () => { const http = session(origin); await http.login("lifepilot-local"); return seedScenarios(http, generated.fixtures, { log: line => console.log(line) }); });
      writeJson(join(dir, "seed-report.json"), { ...seeded, run_id: context.runId, seed });
      record.seed = { ok: seeded.ok, totals: seeded.totals, series: seeded.series };
      if (!seeded.ok) throw new Error("seeding the scenarios failed (see seed-report.json)");
      await step("analyze", () => postgres.analyze("live"));
      extra.LIFEPILOT_EVAL_SCENARIOS_DIR = join(dir, "scenarios");
    }
    const report = join(dir, "playwright-report.json");
    const exit = await step("playwright", async () => {
      const env = { ...isolatedEnv(process.env, fixed), ...extra, LIFEPILOT_TEST_ORIGIN: origin, LIFEPILOT_TEST_PASSWORD: "lifepilot-local", PLAYWRIGHT_JSON_OUTPUT_NAME: report, LIFEPILOT_EVAL_RUN_ID: context.runId, LIFEPILOT_EVAL_RUN_DIR: dir, ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}) };
      return run(node, [bin.playwright, "test", ...suite.specs, "--config", suite.config, "--reporter", "list,json", "--output", join(dir, "playwright")], { env, log: join(dir, "playwright.log") });
    });
    record.results = existsSync(report) ? summarizePlaywright(JSON.parse(readFileSync(report, "utf8")), suite) : null;
    writeJson(join(dir, "results.json"), { schema: "lifepilot.eval.ui-results/v1", run_id: context.runId, suite: suite.name, ...record.results });
    if (suite.report && record.results) {
      const uiReport = buildUiReport(record.results, { runId: context.runId, seed: suite.fixed.seed });
      writeJson(join(dir, "ui-report.json"), uiReport);
      writeFileSync(join(dir, "ui-report.html"), renderUiReportHtml(uiReport, dir));
      record.results = { ...record.results, tests: undefined, ui_report: { totals: uiReport.totals, series: uiReport.series } };
      console.log(`ui report: ${uiReport.totals.captured} captures, ${uiReport.totals.issues} issues -> ${join(dir, "ui-report.html")}`);
    }
    if (exit !== 0) throw new Error(`playwright exited ${exit} (see playwright.log)`);
    return 0;
  });
}

async function commandTest(options, files) {
  return withRun("test", options, async context => {
    const { dir, step, record } = context;
    await preflight(step, record, ["app", "postgres"]);
    const postgres = await startPostgres(context, Boolean(options.keep));
    const env = { ...isolatedEnv(), LIFEPILOT_LP2_TEST_DATABASE_URL: postgres.urls.tests, LIFEPILOT_LP2_RESTORE_DATABASE_URL: postgres.urls.restore };
    const report = join(dir, "vitest-report.json");
    const code = await step("vitest", () => run(node, [bin.vitest, "run", ...files, "--reporter=default", "--reporter=json", `--outputFile.json=${report}`], { env, log: join(dir, "vitest.log") }));
    if (existsSync(report)) {
      const { numTotalTests, numPassedTests, numFailedTests, numPendingTests, numTodoTests } = JSON.parse(readFileSync(report, "utf8"));
      record.results = { totals: { tests: numTotalTests, passed: numPassedTests, failed: numFailedTests, skipped: numPendingTests + numTodoTests }, real_postgres: true };
    }
    if (code !== 0) throw new Error(`vitest exited ${code} (see vitest.log)`);
    return 0;
  });
}

async function commandEnv(options) {
  return withRun("env", options, async context => {
    const { dir, step, record } = context;
    await preflight(step, record, ["app", "postgres"]);
    const postgres = await startPostgres(context, Boolean(options.keep));
    const manifest = { tests: postgres.urls.tests, restore: postgres.urls.restore, live: postgres.urls.live };
    const ended = [postgres.exited.then(() => "postgres")];
    if (options.server) { const server = await startServer(context, postgres.urls.live); manifest.origin = server.origin; ended.push(server.exited.then(() => "server")); }
    writeJson(join(dir, "manifest.json"), manifest);
    console.log(`manifest (contains disposable credentials): ${join(dir, "manifest.json")}`);
    console.log("holding until Ctrl+C / SIGTERM; everything is removed on exit");
    // A timer keeps the process alive (an unsettled promise alone would not); a child that ends on its own fails the run.
    const keepAlive = setInterval(() => {}, 60_000);
    try { throw new Error(`${await Promise.race(ended)} exited while held (see its log)`); }
    finally { clearInterval(keepAlive); }
  });
}

/**
 * Public datasets (#229 A02): runs the Python CLI (evaluation/, uv-locked) inside a run record. A refused or missing
 * download fails the run with the typed reason; nothing is replaced by other data. Blocked datasets are reported only.
 */
async function commandDatasets(options, rest) {
  return withRun("datasets", options, async context => {
    const { dir, step, record } = context;
    await preflight(step, record, ["python"]);
    const report = join(dir, "datasets-report.json");
    const args = ["run", "--project", "evaluation", "--frozen", "lpeval", "datasets", ...(rest.length ? rest : ["all"]), "--report", report];
    for (const flag of ["offline", "full"]) if (options[flag]) args.push(`--${flag}`);
    const ids = options.dataset === undefined ? [] : [options.dataset].flat();
    if (ids.some(id => typeof id !== "string")) throw new Error("--dataset needs an id");
    for (const id of ids) args.push("--dataset", id);
    // LIFEPILOT_EVAL_DATA_DIR is not inherited (isolatedEnv), so a different cache is passed explicitly.
    const dataDir = options["data-dir"] ?? process.env.LIFEPILOT_EVAL_DATA_DIR;
    if (typeof dataDir === "string") args.push("--data-dir", dataDir);
    const code = await step("lpeval", () => run(uvCommand, args, { env: isolatedEnv(), log: join(dir, "datasets.log") }));
    record.results = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : null;
    if (code !== 0) throw new Error(`lpeval exited ${code}: see datasets-report.json (a dataset failed; its real-data evaluation is not done)`);
    return 0;
  });
}

/** Converted public data (A02): --data-dir, LIFEPILOT_EVAL_DATA_DIR or .ai/eval-data. */
const dataDirOf = options => (typeof options["data-dir"] === "string" ? options["data-dir"] : process.env.LIFEPILOT_EVAL_DATA_DIR ?? join(repoRoot, ".ai", "eval-data"));

/**
 * Scenario fixtures and the IE diary corpus (#229 A03). `generate` writes scenarios/ into the run directory without a
 * database; `seed` also seeds every ready fixture through Commands on a fresh disposable server and checks the reads.
 * ATUS-based (semi-synthetic) parts need the converted ATUS sample; without it they are reported unavailable.
 */
async function commandScenarios(options, rest) {
  const action = rest[0] ?? "generate";
  if (!["generate", "seed"].includes(action)) { console.error("usage: pnpm eval:scenarios [generate|seed] [--seed n] [--scenario SC-id]... [--data-dir dir] [--reuse-build] [--keep]"); return 2; }
  if (options.seed !== undefined && !(typeof options.seed === "string" && /^\d{1,15}$/.test(options.seed))) { console.error("--seed needs a non-negative integer"); return 2; }
  const seed = options.seed === undefined ? DEFAULT_SEED : Number(options.seed);
  const only = options.scenario === undefined ? null : [options.scenario].flat();
  if (only?.some(id => typeof id !== "string")) { console.error("--scenario needs an id"); return 2; }
  return withRun("scenarios", options, async context => {
    const { dir, step, record } = context;
    record.fixed = { timezone: "Asia/Tokyo", seed, viewports: null, note: "scenario dates are far-future windows per scenario; commands carry explicit Asia/Tokyo times" };
    const dataDir = dataDirOf(options);
    const set = await step("generate", () => {
      const atus = loadAtus(dataDir);
      const generated = generate({ seed, atus, only });
      const manifest = writeScenarioSet(join(dir, "scenarios"), { seed, ...generated });
      console.log(`scenarios: ${manifest.scenarios.map(scenario => `${scenario.id}${scenario.status === "ready" ? "" : ` (${scenario.status})`}`).join(", ")}`);
      console.log(`ie docs: ${Object.entries(manifest.ie).map(([kind, value]) => `${kind} ${value.docs} docs / ${value.events} events`).join("; ")}`);
      if (!atus.available) console.log(`atus unavailable: ${atus.reason}`);
      return { generated, manifest };
    });
    record.results = { generate: { seed, atus: set.manifest.atus, scenarios: set.manifest.scenarios.map(({ id, status }) => ({ id, status })), ie: set.manifest.ie } };
    // A scenario named with --scenario must be seeded: an unavailable one fails the run (before any server starts)
    // instead of passing silently. Without --scenario, unavailable ones are reported and the rest is seeded.
    const missing = only ? set.generated.fixtures.filter(fixture => fixture.status === "unavailable") : [];
    if (missing.length) throw new Error(`requested but unavailable: ${missing.map(fixture => `${fixture.id} (${fixture.reason})`).join(", ")}`);
    if (action === "generate") return 0;
    await preflight(step, record, ["app", "postgres"]);
    await build(context, options);
    const postgres = await startPostgres(context, Boolean(options.keep));
    const { origin } = await startServer(context, postgres.urls.live, { timezone: "Asia/Tokyo", seed });
    const report = await step("seed", async () => {
      const http = session(origin);
      await http.login("lifepilot-local");
      return seedScenarios(http, set.generated.fixtures, { log: line => console.log(line) });
    });
    writeJson(join(dir, "seed-report.json"), { ...report, run_id: context.runId, seed });
    record.results.seed = { ok: report.ok, totals: report.totals, series: report.series };
    if (!report.ok) throw new Error(`seed failed: ${report.scenarios.filter(result => result.status !== "passed").map(result => `${result.id} ${result.status}`).join(", ")} (see seed-report.json)`);
    return 0;
  });
}

/**
 * IE evaluation (#229 A05): no database or server. Diary docs are generated (A03 + the challenge split), public gold
 * comes from the converted samples (A02); systems are mocks (oracle, empty, rule), --predictions replays and model
 * adapters (A06: openai, replay-store; off unless named and configured); scoring is Python (`lpeval ie score`).
 * Fails only on harness errors, never because a score is low. An unconfigured model is reported unevaluated.
 */
async function commandIe(options) {
  const usage = "usage: pnpm eval:ie [--final] [--split s,...] [--task diary,receipt,massive] [--data-kind synthetic,semi-synthetic] [--system oracle,empty,rule,c02-oracle,c02-rule,short-text-rule,c03-oracle,c03-rule,c02-oracle-masked,c03-oracle-masked,openai,claude-cli,codex-cli,replay-store,c02-<model system>,c03-<model system>] [--predictions file.jsonl] [--record store.jsonl] [--replay-store store.jsonl] [--allow-external] [--max-requests n] [--max-cost-usd x] [--time-limit-s s] [--seed n] [--data-dir dir]";
  const list = value => [value].flat().flatMap(item => String(item).split(",")).filter(Boolean);
  if (options.seed !== undefined && !(typeof options.seed === "string" && /^\d{1,15}$/.test(options.seed))) { console.error("--seed needs a non-negative integer"); return 2; }
  const tasks = options.task === undefined ? TASKS : list(options.task);
  const systems = options.system === undefined ? DEFAULT_SYSTEMS : list(options.system);
  const bad = [...tasks.filter(task => !TASKS.includes(task)), ...systems.filter(name => !SYSTEMS[name] && !MODEL_SYSTEMS.includes(name))];
  if (bad.length || (options.predictions !== undefined && typeof options.predictions !== "string")) { console.error(`${usage}\nunknown:${bad.join(", ") || "--predictions needs a file"}`); return 2; }
  let replay = null;
  if (options.predictions !== undefined) {
    try { replay = { ...readReplay(options.predictions), path: options.predictions }; } catch (error) { console.error(`--predictions: ${error.message}`); return 2; }
  }
  // A held-out split without --final is a usage error, refused before a run directory exists.
  try { resolveSplits({ final: Boolean(options.final), split: options.split ?? null }); } catch (error) { console.error(error.message); return 2; }
  const dataKinds = options["data-kind"] === undefined ? DATA_KINDS : list(options["data-kind"]);
  if (!dataKinds.length || dataKinds.some(kind => !DATA_KINDS.includes(kind))) { console.error(`--data-kind: one or more of ${DATA_KINDS.join(", ")}`); return 2; }
  const seed = options.seed === undefined ? DEFAULT_SEED : Number(options.seed);
  let limits, models;
  try {
    limits = limitsOf(options);
    models = modelSystems(systems.filter(name => MODEL_SYSTEMS.includes(name)), options, { limits });
  } catch (error) { console.error(`${usage}
${error.message}`); return 2; }
  for (const { name, reason } of models.unevaluated) console.log(`${name}: unevaluated (${reason})`);
  for (const warning of models.warnings) console.warn(`warning: ${warning}`);
  return withRun("ie", options, async context => {
    const { dir, step, record } = context;
    record.fixed = { timezone: null, seed, viewports: null, note: "diary corpus generated from the seed; public data from the converted fixed samples" };
    await preflight(step, record, ["python"]);
    const dataDir = dataDirOf(options);
    const log = join(dir, "ie.log");
    const scorer = ({ task, gold, predictions, out, details }) => run(uvCommand, ["run", "--project", "evaluation", "--frozen", "lpeval", "ie", "score", "--task", task, "--gold", gold, "--predictions", predictions, "--out", out, ...(details ? ["--details", details] : [])], { env: isolatedEnv(), log });
    // The --record store is written as a cleanup, so the calls already paid for survive a failed or interrupted run.
    context.cleanups.push(async () => { const left = await stopCliChildren(); if (left.length) throw new Error(`CLI folders left after stopping: ${left.join(", ")}`); });
    context.cleanups.push(() => { const stored = models.finish(); if (stored) console.log(`replay store: ${stored.entries} recordings -> ${stored.path}`); });
    const report = await step("ie", () => runIe({ dir, runId: context.runId, seed, atus: loadAtus(dataDir), dataDir, final: Boolean(options.final), split: options.split ?? null, dataKinds, systems: systems.filter(name => SYSTEMS[name]), extraSystems: models.systems, unevaluatedSystems: models.unevaluated, limits, replay, tasks, scorer, log: line => console.log(line), registerCleanup: cleanup => context.cleanups.push(async () => { await stopAll(); cleanup(); }) }));
    record.results = { final: report.final, splits: report.splits, unavailable: report.unavailable, systems_unevaluated: report.systems_unevaluated, limits: report.limits, results: report.results.map(result => ({ task: result.task, system: result.system.name, kind: result.system.kind, series: Object.fromEntries(Object.entries(result.series).map(([key, value]) => [key, value.headline])) })) };
    console.log(`ie report: ${join(dir, "ie-report.json")}`);
    return 0;
  });
}

/**
 * IE comparison (#231 A08, docs/evaluation/compare.md): diary systems on the same corpus and splits, scored in process,
 * with a pinned manifest, an error taxonomy and one 1-variable iteration decision. No database, server or Python. The
 * test split needs --final-test (aggregates only); a live model needs --max-requests; limits are never raised.
 */
async function commandCompare(options) {
  const usage = "usage: pnpm eval:compare [--system rule,c02-rule,c02-staged-rule,c02-staged-verify-rule,<eval:ie model system>,c02-staged-[verify-]<model system>] [--split dev,validation] [--final-test] [--data-kind synthetic,semi-synthetic] [--seed n] [--data-dir dir] [--staged-max-retries n] [--baseline s --candidate s --hypothesis text [--experiment id] [--changed-variable name] [--metric attributes_f1|events_f1|strict_f1|exact_rate] [--min-improvement x] [--max-trials n] [--patience n] [--ledger file]] [--record store.jsonl] [--replay-store store.jsonl] [--allow-external] [--max-requests n] [--max-cost-usd x] [--time-limit-s s]";
  const fail = message => { console.error(`${usage}\n${message}`); return 2; };
  const list = value => [value].flat().flatMap(item => String(item).split(",")).filter(Boolean);
  const text = name => (options[name] === undefined ? null : typeof options[name] === "string" && options[name] ? options[name] : undefined);
  const integer = (name, fallback, min) => { if (options[name] === undefined) return fallback; const value = Number(options[name]); return typeof options[name] === "string" && Number.isInteger(value) && value >= min ? value : NaN; };
  if (options.final !== undefined) return fail("eval:compare uses --final-test, not --final");
  // --final-test is not a lib.mjs boolean option: a following value would be taken as its value, so it is refused.
  if (options["final-test"] !== undefined && options["final-test"] !== true) return fail("--final-test takes no value");
  const finalTest = options["final-test"] === true;
  if (options.seed !== undefined && !(typeof options.seed === "string" && /^\d{1,15}$/.test(options.seed))) return fail("--seed needs a non-negative integer");
  let splits;
  try { splits = resolveCompareSplits({ split: options.split ?? null, finalTest }); } catch (error) { return fail(error.message); }
  const dataKinds = options["data-kind"] === undefined ? DATA_KINDS : list(options["data-kind"]);
  if (!dataKinds.length || dataKinds.some(kind => !DATA_KINDS.includes(kind))) return fail(`--data-kind: one or more of ${DATA_KINDS.join(", ")}`);
  const names = options.system === undefined ? DEFAULT_COMPARE_SYSTEMS : [...new Set(list(options.system))];
  // The trial number and the no-improvement streak come from the iteration ledger, never from the command line.
  for (const name of ["trial", "no-improvement-streak"]) if (options[name] !== undefined) return fail(`--${name} is derived from the iteration ledger (${COMPARE_LEDGER}); it cannot be given`);
  const maxRetries = integer("staged-max-retries", 1, 0), maxTrials = integer("max-trials", 5, 1), patience = integer("patience", 2, 1);
  if ([maxRetries, maxTrials, patience].some(Number.isNaN) || maxRetries > 5) return fail("--staged-max-retries (0-5), --max-trials, --patience need positive integers");
  const minImprovement = options["min-improvement"] === undefined ? 0 : Number(options["min-improvement"]);
  if (!Number.isFinite(minImprovement) || minImprovement < 0) return fail("--min-improvement needs a non-negative number");
  const metric = text("metric") ?? "attributes_f1";
  if (!METRICS.includes(metric)) return fail(`--metric: one of ${METRICS.join(", ")}`);
  const baseline = text("baseline"), candidate = text("candidate"), hypothesis = text("hypothesis"), changedVariable = text("changed-variable"), experiment = text("experiment") ?? DEFAULT_EXPERIMENT, ledgerPath = text("ledger") ?? COMPARE_LEDGER;
  if ([baseline, candidate, hypothesis, changedVariable, experiment, ledgerPath].includes(undefined)) return fail("--baseline, --candidate, --hypothesis, --changed-variable, --experiment and --ledger need one value");
  const selection = ["baseline", "candidate", "hypothesis", "changed-variable", "experiment", "ledger", "max-trials", "patience", "min-improvement", "metric"].filter(name => options[name] !== undefined);
  if (finalTest && selection.length) return fail(`--final-test is never used for selection: drop ${selection.map(name => `--${name}`).join(", ")}`);
  if ((baseline === null) !== (candidate === null)) return fail("--baseline and --candidate go together");
  if (baseline !== null && (baseline === candidate || !names.includes(baseline) || !names.includes(candidate))) return fail("--baseline and --candidate must be two different systems of --system");
  if (baseline !== null && hypothesis === null) return fail("--hypothesis is required with --baseline/--candidate (it is recorded in the manifest and the ledger)");
  const seed = options.seed === undefined ? DEFAULT_SEED : Number(options.seed);
  const settings = { metric, min_improvement: minImprovement, max_trials: maxTrials, patience, splits, data_kinds: dataKinds, seed };
  let ledgerState = null;
  if (baseline !== null) {
    try { ledgerState = experimentState(readLedger(ledgerPath), experiment, settings); } catch (error) { return fail(error.message); }
    if (ledgerState.refusal) return fail(`${ledgerState.refusal}; not run`);
  }
  let limits, built;
  try {
    limits = limitsOf(options);
    built = compareSystems(names, options, { limits, maxRetries });
  } catch (error) { return fail(error.message); }
  // A live model spends calls: the run needs an explicit request cap (taken as given, never raised).
  if (built.systems.some(system => system.kind === "model") && limits.state.max_requests === null) return fail("--max-requests is required when a live model system runs");
  for (const { name, reason } of built.unevaluated) console.log(`${name}: unevaluated (${reason})`);
  for (const warning of built.warnings) console.warn(`warning: ${warning}`);
  if (!built.systems.length) return fail("no system can run");
  let variables = null;
  if (baseline !== null) {
    const of = name => built.systems.find(system => system.name === name);
    if (!of(baseline) || !of(candidate)) return fail(`${!of(baseline) ? baseline : candidate} cannot run (unevaluated): no iteration decision without both systems`);
    const describe = system => systemVariables(system, { promptHash: promptHash(system), temperature: manifestTemperature(system) });
    variables = variableCheck(describe(of(baseline)), describe(of(candidate)), changedVariable);
    if (!variables.ok) return fail(`one-variable check: ${variables.error}`);
  }
  return withRun("compare", options, async context => {
    const { dir, step, record } = context;
    record.fixed = { timezone: null, seed, viewports: null, note: `diary corpus generated from the seed; splits ${splits.join(",")}${finalTest ? " (final test: aggregates only)" : ""}` };
    context.cleanups.push(async () => { const left = await stopCliChildren(); if (left.length) throw new Error(`CLI folders left after stopping: ${left.join(", ")}`); });
    context.cleanups.push(() => { const stored = built.finish(); if (stored) console.log(`replay store: ${stored.entries} recordings -> ${stored.path}`); });
    const iteration = baseline === null ? null : { experiment, hypothesis, changedVariable: variables.changed_variable, variableCheck: variables, ledger: { path: ledgerPath, trial: ledgerState.trial, previous_run: ledgerState.previous?.run_id ?? null }, baselineSystem: baseline, candidateSystem: candidate, metric, minImprovement, trial: ledgerState.trial, maxTrials, patience, noImprovementStreak: ledgerState.noImprovementStreak };
    const report = await step("compare", () => runCompare({ dir, runId: context.runId, seed, atus: loadAtus(dataDirOf(options)), splits, finalTest, dataKinds, systems: built.systems, unevaluated: built.unevaluated, limits, iteration, log: line => console.log(line) }));
    record.results = { final_test: report.final_test, splits: report.splits, input_hash: report.input_hash, systems: report.systems.map(entry => ({ name: entry.name, evaluation_mode: entry.manifest.evaluation_mode, metrics: entry.aggregate.metrics, failures: entry.aggregate.failures })), unevaluated: report.unevaluated, iteration: report.iteration && { decision: report.iteration.decision, stop_reason: report.iteration.stop_reason, reason: report.iteration.reason }, limits: report.limits };
    if (report.iteration) {
      // Appended only after the run passed: a failed run decides nothing and takes no trial.
      appendLedger(ledgerPath, { experiment, run_id: context.runId, recorded_at: new Date().toISOString(), git: record.git, settings, trial: report.iteration.trial, hypothesis, changed_variable: report.iteration.changed_variable, variable_check: variables, baseline_system: baseline, candidate_system: candidate, baseline_value: report.iteration.baseline_value, candidate_value: report.iteration.candidate_value, delta: report.iteration.delta, decision: report.iteration.decision, stop_reason: report.iteration.stop_reason, reason: report.iteration.reason, no_improvement_streak: report.iteration.no_improvement_streak });
      record.results.iteration.ledger = { path: ledgerPath, experiment, trial: report.iteration.trial };
    }
    if (report.iteration) console.log(`iteration: ${report.iteration.decision}${report.iteration.stop_reason ? ` (${report.iteration.stop_reason})` : ""}: ${report.iteration.reason}`);
    console.log(`compare report: ${join(dir, "compare-report.html")}`);
    return 0;
  });
}

/**
 * E2E benchmark (#231 A07, docs/evaluation/e2e.md): manual, rerecord and natural_input (baseline and improved systems)
 * under each correction policy on the same diary gold. Default driver `app`: production build, disposable PostgreSQL,
 * `next start`, the #229 scenario set generated and its background scenarios seeded through Commands, then every
 * configuration through the LP2 HTTP API, read back from the app and its database. `--driver in-memory`: the
 * unit-test model (no DB). Correction actors are automated (never human data). Fails when a gate fails (an unapproved
 * money/inventory write, an unrecovered misoperation, a lost pending candidate, an undo that does not restore the start
 * state, an unattributed write), never because a score is low.
 */
async function commandE2e(options) {
  const usage = `usage: pnpm eval:e2e [--driver app|in-memory] [--baseline s] [--improved s] [--replay-store store.jsonl] [--path ${ENTRY_PATHS.join(",")}] [--policy ${POLICY_NAMES.join(",")}] [--split dev,validation] [--data-kind synthetic,semi-synthetic] [--seed n] [--data-dir dir] [--reuse-build] [--keep]`;
  const fail = message => { console.error(`${usage}\n${message}`); return 2; };
  const list = value => [value].flat().flatMap(item => String(item).split(",")).filter(Boolean);
  if (options.seed !== undefined && !(typeof options.seed === "string" && /^\d{1,15}$/.test(options.seed))) return fail("--seed needs a non-negative integer");
  const driverName = options.driver ?? "app";
  if (!["app", "in-memory"].includes(driverName)) return fail("--driver: app (default) or in-memory");
  let splits;
  try { splits = resolveCompareSplits({ split: options.split ?? null }); } catch (error) { return fail(error.message); }
  const dataKinds = options["data-kind"] === undefined ? DATA_KINDS : list(options["data-kind"]);
  if (!dataKinds.length || dataKinds.some(kind => !DATA_KINDS.includes(kind))) return fail(`--data-kind: one or more of ${DATA_KINDS.join(", ")}`);
  const paths = options.path === undefined ? ENTRY_PATHS : list(options.path), policies = options.policy === undefined ? POLICY_NAMES : list(options.policy);
  if (!paths.length || paths.some(path => !ENTRY_PATHS.includes(path))) return fail(`--path: one or more of ${ENTRY_PATHS.join(", ")}`);
  if (!policies.length || policies.some(policy => !POLICY_NAMES.includes(policy))) return fail(`--policy: one or more of ${POLICY_NAMES.join(", ")}`);
  const baseline = options.baseline ?? DEFAULT_BASELINE, improved = options.improved ?? DEFAULT_IMPROVED;
  const allowed = [...E2E_SYSTEMS, ...E2E_REPLAY_SYSTEMS];
  if (![baseline, improved].every(name => typeof name === "string" && allowed.includes(name))) return fail(`--baseline, --improved: one of ${allowed.join(", ")} (deterministic or replayed systems only: nothing is sent)`);
  if (baseline === improved) return fail("--baseline and --improved must be two different systems");
  // A replayed system is built as eval:compare builds it (nothing is sent); an unbuildable one is a usage error.
  const resolved = {};
  for (const name of [baseline, improved].filter(name => E2E_REPLAY_SYSTEMS.includes(name))) {
    let built;
    try { built = compareSystems([name], options); } catch (error) { return fail(error.message); }
    if (!built.systems.length) return fail(`${name}: ${built.unevaluated[0]?.reason ?? "cannot run"}`);
    resolved[name] = built.systems[0];
  }
  return withRun("e2e", options, async context => {
    const { dir, step, record } = context;
    const seed = options.seed === undefined ? DEFAULT_SEED : Number(options.seed);
    const atus = loadAtus(dataDirOf(options));
    let driver = IN_MEMORY_DRIVER;
    record.fixed = { timezone: driverName === "app" ? "Asia/Tokyo" : null, seed, viewports: null, note: `diary corpus generated from the seed; splits ${splits.join(",")}; driver ${driverName}; automated correction actors, no human data` };
    if (driverName === "app") {
      await preflight(step, record, ["app", "postgres"]);
      await build(context, options, { timezone: "Asia/Tokyo", seed });
      const postgres = await startPostgres(context, Boolean(options.keep));
      const { origin } = await startServer(context, postgres.urls.live, { timezone: "Asia/Tokyo", seed });
      const scenarios = await step("scenarios", () => generateScenarioBackground({ dir, seed, atus, splits, dataKinds }));
      driver = createAppDriver({ origin, databaseUrl: postgres.urls.live, runTag: context.runId, background: scenarios.seed, scenarioReport: scenarios.report });
    }
    const report = await step("e2e", () => runE2eBenchmark({ dir, runId: context.runId, seed, atus, splits, dataKinds, baseline: resolved[baseline] ?? baseline, improved: resolved[improved] ?? improved, paths, policies, driver, log: line => console.log(line) }));
    record.results = { driver: report.driver, splits: report.splits, input_hash: report.input_hash, doc_count: report.doc_count, gold_record_count: report.gold_record_count, systems: { baseline: report.systems.baseline, improved: report.systems.improved }, human_measurement: report.human_measurement, configurations: report.configurations.map(config => ({ id: config.id, actor: config.actor, canonical_f1: config.canonical.f1, critical_misapplies: config.critical_misapplies.total, unapproved_writes: config.unapproved_writes.total, operations: config.burden.operations })), gates: report.gates };
    console.log(`e2e comparison: ${join(dir, "e2e-comparison.md")}`);
    if (!report.gates.passed) throw new Error(`gates failed: ${report.gates.checks.filter(entry => !entry.passed).map(entry => `${entry.name} (${entry.failed.join(", ")})`).join("; ")}`);
    return 0;
  });
}

/**
 * Vision review (#240): screenshots of an earlier capture run (`--from <run-id>`, its ui-report.json) reviewed by an
 * approved model through a subscription CLI. Needs --allow-external; the default selection is synthetic captures only. Auxiliary:
 * the run fails only on harness errors, never because of a score.
 */
async function commandVision(options) {
  const usage = "usage: pnpm eval:vision --from <capture run-id> --system claude-cli|codex-cli --allow-external [--route r,...] [--width w,...] [--max-requests n] [--time-limit-s s]";
  const list = value => [value].flat().flatMap(item => String(item).split(",")).filter(Boolean);
  if (typeof options.from !== "string" || !/^[0-9A-Za-z-]+$/.test(options.from)) { console.error(usage); return 2; }
  const source = join(repoRoot, ".ai", "eval-runs", options.from, "ui-report.json");
  if (!existsSync(source)) { console.error(`--from ${options.from}: no ui-report.json (run pnpm eval:ui --suite capture first)`); return 2; }
  const system = options.system;
  if (!["claude-cli", "codex-cli"].includes(system)) { console.error(`${usage}\n--system is required: claude-cli or codex-cli`); return 2; }
  if (options.record !== undefined || options["replay-store"] !== undefined) { console.error(`${usage}\n--record / --replay-store are not supported by eval:vision`); return 2; }
  const widths = options.width ? list(options.width).map(Number) : null;
  if (widths?.some(width => !Number.isInteger(width) || width <= 0)) { console.error(`${usage}\n--width needs positive integers`); return 2; }
  const selection = { ...DEFAULT_SELECTION, ...(options.route ? { routes: list(options.route) } : {}), ...(widths ? { widths } : {}) };
  const sourceReport = JSON.parse(readFileSync(source, "utf8"));
  const chosen = selectCaptures(sourceReport, selection);
  if (!chosen.length) { console.error(`no capture of the default data kinds (${selection.dataKinds.join(",")}) in ${options.from} matches routes ${selection.routes.join(",")}, states ${selection.states.join(",")}, widths ${selection.widths.join(",")}`); return 2; }
  let limits, models;
  try {
    if (options["max-cost-usd"] !== undefined) throw new Error("--max-cost-usd cannot limit a subscription CLI; use --max-requests or --time-limit-s");
    limits = limitsOf(options);
    models = modelSystems([system], options, { limits: null });
  } catch (error) { console.error(`${usage}\n${error.message}`); return 2; }
  if (!models.systems.length) { console.error(`${system}: ${models.unevaluated[0]?.reason}`); return 2; }
  return withRun("vision", options, async context => {
    const { dir, record } = context;
    record.fixed = { timezone: null, seed: null, viewports: selection.widths, note: `vision review of ${options.from}; auxiliary, never a gate` };
    context.cleanups.push(async () => { const left = await stopCliChildren(); if (left.length) throw new Error(`CLI folders left after stopping: ${left.join(", ")}`); });
    const vision = await context.step("vision", () => reviewCaptures(sourceReport, models.systems[0].adapter, { selection, limits, runId: context.runId, log: line => console.log(line), baseDir: dirname(source) }));
    writeJson(join(dir, "vision-report.json"), vision);
    record.results = { source_run: options.from, system: vision.system, totals: vision.totals, mean_scores: vision.mean_scores, limits: vision.limits };
    console.log(`vision: ${vision.totals.reviewed}/${vision.totals.selected} reviewed, ${vision.totals.findings} findings -> ${join(dir, "vision-report.json")}`);
    return 0;
  });
}

async function commandSmoke(options) {
  // Every node:test file of the runner; later stages (datasets, IE) add theirs here without network access.
  const files = readdirSync(join(repoRoot, "scripts/eval")).filter(file => file.endsWith(".test.mjs")).sort().map(file => join(repoRoot, "scripts/eval", file));
  let code = await run(node, ["--test", ...files], { env: isolatedEnv(), log: "inherit" });
  // The Python dataset tests need the uv environment (a network install the first time), so they run with --python only.
  if (code === 0 && options.python) code = await run(uvCommand, ["run", "--project", "evaluation", "--frozen", "pytest", "-q", "evaluation/tests"], { env: isolatedEnv(), log: "inherit" });
  console.log(`eval smoke: exit ${code}`);
  return code;
}

async function commandDoctor(options) {
  const needs = String(options.needs ?? "app,browser,postgres").split(",");
  const result = await doctor({ needs });
  if (options.json) console.log(JSON.stringify(result, null, 2)); else console.log(format(result));
  return result.ok ? 0 : 1;
}

async function commandSetup() {
  const code = await run(node, [bin.playwright, "install", "chromium"], { env: process.env, log: "inherit" });
  console.log(code === 0 ? "chromium installed" : `playwright install exited ${code}`);
  return code;
}

const { options, positional } = parseArgs(process.argv.slice(2));
const [name, ...rest] = positional;
const commands = { doctor: () => commandDoctor(options), setup: commandSetup, env: () => commandEnv(options), test: () => commandTest(options, rest), ui: () => commandUi(options), datasets: () => commandDatasets(options, rest), ie: () => commandIe(options), compare: () => commandCompare(options), e2e: () => commandE2e(options), vision: () => commandVision(options), scenarios: () => commandScenarios(options, rest), smoke: () => commandSmoke(options) };
if (!commands[name]) { console.error(`usage: node scripts/eval/cli.mjs <${Object.keys(commands).join("|")}> [options]`); process.exit(2); }
// Explicit exit: a dependency's exit hook must not replace the run's exit code.
process.exit(await commands[name]());
