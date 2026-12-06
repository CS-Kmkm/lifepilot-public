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

const node = process.execPath;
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
const commands = { doctor: () => commandDoctor(options), setup: commandSetup, env: () => commandEnv(options), test: () => commandTest(options, rest), ui: () => commandUi(options), datasets: () => commandDatasets(options, rest), ie: () => commandIe(options), vision: () => commandVision(options), scenarios: () => commandScenarios(options, rest), smoke: () => commandSmoke(options) };
if (!commands[name]) { console.error(`usage: node scripts/eval/cli.mjs <${Object.keys(commands).join("|")}> [options]`); process.exit(2); }
// Explicit exit: a dependency's exit hook must not replace the run's exit code.
process.exit(await commands[name]());
