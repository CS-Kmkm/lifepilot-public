// Shared helpers of the evaluation runner (#229 A01). Pure functions are exported for node:test; process and file
// helpers keep every run inside its own directory under .ai/eval-runs/ and never touch databases other than the
// disposable lifepilot_lp2_* ones the runner creates.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const runsRoot = join(repoRoot, ".ai", "eval-runs");
export const RUN_SCHEMA = "lifepilot.eval.run/v1";
/** Default seed for suites that consume one (LIFEPILOT_EVAL_SEED); a suite records whether it does. */
export const DEFAULT_SEED = 229;

/** `20261124T010203Z-abc1234-9f3e`: sortable by time, names the commit, unique within a second. */
export function makeRunId(now = new Date(), commit = "nocommit", random = randomBytes(2).toString("hex")) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `${stamp}-${commit.slice(0, 7)}-${random}`;
}

/** Accepts only loopback PostgreSQL URLs of a database whose name starts with lifepilot_lp2_ (README, AGENTS.md). */
export function assertSyntheticDatabaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("database URL is not a URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("database URL must be postgres");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("database URL must be loopback");
  if (url.search || url.hash) throw new Error("database URL must have no query or fragment");
  if (!/^\/lifepilot_lp2_[a-z0-9_]+$/.test(url.pathname)) throw new Error("database name must start with lifepilot_lp2_");
  return value;
}

/** Hides secrets of a URL or of known secret variables before anything is written to a log or result. */
export function redact(text) {
  return String(text)
    .replace(/(postgres(?:ql)?:\/\/[^:/@\s]+:)[^@\s]+@/g, "$1***@")
    .replace(/((?:SECRET|PASSWORD|TOKEN|API_KEY)[A-Z_]*=)\S+/gi, "$1***");
}

export function gitInfo(cwd = repoRoot) {
  const git = (...args) => { try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  const commit = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain", "--untracked-files=no");
  return { commit, branch: git("rev-parse", "--abbrev-ref", "HEAD"), dirty: status === null ? null : status.length > 0 };
}

/** A port the OS reports free on 127.0.0.1 at this moment. */
export function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.unref();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}

export function portIsFree(port) {
  return new Promise(done => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

/** Options that never take a value, so `--offline convert` keeps `convert` positional. */
export const BOOLEAN_OPTIONS = new Set(["keep", "server", "reuse-build", "json", "offline", "full", "python", "final", "allow-external"]);

/** Parses `--name value`, `--name=value` and bare `--flag` (true); the rest stays positional. */
export function parseArgs(argv) {
  const options = {}; const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    const value = inline !== undefined ? inline : !BOOLEAN_OPTIONS.has(name) && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    // A repeated option collects its values (`--dataset a --dataset b`).
    options[name] = name in options ? [options[name]].flat().concat(value) : value;
  }
  return { options, positional };
}

/** Creates the run directory; refuses to reuse one so evidence is never overwritten. */
export function createRunDirectory(runId, root = runsRoot) {
  const dir = join(root, runId);
  if (existsSync(dir)) throw new Error(`run directory exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeJson(path, value) { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }

const children = new Set();
/**
 * Spawns a child whose output goes (redacted) to `log`. Resolves with the exit code; `wait: false` returns the handle.
 * On POSIX the child leads its own process group so stop() ends the whole tree; on Windows taskkill /T does.
 */
export function run(command, args, { cwd = repoRoot, env = process.env, log, wait = true } = {}) {
  const windows = process.platform === "win32";
  const inherit = log === "inherit";
  const child = spawn(command, args, { cwd, env, shell: windows && /\.(cmd|bat)$/i.test(command), detached: !windows && !inherit, stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"], windowsHide: true });
  const sink = log && !inherit ? createWriteStream(log, { flags: "a" }) : null;
  // Redact whole lines: a secret split across two chunks would otherwise escape the pattern.
  const pending = { stdout: "", stderr: "" };
  const forward = stream => chunk => {
    if (!sink) return;
    const text = pending[stream] + chunk.toString();
    const cut = text.lastIndexOf("\n") + 1;
    pending[stream] = text.slice(cut);
    if (cut) sink.write(redact(text.slice(0, cut)));
  };
  const flush = () => { if (sink) for (const stream of ["stdout", "stderr"]) if (pending[stream]) { sink.write(`${redact(pending[stream])}\n`); pending[stream] = ""; } };
  child.stdout?.on("data", forward("stdout")); child.stderr?.on("data", forward("stderr"));
  const exited = new Promise(done => {
    child.on("error", error => { flush(); sink?.write(`spawn error: ${redact(error.message)}\n`); done(127); });
    child.on("close", code => { children.delete(child); flush(); sink?.end(); done(code ?? 1); });
  });
  children.add(child);
  const handle = { child, exited, stop: () => stop(child, exited) };
  return wait ? exited : handle;
}

async function stop(child, exited) {
  if (child.exitCode !== null || child.signalCode !== null) return exited;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGTERM");
  } catch { /* already gone */ }
  const wait = ms => new Promise(done => setTimeout(done, ms, "timeout"));
  if (await Promise.race([exited, wait(10_000)]) === "timeout" && process.platform !== "win32") { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
  // Never wait without limit: a grandchild holding the pipes can keep 'close' from firing after the kill.
  return Promise.race([exited, wait(5_000).then(() => 137)]);
}

/** Ends every child still running (used by signal handlers). */
export async function stopAll() { await Promise.all([...children].map(child => stop(child, new Promise(done => child.once("close", done))))); }

/** The pnpm executable for spawn: on Windows the .cmd shim. */
export const pnpmCommand = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

/** Polls `check` until it returns true or `timeoutMs` passes. */
export async function waitFor(check, { timeoutMs = 120_000, intervalMs = 1_000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { if (await check()) return; } catch { /* not ready */ }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, intervalMs));
  }
}

/** Variables that change what a child does but are not the runner's to pass on (names recorded in run.json). */
const STRIPPED = /^(DATABASE_URL|LIFEPILOT_|LP2_|POSTGRES|PG[A-Z]+$|SUPABASE|VERCEL|NODE_OPTIONS$)/i;

/**
 * Keys named in .env.example (also commented ones) and in any .env* file at the root. Next loads .env files into build
 * and server for every key that is undefined, so the runner sets these to empty strings unless it sets them itself.
 */
export function shadowedEnvKeys(root = repoRoot) {
  const keys = new Set();
  for (const file of readdirSync(root).filter(name => /^\.env/.test(name))) {
    for (const line of readFileSync(join(root, file), "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*#?\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/);
      if (match) keys.add(match[1]);
    }
  }
  // Only app/production keys: blanking TZ, NODE_ENV, PATH or HOME from a local .env would change the measurement itself.
  return [...keys].filter(key => STRIPPED.test(key)).sort();
}

/** The names of inherited variables isolatedEnv removes (values are never recorded). */
export function strippedEnvNames(base = process.env) { return Object.keys(base).filter(key => STRIPPED.test(key)).sort(); }

/**
 * The inherited environment minus anything that could point a child at real data, carry production/model secrets, or
 * silently change a measurement (LP2_*, NODE_OPTIONS); .env keys are blanked. TZ and the seed only when a suite fixes them.
 */
export function isolatedEnv(base = process.env, { timezone = null, seed = null, shadow = shadowedEnvKeys() } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(base)) if (!STRIPPED.test(key)) env[key] = value;
  for (const key of shadow) env[key] = "";
  if (timezone) env.TZ = timezone;
  if (seed !== null) env.LIFEPILOT_EVAL_SEED = String(seed);
  env.NEXT_TELEMETRY_DISABLED = "1";
  return env;
}

/** Root .env* files other than the committed example (their values are never read into run.json, only their names). */
export function localEnvFiles(root = repoRoot) { return readdirSync(root).filter(name => /^\.env/.test(name) && name !== ".env.example").sort(); }

