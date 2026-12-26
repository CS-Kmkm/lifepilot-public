import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// CI runs a smoke of the main flows (#195): the full browser suite and the measurement specs (acquisition samples,
// operation burden, menu reach) run locally before shipping, which costs no Actions minutes. The specs here share one
// server and the real login limiter (10 a minute); every spec signs in through tests/browser/login.ts, which waits a
// refusal out (#198).
// #231 A09: lp2-a11y-smoke.spec.ts (axe and the visual comparison of the main screens) runs on a second server with its
// own fresh database (LIFEPILOT_LP2_UI_DATABASE_URL), so what it shows does not depend on what the other specs wrote.
// #266 A1: that server's clock starts at the gate's synthetic day (scripts/ci/ui-gate-clock.mjs), so the day has begun.
export const smokeSpecs = [
  "lp2-a11y-smoke.spec.ts",
  "lp2-ai-context.spec.ts",
  "lp2-food.spec.ts",
  "lp2-home-density.spec.ts",
  "lp2-inventory.spec.ts",
  "lp2-navigation-provenance.spec.ts",
  "lp2-settings.spec.ts",
];

// Ports default to 3100/3101 (CI); a local run may move them (LIFEPILOT_CI_PORT, LIFEPILOT_UI_GATE_PORT).
const smokePort = process.env.LIFEPILOT_CI_PORT ?? "3100";
const uiGatePort = process.env.LIFEPILOT_UI_GATE_PORT ?? "3101";
process.env.LIFEPILOT_UI_GATE_ORIGIN ??= `http://127.0.0.1:${uiGatePort}`;
const uiGateDatabase = process.env.LIFEPILOT_LP2_UI_DATABASE_URL;
const uiGateClock = `--import=${pathToFileURL(join(__dirname, "scripts/ci/ui-gate-clock.mjs")).href}`;

export default defineConfig(base, {
  testMatch: smokeSpecs,
  // JUnit for the failure evidence; the JSON report (never uploaded) feeds scripts/ci/ui-gate.mjs.
  reporter: [["list"], ["junit", { outputFile: ".ai/test-results/ci/browser.xml" }], ["json", { outputFile: ".ai/test-results/ci-json/browser.json" }]],
  use: { baseURL: `http://127.0.0.1:${smokePort}`, trace: "off", video: "off", screenshot: "off" },
  webServer: [
    {
      command: `pnpm start --port ${smokePort}`,
      url: `http://127.0.0.1:${smokePort}`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // Without its own database the gate server would share the smoke's; the spec then refuses the non-empty data.
      command: `pnpm start --port ${uiGatePort}`,
      url: `http://127.0.0.1:${uiGatePort}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { LIFEPILOT_UI_GATE_CLOCK: "1", NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} ${uiGateClock}`.trim(), ...(uiGateDatabase ? { LIFEPILOT_LP2_DATABASE_URL: uiGateDatabase } : {}) },
    },
  ],
});
