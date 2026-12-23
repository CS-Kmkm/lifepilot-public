// PR UI gate evidence (#231 A09, X-6): turns the CI smoke's Playwright JSON report into the UI evaluation formats of
// docs/evaluation (ui-report.json lifepilot.eval.ui-report/v1, ui-report.html, run.json lifepilot.eval.run/v1) for the
// captures of tests/browser/lp2-a11y-smoke.spec.ts, and writes the job summary. Paths in the report are relative to the
// evidence directory, so the uploaded files carry no runner path. Nothing here decides pass or fail: eval-gate.mjs does.
//   node scripts/ci/ui-gate.mjs report --playwright-json <file> --dir <evidence dir> [--spec lp2-a11y-smoke.spec.ts] [--junit <file>]
//   node scripts/ci/ui-gate.mjs summary --dir <evidence dir> [--gate <eval-gate --json output>] [--artifact-url <url>]
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { summarizePlaywright } from '../eval/ui.mjs';
import { buildUiReport, renderUiReportHtml } from '../eval/report.mjs';
import { RUN_SCHEMA } from './eval-gate.mjs';

export const GATE_SPEC = 'lp2-a11y-smoke.spec.ts';
export const GATE_SUITE = Object.freeze({
  name: 'ci-ui-gate', specs: [`tests/browser/${GATE_SPEC}`], config: 'playwright.ci.config.ts', data_kind: 'synthetic', reference: 'docs/ci-quality-gates.md',
});

/** Keeps only the gate spec's suites of a Playwright JSON report (the smoke run holds every smoke spec). */
export function onlySpec(playwright, spec = GATE_SPEC) {
  const suites = (Array.isArray(playwright?.suites) ? playwright.suites : []).filter(suite => typeof suite?.file === 'string' && (suite.file === spec || suite.file.endsWith(`/${spec}`)));
  return { ...playwright, suites };
}

const relative = (file, folder) => (typeof file === 'string' && file ? `${folder}/${basename(file.replaceAll('\\', '/'))}` : file ?? null);

/** The report's screenshot paths, relative to the evidence directory (captures/, diffs/, baseline/). */
export function relativizeScreenshots(report) {
  for (const capture of report.captures) {
    const shot = capture.screenshot;
    if (!shot) continue;
    shot.file = relative(shot.file, 'captures');
    if (shot.diff) {
      shot.diff.compared_with = relative(shot.diff.compared_with, 'baseline');
      if (shot.diff.diff_file !== undefined) shot.diff.diff_file = relative(shot.diff.diff_file, 'diffs');
    }
  }
  for (const issue of report.issues) if (issue.screenshot) issue.screenshot = relative(issue.screenshot, 'captures');
  return report;
}

/**
 * Builds ui-report.json and run.json from the Playwright JSON report. The run passed only when the spec ran, every test
 * of it passed and none was skipped; a missing report or spec is a failed run with zero captures (never a pass).
 */
export function buildGateEvidence(playwright, { runId, now = new Date(), git = null, spec = GATE_SPEC } = {}) {
  const results = summarizePlaywright(onlySpec(playwright, spec), GATE_SUITE);
  const report = relativizeScreenshots(buildUiReport(results, { runId, seed: 229 }));
  const totals = results.totals;
  const passed = totals.tests > 0 && totals.unexpected === 0 && totals.skipped === 0 && totals.flaky === 0;
  const run = {
    schema: RUN_SCHEMA, run_id: runId, command: 'ci-ui-gate', options: { spec, config: GATE_SUITE.config }, status: passed ? 'passed' : 'failed', exit_code: passed ? 0 : 1,
    started_at: null, finished_at: now.toISOString(), git,
    environment: { os: process.platform, arch: process.arch, node: process.versions.node, ci: process.env.CI === 'true' },
    fixed: { timezone: 'Asia/Tokyo', seed: 229, viewports: ['360x800', '1440x900'], note: 'browser clock fixed to the seeded day 2105-04-01 12:00 JST; locale ja-JP; deviceScaleFactor 1; light; reduced motion' },
    steps: [{ name: 'playwright', status: passed ? 'passed' : 'failed', tests: totals }], results: { tests: totals }, errors: passed ? [] : [`${spec}: ${totals.tests} test(s), ${totals.unexpected} failed, ${totals.skipped} skipped, ${totals.flaky} flaky`],
  };
  return { report, run };
}

/** Markdown for the job summary: totals, axe, visual differences and the gate's violations (no page content). */
export function renderSummary(report, { gate = null, artifactUrl = null } = {}) {
  const lines = ['## UI gate (#231 A09)', ''];
  lines.push(`- captures: ${report.totals.captured} of ${report.totals.captures} (unevaluated or failed ${report.totals.unevaluated}); tests ${report.totals.tests?.tests ?? 0}, failed ${report.totals.tests?.unexpected ?? 0}, skipped ${report.totals.tests?.skipped ?? 0}`);
  const severe = report.captures.reduce((sum, capture) => sum + (capture.axe?.by_impact?.serious ?? 0) + (capture.axe?.by_impact?.critical ?? 0), 0);
  lines.push(`- axe serious/critical: ${severe}; rules seen: ${Object.entries(report.axe_rules ?? {}).map(([id, rule]) => `${id} (${rule.impact}, ${rule.captures})`).join(', ') || 'none'}`);
  const changed = report.captures.filter(capture => capture.screenshot?.diff && capture.screenshot.diff.same_bytes !== true);
  const missing = report.captures.filter(capture => !capture.screenshot?.diff);
  lines.push(`- visual: ${report.captures.length - changed.length - missing.length} identical, ${changed.length} different, ${missing.length} without a baseline image`);
  if (artifactUrl) lines.push(`- evidence (screenshots, diffs, ui-report.json/html, axe, JUnit; synthetic data, 7 days): ${artifactUrl}`);
  if (changed.length) {
    lines.push('', '| screen | changed pixels | size changed | diff image |', '| --- | --- | --- | --- |');
    for (const capture of changed) lines.push(`| ${basename(capture.screenshot.file ?? '')} | ${capture.screenshot.diff.changed_ratio ?? '—'} | ${capture.screenshot.diff.size_mismatch ? 'yes' : 'no'} | ${capture.screenshot.diff.diff_file ?? '—'} |`);
  }
  if (gate) {
    lines.push('', gate.ok ? '**eval-gate: passed**' : `**eval-gate: ${gate.violations.length} violation(s)**`);
    for (const violation of gate.violations.slice(0, 40)) lines.push(`- \`${violation.gate}/${violation.code}\` ${violation.message.replaceAll('|', '\\|')}`);
    if (gate.violations.length > 40) lines.push(`- … ${gate.violations.length - 40} more`);
  }
  return `${lines.join('\n')}\n`;
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

export function main(argv = process.argv.slice(2), { log = console.log, now = new Date() } = {}) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, strict: true, options: { 'playwright-json': { type: 'string' }, dir: { type: 'string' }, spec: { type: 'string' }, junit: { type: 'string' }, gate: { type: 'string' }, 'artifact-url': { type: 'string' }, 'run-id': { type: 'string' } } });
  if (!values.dir) throw new Error('--dir is required');
  if (command === 'report') {
    mkdirSync(values.dir, { recursive: true });
    let playwright = null;
    try { playwright = readJson(values['playwright-json']); } catch (error) { log(`no Playwright JSON report (${error.code ?? error.message}): the gate sees a failed run with no capture`); }
    const runId = values['run-id'] ?? `ci-${process.env.GITHUB_RUN_ID ?? 'local'}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}`;
    const git = { commit: process.env.GITHUB_SHA ?? null, ref: process.env.GITHUB_REF ?? null };
    const { report, run } = buildGateEvidence(playwright, { runId, now, git, spec: values.spec ?? GATE_SPEC });
    write(join(values.dir, 'ui-report.json'), report);
    write(join(values.dir, 'run.json'), run);
    writeFileSync(join(values.dir, 'ui-report.html'), renderUiReportHtml(report, null));
    if (values.junit && existsSync(values.junit)) copyFileSync(values.junit, join(values.dir, 'browser.xml'));
    log(`ui-gate: ${report.totals.captured} captures, run ${run.status} -> ${values.dir}`);
    return 0;
  }
  if (command === 'summary') {
    const report = readJson(join(values.dir, 'ui-report.json'));
    let gate = null;
    if (values.gate && existsSync(values.gate)) { try { gate = readJson(values.gate); } catch { gate = { ok: false, violations: [{ gate: 'config', code: 'gate_output_unreadable', message: values.gate }] }; } }
    const markdown = renderSummary(report, { gate, artifactUrl: values['artifact-url'] || null });
    writeFileSync(join(values.dir, 'summary.md'), markdown);
    if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, { flag: 'a' });
    log(markdown);
    return 0;
  }
  throw new Error(`unknown command ${command ?? ''}: report | summary`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
