import assert from "node:assert/strict";
import { test } from "node:test";
import { SUITES, summarizePlaywright } from "./ui.mjs";

const json = value => Buffer.from(JSON.stringify(value)).toString("base64");
const report = {
  config: { version: "1.63.0" },
  suites: [{ title: "lp2-operation-baseline.spec.ts", file: "lp2-operation-baseline.spec.ts", specs: [
    { title: "S1", file: "lp2-operation-baseline.spec.ts", tests: [{ projectName: "", status: "expected", results: [{ status: "passed", duration: 10, attachments: [{ name: "S1-1440", contentType: "application/json", body: json({ input_fields: 1 }) }, { name: "trace", contentType: "application/zip", path: "x" }] }] }] },
    { title: "S2", file: "lp2-operation-baseline.spec.ts", tests: [{ status: "unexpected", results: [{ status: "failed", duration: 5, error: { message: "boom\nstack" }, attachments: [] }, { status: "failed", duration: 6, error: { message: "boom again" }, attachments: [] }] }] },
    { title: "S3", file: "lp2-operation-baseline.spec.ts", tests: [{ status: "skipped", results: [] }] },
  ] }],
};

test("every test is kept with its final status, failures and skips included", () => {
  const summary = summarizePlaywright(report, SUITES.baseline);
  assert.deepEqual(summary.totals, { tests: 3, expected: 1, unexpected: 1, flaky: 0, skipped: 1 });
  assert.equal(summary.tests[1].error, "boom again");
  assert.equal(summary.tests[1].attempts, 2);
  assert.equal(summary.tests[2].outcome, "not run");
});

test("JSON attachments become measurements; other attachments are not inlined", () => {
  const summary = summarizePlaywright(report, SUITES.baseline);
  assert.deepEqual(summary.tests[0].measurements, [{ name: "S1-1440", value: { input_fields: 1 } }]);
});

test("the #210 baseline keeps its own unchanged config and is labelled synthetic", () => {
  assert.equal(SUITES.baseline.config, "playwright.config.ts");
  assert.deepEqual(SUITES.baseline.specs, ["tests/browser/lp2-operation-baseline.spec.ts"]);
  assert.equal(SUITES.baseline.data_kind, "synthetic");
});
