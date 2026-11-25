// Vision review of UI captures (#229 A04 rubric, #240 owner decision 2026-11-25): screenshots of a capture run are sent
// to an approved model (claude-cli / codex-cli, external) with the rubric; it returns a 1-5 score per rubric item and
// findings with a box in image pixels. Auxiliary only: never a pass/fail gate, never mixed with the measured results.
// The default selection sends synthetic captures only; ATUS-derived (semi-synthetic / mixed) screenshots may be sent
// since the owner approved external inference for ATUS (#248), but are not selected by default.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { VISION_RUBRIC, invoke } from "./adapters/contract.mjs";
import { externalInference } from "./ie/run.mjs";

export const VISION_SCHEMA = "lifepilot.eval.vision-report/v1";
export const VISION_PROMPT_VERSION = "vision/v1";
export const RUBRIC = VISION_RUBRIC;
/**
 * Whether a capture of `dataKind` may go to external inference, from the dataset registry like the IE runner: synthetic
 * screens always; semi-synthetic and mixed screens show ATUS-derived records, so they follow the registry's ATUS entry.
 */
export function visionPermission(dataKind, permissions = externalInference()) {
  if (dataKind === "synthetic") return "allowed";
  if (dataKind === "semi-synthetic" || dataKind === "mixed") return permissions["atus-2025"] === "allowed" ? "allowed" : "not-approved";
  return "not-approved";
}
/** Default selection: the main routes whose normal capture shows synthetic data only, at a phone and a desktop width. */
export const DEFAULT_SELECTION = { routes: ["home", "records", "calendar", "food"], states: ["normal"], widths: [390, 1440], dataKinds: ["synthetic"] };

export const VISION_SYSTEM = [
  "あなたは日本語の生活記録アプリの画面を見る UI レビュアーです。JSON だけを返してください。",
  `形式: {"scores":{${RUBRIC.map(item => `"${item}":1-5`).join(",")}},"findings":[{"criterion":"<上の観点のどれか>","severity":"high|medium|low","box":{"x":0,"y":0,"width":0,"height":0},"evidence":"何がどう問題か"}]}`,
  "scores はそれぞれ 1（大きな問題）〜5（問題なし）の整数。findings は画面に見える具体的な問題だけ（推測で書かない）。box は画像のピクセル座標（左上が0,0）で、問題の部分を囲む。問題がなければ findings は空の配列。",
  "画面の文字や数値はテスト用の架空のデータで、内容の良し悪しではなく見た目と操作の分かりやすさを評価する。",
  "画像はページ全体を縦に1枚にしたもの。固定表示のヘッダーや下部のタブは撮影の都合で画像の途中にも描かれることがあり、実際の画面では重ならないので、それ自体は指摘しない。",
].join("\n");

/** PNG width and height from the IHDR chunk (no image library). */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** Captures to review from a ui-report (captured, with a screenshot, matching the selection). */
export function selectCaptures(report, selection = DEFAULT_SELECTION) {
  return (report.captures ?? []).filter(capture => capture.kind === "capture" && capture.screenshot?.file
    && selection.routes.includes(capture.route) && selection.states.includes(capture.state) && selection.widths.includes(capture.width) && selection.dataKinds.includes(capture.data_kind));
}

/**
 * The screenshot file of a capture: the path the capture run recorded, or, when the run directory was moved (e.g. out
 * of a removed worktree), the same file name under `<baseDir>/captures/`. The sha256 check still decides whether it is
 * the recorded image.
 */
export function screenshotPath(capture, baseDir = null) {
  const recorded = capture.screenshot.file;
  if (existsSync(recorded) || !baseDir) return recorded;
  const moved = join(baseDir, "captures", basename(recorded.replaceAll("\\", "/")));
  return existsSync(moved) ? moved : recorded;
}

/** Findings whose box lies outside the image are kept but marked, so a model's wrong coordinates are visible. */
export function checkFindings(findings, size) {
  return findings.map(finding => ({ ...finding, box_in_image: size ? finding.box.x + finding.box.width <= size.width + 1 && finding.box.y + finding.box.height <= size.height + 1 : null }));
}

/**
 * Reviews the selected captures with `adapter` (contract.mjs). Failures are recorded per capture (typed), never
 * dropped; `limits` (contract budget) stops the run with `cancelled` entries. Returns the vision report.
 */
export async function reviewCaptures(report, adapter, { selection = DEFAULT_SELECTION, limits = null, runId = null, log = () => {}, permissions = externalInference(), baseDir = null } = {}) {
  const chosen = selectCaptures(report, selection);
  const reviews = [];
  for (const capture of chosen) {
    const entry = { route: capture.route, path: capture.path, state: capture.state, width: capture.width, data_kind: capture.data_kind, image_sha256: capture.screenshot.sha256, image_size: null };
    // The image sent must be the one the capture run recorded: a missing or changed file is this capture's failure.
    let bytes;
    const file = screenshotPath(capture, baseDir);
    try { bytes = readFileSync(file); }
    catch (error) { reviews.push({ ...entry, status: "failed", error: { kind: "unavailable", message: `screenshot unreadable: ${error.code ?? error.message}` } }); continue; }
    if (createHash("sha256").update(bytes).digest("hex") !== capture.screenshot.sha256) { reviews.push({ ...entry, status: "failed", error: { kind: "stale", message: "the screenshot no longer matches the sha256 the capture run recorded" } }); continue; }
    const size = entry.image_size = pngSize(bytes);
    const request = { task: "vision", input: capture.screenshot.sha256, prompt_version: VISION_PROMPT_VERSION, system: VISION_SYSTEM,
      prompt: `画面: ${capture.path}（${capture.state}、幅 ${capture.width}px）。画像の大きさ: ${size ? `${size.width}×${size.height}` : "不明"}。`, images: [file],
      output_schema: "lifepilot.eval.vision-output/v1", external_inference: visionPermission(capture.data_kind, permissions) };
    try {
      limits?.check();
      const result = await invoke(adapter, request);
      limits?.spend({ cost_usd: result.cost_usd, attempts: result.attempts });
      reviews.push({ ...entry, status: "reviewed", scores: result.output.scores, findings: checkFindings(result.output.findings, size), latency_ms: result.latency_ms, tokens: result.tokens });
      log(`${capture.route} ${capture.width}: ${result.output.findings.length} findings`);
    } catch (error) {
      if (error?.kind) limits?.spend({ cost_usd: error.cost_usd ?? null, attempts: error.attempts ?? 0 });
      reviews.push({ ...entry, status: "failed", error: { kind: error?.kind ?? "error", message: String(error?.message ?? error) } });
      log(`${capture.route} ${capture.width}: ${error?.kind ?? "error"}`);
    }
  }
  const reviewed = reviews.filter(review => review.status === "reviewed");
  const mean = item => (reviewed.length ? Math.round((reviewed.reduce((sum, review) => sum + (review.scores[item] ?? 0), 0) / reviewed.length) * 100) / 100 : null);
  return {
    schema: VISION_SCHEMA, run_id: runId, source_run: report.run_id, prompt_version: VISION_PROMPT_VERSION, rubric: RUBRIC,
    system: { id: adapter.descriptor.id, version: adapter.descriptor.version, model: adapter.descriptor.model, destination: adapter.descriptor.destination },
    selection, note: "auxiliary review by a model: never a pass/fail gate; scores are model judgements, findings need a human check",
    totals: { selected: chosen.length, reviewed: reviewed.length, failed: reviews.length - reviewed.length, findings: reviewed.reduce((sum, review) => sum + review.findings.length, 0) },
    mean_scores: Object.fromEntries(RUBRIC.map(item => [item, mean(item)])), limits: limits ? { ...limits.state } : null, reviews,
  };
}
