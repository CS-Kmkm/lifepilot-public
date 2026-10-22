import { test, expect, type Page } from "@playwright/test";

// #85 ACC-05/08: narrowing the money screen to a Domain never hides unclassified money. A mixed purchase on its own
// far-future day: food 800 with unclassified 300, and an unclassified-only purchase of 200. The Domain total excludes
// the 500, which stays visible on its own, and the unclassified-only purchase stays listed.
const tag = Math.random().toString(36).slice(2, 8);
// Inside the supported date range (up to 2199-12-31).
const day = new Date(Date.UTC(2190, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000).toISOString().slice(0, 10);
const view = `from=${day}&to=${day}&tz=${encodeURIComponent("Asia/Tokyo")}`;

async function signIn(page: Page) {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  expect((await page.request.post("/api/auth/login", { data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" }, headers: { origin } })).status()).toBe(200);
  return origin;
}

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  const origin = await signIn(page);
  const response = await page.request.post("/api/lp2/commands", { headers: { origin }, data: { kind: "purchase.create", payload: { operation_key: crypto.randomUUID(), title: `未分類を含む購入 ${tag}`, purchased_on: day, lines: [
    { name: `食材 ${tag}`, unit: "個", product_kind: "material", quantity: 1, amount: 800, domains: ["food"] },
    { name: `分類しない品 ${tag}`, unit: "個", product_kind: "material", quantity: 1, amount: 300, domains: [] },
  ] } } });
  expect(response.status(), await response.text()).toBe(200);
  const only = await page.request.post("/api/lp2/commands", { headers: { origin }, data: { kind: "purchase.create", payload: { operation_key: crypto.randomUUID(), title: `未分類だけの購入 ${tag}`, purchased_on: day, lines: [
    { name: `分類しない日用品 ${tag}`, unit: "個", product_kind: "material", quantity: 1, amount: 200, domains: [] },
  ] } } });
  expect(only.status(), await only.text()).toBe(200);
  await page.close();
});

for (const width of [1440, 360]) {
  test(`a Domain filter on the money screen keeps unclassified money visible and outside the Domain total (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await page.goto(`/manage/money?${view}&domains=food`);
    await expect(page.getByTestId("money-dated-total")).toHaveText("800円");
    await expect(page.getByTestId("money-dated-all")).toHaveText("1,300円");
    await expect(page.getByTestId("money-dated-unresolved")).toBeVisible();
    await expect(page.getByTestId("money-dated-unresolved")).toHaveText("500円");
    await expect(page.getByTestId("money-dated-unclassified")).toBeVisible();
    await expect(page.getByTestId("money-dated-unclassified")).toHaveText("500円");
    await expect(page.getByText(`未分類だけの購入 ${tag}`).first()).toBeVisible();
    await expect(page.getByText("領域が決まっていない金額は、選んだ領域の支出に含めていません。", { exact: true }).first()).toBeVisible();
    // The unfiltered screen counts the same 500 inside the overall total and still names it.
    await page.goto(`/manage/money?${view}`);
    await expect(page.getByTestId("money-dated-total")).toHaveText("1,300円");
    await expect(page.getByTestId("money-dated-unclassified")).toBeVisible();
    await expect(page.getByTestId("money-dated-unclassified")).toHaveText("500円");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
