// Module hooks that let the Node evaluation scripts import app TypeScript (src/**/*.ts) without a build step or flags
// (#230 C02): an extensionless relative import from a .ts file resolves to the .ts file, and .ts sources are compiled
// with Node's own type stripper in transform mode (parameter properties, enums). No path aliases: the imported files
// must use relative imports.
import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

// The hooks run on their own thread: only the stripper's "experimental" notice is silenced there, every other warning stays.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) => (String(warning?.message ?? warning).startsWith("stripTypeScriptTypes is an experimental") ? undefined : emit.call(process, warning, ...rest));

export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && context.parentURL?.startsWith("file:") && context.parentURL.endsWith(".ts") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
    const url = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url.startsWith("file:") && url.endsWith(".ts")) {
    return { format: "module", source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url }), shortCircuit: true };
  }
  return next(url, context);
}
