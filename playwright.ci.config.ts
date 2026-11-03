import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// CI runs a smoke of the main flows (#195): the full browser suite and the measurement specs (acquisition samples,
// operation burden, menu reach) run locally before shipping, which costs no Actions minutes. The specs here share one
// server and the real login limiter (10 a minute); every spec signs in through tests/browser/login.ts, which waits a
// refusal out (#198).
export const smokeSpecs = [
  "lp2-ai-context.spec.ts",
  "lp2-food.spec.ts",
  "lp2-home-density.spec.ts",
  "lp2-inventory.spec.ts",
  "lp2-navigation-provenance.spec.ts",
  "lp2-settings.spec.ts",
];

export default defineConfig(base, {
  testMatch: smokeSpecs,
  reporter: [["list"], ["junit", { outputFile: ".ai/test-results/ci/browser.xml" }]],
  use: { baseURL: "http://127.0.0.1:3100", trace: "off", video: "off", screenshot: "off" },
  webServer: [
    {
      command: "pnpm start --port 3100",
      url: "http://127.0.0.1:3100",
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
