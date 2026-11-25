import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// Throwaway (#212, not committed): before/after screenshots.
const phase = process.env.SHOTS_PHASE === "after" ? "after" : "before";
const dir = `C:/Users/user/lifepilot/.ai/test-results/lp2-phase-b-208/212-screens/${phase}`;
const zone = "Asia/Tokyo";
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
const shot = (page: Page, name: string, width: number) => page.screenshot({ path: `${dir}/${name}-${width}.png`, fullPage: false });

test("212 screenshots", async ({ page }) => {
  test.setTimeout(240_000);
  await apiLogin(page, origin());
  const day = today();
  const run = await command<{ activity_id: string }>(page, "activity.create", { title: "ジョギング", time: { kind: "duration", local_date: day, duration_minutes: 30 }, domains: ["exercise"] });
  await command(page, "activity.create", { title: "散歩", time: { kind: "interval", start: `${day}T07:00:00+09:00`, end: `${day}T07:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
  await command(page, "work.record", { content: "資料の作成", result_note: null, project: null, task: null, activity: { title: "資料の作成", time: { kind: "duration", local_date: day, duration_minutes: 90 }, domains: ["work"] } });
  const product = async (name: string) => (await command<{ product_id: string }>(page, "product.create", { name, unit: "個", product_kind: "material", domains: ["household"] })).product_id;
  const soap = await product("石けん"), sponge = await product("スポンジ");
  const purchase = await command<{ purchase_id: string }>(page, "purchase.create", { title: "ドラッグストア", purchased_on: day, lines: [
    { product_id: soap, name: "石けん", unit: "個", product_kind: "material", quantity: 2, amount: 300, domains: ["household"], stock_effect: "none" },
    { product_id: sponge, name: "スポンジ", unit: "個", product_kind: "material", quantity: 1, amount: 200, domains: ["household"], stock_effect: "none" },
  ] });
  for (const width of [1440, 360] as const) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 800 });
    await page.goto("/home");
    await expect(page.locator("#lp2-main h1").first()).toBeVisible();
    await page.waitForTimeout(800);
    await shot(page, "home", width);
    await page.goto(`/records/activity/${run.activity_id}`);
    await expect(page.getByRole("heading", { name: /ジョギング/ })).toBeVisible();
    await shot(page, "activity-detail", width);
    await page.goto(`/records/purchase/${purchase.purchase_id}`);
    await expect(page.getByRole("heading", { name: /ドラッグストア/ }).first()).toBeVisible();
    await shot(page, "purchase-detail", width);
    await page.goto("/records");
    await expect(page.getByTestId("records-timeline")).toBeVisible();
    await shot(page, "records", width);
    if (phase === "after") {
      await page.goto("/home");
      await expect(page.locator("#lp2-main h1").first()).toBeVisible();
      await page.getByRole("button", { name: "記録を追加" }).filter({ visible: true }).click();
      const dialog = page.getByRole("dialog", { name: "記録を追加" });
      await expect(dialog.getByTestId("quick-recent").getByRole("listitem")).toHaveCount(4);
      await shot(page, "plus-dialog", width);
      await dialog.getByRole("button", { name: /ジョギング/ }).click();
      await expect(dialog.getByRole("button", { name: "保存", exact: true })).toBeVisible();
      await shot(page, "plus-rerecord-expanded", width);
      await page.keyboard.press("Escape");
      await page.goto(`/records/purchase/new?again=${purchase.purchase_id}`);
      await expect(page.getByTestId("again-note")).toBeVisible();
      await page.waitForTimeout(500);
      await shot(page, "purchase-again", width);
      await page.goto(`/records/activity/${run.activity_id}`);
      await page.getByRole("button", { name: "同じ内容で記録" }).click();
      await expect(page.getByRole("button", { name: "保存", exact: true })).toBeVisible();
      await shot(page, "activity-detail-again", width);
    }
  }
});
