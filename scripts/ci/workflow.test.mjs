import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/quality.yml', import.meta.url), 'utf8');
const job = name => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z-]+:\n/)[0];

test('PR policy retains main targeting, state transitions and required gate wiring', () => {
  const pr = workflow.match(/^  pull_request:\s*\r?\n([\s\S]*?)^  (?:#|workflow_dispatch:)/m)?.[1];
  assert.ok(pr, 'PR trigger must be present');
  assert.match(pr, /^    branches:\s*\[main\]\s*$/m);
  const types = pr.match(/^    types:\s*\[([^\]]+)\]/m)?.[1].split(',').map(value => value.trim());
  for (const event of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft', 'labeled']) {
    assert.ok(types?.includes(event), `Missing ${event} trigger`);
  }
  // Title/body edits must not restart full verification.
  assert.ok(!types?.includes('edited'), 'edited trigger reruns full verification on title/body edits');
  assert.match(workflow, /group:.*github\.event_name.*github\.ref/);
  assert.match(workflow, /cancel-in-progress:\s*true/);
  const gate = job('quality-gate');
  assert.ok(gate, 'Required gate must be present');
  assert.match(gate, /name:\s*Quality gate/);
  assert.match(gate, /if:\s*always\(\)/);
  assert.match(gate, /needs:\s*\[plan, checks, cold\]/);
  for (const [binding, result] of [['PLAN_RESULT', 'plan'], ['CHECKS_RESULT', 'checks'], ['COLD_RESULT', 'cold']]) {
    assert.ok(gate.includes(binding + ': ${{ needs.' + result + '.result }}'), binding);
  }
  assert.ok(gate.includes('VERIFICATION_PLAN: ${{ needs.plan.outputs.plan }}'));
});

test('a PR runs only with the ci label, and the plan and the gate share that condition (#195)', () => {
  const label = "github.event_name != 'pull_request' || (contains(github.event.pull_request.labels.*.name, 'ci') && (github.event.action != 'labeled' || github.event.label.name == 'ci'))";
  assert.ok(job('plan').includes(`if: ${label}`), 'plan');
  assert.ok(job('quality-gate').includes(`if: always() && (${label})`), 'quality-gate');
  // A run started by another label skips everything, so it must not share (and cancel) the labeled run's group.
  assert.ok(workflow.includes("github.event.action == 'labeled' && github.event.label.name != 'ci' && format('-other-label-{0}', github.run_id)"));
});

test('the fresh install runs no tests, and no job keeps the pre-LP2 environment (#195)', () => {
  const cold = job('cold');
  assert.ok(cold, 'Fresh install job must be present');
  assert.match(cold, /fromJSON\(needs\.plan\.outputs\.plan\)\.cold/);
  assert.doesNotMatch(cold, /cache: pnpm|pnpm test|playwright/);
  const checks = job('checks');
  assert.match(checks, /cache: pnpm/);
  for (const name of ['LIFEPILOT_LP2_TEST_DATABASE_URL', 'LIFEPILOT_LP2_RESTORE_DATABASE_URL', 'LIFEPILOT_LP2_DATABASE_URL']) {
    assert.match(checks, new RegExp(`${name}: postgresql://[^\\s]+@127\\.0\\.0\\.1:5432/lifepilot_lp2_`), name);
  }
  for (const legacy of [/^\s+DATABASE_URL:/m, /LIFEPILOT_DATA_DIR/, /LIFEPILOT_TEST_DATABASE_URL/, /matrix/]) {
    assert.doesNotMatch(workflow, legacy, String(legacy));
  }
});

test('main runs only by hand when shipping, with a full option, and the browser step is the smoke (#195)', () => {
  const triggers = workflow.split(/^permissions:/m)[0];
  assert.doesNotMatch(triggers, /^  push:/m, 'no run on every main push');
  assert.doesNotMatch(triggers, /^  schedule:/m, 'no weekly run');
  assert.match(triggers, /^  workflow_dispatch:\s*\r?\n    inputs:\s*\r?\n      full:[\s\S]*?type: boolean[\s\S]*?default: false/m);
  const ci = readFileSync(new URL('../../playwright.ci.config.ts', import.meta.url), 'utf8');
  assert.match(ci, /testMatch: smokeSpecs/);
  const smoke = [...ci.matchAll(/^  "([\w-]+\.spec\.ts)",$/gm)].map(match => match[1]);
  assert.ok(smoke.length >= 3, 'smoke specs listed');
  // Measurement specs and specs that sign in through the UI many times stay out of the shared-server smoke.
  for (const heavy of ['lp2-acquisition-samples.spec.ts', 'lp2-operation-burden.spec.ts', 'lp2-menu-reach.spec.ts', 'lp2-time.spec.ts']) {
    assert.ok(!smoke.includes(heavy), heavy);
  }
  for (const spec of smoke) {
    assert.ok(readFileSync(new URL(`../../tests/browser/${spec}`, import.meta.url)), spec);
  }
});
