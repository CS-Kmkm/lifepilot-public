import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planChanges, planEvent, lastSuccessfulRun } from './plan.mjs';

test('documentation and documentation images need only the planning gate', () => {
  assert.deepEqual(planChanges(['README.md', 'docs/ci.md', 'docs/diagram.svg']), {
    deferred: false, checks: false, backup: false, matrix: { cache: ['cached'] },
  });
});
test('UI changes retain production browser coverage but omit Windows recovery', () => {
  assert.deepEqual(planChanges(['src/app/page.tsx', 'README.md']), {
    deferred: false, checks: true, backup: false, matrix: { cache: ['cached'] },
  });
});
test('backup and shared dependency changes retain Windows verification', () => {
  for (const path of ['scripts/backup/run.ps1', 'src/contracts/domain.ts', 'src/platform/database/schema.ts',
    'src/modules/application/lifecycle.ts', 'src/modules/rules/time.ts', 'tests/new.test.ts', 'unknown.config',
    'src/content.md', 'tests/fixture.md']) {
    assert.equal(planChanges([path]).backup, true, path);
    assert.equal(planChanges([path]).checks, true, path);
  }
});
test('dependency and CI changes exercise both cache modes', () => {
  for (const path of ['package.json', 'pnpm-lock.yaml', '.npmrc', '.github/workflows/quality.yml',
    'scripts/ci/plan.mjs', '.github/new.md']) {
    assert.deepEqual(planChanges([path]).matrix.cache, ['cached', 'cold'], path);
    assert.equal(planChanges([path]).backup, true, path);
  }
});
test('scheduled, manual, missing and unknown comparisons run full verification', () => {
  for (const event of ['schedule', 'workflow_dispatch', 'push', 'pull_request', 'unknown']) {
    assert.deepEqual(planEvent(event, {}), planChanges([], true));
  }
  assert.deepEqual(planChanges([]), planChanges([], true));
});
test('weekly runs skip only when main matches the last successful weekly run', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(planEvent('schedule', {}, process.cwd(), sha, sha), {
    deferred: false, checks: false, backup: false, matrix: { cache: ['cached'] },
  });
  for (const [baseline, head] of [['b'.repeat(40), sha], [undefined, sha], [undefined, undefined], ['', '']]) {
    assert.deepEqual(planEvent('schedule', {}, process.cwd(), baseline, head), planChanges([], true));
  }
  assert.deepEqual(planEvent('workflow_dispatch', {}, process.cwd(), sha, sha), planChanges([], true));
});

test('Draft open, updates and conversion defer heavy verification without needing a diff', () => {
  for (const action of ['opened', 'synchronize', 'reopened', 'converted_to_draft']) {
    assert.deepEqual(planEvent('pull_request', { action, pull_request: { draft: true } }), {
      deferred: true, checks: false, backup: false, matrix: { cache: ['cached'] },
    });
  }
});
test('Git comparisons cover PR cumulative changes, push ranges, renames and unavailable commits', () => {
  const root = mkdtempSync(join(tmpdir(), 'lifepilot-ci-plan-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = () => { git('add', '-A'); git('-c', 'user.name=CI Test', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'fixture'); return git('rev-parse', 'HEAD'); };
  try {
    git('init');
    writeFileSync(join(root, 'README.md'), 'initial');
    const base = commit();
    writeFileSync(join(root, 'runtime.mjs'), 'export default 1;');
    const middle = commit();
    writeFileSync(join(root, 'README.md'), 'updated');
    const head = commit();
    assert.equal(planEvent('push', { before: middle, after: head }, root, middle).checks, false);
    // A failed/cancelled code push must still be checked by the subsequent documentation push.
    assert.equal(planEvent('push', { before: middle, after: head }, root, base).checks, true);
    assert.equal(planEvent('pull_request', { pull_request: { base: { sha: base }, head: { sha: head } } }, root).checks, true);
    for (const action of ['ready_for_review', 'synchronize', 'reopened']) {
      const ready = planEvent('pull_request', { action, pull_request: { draft: false, base: { sha: base }, head: { sha: head } } }, root);
      assert.equal(ready.deferred, false);
      assert.equal(ready.checks, true);
    }
    renameSync(join(root, 'runtime.mjs'), join(root, 'runtime.md'));
    const renamed = commit();
    assert.equal(planEvent('push', { before: head, after: renamed }, root, head).checks, true);
    assert.deepEqual(planEvent('push', { before: '0'.repeat(40), after: head }, root), planChanges([], true));
    assert.deepEqual(planEvent('push', { before: base, after: head }, root, 'f'.repeat(40)), planChanges([], true));
    assert.deepEqual(planEvent('push', { before: base, after: middle }, root, head), planChanges([], true));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('history lookup uses successful main runs of the same event and fails closed on unavailable history', async () => {
  const sha = 'a'.repeat(40);
  for (const eventName of ['push', 'schedule']) {
    const request = async (url, options) => {
      const query = new URL(url).searchParams;
      assert.equal(query.get('branch'), 'main');
      assert.equal(query.get('event'), eventName);
      assert.equal(query.get('status'), 'success');
      assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
      return { ok: true, json: async () => ({ workflow_runs: [{ head_sha: sha }] }) };
    };
    assert.equal(await lastSuccessfulRun('synthetic/repo', 'synthetic-token', eventName, request), sha);
    assert.equal(await lastSuccessfulRun('synthetic/repo', undefined, eventName, request), undefined);
  }
  for (const request of [
    async () => ({ ok: false }),
    async () => ({ ok: true, json: async () => ({ workflow_runs: [] }) }),
    async () => { throw new Error('Unavailable'); },
  ]) assert.equal(await lastSuccessfulRun('synthetic/repo', 'synthetic-token', 'push', request), undefined);
  const unused = async () => assert.fail('Unsupported events must not query history');
  assert.equal(await lastSuccessfulRun('synthetic/repo', 'synthetic-token', 'pull_request', unused), undefined);
});
