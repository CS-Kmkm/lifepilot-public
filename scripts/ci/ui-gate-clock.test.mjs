import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { UI_GATE_NOW, shiftedDate } from './ui-gate-clock.mjs';

const near = (actual, expected) => assert.ok(actual - expected >= 0 && actual - expected < 5_000, `${actual} is not just after ${expected}`);

test('the shifted Date starts at the given time and leaves explicit dates alone', () => {
  const start = Date.parse(UI_GATE_NOW), Shifted = shiftedDate(UI_GATE_NOW);
  near(Shifted.now(), start); near(new Shifted().getTime(), start);
  assert.match(Shifted(), /2105/);
  assert.equal(new Shifted('2026-12-26T00:00:00Z').getTime(), Date.UTC(2026, 11, 26));
  assert.equal(new Shifted(2026, 0, 2).getTime(), new Date(2026, 0, 2).getTime());
  assert.equal(Shifted.UTC(2026, 0, 1), Date.UTC(2026, 0, 1));
  assert.ok(new Shifted() instanceof Date && new Date() instanceof Shifted);
  class Sub extends Shifted {}
  near(new Sub().getTime(), start); assert.ok(new Sub() instanceof Sub);
  assert.throws(() => shiftedDate('no time'), /not a time/);
});

test('the shifted Date runs on', async () => {
  const Shifted = shiftedDate(UI_GATE_NOW), before = Shifted.now();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(Shifted.now() - before >= 20);
});

test('a process takes the clock only when asked for by name', () => {
  const year = env => execFileSync(process.execPath, ['--import', new URL('./ui-gate-clock.mjs', import.meta.url).href, '-p', 'new Date().getUTCFullYear()'], { env: { ...process.env, ...env }, encoding: 'utf8' }).trim();
  assert.equal(year({ LIFEPILOT_UI_GATE_CLOCK: '1' }), '2105');
  assert.equal(year({ LIFEPILOT_UI_GATE_CLOCK: '' }), String(new Date().getUTCFullYear()));
});
