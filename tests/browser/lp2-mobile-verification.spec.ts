import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";
import { onlyDeadlinesNamed } from "./own-data";

// #230 B04: wide mobile and contrast checks. Narrow widths (320/360/390px) never scroll sideways, a focused field on a
// short (keyboard-sized) viewport is not hidden under the top bar or bottom bar, long unbroken text and a failed read
// wrap inside 320px, list filters survive a detail and Back, and the active tab keeps a visible border at 1440px and
// 360px. Real reads and Commands against a synthetic LP2 database; fixtures use far-future dates with a run tag.
// The real login limiter admits 10 attempts a minute: every test shares one session kept in memory (as lp2-time does).
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2042, 0, 1) + Math.floor(Math.random() * 18_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const view = (day: string, extra = "") => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}${extra}`;
// The household, chores and wardrobe screens live under /domains (there is no /manage/household, /manage/chores or /manage/wardrobe).
const routes = ["/capture", "/records/review", "/settings", "/settings/connections", "/manage/time", "/manage/money", "/manage/inventory", "/manage/tasks",
  "/domains/household", "/domains/chores", "/domains/wardrobe", "/review", "/search"];

let session: Awaited<ReturnType<ReturnType<Page["context"]>["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin());
  session = await page.context().cookies();
}
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
/** The page heading is shown and no read is still loading. */
async function settled(page: Page) {
  await expect(page.locator("#lp2-main h1").first()).toBeVisible();
  await expect(page.locator("#lp2-main [role=status]").filter({ hasText: /読み込(んでいます|み中)/ })).toHaveCount(0);
}
/** Elements reaching past the right edge, named for the failure message; empty when the page does not scroll sideways. */
async function overflow(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    if (root.scrollWidth <= root.clientWidth) return [];
    return [`scrollWidth ${root.scrollWidth} > clientWidth ${root.clientWidth}`, ...[...document.querySelectorAll<HTMLElement>("#lp2-main *")]
      .filter(element => element.getBoundingClientRect().right > root.clientWidth + 0.5)
      .slice(0, 8)
      .map(element => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}.${[...element.classList].join(".")} "${element.textContent?.trim().slice(0, 30) ?? ""}"`)];
  });
}
/**
 * The part of target between the top bar's bottom and the bottom bar's top (or the viewport's edge), and whether the
 * point at its middle is target itself: a field under either bar has no such part, or another element answers there.
 */
async function uncovered(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  const height = page.viewportSize()!.height;
  const top = await page.locator(".lp2-topbar").boundingBox();
  const bar = page.locator(".lp2-tabbar");
  const bottom = await bar.isVisible() ? await bar.boundingBox() : null;
  const from = Math.max(box.y, top ? top.y + top.height : 0, 0);
  const to = Math.min(box.y + box.height, bottom ? bottom.y : height, height);
  const visible = Math.max(0, to - from);
  const hit = visible > 0 && await target.evaluate((element, point) => {
    const at = document.elementFromPoint(point.x, point.y);
    return !!at && (at === element || element.contains(at));
  }, { x: box.x + Math.min(box.width / 2, 40), y: from + visible / 2 });
  return { visible, needed: Math.min(box.height, 20), hit };
}

for (const width of [320, 360, 390] as const) {
  test(`key screens do not scroll sideways (${width}px)`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height: 800 });
    await useSession(page);
    const failures: Record<string, string[]> = {};
    for (const route of routes) {
      await page.goto(route);
      await settled(page);
      const found = await overflow(page);
      if (found.length) failures[route] = found;
    }
    expect(failures).toEqual({});
  });
}

test("short viewport (360x450, keyboard open): focused fields come into view clear of the top bar and bottom bar", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 450 });
  await useSession(page);
  for (const route of ["/records/new", "/capture"]) {
    await page.goto(route);
    await settled(page);
    const fields = page.locator("#lp2-main").locator("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select").filter({ visible: true });
    const count = Math.min(await fields.count(), 6);
    expect(count, `${route} has form fields`).toBeGreaterThan(0);
    for (let index = 0; index < count; index++) {
      const field = fields.nth(index);
      await field.focus();
      await expect(field).toBeFocused();
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeInViewport();
      const { visible, needed, hit } = await uncovered(page, field);
      const name = `${route} field ${index} (${await field.evaluate(element => element.id || element.getAttribute("name") || element.tagName)})`;
      expect(visible, `${name} is not under the bars`).toBeGreaterThanOrEqual(needed);
      expect(hit, `${name} is not covered at its visible middle`).toBe(true);
    }
    expect(await overflow(page)).toEqual([]);
  }
  // The named primary fields in particular.
  await page.goto("/records/new");
  const title = page.getByLabel("内容", { exact: true });
  await title.focus();
  await title.scrollIntoViewIfNeeded();
  expect((await uncovered(page, title)).hit).toBe(true);
  await page.goto("/capture");
  const raw = page.locator("#capture-raw");
  await raw.focus();
  await raw.scrollIntoViewIfNeeded();
  expect((await uncovered(page, raw)).hit).toBe(true);
});

test("320px: long unbroken Japanese and ASCII text wraps without scrolling sideways", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await useSession(page);
  const day = dayAt(1);
  const title = `長い連続した日本語の題名${"とても長い記録の名前".repeat(12)}${"A".repeat(120)}-${tag}`;
  const created = await command<{ activity_id: string }>(page, "activity.create", { title, time: { kind: "interval", start: `${day}T07:00:00+09:00`, end: `${day}T07:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
  // In a list…
  await page.goto(`/manage/calendar?${view(day)}`);
  await settled(page);
  const link = page.getByRole("link", { name: title });
  await expect(link).toBeVisible();
  expect(await overflow(page)).toEqual([]);
  const box = (await link.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  // …on its own page…
  await page.goto(`/records/activity/${created.activity_id}?${view(day)}`);
  await settled(page);
  await expect(page.getByText(title).first()).toBeVisible();
  expect(await overflow(page)).toEqual([]);
  // …and while typed into the entry forms.
  await page.goto("/records/new");
  await page.getByLabel("内容", { exact: true }).fill(title.slice(0, 400));
  expect(await overflow(page)).toEqual([]);
  await page.goto("/capture");
  await page.locator("#capture-raw").fill(`${"ｘ".repeat(200)}${"https://example.invalid/".repeat(10)}`);
  expect(await overflow(page)).toEqual([]);
});

test("360px: a deadline continuation that is no longer valid leads back to the first page (#5)", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await useSession(page);
  const day = dayAt(4), cursor = Buffer.from(JSON.stringify({ f: "old" })).toString("base64url");
  await page.goto(`/manage/calendar?${view(day, `&domains=exercise&deadlines_cursor=${cursor}`)}`);
  await settled(page);
  const section = page.getByRole("region", { name: "期限と確保した時間" });
  await expect(section.getByRole("alert")).toContainText("もう使えません");
  await expect(section.getByRole("button", { name: "もう一度読み込む" })).toHaveCount(0);
  expect(await overflow(page)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("deadline-invalid-cursor.png") });
  await section.getByRole("link", { name: "期限の一覧を最初から表示" }).click();
  await expect(page).not.toHaveURL(/deadlines_cursor/);
  await expect(page).toHaveURL(/domains=exercise/);
  await expect(section.getByRole("alert")).toHaveCount(0);
  await expect(section.getByText("期限を過ぎた未照合の請求も表示します。")).toBeVisible();
});

test("320px: a failed read on /manage/time shows its alert inside the screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await useSession(page);
  await page.route("**/api/lp2/time-summary?*", route => route.request().method() === "GET" ? route.fulfill({ status: 500, json: { error: "synthetic failure" } }) : route.continue());
  await page.goto("/manage/time");
  const alert = page.locator("#lp2-main [role=alert]").filter({ hasText: "時間の集計を読み込めませんでした。" });
  await expect(alert).toBeVisible();
  await alert.scrollIntoViewIfNeeded();
  await expect(alert).toBeInViewport();
  await expect(alert.getByRole("button", { name: "もう一度読み込む" })).toBeVisible();
  const box = (await alert.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(await overflow(page)).toEqual([]);
});

test("360px: a filtered list keeps its URL filters and position through a detail and Back", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await useSession(page);
  const day = dayAt(2);
  // The calendar lists every unpaid bill due before the period above this list. A long one is read after Back has placed
  // the page, which then stays at the top; that is not what this test is about.
  await onlyDeadlinesNamed(page, tag);
  const walk = await command<{ activity_id: string }>(page, "activity.create", { title: `朝の散歩 ${tag}`, time: { kind: "interval", start: `${day}T08:00:00+09:00`, end: `${day}T08:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
  await command(page, "activity.create", { title: `学習 ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 40 }, domains: ["learning"] });
  const listUrl = `/manage/calendar?${view(day, "&domains=exercise")}`;
  await page.goto(listUrl);
  await settled(page);
  const listHref = new URL(listUrl, page.url()).href;
  const link = page.getByRole("link", { name: `朝の散歩 ${tag}` });
  await expect(link).toBeVisible();
  await expect(page.getByRole("link", { name: `学習 ${tag}` })).toHaveCount(0);
  await expect(page.getByTestId("view-conditions")).toContainText("運動");

  await link.scrollIntoViewIfNeeded();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${walk.activity_id}\\?`));
  await expect(page.getByTestId("activity-time")).toContainText("08:00〜08:30");
  expect(await overflow(page)).toEqual([]);
  // Soft navigations and history steps settle asynchronously: URLs after them are awaited assertions.
  await page.goBack();
  await expect(page).toHaveURL(listHref);
  await expect(link).toBeVisible();
  await expect(page.getByRole("link", { name: `学習 ${tag}` })).toHaveCount(0);
  await expect(page.getByTestId("view-conditions")).toContainText("運動");
  await expect(link).toBeInViewport();
  expect(await overflow(page)).toEqual([]);
  // Forward and Back again land on the same two views.
  await page.goForward();
  await expect(page.getByTestId("activity-time")).toContainText("08:00〜08:30");
  await page.goBack();
  await expect(page).toHaveURL(listHref);
  await expect(page.getByTestId("view-conditions")).toContainText("運動");
});

for (const size of [{ width: 1440, height: 900 }, { width: 360, height: 800 }] as const) {
  test(`active tab of /records/new has a visible border and the page does not scroll sideways (${size.width}px)`, async ({ page }) => {
    await page.setViewportSize(size);
    await useSession(page);
    await page.goto("/records/new");
    await settled(page);
    const active = page.locator(".lp2-tabs a[aria-current=\"page\"]");
    await expect(active).toHaveCount(1);
    await expect(active).toHaveText("活動を記録");
    await expect(active).toBeVisible();
    const border = await active.evaluate(element => {
      const style = getComputedStyle(element);
      return (["Top", "Right", "Bottom", "Left"] as const).map(side => ({
        side,
        width: parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)),
        style: style.getPropertyValue(`border-${side.toLowerCase()}-style`),
        color: style.getPropertyValue(`border-${side.toLowerCase()}-color`),
      }));
    });
    const transparent = (color: string) => color === "transparent" || /rgba\([^)]*,\s*0(\.0+)?\)$/.test(color);
    expect(border.filter(side => !(side.width >= 1 && side.style !== "none" && side.style !== "hidden" && !transparent(side.color))), "every side of the active tab's border is visible").toEqual([]);
    // The inactive tab keeps a transparent border, so the active one stands out by its border too.
    const inactive = page.locator(".lp2-tabs a:not([aria-current])").first();
    await expect(inactive).toHaveText("予定を作る");
    expect(transparent(await inactive.evaluate(element => getComputedStyle(element).borderTopColor))).toBe(true);
    expect(await overflow(page)).toEqual([]);
  });
}

test("/capture links to 取得元と許可 with the panel link style", async ({ page }) => {
  await useSession(page);
  for (const size of [{ width: 1440, height: 900 }, { width: 360, height: 800 }] as const) {
    await page.setViewportSize(size);
    await page.goto("/capture");
    await settled(page);
    const link = page.getByTestId("capture-connections-link");
    await link.scrollIntoViewIfNeeded();
    await expect(link).toBeVisible();
    await expect(link).toHaveClass(/(^|\s)lp2-panel-link(\s|$)/);
    await expect(link).toHaveAttribute("href", "/settings/connections");
    expect(await overflow(page)).toEqual([]);
  }
});
