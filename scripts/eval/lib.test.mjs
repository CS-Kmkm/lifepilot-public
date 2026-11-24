import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertSyntheticDatabaseUrl, createRunDirectory, freePort, isolatedEnv, localEnvFiles, makeRunId, parseArgs, portIsFree, redact, run, shadowedEnvKeys, strippedEnvNames } from "./lib.mjs";
import { databaseName, stopProcess } from "./postgres.mjs";

test("run ids sort by time and name the commit", () => {
  const id = makeRunId(new Date("2026-11-24T01:02:03.456Z"), "abcdef0123456", "9f3e");
  assert.equal(id, "20261124T010203Z-abcdef0-9f3e");
  assert.ok(makeRunId(new Date("2026-11-24T01:02:04Z"), "a", "0000") > makeRunId(new Date("2026-11-24T01:02:03Z"), "a", "ffff"));
});

test("only loopback lifepilot_lp2_ databases are accepted", () => {
  assert.equal(assertSyntheticDatabaseUrl("postgresql://u:p@127.0.0.1:5432/lifepilot_lp2_live_ab12"), "postgresql://u:p@127.0.0.1:5432/lifepilot_lp2_live_ab12");
  for (const bad of [
    "postgresql://u:p@db.example.com:5432/lifepilot_lp2_live",
    "postgresql://u:p@127.0.0.1:5432/postgres",
    "postgresql://u:p@127.0.0.1:5432/lifepilot_prod",
    "postgresql://u:p@127.0.0.1:5432/lifepilot_lp2_x?sslmode=disable",
    "mysql://u:p@127.0.0.1/lifepilot_lp2_x",
    "not a url",
  ]) assert.throws(() => assertSyntheticDatabaseUrl(bad), undefined, bad);
});

test("database names are fresh, typed and safe", () => {
  assert.match(databaseName("live"), /^lifepilot_lp2_live_[a-f0-9]{20}$/);
  assert.notEqual(databaseName("tests"), databaseName("tests"));
  assert.throws(() => databaseName("prod"));
});

test("secrets are redacted from logs", () => {
  assert.equal(redact("postgresql://lp2_eval:s3cr3t@127.0.0.1:5/lifepilot_lp2_x"), "postgresql://lp2_eval:***@127.0.0.1:5/lifepilot_lp2_x");
  assert.equal(redact("LIFEPILOT_SESSION_SECRET=abc OPENAI_API_KEY=sk-1"), "LIFEPILOT_SESSION_SECRET=*** OPENAI_API_KEY=***");
});

test("argument parsing", () => {
  assert.deepEqual(parseArgs(["ui", "--suite", "baseline", "--keep", "--seed=7", "a.ts"]), { options: { suite: "baseline", keep: true, seed: "7" }, positional: ["ui", "a.ts"] });
  assert.deepEqual(parseArgs(["datasets", "--dataset", "a", "--dataset=b", "--offline"]).options, { dataset: ["a", "b"], offline: true });
  assert.deepEqual(parseArgs(["datasets", "--offline", "convert"]), { options: { offline: true }, positional: ["datasets", "convert"] });
});

test("a run directory is never reused", () => {
  const root = mkdtempSync(join(tmpdir(), "lp-eval-"));
  try {
    createRunDirectory("r1", root);
    assert.throws(() => createRunDirectory("r1", root), /exists/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("free ports are free", async () => {
  const port = await freePort();
  assert.ok(port > 0);
  assert.equal(await portIsFree(port), true);
});

test("child exit codes propagate", async () => {
  assert.equal(await run(process.execPath, ["-e", "process.exit(3)"]), 3);
  assert.equal(await run(process.execPath, ["-e", "0"]), 0);
});

test("children never inherit real-data, secret or measurement-changing variables", () => {
  const base = { PATH: "x", DATABASE_URL: "postgres://prod", LIFEPILOT_PASSWORD: "p", LIFEPILOT_LP2_DATABASE_URL: "u", PGPASSWORD: "x", SUPABASE_KEY: "k", VERCEL_TOKEN: "t", LIFEPILOT_EVAL_OPENAI_API_KEY: "sk", LP2_BASELINE_RULE: "literal", NODE_OPTIONS: "--inspect" };
  const env = isolatedEnv(base, { shadow: [] });
  assert.deepEqual(Object.keys(env).sort(), ["NEXT_TELEMETRY_DISABLED", "PATH"]);
  assert.equal(env.TZ, undefined, "TZ only when a suite fixes it");
  assert.deepEqual(strippedEnvNames(base), ["DATABASE_URL", "LIFEPILOT_EVAL_OPENAI_API_KEY", "LIFEPILOT_LP2_DATABASE_URL", "LIFEPILOT_PASSWORD", "LP2_BASELINE_RULE", "NODE_OPTIONS", "PGPASSWORD", "SUPABASE_KEY", "VERCEL_TOKEN"]);
  const fixed = isolatedEnv({ PATH: "x" }, { timezone: "Asia/Tokyo", seed: 7, shadow: ["DATABASE_URL", "LIFEPILOT_APP_ORIGIN"] });
  assert.equal(fixed.TZ, "Asia/Tokyo");
  assert.equal(fixed.LIFEPILOT_EVAL_SEED, "7");
  assert.equal(fixed.DATABASE_URL, "", ".env keys are blanked so Next does not load them");
});

test(".env keys are collected from the example and local .env files, commented ones included", () => {
  const root = mkdtempSync(join(tmpdir(), "lp-env-"));
  try {
    writeFileSync(join(root, ".env.example"), "DATABASE_URL=\n# LIFEPILOT_APP_ORIGIN=x\nnot a key\n");
    writeFileSync(join(root, ".env.local"), "export LIFEPILOT_X=1\r\nTZ=UTC\nNODE_ENV=x\n");
    writeFileSync(join(root, "other"), "LIFEPILOT_Y=1\n");
    assert.deepEqual(shadowedEnvKeys(root), ["DATABASE_URL", "LIFEPILOT_APP_ORIGIN", "LIFEPILOT_X"], "TZ/NODE_ENV are never blanked");
    assert.deepEqual(localEnvFiles(root), [".env.local"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("log redaction holds across chunk boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "lp-log-"));
  try {
    const log = join(root, "child.log");
    const script = "process.stdout.write('postgresql://u:sec'); setTimeout(() => process.stdout.write('ret@127.0.0.1/x\\nLIFEPILOT_SESSION_SECRET=abc'), 50);";
    assert.equal(await run(process.execPath, ["-e", script], { log }), 0);
    await new Promise(done => setTimeout(done, 50));
    const text = readFileSync(log, "utf8");
    assert.doesNotMatch(text, /secret|abc/);
    assert.match(text, /u:\*\*\*@127/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("stopping a postgres that already exited does not wait for an exit that never comes", async () => {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "0"]);
  await new Promise(done => child.once("exit", done));
  let stopCalled = false;
  // embedded-postgres' stop() would wait forever on an exited process; it must not be awaited then.
  const cluster = { process: child, stop: () => { stopCalled = true; return new Promise(() => {}); } };
  const started = Date.now();
  await stopProcess(cluster);
  assert.equal(stopCalled, false);
  assert.ok(Date.now() - started < 1000);
});

test("a postgres that ignores stop is killed", { timeout: 30_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const cluster = { process: child, stop: () => new Promise(() => {}) };
  await stopProcess(cluster);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});
