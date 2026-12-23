import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IE_REPORT_SCHEMA, RUN_SCHEMA, UI_REPORT_SCHEMA, evaluateIeGate, evaluateUiGate, runGate, scanArtifactsForLeaks,
} from './eval-gate.mjs';

const codes = result => result.violations.map(violation => violation.code);

// --- Synthetic fixtures (shapes of scripts/eval/report.mjs and scripts/eval/ie/run.mjs) --------------------------------

const capture = (route, state = 'normal', over = {}) => ({
  route, state, width: 390, data_kind: 'synthetic', path: route,
  axe: { engine: 'axe-core 4.10', violations: 0, by_impact: {}, rules: [] },
  screenshot: { file: `.ai/eval-runs/RUN/captures/${route.slice(1)}-${state}-390.png`, sha256: 'a'.repeat(64), diff: { compared_with: 'x', same_bytes: true, size_mismatch: false, changed_ratio: 0 } },
  ...over,
});
const uiReport = () => ({
  schema: UI_REPORT_SCHEMA, run_id: 'RUN', seed: 229,
  totals: { captures: 3, captured: 3, unevaluated: 0, unevaluated_states: 0, issues: 0, tests: { tests: 4, expected: 4, unexpected: 0, flaky: 0, skipped: 0 } },
  captures: [capture('/today'), capture('/records'), capture('/today', 'loading', { axe: null })],
  issues: [], unevaluated_captures: [],
  unevaluated: [{ item: 'dark theme', reason: 'the app has a light theme only' }],
});
const run = (over = {}) => ({ schema: RUN_SCHEMA, run_id: 'RUN', command: 'eval:ui', status: 'passed', exit_code: 0, steps: [{ name: 'build', status: 'passed' }, { name: 'suite', status: 'passed' }], ...over });
const prf = (tp, fp, fn) => ({ tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null, f1: tp + fp + fn ? (2 * tp) / (2 * tp + fp + fn) : null });
const diarySeries = (docs, ok, events) => ({ docs, outcomes: { ok, ...(docs > ok ? { missing_prediction: docs - ok } : {}) }, events: { micro: events, by_class: { meal: events } }, headline: 'x' });
const ieReport = () => ({
  schema: IE_REPORT_SCHEMA, run_id: 'IE', seed: 229, final: false,
  data: { diary: { available: true, reason: null, docs: 10 }, receipt: { available: true, reason: null, docs: 4 } },
  results: [
    { task: 'diary', system: { name: 'rule', kind: 'mock' }, series: { 'synthetic/dev': diarySeries(6, 6, prf(20, 1, 1)), 'semi-synthetic/dev': diarySeries(4, 3, prf(9, 0, 3)) } },
    { task: 'receipt', system: { name: 'oracle', kind: 'mock' }, series: { 'public/train': { official: { score: 1 }, lp: { docs: 4, outcomes: { ok: 4 }, events: { micro: prf(12, 0, 0) } } } } },
  ],
  unavailable: [], systems_unevaluated: [],
  unevaluated: ['receipt images are not sent to any system (Phase 4)'],
});

// Look-alike secrets are assembled at run time so that this file itself carries no token-shaped literal.
const fake = {
  anthropic: ['sk', 'ant', 'api03', 'Q9x2'.repeat(12)].join('-'),
  openai: ['sk', 'proj', 'Zt7k'.repeat(12)].join('-'),
  github: ['gh', 'p_'].join('') + 'R4nd0m'.repeat(7),
  bearer: `Authorization: ${'Bear'}er ${'eyQ1'.repeat(8)}`,
  pem: ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' '),
  env: ['LIFEPILOT_EVAL_OPENAI', 'API_KEY=live-value-123'].join('_'),
  email: ['taro.yamada', 'mail-provider.co.jp'].join('@'),
  phone: ['090', '1234', '5678'].join('-'),
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]),
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]),
};

// --- Clean synthetic evidence passes ------------------------------------------------------------------------------------

test('clean synthetic UI and IE reports and clean artifacts pass', () => {
  const ui = evaluateUiGate(uiReport(), { run: run() });
  assert.deepEqual(ui.violations, []);
  assert.equal(ui.ok, true);
  // The loading state's missing axe passes only through the documented default exemption, which is reported.
  assert.deepEqual(ui.summary.allowed.map(item => item.check), ['axe']);
  assert.match(ui.summary.allowed[0].reason, /loading/);
  const ie = evaluateIeGate(ieReport(), { run: run({ run_id: 'IE', command: 'eval:ie' }), requiredSystems: ['rule'] });
  assert.deepEqual(ie.violations, []);
  const leaks = scanArtifactsForLeaks({ 'browser.xml': '<testsuite tests="3" failures="0"><testcase name="today at 390"/></testsuite>', 'run.log': 'postgresql://***:***@127.0.0.1/lifepilot_lp2_x\nOPENAI_API_KEY=***\nuser@example.com 2026-11-25 05-12-2026 +100000 bytes\nicon@2x.png' });
  assert.deepEqual(leaks.findings, []);
  const gate = runGate({ ui: { report: uiReport(), run: run() }, ie: { report: ieReport() }, artifacts: { input: { 'a.txt': 'ok' } } });
  assert.equal(gate.ok, true);
  assert.equal(gate.exitCode, 0);
});

// --- Broken fixtures / invalid schema ------------------------------------------------------------------------------------

test('broken or invalid reports fail closed', () => {
  for (const broken of [undefined, null, 'x', [], {}, { ...uiReport(), schema: 'lifepilot.eval.ui-report/v0' }]) {
    assert.ok(codes(evaluateUiGate(broken, { run: run() })).includes('schema_invalid'), JSON.stringify(broken));
  }
  const noTotals = uiReport(); delete noTotals.totals;
  assert.ok(codes(evaluateUiGate(noTotals, { run: run() })).includes('schema_invalid'));
  // Without run evidence the status is unknown; a failed or interrupted run never passes.
  assert.ok(codes(evaluateUiGate(uiReport())).includes('status_missing'));
  for (const status of ['failed', 'interrupted', 'running']) {
    assert.ok(codes(evaluateUiGate(uiReport(), { run: run({ status, exit_code: 1 }) })).includes('status_not_passed'), status);
  }
  assert.ok(codes(evaluateUiGate(uiReport(), { run: { ...run(), schema: 'other' } })).includes('run_schema_invalid'));
  assert.ok(codes(evaluateUiGate(uiReport(), { run: run({ run_id: 'OTHER' }) })).includes('run_mismatch'));
  // A capture removed from the list but not from the totals (or the reverse) is detected.
  const dropped = uiReport(); dropped.captures.pop();
  assert.ok(codes(evaluateUiGate(dropped, { run: run() })).includes('totals_mismatch'));
  const empty = uiReport(); empty.captures = []; empty.totals = { ...empty.totals, captures: 0, captured: 0 };
  assert.ok(codes(evaluateUiGate(empty, { run: run() })).includes('no_captures'));
  const failedTests = uiReport(); failedTests.totals.tests.unexpected = 1;
  assert.ok(codes(evaluateUiGate(failedTests, { run: run() })).includes('tests_failed'));
  const noReason = uiReport(); noReason.unevaluated.push({ item: 'something' });
  assert.ok(codes(evaluateUiGate(noReason, { run: run() })).includes('unevaluated_without_reason'));

  for (const broken of [undefined, {}, { ...ieReport(), schema: 'lifepilot.eval.ie-score/v1' }, { ...ieReport(), results: 'x' }]) {
    assert.ok(codes(evaluateIeGate(broken)).includes('schema_invalid'));
  }
  assert.ok(codes(evaluateIeGate({ ...ieReport(), results: [] })).includes('no_results'));
  const runFailed = evaluateIeGate(ieReport(), { run: run({ run_id: 'IE', status: 'failed', exit_code: 1 }) });
  assert.ok(codes(runFailed).includes('status_not_passed'));
});

test('IE denominators must hold every document, failures included', () => {
  const noDocs = ieReport(); delete noDocs.results[0].series['synthetic/dev'].docs;
  assert.ok(codes(evaluateIeGate(noDocs)).includes('denominator_missing'));
  const zero = ieReport(); zero.results[0].series['synthetic/dev'] = diarySeries(0, 0, prf(0, 0, 0));
  assert.ok(codes(evaluateIeGate(zero)).includes('denominator_missing'));
  // A failed document dropped from the outcomes while docs still counts it.
  const silent = ieReport(); silent.results[0].series['semi-synthetic/dev'].outcomes = { ok: 3 };
  assert.ok(codes(evaluateIeGate(silent)).includes('outcomes_mismatch'));
  // A failed document dropped from docs and outcomes alike: the gold count of the task gives it away.
  const shrunk = ieReport(); shrunk.results[0].series['semi-synthetic/dev'] = diarySeries(3, 3, prf(9, 0, 0));
  assert.ok(codes(evaluateIeGate(shrunk)).includes('docs_dropped'));
  // Missed events removed from the counts but not from the F1 (or the reverse).
  const inflated = ieReport(); inflated.results[0].series['semi-synthetic/dev'].events.micro.f1 = 1;
  assert.ok(codes(evaluateIeGate(inflated)).includes('score_inconsistent'));
  const nullF1 = ieReport(); nullF1.results[1].series['public/train'].lp.events.micro.f1 = null;
  assert.ok(codes(evaluateIeGate(nullF1)).includes('score_inconsistent'));
  const fractional = ieReport(); fractional.results[0].series['synthetic/dev'].events.micro.fn = 0.5;
  assert.ok(codes(evaluateIeGate(fractional)).includes('score_invalid'));
  const answeredOnly = ieReport(); answeredOnly.results[0].answered_only = { applied: true, left_out: 2 };
  assert.ok(codes(evaluateIeGate(answeredOnly)).includes('docs_dropped'));
});

test('an IE comparison fails when the candidate drops results, series or documents', () => {
  assert.deepEqual(evaluateIeGate({ baseline: ieReport(), candidate: ieReport() }).violations, []);
  const lost = ieReport(); lost.results.pop(); delete lost.data.receipt;
  assert.ok(codes(evaluateIeGate({ baseline: ieReport(), candidate: lost })).includes('result_dropped'));
  const fewer = ieReport(); fewer.results[0].series['semi-synthetic/dev'] = diarySeries(3, 3, prf(9, 0, 0)); fewer.data.diary.docs = 9;
  assert.ok(codes(evaluateIeGate({ baseline: ieReport(), candidate: fewer })).includes('denominator_shrunk'));
  const badBaseline = evaluateIeGate({ baseline: { schema: 'x' }, candidate: ieReport() });
  assert.ok(badBaseline.violations.some(violation => violation.code === 'schema_invalid' && violation.message.startsWith('baseline')));
});

// --- axe serious / critical ------------------------------------------------------------------------------------------------

test('serious or critical axe violations fail, including a regression against the baseline, and cannot be allowlisted', () => {
  for (const impact of ['serious', 'critical']) {
    const report = uiReport();
    report.captures[0].axe = { ...report.captures[0].axe, violations: 1, by_impact: { [impact]: 1 }, rules: [{ id: 'color-contrast', impact, nodes: 2 }] };
    const allowlist = [{ check: 'axe', route: '/today', reason: 'trying to hide it' }];
    const result = evaluateUiGate(report, { run: run(), allowlist });
    assert.ok(codes(result).includes('axe_serious_or_critical'), impact);
    assert.match(result.violations.find(v => v.code === 'axe_serious_or_critical').message, /color-contrast/);
    assert.ok(codes(evaluateUiGate(report, { run: run(), baseline: uiReport() })).includes('axe_regression'), impact);
  }
  // A rule list that disagrees with zeroed impact counts is not trusted.
  const hidden = uiReport();
  hidden.captures[1].axe = { ...hidden.captures[1].axe, by_impact: { serious: 0 }, rules: [{ id: 'label', impact: 'critical', nodes: 1 }] };
  assert.ok(codes(evaluateUiGate(hidden, { run: run() })).includes('axe_serious_or_critical'));
  // Moderate and minor impacts stay findings of the report, not gate failures.
  const minor = uiReport();
  minor.captures[0].axe = { ...minor.captures[0].axe, by_impact: { moderate: 2, minor: 1 }, rules: [{ id: 'region', impact: 'moderate', nodes: 2 }] };
  assert.equal(evaluateUiGate(minor, { run: run() }).ok, true);
  // A capture of the baseline that disappeared is a coverage regression.
  const baseline = uiReport(); baseline.captures.push(capture('/food')); baseline.totals = { ...baseline.totals, captures: 4, captured: 4 };
  assert.ok(codes(evaluateUiGate(uiReport(), { run: run(), baseline })).includes('capture_dropped'));
});

// --- Skipped / unevaluated -----------------------------------------------------------------------------------------------

test('skipped or unevaluated checks never pass without an allowlist entry that gives a reason', () => {
  const missing = uiReport();
  missing.totals = { ...missing.totals, captures: 4, unevaluated: 1, unevaluated_states: 1 };
  missing.unevaluated_captures = [
    { route: '/tasks', state: 'conflict-scenario', width: 390, status: 'unevaluated', reason: 'scenario directory missing (no DB seed)' },
    { kind: 'offline', route: '/records/new', state: 'offline', width: 390, status: 'unevaluated', reason: 'no GPU' },
  ];
  const rejected = evaluateUiGate(missing, { run: run() });
  assert.equal(codes(rejected).filter(code => code === 'capture_unevaluated').length, 2);
  const allowlist = [
    { check: 'capture', route: '/tasks', state: 'conflict-scenario', reason: 'SC-CONFLICT fixture is local-only (#240)' },
    { check: 'capture', kind: 'offline', route: '/records/new', reason: 'offline flow observed in the local capture run' },
  ];
  const accepted = evaluateUiGate(missing, { run: run(), allowlist });
  assert.deepEqual(accepted.violations, []);
  assert.equal(accepted.summary.allowed.length, 3);
  // Entries without a reason or without any selector are violations, never wildcards.
  for (const bad of [{ check: 'capture', route: '/tasks' }, { check: 'capture', route: '/tasks', reason: '  ' }, { reason: 'everything' }]) {
    const result = evaluateUiGate(missing, { run: run(), allowlist: [bad] });
    assert.ok(codes(result).includes('allowlist_invalid'), JSON.stringify(bad));
    assert.ok(codes(result).includes('capture_unevaluated'), JSON.stringify(bad));
  }
  // A missing axe result on a settled state, skipped tests and skipped run steps are unevaluated too.
  const noAxe = uiReport(); noAxe.captures[0].axe = null;
  assert.ok(codes(evaluateUiGate(noAxe, { run: run() })).includes('axe_unevaluated'));
  assert.ok(codes(evaluateUiGate(uiReport(), { run: run(), defaults: false })).includes('axe_unevaluated'));
  const skippedTests = uiReport(); skippedTests.totals.tests.skipped = 2;
  assert.ok(codes(evaluateUiGate(skippedTests, { run: run() })).includes('tests_skipped'));
  const reuse = run({ steps: [{ name: 'build', status: 'skipped', detail: '--reuse-build' }] });
  assert.ok(codes(evaluateUiGate(uiReport(), { run: reuse })).includes('step_skipped'));
  assert.equal(evaluateUiGate(uiReport(), { run: reuse, allowlist: [{ check: 'step', step: 'build', reason: 'same commit built just before' }] }).ok, true);
});

test('an unevaluated model system or unavailable data is never reported as a pass', () => {
  const unconfigured = ieReport();
  unconfigured.systems_unevaluated = [{ name: 'openai', reason: 'not configured' }];
  assert.ok(codes(evaluateIeGate(unconfigured)).includes('system_unevaluated'));
  assert.ok(codes(evaluateIeGate(unconfigured, { requiredSystems: ['openai'] })).includes('required_system_missing'));
  // Even allowlisted, a required system that did not run fails.
  const allow = [{ check: 'system', system: 'openai', reason: 'no GPU / model credentials in this environment' }];
  assert.deepEqual(codes(evaluateIeGate(unconfigured, { allowlist: allow })), []);
  assert.deepEqual(codes(evaluateIeGate(unconfigured, { allowlist: allow, requiredSystems: ['openai'] })), ['required_system_missing']);
  // Listed as unevaluated and as a scored result at once, or a result marked skipped.
  const both = ieReport(); both.systems_unevaluated = [{ name: 'rule', reason: 'x' }];
  assert.ok(codes(evaluateIeGate(both, { allowlist: [{ check: 'system', system: 'rule', reason: 'x' }] })).includes('system_unevaluated_as_result'));
  const skipped = ieReport(); skipped.results[0].status = 'skipped';
  assert.ok(codes(evaluateIeGate(skipped)).includes('system_unevaluated_as_result'));
  const unavailable = ieReport(); unavailable.unavailable = [{ task: 'massive', reason: 'converted data not found' }];
  assert.ok(codes(evaluateIeGate(unavailable)).includes('task_unavailable'));
  assert.equal(evaluateIeGate(unavailable, { allowlist: [{ check: 'task', task: 'massive', reason: 'offline CI has no public data' }] }).ok, true);
  assert.ok(codes(evaluateIeGate(ieReport(), { requiredTasks: ['massive'] })).includes('required_task_missing'));
});

// --- Baseline updates ------------------------------------------------------------------------------------------------------

test('a baseline update needs a review entry for every changed baseline', () => {
  const changed = uiReport();
  changed.captures[0].screenshot.diff = { compared_with: 'x', same_bytes: false, size_mismatch: false, changed_ratio: 0.12 };
  changed.captures[1].screenshot.diff = null; // not compared: an unconditional update
  changed.captures[1].screenshot.sha256 = 'e'.repeat(64); // and not the earlier image either
  // Without an update nothing is asked for.
  assert.equal(evaluateUiGate(changed, { run: run() }).ok, true);
  // #231 A09-3: an update needs the earlier baseline (or a declared bootstrap), else removed screens would go unnoticed.
  assert.ok(codes(evaluateUiGate(changed, { run: run(), baselineUpdate: true, reviews: [] })).includes('baseline_missing'));
  const earlier = uiReport();
  const unreviewed = evaluateUiGate(changed, { run: run(), baselineUpdate: true, baseline: earlier });
  assert.ok(!codes(unreviewed).includes('baseline_missing'));
  assert.deepEqual(unreviewed.violations.filter(v => v.code === 'baseline_update_unreviewed').map(v => v.message.split(' ')[1]), ['today-normal-390', 'records-normal-390']);
  const review = id => ({ baseline_id: id, reason: 'header spacing changed on purpose (#231)', diff_summary: '12% of pixels: header 8px taller', reviewed_by: 'CS-Kmkm' });
  // One review is not enough for two changes, and an incomplete entry is rejected.
  assert.ok(codes(evaluateUiGate(changed, { run: run(), baselineUpdate: true, baseline: earlier, reviews: [review('today-normal-390')] })).includes('baseline_update_unreviewed'));
  const incomplete = { ...review('records-normal-390'), reviewed_by: '' };
  const partial = evaluateUiGate(changed, { run: run(), baselineUpdate: true, baseline: earlier, reviews: [review('today-normal-390'), incomplete] });
  assert.ok(codes(partial).includes('review_invalid'));
  assert.ok(codes(partial).includes('baseline_update_unreviewed'));
  const reviewed = evaluateUiGate(changed, { run: run(), baselineUpdate: true, baseline: earlier, reviews: [review('today-normal-390'), review('records-normal-390')] });
  assert.deepEqual(reviewed.violations, []);
  assert.equal(reviewed.summary.baseline_changes, 2);
  // A declared bootstrap (no earlier baseline exists) needs a review of every capture that was not compared.
  assert.deepEqual(codes(evaluateUiGate(changed, { run: run(), baselineUpdate: true, baselineBootstrap: true, reviews: [review('today-normal-390'), review('records-normal-390')] })), []);
  // A review that names an image approves that image only.
  const stale = evaluateUiGate(changed, { run: run(), baselineUpdate: true, baseline: earlier, reviews: [{ ...review('today-normal-390'), sha256: 'b'.repeat(64) }, review('records-normal-390')] });
  assert.ok(codes(stale).includes('review_stale'));
  // A size change and a baseline capture that is gone also count as changes.
  const resized = uiReport(); resized.captures[0].screenshot.diff = { compared_with: 'x', same_bytes: false, size_mismatch: true, changed_ratio: null };
  const baseline = uiReport(); baseline.captures.push(capture('/food')); baseline.totals = { ...baseline.totals, captures: 4, captured: 4 };
  const result = evaluateUiGate(resized, { run: run(), baselineUpdate: true, baseline });
  assert.ok(result.violations.some(v => v.code === 'baseline_update_unreviewed' && v.message.includes('today-normal-390 (size changed)')));
  assert.ok(result.violations.some(v => v.code === 'baseline_update_unreviewed' && v.message.includes('food-normal-390 (removed)')));
});

// --- PR UI gate: visual comparison, axe rules, the reviewed baseline ledger (#231 A09) --------------------------------------

test('the visual gate fails on a capture without a baseline image and on a difference above the threshold', () => {
  const clean = evaluateUiGate(uiReport(), { run: run(), visual: { threshold: 0.001 } });
  assert.deepEqual(clean.violations, []);
  assert.deepEqual([clean.summary.visual_changed, clean.summary.visual_missing], [0, 0]);
  const missing = uiReport(); missing.captures[0].screenshot.diff = null;
  const result = evaluateUiGate(missing, { run: run(), visual: { threshold: 0.001 } });
  assert.deepEqual(codes(result), ['visual_baseline_missing']);
  assert.match(result.violations[0].message, /ui-baseline\.mjs promote/);
  for (const diff of [{ same_bytes: false, size_mismatch: false, changed_ratio: 0.002 }, { same_bytes: false, size_mismatch: true, changed_ratio: null }, { same_bytes: false, size_mismatch: false, changed_ratio: null }]) {
    const changed = uiReport(); changed.captures[1].screenshot.diff = { compared_with: 'x', ...diff };
    assert.deepEqual(codes(evaluateUiGate(changed, { run: run(), visual: { threshold: 0.001 } })), ['visual_changed'], JSON.stringify(diff));
  }
  const noise = uiReport(); noise.captures[1].screenshot.diff = { compared_with: 'x', same_bytes: false, size_mismatch: false, changed_ratio: 0.0005 };
  assert.equal(evaluateUiGate(noise, { run: run(), visual: { threshold: 0.001 } }).ok, true);
  // Without the visual option nothing is asked for (the local eval:ui reports without a baseline).
  assert.equal(evaluateUiGate(missing, { run: run() }).ok, true);
});

test('with axe rules checked, every rule outside the committed allowlist fails, and serious/critical stay unlistable', () => {
  const report = uiReport();
  report.captures[0].axe = { ...report.captures[0].axe, violations: 1, by_impact: { moderate: 1 }, rules: [{ id: 'region', impact: 'moderate', nodes: 3 }] };
  assert.equal(evaluateUiGate(report, { run: run() }).ok, true);
  assert.deepEqual(codes(evaluateUiGate(report, { run: run(), axeRules: true })), ['axe_new_violation']);
  const allowlist = [{ check: 'axe_rule', rule: 'region', reason: 'landmark structure tracked in #231 B06; content outside landmarks on the shell only' }];
  const allowed = evaluateUiGate(report, { run: run(), axeRules: true, allowlist });
  assert.deepEqual(allowed.violations, []);
  assert.ok(allowed.summary.allowed.some(item => item.rule === 'region'));
  // An entry for another route does not cover this one; an entry without a reason is invalid.
  assert.ok(codes(evaluateUiGate(report, { run: run(), axeRules: true, allowlist: [{ ...allowlist[0], route: '/records' }] })).includes('axe_new_violation'));
  assert.ok(codes(evaluateUiGate(report, { run: run(), axeRules: true, allowlist: [{ check: 'axe_rule', rule: 'region' }] })).includes('allowlist_invalid'));
  const severe = uiReport();
  severe.captures[0].axe = { ...severe.captures[0].axe, by_impact: { serious: 1 }, rules: [{ id: 'color-contrast', impact: 'serious', nodes: 1 }] };
  assert.ok(codes(evaluateUiGate(severe, { run: run(), axeRules: true, allowlist: [{ check: 'axe_rule', rule: 'color-contrast', reason: 'hide it' }] })).includes('axe_serious_or_critical'));
});

test('the baseline ledger approves every committed image at its sha256 and every removed image', () => {
  const report = uiReport();
  const ids = ['today-normal-390', 'records-normal-390', 'today-loading-390'];
  const sha = 'a'.repeat(64);
  const files = Object.fromEntries(ids.map(id => [id, sha]));
  const entry = id => ({ baseline_id: id, sha256: sha, reason: 'reviewed on the CI runner', diff_summary: 'new baseline image', reviewed_by: 'CS-Kmkm' });
  const ledger = (over = {}) => ({ run: run(), baselineUpdate: true, reviewLedger: true, baselineBootstrap: true, baselineFiles: files, reviews: ids.map(entry), ...over });
  assert.deepEqual(evaluateUiGate(report, ledger()).violations, []);
  // An image changed without a new review, a missing entry, an entry still to be filled in.
  assert.ok(codes(evaluateUiGate(report, ledger({ reviews: [{ ...entry(ids[0]), sha256: 'c'.repeat(64) }, entry(ids[1]), entry(ids[2])] }))).includes('review_stale'));
  assert.ok(codes(evaluateUiGate(report, ledger({ reviews: ids.slice(1).map(entry) }))).includes('baseline_update_unreviewed'));
  assert.ok(codes(evaluateUiGate(report, ledger({ reviews: [{ ...entry(ids[0]), reason: '' }, entry(ids[1]), entry(ids[2])] }))).includes('review_invalid'));
  // Images and report must agree: a swapped image, an image without a capture, a capture without an image.
  assert.ok(codes(evaluateUiGate(report, ledger({ baselineFiles: { ...files, [ids[0]]: 'd'.repeat(64) } }))).includes('baseline_file_mismatch'));
  assert.ok(codes(evaluateUiGate(report, ledger({ baselineFiles: { ...files, extra: sha } }))).includes('baseline_file_unlisted'));
  assert.ok(codes(evaluateUiGate(report, ledger({ baselineFiles: { [ids[1]]: sha, [ids[2]]: sha } }))).includes('baseline_file_missing'));
  // A screen an earlier version had and this one lacks is reviewed as removed (removed: true), never dropped silently.
  const earlier = uiReport(); earlier.captures.push(capture('/food'));
  const removed = evaluateUiGate(report, ledger({ baselineBootstrap: false, baseline: earlier }));
  assert.ok(removed.violations.some(v => v.code === 'baseline_update_unreviewed' && v.message.includes('food-normal-390 (removed)')));
  const notMarked = evaluateUiGate(report, ledger({ baselineBootstrap: false, baseline: earlier, reviews: [...ids.map(entry), entry('food-normal-390')] }));
  assert.ok(codes(notMarked).includes('review_stale'));
  const marked = evaluateUiGate(report, ledger({ baselineBootstrap: false, baseline: earlier, reviews: [...ids.map(entry), { ...entry('food-normal-390'), sha256: undefined, removed: true }] }));
  assert.deepEqual(marked.violations, []);
});

// --- Leaks -----------------------------------------------------------------------------------------------------------------

test('secrets, personal data and raw images in artifacts are detected without echoing them', () => {
  const cases = {
    'logs/anthropic.log': `calling model with ${fake.anthropic}`,
    'logs/openai.log': `key ${fake.openai}`,
    'logs/github.log': `token=${fake.github}`,
    'logs/bearer.log': fake.bearer,
    'logs/key.pem': `${fake.pem}\nMIIEow...`,
    'logs/env.txt': `NODE_ENV=production\n${fake.env}\n`,
    'logs/db.log': 'connect postgresql://app:hunter2secret@db.internal:5432/x',
    'report.json': JSON.stringify({ note: `contact ${fake.email}` }),
    'server.log': `caller ${fake.phone}`,
    'receipt.jpg': fake.jpeg,
    'captures/today.png': fake.png,
    'inline.json': JSON.stringify({ image: `data:image/png;base64,${'iVBORw0KGgo'}${'A'.repeat(300)}` }),
  };
  const result = scanArtifactsForLeaks(cases);
  const found = new Map();
  for (const finding of result.findings) found.set(finding.path, [...(found.get(finding.path) ?? []), finding.rule]);
  const expected = {
    'logs/anthropic.log': 'anthropic_api_key', 'logs/openai.log': 'openai_api_key', 'logs/github.log': 'github_token', 'logs/bearer.log': 'bearer_token',
    'logs/key.pem': 'private_key', 'logs/env.txt': 'env_secret', 'logs/db.log': 'url_credentials', 'report.json': 'email', 'server.log': 'phone_jp',
    'receipt.jpg': 'raw_jpeg', 'captures/today.png': 'raw_png', 'inline.json': 'embedded_image',
  };
  for (const [path, rule] of Object.entries(expected)) assert.ok(found.get(path)?.includes(rule), `${path}: ${found.get(path)}`);
  assert.equal(result.ok, false);
  // Findings and gate messages never contain the leaked values.
  const gate = runGate({ artifacts: { input: cases } });
  const printed = JSON.stringify(gate);
  for (const value of [fake.anthropic, fake.openai, fake.github, 'eyQ1'.repeat(8), 'live-value-123', 'hunter2secret', fake.email, fake.phone]) {
    assert.ok(!printed.includes(value), 'leaked value echoed');
  }
  assert.equal(gate.exitCode, 1);
  // Images are accepted only under explicitly permitted prefixes; redacted values and references are not leaks.
  assert.deepEqual(scanArtifactsForLeaks({ 'captures/today.png': fake.png }, { allowImages: ['captures'] }).findings, []);
  assert.equal(scanArtifactsForLeaks({ 'receipts/r.png': fake.png }, { allowImages: ['captures'] }).ok, false);
  assert.deepEqual(scanArtifactsForLeaks({ 'env.txt': 'API_KEY=\nGH_TOKEN=***\nSECRET_X="${{ secrets.X }}"\nDB_PASSWORD=<redacted>' }).findings, []);
  // Unscannable binaries fail closed.
  assert.equal(scanArtifactsForLeaks({ 'trace.zip': Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]) }).findings[0].rule, 'binary');
});

test('directories are walked without following links, and a missing path fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-gate-'));
  try {
    mkdirSync(join(dir, 'ci', 'nested'), { recursive: true });
    writeFileSync(join(dir, 'ci', 'browser.xml'), '<testsuite tests="1"/>');
    assert.deepEqual(scanArtifactsForLeaks(join(dir, 'ci')), { ok: true, scanned: 1, findings: [] });
    writeFileSync(join(dir, 'ci', 'nested', 'out.log'), `token ${fake.github}`);
    writeFileSync(join(dir, 'ci', 'nested', 'shot.png'), fake.png);
    const result = scanArtifactsForLeaks(join(dir, 'ci'));
    assert.deepEqual(result.findings.map(finding => `${finding.path}:${finding.rule}`), ['nested/out.log:github_token', 'nested/shot.png:raw_png']);
    assert.equal(result.findings[0].line, 1);
    assert.equal(scanArtifactsForLeaks(join(dir, 'absent')).findings[0].rule, 'missing');
    assert.equal(runGate({}).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- CLI ---------------------------------------------------------------------------------------------------------------------

test('the CLI exits non-zero on any violation and zero on clean evidence', () => {
  const script = fileURLToPath(new URL('./eval-gate.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'eval-gate-cli-'));
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  try {
    const runDir = join(dir, 'run'); mkdirSync(runDir);
    writeFileSync(join(runDir, 'ui-report.json'), JSON.stringify(uiReport()));
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(run()));
    writeFileSync(join(dir, 'ie-report.json'), JSON.stringify(ieReport()));
    writeFileSync(join(dir, 'clean.log'), 'all good');
    const clean = cli('--ui-run-dir', runDir, '--ie', join(dir, 'ie-report.json'), '--scan', join(dir, 'clean.log'));
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /eval-gate: passed/);

    const changed = uiReport(); changed.captures[0].screenshot.diff = null;
    writeFileSync(join(runDir, 'ui-report.json'), JSON.stringify(changed));
    assert.equal(cli('--ui-run-dir', runDir, '--baseline-update').status, 1);
    writeFileSync(join(dir, 'reviews.json'), JSON.stringify({ entries: [{ baseline_id: 'today-normal-390', reason: 'r', diff_summary: 'd', reviewed_by: 'CS-Kmkm' }] }));
    // Without the earlier baseline the update is refused (A09-3), with it or a declared bootstrap the review decides.
    assert.equal(cli('--ui-run-dir', runDir, '--baseline-update', '--review-manifest', join(dir, 'reviews.json')).status, 1);
    writeFileSync(join(dir, 'earlier.json'), JSON.stringify(uiReport()));
    assert.equal(cli('--ui-run-dir', runDir, '--baseline-update', '--review-manifest', join(dir, 'reviews.json'), '--ui-baseline', join(dir, 'earlier.json')).status, 0);
    assert.equal(cli('--ui-run-dir', runDir, '--baseline-update', '--review-manifest', join(dir, 'reviews.json'), '--baseline-bootstrap').status, 0, 'bootstrap: the one uncompared capture is reviewed');
    assert.equal(cli('--ui-run-dir', runDir, '--baseline-update', '--baseline-bootstrap').status, 1, 'bootstrap without its review');
    // The PR visual gate: a capture without a baseline image fails, a share outside 0..1 is a usage error.
    assert.equal(cli('--ui-run-dir', runDir, '--visual-threshold', '0.001').status, 1);
    assert.equal(cli('--ui-run-dir', runDir, '--visual-threshold', '2').status, 2);

    writeFileSync(join(dir, 'leak.log'), `using ${fake.anthropic}`);
    const leak = cli('--scan', join(dir, 'leak.log'), '--json');
    assert.equal(leak.status, 1);
    assert.ok(!leak.stdout.includes(fake.anthropic) && !leak.stderr.includes(fake.anthropic));
    assert.equal(JSON.parse(leak.stdout).violations[0].code, 'secret_anthropic_api_key');

    const unconfigured = ieReport(); unconfigured.systems_unevaluated = [{ name: 'openai', reason: 'not configured' }];
    writeFileSync(join(dir, 'ie-unconfigured.json'), JSON.stringify(unconfigured));
    assert.equal(cli('--ie', join(dir, 'ie-unconfigured.json')).status, 1);
    writeFileSync(join(dir, 'allow.json'), JSON.stringify({ ie: [{ check: 'system', system: 'openai', reason: 'no credentials offline' }] }));
    assert.equal(cli('--ie', join(dir, 'ie-unconfigured.json'), '--allowlist', join(dir, 'allow.json')).status, 0);
    assert.equal(cli('--ie', join(dir, 'ie-unconfigured.json'), '--allowlist', join(dir, 'allow.json'), '--require-system', 'openai').status, 1);

    assert.equal(cli('--ie', join(dir, 'absent.json')).status, 1, 'unreadable evidence fails');
    assert.equal(cli().status, 1, 'no evidence fails');
    assert.equal(cli('--unknown').status, 2, 'usage error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Workflow wiring (#231 A09) ----------------------------------------------------------------------------------------------

test('the public evaluation is manual-only and outside the Quality gate; failure evidence is leak-checked before upload', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/quality.yml', import.meta.url), 'utf8');
  const job = name => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z-]+:\n/)[0];
  const triggers = workflow.split(/^permissions:/m)[0];
  assert.match(triggers, /^      run_public_eval:\s*\r?\n(?:\s+#.*\r?\n|\s+description:.*\r?\n)*\s+type: boolean\s*\r?\n\s+default: false/m);
  assert.doesNotMatch(triggers, /^  (?:push|schedule|pull_request_target):/m);
  const publicEval = job('public-eval');
  assert.ok(publicEval, 'public-eval job present');
  assert.ok(publicEval.includes("if: github.event_name == 'workflow_dispatch' && inputs.run_public_eval == true"));
  assert.match(publicEval, /environment: public-eval/);
  assert.match(publicEval, /eval-gate\.mjs --scan/);
  assert.match(publicEval, /eval-gate\.mjs --ie-run-dir/);
  // The API key reaches only the model step; no other job sees evaluation credentials.
  assert.equal((workflow.match(/secrets\.LIFEPILOT_EVAL_OPENAI_API_KEY/g) ?? []).length, 1);
  for (const name of ['plan', 'checks', 'cold', 'quality-gate']) assert.doesNotMatch(job(name), /LIFEPILOT_EVAL_|secrets\./, name);
  // No job depends on it, and the required gate keeps exactly its needs.
  assert.doesNotMatch(workflow, /needs:[^\n]*public-eval/);
  assert.match(job('quality-gate'), /needs:\s*\[plan, checks, cold\]/);
  const checks = job('checks');
  const scan = checks.indexOf('id: evidence-leaks'), upload = checks.indexOf('name: Synthetic failure evidence\n');
  assert.ok(scan > 0 && upload > scan, 'leak check precedes the upload');
  assert.match(checks, /if: failure\(\) && steps\.evidence-leaks\.outcome == 'success'/);
});
