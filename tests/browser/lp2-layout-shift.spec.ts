import { expect, test } from "@playwright/test";
import { apiLogin } from "./login";

// #231 B11: a part that loads late never pushes what sits below it, and a #fragment link still reaches a target that
// is laid out only once the part above it has loaded (AfterLoad).
for (const width of [1440, 360]) test(`settings: no layout shift and #ai-permissions is scrolled to (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await apiLogin(page, new URL(test.info().project.use.baseURL!).origin);
  await page.addInitScript(() => {
    const shifts = [] as number[];
    (window as unknown as { __shifts: number[] }).__shifts = shifts;
    new PerformanceObserver(list => { for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!entry.hadRecentInput) shifts.push(entry.value); })
      .observe({ type: "layout-shift", buffered: true });
  });
  await page.goto("/settings#ai-permissions");
  const target = page.locator("#ai-permissions");
  await expect(target).toBeInViewport();
  await expect(page.getByRole("heading", { name: "表示と許可", exact: true, level: 1 })).toBeAttached();
  await page.waitForTimeout(500);
  const total = await page.evaluate(() => (window as unknown as { __shifts: number[] }).__shifts.reduce((sum, value) => sum + value, 0));
  expect(total, "layout shift on /settings").toBeLessThan(0.1);
  // Scrolled clear of the sticky top bar.
  const top = await target.evaluate(element => element.getBoundingClientRect().top);
  const bar = await page.locator(".lp2-topbar").evaluate(element => element.getBoundingClientRect().bottom);
  expect(top).toBeGreaterThanOrEqual(bar - 1);
});
