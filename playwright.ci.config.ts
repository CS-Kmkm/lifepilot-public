import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig(base, {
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
