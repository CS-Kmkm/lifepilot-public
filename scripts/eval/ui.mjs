// UI evaluation suites and the summary of a Playwright JSON report (#229 A01; A04 adds suites).
// The #210 baseline runs under the unchanged playwright.config.ts so its conditions stay those of
// docs/refactoring/operation-baseline-20261113.md; new suites get their own config and their own baseline values.

/** name -> { specs, config, data_kind }. data_kind keeps report series apart (#229: public / semi-synthetic / synthetic / mock). */
export const SUITES = Object.freeze({
  baseline: Object.freeze({ name: "baseline", specs: ["tests/browser/lp2-operation-baseline.spec.ts"], config: "playwright.config.ts", data_kind: "synthetic", reference: "docs/refactoring/operation-baseline-20261113.md",
    // The #210 conditions: the spec sets its own viewports and random tags; the runner fixes neither TZ nor a seed.
    fixed: Object.freeze({ timezone: null, seed: null, viewports: ["1440x900", "360x800"], note: "conditions of operation-baseline-20261113.md; the browser timezone is the host's and the spec computes dates in Asia/Tokyo" }) }),
  // #229 A04: manifest-driven captures and new flows on the A03 scenarios. Two servers: "empty" (never written to) and
  // "seeded" (scenarios seeded through Commands before Playwright). Its own config and its own baseline values.
  capture: Object.freeze({ name: "capture", specs: ["tests/browser/eval/capture.eval.ts", "tests/browser/eval/flows.eval.ts", "tests/browser/eval/states.eval.ts"], config: "playwright.eval.config.ts", data_kind: "per-capture (synthetic / semi-synthetic / mixed, see ui-report.json series)", reference: "docs/evaluation/ui.md",
    servers: Object.freeze(["seeded", "empty"]), seed: true, report: true,
    fixed: Object.freeze({ timezone: "Asia/Tokyo", seed: 229, viewports: ["320x800", "360x800", "390x800", "768x1024", "1440x900"], note: "playwright.eval.config.ts: locale ja-JP, deviceScaleFactor 1, light colour scheme, reduced motion, one worker; scenario seed 229" }) }),
});

function decode(attachment) {
  if (attachment.contentType !== "application/json" || attachment.body === undefined) return undefined;
  try { return JSON.parse(Buffer.from(attachment.body, "base64").toString("utf8")); } catch { return { unparsable: true }; }
}

/**
 * Flattens a Playwright JSON report into per-test outcomes and every JSON attachment (measure()/density() values).
 * A test counts by its final status; retries are kept as `attempts`. Nothing is dropped: failed and skipped tests stay.
 */
export function summarizePlaywright(report, suite) {
  const tests = [];
  const walk = (node, titles) => {
    for (const spec of node.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const results = test.results ?? [];
        const last = results.at(-1);
        tests.push({
          title: [...titles, spec.title].filter(Boolean).join(" > "), file: spec.file, project: test.projectName ?? "",
          status: test.status ?? "unknown", outcome: last?.status ?? "not run", attempts: results.length, duration_ms: results.reduce((sum, result) => sum + (result.duration ?? 0), 0),
          error: last?.error?.message ? String(last.error.message).split("\n")[0].slice(0, 300) : null,
          measurements: results.flatMap(result => (result.attachments ?? []).map(attachment => ({ name: attachment.name, value: decode(attachment) })).filter(entry => entry.value !== undefined)),
        });
      }
    }
    for (const child of node.suites ?? []) walk(child, [...titles, child.title && !child.title.endsWith(".ts") ? child.title : ""]);
  };
  for (const root of report.suites ?? []) walk(root, []);
  const count = status => tests.filter(test => test.status === status).length;
  return {
    data_kind: suite.data_kind, reference: suite.reference ?? null, specs: suite.specs, config: suite.config,
    totals: { tests: tests.length, expected: count("expected"), unexpected: count("unexpected"), flaky: count("flaky"), skipped: count("skipped") },
    playwright_version: report.config?.version ?? null,
    tests,
  };
}
