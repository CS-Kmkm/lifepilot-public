import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { consultationPrompt, outputSchema, readAnswer } from "./consultation.mjs";
import { AppServer } from "./protocol.mjs";

// #182: one consultation answered by a Codex app-server started for it alone (ai-async-consultation-design-20261029.md,
// Codex app-server の制限). The app-server runs on the worker's own CODEX_HOME, in an empty temporary folder outside any
// repository, with the tools switched off; anything that still looks like a tool stops the turn (tool_use).

export const codexModel = "gpt-6.1-sol";
export const workerVersion = "1";
/**
 * Every command and file change must ask first, and every request is declined (never `never`: with it no request comes
 * and a tool left on would run unasked). In the step 6 trial no command or file tool was left to ask for: with
 * code_mode_host off, a command or a patch asked for by the model fails before any request.
 */
export const approvalPolicy = "untrusted";
/** The features of codex-cli (listed from 0.160.1, all still known to 0.166.0) that bring a tool, an agent, a plugin, a hook or a memory. */
export const disabledFeatures = ["apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "code_mode_host", "computer_use", "goals",
  "guardian_approval", "hooks", "image_generation", "in_app_browser", "memories", "multi_agent", "multi_agent_v2", "plugin_sharing", "plugins", "realtime_conversation",
  "remote_plugin", "shell_snapshot", "shell_tool", "skill_mcp_dependency_install", "skill_search", "sleep_tool", "tool_call_mcp_elicitation", "tool_suggest", "unified_exec",
  "unified_exec_tty", "view_image", "workspace_dependencies", "worktrees"];
export const configOverrides = ['web_search="disabled"', 'sandbox_mode="read-only"', 'history.persistence="none"', "analytics.enabled=false",
  "project_root_markers=[]", "project_doc_fallback_filenames=[]", 'cli_auth_credentials_store="keyring"', "notify=[]"];
/** The only items a turn may show; any other (a command, a file change, an MCP or web call, an agent, an image) is a tool. */
const allowedItems = new Set(["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction"]);
/** The variables the app-server inherits: the system's, the profile folders and a proxy, never the owner's other settings. */
const inheritedEnv = ["SystemRoot", "windir", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA",
  "PROGRAMDATA", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];

const tomlPath = path => JSON.stringify(path.replaceAll("\\", "/"));
/**
 * With a model catalog (prepareModelCatalog), the model is the one written there, without its agent and patch tools.
 * With a database folder (workFolders), Codex's databases are kept there instead of CODEX_HOME: in the step 6 trial its
 * log database held a whole input text.
 */
export const appServerArgs = ({ catalog = null, sqliteHome = null } = {}) => ["app-server", "--listen", "stdio://", ...configOverrides.flatMap(c => ["-c", c]),
  ...(catalog ? ["-c", `model_catalog_json=${tomlPath(catalog)}`] : []), ...(sqliteHome ? ["-c", `sqlite_home=${tomlPath(sqliteHome)}`] : []),
  ...disabledFeatures.flatMap(f => ["--disable", f])];
/**
 * The prefix of every work folder in the temporary folder, followed by the id of the process that made it (part of the
 * name, so it is there from the moment the folder exists); sweepWorkFolders removes what an earlier run left.
 */
export const workPrefix = "lifepilot-worker-run-";
/**
 * The folders of one app-server, under one new temporary folder outside any repository: an empty working folder, the
 * folder of Codex's databases and the model catalog of this consultation alone. remove() is called once the process has
 * exited and returns false when Windows still holds a file; the folder is then swept again later (sweepWorkFolders).
 */
export function workFolders() {
  const root = mkdtempSync(join(tmpdir(), `${workPrefix}${process.pid}-`)), cwd = join(root, "work"), sqliteHome = join(root, "db");
  mkdirSync(cwd);
  mkdirSync(sqliteHome);
  return { root, cwd, sqliteHome, catalog: join(root, "model-catalog.json"), remove: () => removeFolder(root) };
}
function removeFolder(folder) {
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* reported by the caller */ }
  return !existsSync(folder);
}
const running = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
/** No consultation outlives its 10-minute lease (plus a minute's catalog refresh): an older folder is abandoned. */
export const abandonedAfterMs = 15 * 60_000;
/**
 * Removes the work folders an earlier consultation could not; returns the number still left. A recent folder of another
 * process that is still running (a second worker, a trial) is its own and is left alone. Windows reuses process ids, so
 * a folder older than abandonedAfterMs is removed whatever its id says, and counted when it cannot be. This process
 * works on one consultation at a time and sweeps before making its next folder, so its own folders found here are leftovers.
 */
export function sweepWorkFolders(base = tmpdir(), now = Date.now()) {
  let left = 0;
  for (const name of readdirSync(base)) {
    if (!name.startsWith(workPrefix)) continue;
    const folder = join(base, name), pid = Number(name.slice(workPrefix.length).split("-")[0]);
    let made = now;
    try { const stat = statSync(folder); made = stat.birthtimeMs || stat.mtimeMs; } catch { continue; }
    if (now - made < abandonedAfterMs && Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && running(pid)) continue;
    if (!removeFolder(folder)) left += 1;
  }
  return left;
}

/**
 * The model's own entry turns on what the feature flags do not: in the step 6 trial gpt-6.1-sol (multi_agent_version
 * "v2") still started a sub-agent with multi_agent and multi_agent_v2 disabled. Its entry is taken without them.
 */
export function restrictedModel(entry) {
  const { apply_patch_tool_type: _patch, ...rest } = entry;
  return { ...rest, multi_agent_version: "disabled", experimental_supported_tools: [] };
}
/**
 * Writes a catalog of the one model, restricted, from the model list Codex keeps in CODEX_HOME, to a new file of this
 * consultation. A missing list is asked for once (model/list on an app-server with no thread), within timeoutMs and
 * until the signal aborts. Throws when the model is not listed: no consultation then. A catalog Codex cannot read stops
 * the app-server before any input (step 6 trial).
 */
export async function prepareModelCatalog({ exe, codexHome, path, model = codexModel, signal, timeoutMs = 60_000 }) {
  const cache = join(codexHome, "models_cache.json");
  const entry = () => { try { return JSON.parse(readFileSync(cache, "utf8")).models?.find(m => m?.slug === model) ?? null; } catch { return null; } };
  if (!entry()) {
    signal?.throwIfAborted();
    const folders = workFolders();
    const server = new AppServer(spawnTransport({ exe, codexHome, cwd: folders.cwd, args: appServerArgs({ sqliteHome: folders.sqliteHome }) }));
    let timer, stop;
    const stopped = new Promise((_, reject) => {
      stop = () => reject(new Error("the model list was not refreshed in time"));
      timer = setTimeout(stop, timeoutMs);
      signal?.addEventListener("abort", stop, { once: true });
    });
    try {
      await Promise.race([stopped, (async () => {
        await server.request("initialize", { clientInfo: { name: "lifepilot-worker", title: "LifePilot PC worker", version: workerVersion }, capabilities: { experimentalApi: true, requestAttestation: false } });
        server.notify("initialized");
        await server.request("model/list", { includeHidden: true });
      })()]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      stopped.catch(() => {});
      await server.close();
      folders.remove();
    }
  }
  signal?.throwIfAborted();
  const found = entry();
  if (!found) throw new Error(`${model} is not in ${cache}`);
  writeFileSync(path, JSON.stringify({ models: [restrictedModel(found)] }), { flag: "wx" });
  return path;
}
export function childEnv(codexHome, env = process.env) {
  const picked = { CODEX_HOME: codexHome };
  for (const [key, value] of Object.entries(env)) if (inheritedEnv.some(name => name.toLowerCase() === key.toLowerCase()) && value !== undefined) picked[key] = value;
  return picked;
}
/**
 * The codex-cli the worker starts; no other is started. The trial (step 6) ran on 0.160.1; the owner moved to 0.166.0 on
 * 2026-10-31 without a new trial, after a start check of every flag and setting below.
 */
export const codexVersion = "0.166.0";
const nativeCodex = root => join(root, "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
const versionOf = exe => { try { return execFileSync(exe, ["--version"], { encoding: "utf8", windowsHide: true }).trim().replace(/^codex-cli\s+/, ""); } catch { return null; } };
/** The path, once its `--version` is codexVersion; otherwise an error naming the version found. */
export function checkedCodexPath(exe) {
  const version = versionOf(exe);
  if (version !== codexVersion) throw new Error(`${exe} is codex-cli ${version ?? "(not runnable)"}, not ${codexVersion}; install @openai/codex@${codexVersion} or pass --codex <path>`);
  return exe;
}
/**
 * On Windows `codex` is a .cmd/.ps1 shim: the native codex.exe of a global npm install is started directly. The global
 * folder of the Node running the worker comes first (with nvm, `npm root -g` may name an older prefix), then npm's own.
 */
export function defaultCodexPath() {
  const roots = [join(dirname(process.execPath), "node_modules")];
  try { roots.push(execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], { encoding: "utf8", shell: process.platform === "win32" }).trim()); } catch { /* npm missing */ }
  const found = [...new Set(roots.map(nativeCodex))].filter(path => existsSync(path));
  const right = found.find(path => versionOf(path) === codexVersion);
  if (right) return right;
  throw new Error(found.length ? `no codex.exe of codex-cli ${codexVersion} was found (${found.map(path => `${path}: ${versionOf(path)}`).join(", ")}); pass --codex <path>`
    : "codex.exe of @openai/codex-win32-x64 was not found; pass --codex <path>");
}
/** The stdio of a new app-server process. Its stderr is dropped: it may echo the material. close() waits for the exit. */
export function spawnTransport({ exe, codexHome, cwd, args = appServerArgs() }) {
  const child = spawn(exe, args, { cwd, env: childEnv(codexHome), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  // A write racing the process's end fails on stdin (EPIPE), an event of its own: it ends the process like a crash
  // (onClose, codex_error) instead of ending the worker.
  child.stdin.on("error", () => child.kill());
  const closed = [];
  const exited = new Promise(resolve => {
    child.on("exit", () => { closed.forEach(listener => listener()); resolve(); });
    child.on("error", () => { closed.forEach(listener => listener()); resolve(); });
  });
  return {
    write: line => { if (child.stdin.writable) child.stdin.write(`${line}\n`); },
    onLine: listener => lines.on("line", listener),
    onClose: listener => closed.push(listener),
    close: () => { child.stdin.end(); child.kill(); return exited; },
  };
}

/** The answer to every request the app-server may send: each one is declined. */
export const decline = {
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  "execCommandApproval": { decision: { denied: { rejection: "The LifePilot worker allows no tools." } } },
  "applyPatchApproval": { decision: { denied: { rejection: "The LifePilot worker allows no tools." } } },
  "item/permissions/requestApproval": { permissions: {}, scope: "turn" },
  "item/tool/requestUserInput": { answers: {} },
  "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null },
  "item/tool/call": { contentItems: [], success: false },
};

/** The thread of one consultation: the fixed model, the empty folder, every request asked and nothing kept. */
export const threadStartParams = (model, cwd) => ({ model, cwd, approvalPolicy, approvalsReviewer: "user", sandbox: "read-only", ephemeral: true });

/**
 * Answers one claim. Resolves to { kind: "answer", answer, proposals, model } or { kind: "fail", reason } with reason
 * tool_use, invalid_answer, codex_error, or the abort reason of the signal (no_answer at the deadline, stale when the
 * claim ended). transport() opens the app-server; it is closed before this returns.
 */
export async function answerClaim(claim, { transport, cwd, signal, model = codexModel, settleMs = 2000, prompt = consultationPrompt(claim) }) {
  let decide;
  const outcome = new Promise(resolve => { decide = resolve; });
  let threadId = null, turnId = null, stopped = null, finalText = null, usedModel = model;
  const interrupt = () => { if (threadId && turnId) server.request("turn/interrupt", { threadId, turnId }).catch(() => {}); };
  const stop = reason => { if (stopped) return; stopped = reason; interrupt(); decide({ kind: "fail", reason }); };
  let ended;
  const turnEnded = new Promise(resolve => { ended = resolve; });
  const server = new AppServer(transport(), {
    onNotification(method, params) {
      if (method === "item/started" || method === "item/completed") {
        const type = params?.item?.type;
        if (!allowedItems.has(type)) return stop("tool_use");
        if (method === "item/completed" && type === "agentMessage" && typeof params.item.text === "string") finalText = params.item.text;
      } else if (method === "turn/completed") {
        ended();
        if (params?.turn?.status !== "completed") return decide({ kind: "fail", reason: stopped ?? "codex_error" });
        const read = readAnswer(finalText);
        decide(read ? { kind: "answer", ...read, model: usedModel } : { kind: "fail", reason: "invalid_answer" });
      }
    },
    async onRequest(method) {
      // A request for a tool or for input is itself a sign the turn tried to go beyond the material. One this worker
      // does not know (a newer codex-cli) stops the turn too, before it is answered with an error.
      stop("tool_use");
      const answer = decline[method];
      if (!answer) throw new Error("unsupported");
      return answer;
    },
    // A process that ends before the turn did (a crash) is a Codex error at once, not a wait until the deadline.
    onClose() { ended(); stop("codex_error"); },
  });
  const aborted = () => stop(signal.reason ?? "no_answer");
  if (signal?.aborted) aborted(); else signal?.addEventListener("abort", aborted, { once: true });
  // The start runs beside the decision: an abort or a crash decides even while a start request is still unanswered.
  void (async () => {
    await server.request("initialize", { clientInfo: { name: "lifepilot-worker", title: "LifePilot PC worker", version: workerVersion }, capabilities: { experimentalApi: true, requestAttestation: false } });
    server.notify("initialized");
    if (!stopped) {
      const thread = await server.request("thread/start", threadStartParams(model, cwd));
      threadId = thread?.thread?.id ?? null;
      usedModel = typeof thread?.model === "string" && thread.model ? thread.model : model;
      // No AGENTS.md, skill or other instruction file may join the material: refused before any input is sent.
      if (!threadId || !Array.isArray(thread.instructionSources) || thread.instructionSources.length) stop("codex_error");
    }
    if (!stopped) {
      const turn = await server.request("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }], outputSchema });
      turnId = turn?.turn?.id ?? null;
      if (!turnId) stop("codex_error");
      else if (stopped) interrupt();
    }
  })().catch(() => stop("codex_error"));
  const result = await outcome;
  signal?.removeEventListener("abort", aborted);
  // An interrupted turn gets a moment to end before its process is stopped.
  if (stopped && turnId) await Promise.race([turnEnded, new Promise(resolve => setTimeout(resolve, settleMs))]);
  await server.close();
  return result;
}
