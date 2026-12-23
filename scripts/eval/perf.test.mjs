import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  aggregate, bucketOf, environmentCheck, flowBucketOf, buildPerfReport, checkTargets, detectRegressions, extractValues, main, MEASUREMENT_KIND, parsePerfArgs, percentile,
  PERF_REPORT_SCHEMA, renderPerfMarkdown, stats, UI_REPORT_SCHEMA,
} from "./perf.mjs";

const lab = (values = {}) => ({ basis: "lab: automated local Chromium on synthetic data, production build on loopback", ttfb_ms: 10, dom_content_loaded_ms: 200, load_ms: 300, lcp_ms: 400, cls: 0.01, inp_proxy_ms: null, ...values });
const capture = (route, state, width, performance, extra = {}) => ({ kind: "capture", route, state, width, data_kind: "synthetic", scenario: null, status: "captured", performance, ...extra });
const flow = (name, width, command, inp, extra = {}) => ({ kind: "flow", flow: name, width, data_kind: "synthetic", extras: { command_wait_ms: command, inp_proxy_ms: inp }, ...extra });
const run = (id, captures, flows = []) => ({ id, values: { captures, flows }, conditions: { run_id: id, os: "win32", arch: "x64", node: "22.18.0", commit: "abc1234", dirty: false, suite: "capture", fixed: null, finished_at: null, host_timezone: null } });
const fixed = { now: new Date("2026-12-15T00:00:00Z"), aggregator: { os: "win32", os_release: "10.0", arch: "x64", node: "22.18.0" } };

test("nearest-rank p50 / p95 / max", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.deepEqual(stats(hundred), { n: 100, p50: 50, p95: 95, max: 100 });
  // Order of the input does not matter; null and non-finite values are not samples.
  assert.deepEqual(stats([30, null, 10, Number.NaN, 20, undefined]), { n: 3, p50: 20, p95: 30, max: 30 });
  assert.deepEqual(stats([null]), { n: 0, p50: null, p95: null, max: null });
});

test("data-volume buckets: empty, normal, many (120/day and 91-day), semi-synthetic; other states are left out", () => {
  assert.deepEqual(bucketOf({ state: "empty" }), { bucket: "empty", variant: null });
  assert.deepEqual(bucketOf({ state: "normal", data_kind: "synthetic" }), { bucket: "normal", variant: null });
  assert.deepEqual(bucketOf({ state: "normal", data_kind: "mixed" }), { bucket: "normal", variant: null });
  assert.deepEqual(bucketOf({ state: "many", scenario: "SC-DENSE-DAY" }), { bucket: "many", variant: "120-per-day" });
  assert.deepEqual(bucketOf({ state: "many", scenario: "SC-MONTHS-LEARNING" }), { bucket: "many", variant: "91-day" });
  assert.deepEqual(bucketOf({ state: "semi-synthetic", scenario: "SC-ATUS-DAYS" }), { bucket: "semi-synthetic", variant: null });
  for (const state of ["loading", "error", "text-200", "text-200-setting"]) assert.equal(bucketOf({ state }), null);

  const result = aggregate([run("r1", [
    capture("home", "empty", 360, lab({ lcp_ms: 300 })),
    capture("home", "normal", 360, lab({ lcp_ms: 500 })),
    capture("home", "many", 360, lab({ lcp_ms: 900 }), { scenario: "SC-DENSE-DAY" }),
    capture("time", "many", 1440, null, { scenario: "SC-MONTHS-LEARNING" }),
    capture("home", "semi-synthetic", 360, null, { data_kind: "semi-synthetic" }),
    capture("home", "loading", 360, lab({ lcp_ms: 6000 })),
  ])]);
  assert.deepEqual(result.buckets.map(row => [row.bucket, row.variant, row.captures, row.measured, row.unmeasured]), [
    ["empty", null, 1, 1, 0], ["normal", null, 1, 1, 0], ["many", "120-per-day", 1, 1, 0], ["many", "91-day", 1, 0, 1], ["semi-synthetic", null, 1, 0, 1],
  ]);
  assert.equal(result.excluded.not_a_volume_state, 1);
  assert.deepEqual(result.captures.map(group => group.key), ["empty|-|home|360", "normal|-|home|360", "many|120-per-day|home|360"]);
});

test("multi-run statistics pool every sample per bucket and route/viewport", () => {
  const runs = [1, 2, 3, 4].map(index => run(`r${index}`, [capture("home", "normal", 360, lab({ lcp_ms: index * 100, cls: index / 100 })), capture("home", "normal", 1440, lab({ lcp_ms: 1000 }))], [flow("F-NEW-ACTIVITY", 360, index * 10, index * 8)]));
  const result = aggregate(runs);
  const narrow = result.captures.find(group => group.key === "normal|-|home|360");
  assert.equal(narrow.runs, 4);
  assert.deepEqual(narrow.metrics.lcp_ms, { n: 4, p50: 200, p95: 400, max: 400 });
  assert.deepEqual(narrow.metrics.cls, { n: 4, p50: 0.02, p95: 0.04, max: 0.04 });
  assert.deepEqual(narrow.metrics.inp_proxy_ms, { n: 0, p50: null, p95: null, max: null });
  const normal = result.buckets.find(row => row.bucket === "normal");
  assert.equal(normal.metrics.lcp_ms.n, 8);
  assert.equal(normal.metrics.lcp_ms.max, 1000);
  assert.deepEqual(result.flows.map(group => [group.key, group.metrics.command_ms, group.metrics.inp_proxy_ms.p95]), [["F-NEW-ACTIVITY|360", { n: 4, p50: 20, p95: 40, max: 40 }, 32]]);
});

test("targets are checked on each group's p95: LCP <= 2500 ms, CLS <= 0.1", () => {
  const { captures } = aggregate([run("r1", [
    capture("home", "normal", 360, lab({ lcp_ms: 2500, cls: 0.1 })),
    capture("food", "normal", 360, lab({ lcp_ms: 2501, cls: 0.112 })),
    capture("time", "normal", 360, lab({ lcp_ms: null, cls: null })),
  ])]);
  const results = checkTargets(captures);
  const status = (route, metric) => results.find(result => result.route === route && result.metric === metric).status;
  assert.equal(status("home", "lcp_ms"), "met");
  assert.equal(status("home", "cls"), "met");
  assert.equal(status("food", "lcp_ms"), "missed");
  assert.equal(status("food", "cls"), "missed");
  assert.equal(status("time", "lcp_ms"), "no_samples");
});

test("regressions: beyond both the relative tolerance and the absolute floor, classified by what they point at", () => {
  const base = aggregate([run("b", [capture("home", "normal", 360, lab({ ttfb_ms: 10, lcp_ms: 400, cls: 0.02, dom_content_loaded_ms: 200 }))], [flow("F-NEW-ACTIVITY", 360, 40, 60)])]);
  const now = aggregate([run("c", [
    capture("home", "normal", 360, lab({ ttfb_ms: 80, lcp_ms: 460, cls: 0.09, dom_content_loaded_ms: 80 })),
    capture("food", "normal", 360, lab()),
  ], [flow("F-NEW-ACTIVITY", 360, 400, 70)])]);
  const captures = detectRegressions(now.captures, base.captures);
  const found = captures.regressions.map(entry => `${entry.metric}:${entry.statistic}:${entry.kind}`).sort();
  // ttfb +70 ms (> 50, > 20%): API latency. lcp +60 ms is under the 100 ms floor. cls +0.07 (> 0.05): layout shift.
  assert.deepEqual(found, ["cls:p50:layout_shift", "cls:p95:layout_shift", "ttfb_ms:p50:api_latency", "ttfb_ms:p95:api_latency"]);
  assert.deepEqual(captures.improvements.map(entry => `${entry.metric}:${entry.statistic}`).sort(), ["dom_content_loaded_ms:p50", "dom_content_loaded_ms:p95"]);
  assert.deepEqual(captures.new_groups, ["normal|-|food|360"]);
  assert.deepEqual(captures.not_measured, []);
  const flows = detectRegressions(now.flows, base.flows);
  assert.deepEqual(flows.regressions.map(entry => `${entry.metric}:${entry.statistic}:${entry.kind}`).sort(), ["command_ms:p50:api_latency", "command_ms:p95:api_latency"]);

  // A looser tolerance absorbs the same change; a target met before and missed now is its own regression.
  assert.deepEqual(detectRegressions(now.captures, base.captures, { relative: 10, absolute: { cls: 1 } }).regressions, []);
  const shifted = aggregate([run("c", [capture("home", "normal", 360, lab({ ttfb_ms: 10, lcp_ms: 400, cls: 0.12, dom_content_loaded_ms: 200 }))])]);
  const kinds = detectRegressions(shifted.captures, aggregate([run("b", [capture("home", "normal", 360, lab({ ttfb_ms: 10, lcp_ms: 400, cls: 0.09, dom_content_loaded_ms: 200 }))])]).captures, { relative: 0.2, absolute: { cls: 0.05 } }).regressions.map(entry => entry.kind);
  assert.deepEqual(kinds, ["target_newly_missed"]);
});

test("lab and field are kept apart: the report is lab_synthetic, has no field metric and pools no non-lab value", () => {
  const runs = [run("r1", [
    capture("home", "normal", 360, lab({ lcp_ms: 400, inp_proxy_ms: 40 })),
    capture("home", "normal", 360, { basis: "field: real users", lcp_ms: 9999, cls: 0.9, inp_proxy_ms: 900 }),
  ], [flow("F-NEW-ACTIVITY", 360, 40, 64)])];
  const report = buildPerfReport(runs, fixed);
  assert.equal(report.schema, PERF_REPORT_SCHEMA);
  assert.equal(report.measurement_kind, MEASUREMENT_KIND);
  assert.equal(report.measurement_kind, "lab_synthetic");
  assert.equal(report.field_metrics, null);
  assert.match(report.note, /not real-user field metrics/);
  assert.match(report.note, /not INP/);
  assert.equal(report.excluded.not_lab, 1);
  assert.deepEqual(report.captures[0].metrics.lcp_ms, { n: 1, p50: 400, p95: 400, max: 400 });
  // No key anywhere claims field INP: the interaction value is only ever the lab proxy.
  const keys = new Set();
  JSON.stringify(report, (key, value) => { keys.add(key); return value; });
  assert.ok(keys.has("inp_proxy_ms"));
  for (const claimed of ["inp", "inp_ms", "field_inp", "field_inp_ms"]) assert.ok(!keys.has(claimed), claimed);
  const markdown = renderPerfMarkdown(report);
  assert.match(markdown, /lab_synthetic/);
  assert.match(markdown, /INP 代理 ms（ラボ）/);
  assert.match(markdown, /実利用の値（フィールドの値）ではない/);
});

test("reads ui-report.json and results.json alike", () => {
  const values = [capture("home", "normal", 360, lab()), { ...capture("home", "normal", 390, lab()), status: "failed" }, flow("F-NEW-ACTIVITY", 360, 40, 64)];
  const fromReport = extractValues({ schema: UI_REPORT_SCHEMA, captures: [values[0]], flows: [values[2]], unevaluated_captures: [{ route: "home", state: "normal", width: 390, status: "failed", reason: null }] });
  assert.deepEqual(fromReport.unevaluated, [{ route: "home", state: "normal", width: 390, status: "failed", reason: null }]);
  const fromResults = extractValues({ schema: "lifepilot.eval.ui-results/v1", tests: [{ measurements: values.map((value, index) => ({ name: `m${index}`, value })) }, { measurements: [{ name: "x", value: { unparsable: true } }] }] });
  assert.deepEqual(fromResults, fromReport);
  assert.throws(() => extractValues({ schema: "something/else" }), /not a capture run/);
});

test("command line: writes perf-report.json and perf-report.md with the run's conditions into a new directory", () => {
  const root = mkdtempSync(join(tmpdir(), "lp2-perf-"));
  try {
    const write = (id, lcp, ttfb) => {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, "run.json"), JSON.stringify({ run_id: id, environment: { os: "win32", arch: "x64", node: "22.18.0" }, git: { commit: "abc1234", dirty: false }, options: { suite: "capture" }, finished_at: "2026-12-15T00:00:00.000Z" }));
      writeFileSync(join(root, id, "ui-report.json"), JSON.stringify({ schema: UI_REPORT_SCHEMA, captures: [capture("home", "normal", 360, lab({ lcp_ms: lcp, ttfb_ms: ttfb }))], flows: [] }));
    };
    write("base", 400, 10); write("now", 400, 300);
    assert.deepEqual(parsePerfArgs(["now", "--baseline", "base", "--tolerance", "0.5", "--tolerance-abs", "ttfb_ms=20"]).tolerance, { relative: 0.5, absolute: { ttfb_ms: 20 } });
    assert.throws(() => parsePerfArgs([]), /at least one/);
    assert.throws(() => parsePerfArgs(["now", "--tolerance-abs", "inp=1"]), /metric=value/);
    const lines = [];
    const out = join(root, "out");
    assert.equal(main(["now", "--baseline", "base", "--out", out, "--fail-on-regression"], { runsRoot: root, now: fixed.now, log: line => lines.push(line) }), 1);
    const report = JSON.parse(readFileSync(join(out, "perf-report.json"), "utf8"));
    assert.equal(report.measurement_kind, "lab_synthetic");
    assert.deepEqual(report.conditions.runs.map(item => [item.run_id, item.os, item.node, item.commit]), [["now", "win32", "22.18.0", "abc1234"]]);
    assert.equal(report.regressions, 2);
    const markdown = readFileSync(join(out, "perf-report.md"), "utf8");
    assert.match(markdown, /## 測定の条件/);
    assert.match(markdown, /\| now \| win32 \| x64 \| 22\.18\.0 \| abc1234 \| capture \|/);
    assert.match(markdown, /api_latency/);
    // The source runs are never written to, and an existing report is not overwritten.
    assert.ok(!existsSync(join(root, "now", "perf-report.json")));
    assert.equal(main(["now", "--out", out], { runsRoot: root, now: fixed.now, log: () => {} }), 2);
    // An earlier perf-report.json serves as the baseline as it is.
    const second = join(root, "out2");
    assert.equal(main(["now", "--baseline", join(out, "perf-report.json"), "--out", second], { runsRoot: root, now: fixed.now, log: () => {} }), 0);
    assert.equal(JSON.parse(readFileSync(join(second, "perf-report.json"), "utf8")).regressions, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- #231 close-out: B11-2 (no skip as pass), B11-3 (blocking, DOM, API reads, flows by volume), B11-4, B11-5 ----------

test("failed, unevaluated and incomplete samples are counted, and a baseline group or metric without a sample is not a pass", () => {
  const runs = [{ ...run("r1", [capture("home", "normal", 360, lab())], [flow("F-NEW-ACTIVITY", 360, 40, 64), { ...flow("F-PLAN-TO-ACTUAL", 360, null, null), completed: false, failure: "button not found" }, { kind: "flow", flow: "F-PLAN-TO-ACTUAL", width: 1440, data_volume: "many", status: "unevaluated", reason: "SC-DENSE-DAY not seeded" }]),
    values: { captures: [capture("home", "normal", 360, lab())], flows: [flow("F-NEW-ACTIVITY", 360, 40, 64), { ...flow("F-PLAN-TO-ACTUAL", 360, null, null), completed: false, failure: "button not found" }, { kind: "flow", flow: "F-PLAN-TO-ACTUAL", width: 1440, data_volume: "many", status: "unevaluated", reason: "SC-DENSE-DAY not seeded" }], unevaluated: [{ route: "food", state: "normal", width: 360, status: "failed", reason: "main never shown" }] } }];
  const result = aggregate(runs);
  assert.deepEqual([result.unevaluated.captures, result.unevaluated.flows_incomplete, result.unevaluated.flows_unevaluated, result.unevaluated.total], [1, 1, 1, 3]);
  assert.deepEqual(result.unevaluated.examples.map(item => `${item.kind}:${item.route ?? item.flow}:${item.status}`), ["capture:food:failed", "flow:F-PLAN-TO-ACTUAL:incomplete", "flow:F-PLAN-TO-ACTUAL:unevaluated"]);
  // An empty current run against a populated baseline: no regression, but every baseline group is unmeasured.
  const base = aggregate([run("b", [capture("home", "normal", 360, lab()), capture("food", "normal", 360, lab())], [flow("F-NEW-ACTIVITY", 360, 40, 64)])]);
  const empty = buildPerfReport([run("c", [])], { ...fixed, baseline: base });
  assert.equal(empty.regressions, 0);
  assert.equal(empty.unevaluated.baseline_groups_not_measured, 3);
  assert.equal(empty.unevaluated.total, 3);
  assert.match(renderPerfMarkdown(empty), /退行なしとは判定しない/);
  // A metric the baseline measured and the current run did not.
  const noLcp = aggregate([run("c", [capture("home", "normal", 360, lab({ lcp_ms: null }))])]);
  assert.deepEqual(detectRegressions(noLcp.captures, base.captures).unmeasured_metrics, ["normal|-|home|360:lcp_ms"]);
});

test("long tasks, blocking, DOM size and API reads are pooled, targeted and compared; flows are bucketed by data volume", () => {
  const heavy = lab({ long_tasks: 6, total_blocking_ms: 420, max_frame_blocking_ms: 180, dom_nodes: 3200, api_reads: 4, api_read_max_ms: 240, api_read_total_ms: 600 });
  const light = lab({ long_tasks: 0, total_blocking_ms: 0, max_frame_blocking_ms: 0, dom_nodes: 900, api_reads: 4, api_read_max_ms: 30, api_read_total_ms: 80 });
  const before = aggregate([run("b", [capture("home", "many", 360, light, { scenario: "SC-DENSE-DAY" })])]);
  const after = aggregate([run("c", [capture("home", "many", 360, heavy, { scenario: "SC-DENSE-DAY" })])]);
  const kinds = new Set(detectRegressions(after.captures, before.captures).regressions.map(entry => `${entry.metric}:${entry.kind}`));
  for (const expected of ["long_tasks:main_thread", "total_blocking_ms:main_thread", "max_frame_blocking_ms:main_thread", "dom_nodes:dom_size", "api_read_max_ms:api_latency", "api_read_total_ms:api_latency"]) assert.ok(kinds.has(expected), expected);
  const targets = checkTargets(after.captures);
  assert.equal(targets.find(result => result.metric === "dom_nodes").status, "missed");
  assert.equal(targets.find(result => result.metric === "total_blocking_ms").status, "missed");
  // Flows on the dense day are their own group (bucket many); the normal key stays flow|width (earlier reports).
  assert.equal(flowBucketOf({ data_volume: "many" }), "many");
  assert.equal(flowBucketOf({}), "normal");
  const flows = aggregate([run("r", [], [flow("F-PLAN-TO-ACTUAL", 360, 40, 64), { ...flow("F-PLAN-TO-ACTUAL", 360, 400, 300), data_volume: "many", data_variant: "120-per-day" }])]).flows;
  assert.deepEqual(flows.map(group => [group.key, group.bucket]), [["F-PLAN-TO-ACTUAL|360", "normal"], ["F-PLAN-TO-ACTUAL|360|many", "many"]]);
  assert.match(renderPerfMarkdown(buildPerfReport([run("r", [], [{ ...flow("F-PLAN-TO-ACTUAL", 360, 400, 300), data_volume: "many", data_variant: "120-per-day" }])], fixed)), /\| F-PLAN-TO-ACTUAL \| many（120-per-day） \| 360 \|/);
});

test("runs of different environments or commits, and a baseline of another environment, are refused or flagged", () => {
  const conditions = (id, over = {}) => ({ run_id: id, os: "win32", arch: "x64", node: "22.18.0", commit: "abc1234", dirty: false, ...over });
  assert.equal(environmentCheck([conditions("a"), conditions("b")]).same_environment, true);
  const mixed = environmentCheck([conditions("a"), conditions("b", { os: "linux", node: "22.19.0" }), conditions("c", { commit: "def5678", dirty: true })]);
  assert.deepEqual(mixed.mixed.map(item => item.field), ["os", "node"]);
  assert.deepEqual(mixed.commits, ["abc1234", "def5678"]);
  assert.deepEqual(mixed.dirty, ["c"]);
  assert.equal(mixed.same_environment, false);
  assert.deepEqual(environmentCheck([conditions("a", { os: null })]).unknown, ["a"]);
  assert.deepEqual(environmentCheck([conditions("a")], [conditions("base", { os: "linux" })]).baseline_mismatch.map(item => item.field), ["os"]);
  const report = buildPerfReport([{ ...run("a", [capture("home", "normal", 360, lab())]), conditions: conditions("a") }, { ...run("b", [capture("home", "normal", 360, lab())]), conditions: conditions("b", { node: "24.0.0" }) }], fixed);
  assert.match(renderPerfMarkdown(report), /\*\*環境の違う run を混ぜている\*\*/);
});

test("command line: a baseline comparison exits 1 on a regression or an unmeasured sample by default; mixed runs are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "lp2-perf-exit-"));
  try {
    const write = (id, captures, environment = { os: "win32", arch: "x64", node: "22.18.0" }, commit = "abc1234") => {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, "run.json"), JSON.stringify({ run_id: id, environment, git: { commit, dirty: false }, options: { suite: "capture" } }));
      writeFileSync(join(root, id, "ui-report.json"), JSON.stringify({ schema: UI_REPORT_SCHEMA, captures, flows: [], unevaluated_captures: [] }));
    };
    write("base", [capture("home", "normal", 360, lab()), capture("food", "normal", 360, lab())]);
    write("same", [capture("home", "normal", 360, lab()), capture("food", "normal", 360, lab())]);
    write("slow", [capture("home", "normal", 360, lab({ lcp_ms: 2000 })), capture("food", "normal", 360, lab())]);
    write("partial", [capture("home", "normal", 360, lab())]);
    write("linux", [capture("home", "normal", 360, lab()), capture("food", "normal", 360, lab())], { os: "linux", arch: "x64", node: "22.18.0" });
    write("other-commit", [capture("home", "normal", 360, lab())], undefined, "fff0000");
    const quiet = { runsRoot: root, now: fixed.now, log: () => {} };
    let n = 0;
    const out = () => join(root, `out-${n++}`);
    assert.equal(main(["same", "--baseline", "base", "--out", out()], quiet), 0);
    // B11-4: no flag needed for a regression to fail a baseline comparison; --report-only opts out.
    assert.equal(main(["slow", "--baseline", "base", "--out", out()], quiet), 1);
    assert.equal(main(["slow", "--baseline", "base", "--out", out(), "--report-only"], quiet), 0);
    // B11-2: a screen of the baseline that was not measured is not a pass.
    assert.equal(main(["partial", "--baseline", "base", "--out", out()], quiet), 1);
    // B11-5: pooling another environment or commit, or comparing with another environment's baseline, is refused.
    assert.equal(main(["same", "linux", "--out", out()], quiet), 2);
    assert.equal(main(["same", "other-commit", "--out", out()], quiet), 2);
    assert.equal(main(["same", "linux", "--out", out(), "--allow-mixed-runs"], quiet), 0);
    assert.equal(main(["linux", "--baseline", "base", "--out", out()], quiet), 2);
    assert.equal(main(["linux", "--baseline", "base", "--out", out(), "--allow-other-baseline-environment"], quiet), 0);
    assert.throws(() => parsePerfArgs(["same", "--report-only", "--fail-on-regression"]), /exclude/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
