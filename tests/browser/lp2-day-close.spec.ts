import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { measure } from "./burden";
import { apiLogin } from "./login";

// #231 B10 (#216/#217) and X-3: 1日の締め on /day-close, reached from the Home line and from the menu, with a date chosen,
// each row 予定どおり/変更/やらなかった, one confirmation for the day, a lost answer resent under the same operation key,
// keyboard use, and 360/1440 widths with no serious or critical axe issue.
interface Ref { type: string; id: string; revision: number }
interface Row { key: string; title: string; ref: Ref }
interface DayView { date: string; estimated: { rows: Row[] } }
const tag = Math.random().toString(36).slice(2, 8);
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const localDate = (offsetDays = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date(Date.now() + offsetDays * 86_400_000));
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const homeUrl = () => `/home?from=${localDate()}&to=${localDate()}&tz=Asia%2FTokyo`;
const dayCloseUrl = (date: string) => `/day-close?date=${date}&tz=Asia%2FTokyo`;
const axeTags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const result = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(result.status(), await result.text()).toBe(200);
  return result.json();
}
async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json();
}
const plan = (page: Page, title: string, date: string, minutes: number, domains: string[] = []) =>
  command<{ schedule_id: string }>(page, "schedule.create", { title, time: { kind: "date", local_date: date, estimated_minutes: minutes }, domains });
/** Sends of the day close, with their operation keys, to prove one confirmation and a same-key resend. */
function closes(page: Page) {
  const sent: { operation_key: string; items: number }[] = [];
  page.on("request", request => {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/lp2/day-close") return;
    const body = request.postDataJSON() as { operation_key: string; items: unknown[] };
    sent.push({ operation_key: body.operation_key, items: body.items.length });
  });
  return sent;
}
const rowOf = (page: Page, title: string) => page.getByTestId("day-close-row").filter({ hasText: title });
/** Other specs share the database: rows that are not this spec's are left out of the close. */
async function onlyOurs(page: Page) {
  await expect(page.getByTestId("day-close-rows").or(page.getByTestId("day-close-empty"))).toBeVisible();
  for (const row of await page.getByTestId("day-close-row").all()) {
    if (!(await row.textContent())?.includes(tag)) await row.getByRole("checkbox", { name: "この日の締めに含める" }).uncheck();
  }
}
async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).include("#lp2-main").withTags(axeTags).analyze();
  expect(result.violations.filter(v => v.impact === "serious" || v.impact === "critical").map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`)).toEqual([]);
}
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function pressWithKeyboard(target: Locator) { await target.focus(); await target.press("Enter"); }

test("ACC-12 through the page: from the Home line to a chosen day, one changed field, one confirmation, stock moved once", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await apiLogin(page, origin());
  const day = localDate(-1);
  const run = `運動-${tag}`, chore = `皿洗い-${tag}`, meal = `献立-${tag}`;
  await plan(page, run, day, 30, ["exercise"]);
  await command(page, "household.chore.create", { name: chore, routine: { title: chore, rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [weekday(day)] } } });
  const salmon = (await command<{ product_id: string }>(page, "product.create", { name: `鮭-${tag}`, unit: "g", product_kind: "material", domains: ["food"] })).product_id;
  const content = { kind: "plan", title: meal, occurred_on: day, ingredients: [{ product_id: salmon, quantity: 120, position: { kind: "unresolved" } }] };
  const preview = await page.request.post("/api/lp2/food-preview", { data: content, headers: { origin: origin() } });
  expect(preview.status(), await preview.text()).toBe(200);
  await command(page, "food.record", { ...content, expected_revisions: (await preview.json()).refs });
  const uses = async () => (await get<{ items: { movement_kind: string; status: string }[] }>(page, `/api/lp2/inventory-movements?product_id=${salmon}`)).items.filter(row => row.status === "active" && row.movement_kind === "use").length;

  // Home names the unclosed days in one line; it opens the day close, where the date is chosen.
  await page.goto(homeUrl());
  const unclosed = page.getByTestId("home-unclosed").getByRole("link");
  await expect(unclosed).toBeVisible();
  await unclosed.click();
  await expect(page).toHaveURL(/\/day-close\?/);
  await expect(page.getByRole("heading", { level: 1, name: "1日の締め" })).toBeVisible();
  await page.getByLabel("締める日", { exact: true }).fill(day);
  await expect(page).toHaveURL(new RegExp(`date=${day}`));
  await expect(rowOf(page, run)).toBeVisible();
  await expect(rowOf(page, chore)).toBeVisible();
  await expect(rowOf(page, meal)).toBeVisible();
  for (const title of [run, chore, meal]) await expect(rowOf(page, title).locator(".lp2-status-badge")).toHaveText(/推定/);
  await onlyOurs(page);
  // The estimate moved no stock.
  expect(await uses()).toBe(0);
  await axe(page);

  const sent = closes(page);
  const counts = await measure(page, "day-close-acc12-counts.json", [], async () => {
    await page.getByRole("group", { name: `${run}の結果` }).getByRole("radio", { name: "変更", exact: true }).check();
    await rowOf(page, run).getByLabel("実際にかかった時間（分）").fill("20");
    await page.getByTestId("day-close-confirm").click();
    await expect(page.getByRole("status").filter({ hasText: "3件を確定して記録しました。" })).toBeVisible();
  });
  // 手入力1・確定1: one typed field (the 変更 choice is a selection), one send of the day, no page change.
  expect(counts).toMatchObject({ input_fields: 1, choice_fields: 1, page_transitions: 0 });
  expect(sent).toEqual([{ operation_key: expect.any(String), items: 3 }]);
  for (const title of [run, chore, meal]) await expect(rowOf(page, title)).toHaveCount(0);
  const after = await get<DayView>(page, `/api/lp2/day-close?date=${day}&tz=Asia%2FTokyo`);
  expect(after.estimated.rows.filter(row => row.title.includes(tag))).toEqual([]);
  expect(await uses()).toBe(1);
});

test("the menu opens today's day close at 360 pixels, and 差分なし is one confirmation with nothing typed", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 820 });
  await apiLogin(page, origin());
  const today = localDate();
  const title = `差分なし-${tag}`;
  await plan(page, title, today, 15);
  await page.goto(homeUrl());
  await page.getByRole("navigation", { name: "主な移動先" }).getByRole("button", { name: "メニュー", exact: true }).click();
  await page.getByRole("navigation", { name: "メニュー", exact: true }).getByRole("link", { name: "1日の締め", exact: true }).click();
  await expect(page).toHaveURL(/\/day-close\?/);
  await expect(page.getByLabel("締める日", { exact: true })).toHaveValue(today);
  await expect(rowOf(page, title)).toBeVisible();
  // Today's untimed rows are estimates, and the page says so.
  await expect(page.getByTestId("day-close-totals")).toContainText("時刻のない今日の予定・習慣・献立は、今日が始まった時から推定に含めています。");
  await onlyOurs(page);
  await axe(page);
  expect(await fits(page)).toBe(true);
  const sent = closes(page);
  const counts = await measure(page, "day-close-no-difference-counts.json", [], async () => {
    await page.getByTestId("day-close-confirm").click();
    await expect(page.getByRole("status").filter({ hasText: "件を確定して記録しました。" })).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 0, choice_fields: 0, page_transitions: 0 });
  expect(sent).toHaveLength(1);
  await expect(rowOf(page, title)).toHaveCount(0);
  expect(await fits(page)).toBe(true);
});

test("with the keyboard: a refused 変更 is shown on its field and focused, and a lost answer locks the choices until the same key is resent", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await apiLogin(page, origin());
  const day = localDate(-2);
  const kept = `読書-${tag}`, skipped = `散歩-${tag}`;
  await plan(page, kept, day, 30);
  await plan(page, skipped, day, 20);
  await page.goto(dayCloseUrl(day));
  await expect(rowOf(page, kept)).toBeVisible();
  await onlyOurs(page);

  // Arrow keys move within a row's radio group: 予定どおり → 変更 → やらなかった.
  const keptGroup = page.getByRole("group", { name: `${kept}の結果` });
  await keptGroup.getByRole("radio", { name: "予定どおり", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(keptGroup.getByRole("radio", { name: "変更", exact: true })).toBeChecked();
  const skippedGroup = page.getByRole("group", { name: `${skipped}の結果` });
  await skippedGroup.getByRole("radio", { name: "予定どおり", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(skippedGroup.getByRole("radio", { name: "やらなかった", exact: true })).toBeChecked();

  const sent = closes(page);
  const confirm = page.getByTestId("day-close-confirm");
  // 変更 with nothing changed: refused on the screen, on the row's first 変更 field, with focus moved there and nothing sent.
  await pressWithKeyboard(confirm);
  const content = rowOf(page, kept).getByLabel("内容", { exact: true }), minutes = rowOf(page, kept).getByLabel("実際にかかった時間（分）");
  await expect(content).toBeFocused();
  await expect(content).toHaveAttribute("aria-invalid", "true");
  await expect(content).toHaveAccessibleDescription(/予定と違う内容を入力してください。/);
  expect(sent).toHaveLength(0);
  await page.keyboard.press("Tab");
  await expect(minutes).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("25");

  // The server applies the close, then the browser loses the answer: the outcome is unknown.
  await page.route(url => url.pathname === "/api/lp2/day-close", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch(); await route.abort("failed");
  }, { times: 1 });
  await pressWithKeyboard(confirm);
  await expect(page.getByRole("alert").filter({ hasText: "保存できたか確認できません。" })).toBeVisible();
  // The choices stay as sent and cannot change until the outcome is known.
  await expect(keptGroup.getByRole("radio", { name: "変更", exact: true })).toBeDisabled();
  await expect(minutes).toBeDisabled();
  await expect(rowOf(page, kept).getByRole("checkbox", { name: "この日の締めに含める" })).toBeDisabled();
  await pressWithKeyboard(confirm);
  await expect(page.getByRole("status").filter({ hasText: "2件を確定して記録しました。" })).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1].operation_key).toBe(sent[0].operation_key);
  await expect(rowOf(page, kept)).toHaveCount(0);
  await expect(rowOf(page, skipped)).toHaveCount(0);
  await axe(page);
});

test("Home shows the day's estimate as its own unconfirmed line, with the rows off until the toggle is pressed", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await apiLogin(page, origin());
  const title = `推定表示-${tag}`;
  await plan(page, title, localDate(), 10);
  await page.goto(homeUrl());
  const line = page.getByTestId("home-estimated");
  await expect(line).toContainText("未確定。記録した時間には含めません");
  const toggle = page.getByTestId("home-estimated-toggle");
  // Off by default; the label stays the same and aria-pressed carries the state.
  await expect(toggle).toHaveText("推定を表示");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("home-estimated-rows")).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveText("推定を表示");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("home-estimated-rows").getByText(title)).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("home-estimated-rows")).toHaveCount(0);
  await line.getByRole("link", { name: "この日を締める", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/day-close\\?.*date=${localDate()}`));
  await axe(page);
});
