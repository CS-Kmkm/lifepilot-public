import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requirePlan } from './require-plan.mjs';

test('all required verification must succeed', () => {
  const plan = { deferred: false, checks: true, backup: true };
  assert.equal(requirePlan('success', plan, 'success', 'success'), true);
  for (const bad of ['failure', 'cancelled', 'skipped', '', undefined, 'unknown']) {
    assert.equal(requirePlan(bad, plan, 'success', 'success'), false);
    assert.equal(requirePlan('success', plan, bad, 'success'), false);
    assert.equal(requirePlan('success', plan, 'success', bad), false);
  }
});
test('only planned skips are accepted, including documentation and UI cases', () => {
  assert.equal(requirePlan('success', { deferred: false, checks: false, backup: false }, 'skipped', 'skipped'), true);
  assert.equal(requirePlan('success', { deferred: false, checks: true, backup: false }, 'success', 'skipped'), true);
  for (const bad of ['failure', 'cancelled', '', undefined, 'unknown', 'success']) {
    assert.equal(requirePlan('success', { deferred: false, checks: true, backup: false }, 'success', bad), false);
  }
});
test('malformed or absent planning evidence fails closed', () => {
  for (const plan of [undefined, null, {}, { deferred: false, checks: 'false', backup: false }, { deferred: false, checks: true }]) {
    assert.equal(requirePlan('success', plan, 'success', 'skipped'), false);
  }
});


test('Draft deferral cannot publish, even with successful job results', () => {
  for (const checks of ['success', 'skipped', 'failure', 'cancelled']) {
    for (const backup of ['success', 'skipped']) {
      assert.equal(requirePlan('success', { deferred: true, checks: false, backup: false }, checks, backup), false);
    }
  }
  assert.equal(requirePlan('success', { checks: false, backup: false }, 'skipped', 'skipped'), false);
  assert.equal(requirePlan('success', { deferred: 'false', checks: false, backup: false }, 'skipped', 'skipped'), false);
});
