import { pathToFileURL } from "node:url";
import { answerClaim, appServerArgs, checkedCodexPath, defaultCodexPath, prepareModelCatalog, spawnTransport, sweepWorkFolders, workFolders } from "./codex.mjs";
import { maximumAnswerBytes } from "./consultation.mjs";
import { lifepilotApi, NetworkError, Unauthorized } from "./lifepilot.mjs";
import { codexHomePath, readSecrets } from "./secrets.mjs";

// #182: the resident program on the owner's PC (ai-async-consultation-design-20261029.md, PCの常駐プログラム). It asks
// LifePilot for a consultation every 10 seconds, answers one at a time with Codex, and returns the answer or the failure.
// Start it by hand: node scripts/ai-worker/worker.mjs [--codex <path to codex.exe>]

// The margin outlasts the server's 60 s window of failed worker credentials: while it is full every request, the correct
// token's too, is refused with 429 (#191), and the report must still get through before the lease ends.
export const pollMs = 10_000, heartbeatMs = 10_000, deadlineMarginMs = 90_000, retryMs = 5_000;
const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});
const failureOf = error => error instanceof NetworkError ? `network${error.status ? `_${error.status}` : ""}` : error instanceof Unauthorized ? `unauthorized_${error.status}` : "error";

/** One log line: time, Context, state, duration and failure kind only. Never the material, the answer or a secret. */
export function jsonLog(write = line => process.stdout.write(`${line}\n`)) {
  return ({ context_id = null, state, duration_ms = null, failure = null }) => write(JSON.stringify({ at: new Date().toISOString(), context_id, state, duration_ms, failure }));
}

/**
 * Answers one claim and reports it. The deadline is taken from the claim's own instants (lease end minus the server's
 * now), never from this PC's clock: the work stops 90 seconds before the lease ends and is reported as no_answer. A
 * heartbeat refused as stale, even one answered late, stops the work and nothing is reported after it; a refused token
 * ends the worker. A report that does not settle is sent again (the server keeps one outcome per claim token) until the
 * lease ends. When the worker is stopped (signal), the work stops and nothing more is sent.
 */
export async function handleClaim(claim, { api, answer, log, signal, now = () => performance.now(), marginMs = deadlineMarginMs, beatMs = heartbeatMs, resendMs = retryMs }) {
  const started = now(), leaseMs = Date.parse(claim.lease_expires_at) - Date.parse(claim.server_now);
  const controller = new AbortController(), beats = new Set();
  let stale = false, refused = null;
  const stopped = () => { if (!controller.signal.aborted) controller.abort("stopped"); };
  if (signal?.aborted) stopped(); else signal?.addEventListener("abort", stopped, { once: true });
  const deadline = setTimeout(() => controller.abort("no_answer"), Math.max(0, leaseMs - marginMs));
  const beat = setInterval(() => {
    const sent = api.heartbeat(claim.claim_token).then(({ status }) => { if (status === 409) { stale = true; controller.abort("stale"); } },
      error => { if (error instanceof Unauthorized) { refused = error; controller.abort("unauthorized"); } });
    beats.add(sent);
    void sent.finally(() => beats.delete(sent));
  }, beatMs);
  // No heartbeat after the work was stopped, whatever stopped it.
  controller.signal.addEventListener("abort", () => clearInterval(beat), { once: true });
  log({ context_id: claim.context_id, state: `claimed_${claim.attempt}` });
  let result;
  // A failure to start Codex at all (no folder, no process) is reported like any Codex error.
  try { result = await answer(claim, controller.signal); }
  catch { result = { kind: "fail", reason: "codex_error" }; }
  finally { clearTimeout(deadline); clearInterval(beat); }
  // A heartbeat still on its way may yet say the claim is stale: it is heard before anything is reported.
  await Promise.allSettled([...beats]);
  signal?.removeEventListener("abort", stopped);
  const took = () => Math.round(now() - started);
  const done = (state, failure = null) => log({ context_id: claim.context_id, state, duration_ms: took(), failure });
  if (refused) throw refused;
  if (stale) return done("stale");
  if (signal?.aborted) return done("stopped");
  const report = result.kind === "answer" ? { claim_token: claim.claim_token, answer: result.answer, proposals: result.proposals, model_version: result.model } : null;
  // The whole body must fit the server's limit, not only Codex's output: otherwise it is reported as invalid_answer.
  let reason = result.kind === "fail" ? result.reason : Buffer.byteLength(JSON.stringify(report), "utf8") > maximumAnswerBytes ? "invalid_answer" : null;
  for (;;) {
    // Stopped while a report was on its way: nothing more is sent, not even the failure that replaces a refused answer.
    if (signal?.aborted) return done("stopped", reason);
    try {
      const { status, body } = reason === null ? await api.answer(report) : await api.fail(claim.claim_token, reason);
      if (status === 200) return done(body?.state ?? "reported", reason);
      if (status === 409) return done("stale", reason);
      // The server refused the answer's shape or size: report the failure instead, once.
      if ((status === 422 || status === 413) && reason === null) { reason = "invalid_answer"; continue; }
      return done("refused", `${reason ?? "answer"}_${status}`);
    } catch (error) {
      if (error instanceof Unauthorized) throw error;
      if (now() + resendMs >= started + leaseMs) return done("unreported", failureOf(error));
      await sleep(resendMs, signal);
    }
  }
}

/** Polls until the signal stops it. A refused token or bypass secret ends the loop: the owner must issue a new one. */
export async function runWorker({ api, answer, log, signal, every = pollMs, ...options }) {
  log({ state: "started" });
  while (!signal?.aborted) {
    let claim = null;
    try { claim = await api.claim(); }
    catch (error) {
      log({ state: "claim_failed", failure: failureOf(error) });
      if (error instanceof Unauthorized) throw error;
    }
    // A claim that arrives after the stop is not worked on: its lease ends and the server hands it out again.
    if (claim && !signal?.aborted) { await handleClaim(claim, { api, answer, log, signal, ...options }); continue; }
    await sleep(every, signal);
  }
  log({ state: "stopped" });
}

/**
 * The real answer: a new app-server in new folders (workFolders) on the model catalog written for this consultation, all
 * removed afterwards. A catalog that cannot be written is a Codex error, before any material is sent; one stopped by the
 * deadline or Ctrl+C fails with that reason. Folders left by an earlier consultation are swept first, and a folder that
 * cannot be removed is logged (cleanup_failed, no content) and swept again by the next consultation and at start.
 */
export function codexAnswer({ exe, codexHome, log = () => {}, folders = workFolders, sweep = sweepWorkFolders, prepare = prepareModelCatalog }) {
  return async (claim, signal) => {
    if (sweep() > 0) log({ context_id: claim.context_id, state: "cleanup_failed" });
    const work = folders();
    try {
      let catalog;
      try { catalog = await prepare({ exe, codexHome, path: work.catalog, signal }); }
      catch { return { kind: "fail", reason: signal?.aborted ? signal.reason ?? "no_answer" : "codex_error" }; }
      return await answerClaim(claim, { transport: () => spawnTransport({ exe, codexHome, cwd: work.cwd, args: appServerArgs({ catalog, sqliteHome: work.sqliteHome }) }), cwd: work.cwd, signal });
    } finally {
      // The app-server has exited by now.
      if (!work.remove()) log({ context_id: claim.context_id, state: "cleanup_failed" });
    }
  };
}

async function main(argv) {
  const at = argv.indexOf("--codex"), exe = at >= 0 ? checkedCodexPath(argv[at + 1]) : defaultCodexPath();
  const secrets = readSecrets(), controller = new AbortController();
  // The first Ctrl+C stops the current work and the loop; a second one exits at once.
  process.on("SIGINT", () => { if (controller.signal.aborted) process.exit(130); controller.abort(); });
  const log = jsonLog();
  if (sweepWorkFolders() > 0) log({ state: "cleanup_failed" });
  try { await runWorker({ api: lifepilotApi(secrets), answer: codexAnswer({ exe, codexHome: codexHomePath(), log }), log, signal: controller.signal }); }
  catch (error) {
    if (error instanceof Unauthorized) { log({ state: "token_refused", failure: failureOf(error) }); process.exitCode = 2; return; }
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
