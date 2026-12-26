import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGate } from './eval-gate.mjs';
import { buildGateEvidence, onlySpec, renderSummary } from './ui-gate.mjs';
import { baselineChanges, check, promote, promoteLedger } from './ui-baseline.mjs';

const codes = result => result.violations.map(violation => violation.code);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const png = seed => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, seed)]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/** A capture attachment of tests/browser/lp2-a11y-smoke.spec.ts as the runner writes it. */
const capture = (route, state, width, over = {}) => ({
  kind: 'capture', route, path: `/${route}`, state, width, height: 800, data_kind: 'synthetic', scenario: null, status: 'captured',
  layout: { page_overflow_px: 0, overflow_elements: 0, occluded_controls: 0, small_targets: 0 },
  axe: { engine: 'axe-core 4.14.0', violations: 0, by_impact: { critical: 0, serious: 0, moderate: 0, minor: 0 }, rules: [], incomplete: 0 },
  performance: null, cross_check: null, errors: [],
  screenshot: { file: `/home/runner/work/lifepilot/.ai/test-results/ui-gate/captures/${route}--${state}--${width}.png`, sha256: 'a'.repeat(64), diff: { compared_with: `/home/runner/work/x/tests/browser/eval/ui-baseline/captures/${route}--${state}--${width}.png`, same_bytes: true, size_mismatch: false, changed_ratio: 0 } },
  ...over,
});
const testOf = (title, status, values) => ({ title, ok: status === 'expected', tests: [{ status, projectName: '', results: [{ status: status === 'expected' ? 'passed' : status === 'skipped' ? 'skipped' : 'failed', duration: 10, attachments: values.map((value, index) => ({ name: `capture:${index}`, contentType: 'application/json', body: encode(value) })) }] }] });
const playwrightReport = (specs = {}) => ({
  config: { version: '1.63.0' },
  suites: [
    { title: 'lp2-a11y-smoke.spec.ts', file: 'lp2-a11y-smoke.spec.ts', specs: specs.gate ?? [testOf('ui gate: empty', 'expected', [capture('home', 'empty', 360), capture('home', 'empty', 1440)]), testOf('ui gate: normal', 'expected', [capture('home', 'normal', 360)])], suites: [] },
    { title: 'lp2-food.spec.ts', file: 'lp2-food.spec.ts', specs: [testOf('food', 'unexpected', [])], suites: [] },
  ],
});

test('the gate evidence covers the gate spec only, with paths relative to the evidence directory', () => {
  assert.deepEqual(onlySpec(playwrightReport()).suites.map(suite => suite.file), ['lp2-a11y-smoke.spec.ts']);
  const { report, run } = buildGateEvidence(playwrightReport(), { runId: 'ci-1-1', now: new Date('2026-12-23T00:00:00Z') });
  assert.equal(report.totals.captured, 3);
  assert.equal(report.totals.tests.tests, 2, 'the failing food spec is not the gate spec');
  assert.equal(run.status, 'passed');
  assert.equal(report.captures[0].screenshot.file, 'captures/home--empty--360.png');
  assert.equal(report.captures[0].screenshot.diff.compared_with, 'baseline/home--empty--360.png');
  assert.ok(!JSON.stringify(report).includes('/home/runner'), 'no runner path leaves the runner');
  assert.deepEqual(runGate({ ui: { report, run, visual: { threshold: 0.001 }, axeRules: true } }).violations, []);
  const summary = renderSummary(report, { gate: { ok: true, violations: [] }, artifactUrl: 'https://example.invalid/artifact' });
  assert.match(summary, /captures: 3 of 3/);
  assert.match(summary, /3 identical, 0 different, 0 without a baseline image/);
  assert.match(summary, /example\.invalid\/artifact/);
});

test('a failed, skipped or missing gate spec, an axe regression and a changed screen fail the gate', () => {
  const gate = evidence => runGate({ ui: { report: evidence.report, run: evidence.run, visual: { threshold: 0.001 }, axeRules: true } });
  // The spec never ran (or the JSON report is missing): a failed run with no capture.
  for (const missing of [null, { suites: [] }]) {
    const evidence = buildGateEvidence(missing, { runId: 'r' });
    assert.equal(evidence.run.status, 'failed');
    assert.ok(codes(gate(evidence)).includes('no_captures'));
  }
  // A capture that could not be shown is listed as unevaluated and fails; so does a skipped test.
  const failedCapture = buildGateEvidence(playwrightReport({ gate: [testOf('ui gate: empty', 'unexpected', [capture('home', 'empty', 360), { kind: 'capture', route: 'food', state: 'empty', width: 360, status: 'failed', reason: 'main never shown' }])] }), { runId: 'r' });
  assert.ok(codes(gate(failedCapture)).includes('capture_unevaluated'));
  assert.ok(codes(gate(failedCapture)).includes('status_not_passed'));
  const skipped = buildGateEvidence(playwrightReport({ gate: [testOf('ui gate: empty', 'expected', [capture('home', 'empty', 360)]), testOf('ui gate: normal', 'skipped', [])] }), { runId: 'r' });
  assert.ok(codes(gate(skipped)).includes('tests_skipped'));
  // Intentionally broken app behaviour: a serious axe rule, an unknown moderate rule, a changed and an unbaselined screen.
  const broken = buildGateEvidence(playwrightReport({ gate: [testOf('ui gate: empty', 'expected', [
    capture('home', 'empty', 360, { axe: { engine: 'axe-core 4.14.0', violations: 1, by_impact: { serious: 1 }, rules: [{ id: 'button-name', impact: 'serious', nodes: 1 }], incomplete: 0 } }),
    capture('records', 'empty', 360, { axe: { engine: 'axe-core 4.14.0', violations: 1, by_impact: { moderate: 1 }, rules: [{ id: 'region', impact: 'moderate', nodes: 4 }], incomplete: 0 } }),
    capture('food', 'empty', 360, { screenshot: { file: 'x/food--empty--360.png', sha256: 'b'.repeat(64), diff: { compared_with: 'y/food--empty--360.png', same_bytes: false, size_mismatch: false, changed_ratio: 0.03, diff_file: 'z/food--empty--360.png' } } }),
    capture('settings', 'empty', 360, { screenshot: { file: 'x/settings--empty--360.png', sha256: 'c'.repeat(64), diff: null } }),
  ])] }), { runId: 'r' });
  const found = codes(gate(broken));
  for (const code of ['axe_serious_or_critical', 'axe_new_violation', 'visual_changed', 'visual_baseline_missing']) assert.ok(found.includes(code), code);
  assert.equal(broken.report.captures[2].screenshot.diff.diff_file, 'diffs/food--empty--360.png');
  assert.match(renderSummary(broken.report), /\| food--empty--360\.png \| 0\.03 \| no \| diffs\/food--empty--360\.png \|/);
  // A screen of the committed baseline that is no longer captured is a coverage regression.
  const baseline = buildGateEvidence(playwrightReport(), { runId: 'b' }).report;
  const fewer = buildGateEvidence(playwrightReport({ gate: [testOf('ui gate: empty', 'expected', [capture('home', 'empty', 360)])] }), { runId: 'r' });
  assert.ok(codes(runGate({ ui: { report: fewer.report, run: fewer.run, baseline, visual: { threshold: 0.001 } } })).includes('capture_dropped'));
});

test('promote writes the candidate baseline with a ledger the gate refuses until it is reviewed', () => {
  const previous = { captures: [capture('home', 'empty', 360), capture('food', 'empty', 360)] };
  const next = { captures: [capture('home', 'empty', 360, { screenshot: { file: 'captures/home--empty--360.png', sha256: 'f'.repeat(64), diff: { same_bytes: false, size_mismatch: false, changed_ratio: 0.01 } } }), capture('records', 'empty', 360)] };
  assert.deepEqual(baselineChanges(previous, next).map(change => `${change.id}:${change.kind}`), ['home--empty--360:changed', 'records--empty--360:new', 'food--empty--360:removed']);
  const ledger = promoteLedger({ entries: [{ baseline_id: 'kept', sha256: 'k', reason: 'r', diff_summary: 'd', reviewed_by: 'x' }] }, baselineChanges(previous, next));
  assert.deepEqual(ledger.entries.map(entry => entry.baseline_id), ['food--empty--360', 'home--empty--360', 'kept', 'records--empty--360']);
  assert.equal(ledger.entries.find(entry => entry.baseline_id === 'food--empty--360').removed, true);
  assert.equal(ledger.entries.find(entry => entry.baseline_id === 'home--empty--360').sha256, 'f'.repeat(64));
  assert.match(ledger.entries.find(entry => entry.baseline_id === 'home--empty--360').diff_summary, /0\.01 of the pixels/);
  assert.equal(ledger.entries.find(entry => entry.baseline_id === 'kept').reason, 'r', 'reviewed entries of unchanged images stay');
});

test('check: bootstrap, reviewed images, an unreviewed change and a removal found in the git history', () => {
  const root = mkdtempSync(join(tmpdir(), 'ui-baseline-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const log = () => {};
  try {
    git('init', '-q'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'user.name', 'ci'); git('config', 'commit.gpgsign', 'false');
    const dir = join(root, 'baseline'), evidence = join(root, 'evidence');
    assert.equal(check(dir, { cwd: root, log }).summary.bootstrap_pending, true, 'no committed baseline: reported, the visual gate fails instead');
    const shoot = images => {
      rmSync(evidence, { recursive: true, force: true });
      mkdirSync(join(evidence, 'captures'), { recursive: true });
      const captures = Object.entries(images).map(([id, bytes]) => {
        writeFileSync(join(evidence, 'captures', `${id}.png`), bytes);
        const [route, state, width] = id.split('--');
        return capture(route, state, Number(width), { screenshot: { file: `captures/${id}.png`, sha256: sha(bytes), diff: null } });
      });
      const { report, run } = buildGateEvidence({ suites: [{ file: 'lp2-a11y-smoke.spec.ts', specs: [testOf('ui gate', 'expected', captures)], suites: [] }] }, { runId: 'ci-run' });
      writeFileSync(join(evidence, 'ui-report.json'), JSON.stringify(report));
      writeFileSync(join(evidence, 'run.json'), JSON.stringify(run));
    };
    const review = () => {
      const path = join(dir, 'review-manifest.json');
      const ledger = JSON.parse(readFileSync(path, 'utf8'));
      for (const entry of ledger.entries) if (!entry.reason) Object.assign(entry, { reason: 'looked at the image on the CI runner', reviewed_by: 'CS-Kmkm' });
      writeFileSync(path, JSON.stringify(ledger));
    };
    const commit = message => { git('add', '-A'); git('commit', '-q', '-m', message); };
    shoot({ 'home--empty--360': png(1), 'food--empty--360': png(2) });
    promote(evidence, dir, { log });
    // Bootstrap: the ledger entries are empty until reviewed.
    assert.ok(codes(check(dir, { cwd: root, log })).includes('review_invalid'));
    review();
    assert.deepEqual(check(dir, { cwd: root, log }).violations, []);
    commit('baseline');
    assert.deepEqual(check(dir, { cwd: root, log }).violations, []);
    // An image replaced by hand without the report and the ledger: refused.
    writeFileSync(join(dir, 'captures', 'home--empty--360.png'), png(9));
    assert.ok(codes(check(dir, { cwd: root, log })).includes('baseline_file_mismatch'));
    git('checkout', '--', '.');
    // A new run changes one screen and drops the other: the promotion needs reviews of both, the removal as removed.
    shoot({ 'home--empty--360': png(3) });
    promote(evidence, dir, { log });
    commit('update');
    assert.ok(codes(check(dir, { cwd: root, log })).includes('review_invalid'));
    review();
    commit('reviewed');
    const reviewed = check(dir, { cwd: root, log });
    assert.deepEqual(reviewed.violations, []);
    // The removed screen's entry deleted from the ledger: the history still knows it was a baseline.
    const ledger = JSON.parse(readFileSync(join(dir, 'review-manifest.json'), 'utf8'));
    ledger.entries = ledger.entries.filter(entry => entry.baseline_id !== 'food--empty--360');
    writeFileSync(join(dir, 'review-manifest.json'), JSON.stringify(ledger));
    commit('forget');
    assert.ok(check(dir, { cwd: root, log }).violations.some(violation => violation.code === 'baseline_update_unreviewed' && violation.message.includes('food--empty--360 (removed)')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CLIs exit non-zero on usage errors', () => {
  const script = name => fileURLToPath(new URL(`./${name}`, import.meta.url));
  assert.equal(spawnSync(process.execPath, [script('ui-baseline.mjs'), 'promote'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [script('ui-gate.mjs'), 'report'], { encoding: 'utf8' }).status, 2);
});

test('the PR Checks job runs the UI gate on its own database and uploads leak-checked evidence only', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/quality.yml', import.meta.url), 'utf8');
  const checks = workflow.split('\n  checks:\n')[1]?.split(/\n  [a-z-]+:\n/)[0];
  assert.ok(checks, 'checks job');
  assert.match(checks, /LIFEPILOT_LP2_UI_DATABASE_URL: postgresql:\/\/[^\s]+@127\.0\.0\.1:5432\/lifepilot_lp2_ui/);
  assert.match(checks, /CREATE DATABASE lifepilot_lp2_ui/);
  assert.match(checks, /fetch-depth: 0/);
  assert.match(checks, /node scripts\/ci\/ui-baseline\.mjs check/);
  const order = ['id: smoke', 'id: ui-report', 'id: ui-leaks', 'id: ui-upload', 'name: UI gate\n'].map(marker => checks.indexOf(marker));
  assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), `step order ${order}`);
  assert.match(checks, /eval-gate\.mjs --scan \.ai\/test-results\/ui-gate --allow-images captures --allow-images diffs/);
  assert.match(checks, /if: \$\{\{ !cancelled\(\) && steps\.ui-leaks\.outcome == 'success' \}\}/);
  const gate = checks.slice(checks.indexOf('name: UI gate\n'));
  for (const flag of ['--ui-run-dir', '--visual-threshold', '--axe-rules', '--allowlist', '--ui-baseline']) assert.ok(gate.includes(flag), flag);
  assert.match(gate, /exit "\$status"/);
  // The evidence is the gate's directory only: never the Playwright JSON, traces or server logs.
  const upload = checks.slice(checks.indexOf('id: ui-upload'), checks.indexOf('name: UI gate\n'));
  assert.match(upload, /path: \.ai\/test-results\/ui-gate\/\n/);
  assert.match(upload, /retention-days: 7/);
  const ci = readFileSync(new URL('../../playwright.ci.config.ts', import.meta.url), 'utf8');
  assert.match(ci, /"lp2-a11y-smoke\.spec\.ts"/);
  assert.match(ci, /trace: "off", video: "off", screenshot: "off"/);
  assert.match(ci, /LIFEPILOT_LP2_DATABASE_URL: uiGateDatabase/);
  // Only the gate's server runs on the synthetic day's clock.
  assert.equal(ci.match(/LIFEPILOT_UI_GATE_CLOCK/g).length, 1);
  const allowlist = JSON.parse(readFileSync(new URL('../../tests/browser/eval/ui-baseline/axe-allowlist.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(allowlist.ui), 'axe allowlist { ui: [...] }');
  for (const entry of allowlist.ui) assert.ok(entry.check === 'axe_rule' && entry.rule && entry.reason?.trim(), JSON.stringify(entry));
});
