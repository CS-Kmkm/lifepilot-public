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

test("#240 states: text enlargement, contrast, offline, conflict and touch become issues; observations are kept apart", () => {
  const setting = capture({ state: "text-200-setting", width: 1440, text_scale: { median_ratio: 1, scaled_share: 0.1 }, text_clipping: { clipped_text: 2, clipped_text_examples: [{ selector: "span.chip" }] } });
  const approximation = capture({ state: "text-200", text_scale: { median_ratio: 1 }, text_clipping: { clipped_text: 0, clipped_text_examples: [] } });
  const contrast = { kind: "contrast", route: "record-new", path: "/records/new", state: "normal", width: 1440, data_kind: "mixed", status: "captured", minimum: 3, totals: { controls: 3 },
    failures: [{ selector: "input#a", kind: "field", has_text: false, check: "boundary", ratio: 1.4 }, { selector: "input#b", kind: "field", has_text: false, check: "boundary", ratio: 2.1 },
      { selector: "button.x", kind: "button", has_text: true, check: "boundary", ratio: 1.2 }, { selector: "a.y", kind: "link", has_text: true, check: "focus", ratio: 2 }] };
  const offline = { kind: "offline", route: "record-new", path: "/records/new", state: "offline", width: 390, data_kind: "synthetic", status: "captured", error_shown: true, input_kept: false, retry_available: true, retry_saved: false, alert_texts: ["保存できたか確認できません"] };
  const conflict = { kind: "conflict", route: "detail-task", path: "/records/task/1", state: "conflict", width: 1440, data_kind: "synthetic", scenario: "SC-CONFLICT", status: "captured", explained: true, input_kept: true, reload_available: false };
  const touch = { kind: "flow", flow: "F-NEW-ACTIVITY-TOUCH", width: 390, input: "touch", data_kind: "synthetic", completed: false, failure: "intercepts pointer events", counts: null, extras: null, target: null, target_met: null };
  const report = buildUiReport(results([setting, approximation, contrast, offline, conflict, touch]));
  const targets = report.issues.map(issue => `${issue.route}:${issue.target}:${issue.severity}`).sort();
  assert.deepEqual(targets, [
    "F-NEW-ACTIVITY-TOUCH:flow_completed:high", "detail-task:conflict_reload_available:medium",
    "home:text_clipped:medium", "home:text_setting_not_followed:medium",
    "record-new:non_text_contrast_button:medium", "record-new:non_text_contrast_field:high", "record-new:non_text_contrast_focus:high",
    "record-new:offline_input_kept:high", "record-new:offline_retry_saved:medium",
  ]);
  const fields = report.issues.find(issue => issue.target === "non_text_contrast_field");
  assert.equal(fields.actual, 2); assert.equal(fields.min_ratio, 1.4);
  assert.equal(report.offline.length, 1); assert.equal(report.conflict.length, 1); assert.equal(report.contrast.length, 1);
  assert.ok(!report.unevaluated.some(item => item.item === "non-text contrast 3:1"), "measured now");
  const html = renderUiReportHtml(report, "/run");
  assert.match(html, /通信断/); assert.match(html, /F-NEW-ACTIVITY-TOUCH/);
});

test("#240 audit: icon-only controls keep the high severity, unevaluated states are listed, stale alerts and unmeasured shares are flagged", () => {
  const contrast = { kind: "contrast", route: "home", path: "/home", state: "normal", width: 1440, data_kind: "synthetic", status: "captured", minimum: 3, totals: { controls: 10, boundary: { unmeasurable: 3, measured: 7 }, unmeasured_share: 0.3 },
    failures: [{ selector: "button.icon", kind: "button", has_text: false, check: "boundary", ratio: 1.5 }, { selector: "button.text", kind: "button", has_text: true, check: "boundary", ratio: 1.5 }],
    observations: [{ selector: "button.close", kind: "button", has_text: false, status: "unmeasured_graphic", aria_label: "閉じる" }, { selector: "button.ghost", kind: "button", has_text: true, status: "no_boundary", aria_label: null }] };
  const conflict = { kind: "conflict", route: "detail-task", path: "/records/task/1", state: "conflict", width: 390, data_kind: "synthetic", status: "captured", explained: true, input_kept: true, reload_available: true,
    after_reload: { shows_latest: true, input_kept: true, stale_alert_after_reload: true, alert_texts: ["…最新の内容を読み込み、確認してから…"] } };
  const missing = { kind: "conflict", route: "detail-task", state: "conflict", width: 1440, status: "unevaluated", reason: "SC-CONFLICT fixture missing" };
  const unchanged = capture({ state: "text-200-setting", text_scale: { median_ratio: 2, unchanged_share: 0.4 }, text_clipping: { clipped_text: 0 } });
  const report = buildUiReport(results([contrast, conflict, missing, unchanged]));
  const found = report.issues.map(issue => `${issue.target}:${issue.severity}:${issue.actual?.median_ratio ?? issue.actual}`).sort();
  assert.deepEqual(found, ["conflict_stale_alert_after_reload:low:true", "non_text_contrast_button:high:1", "non_text_contrast_button:medium:1", "non_text_contrast_unmeasured_graphic:low:1", "non_text_contrast_unmeasured_share:low:0.3", "text_setting_not_followed:medium:2"]);
  assert.deepEqual(report.unevaluated_captures, [{ kind: "conflict", route: "detail-task", state: "conflict", width: 1440, status: "unevaluated", reason: "SC-CONFLICT fixture missing" }]);
});
