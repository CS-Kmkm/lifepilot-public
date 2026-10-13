import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const dependencyOrCi = path => /^(package\.json|pnpm-lock\.yaml|\.npmrc|pnpm-workspace\.yaml|\.node-version|\.nvmrc)$/.test(path)
  || path.startsWith('.github/') || path.startsWith('scripts/ci/');
// Only explicitly non-executable documentation can bypass application checks.
const documentation = path => /^(?:[^/]+\.md|docs\/.*\.md|\.ai\/.*\.md)$/.test(path)
  || /^docs\/.*\.(png|jpg|jpeg|svg|webp)$/.test(path);
// Everything else is conservatively treated as a potential backup dependency.
const unrelatedToBackup = path => /^(src\/app\/|src\/components\/|public\/|tests\/browser\/)/.test(path);

export function planChanges(paths, full = false) {
  const cold = full || paths.length === 0 || paths.some(dependencyOrCi);
  const executable = paths.filter(path => !documentation(path) || dependencyOrCi(path));
  return {
    deferred: false,
    checks: full || paths.length === 0 || executable.length > 0,
    backup: full || paths.length === 0 || executable.some(path => !unrelatedToBackup(path)),
    matrix: { cache: cold ? ['cached', 'cold'] : ['cached'] },
  };
}

export function planEvent(eventName, event, cwd = process.cwd(), pushBase) {
  if (eventName === 'pull_request' && event.pull_request?.draft === true) {
    return { deferred: true, checks: false, backup: false, matrix: { cache: ['cached'] } };
  }
  if (eventName === 'schedule' || eventName === 'workflow_dispatch') return planChanges([], true);
  try {
    let range;
    const sha = value => {
      if (!/^[a-f0-9]{40}$/.test(value ?? '') || /^0+$/.test(value)) throw new Error('Missing comparison commit');
      return value;
    };
    if (eventName === 'pull_request') {
      range = `${sha(event.pull_request?.base?.sha)}...${sha(event.pull_request?.head?.sha)}`;
    } else if (eventName === 'push') {
      const baseline = sha(pushBase);
      const head = sha(event.after);
      execFileSync('git', ['merge-base', '--is-ancestor', baseline, head], { cwd, stdio: 'pipe' });
      range = `${baseline}..${head}`;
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

export async function lastSuccessfulPush(repository, token, fetchImpl = fetch) {
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !token) {
      console.warn('History unavailable: repository or workflow token missing.');
      return undefined;
    }
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/actions/workflows/quality.yml/runs?branch=main&event=push&status=success&per_page=1`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      console.warn(`History unavailable: GitHub HTTP ${response.status}.`);
      return undefined;
    }
    const data = await response.json();
    const baseline = data.workflow_runs?.[0]?.head_sha;
    if (!baseline) console.warn('History unavailable: no successful main push run.');
    else console.log(`Last successful main push: ${baseline}`);
    return baseline;
  } catch {
    console.warn('History unavailable: request or response parsing failed.');
    return undefined;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pushBase = process.env.GITHUB_EVENT_NAME === 'push'
    ? await lastSuccessfulPush(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN) : undefined;
  const plan = planEvent(process.env.GITHUB_EVENT_NAME, event, process.cwd(), pushBase);
  appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
  console.log(JSON.stringify(plan));
}
