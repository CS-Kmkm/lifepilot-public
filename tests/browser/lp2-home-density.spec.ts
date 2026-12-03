import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// Real canonical Commands and reads against the configured synthetic LP2 server; no mocked DTOs.
// A dedicated run date and wardrobe filter isolate this density case from other browser stories.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 9);
let from = "", to = "", params = "";
const origin = () => new URL(test.info().project.use.baseURL!).origin;

async function command(page: Page, kind: string, payload: Record<string, unknown>) {
  const response = await page.request.post("/api/lp2/commands", {
    data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } },
    headers: { origin: origin() },
  });
  expect(response.status(), kind).toBe(200);
  return response.json();
}

test("Home lists a later real plan even when its first 100 mixed records are all activities", async ({ page }) => {
  test.setTimeout(180_000);
  await apiLogin(page, origin(), password);
  // Two far-future days with no record of any domain or status. The start is at most 2100-01-01 + 29,999 days
  // (2182-02) and 20 retries add at most 40 days, so the period never passes 2199-12-31.
  let start = Date.UTC(2100, 0, 1) + Math.floor(Math.random() * 30_000) * 86_400_000, free = false;
  for (let attempt = 0; attempt < 20 && !free; attempt++, start += 2 * 86_400_000) {
    from = new Date(start).toISOString().slice(0, 10); to = new Date(start + 86_400_000).toISOString().slice(0, 10);
    const used = await page.request.get(`/api/lp2/timeline?from=${from}&to=${to}&tz=Asia%2FTokyo&status=all&limit=1`);
    expect(used.status(), "period check").toBe(200);
    free = !(await used.json()).items.length;
  }
  expect(free, "find an unused synthetic period").toBe(true);
  params = new URLSearchParams({ from, to, tz: "Asia/Tokyo", domains: "wardrobe" }).toString();
  // Fixed-date actuals sort at the start of from; the plan is on the following date.
  // Sequential writes exercise the real owner transaction without overwhelming its lock queue.
  for (let index = 0; index < 101; index++) await command(page, "activity.create", {
    title: `密集日の衣服記録 ${tag} ${index}`, domains: ["wardrobe"], time: { kind: "unknown", local_date: from },
  });
  const title = `次の日の衣服予定 ${tag}`;
  const created = await command(page, "schedule.create", {
    title, domains: ["wardrobe"], time: { kind: "date", local_date: to, estimated_minutes: 10 },
  });
  const response = await page.request.get(`/api/lp2/timeline?${params}&limit=100`);
  expect(response.status()).toBe(200);
  const first = await response.json();
  expect(first.items).toHaveLength(100);
  expect(first.has_more).toBe(true);
  expect(first.items.every((item: { type: string }) => item.type === "activity")).toBe(true);
  expect(first.items.some((item: { id: string }) => item.id === created.schedule_id)).toBe(false);

  // Home over a period reads its next plans as plans-only pages (#97), so the activities cannot push the plan off.
  await page.goto(`/home?${params}`);
  const plans = page.locator(".lp2-hero-plans");
  const shown = plans.getByRole("link", { name: title, exact: true });
  await expect(shown).toHaveAttribute("href", new RegExp(`/records/schedule/${created.schedule_id}\\?`));
  await expect(plans).not.toContainText("この期間の予定はありません。");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(shown).toBeVisible();
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, "dense Home horizontal overflow").toBeLessThanOrEqual(size.width);
  await page.screenshot({ path: test.info().outputPath("home-dense-plans-390-viewport.png") });
  await page.screenshot({ path: test.info().outputPath("home-dense-plans-390.png"), fullPage: true });
  // The full list holds the same plan after the activities.
  await page.goto(`/manage/calendar?${params}`);
  await expect(page.getByRole("heading", { name: "予定", exact: true, level: 1 })).toBeVisible();
  // Calendar pages hold 50 rows, so two continuations expose the schedule its first page omits.
  for (let index = 0; index < 2; index++) {
    const more = page.getByRole("button", { name: "さらに表示", exact: true });
    await expect(more).toBeEnabled();
    await more.click();
  }
  // The deadline overview also links this Schedule; this story verifies the continued timeline page.
  const plan = page.getByTestId(`plans-date-${to}`).getByRole("link", { name: title, exact: true });
  await expect(plan).toBeVisible();
  await expect(plan).toHaveAttribute("href", new RegExp(`/records/schedule/${created.schedule_id}\\?`));
});

test("「この日にやること」 keeps the day's plan and Task when the day holds more than 100 activities (#213)", async ({ page }) => {
  test.setTimeout(240_000);
  await apiLogin(page, origin(), password);
  // A free day long in the past (1981–1999), so no other story's record is on the day itself.
  let day = "", free = false;
  for (let attempt = 0; attempt < 40 && !free; attempt++) {
    day = `${1981 + Math.floor(Math.random() * 19)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}-${String(1 + Math.floor(Math.random() * 28)).padStart(2, "0")}`;
    const used = await page.request.get(`/api/lp2/timeline?from=${day}&to=${day}&tz=Asia%2FTokyo&status=all&limit=1`);
    expect(used.status(), "day check").toBe(200);
    free = !(await used.json()).items.length;
  }
  expect(free, "find an unused synthetic day").toBe(true);
  for (let index = 0; index < 101; index++) await command(page, "activity.create", {
    title: `密集日の記録 ${tag} ${index}`, domains: [], time: { kind: "unknown", local_date: day },
  });
  // The plan starts at the end of the day, after every activity in the timeline's order.
  const plan = `夜の予定 ${tag}`, task = `この日のタスク ${tag}`;
  const created = await command(page, "schedule.create", { title: plan, domains: [], time: { kind: "interval", start: `${day}T22:00:00+09:00`, end: `${day}T23:00:00+09:00`, timezone: "Asia/Tokyo" } });
  await command(page, "task.create", { title: task, intended_on: day });
  const first = await (await page.request.get(`/api/lp2/timeline?from=${day}&to=${day}&tz=Asia%2FTokyo&limit=100`)).json();
  expect(first.items).toHaveLength(100);
  expect(first.has_more).toBe(true);
  expect(first.items.some((item: { id: string }) => item.id === created.schedule_id)).toBe(false);

  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.goto(`/home?from=${day}&to=${day}&tz=Asia%2FTokyo`);
    const today = page.getByTestId("home-today");
    await expect(today.getByRole("link", { name: plan, exact: true })).toHaveAttribute("href", new RegExp(`/records/schedule/${created.schedule_id}\?`));
    await expect(today.getByRole("link", { name: task, exact: true })).toBeVisible();
    // Other stories' overdue Tasks on the shared server may be listed too; this story's Task is listed once.
    await expect(today.getByTestId("today-task").filter({ hasText: tag })).toHaveCount(1);
    const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
    expect(width.scroll, "dense day Home horizontal overflow").toBeLessThanOrEqual(width.width);
  }
});
