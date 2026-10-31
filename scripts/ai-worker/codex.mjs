import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
 * and a tool left on would run unasked). Whether `untrusted` asks for everything is a trial item of the design (step 6).
 */
export const approvalPolicy = "untrusted";
/** The features of codex-cli 0.160.1 that bring a tool, an agent, a plugin, a hook or a memory. */
export const disabledFeatures = ["apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "code_mode_host", "computer_use", "goals",
  "guardian_approval", "hooks", "image_generation", "in_app_browser", "memories", "multi_agent", "multi_agent_v2", "plugin_sharing", "plugins", "realtime_conversation",
  "remote_plugin", "shell_snapshot", "shell_tool", "skill_mcp_dependency_install", "skill_search", "sleep_tool", "tool_call_mcp_elicitation", "tool_suggest", "unified_exec",
  "unified_exec_tty", "view_image", "workspace_dependencies", "worktrees"];
export const configOverrides = ['web_search="disabled"', "tools.view_image=false", 'sandbox_mode="read-only"', 'history.persistence="none"', "analytics.enabled=false",
  "project_root_markers=[]", "project_doc_fallback_filenames=[]", 'cli_auth_credentials_store="keyring"', "notify=[]"];
/** The only items a turn may show; any other (a command, a file change, an MCP or web call, an agent, an image) is a tool. */
const allowedItems = new Set(["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction"]);
/** The variables the app-server inherits: the system's, the profile folders and a proxy, never the owner's other settings. */
const inheritedEnv = ["SystemRoot", "windir", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA",
  "PROGRAMDATA", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];

export const appServerArgs = () => ["app-server", "--listen", "stdio://", ...configOverrides.flatMap(c => ["-c", c]), ...disabledFeatures.flatMap(f => ["--disable", f])];
export function childEnv(codexHome, env = process.env) {
  const picked = { CODEX_HOME: codexHome };
  for (const [key, value] of Object.entries(env)) if (inheritedEnv.some(name => name.toLowerCase() === key.toLowerCase()) && value !== undefined) picked[key] = value;
  return picked;
}
/** On Windows `codex` is a .cmd/.ps1 shim: the native codex.exe of the global npm install is started directly. */
export function defaultCodexPath() {
  const root = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], { encoding: "utf8", shell: process.platform === "win32" }).trim();
  const path = join(root, "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
  if (!existsSync(path)) throw new Error("codex.exe of @openai/codex-win32-x64 was not found; pass --codex <path>");
  return path;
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

const decline = {
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  "execCommandApproval": { decision: { denied: { rejection: "The LifePilot worker allows no tools." } } },
  "applyPatchApproval": { decision: { denied: { rejection: "The LifePilot worker allows no tools." } } },
  "item/permissions/requestApproval": { permissions: {}, scope: "turn" },
  "item/tool/requestUserInput": { answers: {} },
  "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null },
  "item/tool/call": { contentItems: [], success: false },
};

/**
 * Answers one claim. Resolves to { kind: "answer", answer, proposals, model } or { kind: "fail", reason } with reason
 * tool_use, invalid_answer, codex_error, or the abort reason of the signal (no_answer at the deadline, stale when the
 * claim ended). transport() opens the app-server; it is closed before this returns.
 */
export async function answerClaim(claim, { transport, cwd, signal, model = codexModel, settleMs = 2000 }) {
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
      const thread = await server.request("thread/start", { model, cwd, approvalPolicy, approvalsReviewer: "user", sandbox: "read-only", ephemeral: true });
      threadId = thread?.thread?.id ?? null;
      usedModel = typeof thread?.model === "string" && thread.model ? thread.model : model;
      // No AGENTS.md, skill or other instruction file may join the material: refused before any input is sent.
      if (!threadId || !Array.isArray(thread.instructionSources) || thread.instructionSources.length) stop("codex_error");
    }
    if (!stopped) {
      const turn = await server.request("turn/start", { threadId, input: [{ type: "text", text: consultationPrompt(claim), text_elements: [] }], outputSchema });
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
