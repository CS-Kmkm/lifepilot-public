import { expect, test, type Page } from "@playwright/test";

const limitedMessage = "少し待ってからログインしてください。";

/**
 * Browser specs share one server, whose login route allows 10 attempts per
 * minute. When an earlier spec used up the window, wait it out and retry
 * instead of failing on the intentional limit.
 */
export async function logIn(page: Page) {
  await page.goto("/");
  for (let attempt = 1; ; attempt++) {
    await page.getByLabel("パスワード", { exact: true }).fill("lifepilot-local");
    await page.getByRole("button", { name: "ログイン", exact: true }).click();
    const home = page.getByRole("navigation", { name: "メインメニュー", exact: true });
    const limited = page.getByRole("alert").filter({ hasText: limitedMessage });
    // A fresh local PGlite store can take ~15s to open on the first request.
    await expect(home.or(limited)).toBeVisible({ timeout: 30_000 });
    if (await home.isVisible()) return;
    expect(attempt, "login stayed rate limited after waiting out the window").toBeLessThan(3);
    // 0 means "no timeout"; only a finite budget needs room for the wait.
    if (test.info().timeout > 0) test.info().setTimeout(test.info().timeout + 65_000);
    await page.waitForTimeout(61_000);
  }
}
