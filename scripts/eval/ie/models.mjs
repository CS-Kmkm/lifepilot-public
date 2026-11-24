// Model-backed systems for eval:ie (#229 A06). `openai` uses the OpenAI-compatible adapter (evaluation credentials
// only, off unless configured); `replay-store` replays a store written by `--record` (kind `replay`, nothing sent, no
// run limits). A system that cannot run is returned in `unevaluated` with its reason: reported, never passed or failed.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { budget } from "../adapters/contract.mjs";
import { openAiAdapter, openAiConfig, recordedDescriptor, recording, replayAdapter, writeReplayStore } from "../adapters/adapters.mjs";
import { adapterSystem } from "./systems.mjs";

export const MODEL_SYSTEMS = ["openai", "replay-store"];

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
  for (const name of names) {
    if (name === "openai") {
      const config = openAiConfig(env);
      if (!config.configured) { unevaluated.push({ name, reason: "not configured: set LIFEPILOT_EVAL_OPENAI_BASE_URL and LIFEPILOT_EVAL_OPENAI_MODEL (and _API_KEY if the endpoint needs one)" }); continue; }
      if (limits?.state.max_cost_usd !== null && limits?.state.max_cost_usd !== undefined && config.cost === null) throw new Error("--max-cost-usd needs LIFEPILOT_EVAL_PRICE_INPUT_PER_MTOK and LIFEPILOT_EVAL_PRICE_OUTPUT_PER_MTOK (the cost of a call is unknown otherwise)");
      let adapter = openAiAdapter(config, { allowExternal: Boolean(options["allow-external"]), fetchImpl });
      if (recordPath) { adapter = recording(adapter, recorded); recording_ = true; }
      systems.push(adapterSystem({ name, adapter, limits, note: `OpenAI-compatible endpoint (${adapter.descriptor.destination}); model ${config.model}` }));
    } else if (name === "replay-store") {
      if (!replayPath) { unevaluated.push({ name, reason: "--replay-store <file> is required" }); continue; }
      const current = openAiAdapter(openAiConfig({}), {}).descriptor;
      const adapter = replayAdapter(replayPath, recordedDescriptor(replayPath, current), { currentVersion: current.version });
      systems.push(adapterSystem({ name, adapter, kind: "replay", note: `replay of ${replayPath} (nothing sent)` }));
    } else throw new Error(`unknown model system ${name}`);
  }
  if (recordPath && !recording_) throw new Error("--record needs --system openai with a configured endpoint");
  if (replayPath && !names.includes("replay-store")) warnings.push("--replay-store has no effect without --system replay-store");
  if (options["allow-external"] && !names.includes("openai")) warnings.push("--allow-external has no effect without --system openai");
  let written = null;
  return { systems, unevaluated, warnings, finish: () => { if (recordPath && !written) { writeReplayStore(recordPath, recorded); written = { path: recordPath, entries: recorded.length }; } return written; } };
}
