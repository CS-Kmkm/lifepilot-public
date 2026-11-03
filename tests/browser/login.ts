import { expect, test, type Page } from "@playwright/test";

const defaultPassword = () => process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const limiterWaitMs = 75_000;

/**
 * Signs in through the API. The real limiter admits 10 attempts a minute for the whole owner, and specs that run one
 * after another on one server share it, so a 429 waits for the window to move instead of failing (#198). A rejected
 * attempt is not recorded, so retrying never extends the window. Waiting extends the test's timeout by as much.
 */
export async function apiLogin(page: Page, origin: string, password = defaultPassword()) {
  const deadline = Date.now() + limiterWaitMs;
  let waited = false;
  for (;;) {
    const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin } });
    if (response.status() !== 429 || Date.now() > deadline) {
      expect(response.status(), "API login").toBe(200);
      return;
    }
    if (!waited) test.info().setTimeout(test.info().timeout + limiterWaitMs);
    waited = true;
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
}

/**
 * Signs in through the visible form (the login page or the expired-session dialog). A 429 submits again after a
 * pause, for the same reason as apiLogin; the form keeps the password after a refusal. Done when the field is gone.
 * With `keyboard`, the focused field is typed into and submitted with Enter.
 */
export async function formLogin(page: Page, password = defaultPassword(), { keyboard = false } = {}) {
  const field = page.getByLabel("パスワード", { exact: true });
  if (keyboard) {
    await expect(field).toBeFocused({ timeout: 30_000 });
    await page.keyboard.type(password);
  } else {
    await expect(field).toBeVisible({ timeout: 30_000 });
    await field.fill(password);
  }
  const deadline = Date.now() + limiterWaitMs;
  let waited = false;
  for (;;) {
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/login" && r.request().method() === "POST"),
      keyboard ? field.press("Enter") : page.getByRole("button", { name: "ログイン", exact: true }).click(),
    ]);
    if (response.status() !== 429 || Date.now() > deadline) {
      expect(response.status(), "form login").toBe(200);
      await expect(field).toBeHidden({ timeout: 30_000 });
      return;
    }
    if (!waited) test.info().setTimeout(test.info().timeout + limiterWaitMs);
    waited = true;
    await page.waitForTimeout(5_000);
  }
}
