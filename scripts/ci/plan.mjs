import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const dependencyOrCi = path => /^(package\.json|pnpm-lock\.yaml|\.npmrc|pnpm-workspace\.yaml|\.node-version|\.nvmrc)$/.test(path)
  || path.startsWith('.github/') || path.startsWith('scripts/ci/');
// Only explicitly non-executable documentation can bypass application checks.
const documentation = path => /^(?:[^/]+\.md|docs\/.*\.md|\.ai\/.*\.md)$/.test(path)
  || /^docs\/.*\.(png|jpg|jpeg|svg|webp)$/.test(path);
const nothing = { deferred: false, checks: false, cold: false };

/**
 * `checks`: the verification on the cached runner. `cold`: a fresh install, typecheck and build without the pnpm cache
 * (#195), which only an install problem the cache hides can fail, so it runs for dependency and CI changes and on a full
 * run, never the tests a second time.
 */
export function planChanges(paths, full = false) {
  const executable = paths.filter(path => !documentation(path) || dependencyOrCi(path));
  return {
    deferred: false,
    checks: full || paths.length === 0 || executable.length > 0,
    cold: full || paths.length === 0 || paths.some(dependencyOrCi),
  };
}

/** A manual run asked for everything (the `full` input), whatever changed since the last verification. */
export const fullRequested = event => event?.inputs?.full === true || event?.inputs?.full === 'true';

/**
 * CI runs only by hand when shipping, and on PRs labeled `ci` (#195). A manual run verifies what changed since the last
 * successful manual run on main (`baseline`), and repeats nothing when that run already verified this commit.
 */
export function planEvent(eventName, event, cwd = process.cwd(), baseline, head) {
  if (eventName === 'pull_request' && event.pull_request?.draft === true) {
    return { deferred: true, checks: false, cold: false };
  }
  if (eventName === 'workflow_dispatch' && fullRequested(event)) return planChanges([], true);
  if (eventName === 'workflow_dispatch' && /^[a-f0-9]{40}$/.test(head ?? '') && baseline === head) {
    console.log('Commit already verified by the last successful manual run; skipping verification.');
    return nothing;
  }
  try {
    let range;
    const sha = value => {
      if (!/^[a-f0-9]{40}$/.test(value ?? '') || /^0+$/.test(value)) throw new Error('Missing comparison commit');
      return value;
    };
    if (eventName === 'pull_request') {
      range = `${sha(event.pull_request?.base?.sha)}...${sha(event.pull_request?.head?.sha)}`;
    } else if (eventName === 'workflow_dispatch') {
      const from = sha(baseline);
      const to = sha(head);
      execFileSync('git', ['merge-base', '--is-ancestor', from, to], { cwd, stdio: 'pipe' });
      range = `${from}..${to}`;
    } else {
      throw new Error('Unsupported event');
    }
    // Disabling rename detection includes both old and new paths, including deletions.
    const paths = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', range, '--'], { cwd, encoding: 'utf8' })
      .split('\0').filter(Boolean);
    return planChanges(paths);
  } catch {
    console.warn('Comparison unavailable; running full verification.');
    return planChanges([], true);
  }
}

/**
 * The PR head a main merge commit can reuse (#195): its second parent, when the merge changed nothing in it (same tree)
 * and it already contained main's previous commit. A PR run tests the merge of its head into the base of its time,
 * which is then that head's own tree, so the same tree was verified. Anything else (no merge, a merge that took other
 * main changes, unreadable history) has none.
 */
export function mergedHead(cwd, head) {
  try {
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const parents = git('rev-list', '--parents', '-n', '1', head).split(' ').slice(1);
    if (parents.length !== 2) return undefined;
    const [previous, merged] = parents;
    if (git('rev-parse', `${head}^{tree}`) !== git('rev-parse', `${merged}^{tree}`)) return undefined;
    execFileSync('git', ['merge-base', '--is-ancestor', previous, merged], { cwd, stdio: 'pipe' });
    return merged;
  } catch {
    return undefined;
  }
}

const api = (token, fetchImpl) => async path => {
  const response = await fetchImpl(`https://api.github.com/repos/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
  return response.json();
};

export async function lastSuccessfulRun(repository, token, eventName, fetchImpl = fetch) {
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !token || eventName !== 'workflow_dispatch') {
      console.warn('History unavailable: repository, workflow token or supported event missing.');
      return undefined;
    }
    const data = await api(token, fetchImpl)(`${repository}/actions/workflows/quality.yml/runs?branch=main&event=${eventName}&status=success&per_page=1`);
    const baseline = data.workflow_runs?.[0]?.head_sha;
    if (!baseline) console.warn(`History unavailable: no successful main ${eventName} run.`);
    else console.log(`Last successful main ${eventName}: ${baseline}`);
    return baseline;
  } catch (error) {
    console.warn(`History unavailable: ${error instanceof Error && error.message.startsWith('GitHub HTTP') ? error.message : 'request or response parsing failed'}.`);
    return undefined;
  }
}

/**
 * A successful PR run of that head whose full checks ran and succeeded; a run that skipped them (documentation only, or
 * a draft) proves nothing about the tree. Fails closed: any doubt runs the verification again.
 */
export async function verifiedPullRequestRun(repository, token, headSha, fetchImpl = fetch) {
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !token || !/^[a-f0-9]{40}$/.test(headSha ?? '')) return undefined;
    const get = api(token, fetchImpl);
    const runs = (await get(`${repository}/actions/workflows/quality.yml/runs?event=pull_request&status=success&head_sha=${headSha}&per_page=5`)).workflow_runs ?? [];
    for (const run of runs) {
      if (run.head_sha !== headSha || run.conclusion !== 'success') continue;
      const jobs = (await get(`${repository}/actions/runs/${run.id}/jobs?per_page=20`)).jobs ?? [];
      if (jobs.some(job => job.name === 'Checks' && job.conclusion === 'success')) return run.id;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const eventName = process.env.GITHUB_EVENT_NAME;
  const repository = process.env.GITHUB_REPOSITORY, token = process.env.GH_TOKEN, head = process.env.GITHUB_SHA;
  let plan;
  const merged = eventName === 'workflow_dispatch' && !fullRequested(event) ? mergedHead(process.cwd(), head) : undefined;
  const reused = merged ? await verifiedPullRequestRun(repository, token, merged) : undefined;
  if (reused) {
    console.log(`Same tree as PR head ${merged}, verified by run ${reused}; skipping verification.`);
    plan = nothing;
  } else {
    const baseline = eventName === 'workflow_dispatch' && !fullRequested(event) ? await lastSuccessfulRun(repository, token, eventName) : undefined;
    plan = planEvent(eventName, event, process.cwd(), baseline, head);
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
  console.log(JSON.stringify(plan));
}
