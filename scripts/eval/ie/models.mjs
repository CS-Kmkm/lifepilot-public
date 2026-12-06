// Model-backed systems for eval:ie (#229 A06). `openai` uses the OpenAI-compatible adapter (evaluation credentials
// only, off unless configured); `replay-store` replays a store written by `--record` (kind `replay`, nothing sent, no
// run limits). A system that cannot run is returned in `unevaluated` with its reason: reported, never passed or failed.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { budget } from "../adapters/contract.mjs";
import { openAiAdapter, openAiConfig, recordedDescriptor, recording, replayAdapter, writeReplayStore } from "../adapters/adapters.mjs";
import { CLI_VERSION, claudeCliAdapter, codexCliAdapter } from "../adapters/cli.mjs";
import { adapterSystem } from "./systems.mjs";
import { adapterModel, c02System } from "./c02.mjs";

export const BASE_MODEL_SYSTEMS = ["openai", "claude-cli", "codex-cli", "replay-store"];
/**
 * `c02-<system>` (#230 C02) runs the app's diary extractor (C01 output, diary only) on the same adapter; `c03-<system>`
 * (#230 C03) adds the deterministic resolver after it, with the same calls (a c02 replay store replays as c03).
 */
export const MODEL_SYSTEMS = [...BASE_MODEL_SYSTEMS, ...["c02", "c03"].flatMap(stage => BASE_MODEL_SYSTEMS.map(name => `${stage}-${name}`))];
const STAGE = /^c0[23]-/;
/**
 * Default models of the subscription CLIs: GPT-5.6 terra is the owner's named model (2026-11-25); the Claude default is
 * the main session's choice for the Claude subscription route (cheaper than Opus). LIFEPILOT_EVAL_CLAUDE_MODEL /
 * LIFEPILOT_EVAL_CODEX_MODEL override.
 */
export const DEFAULT_CLI_MODELS = { "claude-cli": "claude-sonnet-5-5", "codex-cli": "gpt-5.6-terra" };
/** The current version of each adapter id, for replaying its recordings (a recording of another version is stale). */
const CURRENT_VERSION = { "openai-compatible": "1", "claude-cli": CLI_VERSION, "codex-cli": CLI_VERSION };

const single = (options, name) => {
  const value = options[name];
  if (value === undefined) return null;
  if (typeof value !== "string" || !value) throw new Error(`--${name} needs one value`);
  return value;
};
const positive = (options, name, integer = false) => {
  const value = single(options, name);
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || (integer && !Number.isInteger(number))) throw new Error(`--${name} needs a positive ${integer ? "integer" : "number"}`);
  return number;
};

/** Run limits from --max-requests, --max-cost-usd and --time-limit-s (throws on a malformed value). */
export function limitsOf(options) {
  const seconds = positive(options, "time-limit-s");
  return budget({ maxRequests: positive(options, "max-requests", true), maxCostUsd: positive(options, "max-cost-usd"), timeLimitMs: seconds === null ? null : seconds * 1000 });
}

/**
 * Builds the named model systems. Returns {systems, unevaluated, warnings, finish()}; `finish` writes the --record store
 * (successful calls only) and is meant to run as a cleanup, so recordings survive a failed run. Throws (a usage error)
 * for an existing --record file, a --record without a configured `openai`, or a cost limit without known prices.
 * `env` is read only for LIFEPILOT_EVAL_* names (openAiConfig).
 */
export function modelSystems(names, options, { env = process.env, limits = null, fetchImpl = fetch } = {}) {
  const systems = [], unevaluated = [], warnings = [], recorded = [];
  const recordPath = single(options, "record"), replayPath = single(options, "replay-store");
  if (recordPath && existsSync(recordPath)) throw new Error(`--record ${recordPath} exists: recordings are never overwritten, choose a new path`);
  if (recordPath && replayPath && resolve(recordPath) === resolve(replayPath)) throw new Error("--record and --replay-store must differ");
  let recording_ = false;
  // The Phase 1 prompt system or, for c02-<name> / c03-<name>, the C02 extractor (and the C03 resolver) on the same
  // adapter (diary only, chunked calls).
  const wrap = (name, adapter, note, kind = "model") => STAGE.test(name)
    ? c02System({ name, version: adapter.descriptor.version, kind, stage: name.slice(0, 3), note: `${name.startsWith("c03-") ? "C02 extractor and C03 resolver" : "C02 extractor"} on ${note}`, descriptor: adapter.descriptor, makeModel: (item, usage) => adapterModel(adapter, { limits: kind === "replay" ? null : limits, externalInference: item.external_inference, usage }) })
    : adapterSystem({ name, adapter, limits: kind === "replay" ? null : limits, kind, note });
  for (const fullName of names) {
    const name = fullName.replace(STAGE, "");
    if (name === "openai") {
      const config = openAiConfig(env);
      if (!config.configured) { unevaluated.push({ name: fullName, reason: "not configured: set LIFEPILOT_EVAL_OPENAI_BASE_URL and LIFEPILOT_EVAL_OPENAI_MODEL (and _API_KEY if the endpoint needs one)" }); continue; }
      if (limits?.state.max_cost_usd !== null && limits?.state.max_cost_usd !== undefined && config.cost === null) throw new Error("--max-cost-usd needs LIFEPILOT_EVAL_PRICE_INPUT_PER_MTOK and LIFEPILOT_EVAL_PRICE_OUTPUT_PER_MTOK (the cost of a call is unknown otherwise)");
      let adapter = openAiAdapter(config, { allowExternal: Boolean(options["allow-external"]), fetchImpl });
      if (recordPath) { adapter = recording(adapter, recorded); recording_ = true; }
      systems.push(wrap(fullName, adapter, `OpenAI-compatible endpoint (${adapter.descriptor.destination}); model ${config.model}`));
    } else if (name === "claude-cli" || name === "codex-cli") {
      // Subscription CLIs send the input to the vendor: they need --allow-external like any external endpoint.
      if (!options["allow-external"]) { unevaluated.push({ name: fullName, reason: "sends the input to the vendor: pass --allow-external (owner approval 2026-11-25 covers synthetic data and, since #248, ATUS, JaWildText and MASSIVE; never HappyDB)" }); continue; }
      if (limits?.state.max_cost_usd !== null && limits?.state.max_cost_usd !== undefined) throw new Error(`--max-cost-usd cannot limit ${name}: a subscription call has no price; use --max-requests or --time-limit-s`);
      const model = (name === "claude-cli" ? env.LIFEPILOT_EVAL_CLAUDE_MODEL : env.LIFEPILOT_EVAL_CODEX_MODEL)?.trim() || DEFAULT_CLI_MODELS[name];
      let adapter = name === "claude-cli" ? claudeCliAdapter({ model, env }) : codexCliAdapter({ model, codexHome: env.LIFEPILOT_EVAL_CODEX_HOME?.trim() || null, env });
      if (recordPath) { adapter = recording(adapter, recorded); recording_ = true; }
      systems.push(wrap(fullName, adapter, `${name === "claude-cli" ? "Claude Code" : "Codex"} subscription CLI (external); model ${model}`));
    } else if (name === "replay-store") {
      if (!replayPath) { unevaluated.push({ name: fullName, reason: "--replay-store <file> is required" }); continue; }
      const base = openAiAdapter(openAiConfig({}), {}).descriptor;
      const recordedAs = recordedDescriptor(replayPath, base);
      const adapter = replayAdapter(replayPath, recordedAs, { currentVersion: CURRENT_VERSION[recordedAs.id] ?? base.version });
      systems.push(wrap(fullName, adapter, `replay of ${replayPath} (nothing sent)`, "replay"));
    } else throw new Error(`unknown model system ${fullName}`);
  }
  if (recordPath && !recording_) throw new Error("--record needs a live model system (openai, claude-cli or codex-cli) that can run");
  const bases = names.map(name => name.replace(STAGE, ""));
  if (replayPath && !bases.includes("replay-store")) warnings.push("--replay-store has no effect without --system replay-store");
  if (options["allow-external"] && !bases.some(name => ["openai", "claude-cli", "codex-cli"].includes(name))) warnings.push("--allow-external has no effect without a live model system");
  let written = null;
  return { systems, unevaluated, warnings, finish: () => { if (recordPath && !written) { writeReplayStore(recordPath, recorded); written = { path: recordPath, entries: recorded.length }; } return written; } };
}
