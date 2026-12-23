// Committed visual baseline of the PR UI gate (#231 A09-2/A09-3): tests/browser/eval/ui-baseline/ holds the reviewed
// screenshots made on the CI runner (captures/<id>.png), the report they came from (ui-report.json, run.json), the axe
// allowlist and review-manifest.json, the ledger that approves every image at its sha256 (baseline_id, sha256, reason,
// diff_summary, reviewed_by; a removed image keeps an entry with removed: true). Nothing updates it on its own.
//   promote --from <ui-evidence dir> [--to <baseline dir>]   copy a CI run's captures in as the candidate baseline and
//       add a ledger entry (reason and reviewed_by empty) for every new, changed or removed image; the gate refuses it
//       until a reviewer fills them in.
//   check [--dir <baseline dir>]   every run: the images, the report and the ledger agree, and every image that any
//       earlier committed version of the report had and this one lacks is reviewed as removed (git history; a shallow
//       clone fails closed). No committed baseline yet: reported, exit 0 (the visual gate then fails per capture).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { UI_REPORT_SCHEMA, baselineId, imageHashes, runGate } from './eval-gate.mjs';

export const BASELINE_DIR = 'tests/browser/eval/ui-baseline';
export const LEDGER_SCHEMA = 'lifepilot.ci.ui-baseline-reviews/v1';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** What changed between two baseline reports, by baseline id: new, changed (sha256), removed. */
export function baselineChanges(previous, next) {
  const before = new Map((previous?.captures ?? []).map(capture => [baselineId(capture), capture]));
  const after = new Map((next?.captures ?? []).map(capture => [baselineId(capture), capture]));
  const changes = [];
  for (const [id, capture] of after) {
    const old = before.get(id);
    if (!old) changes.push({ id, kind: 'new', sha256: capture.screenshot?.sha256 ?? null, diff: capture.screenshot?.diff ?? null });
    else if (old.screenshot?.sha256 !== capture.screenshot?.sha256) changes.push({ id, kind: 'changed', sha256: capture.screenshot?.sha256 ?? null, diff: capture.screenshot?.diff ?? null });
  }
  for (const id of before.keys()) if (!after.has(id)) changes.push({ id, kind: 'removed', sha256: null, diff: null });
  return changes;
}

const summaryOf = change => {
  if (change.kind === 'removed') return 'removed: the screen is no longer captured';
  if (change.kind === 'new' && !change.diff) return 'new baseline image (no earlier image)';
  const diff = change.diff;
  if (!diff) return `${change.kind}: not compared`;
  return diff.size_mismatch ? `${change.kind}: page size changed` : `${change.kind}: ${diff.changed_ratio} of the pixels differ (diff image in the evidence artifact: diffs/${change.id}.png)`;
};

/**
 * Ledger after a promotion: entries of unchanged images stay; a new or changed image gets a fresh entry at its sha256,
 * a removed one an entry with removed: true. Fresh entries have empty reason and reviewed_by: the gate refuses them
 * until a reviewer fills them in.
 */
export function promoteLedger(ledger, changes) {
  const entries = new Map((ledger?.entries ?? []).map(entry => [entry.baseline_id, entry]));
  for (const change of changes) {
    entries.set(change.id, change.kind === 'removed'
      ? { baseline_id: change.id, removed: true, diff_summary: summaryOf(change), reason: '', reviewed_by: '' }
      : { baseline_id: change.id, sha256: change.sha256, diff_summary: summaryOf(change), reason: '', reviewed_by: '' });
  }
  return { schema: LEDGER_SCHEMA, note: 'One entry per baseline image (sha256) or removed image. Fill reason and reviewed_by only after looking at the image and its diff (docs/ci-quality-gates.md).', entries: [...entries.values()].sort((a, b) => a.baseline_id.localeCompare(b.baseline_id)) };
}

export function promote(from, to = BASELINE_DIR, { log = console.log } = {}) {
  const report = readJson(join(from, 'ui-report.json'));
  if (report?.schema !== UI_REPORT_SCHEMA) throw new Error(`${from}/ui-report.json is not ${UI_REPORT_SCHEMA}`);
  const previous = existsSync(join(to, 'ui-report.json')) ? readJson(join(to, 'ui-report.json')) : null;
  const ledger = existsSync(join(to, 'review-manifest.json')) ? readJson(join(to, 'review-manifest.json')) : null;
  const changes = baselineChanges(previous, report);
  mkdirSync(join(to, 'captures'), { recursive: true });
  for (const name of readdirSync(join(to, 'captures'))) if (name.endsWith('.png')) rmSync(join(to, 'captures', name));
  for (const capture of report.captures) {
    const id = baselineId(capture);
    copyFileSync(join(from, 'captures', `${id}.png`), join(to, 'captures', `${id}.png`));
  }
  write(join(to, 'ui-report.json'), report);
  if (existsSync(join(from, 'run.json'))) copyFileSync(join(from, 'run.json'), join(to, 'run.json'));
  write(join(to, 'review-manifest.json'), promoteLedger(ledger, changes));
  log(`promoted ${report.captures.length} captures into ${to}: ${changes.length} change(s) to review (${changes.map(change => `${change.id} ${change.kind}`).join(', ') || 'none'})`);
  return changes;
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

/** Every earlier committed version of the baseline report, oldest first (empty when it was never committed). */
export function historicalReports(file, cwd = process.cwd()) {
  if (git(['rev-parse', '--is-shallow-repository'], cwd).trim() === 'true') throw new Error('shallow clone: the baseline history is unavailable (checkout with fetch-depth: 0)');
  const path = relative(git(['rev-parse', '--show-toplevel'], cwd).trim(), resolve(cwd, file)).replaceAll('\\', '/');
  try { git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd); } catch { return []; } // no commit yet: no history
  const commits = git(['log', '--format=%H', '--', path], cwd).split('\n').filter(Boolean).reverse();
  return commits.flatMap(commit => { try { return [JSON.parse(git(['show', `${commit}:${path}`], cwd))]; } catch { return []; } });
}

/** All captures any earlier version had, the latest version of each: the "earlier baseline" of a removal check. */
export function unionOf(reports) {
  const captures = new Map();
  for (const report of reports) for (const capture of report?.captures ?? []) captures.set(baselineId(capture), capture);
  return { schema: UI_REPORT_SCHEMA, run_id: 'history', captures: [...captures.values()] };
}

export function check(dir = BASELINE_DIR, { cwd = process.cwd(), log = console.log } = {}) {
  const reportPath = join(dir, 'ui-report.json');
  if (!existsSync(reportPath)) {
    log(`no committed UI baseline in ${dir}: bootstrap pending, every capture of the visual gate fails as visual_baseline_missing`);
    return { ok: true, exitCode: 0, violations: [], summary: { bootstrap_pending: true } };
  }
  const errors = [];
  let history;
  try { history = historicalReports(reportPath, cwd); } catch (error) { errors.push({ gate: 'ui', code: 'history_unavailable', message: error.message }); history = []; }
  const ledgerPath = join(dir, 'review-manifest.json');
  let ledger = null;
  try { ledger = readJson(ledgerPath); } catch (error) { errors.push({ gate: 'ui', code: 'evidence_unreadable', message: `${ledgerPath}: ${error.code ?? 'invalid JSON'}` }); }
  const report = readJson(reportPath);
  const run = existsSync(join(dir, 'run.json')) ? readJson(join(dir, 'run.json')) : undefined;
  // The committed version is part of the history once committed; removals are what earlier versions had and it lacks.
  const earlier = history.length ? unionOf(history) : undefined;
  const result = runGate({
    errors,
    ui: {
      report, ...(run ? { run } : {}), baselineUpdate: true, reviewLedger: true,
      ...(earlier ? { baseline: earlier } : { baselineBootstrap: true }),
      baselineFiles: imageHashes(join(dir, 'captures'), errors), reviews: Array.isArray(ledger?.entries) ? ledger.entries : [],
    },
  });
  for (const violation of result.violations) console.error(`ui-baseline ${violation.gate}/${violation.code}: ${violation.message}`);
  log(result.ok ? `ui-baseline: ${report.captures?.length ?? 0} reviewed baseline images` : `ui-baseline: ${result.violations.length} violation(s)`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    const { values } = parseArgs({ args: rest, strict: true, options: { from: { type: 'string' }, to: { type: 'string' }, dir: { type: 'string' } } });
    if (command === 'promote') {
      if (!values.from) throw new Error('promote needs --from <ui-evidence dir>');
      promote(values.from, values.to ?? BASELINE_DIR);
      process.exitCode = 0;
    } else if (command === 'check') process.exitCode = check(values.dir ?? BASELINE_DIR).exitCode;
    else throw new Error('usage: node scripts/ci/ui-baseline.mjs promote --from <dir> [--to <dir>] | check [--dir <dir>]');
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
