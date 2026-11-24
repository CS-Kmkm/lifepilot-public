import assert from "node:assert/strict";
import { test } from "node:test";
import { TARGETS, UNEVALUATED, buildUiReport, renderUiReportHtml } from "./report.mjs";
import { SUITES } from "./ui.mjs";

const capture = (overrides = {}) => ({
  kind: "capture", route: "home", path: "/home", state: "normal", width: 360, height: 800, data_kind: "synthetic", scenario: "SC-DAY-ALL-AREAS", status: "captured",
  layout: { page_overflow_px: 0, overflow_elements: 0, overflow_examples: [], occluded_controls: 0, occluded_examples: [], small_targets: 0, small_target_examples: [], alerts: 0 },
  axe: { by_impact: { critical: 0, serious: 0, moderate: 0, minor: 0 }, rules: [] }, cross_check: null, screenshot: { file: "/run/captures/home--normal--360.png", diff: null }, errors: [],
  ...overrides,
});
const results = values => ({ totals: { tests: 1 }, tests: [{ title: "capture home", status: "expected", measurements: values.map((value, index) => ({ name: `m${index}`, value })) }] });

test("a capture that meets every target has no issue", () => {
  const report = buildUiReport(results([capture()]), { runId: "r" });
  assert.equal(report.totals.captured, 1);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.series.synthetic, { captures: 1, with_issues: 0, axe_serious_or_critical: 0, overflow: 0, occluded: 0, small_targets: 0 });
});

test("every missed target becomes an issue with its evidence; series stay apart", () => {
  const bad = capture({
    data_kind: "semi-synthetic", width: 1440,
    layout: { page_overflow_px: 12, overflow_elements: 1, overflow_examples: [{ selector: "table" }], occluded_controls: 2, occluded_examples: [{ selector: "a", by: "nav" }], small_targets: 3, small_target_examples: [], alerts: 0 },
    axe: { by_impact: { critical: 1, serious: 1, moderate: 4, minor: 0 }, rules: [{ id: "color-contrast", impact: "serious", nodes: 5 }, { id: "label", impact: "critical", nodes: 1 }, { id: "region", impact: "moderate", nodes: 4 }] },
    cross_check: { expected: 2, missing: ["資料作成"] }, errors: ["pageerror: x"],
  });
  const error = capture({ state: "error", error_shown: false, injected_responses: 3 });
  const report = buildUiReport(results([capture(), bad, error, { kind: "capture", route: "sleep", state: "semi-synthetic", width: 360, status: "unevaluated", reason: "not seeded" }]));
  assert.deepEqual(report.issues.filter(issue => issue.width === 1440).map(issue => issue.target).sort(),
    ["axe_serious_or_critical", "cross_check_missing", "no_page_errors", "occluded_controls", "overflow_elements", "page_overflow_px", "small_targets"]);
  assert.equal(report.issues.find(issue => issue.target === "axe_serious_or_critical").actual, 2, "moderate is not counted");
  assert.ok(report.issues.some(issue => issue.target === "error_shown" && issue.severity === "high"));
  assert.equal(report.series["semi-synthetic"].captures, 1);
  assert.equal(report.series.synthetic.captures, 2);
  assert.deepEqual(report.unevaluated_captures, [{ route: "sleep", state: "semi-synthetic", width: 360, status: "unevaluated", reason: "not seeded" }]);
  assert.equal(report.axe_rules["color-contrast"].nodes, 5);
  assert.equal(report.vision_review.status, "unevaluated");
  assert.ok(UNEVALUATED.length >= 5 && TARGETS.page_overflow_px === 0);
  const html = renderUiReportHtml(report, "/run");
  assert.match(html, /<a href="captures\/home--normal--360.png">/);
  assert.ok(!html.includes("<script"), "static report");
});

test("missed flow targets and keyboard gaps become issues; native date/time focus is not evidence", () => {
  const flow = { kind: "flow", flow: "F-PLAN-TO-ACTUAL", width: 360, data_kind: "synthetic", counts: { input_fields: 0, choice_fields: 0, confirmations: 1, page_transitions: 1, activation_texts: ["a"] },
    target: { max_fields: 1, confirmations: 1, page_transitions: 0 }, target_met: { fields: true, confirmations: true, page_transitions: false } };
  const keyboard = { kind: "keyboard", route: "record-new", path: "/records/new", status: "captured", tabs: 3, without_indicator: 1, reached_main_at: 2, skip_link_moves_focus_into_main: true,
    steps: [{ selector: "input#d[type=date]", indicator: false }, { selector: "button#x", indicator: false }, { selector: "a", indicator: true }] };
  const report = buildUiReport(results([flow, keyboard]));
  assert.deepEqual(report.issues.map(issue => [issue.target, issue.actual]), [["keyboard_focus_indicator", 1], ["flow_page_transitions", 1]]);
  assert.deepEqual(report.issues[0].evidence.map(step => step.selector), ["button#x"]);
});

test("the capture suite has its own config and never the #210 one", () => {
  assert.equal(SUITES.capture.config, "playwright.eval.config.ts");
  assert.ok(SUITES.capture.specs.every(spec => spec.startsWith("tests/browser/eval/") && spec.endsWith(".eval.ts")), "not *.spec.ts: the default playwright run must not pick them up");
  assert.equal(SUITES.baseline.config, "playwright.config.ts");
  assert.equal(SUITES.capture.fixed.seed, 229);
});
