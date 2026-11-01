import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('PR policy retains main targeting, state transitions and required gate wiring', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/quality.yml', import.meta.url), 'utf8');
  const pr = workflow.match(/^  pull_request:\s*\r?\n([\s\S]*?)^  push:/m)?.[1];
  assert.ok(pr, 'PR trigger must be present');
  assert.match(pr, /^    branches:\s*\[main\]\s*$/m);
  const types = pr.match(/^    types:\s*\[([^\]]+)\]/m)?.[1].split(',').map(value => value.trim());
  for (const event of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) {
    assert.ok(types?.includes(event), `Missing ${event} trigger`);
  }
  // Title/body edits must not restart full verification.
  assert.ok(!types?.includes('edited'), 'edited trigger reruns full verification on title/body edits');
  assert.match(workflow, /group:.*github\.event_name.*github\.ref/);
  assert.match(workflow, /cancel-in-progress:\s*true/);
  const gate = workflow.split('  quality-gate:')[1];
  assert.ok(gate, 'Required gate must be present');
  assert.match(gate, /name:\s*Quality gate/);
  assert.match(gate, /if:\s*always\(\)/);
  assert.match(gate, /needs:\s*\[plan, checks\]/);
  for (const [binding, result] of [['PLAN_RESULT', 'plan'], ['CHECKS_RESULT', 'checks']]) {
    assert.ok(gate.includes(binding + ': ${{ needs.' + result + '.result }}'));
  }
  assert.ok(gate.includes('VERIFICATION_PLAN: ${{ needs.plan.outputs.plan }}'));
});

test('the checks run against synthetic LP2 databases, and no job keeps the pre-LP2 environment (#195)', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/quality.yml', import.meta.url), 'utf8');
  const checks = workflow.split('\n  checks:\n')[1]?.split('\n  quality-gate:\n')[0];
  for (const name of ['LIFEPILOT_LP2_TEST_DATABASE_URL', 'LIFEPILOT_LP2_RESTORE_DATABASE_URL', 'LIFEPILOT_LP2_DATABASE_URL']) {
    assert.match(checks, new RegExp(`${name}: postgresql://[^\\s]+@127\\.0\\.0\\.1:5432/lifepilot_lp2_`), name);
  }
  for (const legacy of [/^\s+DATABASE_URL:/m, /LIFEPILOT_DATA_DIR/, /LIFEPILOT_TEST_DATABASE_URL/]) {
    assert.doesNotMatch(workflow, legacy, String(legacy));
  }
});
