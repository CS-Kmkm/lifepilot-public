// A09 evaluation quality gate (#231): deterministic, offline checks of evaluation evidence (docs/evaluation) before it
// counts as a pass or leaves the runner as an artifact. Nothing here runs an evaluation, a model or the network.
// Every check fails closed: missing, skipped or unevaluated evidence is never a pass unless an allowlist entry names it
// with a reason. Leak findings never print the matched value, only a masked preview.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const UI_REPORT_SCHEMA = 'lifepilot.eval.ui-report/v1';
export const IE_REPORT_SCHEMA = 'lifepilot.eval.ie-report/v1';
export const RUN_SCHEMA = 'lifepilot.eval.run/v1';

/**
 * Built-in exemptions, each with its reason. The capture suite runs no axe on the `loading` state by design
 * (tests/browser/eval/capture.eval.ts); every settled state of the same screen is checked.
 */
export const DEFAULT_UI_ALLOWLIST = Object.freeze([
  Object.freeze({ check: 'axe', state: 'loading', reason: 'the loading skeleton is transient; capture.eval.ts runs axe on every settled state of the same screen' }),
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isInteger(value) && value >= 0;
const text = value => typeof value === 'string' && value.trim().length > 0;
const where = subject => Object.entries(subject).filter(([key]) => key !== 'check').map(([key, value]) => `${key}=${value}`).join(' ');

/**
 * An allowlist entry names what it exempts with at least one selector (any key but `reason`) and a non-empty reason; it
 * matches a subject whose fields equal every selector. Malformed entries are violations, never wildcards.
 */
export function checkAllowlist(entries, gate) {
  const valid = [], violations = [];
  if (entries != null && !Array.isArray(entries)) return { valid, violations: [{ gate, code: 'allowlist_invalid', message: 'the allowlist must be a list' }] };
  for (const [index, entry] of (entries ?? []).entries()) {
    const selectors = isObject(entry) ? Object.keys(entry).filter(key => key !== 'reason') : [];
    const validSelectors = selectors.every(key => ['string', 'number', 'boolean'].includes(typeof entry[key]));
    if (!isObject(entry) || !text(entry.reason) || selectors.length === 0 || !validSelectors) {
      violations.push({ gate, code: 'allowlist_invalid', message: `allowlist entry ${index} needs at least one primitive selector and a non-empty reason` });
    } else valid.push(entry);
  }
  return { valid, violations };
}

const allowedBy = (allowlist, subject) => allowlist.find(entry =>
  Object.entries(entry).every(([key, value]) => key === 'reason' || (Object.hasOwn(subject, key) && subject[key] !== undefined && String(subject[key]) === String(value))));

/** Validates run.json: the run passed, its id matches the report, and no step was skipped unless allowlisted. */
function checkRun(run, reportRunId, gate, allowlist, violations, allowed) {
  if (!isObject(run) || run.schema !== RUN_SCHEMA) {
    violations.push({ gate, code: 'run_schema_invalid', message: `run record must be ${RUN_SCHEMA}` });
    return undefined;
  }
  if (run.status !== 'passed' || run.exit_code !== 0) {
    violations.push({ gate, code: 'status_not_passed', message: `run ${run.run_id ?? '?'} is ${run.status ?? 'missing'} (exit ${run.exit_code ?? 'missing'})` });
  }
  if (reportRunId != null && run.run_id != null && reportRunId !== run.run_id) {
    violations.push({ gate, code: 'run_mismatch', message: `report run ${reportRunId} is not run record ${run.run_id}` });
  }
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    if (step?.status === 'passed') continue;
    const subject = { check: 'step', step: step?.name };
    if (step?.status === 'skipped' && consider(allowlist, subject, allowed)) continue;
    violations.push({ gate, code: step?.status === 'skipped' ? 'step_skipped' : 'step_not_passed', message: `step ${step?.name ?? '?'} is ${step?.status ?? 'missing'}` });
  }
  return run.status;
}

/** Records an allowlisted exemption (with its reason, for the summary) or returns false. */
function consider(allowlist, subject, allowed) {
  const entry = allowedBy(allowlist, subject);
  if (entry) allowed.push({ ...subject, reason: entry.reason });
  return Boolean(entry);
}

const severeAxe = axe => {
  const byImpact = isObject(axe?.by_impact) ? axe.by_impact : {};
  const counted = (byImpact.serious ?? 0) + (byImpact.critical ?? 0);
  const rules = (Array.isArray(axe?.rules) ? axe.rules : []).filter(rule => ['serious', 'critical'].includes(rule?.impact));
  // A rule list that disagrees with the impact counts is not trusted to be zero.
  return { severe: Math.max(Number.isFinite(counted) ? counted : 0, rules.length), rules: rules.map(rule => rule.id) };
};
const captureKey = capture => `${capture?.route}|${capture?.state}|${capture?.width}|${capture?.data_kind}`;
const screenKey = capture => `${capture?.route}|${capture?.state}|${capture?.width}`;

/** The baseline a capture belongs to: its screenshot name (`<name>.png` under captures/), else route|state|width. */
export function baselineId(capture) {
  const file = capture?.screenshot?.file;
  return typeof file === 'string' && file ? file.split(/[\\/]/).pop().replace(/\.png$/i, '') : `${capture?.route}|${capture?.state}|${capture?.width}`;
}

/** A review entry for one changed baseline: who looked at which difference and why it is accepted. */
export const validReview = entry => isObject(entry) && ['baseline_id', 'reason', 'diff_summary', 'reviewed_by'].every(key => text(entry[key]));

/** Instructions printed with every missing visual baseline (docs/ci-quality-gates.md, "UI gate"). */
export const BASELINE_HELP = 'no reviewed baseline image: download the ui-evidence artifact of this run, run `node scripts/ci/ui-baseline.mjs promote --from <artifact dir>`, fill reason and reviewed_by in tests/browser/eval/ui-baseline/review-manifest.json after looking at each image, and commit (docs/ci-quality-gates.md)';

/** Whether a capture's screenshot is unchanged: its diff says so, or (not compared) it has the earlier capture's bytes. */
const unchanged = (capture, before, threshold) => {
  const diff = capture?.screenshot?.diff;
  if (isObject(diff)) return diff.size_mismatch !== true && (diff.same_bytes === true || (typeof diff.changed_ratio === 'number' && diff.changed_ratio <= threshold));
  const sha = capture?.screenshot?.sha256;
  return text(sha) && sha === before?.screenshot?.sha256;
};

/**
 * UI report gate (lifepilot.eval.ui-report/v1). Options: `run` (run.json; required unless the report carries
 * `status`), `allowlist`, `defaults` (false drops DEFAULT_UI_ALLOWLIST), `baseline` (an earlier ui-report),
 * `baselineUpdate` (this run replaces the baseline), `reviews` (review manifest entries), `diffThreshold` (changed pixel
 * share treated as unchanged, default 0).
 * #231 close-out (A09):
 * - `visual` ({ threshold }): every capture must have been compared with a baseline image (`screenshot.diff`); a missing
 *   baseline is `visual_baseline_missing` (never a pass) and a difference above the threshold or a size change is
 *   `visual_changed`.
 * - `axeRules`: every axe rule of any impact must match an allowlist entry `{ check: "axe_rule", rule, ..., reason }`;
 *   a rule that is not listed is `axe_new_violation`. Serious and critical rules fail whatever the allowlist says.
 * - `baselineBootstrap`: with `baselineUpdate` and no `baseline`, declares that no earlier baseline exists (every
 *   capture is new and needs a review). Without it, an update without an earlier baseline is `baseline_missing`.
 * - `reviewLedger`: the review manifest approves the whole baseline set: every capture needs an entry whose `sha256`
 *   equals its image, and a removed baseline an entry with `removed: true`.
 * - `baselineFiles` ({ id: sha256 }): the committed images; each must be a capture of the report with the same sha256.
 */
export function evaluateUiGate(report, options = {}) {
  const gate = 'ui';
  const { valid, violations } = checkAllowlist(options.allowlist, gate);
  const allowlist = [...(options.defaults === false ? [] : DEFAULT_UI_ALLOWLIST), ...valid];
  const allowed = [];
  const fail = (code, message) => violations.push({ gate, code, message });
  if (!isObject(report) || report.schema !== UI_REPORT_SCHEMA) {
    fail('schema_invalid', `UI report must be ${UI_REPORT_SCHEMA}`);
    return { ok: false, violations, summary: { allowed } };
  }
  const status = options.run !== undefined ? checkRun(options.run, report.run_id, gate, allowlist, violations, allowed) : report.status;
  if (options.run === undefined && report.status !== 'passed') fail(report.status === undefined ? 'status_missing' : 'status_not_passed', `UI run status is ${report.status ?? 'missing (pass the run record)'}`);

  const totals = report.totals;
  const captures = Array.isArray(report.captures) ? report.captures : null;
  const unevaluated = Array.isArray(report.unevaluated_captures) ? report.unevaluated_captures : null;
  if (!isObject(totals) || !count(totals.captures) || !count(totals.captured) || !count(totals.unevaluated) || !captures || !unevaluated || !Array.isArray(report.issues)) {
    fail('schema_invalid', 'UI report needs totals (captures, captured, unevaluated), captures[], issues[] and unevaluated_captures[]');
    return { ok: false, violations, summary: { status, allowed } };
  }
  if (totals.captures === 0) fail('no_captures', 'the report evaluated no capture');
  // Counts must add up: a capture that failed or was skipped cannot disappear from the denominator.
  const plain = unevaluated.filter(item => item?.kind === undefined);
  if (totals.captures !== totals.captured + totals.unevaluated || captures.length !== totals.captured || plain.length !== totals.unevaluated) {
    fail('totals_mismatch', `captures ${totals.captures} != captured ${totals.captured} (listed ${captures.length}) + unevaluated ${totals.unevaluated} (listed ${plain.length})`);
  }
  if (count(totals.unevaluated_states) && totals.unevaluated_states !== unevaluated.length - plain.length) {
    fail('totals_mismatch', `unevaluated_states ${totals.unevaluated_states} != listed ${unevaluated.length - plain.length}`);
  }
  const tests = totals.tests;
  if (!isObject(tests) || !count(tests.tests) || !count(tests.unexpected) || !count(tests.skipped)) fail('tests_missing', 'totals.tests needs tests, unexpected and skipped counts');
  else {
    if (tests.unexpected > 0) fail('tests_failed', `${tests.unexpected} test(s) failed`);
    if (tests.skipped > 0 && !consider(allowlist, { check: 'tests', status: 'skipped' }, allowed)) fail('tests_skipped', `${tests.skipped} test(s) skipped: a skipped test is not a pass`);
  }
  for (const item of unevaluated) {
    const subject = { check: 'capture', kind: item?.kind ?? 'capture', route: item?.route, state: item?.state, width: item?.width };
    if (!consider(allowlist, subject, allowed)) fail('capture_unevaluated', `${where(subject)} is ${item?.status ?? 'unevaluated'}${item?.reason ? ` (${item.reason})` : ''}`);
  }
  // Phase-level scope statements must say why each item is out of scope.
  for (const item of Array.isArray(report.unevaluated) ? report.unevaluated : []) {
    if (!isObject(item) || !text(item.item) || !text(item.reason)) fail('unevaluated_without_reason', `unevaluated item ${JSON.stringify(item?.item ?? item)} has no reason`);
  }

  const earlier = new Map();
  if (options.baseline !== undefined) {
    if (!isObject(options.baseline) || options.baseline.schema !== UI_REPORT_SCHEMA || !Array.isArray(options.baseline.captures)) fail('baseline_invalid', `baseline must be ${UI_REPORT_SCHEMA} with captures[]`);
    else for (const capture of options.baseline.captures) earlier.set(captureKey(capture), capture);
  }
  let severeTotal = 0;
  for (const capture of captures) {
    const label = `${capture?.route} ${capture?.state} ${capture?.width} ${capture?.data_kind}`;
    if (!isObject(capture?.axe)) {
      const subject = { check: 'axe', route: capture?.route, state: capture?.state, width: capture?.width, data_kind: capture?.data_kind };
      if (!consider(allowlist, subject, allowed)) fail('axe_unevaluated', `${label}: no axe result`);
      continue;
    }
    const { by_impact: byImpact, rules: axeRules } = capture.axe;
    const validAxeCounts = isObject(byImpact) && (byImpact.serious === undefined || count(byImpact.serious)) && (byImpact.critical === undefined || count(byImpact.critical));
    if (!validAxeCounts || !Array.isArray(axeRules)) {
      fail('schema_invalid', `${label}: axe result must include valid by_impact counts and rules[]`);
      continue;
    }
    // Serious/critical violations are never allowlisted.
    const { severe, rules } = severeAxe(capture.axe);
    severeTotal += severe;
    if (severe > 0) {
      const before = earlier.get(captureKey(capture));
      const regressed = before && severeAxe(before.axe).severe < severe;
      fail(regressed ? 'axe_regression' : 'axe_serious_or_critical', `${label}: ${severe} serious/critical axe violation(s)${regressed ? ` (baseline ${severeAxe(before.axe).severe})` : ''} [${rules.join(', ')}]`);
    }
    // Any other rule must be a known one: listed in the committed allowlist with its reason.
    if (options.axeRules) {
      for (const rule of axeRules) {
        if (['serious', 'critical'].includes(rule?.impact)) continue;
        const subject = { check: 'axe_rule', rule: rule?.id, impact: rule?.impact, route: capture?.route, state: capture?.state, width: capture?.width };
        if (!consider(allowlist, subject, allowed)) fail('axe_new_violation', `${label}: axe rule ${rule?.id} (${rule?.impact ?? 'no impact'}, ${rule?.nodes ?? '?'} node(s)) is not in the allowlist`);
      }
    }
  }
  const threshold = typeof options.diffThreshold === 'number' ? options.diffThreshold : 0;
  // Visual comparison: every capture was compared with a reviewed baseline image and did not change beyond the threshold.
  let visualChanged = 0, visualMissing = 0;
  if (options.visual) {
    const limit = typeof options.visual.threshold === 'number' ? options.visual.threshold : threshold;
    for (const capture of captures) {
      const diff = capture?.screenshot?.diff, id = baselineId(capture);
      if (!isObject(diff)) { visualMissing++; fail('visual_baseline_missing', `${id}: ${BASELINE_HELP}`); continue; }
      if (diff.size_mismatch === true || diff.same_bytes !== true && !(typeof diff.changed_ratio === 'number' && diff.changed_ratio <= limit)) {
        visualChanged++;
        fail('visual_changed', `${id}: ${diff.size_mismatch === true ? 'page size changed' : `${diff.changed_ratio ?? 'unknown'} of the pixels changed (limit ${limit})`}; if intended, update the baseline with a review entry (docs/ci-quality-gates.md)`);
      }
    }
  }
  // A baseline capture must still be captured or listed as unevaluated (those entries carry no data kind). A baseline
  // update reviews removals instead (below).
  const present = new Set(captures.map(captureKey)), listed = new Set(unevaluated.filter(item => item?.kind === undefined).map(screenKey));
  if (!options.baselineUpdate) for (const [key, capture] of earlier) if (!present.has(key) && !listed.has(screenKey(capture))) fail('capture_dropped', `baseline capture ${key} is missing from the report`);

  // Baseline update: every changed, uncompared, new or removed baseline needs an explicit review entry.
  const changed = [];
  if (options.baselineUpdate) {
    // Without the earlier baseline a removed screen would go unnoticed: only a declared bootstrap may omit it.
    if (options.baseline === undefined && !options.baselineBootstrap) fail('baseline_missing', 'a baseline update needs the earlier baseline (--ui-baseline) to find changed and removed captures, or --baseline-bootstrap when none exists');
    for (const capture of captures) {
      const before = earlier.get(captureKey(capture));
      if (!unchanged(capture, before, threshold)) {
        const diff = capture?.screenshot?.diff;
        changed.push({ id: baselineId(capture), sha256: capture?.screenshot?.sha256, why: before === undefined && !isObject(diff) ? 'new' : !isObject(diff) ? 'not compared' : diff.size_mismatch ? 'size changed' : `changed ${diff.changed_ratio ?? 'unknown'}` });
      }
    }
    const removed = [];
    if (options.baseline !== undefined) for (const [key, capture] of earlier) if (!present.has(key)) removed.push({ id: baselineId(capture), why: 'removed', removed: true });
    changed.push(...removed);
    const reviews = Array.isArray(options.reviews) ? options.reviews : [];
    reviews.forEach((entry, index) => { if (!validReview(entry)) fail('review_invalid', `review entry ${index} needs baseline_id, reason, diff_summary and reviewed_by`); });
    const byId = new Map(reviews.filter(validReview).map(entry => [entry.baseline_id, entry]));
    // The ledger approves every image of the set, changed or not; a per-update manifest only the changes.
    const due = options.reviewLedger ? [...captures.filter(capture => !changed.some(item => item.id === baselineId(capture))).map(capture => ({ id: baselineId(capture), sha256: capture?.screenshot?.sha256, why: 'unchanged' })), ...changed] : changed;
    for (const item of due) {
      const entry = byId.get(item.id);
      if (!entry) { fail('baseline_update_unreviewed', `baseline ${item.id} (${item.why}) is updated without a review entry`); continue; }
      if (item.removed) { if (options.reviewLedger && entry.removed !== true) fail('review_stale', `baseline ${item.id} was removed: its review entry needs removed: true`); continue; }
      // An entry that names an image approves that image only: a later change needs a new review.
      if ((options.reviewLedger || entry.sha256 !== undefined) && entry.sha256 !== item.sha256) fail('review_stale', `baseline ${item.id}: the review entry approves sha256 ${String(entry.sha256 ?? 'none').slice(0, 12)}, the image is ${String(item.sha256 ?? 'none').slice(0, 12)}`);
    }
  }
  // The committed images and the report agree: no image without a capture, no capture with another image.
  if (options.baselineFiles) {
    const files = new Map(Object.entries(options.baselineFiles));
    for (const capture of captures) {
      const id = baselineId(capture);
      if (!files.has(id)) fail('baseline_file_missing', `baseline ${id} has no committed image`);
      else if (files.get(id) !== capture?.screenshot?.sha256) fail('baseline_file_mismatch', `baseline ${id}: the committed image is not the one the report recorded`);
      files.delete(id);
    }
    for (const id of files.keys()) fail('baseline_file_unlisted', `committed image ${id} is not a capture of the baseline report`);
  }
  return {
    ok: violations.length === 0, violations,
    summary: { status, captures: totals.captures, captured: totals.captured, unevaluated: totals.unevaluated, axe_serious_or_critical: severeTotal, baseline_changes: changed.length,
      ...(options.visual ? { visual_changed: visualChanged, visual_missing: visualMissing } : {}), allowed },
  };
}

/** Every tp/fp/fn counter in a series (depth-limited) must be whole and agree with its F1 (null only without counts). */
function checkScores(node, path, fail, depth = 0) {
  if (!isObject(node) || depth > 4) return;
  if ('tp' in node || 'fp' in node || 'fn' in node) {
    const { tp, fp, fn } = node;
    if (![tp, fp, fn].every(count)) return fail('score_invalid', `${path}: tp/fp/fn must be non-negative integers`);
    if ('f1' in node) {
      const expected = tp + fp + fn ? (2 * tp) / (2 * tp + fp + fn) : null;
      if (expected === null ? node.f1 !== null : typeof node.f1 !== 'number' || Math.abs(node.f1 - expected) > 1e-9) {
        fail('score_inconsistent', `${path}: f1 ${node.f1} does not follow from tp ${tp}, fp ${fp}, fn ${fn}`);
      }
    }
  }
  for (const [key, value] of Object.entries(node)) if (isObject(value)) checkScores(value, `${path}.${key}`, fail, depth + 1);
}

function checkIeReport(report, options, prefix, violations, allowlist, allowed) {
  const gate = 'ie';
  const fail = (code, message) => violations.push({ gate, code, message: `${prefix}${message}` });
  if (!isObject(report) || report.schema !== IE_REPORT_SCHEMA) return fail('schema_invalid', `IE report must be ${IE_REPORT_SCHEMA}`);
  if (!Array.isArray(report.results) || !Array.isArray(report.unavailable) || !Array.isArray(report.systems_unevaluated) || !isObject(report.data)) {
    return fail('schema_invalid', 'IE report needs results[], unavailable[], systems_unevaluated[] and data');
  }
  if (report.results.length === 0) fail('no_results', 'the report scored no system');
  const scored = new Set();
  for (const result of report.results) {
    const name = result?.system?.name, task = result?.task;
    const label = `${task}/${name}`;
    if (!text(task) || !text(name) || !isObject(result.series) || Object.keys(result.series).length === 0) {
      fail('schema_invalid', `result ${label} needs task, system.name and series`);
      continue;
    }
    scored.add(name);
    for (const marker of [result.status, result.system.kind]) {
      if (['skipped', 'unevaluated', 'unavailable'].includes(marker)) fail('system_unevaluated_as_result', `${label} is ${marker} but listed as a scored result`);
    }
    if (result.answered_only?.applied === true && !consider(allowlist, { check: 'answered_only', task, system: name }, allowed)) {
      fail('docs_dropped', `${label} scored answered documents only (left out ${result.answered_only.left_out ?? '?'})`);
    }
    let docs = 0;
    for (const [key, series] of Object.entries(result.series)) {
      const denominator = series?.docs ?? series?.lp?.docs;
      const outcomes = series?.outcomes ?? series?.lp?.outcomes;
      if (!count(denominator) || denominator === 0) { fail('denominator_missing', `${label} ${key}: no document count`); continue; }
      docs += denominator;
      const values = isObject(outcomes) ? Object.values(outcomes) : null;
      if (!values || !values.every(count) || values.reduce((sum, value) => sum + value, 0) !== denominator) {
        fail('outcomes_mismatch', `${label} ${key}: outcomes must count every one of ${denominator} documents, failures included`);
      }
      checkScores(series, `${label} ${key}`, fail);
    }
    const gold = report.data[task]?.docs;
    if (!count(gold) || gold === 0) fail('denominator_missing', `${label}: data.${task}.docs is missing or not a positive integer`);
    else if (docs !== gold) fail('docs_dropped', `${label}: series count ${docs} of ${gold} gold documents`);
  }
  for (const entry of report.systems_unevaluated) {
    const name = entry?.name;
    if (scored.has(name)) fail('system_unevaluated_as_result', `system ${name} is unevaluated and also listed as a scored result`);
    if (!text(entry?.reason)) fail('unevaluated_without_reason', `unevaluated system ${name ?? '?'} has no reason`);
    if (!consider(allowlist, { check: 'system', system: name }, allowed)) fail('system_unevaluated', `system ${name ?? '?'} was not evaluated (${entry?.reason ?? 'no reason'}): not a pass`);
  }
  for (const entry of report.unavailable) {
    if (!consider(allowlist, { check: 'task', task: entry?.task }, allowed)) fail('task_unavailable', `task ${entry?.task ?? '?'} was not evaluated (${entry?.reason ?? 'no reason'}): not a pass`);
  }
  for (const item of Array.isArray(report.unevaluated) ? report.unevaluated : []) if (!text(item) && !(isObject(item) && text(item.reason))) fail('unevaluated_without_reason', 'an unevaluated item has no reason');
  for (const name of options.requiredSystems ?? []) if (!scored.has(name)) fail('required_system_missing', `required system ${name} has no scored result`);
  for (const task of options.requiredTasks ?? []) if (!report.results.some(result => result?.task === task)) fail('required_task_missing', `required task ${task} has no scored result`);
}

const pairs = report => new Map((Array.isArray(report?.results) ? report.results : []).map(result => [`${result?.task}/${result?.system?.name}`, result]));

/**
 * IE gate on an ie-report (lifepilot.eval.ie-report/v1) or a comparison `{ baseline, candidate }` of two. Options: `run`
 * (run.json), `allowlist`, `requiredSystems`, `requiredTasks`. A comparison also fails when the candidate drops a
 * (task, system) pair or a series, or scores fewer documents in a series than the baseline did.
 */
export function evaluateIeGate(input, options = {}) {
  const gate = 'ie';
  const { valid: allowlist, violations } = checkAllowlist(options.allowlist, gate);
  const allowed = [];
  const compare = isObject(input) && input.schema === undefined && 'candidate' in input && 'baseline' in input;
  const report = compare ? input.candidate : input;
  if (options.run !== undefined) checkRun(options.run, report?.run_id, gate, allowlist, violations, allowed);
  checkIeReport(report, options, compare ? 'candidate: ' : '', violations, allowlist, allowed);
  if (compare) {
    checkIeReport(input.baseline, { allowlist: options.allowlist }, 'baseline: ', violations, allowlist, []);
    const now = pairs(report);
    for (const [key, before] of pairs(input.baseline)) {
      const after = now.get(key);
      if (!after) { violations.push({ gate, code: 'result_dropped', message: `candidate has no result for ${key}` }); continue; }
      for (const [series, value] of Object.entries(before.series ?? {})) {
        const was = value?.docs ?? value?.lp?.docs, is = after.series?.[series]?.docs ?? after.series?.[series]?.lp?.docs;
        if (is === undefined) violations.push({ gate, code: 'result_dropped', message: `candidate ${key} has no series ${series}` });
        else if (count(was) && (!count(is) || is < was)) violations.push({ gate, code: 'denominator_shrunk', message: `candidate ${key} ${series} scores ${is} documents, baseline ${was}` });
      }
    }
  }
  const results = Array.isArray(report?.results) ? report.results : [];
  return { ok: violations.length === 0, violations, summary: { results: results.length, systems: [...new Set(results.map(result => result?.system?.name))], allowed } };
}

// --- Leak scan -------------------------------------------------------------------------------------------------------

const REDACTED = /^(?:\*+|x{3,}|\.{3}|…|redacted|\[redacted\]|<[^>]*>|null|undefined|none|true|false)$/i;
const redacted = value => {
  const bare = String(value ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  return bare === '' || REDACTED.test(bare) || bare.includes('***') || /^\$|^%[A-Z_]+%$/.test(bare);
};
const hasDigitAndLetter = value => /\d/.test(value) && /[A-Za-z]/.test(value);

/** Secret patterns. `value` picks the part that must not be a redaction marker; `accept` filters look-alikes. */
export const SECRET_RULES = Object.freeze([
  { id: 'anthropic_api_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'openai_api_key', re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g, accept: hasDigitAndLetter },
  { id: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { id: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { id: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'bearer_token', re: /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/gi, value: 1, accept: value => /\d/.test(value) && !/^(.)\1+$/.test(value) },
  { id: 'private_key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g },
  { id: 'url_credentials', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"<>]+:([^\s@/'"<>]+)@/gi, value: 1 },
  // `.env`-style dumps: KEY=value lines whose key names a secret.
  { id: 'env_secret', re: /^[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*)?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)[A-Z0-9_]*[ \t]*=[ \t]*(.*)$/gm, value: 1 },
]);

const FILE_EXTENSIONS = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|js|mjs|cjs|ts|tsx|css|json|map|html?|md|txt|xml|zip)$/i;
const SAFE_EMAIL_DOMAINS = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost|local|noreply\.github\.com)$/i;

/** Unredacted personal data. Phone numbers keep only plausible digit counts, so dates and ids do not match. */
export const PII_RULES = Object.freeze([
  { id: 'email', re: /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g,
    accept: (_value, match) => match[1].toLowerCase() !== 'git' && !SAFE_EMAIL_DOMAINS.test(match[2]) && !FILE_EXTENSIONS.test(match[2]) },
  { id: 'phone_jp', re: /(?<![\d-])0\d{1,4}-\d{1,4}-\d{3,4}(?![\d-])/g, accept: value => [10, 11].includes(value.replace(/\D/g, '').length) },
  { id: 'phone_jp_mobile', re: /(?<!\d)0[789]0\d{8}(?!\d)/g },
  { id: 'phone_international', re: /\+(?:81|1)[-.\s]?\(?\d{1,4}\)?[-.\s]?\d{1,4}[-.\s]?\d{3,4}(?!\d)/g,
    accept: value => { const digits = value.replace(/\D/g, ''); return digits.startsWith('81') ? [11, 12].includes(digits.length) : digits.length === 11; } },
  { id: 'phone_us', re: /(?<!\d)\(\d{3}\)[-.\s]?\d{3}-\d{4}(?!\d)/g },
]);

const EMBEDDED_IMAGE = [
  /data:(?:image\/[a-z0-9.+-]+|application\/pdf);base64,[A-Za-z0-9+/=]{100,}/gi,
  /(?<![A-Za-z0-9+/])(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR|JVBERi0)[A-Za-z0-9+/]{200,}={0,2}/g,
];

/** Image or scanned-document bytes (screenshots, receipt photos, PDFs), by signature. */
export function imageKind(bytes) {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  const head = b.subarray(0, 16).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.slice(4, 8) === 'ftyp' && /^(?:heic|heix|hevc|mif1|msf1|avif)$/.test(head.slice(8, 12))) return 'heif';
  if (head.startsWith('%PDF-')) return 'pdf';
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return 'tiff';
  return null;
}

/** The length only: a finding must not re-leak any part of what it found (path and line locate it). */
export const mask = value => `[${String(value).length} chars hidden]`;

const posix = path => path.split(sep).join('/');
const permitted = (prefixes, path) => prefixes === true || (Array.isArray(prefixes) && prefixes.some(prefix => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)));

function lineIndex(content) {
  const starts = [0];
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) starts.push(i + 1);
  return offset => {
    let low = 0, high = starts.length - 1;
    while (low < high) { const mid = (low + high + 1) >> 1; if (starts[mid] <= offset) low = mid; else high = mid - 1; }
    return low + 1;
  };
}

function scanText(path, content, options, findings) {
  const lineAt = lineIndex(content);
  const allowedValues = new Set(options.allowedValues ?? []);
  let found = 0;
  const add = (kind, rule, index, value) => {
    if (found++ < (options.maxFindingsPerFile ?? 20)) findings.push({ path, line: lineAt(index), kind, rule, preview: mask(value) });
  };
  for (const [kind, rules] of [['secret', SECRET_RULES], ['pii', options.pii === false ? [] : PII_RULES]]) {
    for (const rule of rules) {
      for (const match of content.matchAll(rule.re)) {
        const value = rule.value ? match[rule.value] : match[0];
        if (rule.value && redacted(value)) continue;
        if (rule.accept && !rule.accept(value, match)) continue;
        if (allowedValues.has(value) || allowedValues.has(match[0])) continue;
        add(kind, rule.id, match.index, value);
      }
    }
  }
  if (!permitted(options.allowImages, path)) {
    for (const re of EMBEDDED_IMAGE) for (const match of content.matchAll(re)) add('image', 'embedded_image', match.index, match[0]);
  }
}

function scanBytes(path, bytes, options, findings) {
  const limit = options.maxBytes ?? 20 * 1024 * 1024;
  if (bytes.length > limit) return findings.push({ path, line: null, kind: 'unscannable', rule: 'too_large', preview: `${bytes.length} bytes > ${limit}` });
  const image = imageKind(bytes);
  if (image) {
    if (!permitted(options.allowImages, path)) findings.push({ path, line: null, kind: 'image', rule: `raw_${image}`, preview: `${bytes.length} bytes` });
    return;
  }
  if (bytes.subarray(0, 8192).includes(0)) {
    if (!permitted(options.allowBinary, path)) findings.push({ path, line: null, kind: 'unscannable', rule: 'binary', preview: `${bytes.length} bytes` });
    return;
  }
  scanText(path, bytes.toString('utf8'), options, findings);
}

function walk(root, path, options, findings, state) {
  const rel = posix(relative(root, path)) || basename(path);
  let stat;
  try { stat = lstatSync(path); } catch { return findings.push({ path: rel, line: null, kind: 'unscannable', rule: 'missing', preview: 'path not found' }); }
  if (stat.isSymbolicLink()) return findings.push({ path: rel, line: null, kind: 'unscannable', rule: 'symlink', preview: 'links are not followed' });
  if (stat.isDirectory()) {
    for (const name of readdirSync(path).sort()) walk(root, join(path, name), options, findings, state);
    return;
  }
  if (!stat.isFile()) return;
  state.scanned++;
  scanBytes(rel, readFileSync(path), options, findings);
}

/**
 * Scans artifacts before they leave the runner: a path (file or directory, walked without following links), a list of
 * paths, or a map of name -> text/bytes. Options: `allowImages`/`allowBinary` (true, or path prefixes relative to the
 * scanned root where raw images/binaries are permitted), `allowedValues` (literal matches to ignore), `pii` (false to
 * skip personal data), `maxBytes`, `maxFindingsPerFile`. Returns `{ ok, scanned, findings[] }` with masked previews.
 */
export function scanArtifactsForLeaks(input, options = {}) {
  const findings = [], state = { scanned: 0 };
  if (typeof input === 'string' || Array.isArray(input)) {
    for (const path of typeof input === 'string' ? [input] : input) {
      const isDir = existsSync(path) && lstatSync(path).isDirectory();
      walk(isDir ? path : dirname(path), path, options, findings, state);
    }
  } else if (isObject(input)) {
    for (const [name, content] of Object.entries(input).sort(([a], [b]) => a.localeCompare(b))) {
      state.scanned++;
      scanBytes(posix(name), typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content), options, findings);
    }
  } else findings.push({ path: '', line: null, kind: 'unscannable', rule: 'missing', preview: 'no artifacts given' });
  return { ok: findings.length === 0, scanned: state.scanned, findings };
}

/**
 * Combines the gates: `{ ui: { report, ...evaluateUiGate options }, ie: { report, ...evaluateIeGate options },
 * artifacts: { input, ...scanArtifactsForLeaks options } }`. Nothing configured is a violation (no evidence, no pass).
 */
export function runGate(config = {}) {
  const violations = [], summary = {};
  if (!config.ui && !config.ie && !config.artifacts) violations.push({ gate: 'config', code: 'no_evidence', message: 'no UI report, IE report or artifact path to check' });
  for (const violation of config.errors ?? []) violations.push(violation);
  if (config.ui) { const result = evaluateUiGate(config.ui.report, config.ui); violations.push(...result.violations); summary.ui = result.summary; }
  if (config.ie) { const result = evaluateIeGate(config.ie.report, config.ie); violations.push(...result.violations); summary.ie = result.summary; }
  if (config.artifacts) {
    const result = scanArtifactsForLeaks(config.artifacts.input, config.artifacts);
    for (const finding of result.findings) {
      violations.push({ gate: 'artifacts', code: `${finding.kind}_${finding.rule}`, message: `${finding.path}${finding.line ? `:${finding.line}` : ''}: ${finding.kind} (${finding.rule}) ${finding.preview}` });
    }
    summary.artifacts = { scanned: result.scanned, findings: result.findings.length };
  }
  const ok = violations.length === 0;
  return { ok, exitCode: ok ? 0 : 1, violations, summary };
}

// --- CLI -------------------------------------------------------------------------------------------------------------

const USAGE = `Usage: node scripts/ci/eval-gate.mjs [options]
  --ui <ui-report.json>  --ui-run <run.json>  --ui-run-dir <dir>  --ui-baseline <ui-report.json>
  --baseline-update  --review-manifest <file>  --baseline-bootstrap  --review-ledger  --baseline-files <dir>
  --visual-threshold <share>  (require a compared baseline image per capture)  --diff-threshold <share>  --axe-rules
  --ie <ie-report.json>  --ie-run <run.json>  --ie-run-dir <dir>  --ie-baseline <ie-report.json>
  --require-system <name>...  --require-task <task>...
  --allowlist <file>          JSON array, or { "ui": [...], "ie": [...] }
  --scan <path>...  --allow-images <prefix>...  --allow-binary <prefix>...
  --json`;

/** sha256 of every .png directly in `dir`, by baseline id (file name without .png); an unreadable directory is an error. */
export function imageHashes(dir, errors = []) {
  try {
    return Object.fromEntries(readdirSync(dir).filter(name => /\.png$/i.test(name)).sort().map(name => [name.replace(/\.png$/i, ''), createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));
  } catch (error) {
    errors.push({ gate: 'ui', code: 'evidence_unreadable', message: `${dir}: ${error.code ?? 'unreadable'}` });
    return {};
  }
}

/** Builds a runGate config from CLI arguments; unreadable evidence becomes a violation, not a crash. */
export function configFromArgs(argv) {
  const { values } = parseArgs({
    args: argv, strict: true, allowPositionals: false,
    options: {
      ui: { type: 'string' }, 'ui-run': { type: 'string' }, 'ui-run-dir': { type: 'string' }, 'ui-baseline': { type: 'string' },
      'baseline-update': { type: 'boolean' }, 'review-manifest': { type: 'string' },
      'baseline-bootstrap': { type: 'boolean' }, 'review-ledger': { type: 'boolean' }, 'baseline-files': { type: 'string' },
      'visual-threshold': { type: 'string' }, 'diff-threshold': { type: 'string' }, 'axe-rules': { type: 'boolean' },
      ie: { type: 'string' }, 'ie-run': { type: 'string' }, 'ie-run-dir': { type: 'string' }, 'ie-baseline': { type: 'string' },
      'require-system': { type: 'string', multiple: true }, 'require-task': { type: 'string', multiple: true },
      allowlist: { type: 'string' }, scan: { type: 'string', multiple: true },
      'allow-images': { type: 'string', multiple: true }, 'allow-binary': { type: 'string', multiple: true },
      json: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  const errors = [];
  const load = (path, gate) => {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
      errors.push({ gate, code: 'evidence_unreadable', message: `${path}: ${error.code ?? 'invalid JSON'}` });
      return null;
    }
  };
  const allow = values.allowlist ? load(values.allowlist, 'config') : null;
  const allowFor = gate => (Array.isArray(allow) ? allow : allow?.[gate] ?? []);
  const config = { errors, json: values.json === true, help: values.help === true };
  const uiReport = values.ui ?? (values['ui-run-dir'] && join(values['ui-run-dir'], 'ui-report.json'));
  const uiRun = values['ui-run'] ?? (values['ui-run-dir'] && join(values['ui-run-dir'], 'run.json'));
  if (uiReport) {
    const manifest = values['review-manifest'] ? load(values['review-manifest'], 'ui') : undefined;
    const share = name => {
      if (values[name] === undefined) return undefined;
      const value = Number(values[name]);
      if (!(value >= 0 && value <= 1)) throw new Error(`--${name} needs a share between 0 and 1`);
      return value;
    };
    const visual = share('visual-threshold');
    config.ui = {
      report: load(uiReport, 'ui'), allowlist: allowFor('ui'), baselineUpdate: values['baseline-update'] === true,
      baselineBootstrap: values['baseline-bootstrap'] === true, reviewLedger: values['review-ledger'] === true, axeRules: values['axe-rules'] === true,
      ...(visual === undefined ? {} : { visual: { threshold: visual } }), ...(share('diff-threshold') === undefined ? {} : { diffThreshold: share('diff-threshold') }),
      ...(uiRun ? { run: load(uiRun, 'ui') } : {}), ...(values['ui-baseline'] ? { baseline: load(values['ui-baseline'], 'ui') } : {}),
      ...(values['baseline-files'] ? { baselineFiles: imageHashes(values['baseline-files'], errors) } : {}),
      reviews: Array.isArray(manifest) ? manifest : manifest?.entries ?? [],
    };
  }
  const ieReport = values.ie ?? (values['ie-run-dir'] && join(values['ie-run-dir'], 'ie-report.json'));
  const ieRun = values['ie-run'] ?? (values['ie-run-dir'] && join(values['ie-run-dir'], 'run.json'));
  if (ieReport) {
    const report = load(ieReport, 'ie');
    config.ie = {
      report: values['ie-baseline'] ? { baseline: load(values['ie-baseline'], 'ie'), candidate: report } : report,
      allowlist: allowFor('ie'), requiredSystems: values['require-system'] ?? [], requiredTasks: values['require-task'] ?? [],
      ...(ieRun ? { run: load(ieRun, 'ie') } : {}),
    };
  }
  if (values.scan?.length) config.artifacts = { input: values.scan, allowImages: values['allow-images'] ?? [], allowBinary: values['allow-binary'] ?? [] };
  return config;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let config;
  try { config = configFromArgs(process.argv.slice(2)); } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exit(2);
  }
  if (config.help) { console.log(USAGE); process.exit(0); }
  const result = runGate(config);
  for (const violation of result.violations) console.error(`eval-gate ${violation.gate}/${violation.code}: ${violation.message}`);
  if (config.json) console.log(JSON.stringify(result, null, 2));
  else console.log(result.ok ? `eval-gate: passed ${JSON.stringify(result.summary)}` : `eval-gate: ${result.violations.length} violation(s)`);
  process.exit(result.exitCode);
}
