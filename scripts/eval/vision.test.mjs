import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mockAdapter } from "./adapters/adapters.mjs";
import { budget } from "./adapters/contract.mjs";
import { RUBRIC, checkFindings, pngSize, reviewCaptures, screenshotPath, selectCaptures, visionPermission } from "./vision.mjs";
import { mkdirSync } from "node:fs";

/** A minimal PNG header (signature + IHDR) of the given size: enough for pngSize. */
function pngHeader(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8); bytes.write("IHDR", 12, "ascii"); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20);
  return bytes;
}

function fixture(dir) {
  const bytes = pngHeader(390, 2000), sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = name => { const path = join(dir, name); writeFileSync(path, bytes); return path; };
  const capture = (route, width, data_kind, state = "normal") => ({ kind: "capture", route, path: `/${route}`, state, width, data_kind, screenshot: { file: file(`${route}-${state}-${width}-${data_kind}.png`), sha256 } });
  return { run_id: "R", captures: [capture("home", 390, "synthetic"), capture("home", 1440, "synthetic"), capture("records", 390, "mixed"), capture("food", 390, "semi-synthetic"), capture("home", 390, "synthetic", "empty"), capture("home", 768, "synthetic")] };
}

const answer = findings => JSON.stringify({ scores: Object.fromEntries(RUBRIC.map(item => [item, 4])), findings });

test("screenshot permission follows the registry: ATUS-derived screens only while ATUS is approved", () => {
  assert.equal(visionPermission("synthetic", {}), "allowed");
  assert.equal(visionPermission("semi-synthetic", { "atus-2025": "allowed" }), "allowed");
  assert.equal(visionPermission("mixed", { "atus-2025": "allowed" }), "allowed");
  assert.equal(visionPermission("semi-synthetic", { "atus-2025": "not-approved" }), "not-approved");
  assert.equal(visionPermission("public", { "atus-2025": "allowed" }), "not-approved");
  assert.equal(visionPermission("semi-synthetic"), "allowed", "the registry approves ATUS (#248)");
});

test("#248: a moved capture run still finds its screenshots under <run>/captures (sha256 still checked)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vision-moved-"));
  try {
    const report = fixture(dir);
    const capture = report.captures[0];
    mkdirSync(join(dir, "run", "captures"), { recursive: true });
    const moved = join(dir, "run", "captures", "home-normal-390-synthetic.png");
    writeFileSync(moved, pngHeader(390, 2000));
    rmSync(capture.screenshot.file);
    capture.screenshot.file = "C:\\gone\\worktree\\captures\\home-normal-390-synthetic.png";
    assert.equal(screenshotPath(capture, join(dir, "run")), moved);
    assert.equal(screenshotPath(capture, null), capture.screenshot.file);
    const result = await reviewCaptures({ run_id: "R", captures: [capture] }, mockAdapter("m", () => answer([]), { output_schema: "lifepilot.eval.vision-output/v1" }), { baseDir: join(dir, "run") });
    assert.equal(result.reviews[0].status, "reviewed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only synthetic captures of the selected routes, states and widths are chosen", () => {
  const dir = mkdtempSync(join(tmpdir(), "vision-"));
  try {
    assert.deepEqual(selectCaptures(fixture(dir)).map(c => `${c.route}/${c.state}/${c.width}/${c.data_kind}`), ["home/normal/390/synthetic", "home/normal/1440/synthetic"]);
    assert.deepEqual(pngSize(pngHeader(390, 3475)), { width: 390, height: 3475 });
    assert.equal(pngSize(Buffer.from("not a png")), null);
    assert.deepEqual(checkFindings([{ box: { x: 380, y: 0, width: 30, height: 5 } }], { width: 390, height: 100 }).map(f => f.box_in_image), [false]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reviews keep scores and findings, record failures per capture, and stop at the run limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vision-"));
  try {
    const seen = [];
    const finding = { criterion: "余白", severity: "low", box: { x: 0, y: 10, width: 100, height: 20 }, evidence: "詰まっている" };
    const adapter = mockAdapter("m", request => { seen.push(request); return seen.length === 1 ? answer([finding]) : "not json"; }, { output_schema: "lifepilot.eval.vision-output/v1" });
    const report = await reviewCaptures(fixture(dir), adapter, { runId: "V" });
    assert.deepEqual(report.totals, { selected: 2, reviewed: 1, failed: 1, findings: 1 });
    assert.equal(report.reviews[0].findings[0].box_in_image, true);
    assert.equal(report.reviews[1].error.kind, "schema_error");
    assert.equal(report.mean_scores["余白"], 4);
    assert.ok(seen.every(request => request.external_inference === "allowed" && request.images.length === 1));
    assert.match(report.note, /never a pass\/fail gate/);
    const limited = await reviewCaptures(fixture(dir), mockAdapter("m", () => answer([]), { output_schema: "lifepilot.eval.vision-output/v1" }), { limits: budget({ maxRequests: 1 }) });
    assert.deepEqual(limited.reviews.map(r => r.status), ["reviewed", "failed"]);
    assert.equal(limited.reviews[1].error.kind, "cancelled");
    // Audit r1: scores must name exactly the rubric items; a changed or missing screenshot is that capture's failure.
    const renamed = JSON.stringify({ scores: { ...Object.fromEntries(RUBRIC.map(item => [item, 4])), "余白 ": 4, "余白": undefined }, findings: [] });
    const strict = await reviewCaptures(fixture(dir), mockAdapter("m", () => renamed, { output_schema: "lifepilot.eval.vision-output/v1" }));
    assert.ok(strict.reviews.every(r => r.status === "failed" && r.error.kind === "schema_error"));
    assert.ok(Object.values(strict.mean_scores).every(value => value === null));
    const edited = fixture(dir);
    edited.captures[0].screenshot.sha256 = "0".repeat(64);
    rmSync(edited.captures[1].screenshot.file);
    const changed = await reviewCaptures(edited, mockAdapter("m", () => answer([]), { output_schema: "lifepilot.eval.vision-output/v1" }));
    assert.deepEqual(changed.reviews.map(r => r.error?.kind), ["stale", "unavailable"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
