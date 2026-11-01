import { expect, test, type Page } from "@playwright/test";

/**
 * Signs in through the API. The real limiter admits 10 attempts a minute for the whole owner, and specs that run one
 * after another on one server share it, so a 429 waits for the window to move instead of failing (#198). A rejected
 * attempt is not recorded, so retrying never extends the window. Waiting extends the test's timeout by as much.
 */
export async function apiLogin(page: Page, origin: string, password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local") {
  const deadline = Date.now() + 75_000;
  let waited = false;
  for (;;) {
    const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin } });
    if (response.status() !== 429 || Date.now() > deadline) {
      expect(response.status(), "API login").toBe(200);
      return;
    }
    if (!waited) test.info().setTimeout(test.info().timeout + 75_000);
    waited = true;
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
}
