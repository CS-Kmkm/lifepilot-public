import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requirePlan } from './require-plan.mjs';

test('all required verification must succeed', () => {
  const plan = { deferred: false, checks: true };
  assert.equal(requirePlan('success', plan, 'success'), true);
  for (const bad of ['failure', 'cancelled', 'skipped', '', undefined, 'unknown']) {
    assert.equal(requirePlan(bad, plan, 'success'), false);
    assert.equal(requirePlan('success', plan, bad), false);
  }
});
test('only planned skips are accepted, including documentation cases', () => {
  assert.equal(requirePlan('success', { deferred: false, checks: false }, 'skipped'), true);
  for (const bad of ['failure', 'cancelled', '', undefined, 'unknown', 'success']) {
    assert.equal(requirePlan('success', { deferred: false, checks: false }, bad), false);
  }
});
test('malformed or absent planning evidence fails closed', () => {
  for (const plan of [undefined, null, {}, { deferred: false, checks: 'false' }, { deferred: false }]) {
    assert.equal(requirePlan('success', plan, 'success'), false);
  }
});


test('Draft deferral cannot publish, even with successful job results', () => {
  for (const checks of ['success', 'skipped', 'failure', 'cancelled']) {
    assert.equal(requirePlan('success', { deferred: true, checks: false }, checks), false);
  }
  assert.equal(requirePlan('success', { checks: false }, 'skipped'), false);
  assert.equal(requirePlan('success', { deferred: 'false', checks: false }, 'skipped'), false);
});
