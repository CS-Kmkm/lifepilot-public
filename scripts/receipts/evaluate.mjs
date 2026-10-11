import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import ts from "typescript";
// Transpile this standalone pure module without requiring another runtime dependency.
const source = await readFile(new URL("../../src/contracts/receipt-evaluation.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
const { evaluateReceipts } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
if (process.argv[2] === "--benchmark") {
  const runs = 1000;
  const output = [40, 100].map(count => {
    const items = Array.from({ length: count }, (_, i) => ({ name: `Synthetic item ${i}`, amount: 100 + i, product_id: `synthetic-${i}`, quantity: 1, unit: "個" }));
    const receipt = { date: "2026-10-08", total: items.reduce((s, i) => s + i.amount, 0), items };
    const cases = [{ id: `synthetic-${count}`, ground_truth: receipt, extracted: receipt, suggestions: items.map((item, index) => ({ index, product_id: item.product_id, quantity: 1, unit: "個" })) }];
    const start = performance.now(); for (let i = 0; i < runs; i++) evaluateReceipts(cases);
    return { items: count, runs, elapsed_ms: performance.now() - start, metrics: evaluateReceipts(cases) };
  });
  console.log(JSON.stringify({ synthetic_only: true, scope: "offline evaluator CPU time; excludes inference and UI", node: process.version, output }, null, 2));
} else {
  if (!process.argv[2]) throw new Error("Usage: node scripts/receipts/evaluate.mjs <cases.json> | --benchmark");
  const cases = JSON.parse(await readFile(process.argv[2], "utf8"));
  if (!Array.isArray(cases)) throw new Error("Input must be an array of ReceiptEvaluationCase records");
  console.log(JSON.stringify(evaluateReceipts(cases), null, 2));
}
