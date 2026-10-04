import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/browser", timeout: 60000, workers: 1,
  expect: { timeout: 15000 },
  outputDir: ".ai/test-results/browser", reporter: "list",
  use: { baseURL: process.env.LIFEPILOT_TEST_ORIGIN ?? "http://127.0.0.1:3000", viewport: { width: 1440, height: 1000 }, trace: "retain-on-failure" },
});
