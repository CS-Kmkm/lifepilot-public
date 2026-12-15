// Performance aggregation and regression detection (#231 B11). Reads the capture suite's runs (`pnpm eval:ui --suite
// capture`: ui-report.json or results.json, with the run's run.json beside them), pools their lab values per data-volume
// bucket and route/viewport, checks the targets and compares with a baseline. Writes perf-report.json
// (lifepilot.eval.perf-report/v1) and perf-report.md. Node 22 ESM, no dependencies.
//
// Every value here is a lab measurement: automated local Chromium on synthetic or semi-synthetic data. inp_proxy_ms is
// the longest Event Timing entry of an automated run, never field INP; the report says so and has no field metric.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PERF_REPORT_SCHEMA = "lifepilot.eval.perf-report/v1";
export const UI_REPORT_SCHEMA = "lifepilot.eval.ui-report/v1";
export const UI_RESULTS_SCHEMA = "lifepilot.eval.ui-results/v1";
export const MEASUREMENT_KIND = "lab_synthetic";

/** Page-load metrics of a capture, and the metrics of an operation flow. */
export const CAPTURE_METRICS = Object.freeze(["ttfb_ms", "dom_content_loaded_ms", "load_ms", "lcp_ms", "cls", "inp_proxy_ms"]);
export const FLOW_METRICS = Object.freeze(["command_ms", "inp_proxy_ms"]);
/** Data-volume buckets in report order. many has two variants: 120 records in one day, and a 91-day range. */
export const BUCKETS = Object.freeze(["empty", "normal", "many", "semi-synthetic"]);
export const MANY_VARIANTS = Object.freeze({ "SC-DENSE-DAY": "120-per-day", "SC-MONTHS-LEARNING": "91-day" });

/** Targets (Core Web Vitals "good" thresholds), checked on each group's p95 of lab values. */
export const TARGETS = Object.freeze({ lcp_ms: 2500, cls: 0.1 });
export const TARGET_STATISTIC = "p95";

/**
 * Regression tolerance: a statistic regresses when it exceeds the baseline by more than `relative` (share of the
 * baseline) AND by more than the metric's absolute floor, so run-to-run noise on small values is not flagged.
 */
export const DEFAULT_TOLERANCE = Object.freeze({
  relative: 0.2,
  absolute: Object.freeze({ ttfb_ms: 50, dom_content_loaded_ms: 100, load_ms: 100, lcp_ms: 100, cls: 0.05, inp_proxy_ms: 50, command_ms: 50 }),
});
/** What a regression of each metric points at. */
export const REGRESSION_KINDS = Object.freeze({
  ttfb_ms: "api_latency", command_ms: "api_latency",
  cls: "layout_shift",
  dom_content_loaded_ms: "rendering", load_ms: "rendering", lcp_ms: "rendering",
  inp_proxy_ms: "interaction",
});
const COMPARED = ["p50", "p95"];

export const LAB_NOTE = "Lab values from automated local Chromium (production build on loopback, synthetic or semi-synthetic data). They are not real-user field metrics; inp_proxy_ms is the longest Event Timing entry (>= 16 ms) of an automated run, a lab proxy and not INP.";

/** Nearest-rank percentile of numbers sorted ascending: the smallest value with at least q of the samples at or below it. */
export function percentile(sorted, q) {
  if (!sorted.length) return null;
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

/** p50 / p95 / max (nearest rank) and the sample count; null statistics without samples. */
export function stats(values) {
  const sorted = values.filter(value => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted.length ? sorted[sorted.length - 1] : null };
}

/**
 * The data-volume bucket of a capture, or null for states that are not a data volume (loading, error, text-200, ...):
 * those inject delays or restyle the page, so their timings are not comparable.
 */
export function bucketOf(capture) {
  const state = capture?.state;
  if (state === "empty") return { bucket: "empty", variant: null };
  if (state === "many") return { bucket: "many", variant: MANY_VARIANTS[capture.scenario] ?? null };
  if (state === "semi-synthetic") return { bucket: "semi-synthetic", variant: null };
  if (state === "normal") return capture.data_kind === "semi-synthetic" ? { bucket: "semi-synthetic", variant: null } : { bucket: "normal", variant: null };
  return null;
}

/** A measurement recorded as lab (the capture's `performance.basis` starts with "lab"); anything else is not pooled. */
export const isLab = performance => typeof performance?.basis !== "string" || /^lab\b/i.test(performance.basis);

/**
 * The capture and flow values of one run file: ui-report.json (captures, flows) or results.json / summarizePlaywright()
 * output (tests[].measurements[].value). Failed or unevaluated captures are left out.
 */
export function extractValues(doc) {
  if (doc?.schema === UI_REPORT_SCHEMA || (Array.isArray(doc?.captures) && !Array.isArray(doc?.tests))) {
    return { captures: (doc.captures ?? []).filter(capture => (capture.status ?? "captured") === "captured"), flows: doc.flows ?? [] };
  }
  if (Array.isArray(doc?.tests)) {
    const values = doc.tests.flatMap(test => (test.measurements ?? []).map(entry => entry.value).filter(value => value && typeof value === "object"));
    return { captures: values.filter(value => value.kind === "capture" && value.status === "captured"), flows: values.filter(value => value.kind === "flow") };
  }
  throw new Error(`not a capture run (expected ${UI_REPORT_SCHEMA} or ${UI_RESULTS_SCHEMA})`);
}

const flowMetric = (flow, metric) => {
  if (metric === "command_ms") return flow.extras?.command_wait_ms ?? flow.command_wait_ms ?? null;
  return flow.extras?.inp_proxy_ms ?? flow.inp_proxy_ms ?? null;
};
const groupKey = parts => parts.map(part => part ?? "-").join("|");
const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const bucketRank = bucket => { const index = BUCKETS.indexOf(bucket); return index < 0 ? BUCKETS.length : index; };

/**
 * Pools runs ({ id, values: extractValues() output }) into groups: captures per bucket/variant/route/width, flows per
 * flow/width (on the seeded server, so in the normal bucket). Statistics are over every sample of every run.
 */
export function aggregate(runs) {
  const captureGroups = new Map(), flowGroups = new Map(), bucketTotals = new Map();
  const excluded = { not_a_volume_state: 0, not_lab: 0 };
  const totalFor = (bucket, variant) => {
    const key = groupKey([bucket, variant]);
    if (!bucketTotals.has(key)) bucketTotals.set(key, { bucket, variant, captures: 0, measured: 0, unmeasured: 0, runs: new Set(), samples: Object.fromEntries(CAPTURE_METRICS.map(metric => [metric, []])) });
    return bucketTotals.get(key);
  };
  for (const run of runs) {
    for (const capture of run.values.captures) {
      const place = bucketOf(capture);
      if (!place) { excluded.not_a_volume_state++; continue; }
      const total = totalFor(place.bucket, place.variant);
      const performance = capture.performance ?? null;
      if (performance && !isLab(performance)) { excluded.not_lab++; continue; }
      total.captures++;
      if (!performance) { total.unmeasured++; continue; }
      total.measured++; total.runs.add(run.id);
      const key = groupKey([place.bucket, place.variant, capture.route, capture.width]);
      if (!captureGroups.has(key)) captureGroups.set(key, { bucket: place.bucket, variant: place.variant, route: capture.route, width: capture.width ?? null, data_kinds: new Set(), runs: new Set(), samples: Object.fromEntries(CAPTURE_METRICS.map(metric => [metric, []])) });
      const group = captureGroups.get(key);
      group.runs.add(run.id);
      if (capture.data_kind) group.data_kinds.add(capture.data_kind);
      for (const metric of CAPTURE_METRICS) { group.samples[metric].push(performance[metric]); total.samples[metric].push(performance[metric]); }
    }
    for (const flow of run.values.flows) {
      if (flow.completed === false) continue;
      const key = groupKey([flow.flow, flow.width]);
      if (!flowGroups.has(key)) flowGroups.set(key, { bucket: "normal", flow: flow.flow, width: flow.width ?? null, input: flow.input ?? "mouse", runs: new Set(), samples: Object.fromEntries(FLOW_METRICS.map(metric => [metric, []])) });
      const group = flowGroups.get(key);
      group.runs.add(run.id);
      for (const metric of FLOW_METRICS) group.samples[metric].push(flowMetric(flow, metric));
    }
  }
  const summarize = (group, metrics) => Object.fromEntries(metrics.map(metric => [metric, stats(group.samples[metric])]));
  const captures = [...captureGroups.entries()].sort(([a, x], [b, y]) => bucketRank(x.bucket) - bucketRank(y.bucket) || compareKeys(a, b))
    .map(([key, group]) => ({ key, bucket: group.bucket, variant: group.variant, route: group.route, width: group.width, data_kinds: [...group.data_kinds].sort(), runs: group.runs.size, metrics: summarize(group, CAPTURE_METRICS) }));
  const flows = [...flowGroups.entries()].sort(([a], [b]) => compareKeys(a, b))
    .map(([key, group]) => ({ key, bucket: group.bucket, flow: group.flow, width: group.width, input: group.input, runs: group.runs.size, metrics: summarize(group, FLOW_METRICS) }));
  const buckets = BUCKETS.flatMap(bucket => {
    const totals = [...bucketTotals.values()].filter(total => total.bucket === bucket).sort((a, b) => compareKeys(a.variant ?? "", b.variant ?? ""));
    if (!totals.length) return [{ bucket, variant: null, captures: 0, measured: 0, unmeasured: 0, runs: 0, metrics: Object.fromEntries(CAPTURE_METRICS.map(metric => [metric, stats([])])) }];
    return totals.map(total => ({ bucket, variant: total.variant, captures: total.captures, measured: total.measured, unmeasured: total.unmeasured, runs: total.runs.size, metrics: summarize(total, CAPTURE_METRICS) }));
  });
  return { buckets, captures, flows, excluded };
}

/** Each capture group's targets on its p95: met, missed or no_samples. */
export function checkTargets(groups, targets = TARGETS, statistic = TARGET_STATISTIC) {
  return groups.flatMap(group => Object.entries(targets).map(([metric, limit]) => {
    const actual = group.metrics[metric]?.[statistic] ?? null;
    return { key: group.key, bucket: group.bucket, variant: group.variant ?? null, route: group.route, width: group.width, metric, statistic, limit, actual,
      status: actual === null ? "no_samples" : actual <= limit ? "met" : "missed" };
  }));
}

/**
 * Compares current groups with baseline groups of the same key. A regression: p50 or p95 above the baseline by more than
 * the relative tolerance and the metric's absolute floor; or a target met in the baseline and missed now.
 */
export function detectRegressions(current, baseline, tolerance = DEFAULT_TOLERANCE) {
  const relative = tolerance.relative ?? DEFAULT_TOLERANCE.relative;
  const absolute = { ...DEFAULT_TOLERANCE.absolute, ...(tolerance.absolute ?? {}) };
  const before = new Map(baseline.map(group => [group.key, group]));
  const regressions = [], improvements = [];
  for (const group of current) {
    const base = before.get(group.key);
    if (!base) continue;
    for (const [metric, now] of Object.entries(group.metrics)) {
      const then = base.metrics?.[metric];
      if (!then) continue;
      for (const statistic of COMPARED) {
        const a = then[statistic], b = now[statistic];
        if (typeof a !== "number" || typeof b !== "number") continue;
        const delta = b - a, floor = absolute[metric] ?? 0;
        const entry = { key: group.key, bucket: group.bucket, variant: group.variant ?? null, route: group.route ?? null, flow: group.flow ?? null, width: group.width, metric, statistic,
          baseline: a, current: b, delta: round(delta), ratio: a > 0 ? round(b / a) : null, kind: REGRESSION_KINDS[metric] ?? "other" };
        if (delta > floor && delta > a * relative) regressions.push(entry);
        else if (-delta > floor && -delta > a * relative) improvements.push(entry);
      }
    }
    for (const [metric, limit] of Object.entries(TARGETS)) {
      const a = base.metrics?.[metric]?.[TARGET_STATISTIC], b = group.metrics[metric]?.[TARGET_STATISTIC];
      if (typeof a === "number" && typeof b === "number" && a <= limit && b > limit)
        regressions.push({ key: group.key, bucket: group.bucket, variant: group.variant ?? null, route: group.route ?? null, flow: group.flow ?? null, width: group.width, metric, statistic: TARGET_STATISTIC,
          baseline: a, current: b, delta: round(b - a), ratio: a > 0 ? round(b / a) : null, kind: "target_newly_missed", limit });
    }
  }
  const keys = new Set(current.map(group => group.key));
  return { regressions, improvements, not_measured: baseline.filter(group => !keys.has(group.key)).map(group => group.key), new_groups: current.filter(group => !before.has(group.key)).map(group => group.key) };
}
const round = value => Math.round(value * 1000) / 1000;

/** The run's conditions from its run.json (environment, commit), when the file is there. */
export function conditionsOf(id, runRecord) {
  const environment = runRecord?.environment ?? {};
  return { run_id: runRecord?.run_id ?? id, os: environment.os ?? null, arch: environment.arch ?? null, node: environment.node ?? null, host_timezone: environment.host_timezone ?? null,
    commit: runRecord?.git?.commit ?? null, dirty: runRecord?.git?.dirty ?? null, suite: runRecord?.options?.suite ?? null, fixed: runRecord?.fixed ?? null, finished_at: runRecord?.finished_at ?? null };
}

/**
 * The report: lab measurements only (measurement_kind lab_synthetic, field_metrics null). baseline: an aggregate() of
 * the baseline runs or the groups of an earlier perf-report.json; null skips the comparison.
 */
export function buildPerfReport(runs, { baseline = null, baselineSources = [], tolerance = DEFAULT_TOLERANCE, now = new Date(), aggregator = currentEnvironment() } = {}) {
  const current = aggregate(runs);
  const comparison = baseline ? {
    sources: baselineSources,
    tolerance: { relative: tolerance.relative ?? DEFAULT_TOLERANCE.relative, absolute: { ...DEFAULT_TOLERANCE.absolute, ...(tolerance.absolute ?? {}) } },
    captures: detectRegressions(current.captures, baseline.captures ?? [], tolerance),
    flows: detectRegressions(current.flows, baseline.flows ?? [], tolerance),
  } : null;
  const targets = checkTargets(current.captures);
  return {
    schema: PERF_REPORT_SCHEMA, generated_at: now.toISOString(),
    measurement_kind: MEASUREMENT_KIND, field_metrics: null, note: LAB_NOTE,
    conditions: { runs: runs.map(run => run.conditions ?? conditionsOf(run.id, null)), aggregator, percentile_method: "nearest-rank over every sample of every run" },
    targets: { limits: TARGETS, statistic: TARGET_STATISTIC, results: targets, missed: targets.filter(result => result.status === "missed").length },
    buckets: current.buckets, captures: current.captures, flows: current.flows, excluded: current.excluded,
    comparison,
    regressions: comparison ? comparison.captures.regressions.length + comparison.flows.regressions.length : null,
  };
}

export const currentEnvironment = () => ({ os: platform(), os_release: release(), arch: arch(), node: process.versions.node });

const fmt = value => (value === null || value === undefined ? "—" : typeof value === "number" ? String(value) : String(value));
const triple = summary => (summary && summary.n ? `${fmt(summary.p50)} / ${fmt(summary.p95)} / ${fmt(summary.max)}` : "—");
const bucketLabel = row => (row.variant ? `${row.bucket}（${row.variant}）` : row.bucket);
const table = (head, rows) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map(row => `| ${row.join(" | ")} |`)].join("\n");

/** perf-report.md: conditions first, then the buckets, targets, regressions and the groups. */
export function renderPerfMarkdown(report) {
  const out = [];
  out.push("# 性能の集計（ラボ値）", "");
  out.push(`- schema: \`${report.schema}\`、作成: ${report.generated_at}`);
  out.push(`- 測定の種類: \`${report.measurement_kind}\`。自動実行のラボ値で、実利用の値（フィールドの値）ではない。INP の代理値（\`inp_proxy_ms\`）は自動実行の中で最も長い Event Timing で、INP ではない。`);
  out.push(`- 百分位: ${report.conditions.percentile_method}。目標は各グループの ${report.targets.statistic} で判定（LCP ≤ ${report.targets.limits.lcp_ms} ms、CLS ≤ ${report.targets.limits.cls}）。`, "");
  out.push("## 測定の条件", "");
  out.push(table(["run", "OS", "arch", "Node", "commit", "suite", "終了"], report.conditions.runs.map(run => [fmt(run.run_id), fmt(run.os), fmt(run.arch), fmt(run.node), fmt(run.commit) + (run.dirty ? "（変更あり）" : ""), fmt(run.suite), fmt(run.finished_at)])));
  const agg = report.conditions.aggregator;
  out.push("", `集計した環境：${fmt(agg.os)} ${fmt(agg.os_release)}、${fmt(agg.arch)}、Node ${fmt(agg.node)}。除いた撮影：データ量の状態でないもの ${report.excluded.not_a_volume_state}、ラボの値でないもの ${report.excluded.not_lab}。`, "");
  out.push("## データ量ごと（p50 / p95 / max）", "");
  out.push(table(["データ量", "撮影", "測定あり", "測定なし", "run", "TTFB ms", "DCL ms", "load ms", "LCP ms", "CLS", "INP 代理 ms（ラボ）"],
    report.buckets.map(row => [bucketLabel(row), row.captures, row.measured, row.unmeasured, row.runs, ...CAPTURE_METRICS.map(metric => triple(row.metrics[metric]))])));
  const empty = report.buckets.filter(row => !row.measured);
  if (empty.length) out.push("", `測定のないデータ量：${empty.map(bucketLabel).join("、")}（撮影がないか、撮影に性能の値がない）。`);
  out.push("", "## 目標", "");
  const missed = report.targets.results.filter(result => result.status === "missed");
  out.push(missed.length ? table(["データ量", "画面", "幅", "指標", report.targets.statistic, "目標"], missed.map(result => [bucketLabel(result), result.route, fmt(result.width), result.metric, fmt(result.actual), `≤ ${result.limit}`]))
    : `未達なし（判定 ${report.targets.results.filter(result => result.status !== "no_samples").length}件）。`);
  out.push("", "## 基準との比較", "");
  if (!report.comparison) out.push("基準の run を指定していないので比べていない。");
  else {
    const tolerance = report.comparison.tolerance;
    out.push(`基準：${report.comparison.sources.join("、") || "—"}。許容：相対 ${tolerance.relative}、かつ絶対 ${Object.entries(tolerance.absolute).map(([metric, value]) => `${metric} ${value}`).join("、")} を超えた p50・p95 の増加を退行とする。`, "");
    const rows = [...report.comparison.captures.regressions, ...report.comparison.flows.regressions];
    out.push(rows.length ? table(["種類", "データ量", "画面・流れ", "幅", "指標", "統計", "基準", "今回", "差"], rows.map(row => [row.kind, bucketLabel(row), row.route ?? row.flow, fmt(row.width), row.metric, row.statistic, fmt(row.baseline), fmt(row.current), fmt(row.delta)])) : "退行なし。");
    const missing = [...report.comparison.captures.not_measured, ...report.comparison.flows.not_measured];
    if (missing.length) out.push("", `基準にあり今回測っていないグループ：${missing.length}件（${missing.slice(0, 10).join("、")}${missing.length > 10 ? "、…" : ""}）。`);
  }
  out.push("", "## 画面・幅ごと（p50 / p95 / max）", "");
  out.push(table(["データ量", "画面", "幅", "run", "n", "TTFB ms", "DCL ms", "load ms", "LCP ms", "CLS", "INP 代理 ms（ラボ）"],
    report.captures.map(group => [bucketLabel(group), group.route, fmt(group.width), group.runs, group.metrics.lcp_ms.n, ...CAPTURE_METRICS.map(metric => triple(group.metrics[metric]))])));
  out.push("", "## 操作の流れ（p50 / p95 / max）", "");
  out.push(report.flows.length ? table(["流れ", "幅", "入力", "run", "n", "Command 待ち ms", "INP 代理 ms（ラボ）"], report.flows.map(group => [group.flow, fmt(group.width), group.input, group.runs, group.metrics.command_ms.n, triple(group.metrics.command_ms), triple(group.metrics.inp_proxy_ms)])) : "流れの値なし。");
  out.push("");
  return out.join("\n");
}

// ---------- files and command line ----------

const readJson = path => JSON.parse(readFileSync(path, "utf8"));

/**
 * A source: a run id (under runsRoot), a run directory, or a file. In a directory ui-report.json is preferred over
 * results.json. Returns { id, path, doc, runRecord }.
 */
export function resolveSource(source, runsRoot) {
  let path = existsSync(source) ? resolve(source) : join(runsRoot, source);
  if (existsSync(path) && statSync(path).isDirectory()) {
    const found = ["perf-report.json", "ui-report.json", "results.json"].map(name => join(path, name)).find(candidate => existsSync(candidate));
    if (!found) throw new Error(`${source}: no ui-report.json or results.json`);
    path = found;
  }
  if (!existsSync(path)) throw new Error(`${source}: not found (a run id under ${runsRoot}, a run directory or a file)`);
  const sibling = join(dirname(path), "run.json");
  const runRecord = basename(path) !== "run.json" && existsSync(sibling) ? readJson(sibling) : null;
  return { id: runRecord?.run_id ?? basename(dirname(path)), path, doc: readJson(path), runRecord };
}

const toRun = source => ({ id: source.id, values: extractValues(source.doc), conditions: conditionsOf(source.id, source.runRecord) });

/** Baseline groups: an earlier perf-report.json as it is, or the baseline runs aggregated now. */
export function baselineFrom(sources) {
  const reports = sources.filter(source => source.doc?.schema === PERF_REPORT_SCHEMA);
  if (reports.length > 1 || (reports.length && reports.length !== sources.length)) throw new Error("a baseline perf-report.json must be the only baseline");
  if (reports.length) return { captures: reports[0].doc.captures ?? [], flows: reports[0].doc.flows ?? [] };
  return aggregate(sources.map(toRun));
}

/** argv: run sources, then --baseline <source> (repeatable), --out <dir>, --tolerance <share>, --tolerance-abs metric=value, --fail-on-regression. */
export function parsePerfArgs(argv) {
  const options = { runs: [], baseline: [], out: null, tolerance: { relative: DEFAULT_TOLERANCE.relative, absolute: {} }, failOnRegression: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => { const next = argv[++index]; if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`); return next; };
    if (arg === "--run") options.runs.push(value());
    else if (arg === "--baseline") options.baseline.push(value());
    else if (arg === "--out") options.out = value();
    else if (arg === "--tolerance") { const share = Number(value()); if (!(share >= 0)) throw new Error("--tolerance must be a share >= 0"); options.tolerance.relative = share; }
    else if (arg === "--tolerance-abs") {
      const [metric, raw] = value().split("=");
      if (!(metric in DEFAULT_TOLERANCE.absolute) || !(Number(raw) >= 0)) throw new Error(`--tolerance-abs metric=value with metric one of ${Object.keys(DEFAULT_TOLERANCE.absolute).join(", ")}`);
      options.tolerance.absolute[metric] = Number(raw);
    }
    else if (arg === "--fail-on-regression") options.failOnRegression = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else options.runs.push(arg);
  }
  if (!options.runs.length) throw new Error("name at least one capture run (run id, run directory, ui-report.json or results.json)");
  return options;
}

const stamp = now => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** Writes perf-report.json and perf-report.md into a new directory (never into a source run). Returns the exit code. */
export function main(argv = process.argv.slice(2), { runsRoot = resolve(import.meta.dirname, "../../.ai/eval-runs"), now = new Date(), log = console.log } = {}) {
  let options;
  try { options = parsePerfArgs(argv); } catch (error) { console.error(error.message); return 2; }
  const sources = options.runs.map(source => resolveSource(source, runsRoot));
  if (sources.some(source => source.doc?.schema === PERF_REPORT_SCHEMA)) { console.error("a perf-report.json can only be a --baseline"); return 2; }
  const baselineSources = options.baseline.map(source => resolveSource(source, runsRoot));
  const report = buildPerfReport(sources.map(toRun), { baseline: baselineSources.length ? baselineFrom(baselineSources) : null, baselineSources: baselineSources.map(source => source.id), tolerance: options.tolerance, now });
  const out = resolve(options.out ?? join(runsRoot, `perf-${stamp(now)}`));
  const sourceDirs = new Set([...sources, ...baselineSources].map(source => resolve(dirname(source.path))));
  if (sourceDirs.has(out) || ["perf-report.json", "run.json", "ui-report.json", "results.json"].some(file => existsSync(join(out, file)))) {
    console.error(`${out} already has a run or perf-report.json; choose another --out`);
    return 2;
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "perf-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "perf-report.md"), renderPerfMarkdown(report));
  log(`perf-report: ${join(out, "perf-report.json")} (${report.captures.length} capture groups, ${report.flows.length} flow groups, targets missed ${report.targets.missed}, regressions ${report.regressions ?? "not compared"})`);
  return options.failOnRegression && report.regressions ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
