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
  assert.match(gate, /needs:\s*\[plan, checks, windows-backup\]/);
  for (const [binding, result] of [['PLAN_RESULT', 'plan'], ['CHECKS_RESULT', 'checks'], ['BACKUP_RESULT', 'windows-backup']]) {
    assert.ok(gate.includes(binding + ': ${{ needs.' + result + '.result }}'));
  }
  assert.ok(gate.includes('VERIFICATION_PLAN: ${{ needs.plan.outputs.plan }}'));
});
