// Run the existing export implementation without starting Next or changing its build.
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const sourceRoot = new URL('../../src/', import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    let candidate;
    if (specifier.startsWith('@/')) candidate = new URL(specifier.slice(2), sourceRoot);
    else if (specifier.startsWith('.') && context.parentURL?.startsWith(sourceRoot.href)) candidate = new URL(specifier, context.parentURL);
    if (candidate?.href.startsWith(sourceRoot.href)) {
      for (const suffix of ['', '.ts', '/index.ts']) {
        const url = new URL(candidate.href + suffix);
        if (url.pathname.endsWith('.ts') && existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot.href) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText };
    }
    return nextLoad(url, context);
  },
});
