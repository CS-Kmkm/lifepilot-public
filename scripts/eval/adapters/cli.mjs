// Subscription CLI adapters (#229 A06, #240 owner decision 2026-11-25): Claude Code (`claude -p`) and Codex
// (`codex exec`) as adapters for eval:ie and eval:vision, on the owner's subscription instead of an API key. Each call
// runs in a new empty folder with no project or user instructions and no MCP servers. Claude gets no tools (Read only,
// for images); Codex always keeps its shell tool, limited by the read-only sandbox and an empty shell environment. The
// child environment drops API keys (no fall back to API billing), production and database variables and secrets. The input is sent to the vendor: `destination: external`, so the usual
// gates apply (--allow-external, and data approved for external inference only). Nothing about the input is logged.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { isolatedEnv } from "../lib.mjs";
import { InferenceError } from "./contract.mjs";

export const CLI_VERSION = "1";
const notSent = error => Object.assign(error, { sent: false });

/** The npm shim's folder on PATH (where `claude.cmd` / `codex.cmd` live), or null. */
function shimDir(name, env) {
  for (const dir of String(env.PATH ?? env.Path ?? "").split(delimiter)) if (dir && existsSync(join(dir, process.platform === "win32" ? `${name}.cmd` : name))) return dir;
  return null;
}

/**
 * The command to start without a shell (a shell would re-parse the prompt): Claude Code's native binary, and Codex's
 * node entry. LIFEPILOT_EVAL_CLAUDE_EXE / LIFEPILOT_EVAL_CODEX_JS override the lookup.
 */
export function resolveCli(name, env = process.env) {
  if (name === "claude") {
    const exe = env.LIFEPILOT_EVAL_CLAUDE_EXE || (shimDir("claude", env) && join(shimDir("claude", env), "node_modules", "@anthropic-ai", "claude-code", "bin", process.platform === "win32" ? "claude.exe" : "claude"));
    return exe && existsSync(exe) ? { command: exe, prefix: [] } : null;
  }
  const js = env.LIFEPILOT_EVAL_CODEX_JS || (shimDir("codex", env) && join(shimDir("codex", env), "node_modules", "@openai", "codex", "bin", "codex.js"));
  return js && existsSync(js) ? { command: process.execPath, prefix: [js] } : null;
}

/** Model-vendor variables (an API key would bill the API instead of the subscription) and anything that looks secret. */
const CLI_STRIPPED = /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_|CODEX_|GITHUB_TOKEN$|GH_TOKEN$|AWS_|AZURE_|GOOGLE_)|(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)/i;

/**
 * The child's environment: the runner's isolatedEnv (no DATABASE_URL, LIFEPILOT_*, LP2_*, PG*, POSTGRES*, SUPABASE*,
 * VERCEL*, NODE_OPTIONS; local .env keys blanked), then without vendor and secret-looking variables.
 */
export function cliEnv(env = process.env, extra = {}) {
  const picked = {};
  for (const [key, value] of Object.entries(isolatedEnv(env))) if (!CLI_STRIPPED.test(key) && value !== "") picked[key] = value;
  return { ...picked, ...extra };
}

/** Running CLI children and their folders, stopped and removed by the run's cleanup (an interrupt skips `finally`). */
const active = new Map();
/**
 * Kills every running CLI child (waiting for the kills), then removes their folders. One failure never stops the rest;
 * folders that stay locked are returned so the caller can report them.
 */
export async function stopCliChildren() {
  const entries = [...active];
  active.clear();
  await Promise.all(entries.map(([child]) => killTree(child).catch(() => {})));
  const left = [];
  for (const [, folder] of entries) {
    if (!folder) continue;
    try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { left.push(folder); }
  }
  return left;
}

/** Kills a child and its descendants; resolves when the kill command has finished (Windows) or was sent (POSIX). */
function killTree(child) {
  if (!child.pid || child.exitCode !== null) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise(resolve => { const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); killer.on("close", resolve); killer.on("error", resolve); });
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  return Promise.resolve();
}

/** Runs a command with stdin text; resolves {code, stdout, stderr}. An abort kills the process tree. */
export function runCli({ command, args, input, cwd, env, signal }) {
  return new Promise((resolve, reject) => {
    // POSIX: its own process group, so a kill reaches the native binary behind a launcher too.
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    active.set(child, cwd);
    let stdout = "", stderr = "", settled = false;
    const onAbort = () => { killTree(child).catch(() => {}); };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => { active.delete(child); if (!settled) { settled = true; signal?.removeEventListener("abort", onAbort); reject(error); } });
    child.on("close", code => { active.delete(child); if (!settled) { settled = true; signal?.removeEventListener("abort", onAbort); resolve({ code, stdout, stderr }); } });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "", "utf8");
  });
}

/** A typed failure from CLI output text: login, usage limits, otherwise an outage. */
export function cliFailure(text, fallback = "unavailable") {
  const message = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (/not logged in|please run \/login|login required|unauthori[sz]ed|authentication/i.test(message)) return new InferenceError("unconfigured", `not logged in: ${message}`);
  if (/model[^.]{0,40}(not found|does not exist|not supported|invalid)|invalid model|unknown model/i.test(message)) return new InferenceError("unconfigured", `model: ${message}`);
  if (/usage limit|rate limit|too many requests|(?:HTTP|status(?: code)?|error)[ :]*429\b|limit reached|hit your [a-z0-9 -]*limit/i.test(message)) return new InferenceError("rate_limited", message || "usage limit");
  return new InferenceError(fallback, message || "the CLI failed without a message");
}

function baseDescriptor(id, model, timeoutMs) {
  return { id, version: CLI_VERSION, model, modalities: ["text", "image"], output_schema: "lifepilot.eval.ie-output/v2", timeout_ms: timeoutMs, retries: 0, cost: null, destination: "external" };
}

/** Copies `request.images` (local PNG paths) into the call's folder as image-1.png, ...; returns the new names. */
function stageImages(request, folder) {
  return (request.images ?? []).map((path, index) => { const name = `image-${index + 1}.png`; copyFileSync(path, join(folder, name)); return name; });
}

/**
 * Shared gate and bookkeeping: refuses unapproved data before anything is sent, and after a usage limit refuses every
 * later call without starting the CLI (a limit lasts hours: hammering it would only add failures).
 */
function guarded(descriptor, call) {
  let limited = null;
  return {
    descriptor,
    async call(request, options = {}) {
      if (request.external_inference !== "allowed") throw notSent(new InferenceError("refused", "this data is not approved for external inference"));
      if (limited) throw notSent(new InferenceError("rate_limited", `skipped after the usage limit: ${limited}`));
      const folder = mkdtempSync(join(tmpdir(), `lp-eval-${descriptor.id}-`));
      try { return await call(request, { ...options, folder }); }
      catch (error) { if (error instanceof InferenceError && error.kind === "rate_limited" && error.sent !== false) limited = error.message; throw error; }
      finally { rmSync(folder, { recursive: true, force: true }); }
    },
  };
}

/** Claude Code on the subscription: `claude -p` with the task's system prompt, no tools, no settings, no MCP, JSON out. */
export function claudeCliAdapter({ model, env = process.env, timeoutMs = 300_000, run = runCli } = {}) {
  const cli = resolveCli("claude", env);
  return guarded(baseDescriptor("claude-cli", model, timeoutMs), async (request, { signal, folder }) => {
    if (!cli) throw notSent(new InferenceError("unconfigured", "claude (Claude Code) not found on PATH; set LIFEPILOT_EVAL_CLAUDE_EXE"));
    // Images are copied into the empty call folder and opened with the Read tool, the only tool allowed then.
    const images = stageImages(request, folder);
    const args = ["-p", "--model", model, "--tools", images.length ? "Read" : "", "--system-prompt", request.system ?? "", "--output-format", "json", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
    const stdin = images.length ? `${request.prompt}\n\n画像：${images.map(name => `./${name}`).join("、")}（Read で開いて見てください）` : request.prompt;
    const { code, stdout, stderr } = await run({ command: cli.command, args: [...cli.prefix, ...args], input: stdin, cwd: folder, env: cliEnv(env), signal });
    let body = null;
    try { body = JSON.parse(stdout); } catch { /* not JSON: a CLI failure */ }
    // Classify only the error text (result/error) or stderr, never the whole JSON (numbers like duration_ms: 429).
    if (!body || code !== 0 || body.is_error) throw cliFailure((typeof body?.result === "string" && body.result) || (typeof body?.error === "string" && body.error) || stderr || (body ? `claude -p failed (${body.subtype ?? "error"})` : stdout));
    if (typeof body.result !== "string") throw new InferenceError("schema_error", "no text result from claude -p");
    const usage = body.usage ?? {};
    const input = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].reduce((sum, key) => sum + (Number.isInteger(usage[key]) ? usage[key] : 0), 0);
    return { raw: body.result, tokens: Number.isInteger(usage.output_tokens) ? { input, output: usage.output_tokens } : null };
  });
}

/**
 * Codex on the subscription: `codex exec` in a dedicated evaluation CODEX_HOME (LIFEPILOT_EVAL_CODEX_HOME, logged in
 * once with `codex login`). The everyday ~/.codex carries the owner's AGENTS.md and skills, which would join every
 * prompt, so it is never used: without a dedicated home, or with an instruction file in it, the adapter is unconfigured.
 */
export function codexCliAdapter({ model, codexHome, env = process.env, timeoutMs = 300_000, run = runCli } = {}) {
  const cli = resolveCli("codex", env);
  return guarded(baseDescriptor("codex-cli", model, timeoutMs), async (request, { signal, folder }) => {
    if (!codexHome) throw notSent(new InferenceError("unconfigured", "set LIFEPILOT_EVAL_CODEX_HOME to a Codex home used only for evaluation (log in once: CODEX_HOME=<that folder> codex login)"));
    if (!existsSync(join(codexHome, "auth.json"))) throw notSent(new InferenceError("unconfigured", `no Codex login in ${codexHome} (run codex login with CODEX_HOME set to it)`));
    // Codex installs its own system skills under skills/.system on first use (part of the vendor baseline, like its
    // system prompt); anything else there, AGENTS.md or rules would be the owner's instructions and is refused.
    const userSkills = existsSync(join(codexHome, "skills")) ? readdirSync(join(codexHome, "skills")).filter(name => name !== ".system").map(name => `skills/${name}`) : [];
    const instructions = [...readdirSync(codexHome).filter(name => /^(AGENTS|AGENTS\.override)\.md$|^rules$/i.test(name)), ...userSkills];
    if (instructions.length) throw notSent(new InferenceError("unconfigured", `the evaluation Codex home holds instructions (${instructions.join(", ")}); remove them`));
    if (!cli) throw notSent(new InferenceError("unconfigured", "codex not found on PATH; set LIFEPILOT_EVAL_CODEX_JS"));
    const out = join(folder, "answer.md");
    // `--image=<path>`: one value per flag, so the stdin marker `-` can never be read as another image.
    const images = stageImages(request, folder).map(name => `--image=${join(folder, name)}`);
    // The shell tool cannot be turned off; its commands get no inherited environment (best effort, unverified on a live run).
    const args = ["exec", "-m", model, "-s", "read-only", "--skip-git-repo-check", "--ignore-user-config", "--ephemeral", "--ignore-rules", "-c", "shell_environment_policy.inherit=none", "-C", folder, "--json", "-o", out, ...images, "-"];
    const { code, stdout, stderr } = await run({ command: cli.command, args: [...cli.prefix, ...args], input: `${request.system ?? ""}\n\n${request.prompt}`, cwd: folder, env: cliEnv(env, { CODEX_HOME: codexHome }), signal });
    const events = stdout.split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    // A completed turn with an answer counts even if notices (`error` events such as deprecations) came along.
    const completed = events.some(event => event.type === "turn.completed") && existsSync(out);
    const failed = events.find(event => event.type === "turn.failed") ?? (completed ? null : events.find(event => event.type === "error" && !/multi_agent/.test(event.message ?? "")));
    if (failed || code !== 0 || !completed) throw cliFailure(failed?.error?.message ?? failed?.message ?? stderr);
    const usage = events.filter(event => event.type === "turn.completed").at(-1)?.usage;
    return { raw: readFileSync(out, "utf8"), tokens: Number.isInteger(usage?.input_tokens) && Number.isInteger(usage?.output_tokens) ? { input: usage.input_tokens, output: usage.output_tokens } : null };
  });
}

