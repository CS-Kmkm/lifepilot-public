import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeCliAdapter, cliEnv, cliFailure, codexCliAdapter, runCli, stopCliChildren } from "./adapters/cli.mjs";
import { invoke } from "./adapters/contract.mjs";
import { PROMPTS } from "./adapters/prompts.mjs";
import { modelSystems } from "./ie/models.mjs";

const EVENTS = '{"events":[]}';
const prompt = PROMPTS.diary;
const request = { task: "diary", input: "x", prompt_version: prompt.version, system: prompt.system, prompt: prompt.prompt("x"), output_schema: prompt.output_schema, external_inference: "allowed" };
const kindOf = async promise => { try { await promise; return "ok"; } catch (error) { return error.kind; } };
/** Pretends the CLI exists: resolveCli looks at these paths. */
function fakeCliEnv() {
  const dir = mkdtempSync(join(tmpdir(), "fake-cli-"));
  const exe = join(dir, "claude.exe"), js = join(dir, "codex.js");
  writeFileSync(exe, ""); writeFileSync(js, "");
  return { dir, env: { PATH: "", LIFEPILOT_EVAL_CLAUDE_EXE: exe, LIFEPILOT_EVAL_CODEX_JS: js, ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "sk-oai", LIFEPILOT_PASSWORD: "p", HOME: "h" } };
}

test("claude -p: arguments, stdin, no tools or settings, API keys withheld, tokens read, folder removed", async () => {
  const { dir, env } = fakeCliEnv();
  try {
    const calls = [];
    const run = async call => { calls.push(call); return { code: 0, stdout: JSON.stringify({ is_error: false, result: EVENTS, usage: { input_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 7 } }), stderr: "" }; };
    const result = await invoke(claudeCliAdapter({ model: "claude-sonnet-5-5", env, run }), request);
    assert.equal(result.raw, EVENTS);
    assert.deepEqual(result.tokens, { input: 18, output: 7 });
    assert.equal(result.cost_usd, null, "a subscription call has no price");
    const [call] = calls;
    assert.equal(call.input, request.prompt, "the prompt goes through stdin, not the command line");
    for (const flag of ["-p", "--tools", "--system-prompt", "--setting-sources", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(call.args.includes(flag), flag);
    assert.equal(call.args[call.args.indexOf("--tools") + 1], "");
    assert.equal(call.args[call.args.indexOf("--model") + 1], "claude-sonnet-5-5");
    assert.equal(call.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(call.env.OPENAI_API_KEY, undefined);
    assert.equal(call.env.LIFEPILOT_PASSWORD, undefined);
    assert.equal(call.env.HOME, "h");
    assert.ok(!existsSync(call.cwd), "the per-call folder is removed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("claude -p failures: login, usage limit (later calls skipped without starting the CLI), unapproved data", async () => {
  const { dir, env } = fakeCliEnv();
  try {
    const notLogged = async () => ({ code: 1, stdout: JSON.stringify({ is_error: true, result: "Not logged in · Please run /login" }), stderr: "" });
    assert.equal(await kindOf(invoke(claudeCliAdapter({ model: "m", env, run: notLogged }), request)), "unconfigured");
    let started = 0;
    const limited = async () => { started++; return { code: 1, stdout: "", stderr: "You've hit your usage limit · resets 8:20pm" }; };
    const adapter = claudeCliAdapter({ model: "m", env, run: limited });
    assert.equal(await kindOf(invoke(adapter, request, { sleep: async () => {} })), "rate_limited");
    const second = await invoke(adapter, request).catch(error => error);
    assert.equal(second.kind, "rate_limited");
    assert.equal(second.attempts, 0, "not sent, not counted");
    assert.equal(started, 1);
    const unapproved = await invoke(claudeCliAdapter({ model: "m", env, run: async () => assert.fail("must not start") }), { ...request, external_inference: "not-approved" }).catch(error => error);
    assert.deepEqual([unapproved.kind, unapproved.attempts], ["refused", 0]);
    assert.equal(await kindOf(invoke(claudeCliAdapter({ model: "m", env: { PATH: "" }, run: async () => assert.fail("must not start") }), request)), "unconfigured");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("codex exec: only a dedicated evaluation CODEX_HOME without instruction files; answer and usage read", async () => {
  const { dir, env } = fakeCliEnv();
  try {
    const home = join(dir, "codex-home");
    mkdirSync(home);
    const never = async () => assert.fail("must not start");
    assert.equal(await kindOf(invoke(codexCliAdapter({ model: "gpt-5.6-terra", codexHome: null, env, run: never }), request)), "unconfigured");
    assert.equal(await kindOf(invoke(codexCliAdapter({ model: "gpt-5.6-terra", codexHome: home, env, run: never }), request)), "unconfigured", "no login");
    writeFileSync(join(home, "auth.json"), "{}");
    writeFileSync(join(home, "AGENTS.md"), "personal instructions");
    assert.equal(await kindOf(invoke(codexCliAdapter({ model: "gpt-5.6-terra", codexHome: home, env, run: never }), request)), "unconfigured", "instruction file refused");
    rmSync(join(home, "AGENTS.md"));
    // Codex's own system skills (skills/.system) are allowed; a skill the owner installed is not.
    mkdirSync(join(home, "skills", "my-skill"), { recursive: true });
    assert.equal(await kindOf(invoke(codexCliAdapter({ model: "gpt-5.6-terra", codexHome: home, env, run: never }), request)), "unconfigured", "user skill refused");
    rmSync(join(home, "skills", "my-skill"), { recursive: true });
    mkdirSync(join(home, "skills", ".system"), { recursive: true });
    const calls = [];
    const run = async call => {
      calls.push(call);
      writeFileSync(call.args[call.args.indexOf("-o") + 1], EVENTS);
      return { code: 0, stdout: [{ type: "thread.started" }, { type: "error", message: "[features].multi_agent is deprecated" }, { type: "turn.completed", usage: { input_tokens: 900, output_tokens: 40 } }].map(e => JSON.stringify(e)).join("\n"), stderr: "" };
    };
    const result = await invoke(codexCliAdapter({ model: "gpt-5.6-terra", codexHome: home, env, run }), request);
    assert.equal(result.raw, EVENTS);
    assert.deepEqual(result.tokens, { input: 900, output: 40 });
    const [call] = calls;
    assert.equal(call.env.CODEX_HOME, home);
    assert.equal(call.env.OPENAI_API_KEY, undefined);
    for (const flag of ["--ignore-user-config", "--ephemeral", "--ignore-rules", "--skip-git-repo-check"]) assert.ok(call.args.includes(flag), flag);
    assert.equal(call.args.at(-1), "-", "the stdin marker comes last");
    assert.ok(call.args.includes("shell_environment_policy.inherit=none"));
    assert.equal(call.args[call.args.indexOf("-s") + 1], "read-only");
    assert.ok(call.input.startsWith(prompt.system), "the task's instructions lead the prompt");
    // Images are passed as --image=<path> (one value per flag), never before the stdin marker as a bare -i list.
    const images = [];
    const withImage = async call => { images.push(...call.args.filter(arg => arg.startsWith("--image="))); writeFileSync(call.args[call.args.indexOf("-o") + 1], EVENTS); return { code: 0, stdout: JSON.stringify({ type: "turn.completed", usage: {} }), stderr: "" }; };
    const png = join(dir, "shot.png");
    writeFileSync(png, "x");
    await invoke(codexCliAdapter({ model: "m", codexHome: home, env, run: withImage }), { ...request, images: [png] });
    assert.equal(images.length, 1);
    assert.ok(!calls.at(-1)?.args.includes("-i"));
    const failed = async () => ({ code: 1, stdout: JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. try again at 11:11 AM." } }), stderr: "" });
    assert.equal(await kindOf(invoke(codexCliAdapter({ model: "m", codexHome: home, env, run: failed }), request)), "rate_limited");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("audit r2: error classification reads only the error text; a completed codex turn wins over notices", async () => {
  const { dir, env } = fakeCliEnv();
  try {
    // claude -p: a failed body without a result is classified by its subtype, never by numbers in the JSON.
    const failedBody = async () => ({ code: 1, stdout: JSON.stringify({ is_error: true, subtype: "error_during_execution", duration_ms: 429 }), stderr: "" });
    assert.equal(await kindOf(invoke(claudeCliAdapter({ model: "m", env, run: failedBody }), request)), "unavailable");
    const home = join(dir, "codex-home");
    mkdirSync(home);
    writeFileSync(join(home, "auth.json"), "{}");
    const notice = async call => {
      writeFileSync(call.args[call.args.indexOf("-o") + 1], EVENTS);
      return { code: 0, stdout: [{ type: "error", message: "stream reconnected" }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }].map(e => JSON.stringify(e)).join("\n"), stderr: "" };
    };
    assert.equal((await invoke(codexCliAdapter({ model: "m", codexHome: home, env, run: notice }), request)).raw, EVENTS);
    assert.equal(cliFailure("model 'claude-x' not found").kind, "unconfigured");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("audit r2: stopCliChildren kills running children and removes their folders", async () => {
  const folder = mkdtempSync(join(tmpdir(), "lp-eval-stop-"));
  const running = runCli({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], input: "", cwd: folder, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  await new Promise(resolve => setTimeout(resolve, 300));
  const left = await stopCliChildren();
  const result = await running;
  assert.deepEqual(left, []);
  assert.notEqual(result.code, 0);
  assert.ok(!existsSync(folder));
});

test("subscription CLI systems need --allow-external and refuse a cost limit; failures and env are typed", () => {
  const blocked = modelSystems(["claude-cli", "codex-cli"], {}, { env: {} });
  assert.deepEqual(blocked.systems, []);
  assert.ok(blocked.unevaluated.every(item => /--allow-external/.test(item.reason)));
  const allowed = modelSystems(["claude-cli"], { "allow-external": true }, { env: { LIFEPILOT_EVAL_CLAUDE_MODEL: "claude-opus-5-5" } });
  assert.equal(allowed.systems[0].descriptor.model, "claude-opus-5-5");
  assert.equal(allowed.systems[0].descriptor.destination, "external");
  assert.equal(modelSystems(["codex-cli"], { "allow-external": true }, { env: {} }).systems[0].descriptor.model, "gpt-5.6-terra");
  assert.throws(() => modelSystems(["claude-cli"], { "allow-external": true }, { env: {}, limits: { state: { max_cost_usd: 1 } } }), /has no price/);
  assert.equal(cliFailure("Error: 429 Too Many Requests").kind, "rate_limited");
  assert.equal(cliFailure("socket hang up").kind, "unavailable");
  // Audit r1: numbers that happen to be 429 are not a rate limit; a wrong model is a configuration error.
  assert.equal(cliFailure("API Error: 500 Internal error (input_tokens 429)").kind, "unavailable");
  assert.equal(cliFailure("The model `gpt-9` does not exist").kind, "unconfigured");
  const env = cliEnv({ ANTHROPIC_API_KEY: "a", CODEX_HOME: "c", CLAUDE_CODE_SIMPLE: "1", PATH: "p", DATABASE_URL: "postgres://x", SUPABASE_SERVICE_ROLE_KEY: "s", NODE_OPTIONS: "--x", GITHUB_TOKEN: "g", AWS_SECRET_ACCESS_KEY: "k", LIFEPILOT_PASSWORD: "l", USERPROFILE: "u" });
  for (const key of ["ANTHROPIC_API_KEY", "CODEX_HOME", "CLAUDE_CODE_SIMPLE", "DATABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "NODE_OPTIONS", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "LIFEPILOT_PASSWORD"]) assert.equal(env[key], undefined, key);
  assert.equal(env.PATH, "p");
  assert.equal(env.USERPROFILE, "u");
});
