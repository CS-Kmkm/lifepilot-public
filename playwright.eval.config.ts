import { defineConfig } from "@playwright/test";

// UI evaluation suites of #229 A04 (pnpm eval:ui --suite capture). The #210 baseline keeps playwright.config.ts.
// Fixed conditions: timezone, locale, device scale, reduced motion and one worker, so captures of the same route, state
// and viewport are comparable between runs. The viewport is set per capture by the specs.
export default defineConfig({
  // *.eval.ts, not *.spec.ts: the default `playwright test` (playwright.config.ts, testDir tests/browser) must not pick these up.
  testDir: "./tests/browser/eval", testMatch: "**/*.eval.ts", timeout: 300_000, workers: 1, fullyParallel: false,
  expect: { timeout: 15_000 },
  outputDir: ".ai/test-results/browser-eval", reporter: "list",
  use: {
    baseURL: process.env.LIFEPILOT_TEST_ORIGIN ?? "http://127.0.0.1:3000",
    timezoneId: "Asia/Tokyo", locale: "ja-JP", deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce",
    viewport: { width: 1440, height: 900 }, trace: "retain-on-failure",
  },
});
