import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig(base, {
  reporter: [["list"], ["junit", { outputFile: ".ai/test-results/ci/browser.xml" }]],
  use: { baseURL: "http://127.0.0.1:3100", trace: "off", video: "off", screenshot: "off" },
  webServer: [
    // Synthetic OpenAI-compatible vision provider, so the receipt workflow runs instead of being skipped.
    { command: "node tests/fixtures/receipt-local.mjs", url: "http://127.0.0.1:11439/props", reuseExistingServer: false, timeout: 30_000, env: { LIFEPILOT_TEST_RECEIPT_DELAY_MS: "3000" } },
    { command: "node tests/fixtures/assistant-local.mjs", url: "http://127.0.0.1:8096", reuseExistingServer: false, timeout: 30_000 },
    {
      command: "pnpm start --port 3100",
      url: "http://127.0.0.1:3100",
      reuseExistingServer: false,
      timeout: 120_000,
      env: { LIFEPILOT_RECEIPT_LOCAL_MODEL: "receipt-test-fixture", LIFEPILOT_RECEIPT_LOCAL_URL: "http://127.0.0.1:11439", LIFEPILOT_RECEIPT_TIMEOUT_SECONDS: "60", LIFEPILOT_ASSISTANT_LOCAL_MODEL: "synthetic", LIFEPILOT_ASSISTANT_LOCAL_URL: "http://127.0.0.1:8096" },
    },
  ],
});
