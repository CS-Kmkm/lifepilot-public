import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { extractWithCodex, codexReceiptEnvironment } from "../src/platform/receipt-codex";
import { RECEIPT_PROMPT, receiptOutputSchema, parseReceiptOutput } from "../src/platform/receipt-providers";

const original = { mime: "image/png", bytes: Buffer.from("hello") };
function fake(accountType = "chatgpt", used: number | null = 0, status = "completed", credits = false, item = "agentMessage") {
  const script = `const readline=require('node:readline');
    const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
    readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.id)return;
      let result={};
      if(m.method==='account/read')result={account:{type:${JSON.stringify(accountType)}}};
      if(m.method==='account/rateLimits/read')result={rateLimits:{primary:{usedPercent:${used}},secondary:{usedPercent:0},credits:{hasCredits:${credits},unlimited:false}},rateLimitsByLimitId:{base_model_inference:{primary:{usedPercent:0}}}};
      if(m.method==='thread/start'){
        if(m.params.ephemeral!==true||m.params.environments.length!==0||m.params.config.forced_login_method!=='chatgpt')process.exit(2);
        result={thread:{id:'fixture'}};
      }
      send({id:m.id,result});
      if(m.method==='turn/start'){
        send({method:'item/started',params:{item:{type:${JSON.stringify(item)}}}});
        send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'{"result":"fixture"}'}}});
        send({method:'turn/completed',params:{turn:{status:${JSON.stringify(status)}}}});
      }
    });`;
  return () => spawn(process.execPath, ["-e", script], { windowsHide: true, stdio: "pipe" });
}
describe("Codex receipt app-server protocol", () => {
  it("stops a running app-server process when cancelled", async () => {
    const controller = new AbortController();
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "pipe" });
    const extraction = extractWithCodex(original, "fixture", {}, "fixture", () => child, controller.signal);
    controller.abort();
    await expect(extraction).rejects.toThrow("APIへの切替は行いません");
    await new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once("exit", () => resolve()); });
  });
  it("initializes an ephemeral subscription turn with no environment and returns only final output", async () => {
    expect(await extractWithCodex(original, "fixture", {}, "fixture", fake())).toBe('{"result":"fixture"}');
  });
  it.each([["apiKey", 0, "completed"], ["chatgpt", 100, "completed"], ["chatgpt", 90, "completed"], ["chatgpt", null, "completed"], ["chatgpt", 0, "failed"]] as const)("fails closed for %s / usage %s / %s", async (account, usage, status) => {
    await expect(extractWithCodex(original, "fixture", {}, "fixture", fake(account, usage, status))).rejects.toThrow("APIへの切替は行いません");
  });
  it("rejects credit-backed usage and unknown tool items", async () => {
    await expect(extractWithCodex(original, "fixture", {}, "fixture", fake("chatgpt", 0, "completed", true))).rejects.toThrow();
    await expect(extractWithCodex(original, "fixture", {}, "fixture", fake("chatgpt", 0, "completed", false, "imageView"))).rejects.toThrow();
  });
  it("passes OS/login paths but no app credentials or API-key overrides", () => {
    expect(codexReceiptEnvironment({ Path: "tools", USERPROFILE: "profile", CODEX_HOME: "login", OPENAI_API_KEY: "secret", CODEX_API_KEY: "secret", DATABASE_URL: "secret", LIFEPILOT_SESSION_SECRET: "secret" })).toEqual({ Path: "tools", USERPROFILE: "profile", CODEX_HOME: "login", NODE_ENV: "production" });
  });
});

it.skipIf(process.env.LIFEPILOT_TEST_CODEX !== "1")("optional real Codex extraction of a synthetic receipt only", async () => {
  const image = readFileSync(".ai/test-results/receipt-fixture.png");
  // The fixture explicitly says it is not a real transaction. Ask only for transcription,
  // retaining that warning; this smoke test never creates a ledger entry.
  const prompt = `${RECEIPT_PROMPT} This is a synthetic verification receipt. Transcribe its visible date, merchant, amounts and items even though its footer says it is a test. Keep a synthetic-data warning; do not represent it as a real purchase.`;
  const output = await extractWithCodex({ mime: "image/png", bytes: image }, prompt, receiptOutputSchema, process.env.LIFEPILOT_RECEIPT_CODEX_MODEL ?? "gpt-6-sol");
  const draft = parseReceiptOutput(output);
  expect(draft.total, JSON.stringify(draft)).toBe(324); expect(draft.date).toBe("2026-10-01"); expect(draft.items.length).toBeGreaterThan(0);
}, 150000);
