// Imports an app TypeScript module from an evaluation script (#230 C02). The hooks are registered once per process.
import { register } from "node:module";

let registered = false;
/** `path` is relative to the repository root, e.g. "src/lp2/diary-extraction.ts". */
export function importAppTs(path) {
  if (!registered) {
    register(new URL("./hooks.mjs", import.meta.url));
    registered = true;
  }
  return import(new URL(`../../../${path}`, import.meta.url).href);
}
