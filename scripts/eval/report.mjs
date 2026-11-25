// UI evaluation report (#229 A04): turns the capture suite's attachments (results.json measurements) into
// ui-report.json (lifepilot.eval.ui-report/v1) and a static ui-report.html. Data kinds are kept apart, every target
// that is missed becomes an issue with its screen, state, viewport and evidence, and unevaluated items are listed.

export const UI_REPORT_SCHEMA = "lifepilot.eval.ui-report/v1";

/** Targets of the 2026-11-24 revision, checked per capture. axe: no serious/critical violation (absolute, not "new": Phase 1 sets the baseline). */
export const TARGETS = Object.freeze({
  page_overflow_px: 0, overflow_elements: 0, occluded_controls: 0, small_targets: 0, axe_serious_or_critical: 0, cross_check_missing: 0,
});

/** Unevaluated in this phase, with the reason (also printed in the report). */
export const UNEVALUATED = Object.freeze([
  { item: "dark theme", reason: "the app has a light theme only (no prefers-color-scheme or theme setting); captured in light" },
  { item: "page zoom and OS text scaling", reason: "text enlargement is measured two ways (text-200: root font-size 200% approximation; text-200-setting: Chromium's text-size setting via CDP Page.setFontSizes); browser page zoom (Ctrl +) and OS/mobile font scaling are not emulated" },
  { item: "offline / conflict beyond the observed flows", reason: "offline is observed on the activity and purchase forms, the conflict on the SC-CONFLICT task correction; other screens' save flows are not driven" },
  { item: "non-text contrast of native controls and graphics", reason: "boundaries and focus indicators of CSS-drawn controls are measured (1.4.11); checkbox/radio drawn by the browser, background images/gradients, opacity and icons/SVG are not" },
  { item: "touch gestures on real devices", reason: "taps in Chromium's touch emulation (hasTouch, isMobile) are driven; swipe, long press, pinch and real devices are not" },
  { item: "Vision review", reason: "no approved vision model; the rubric is recorded and the review is not a gate" },
  { item: "Lighthouse", reason: "not added (dependency weight); Performance API lab values are recorded instead" },
  { item: "field INP", reason: "only a lab proxy (longest Event Timing entry) in flows; field INP needs real users" },
]);

/** text-200-setting: the median text should grow at least this much when the default font size is doubled. */
export const TEXT_SETTING_MIN_RATIO = 1.5;
/** text-200-setting: at most this share of the text elements may keep their size (< 1.05x). */
export const TEXT_SETTING_MAX_UNCHANGED = 0.25;
/** Contrast passes whose boundary samples are unmeasurable or native above this share are flagged as incomplete. */
export const CONTRAST_UNMEASURED_MAX = 0.2;

export const VISION_RUBRIC = Object.freeze(["主操作の明瞭さ", "視覚階層", "整列", "余白", "文字の可読性", "状態・根拠の表示", "一貫性"]);

const findings = capture => {
  const out = [];
  const layout = capture.layout ?? {};
  const add = (target, actual, evidence) => out.push({ target, expected: TARGETS[target], actual, evidence });
  if (layout.page_overflow_px > TARGETS.page_overflow_px) add("page_overflow_px", layout.page_overflow_px, layout.overflow_examples ?? []);
  if (layout.overflow_elements > TARGETS.overflow_elements) add("overflow_elements", layout.overflow_elements, layout.overflow_examples ?? []);
  if (layout.occluded_controls > TARGETS.occluded_controls) add("occluded_controls", layout.occluded_controls, layout.occluded_examples ?? []);
  if (layout.small_targets > TARGETS.small_targets) add("small_targets", layout.small_targets, layout.small_target_examples ?? []);
  const severe = capture.axe ? (capture.axe.by_impact.serious ?? 0) + (capture.axe.by_impact.critical ?? 0) : 0;
  if (severe > TARGETS.axe_serious_or_critical) add("axe_serious_or_critical", severe, capture.axe.rules.filter(rule => ["serious", "critical"].includes(rule.impact)));
  if (capture.cross_check?.missing?.length) add("cross_check_missing", capture.cross_check.missing.length, capture.cross_check.missing);
  if (capture.state === "error" && capture.error_shown === false) out.push({ target: "error_shown", expected: true, actual: false, evidence: [`${capture.injected_responses ?? 0} API reads answered 500`] });
  if (capture.errors?.length) out.push({ target: "no_page_errors", expected: 0, actual: capture.errors.length, evidence: capture.errors.slice(0, 3) });
  // Text enlargement (#240): text cut by its box, and (browser text-size setting) text that does not follow the setting.
  if (capture.text_clipping?.clipped_text > 0) out.push({ target: "text_clipped", expected: 0, actual: capture.text_clipping.clipped_text, evidence: capture.text_clipping.clipped_text_examples ?? [] });
  // Not followed: the median text grows less than 1.5x, or more than a quarter of the text elements do not grow at all
  // (a median alone hides a large share of fixed-size text).
  const ratio = capture.text_scale?.median_ratio, unchanged = capture.text_scale?.unchanged_share;
  if (capture.state === "text-200-setting" && ((typeof ratio === "number" && ratio < TEXT_SETTING_MIN_RATIO) || (typeof unchanged === "number" && unchanged > TEXT_SETTING_MAX_UNCHANGED)))
    out.push({ target: "text_setting_not_followed", expected: `median >= ${TEXT_SETTING_MIN_RATIO} and unchanged share <= ${TEXT_SETTING_MAX_UNCHANGED}`, actual: { median_ratio: ratio, unchanged_share: unchanged }, evidence: [capture.text_scale] });
  return out;
};
const severity = target => (["axe_serious_or_critical", "occluded_controls", "error_shown", "cross_check_missing", "no_page_errors"].includes(target) ? "high" : "medium");

/** Builds the report from summarizePlaywright()'s output. */
export function buildUiReport(results, { runId = null, seed = null } = {}) {
  const values = results.tests.flatMap(test => test.measurements.map(entry => ({ test: test.title, status: test.status, ...entry.value })));
  const captures = values.filter(value => value.kind === "capture");
  const captured = captures.filter(value => value.status === "captured");
  const issues = captured.flatMap(capture => findings(capture).map(finding => ({ route: capture.route, state: capture.state, width: capture.width, data_kind: capture.data_kind, scenario: capture.scenario ?? null, path: capture.path, screenshot: capture.screenshot?.file ?? null, severity: severity(finding.target), ...finding })));
  // Keyboard: every focused element needs a visible indicator, and focus must reach main (directly or by the skip link).
  for (const pass of values.filter(value => value.kind === "keyboard" && value.status === "captured")) {
    const base = { route: pass.route, state: "normal", width: 1440, data_kind: "synthetic", scenario: null, path: pass.path, screenshot: null };
    const native = step => /\[type=(date|time|datetime-local|month|week)\]$/.test(step.selector);
    if (pass.without_indicator > 0) issues.push({ ...base, severity: "high", target: "keyboard_focus_indicator", expected: 0, actual: pass.without_indicator, evidence: pass.steps.filter(step => !step.indicator && step.selector !== "body" && !native(step)).slice(0, 5) });
    if (pass.reached_main_at === null && pass.skip_link_moves_focus_into_main !== true) issues.push({ ...base, severity: "high", target: "keyboard_reaches_main", expected: true, actual: false, evidence: [`${pass.tabs} Tab presses; skip link ${pass.skip_link ?? "none"}`] });
  }
  // Non-text contrast (#240): failures grouped per route, check, kind of control and whether it has visible text; the
  // failing selectors are evidence. Only a button, link or choice with visible text gets the "identified by its text"
  // downgrade; an icon-only control (aria-label only) does not.
  for (const pass of values.filter(value => value.kind === "contrast" && value.status === "captured")) {
    const base = { route: pass.route, width: pass.width, data_kind: pass.data_kind, scenario: null, path: pass.path, screenshot: null };
    const groups = new Map();
    for (const failure of pass.failures ?? []) {
      const key = `${failure.check}|${failure.kind}|${failure.has_text ? "text" : "no-text"}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(failure);
    }
    for (const [key, failures] of groups) {
      const [check, kind, text] = key.split("|");
      const textual = check === "boundary" && kind !== "field" && text === "text";
      issues.push({ ...base, state: check === "focus" ? "focus" : "default", severity: textual ? "medium" : "high",
        target: check === "focus" ? "non_text_contrast_focus" : `non_text_contrast_${kind}`, expected: `>= ${pass.minimum ?? 3}:1`, actual: failures.length, min_ratio: Math.min(...failures.map(failure => failure.ratio)),
        evidence: failures.slice(0, 10).map(({ selector, text: label, ratio, basis, color, background, checked, background_basis }) => ({ selector, text: label, ratio, basis, color, background, ...(checked === undefined ? {} : { checked }), ...(background_basis ? { background_basis } : {}) })),
        note: textual ? (kind === "choice" ? "the text and the native radio/checkbox inside identify the choice" : "the text identifies the control; 1.4.11 does not require its boundary when the text is enough") : null });
    }
    const graphics = (pass.observations ?? []).filter(item => item.status === "unmeasured_graphic");
    if (graphics.length) issues.push({ ...base, state: "default", severity: "low", target: "non_text_contrast_unmeasured_graphic", expected: 0, actual: graphics.length, evidence: graphics.slice(0, 10),
      note: "icon-only controls without a boundary: the icon is a graphic this check does not measure" });
    const share = pass.totals?.unmeasured_share;
    if (typeof share === "number" && share > CONTRAST_UNMEASURED_MAX) issues.push({ ...base, state: "default", severity: "low", target: "non_text_contrast_unmeasured_share", expected: `<= ${CONTRAST_UNMEASURED_MAX}`, actual: share, evidence: [pass.totals.boundary] });
  }
  // Offline and conflict (#240): a missing explanation or lost input is high; no retry/reload offered is medium.
  const stateIssue = (value, target, severity, actual) => issues.push({ route: value.route, state: value.state, width: value.width, data_kind: value.data_kind, scenario: value.scenario ?? null, path: value.path,
    screenshot: value.screenshot?.file ?? null, severity, target, expected: true, actual: actual ?? null, evidence: value.alert_texts ?? [] });
  for (const value of values.filter(item => item.kind === "offline" && item.status === "captured")) {
    if (value.error_shown !== true) stateIssue(value, "offline_error_shown", "high", value.error_shown);
    if (value.input_kept !== true) stateIssue(value, "offline_input_kept", "high", value.input_kept);
    if (value.retry_available !== true) stateIssue(value, "offline_retry_available", "medium", value.retry_available);
    else if (value.retry_saved !== true) stateIssue(value, "offline_retry_saved", "medium", value.retry_saved);
  }
  for (const value of values.filter(item => item.kind === "conflict" && item.status === "captured")) {
    if (value.explained !== true) stateIssue(value, "conflict_explained", "high", value.explained);
    if (value.input_kept !== true) stateIssue(value, "conflict_input_kept", "high", value.input_kept);
    if (value.reload_available !== true) stateIssue(value, "conflict_reload_available", "medium", value.reload_available);
    // After the reload the refusal's message (asking to reload) still shows: stale guidance (observation).
    if (value.after_reload?.stale_alert_after_reload === true) issues.push({ route: value.route, state: value.state, width: value.width, data_kind: value.data_kind, scenario: value.scenario ?? null, path: value.path,
      screenshot: value.screenshot?.file ?? null, severity: "low", target: "conflict_stale_alert_after_reload", expected: false, actual: true, evidence: value.after_reload.alert_texts ?? [] });
  }
  // Touch flows (#240) report whether they completed; one that cannot be completed by taps is an issue.
  for (const flow of values.filter(value => value.kind === "flow" && value.completed === false)) issues.push({ route: flow.flow, state: "flow", width: flow.width, data_kind: flow.data_kind, scenario: null, path: null, screenshot: null,
    severity: "high", target: "flow_completed", expected: true, actual: false, evidence: [flow.failure] });
  // Flows: each target of the revision that is missed (fields, confirmations, screen moves) is an issue.
  for (const flow of values.filter(value => value.kind === "flow" && value.target_met)) {
    for (const [target, met] of Object.entries(flow.target_met)) if (met === false) issues.push({ route: flow.flow, state: "flow", width: flow.width, data_kind: flow.data_kind, scenario: null, path: null, screenshot: null, severity: "medium", target: `flow_${target}`,
      expected: target === "fields" ? `<= ${flow.target.max_fields}` : flow.target[target], actual: target === "fields" ? flow.counts.input_fields + flow.counts.choice_fields : flow.counts[target], evidence: flow.counts.activation_texts ?? [] });
  }
  const series = {};
  for (const capture of captured) {
    const kind = (series[capture.data_kind] ??= { captures: 0, with_issues: 0, axe_serious_or_critical: 0, overflow: 0, occluded: 0, small_targets: 0 });
    kind.captures++;
    if (findings(capture).length) kind.with_issues++;
    kind.axe_serious_or_critical += capture.axe ? (capture.axe.by_impact.serious ?? 0) + (capture.axe.by_impact.critical ?? 0) : 0;
    kind.overflow += capture.layout?.page_overflow_px > 0 ? 1 : 0;
    kind.occluded += capture.layout?.occluded_controls ?? 0;
    kind.small_targets += capture.layout?.small_targets ?? 0;
  }
  const rules = {};
  for (const capture of captured) for (const rule of capture.axe?.rules ?? []) { const entry = (rules[rule.id] ??= { impact: rule.impact, captures: 0, nodes: 0 }); entry.captures++; entry.nodes += rule.nodes; }
  return {
    schema: UI_REPORT_SCHEMA, run_id: runId, seed, targets: TARGETS,
    totals: { captures: captures.length, captured: captured.length, unevaluated: captures.length - captured.length, unevaluated_states: values.filter(value => ["offline", "conflict", "contrast"].includes(value.kind) && value.status !== "captured").length, issues: issues.length, tests: results.totals },
    series, axe_rules: rules, issues,
    // Captures and the #240 state records (offline, conflict, contrast) that could not be evaluated, with their reason.
    unevaluated_captures: values.filter(value => ["capture", "offline", "conflict", "contrast"].includes(value.kind) && value.status !== "captured")
      .map(({ kind, route, state, width, status, reason }) => ({ ...(kind === "capture" ? {} : { kind }), route, state, width, status, reason })),
    keyboard: values.filter(value => value.kind === "keyboard"), flows: values.filter(value => value.kind === "flow"), navigation: values.filter(value => value.kind === "navigation"),
    // #240 (additive): offline and conflict observations, and the non-text contrast passes.
    offline: values.filter(value => value.kind === "offline"), conflict: values.filter(value => value.kind === "conflict"), contrast: values.filter(value => value.kind === "contrast"),
    captures: captured.map(({ test: _test, status: _status, ...capture }) => capture),
    unevaluated: UNEVALUATED, vision_review: { status: "unevaluated", rubric: VISION_RUBRIC, note: "a vision review is auxiliary and never a single gate; findings would name screen, coordinates and reason" },
  };
}

const escape = value => String(value ?? "").replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);

/** A static, dependency-free HTML view of the report. Screenshots are linked relative to the run directory. */
export function renderUiReportHtml(report, runDir) {
  const relative = file => (file && runDir && file.startsWith(runDir) ? file.slice(runDir.length + 1).replaceAll("\\", "/") : file);
  const rows = (items, columns) => items.map(item => `<tr>${columns.map(([, get]) => `<td>${get(item)}</td>`).join("")}</tr>`).join("");
  const table = (items, columns) => `<table><thead><tr>${columns.map(([name]) => `<th>${escape(name)}</th>`).join("")}</tr></thead><tbody>${rows(items, columns)}</tbody></table>`;
  const series = Object.entries(report.series).map(([kind, value]) => ({ kind, ...value }));
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>UI評価 ${escape(report.run_id)}</title>
<style>body{font-family:system-ui,sans-serif;margin:16px;color:#111;background:#fff}table{border-collapse:collapse;margin:8px 0 24px;font-size:13px}th,td{border:1px solid #ccc;padding:4px 6px;text-align:left;vertical-align:top}th{background:#f3f3f3}h2{margin-top:28px}.high{color:#a40000;font-weight:600}.low{color:#555}</style></head><body>
<h1>UI評価 ${escape(report.run_id)}</h1>
<p>撮影 ${report.totals.captured} / 未評価・失敗 ${report.totals.unevaluated}（状態の記録 ${report.totals.unevaluated_states ?? 0}）/ 指摘 ${report.totals.issues}。データの種類ごとに分けて集計する（合成と半合成を混ぜない。日付の範囲を持たない画面は投入したすべてを映すので mixed として別に数える）。目標値：${escape(JSON.stringify(report.targets))}</p>
<h2>データの種類ごと</h2>${table(series, [["種類", s => escape(s.kind)], ["撮影", s => s.captures], ["指摘のある撮影", s => s.with_issues], ["axe serious/critical", s => s.axe_serious_or_critical], ["横はみ出しの撮影", s => s.overflow], ["遮蔽", s => s.occluded], ["24px未満", s => s.small_targets]])}
<h2>指摘</h2>${table(report.issues, [["重さ", i => `<span class="${i.severity}">${escape(i.severity)}</span>`], ["画面", i => escape(i.route)], ["状態", i => escape(i.state)], ["幅", i => i.width], ["種類", i => escape(i.data_kind)], ["目標", i => escape(i.target)], ["値", i => escape(i.actual)], ["証拠", i => escape(JSON.stringify(i.evidence).slice(0, 300))], ["画像", i => (i.screenshot ? `<a href="${escape(relative(i.screenshot))}">png</a>` : "")]])}
<h2>axe の規則</h2>${table(Object.entries(report.axe_rules).map(([id, value]) => ({ id, ...value })), [["規則", r => escape(r.id)], ["影響", r => escape(r.impact)], ["撮影数", r => r.captures], ["要素数", r => r.nodes]])}
<h2>操作の流れ（新しい基準値。#210 の S1〜S6 とは別）</h2>${table(report.flows, [["流れ", f => escape(f.flow)], ["幅", f => f.width], ["入力方法", f => escape(f.input ?? "pointer")], ["完了", f => escape(f.completed ?? true)], ["入力", f => escape(f.counts?.input_fields)], ["選択", f => escape(f.counts?.choice_fields)], ["確定", f => escape(f.counts?.confirmations)], ["画面移動", f => escape(f.counts?.page_transitions)], ["入力文字数", f => escape(f.extras?.typed_chars)], ["訂正した既定値", f => escape(f.extras?.corrected_prefilled_fields)], ["Command待ち ms", f => escape(f.extras?.command_wait_ms)], ["INP代理 ms（ラボ）", f => escape(f.extras?.inp_proxy_ms)], ["ポインター", f => escape(JSON.stringify(f.extras?.pointer_types ?? null))], ["目標", f => escape(JSON.stringify(f.target_met))]])}
<h2>通信断</h2>${table(report.offline ?? [], [["画面", o => escape(o.route)], ["幅", o => o.width], ["エラーの表示", o => escape(o.error_shown)], ["入力が残る", o => escape(o.input_kept)], ["入力の固定", o => escape(o.input_locked)], ["再試行", o => escape(o.retry_available)], ["復帰後の再試行で保存", o => escape(o.retry_saved)], ["表示", o => escape((o.alert_texts ?? []).join(" / ").slice(0, 200))], ["画像", o => (o.screenshot ? `<a href="${escape(relative(o.screenshot.file))}">png</a>` : "")]])}
<h2>競合</h2>${table(report.conflict ?? [], [["画面", c => escape(c.route)], ["幅", c => c.width], ["保存前に気づく", c => escape(c.noticed_before_save)], ["Command の応答", c => escape(c.command_status)], ["説明", c => escape(c.explained)], ["入力が残る", c => escape(c.input_kept)], ["読み込み直し", c => escape(c.reload_available)], ["読み込み後", c => escape(JSON.stringify(c.after_reload))], ["画像", c => (c.screenshot ? `<a href="${escape(relative(c.screenshot.file))}">png</a>` : "")]])}
<h2>UI 部品のコントラスト（3:1）</h2>${table(report.contrast ?? [], [["画面", c => escape(c.route)], ["幅", c => c.width], ["部品", c => escape(c.totals?.controls)], ["境界", c => escape(JSON.stringify(c.totals?.boundary ?? null))], ["フォーカス", c => escape(JSON.stringify(c.totals?.focus ?? null))], ["最小の比", c => escape(JSON.stringify(c.totals?.min_ratio ?? null))], ["3:1 未満", c => escape((c.failures ?? []).length)], ["境界なし・アイコンのみ", c => escape((c.observations ?? []).map(item => `${item.selector}(${item.status})`).join(" ").slice(0, 200))]])}
<h2>キーボード</h2>${table(report.keyboard, [["画面", k => escape(k.route)], ["スキップリンク", k => escape(k.skip_link)], ["スキップで main へ", k => escape(k.skip_link_moves_focus_into_main)], ["Tab", k => escape(k.tabs)], ["表示のないフォーカス", k => escape(k.without_indicator)], ["main に入った回", k => escape(k.reached_main_at)]])}
<h2>戻る・再読込・未保存</h2><pre>${escape(JSON.stringify(report.navigation, null, 2))}</pre>
<h2>未評価</h2>${table([...report.unevaluated, ...report.unevaluated_captures.map(item => ({ item: `${item.route} ${item.state} ${item.width}`, reason: item.reason }))], [["項目", u => escape(u.item)], ["理由", u => escape(u.reason)]])}
<h2>撮影</h2>${table(report.captures, [["画面", c => escape(c.route)], ["状態", c => escape(c.state)], ["幅", c => c.width], ["種類", c => escape(c.data_kind)], ["横はみ出し px", c => escape(c.layout?.page_overflow_px)], ["遮蔽", c => escape(c.layout?.occluded_controls)], ["24px未満", c => escape(c.layout?.small_targets)], ["axe", c => escape(c.axe ? JSON.stringify(c.axe.by_impact) : "-")], ["文字の拡大", c => escape(c.text_scale ? `${c.text_scale.median_ratio}倍（切れ ${c.text_clipping?.clipped_text ?? "-"}）` : "")], ["LCP ms", c => escape(c.performance?.lcp_ms)], ["CLS", c => escape(c.performance?.cls)], ["差分", c => escape(c.screenshot?.diff ? c.screenshot.diff.changed_ratio : "比較なし")], ["画像", c => `<a href="${escape(relative(c.screenshot?.file))}">png</a>`]])}
<h2>Vision レビュー</h2><p>${escape(report.vision_review.status)}：${escape(report.vision_review.rubric.join("、"))}。${escape(report.vision_review.note)}</p>
</body></html>
`;
}
