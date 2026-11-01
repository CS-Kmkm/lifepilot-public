import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planChanges, planEvent, lastSuccessfulRun, mergedHead, verifiedPullRequestRun } from './plan.mjs';

test('documentation and documentation images need only the planning gate', () => {
  assert.deepEqual(planChanges(['README.md', 'docs/ci.md', 'docs/diagram.svg']), {
    deferred: false, checks: false, cold: false,
  });
});
test('UI changes retain production browser coverage', () => {
  assert.deepEqual(planChanges(['src/app/page.tsx', 'README.md']), {
    deferred: false, checks: true, cold: false,
  });
});
test('code, test, unknown and non-documentation Markdown changes are checked', () => {
  for (const path of ['src/contracts/domain.ts', 'src/lp2/schema.ts', 'tests/new.test.ts', 'unknown.config',
    'src/content.md', 'tests/fixture.md']) {
    assert.equal(planChanges([path]).checks, true, path);
  }
});
test('dependency and CI changes add the fresh install, and nothing else does', () => {
  for (const path of ['package.json', 'pnpm-lock.yaml', '.npmrc', '.github/workflows/quality.yml',
    'scripts/ci/plan.mjs', '.github/new.md']) {
    assert.deepEqual(planChanges([path]), { deferred: false, checks: true, cold: true }, path);
  }
  assert.equal(planChanges(['src/lp2/schema.ts', 'tests/new.test.ts']).cold, false);
  assert.deepEqual(planChanges([], true), { deferred: false, checks: true, cold: true });
});
test('manual runs without history, retired and unknown events and missing comparisons run full verification', () => {
  for (const event of ['workflow_dispatch', 'push', 'schedule', 'pull_request', 'unknown']) {
    assert.deepEqual(planEvent(event, {}), planChanges([], true));
  }
  assert.deepEqual(planChanges([]), planChanges([], true));
});
test('a manual run skips only a commit the last successful manual run verified, unless everything is asked for', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(planEvent('workflow_dispatch', {}, process.cwd(), sha, sha), {
    deferred: false, checks: false, cold: false,
  });
  for (const [baseline, head] of [['b'.repeat(40), sha], [undefined, sha], [undefined, undefined], ['', '']]) {
    assert.deepEqual(planEvent('workflow_dispatch', {}, process.cwd(), baseline, head), planChanges([], true));
  }
  for (const full of [true, 'true']) {
    assert.deepEqual(planEvent('workflow_dispatch', { inputs: { full } }, process.cwd(), sha, sha), planChanges([], true));
  }
  assert.deepEqual(planEvent('workflow_dispatch', { inputs: { full: 'false' } }, process.cwd(), sha, sha).checks, false);
  // The retired weekly run has no history of its own any more.
  assert.deepEqual(planEvent('schedule', {}, process.cwd(), sha, sha), planChanges([], true));
});

test('Draft open, updates and conversion defer heavy verification without needing a diff', () => {
  for (const action of ['opened', 'synchronize', 'reopened', 'converted_to_draft']) {
    assert.deepEqual(planEvent('pull_request', { action, pull_request: { draft: true } }), {
      deferred: true, checks: false, cold: false,
    });
  }
});
test('Git comparisons cover PR cumulative changes, manual-run ranges, renames and unavailable commits', () => {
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
    assert.equal(planEvent('workflow_dispatch', {}, root, middle, head).checks, false);
    // A code change a failed or cancelled manual run left unverified is still checked by the next one.
    assert.equal(planEvent('workflow_dispatch', {}, root, base, head).checks, true);
    assert.equal(planEvent('pull_request', { pull_request: { base: { sha: base }, head: { sha: head } } }, root).checks, true);
    for (const action of ['ready_for_review', 'synchronize', 'reopened']) {
      const ready = planEvent('pull_request', { action, pull_request: { draft: false, base: { sha: base }, head: { sha: head } } }, root);
      assert.equal(ready.deferred, false);
      assert.equal(ready.checks, true);
    }
    renameSync(join(root, 'runtime.mjs'), join(root, 'runtime.md'));
    const renamed = commit();
    assert.equal(planEvent('workflow_dispatch', {}, root, head, renamed).checks, true);
    assert.deepEqual(planEvent('workflow_dispatch', {}, root, undefined, head), planChanges([], true));
    assert.deepEqual(planEvent('workflow_dispatch', {}, root, 'f'.repeat(40), head), planChanges([], true));
    assert.deepEqual(planEvent('workflow_dispatch', {}, root, head, middle), planChanges([], true));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('history lookup uses successful manual main runs and fails closed on unavailable history', async () => {
  const sha = 'a'.repeat(40);
  for (const eventName of ['workflow_dispatch']) {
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
  ]) assert.equal(await lastSuccessfulRun('synthetic/repo', 'synthetic-token', 'workflow_dispatch', request), undefined);
  const unused = async () => assert.fail('Unsupported events must not query history');
  for (const eventName of ['pull_request', 'push', 'schedule']) {
    assert.equal(await lastSuccessfulRun('synthetic/repo', 'synthetic-token', eventName, unused), undefined);
  }
});

test('a main merge reuses only the PR head it left unchanged, which already contained the previous main', () => {
  const root = mkdtempSync(join(tmpdir(), 'lifepilot-ci-merge-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const who = ['-c', 'user.name=CI Test', '-c', 'user.email=ci@example.invalid'];
  const commit = () => { git('add', '-A'); git(...who, 'commit', '-m', 'fixture'); return git('rev-parse', 'HEAD'); };
  const merge = branch => { git(...who, 'merge', '--no-ff', '-m', 'merge', branch); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-b', 'main');
    writeFileSync(join(root, 'a.mjs'), '1');
    const base = commit();
    // Up to date with main: the merge keeps the head's tree.
    git('switch', '-c', 'up-to-date');
    writeFileSync(join(root, 'b.mjs'), '1');
    const head = commit();
    git('switch', 'main');
    assert.equal(mergedHead(root, merge('up-to-date')), head);
    // Behind main: the merge takes main's other change, a tree no PR run tested.
    git('switch', '-c', 'behind', base);
    writeFileSync(join(root, 'c.mjs'), '1');
    commit();
    git('switch', 'main');
    writeFileSync(join(root, 'd.mjs'), '1');
    commit();
    assert.equal(mergedHead(root, merge('behind')), undefined);
    // No merge commit, or an unknown commit.
    writeFileSync(join(root, 'e.mjs'), '1');
    assert.equal(mergedHead(root, commit()), undefined);
    assert.equal(mergedHead(root, 'f'.repeat(40)), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a PR run is reused only when it succeeded with its full checks, and doubt runs everything again', async () => {
  const head = 'a'.repeat(40);
  const responses = (runs, jobs) => async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/actions/workflows/quality.yml/runs')) {
      assert.equal(searchParams.get('event'), 'pull_request');
      assert.equal(searchParams.get('status'), 'success');
      assert.equal(searchParams.get('head_sha'), head);
      return { ok: true, json: async () => ({ workflow_runs: runs }) };
    }
    return { ok: true, json: async () => ({ jobs: jobs[pathname.match(/runs\/(\d+)\/jobs/)[1]] ?? [] }) };
  };
  const checked = [{ name: 'Plan verification', conclusion: 'success' }, { name: 'Checks', conclusion: 'success' }];
  assert.equal(await verifiedPullRequestRun('synthetic/repo', 'token', head, responses([{ id: 7, head_sha: head, conclusion: 'success' }], { 7: checked })), 7);
  // A documentation-only or deferred run skipped its checks: it proves nothing about the tree.
  assert.equal(await verifiedPullRequestRun('synthetic/repo', 'token', head, responses([{ id: 8, head_sha: head, conclusion: 'success' }],
    { 8: [{ name: 'Checks', conclusion: 'skipped' }] })), undefined);
  assert.equal(await verifiedPullRequestRun('synthetic/repo', 'token', head, responses([{ id: 9, head_sha: 'b'.repeat(40), conclusion: 'success' }], { 9: checked })), undefined);
  assert.equal(await verifiedPullRequestRun('synthetic/repo', 'token', head, responses([], {})), undefined);
  for (const failing of [async () => ({ ok: false, status: 500 }), async () => { throw new Error('Unavailable'); }]) {
    assert.equal(await verifiedPullRequestRun('synthetic/repo', 'token', head, failing), undefined);
  }
  const unused = async () => assert.fail('No query without a token or a commit');
  assert.equal(await verifiedPullRequestRun('synthetic/repo', undefined, head, unused), undefined);
  assert.equal(await verifiedPullRequestRun('synthetic/repo', 'token', 'not-a-sha', unused), undefined);
});
