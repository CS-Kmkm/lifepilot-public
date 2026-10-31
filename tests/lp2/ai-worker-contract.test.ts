import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as worker from "../../scripts/ai-worker/consultation.mjs";
import * as contract from "../../src/contracts/lp2-ai-context";

// #182 step 4: the PC worker (scripts/ai-worker, plain Node) checks Codex's output before it reaches LifePilot. Its bounds
// and the answers it accepts must stay within the server's input schema, or a checked answer is still refused there.
describe("PC worker answer check against the server contract", () => {
  it("uses the server's bounds", () => {
    expect([worker.maximumAnswerLines, worker.maximumAnswerLineLength, worker.maximumProposals]).toEqual([contract.maximumAnswerLines, contract.maximumAnswerLineLength, contract.maximumProposals]);
    expect(worker.maximumAnswerBytes).toBe(256 * 1024);
  });
  it("accepts only answers the worker answer input takes", () => {
    const ref = { type: "product", id: randomUUID(), revision: 3 };
    const longest = { answer: [{ text: "あ".repeat(worker.maximumAnswerLineLength), refs: Array(worker.maximumLineRefs).fill(ref) }], proposals: [{ kind: "plan", title: "豚汁", occurred_on: "2093-06-02", ingredients: [] }] };
    const read = worker.readAnswer(JSON.stringify(longest))!;
    expect(read).not.toBeNull();
    expect(contract.workerAnswerInput.safeParse({ claim_token: randomUUID(), ...read, model_version: "gpt-6.1-sol" }).success).toBe(true);
    // One more character, ref or line is refused by both.
    for (const over of [{ answer: [{ text: "あ".repeat(worker.maximumAnswerLineLength + 1), refs: [] }], proposals: [] }, { answer: [{ text: "x", refs: Array(worker.maximumLineRefs + 1).fill(ref) }], proposals: [] },
      { answer: Array(worker.maximumAnswerLines + 1).fill({ text: "x", refs: [] }), proposals: [] }, { answer: [{ text: "x", refs: [{ ...ref, id: "not-a-uuid" }] }], proposals: [] }]) {
      expect(worker.readAnswer(JSON.stringify(over))).toBeNull();
      expect(contract.workerAnswerInput.safeParse({ claim_token: randomUUID(), ...over, model_version: "m" }).success).toBe(false);
    }
  });
});
