// Preflight of the evaluation runner (#229 A01): reports what a run needs and what is missing, without printing any
// secret value. Required items fail the run (exit != 0); optional ones (Python/uv for datasets, model endpoints) are
// reported so a later step can say "unevaluated" instead of pretending to pass.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { freePort, localEnvFiles, portIsFree, repoRoot } from "./lib.mjs";

/** Environment variables a model adapter may read (#229 A06). Only presence is reported, never the value. */
export const MODEL_ENV = ["LIFEPILOT_EVAL_OPENAI_BASE_URL", "LIFEPILOT_EVAL_OPENAI_API_KEY", "LIFEPILOT_EVAL_OPENAI_MODEL", "LIFEPILOT_EVAL_CODEX_HOME", "LIFEPILOT_EVAL_CLAUDE_MODEL", "LIFEPILOT_EVAL_CODEX_MODEL"];

/** `{ name, ok, required, detail }` per check; `ok: null` means not applicable / not checked. */
export function summarize(checks) {
  const missing = checks.filter(check => check.required && check.ok !== true).map(check => check.name);
  return { ok: missing.length === 0, missing, checks };
}

export function versionAtLeast(actual, wanted) {
  const parse = value => String(value).replace(/^v/, "").split(/[.-]/).slice(0, 3).map(part => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(actual), parse(wanted)];
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return true;
}

const tryRun = (command, args) => { try { return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], shell: process.platform === "win32" }).trim(); } catch { return null; } };

/** Runs every check. `needs` selects which groups are required for the calling command. */
export async function doctor({ needs = ["app", "browser", "postgres"] } = {}) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const checks = [];
  const add = (name, ok, required, detail) => checks.push({ name, ok, required, detail });

  add("node", process.versions.node.startsWith("22."), true, `found ${process.versions.node}; package.json engines ${pkg.engines?.node}`);
  const wantedPnpm = String(pkg.packageManager ?? "").split("@")[1];
  const pnpm = tryRun("pnpm", ["--version"]);
  add("pnpm", pnpm !== null && (!wantedPnpm || pnpm === wantedPnpm), true, pnpm ? `found ${pnpm}; packageManager ${wantedPnpm}` : "pnpm not on PATH (corepack enable)");
  const installed = existsSync(join(repoRoot, "node_modules", ".modules.yaml"));
  add("dependencies", installed, true, installed ? "node_modules present" : "run: pnpm install --frozen-lockfile");

  let postgresOk = false; let postgresDetail = "embedded-postgres or its binaries for this platform not installed (pnpm install)";
  try {
    const version = JSON.parse(readFileSync(join(repoRoot, "node_modules", "embedded-postgres", "package.json"), "utf8")).version;
    const platformPackage = `@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
    createRequire(realpathSync(join(repoRoot, "node_modules", "embedded-postgres", "package.json"))).resolve(platformPackage);
    postgresOk = true; postgresDetail = `embedded-postgres ${version} (${platformPackage})`;
  } catch { /* reported below */ }
  add("postgres", postgresOk, needs.includes("postgres"), postgresDetail);

  let browser = { ok: false, detail: "@playwright/test missing" };
  if (installed && needs.includes("browser")) {
    try {
      const { chromium } = await import("@playwright/test");
      const instance = await chromium.launch();
      browser = { ok: true, detail: `chromium ${instance.version()}` };
      await instance.close();
    } catch (error) { browser = { ok: false, detail: `chromium not launchable (${String(error.message).split("\n")[0]}); run: pnpm eval:setup` }; }
  } else if (!needs.includes("browser")) browser = { ok: null, detail: "not needed" };
  add("chromium", browser.ok, needs.includes("browser"), browser.detail);

  const built = existsSync(join(repoRoot, ".next", "BUILD_ID"));
  add("build", built, false, built ? "a production build exists (eval:ui rebuilds unless --reuse-build)" : "no build yet; eval:ui builds");

  // Ports are chosen per run (an OS-assigned free port each for PostgreSQL and the app); this checks that loopback
  // ports can be bound at all. A port taken between choice and bind fails that run's step with its log.
  let ports = false;
  try { ports = await portIsFree(await freePort()); } catch { /* reported below */ }
  add("loopback ports", ports, true, ports ? "127.0.0.1 accepts listeners (ports are chosen per run)" : "cannot bind a port on 127.0.0.1");

  const envFiles = localEnvFiles();
  add("local .env files", envFiles.length ? null : true, false, envFiles.length ? `${envFiles.join(", ")} present: their keys are blanked for eval children (values never read)` : "none");

  const uv = tryRun("uv", ["--version"]);
  add("uv", uv !== null, needs.includes("python"), uv ?? "uv not on PATH (needed for dataset commands)");

  for (const name of MODEL_ENV) add(`env:${name}`, process.env[name] ? true : null, false, process.env[name] ? "set (value hidden; reachability is not probed)" : "not set (an adapter that needs it reports itself unevaluated)");

  return summarize(checks);
}

export function format(result) {
  const mark = check => check.ok === true ? "ok  " : check.ok === null ? "--  " : check.required ? "FAIL" : "warn";
  return [...result.checks.map(check => `${mark(check)} ${check.name.padEnd(36)} ${check.detail}`), result.ok ? "doctor: ready" : `doctor: missing ${result.missing.join(", ")}`].join("\n");
}
