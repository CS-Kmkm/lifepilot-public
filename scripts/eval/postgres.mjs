// Disposable synthetic-only PostgreSQL for one evaluation run (#229 A01). Binaries come from the pinned
// `embedded-postgres` dev dependency, so a clean checkout needs no PostgreSQL install. The cluster lives in the run
// directory, listens on 127.0.0.1 only, and is stopped and deleted when the run ends unless the caller keeps it.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertSyntheticDatabaseUrl, freePort, redact } from "./lib.mjs";

export const PURPOSES = ["tests", "live", "restore"];

/**
 * Loads embedded-postgres lazily and takes back the process events its exit hook registers: that hook exits with 0 on
 * beforeExit (hiding a failing run's exit code) and races the runner's own cleanup on signals. The runner stops the
 * cluster itself in every path (withRun in cli.mjs registers the stop before the cluster starts).
 */
async function loadEmbeddedPostgres() {
  const events = ["beforeExit", "SIGHUP", "SIGINT", "SIGTERM", "SIGBREAK", "message"];
  const before = new Map(events.map(event => [event, new Set(process.listeners(event))]));
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  for (const event of events) for (const listener of process.listeners(event)) if (!before.get(event).has(listener)) process.removeListener(event, listener);
  return EmbeddedPostgres;
}

/** `lifepilot_lp2_<purpose>_<20 hex>`: a fresh name the runner owns (same shape as the earlier local harness). */
export function databaseName(purpose, random = randomBytes(10).toString("hex")) {
  if (!PURPOSES.includes(purpose)) throw new Error(`unknown database purpose ${purpose}`);
  return `lifepilot_lp2_${purpose}_${random}`;
}

const gone = child => !child || child.exitCode !== null || child.signalCode !== null;

/**
 * Ends the postgres process. embedded-postgres' own stop() waits for an `exit` event that never comes when the process
 * already ended (a terminal Ctrl+C reaches it too), so: skip when gone, otherwise ask it to stop and kill it after 15 s.
 */
export async function stopProcess(cluster) {
  const child = cluster.process;
  if (gone(child)) return;
  const exited = new Promise(done => { if (gone(child)) done(); else child.once("exit", done); });
  cluster.stop().catch(() => undefined);
  const timedOut = await Promise.race([exited.then(() => false), new Promise(done => setTimeout(done, 15_000, true))]);
  if (timedOut && !gone(child)) {
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else child.kill("SIGKILL");
    } catch { /* already gone */ }
    await Promise.race([exited, new Promise(done => setTimeout(done, 5_000))]);
  }
}

/**
 * Updates the planner's statistics of one database, as autovacuum has long done on a database in use. Right after a bulk
 * seed they are missing until autovacuum's next minute, and a Home read that takes 0.02 s took 1.2 s meanwhile (#266 A3):
 * a measurement then shows when autovacuum came by, not the app.
 */
async function analyze(cluster, name) {
  const client = cluster.getPgClient(name, "127.0.0.1");
  await client.connect();
  try { await client.query("ANALYZE"); } finally { await client.end(); }
}

/**
 * Initialises and starts a cluster in `<runDir>/postgres` and creates one empty database per purpose.
 * `register(stop)` is called before anything starts, so an interrupt at any point can still stop and remove it.
 * Returns the URLs, `analyze(purpose)` (for after a bulk seed), `exited` (resolves if postgres ends on its own) and
 * `stop({ keep })`.
 */
export async function startDisposablePostgres(runDir, { port, register = () => {} } = {}) {
  const dataDir = join(runDir, "postgres");
  const log = join(runDir, "postgres.log");
  const user = "lp2_eval";
  const password = randomBytes(18).toString("base64url");
  const write = message => appendFileSync(log, `${redact(String(message instanceof Error ? message.message : message)).trimEnd()}\n`);
  let cluster = null;
  let starting = null;
  let stopped = false;
  const stop = async ({ keep = false } = {}) => {
    if (stopped) return; stopped = true;
    // An interrupt during initdb/startup waits for that step to settle (initdb is not signalled with the runner), so the
    // directory is not removed while initdb still writes into it and a just-started server is stopped too.
    if (starting) await Promise.race([starting.catch(() => undefined), new Promise(done => setTimeout(done, 120_000))]);
    if (cluster) { try { await stopProcess(cluster); } catch (error) { write(error); } }
    if (!keep) rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  };
  register(stop);
  const chosenPort = port ?? await freePort();
  const EmbeddedPostgres = await loadEmbeddedPostgres();
  cluster = new EmbeddedPostgres({
    databaseDir: dataDir, port: chosenPort, user, password, authMethod: "scram-sha-256", persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"], postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "fsync=off"],
    onLog: write, onError: write,
  });
  try {
    starting = (async () => { await cluster.initialise(); await cluster.start(); })();
    await starting;
    const child = cluster.process;
    const exited = new Promise(done => { if (gone(child)) done(); else child.once("exit", done); });
    const urls = {};
    for (const purpose of PURPOSES) {
      const name = databaseName(purpose);
      await cluster.createDatabase(name);
      urls[purpose] = assertSyntheticDatabaseUrl(`postgresql://${user}:${encodeURIComponent(password)}@127.0.0.1:${chosenPort}/${name}`);
    }
    const client = cluster.getPgClient("postgres", "127.0.0.1");
    await client.connect();
    const version = (await client.query("SHOW server_version")).rows[0].server_version;
    await client.end();
    return { urls, port: chosenPort, version, dataDir, exited, stop, analyze: purpose => analyze(cluster, new URL(urls[purpose]).pathname.slice(1)) };
  } catch (error) {
    await stop();
    throw error;
  }
}
