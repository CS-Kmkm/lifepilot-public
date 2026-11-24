import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_ENV, format, summarize, versionAtLeast } from "./doctor.mjs";

test("a missing required item fails; optional ones only warn", () => {
  const result = summarize([
    { name: "node", ok: true, required: true, detail: "" },
    { name: "chromium", ok: false, required: true, detail: "run: pnpm eval:setup" },
    { name: "uv", ok: false, required: false, detail: "" },
    { name: "env:X", ok: null, required: false, detail: "not set" },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ["chromium"]);
  assert.match(format(result), /FAIL chromium/);
  assert.match(format(result), /warn uv/);
});

test("a required item that was not checked counts as missing", () => {
  assert.deepEqual(summarize([{ name: "postgres", ok: null, required: true, detail: "" }]).missing, ["postgres"]);
});

test("model variables are reported by name only", () => {
  for (const name of MODEL_ENV) assert.match(name, /^LIFEPILOT_EVAL_/);
});

test("version comparison", () => {
  assert.equal(versionAtLeast("v22.18.0", "22.18.0"), true);
  assert.equal(versionAtLeast("22.9.1", "22.18.0"), false);
  assert.equal(versionAtLeast("23.0.0", "22.18.0"), true);
});
