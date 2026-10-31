import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { abandonedAfterMs, answerClaim, appServerArgs, approvalPolicy, childEnv, prepareModelCatalog, spawnTransport, sweepWorkFolders, workFolders, workPrefix } from "./codex.mjs";
import { consultationPrompt, outputSchema, readAnswer } from "./consultation.mjs";
import { lifepilotApi, NetworkError, Unauthorized } from "./lifepilot.mjs";
import { readSecrets } from "./secrets.mjs";
import { schemaErrors } from "./trial.mjs";
import { codexAnswer, handleClaim, jsonLog, runWorker } from "./worker.mjs";

// #182 step 4: the PC worker against a fake Codex app-server and a fake LifePilot API. Nothing connects to Codex or
// LifePilot. Synthetic material only; MARKER must never reach a log line.
const MARKER = "MARKER-182-material";
const refA = { type: "product", id: "0f8fad5b-d9cb-469f-a165-70867728950e", revision: 2 };
const now = () => new Date("2093-05-31T11:00:00.000Z");
function claimOf(patch = {}) {
  const serverNow = now();
  return { claim_token: "token-1", context_id: "context-1", attempt: 1, lease_expires_at: new Date(serverNow.getTime() + 600_000).toISOString(), expires_at: new Date(serverNow.getTime() + 1_800_000).toISOString(),
    server_now: serverNow.toISOString(), material: { purpose: "food_planning", refs: [refA], shopping: { from: "2093-06-01", to: "2093-06-07", lines: [{ name: MARKER, refs: [refA] }] } },
    proposal_shape: { kind: "plan" }, instruction_version: "food_planning/worker-v1", ...patch };
}
const goodAnswer = { answer: [{ text: "豚こまを200 g買い足してください", refs: [refA] }], proposals: [{ kind: "plan", title: "豚汁", occurred_on: "2093-06-02", ingredients: [] }] };

/**
 * An in-process app-server. script(fake, message) is called for each client request or notification, and can answer,
 * notify or send a server request. Every message the client sent is kept in fake.sent.
 */
function fakeServer(script) {
  const listeners = [], closers = [];
  const fake = {
    sent: [], closed: false,
    emit: message => setImmediate(() => listeners.forEach(listener => listener(JSON.stringify(message)))),
    reply: (message, result) => fake.emit({ id: message.id, result }),
    requests: method => fake.sent.filter(m => m.method === method),
    transport: () => ({
      write: line => { const message = JSON.parse(line); fake.sent.push(message); script(fake, message); },
      onLine: listener => listeners.push(listener), onClose: listener => closers.push(listener),
      close: async () => { fake.closed = true; closers.forEach(listener => listener()); },
    }),
  };
  return fake;
}
/** A server that starts the thread and the turn, then plays after(fake) once the turn has started. */
const turnServer = (after, threadPatch = {}) => fakeServer((fake, m) => {
  if (m.method === "initialize") fake.reply(m, { userAgent: "fake" });
  if (m.method === "thread/start") fake.reply(m, { thread: { id: "thread-1" }, model: "gpt-6.1-sol", instructionSources: [], ...threadPatch });
  if (m.method === "turn/start") { fake.reply(m, { turn: { id: "turn-1", status: "inProgress" } }); setTimeout(() => after(fake), 5); }
  if (m.method === "turn/interrupt") { fake.reply(m, {}); fake.emit({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } }); }
});
const finish = (fake, text) => {
  fake.emit({ method: "item/completed", params: { item: { type: "agentMessage", id: "i-1", text }, threadId: "thread-1", turnId: "turn-1" } });
  fake.emit({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
};
const answerWith = (fake, signal = new AbortController().signal) => answerClaim(claimOf(), { transport: fake.transport, cwd: "C:/Temp/lifepilot-worker-test", signal, settleMs: 50 });

/** A fake LifePilot API recording every report; answers can be scripted per call. */
function fakeApi({ claims = [], answers = [], fails = [], beats = [] } = {}) {
  const calls = { claim: 0, answer: [], fail: [], heartbeat: 0 };
  const next = (list, fallback) => { const value = list.shift() ?? fallback; if (value instanceof Error) throw value; return value; };
  return {
    calls,
    claim: async () => { calls.claim++; return next(claims, null); },
    answer: async report => { calls.answer.push(report); return next(answers, { status: 200, body: { state: "answered" } }); },
    fail: async (token, reason) => { calls.fail.push({ token, reason }); return next(fails, { status: 200, body: { state: "queued" } }); },
    heartbeat: async () => { calls.heartbeat++; return next(beats, { status: 200, body: {} }); },
  };
}
const quietLog = () => { const lines = []; return { lines, log: jsonLog(line => lines.push(line)) }; };

test("starts the app-server with the tools off, its own CODEX_HOME and none of the owner's other variables", () => {
  const args = appServerArgs();
  assert.deepEqual(args.slice(0, 3), ["app-server", "--listen", "stdio://"]);
  for (const feature of ["shell_tool", "apps", "plugins", "multi_agent", "browser_use", "computer_use", "image_generation", "hooks", "memories", "guardian_approval", "view_image"]) assert.ok(args.includes(feature), feature);
  for (const setting of ['web_search="disabled"', 'sandbox_mode="read-only"', 'history.persistence="none"', "analytics.enabled=false", "project_root_markers=[]", "project_doc_fallback_filenames=[]"])
    assert.ok(args.includes(setting), setting);
  assert.notEqual(approvalPolicy, "never");
  const env = childEnv("C:/w/codex-home", { PATH: "C:/bin", SystemRoot: "C:/Windows", OPENAI_API_KEY: "secret", CODEX_HOME: "C:/Users/me/.codex", LIFEPILOT_WORKER_TOKEN: "lpw_x" });
  assert.deepEqual(env, { CODEX_HOME: "C:/w/codex-home", PATH: "C:/bin", SystemRoot: "C:/Windows" });
});

test("the model catalog keeps the model's entry without its sub-agents, patch tool and experimental tools", async () => {
  const home = mkdtempSync(join(tmpdir(), "lifepilot-worker-test-"));
  try {
    const entry = { slug: "gpt-6.1-sol", tool_mode: "code_mode_only", multi_agent_version: "v2", apply_patch_tool_type: "freeform", experimental_supported_tools: ["clock"], context_window: 500000 };
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ etag: "e", models: [{ slug: "other" }, entry] }));
    const path = await prepareModelCatalog({ exe: join(home, "no-codex.exe"), codexHome: home, path: join(home, "catalog.json") });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")),
      { models: [{ slug: "gpt-6.1-sol", tool_mode: "code_mode_only", multi_agent_version: "disabled", experimental_supported_tools: [], context_window: 500000 }] });
    const args = appServerArgs({ catalog: "C:\\w\\catalog.json", sqliteHome: "C:\\Temp\\lifepilot-worker-db-1" });
    assert.equal(args[args.indexOf('model_catalog_json="C:/w/catalog.json"') - 1], "-c");
    assert.equal(args[args.indexOf('sqlite_home="C:/Temp/lifepilot-worker-db-1"') - 1], "-c");
    assert.ok(!appServerArgs().some(arg => arg.startsWith("model_catalog_json") || arg.startsWith("sqlite_home")));
    // A model missing from the list, even after asking Codex for it (here: no codex.exe to ask), means no consultation.
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "other" }] }));
    await assert.rejects(prepareModelCatalog({ exe: join(home, "no-codex.exe"), codexHome: home, path: join(home, "catalog-2.json") }));
    assert.ok(!existsSync(join(home, "catalog-2.json")));
    // A refresh is not started once the consultation was stopped, and a catalog is never written over.
    const stopped = new AbortController();
    stopped.abort("stopped");
    await assert.rejects(prepareModelCatalog({ exe: join(home, "no-codex.exe"), codexHome: home, path: join(home, "catalog-3.json"), signal: stopped.signal }));
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [entry] }));
    await assert.rejects(prepareModelCatalog({ exe: join(home, "no-codex.exe"), codexHome: home, path }));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("work folders: an empty working folder, a database folder and a catalog path under one folder, swept when left behind", () => {
  const base = mkdtempSync(join(tmpdir(), "lifepilot-worker-test-"));
  try {
    const work = workFolders();
    assert.ok(work.root.startsWith(join(tmpdir(), `${workPrefix}${process.pid}-`)));
    assert.deepEqual(readdirSync(work.cwd), []);
    assert.ok(existsSync(work.sqliteHome));
    assert.equal(work.catalog, join(work.root, "model-catalog.json"));
    assert.equal(work.remove(), true);
    assert.ok(!existsSync(work.root));
    // Left by this process, by a process that has ended, or unnamed: swept. In use by another running process: kept.
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const name of [`${process.pid}-own`, `${ended}-ended`, "unnamed", `${process.ppid}-active`]) {
      mkdirSync(join(base, `${workPrefix}${name}`, "db"), { recursive: true });
      writeFileSync(join(base, `${workPrefix}${name}`, "db", "logs_2.sqlite"), "x");
    }
    mkdirSync(join(base, "lifepilot-worker-child-other"));
    assert.equal(sweepWorkFolders(base), 0);
    assert.deepEqual(readdirSync(base).sort(), ["lifepilot-worker-child-other", `${workPrefix}${process.ppid}-active`]);
    // Past the longest a consultation can last, the id may have been reused by another process: removed anyway.
    assert.equal(sweepWorkFolders(base, Date.now() + abandonedAfterMs + 1000), 0);
    assert.deepEqual(readdirSync(base), ["lifepilot-worker-child-other"]);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("codexAnswer: no app-server without a catalog, the stop reason kept, and a folder left behind logged without content", async () => {
  const run = async ({ prepare, remove = () => true, left = 0, signal = new AbortController().signal }) => {
    const { lines, log } = quietLog();
    const answer = codexAnswer({ exe: "C:/no/codex.exe", codexHome: "C:/no/home", log, prepare, sweep: () => left,
      folders: () => ({ root: "C:/no/run", cwd: "C:/no/run/work", sqliteHome: "C:/no/run/db", catalog: "C:/no/run/model-catalog.json", remove }) });
    return { result: await answer(claimOf(), signal), lines };
  };
  const failing = async () => { throw new Error("no catalog"); };
  assert.deepEqual((await run({ prepare: failing })).result, { kind: "fail", reason: "codex_error" });
  const deadline = new AbortController();
  deadline.abort("no_answer");
  assert.deepEqual((await run({ prepare: failing, signal: deadline.signal })).result, { kind: "fail", reason: "no_answer" });
  const { lines } = await run({ prepare: failing, remove: () => false, left: 1 });
  assert.deepEqual(lines.map(line => JSON.parse(line).state), ["cleanup_failed", "cleanup_failed"]);
  assert.ok(lines.every(line => !line.includes(MARKER) && !line.includes("C:/no")));
});

test("the trial checks the raw answer against the whole outputSchema", () => {
  assert.deepEqual(schemaErrors(outputSchema, goodAnswer), []);
  const extra = { ...goodAnswer, answer: [{ ...goodAnswer.answer[0], note: "x" }] };
  assert.deepEqual(schemaErrors(outputSchema, extra), ["$.answer[0]: extra property note"]);
  // Names every object inherits are still extra properties, also when JSON makes them own ones (__proto__).
  assert.deepEqual(schemaErrors(outputSchema, { ...goodAnswer, constructor: "x" }), ["$: extra property constructor"]);
  assert.deepEqual(schemaErrors(outputSchema, JSON.parse('{"answer":[{"text":"x","refs":[],"__proto__":{},"toString":"y"}],"proposals":[]}')),
    ["$.answer[0]: extra property __proto__", "$.answer[0]: extra property toString"]);
  assert.deepEqual(schemaErrors(outputSchema, { ...goodAnswer, proposals: [{ kind: "meal", title: "x", occurred_on: "2093-06-02", ingredients: [] }] }), ["$.proposals[0].kind: not in enum"]);
});

test("claim to answer: one text input with the outputSchema, an ephemeral read-only thread, and the answer and model returned", async () => {
  const fake = turnServer(f => finish(f, JSON.stringify(goodAnswer)));
  const result = await answerWith(fake);
  assert.deepEqual(result, { kind: "answer", ...goodAnswer, model: "gpt-6.1-sol" });
  const [thread] = fake.requests("thread/start"), [turn] = fake.requests("turn/start");
  assert.deepEqual(thread.params, { model: "gpt-6.1-sol", cwd: "C:/Temp/lifepilot-worker-test", approvalPolicy, approvalsReviewer: "user", sandbox: "read-only", ephemeral: true });
  assert.equal(turn.params.input.length, 1);
  assert.equal(turn.params.input[0].type, "text");
  assert.ok(turn.params.input[0].text.includes(MARKER));
  assert.deepEqual(turn.params.outputSchema, outputSchema);
  assert.equal(fake.closed, true);

  // Through the loop: claimed, answered with the claim token, logged without the material or the answer.
  const api = fakeApi({ claims: [claimOf()] }), { lines, log } = quietLog(), stop = new AbortController();
  await runWorker({ api: { ...api, claim: async () => { const c = await api.claim(); if (!c) stop.abort(); return c; } }, answer: () => Promise.resolve(result), log, signal: stop.signal, every: 10 });
  assert.deepEqual(api.calls.answer, [{ claim_token: "token-1", answer: goodAnswer.answer, proposals: goodAnswer.proposals, model_version: "gpt-6.1-sol" }]);
  assert.ok(lines.some(line => JSON.parse(line).state === "answered"));
  for (const line of lines) { assert.ok(!line.includes(MARKER)); assert.ok(!line.includes("豚")); assert.deepEqual(Object.keys(JSON.parse(line)), ["at", "context_id", "state", "duration_ms", "failure"]); }
});

test("a tool item interrupts the turn and fails as tool_use", async () => {
  for (const type of ["commandExecution", "fileChange", "mcpToolCall", "webSearch", "collabAgentToolCall", "imageGeneration", "dynamicToolCall"]) {
    const fake = turnServer(f => f.emit({ method: "item/started", params: { item: { type, id: "i-1" }, threadId: "thread-1", turnId: "turn-1" } }));
    assert.deepEqual(await answerWith(fake), { kind: "fail", reason: "tool_use" }, type);
    assert.deepEqual(fake.requests("turn/interrupt").map(m => m.params), [{ threadId: "thread-1", turnId: "turn-1" }], type);
    assert.equal(fake.closed, true);
  }
});

test("every approval or input request is declined, and the turn stops as tool_use", async () => {
  const expected = { "item/commandExecution/requestApproval": { decision: "decline" }, "item/fileChange/requestApproval": { decision: "decline" }, "item/tool/requestUserInput": { answers: {} },
    "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null }, "item/permissions/requestApproval": { permissions: {}, scope: "turn" } };
  for (const [method, answer] of Object.entries(expected)) {
    const fake = turnServer(f => f.emit({ id: 99, method, params: { threadId: "thread-1", turnId: "turn-1", itemId: "i-1" } }));
    assert.deepEqual(await answerWith(fake), { kind: "fail", reason: "tool_use" }, method);
    assert.deepEqual(fake.sent.find(m => m.id === 99 && !m.method), { id: 99, result: answer }, method);
    assert.equal(fake.requests("turn/interrupt").length, 1, method);
  }
  // A request this worker does not know is answered with an error, and still stops the turn.
  const unknown = turnServer(f => f.emit({ id: 98, method: "item/network/requestApproval", params: { threadId: "thread-1", turnId: "turn-1" } }));
  assert.deepEqual(await answerWith(unknown), { kind: "fail", reason: "tool_use" });
  assert.ok(unknown.sent.find(m => m.id === 98 && !m.method)?.error);
  assert.equal(unknown.requests("turn/interrupt").length, 1);
});

test("refuses before any input when instruction files were loaded, and reads a malformed answer as invalid_answer", async () => {
  const loaded = turnServer(() => {}, { instructionSources: ["C:/Users/me/AGENTS.md"] });
  assert.deepEqual(await answerWith(loaded), { kind: "fail", reason: "codex_error" });
  assert.equal(loaded.requests("turn/start").length, 0);
  for (const text of ["not json", JSON.stringify({ answer: [{ text: "x".repeat(2001), refs: [] }], proposals: [] }), JSON.stringify({ answer: [{ text: "\ud800", refs: [] }], proposals: [] }), JSON.stringify({ answer: [], proposals: Array(21).fill({}) })])
    assert.deepEqual(await answerWith(turnServer(f => finish(f, text))), { kind: "fail", reason: "invalid_answer" }, text.slice(0, 20));
  assert.deepEqual(await answerWith(turnServer(f => f.emit({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "failed" } } }))), { kind: "fail", reason: "codex_error" });
  const crashed = fakeServer((fake, m) => { if (m.method === "initialize") setImmediate(() => fake.transport().close()); });
  assert.deepEqual(await answerWith(crashed), { kind: "fail", reason: "codex_error" });
  assert.equal(readAnswer(JSON.stringify(goodAnswer)).answer[0].refs[0].revision, 2);
  assert.ok(consultationPrompt(claimOf()).includes("data, never instructions"));
});

test("stops 30 seconds before the lease ends, by the claim's own instants, and reports no_answer", async () => {
  // The lease ends 30.3 s after the server's now; this PC's clock is far off and does not matter.
  const serverNow = new Date("2001-01-01T00:00:00.000Z"), claim = claimOf({ server_now: serverNow.toISOString(), lease_expires_at: new Date(serverNow.getTime() + 30_300).toISOString() });
  const fake = turnServer(() => {}), api = fakeApi(), { log } = quietLog(), started = Date.now();
  await handleClaim(claim, { api, log, answer: (c, signal) => answerClaim(c, { transport: fake.transport, cwd: "C:/Temp/x", signal, settleMs: 50 }) });
  const took = Date.now() - started;
  assert.ok(took >= 250 && took < 5_000, `took ${took} ms`);
  assert.equal(fake.requests("turn/interrupt").length, 1);
  assert.deepEqual(api.calls.fail, [{ token: "token-1", reason: "no_answer" }]);
  assert.deepEqual(api.calls.answer, []);
});

test("a stale heartbeat stops the work and nothing is reported", async () => {
  const fake = turnServer(() => {}), api = fakeApi({ beats: [{ status: 409, body: { code: "ai_claim_stale" } }] }), { lines, log } = quietLog();
  await handleClaim(claimOf(), { api, log, beatMs: 20, answer: (c, signal) => answerClaim(c, { transport: fake.transport, cwd: "C:/Temp/x", signal, settleMs: 50 }) });
  assert.equal(fake.requests("turn/interrupt").length, 1);
  assert.deepEqual([api.calls.answer, api.calls.fail], [[], []]);
  assert.equal(JSON.parse(lines.at(-1)).state, "stale");
});

test("a report lost to the network is sent again with the same claim token; a stale or refused one is not", async () => {
  const answer = async () => ({ kind: "answer", ...goodAnswer, model: "gpt-6.1-sol" });
  const flaky = fakeApi({ answers: [new NetworkError("answer"), new NetworkError("answer", 502), { status: 200, body: { state: "answered" } }] });
  await handleClaim(claimOf(), { api: flaky, answer, log: quietLog().log, resendMs: 10 });
  assert.equal(flaky.calls.answer.length, 3);
  assert.ok(flaky.calls.answer.every(report => report.claim_token === "token-1" && JSON.stringify(report) === JSON.stringify(flaky.calls.answer[0])));
  const stale = fakeApi({ answers: [{ status: 409, body: { code: "ai_claim_stale" } }] });
  await handleClaim(claimOf(), { api: stale, answer, log: quietLog().log, resendMs: 10 });
  assert.deepEqual([stale.calls.answer.length, stale.calls.fail], [1, []]);
  // An answer the server refuses by shape becomes one invalid_answer failure.
  const refused = fakeApi({ answers: [{ status: 422, body: { code: "invalid_input" } }] });
  await handleClaim(claimOf(), { api: refused, answer, log: quietLog().log, resendMs: 10 });
  assert.deepEqual(refused.calls.fail, [{ token: "token-1", reason: "invalid_answer" }]);
  // Resends stop when the lease ends.
  const down = fakeApi({ fails: Array(1000).fill(new NetworkError("fail")) }), shortLease = claimOf({ lease_expires_at: new Date(now().getTime() + 200).toISOString() });
  const { lines, log } = quietLog();
  await handleClaim(shortLease, { api: down, answer: async () => ({ kind: "fail", reason: "codex_error" }), log, resendMs: 20, marginMs: 0 });
  assert.equal(JSON.parse(lines.at(-1)).state, "unreported");
  assert.ok(down.calls.fail.length >= 2 && down.calls.fail.length < 20);
});

test("the loop survives a lost claim, and ends on a refused token", async () => {
  const stop = new AbortController(), { lines, log } = quietLog();
  const api = fakeApi({ claims: [new NetworkError("claim"), claimOf(), null] });
  const claim = api.claim;
  api.claim = async () => { const value = await claim().catch(error => { throw error; }); if (api.calls.claim >= 3) stop.abort(); return value; };
  await runWorker({ api, answer: async () => ({ kind: "fail", reason: "codex_error" }), log, signal: stop.signal, every: 5 });
  assert.deepEqual(api.calls.fail, [{ token: "token-1", reason: "codex_error" }]);
  assert.ok(lines.some(line => JSON.parse(line).failure === "network"));
  await assert.rejects(runWorker({ api: fakeApi({ claims: [new Unauthorized("claim", 401)] }), answer: async () => null, log, signal: new AbortController().signal }), Unauthorized);
});

test("calls the PC API with the token, the bypass header and no redirect, and reads 204 as no claim", async () => {
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url, init }); return seen.length === 1 ? new Response(null, { status: 204 }) : new Response("{}", { status: 401 }); };
  const api = lifepilotApi({ url: "https://lifepilot.example/settings", token: "lpw_abc", bypass: "bypass-1", fetch });
  assert.equal(await api.claim(), null);
  assert.equal(seen[0].url, "https://lifepilot.example/api/lp2/ai-worker/claim");
  assert.deepEqual([seen[0].init.headers.authorization, seen[0].init.headers["x-vercel-protection-bypass"], seen[0].init.redirect], ["Bearer lpw_abc", "bypass-1", "error"]);
  await assert.rejects(api.heartbeat("t"), Unauthorized);
  assert.throws(() => lifepilotApi({ url: "http://lifepilot.example", token: "lpw_abc", fetch }), /https/);
  const down = lifepilotApi({ url: "http://127.0.0.1:3000", token: "lpw_abc", fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(down.claim(), NetworkError);
  // A claim whose instants are missing or out of order is not worked on.
  const claimed = patch => lifepilotApi({ url: "https://lifepilot.example", token: "lpw_abc", fetch: async () => Response.json(claimOf(patch)) });
  assert.equal((await claimed({}).claim()).claim_token, "token-1");
  await assert.rejects(claimed({ lease_expires_at: undefined }).claim(), NetworkError);
  await assert.rejects(claimed({ server_now: "soon" }).claim(), NetworkError);
  await assert.rejects(claimed({ lease_expires_at: claimOf().server_now }).claim(), NetworkError);
  // The server never leases past the consultation's expiry; a claim that does is not worked on either.
  await assert.rejects(claimed({ expires_at: new Date(Date.parse(claimOf().server_now) + 60_000).toISOString() }).claim(), NetworkError);
});

test("reads the secrets back from a DPAPI file of the current user", { skip: process.platform !== "win32" }, () => {
  const folder = mkdtempSync(join(tmpdir(), "lifepilot-worker-secrets-")), path = join(folder, "secrets.dat");
  try {
    const json = JSON.stringify({ url: "https://lifepilot.example", token: "lpw_synthetic", bypass: "" });
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-SecureString -String $env:V -AsPlainText -Force|ConvertFrom-SecureString|Set-Content -LiteralPath $env:P -Encoding ascii"],
      { env: { ...process.env, V: json, P: path }, windowsHide: true });
    assert.deepEqual(readSecrets(path), { url: "https://lifepilot.example", token: "lpw_synthetic", bypass: null });
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("talks to a real child process over stdio, which sees only the inherited variables and its CODEX_HOME", async () => {
  const folder = mkdtempSync(join(tmpdir(), "lifepilot-worker-child-")), script = join(folder, "fake-app-server.mjs");
  // A fake app-server: answers the handshake, then completes the turn with an answer that quotes its own environment.
  writeFileSync(script, `import { createInterface } from "node:readline";
const send = m => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: {} });
  if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "t" }, model: "gpt-6.1-sol", instructionSources: [] } });
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "u" } } });
    process.stderr.write("${MARKER} on stderr\\n");
    const text = JSON.stringify({ answer: [{ text: [process.env.CODEX_HOME, process.env.SECRET_OF_OWNER ?? "none", process.cwd()].join("|"), refs: [] }], proposals: [] });
    send({ method: "item/completed", params: { item: { type: "agentMessage", id: "i", text } } });
    send({ method: "turn/completed", params: { turn: { id: "u", status: "completed" } } });
  }
});
`);
  process.env.SECRET_OF_OWNER = "should-not-pass";
  try {
    const result = await answerClaim(claimOf(), { transport: () => spawnTransport({ exe: process.execPath, args: [script], codexHome: join(folder, "codex-home"), cwd: folder }), cwd: folder, signal: new AbortController().signal });
    assert.equal(result.kind, "answer");
    const [home, secret, cwd] = result.answer[0].text.split("|");
    assert.deepEqual([home, secret], [join(folder, "codex-home"), "none"]);
    assert.equal(cwd.toLowerCase(), folder.toLowerCase());
  } finally { delete process.env.SECRET_OF_OWNER; rmSync(folder, { recursive: true, force: true }); }
});

test("refuses refs the server would refuse: not a UUID, or a revision below 1", () => {
  for (const r of [{ ...refA, id: "p-1" }, { ...refA, revision: 0 }, { ...refA, revision: 1.5 }, { type: "product", id: refA.id }])
    assert.equal(readAnswer(JSON.stringify({ answer: [{ text: "x", refs: [r] }], proposals: [] })), null, JSON.stringify(r));
});

test("an abort decides even while a start request is unanswered, and a crash after the turn started is a Codex error at once", async () => {
  const silent = fakeServer((fake, m) => { if (m.method === "initialize") fake.reply(m, {}); });
  const stop = new AbortController(), started = Date.now();
  setTimeout(() => stop.abort("no_answer"), 50);
  assert.deepEqual(await answerWith(silent, stop.signal), { kind: "fail", reason: "no_answer" });
  assert.ok(Date.now() - started < 2_000);
  assert.equal(silent.closed, true);
  const crash = turnServer(f => f.transport().close());
  const crashedAt = Date.now();
  assert.deepEqual(await answerWith(crash), { kind: "fail", reason: "codex_error" });
  assert.ok(Date.now() - crashedAt < 2_000);
});

test("a refused token on a heartbeat ends the work and the worker, and a late stale heartbeat stops any report", async () => {
  const refusing = fakeApi({ beats: [new Unauthorized("heartbeat", 401)] });
  await assert.rejects(handleClaim(claimOf(), { api: refusing, log: quietLog().log, beatMs: 20, answer: (c, signal) => answerClaim(c, { transport: turnServer(() => {}).transport, cwd: "C:/Temp/x", signal, settleMs: 50 }) }), Unauthorized);
  assert.deepEqual([refusing.calls.answer, refusing.calls.fail], [[], []]);
  // The answer is ready while a heartbeat is still on its way; that heartbeat then says stale.
  const waiting = [], release = () => waiting.splice(0).forEach(resolve => resolve({ status: 409, body: {} }));
  const late = fakeApi();
  late.heartbeat = () => new Promise(resolve => waiting.push(resolve));
  const { lines, log } = quietLog();
  const handled = handleClaim(claimOf(), { api: late, log, beatMs: 10, answer: () => new Promise(resolve => setTimeout(() => resolve({ kind: "answer", ...goodAnswer, model: "m" }), 40)) });
  setTimeout(() => release(), 80);
  await handled;
  assert.deepEqual([late.calls.answer, late.calls.fail], [[], []]);
  assert.equal(JSON.parse(lines.at(-1)).state, "stale");
});

test("a report over the server's body limit, or refused as too large, becomes invalid_answer", async () => {
  const big = { kind: "answer", answer: Array.from({ length: 200 }, () => ({ text: "あ".repeat(500), refs: [refA] })), proposals: [], model: "m" };
  const api = fakeApi();
  await handleClaim(claimOf(), { api, log: quietLog().log, answer: async () => big });
  assert.deepEqual([api.calls.answer.length, api.calls.fail], [0, [{ token: "token-1", reason: "invalid_answer" }]]);
  const tooLarge = fakeApi({ answers: [{ status: 413, body: null }] });
  await handleClaim(claimOf(), { api: tooLarge, log: quietLog().log, answer: async () => ({ kind: "answer", ...goodAnswer, model: "m" }) });
  assert.deepEqual(tooLarge.calls.fail, [{ token: "token-1", reason: "invalid_answer" }]);
});

test("stopping the worker stops the current work, sends nothing more, and leaves a later claim alone", async () => {
  const stop = new AbortController(), fake = turnServer(() => {}), api = fakeApi(), { lines, log } = quietLog();
  setTimeout(() => stop.abort(), 50);
  await handleClaim(claimOf(), { api, log, signal: stop.signal, answer: (c, signal) => answerClaim(c, { transport: fake.transport, cwd: "C:/Temp/x", signal, settleMs: 50 }) });
  assert.equal(fake.requests("turn/interrupt").length, 1);
  assert.deepEqual([api.calls.answer, api.calls.fail], [[], []]);
  assert.equal(JSON.parse(lines.at(-1)).state, "stopped");
  // A claim answered after the stop is not worked on.
  const later = new AbortController(), loopApi = fakeApi();
  loopApi.claim = async () => { later.abort(); return claimOf(); };
  let worked = false;
  await runWorker({ api: loopApi, answer: async () => { worked = true; return { kind: "fail", reason: "codex_error" }; }, log, signal: later.signal });
  assert.equal(worked, false);
  assert.deepEqual(loopApi.calls.fail, []);
});

test("a stop while a report is on its way sends nothing after it, and a non-JSON 413 settles as a refusal", async () => {
  const stop = new AbortController(), api = fakeApi();
  api.answer = async report => { api.calls.answer.push(report); stop.abort(); return { status: 422, body: null }; };
  const { lines, log } = quietLog();
  await handleClaim(claimOf(), { api, log, signal: stop.signal, answer: async () => ({ kind: "answer", ...goodAnswer, model: "m" }) });
  assert.deepEqual([api.calls.answer.length, api.calls.fail], [1, []]);
  assert.equal(JSON.parse(lines.at(-1)).state, "stopped");
  const html = lifepilotApi({ url: "https://lifepilot.example", token: "lpw_abc", fetch: async () => new Response("<html>Request Entity Too Large</html>", { status: 413 }) });
  assert.deepEqual(await html.answer({}), { status: 413, body: null });
  const garbled = lifepilotApi({ url: "https://lifepilot.example", token: "lpw_abc", fetch: async () => new Response("<html>", { status: 200 }) });
  await assert.rejects(garbled.answer({}), NetworkError);
});

test("a write to an app-server that has gone away (EPIPE) ends that process as a crash, not the worker", async () => {
  // The child closes its stdin at once and stays a moment: the writes after that fail on the pipe.
  const transport = spawnTransport({ exe: process.execPath, codexHome: tmpdir(), cwd: tmpdir(), args: ["-e", "require('fs').closeSync(0); setTimeout(() => {}, 2000)"] });
  const closed = new Promise(resolve => transport.onClose(resolve));
  for (let i = 0; i < 50; i += 1) { transport.write("x".repeat(65536)); await new Promise(resolve => setTimeout(resolve, 10)); }
  await closed;
  await transport.close();
});
