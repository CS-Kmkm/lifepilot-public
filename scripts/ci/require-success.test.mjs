import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const gate = fileURLToPath(new URL("./require-success.mjs", import.meta.url));
test("passing dependencies allow publication", () => {
  assert.equal(spawnSync(process.execPath, [gate, "success", "success"]).status, 0);
});
for (const result of ["failure", "cancelled", "skipped", "", "unknown"]) {
  test(`a ${result || "missing"} dependency blocks publication`, () => {
    assert.equal(spawnSync(process.execPath, [gate, "success", result]).status, 1);
  });
}
test("missing dependency evidence blocks publication", () => {
  assert.equal(spawnSync(process.execPath, [gate]).status, 1);
});
