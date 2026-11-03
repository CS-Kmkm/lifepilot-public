import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";

const tag = Math.random().toString(36).slice(2, 8);
interface Ref { type: string; id: string; revision: number }
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function login(page: Page) {
  await apiLogin(page, origin());
}
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const result = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(result.status(), await result.text()).toBe(200);
  return result.json();
}
async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json();
}
const product = (page: Page, name: string, product_kind: "prepared" | "material") => command<{ product_id: string }>(page, "product.create", { name, unit: "食", product_kind, domains: ["food"] });
async function observeZero(page: Page, product_id: string) {
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${product_id}&value_kind=exact&quantity=0`);
  await command(page, "inventory.observation.record_current", { product_id, value: { kind: "exact", quantity: 0 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
}
/** Picks a product in a food form select, loading more products until it is offered: earlier specs on the same server
 * may have filled the first page (#198). */
async function chooseProduct(page: Page, select: Locator, id: string) {
  const more = page.getByRole("button", { name: "品目の続きを読み込む", exact: true });
  const option = select.locator(`option[value="${id}"]`);
  for (;;) {
    await expect(option.or(more).first()).toBeAttached();
    if (await option.count()) { await select.selectOption(id); return; }
    // Waits for the next page itself, not for more options: a page may hold no product this select offers (the
    // 出来上がり品 select lists prepared products only).
    await Promise.all([page.waitForResponse(r => r.url().includes("/api/lp2/products?") && r.url().includes("cursor=")), more.click()]);
  }
}
async function save(page: Page) {
  const panel = page.getByRole("region", { name: "食事を入力" });
  await panel.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
  await panel.getByRole("button", { name: "確認した内容で保存", exact: true }).click();
  await expect(panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
  await panel.getByRole("button", { name: "閉じる", exact: true }).click();
}
test("cooking three then eating one keeps two and ingredient consumption is not repeated", async ({ page }) => {
  await login(page);
  const material = await product(page, `材料-${tag}`, "material"), output = await product(page, `作り置き-${tag}`, "prepared");
  await observeZero(page, output.product_id);
  await page.goto("/domains/food");
  await page.getByRole("button", { name: "調理を記録", exact: true }).click();
  await page.getByLabel("食事・料理の名前", { exact: true }).fill(`調理3-${tag}`);
  await page.getByRole("button", { name: "材料を追加", exact: true }).click();
  const ingredient = page.getByRole("group", { name: "材料 1", exact: true });
  await chooseProduct(page, ingredient.getByLabel("品目", { exact: true }), material.product_id);
  await ingredient.getByLabel("数量（不明なら空欄）").fill("3");
  await ingredient.getByLabel("残量確認との前後関係").selectOption("before_first");
  await page.getByRole("button", { name: "出来上がり品を追加", exact: true }).click();
  const produced = page.getByRole("group", { name: "出来上がり品 1", exact: true });
  await chooseProduct(page, produced.getByLabel("品目", { exact: true }), output.product_id);
  await produced.getByLabel("数量（不明なら空欄）").fill("3");
  await produced.getByLabel("残量確認との前後関係").selectOption({ label: "表示された最新の残量確認より後" });
  await save(page);
  await page.getByRole("link", { name: `調理3-${tag}`, exact: true }).click();
  await expect(page.getByRole("region", { name: "食事の詳細" })).toBeVisible();
  const cookingId = new URL(page.url()).searchParams.get("entry")!;
  await page.getByRole("button", { name: "摂取を記録", exact: true }).click();
  await page.getByLabel("食事・料理の名前", { exact: true }).fill(`摂取1-${tag}`);
  await page.getByRole("button", { name: "在庫から食べたものを追加", exact: true }).click();
  const eaten = page.getByRole("group", { name: "摂取 1 · 在庫から", exact: true });
  await chooseProduct(page, eaten.getByLabel("品目", { exact: true }), output.product_id);
  await eaten.getByLabel("数量（不明なら空欄）").fill("1");
  await eaten.getByLabel("残量確認との前後関係").selectOption({ label: "表示された最新の残量確認より後" });
  await eaten.getByLabel("どの調理から食べたか（任意）").selectOption(cookingId);
  await save(page);
  const detail = await get<{ allocation: { produced: string; consumed: string; remaining: string } }>(page, `/api/lp2/food?id=${cookingId}`);
  expect(detail.allocation).toEqual({ produced: "3", consumed: "1", remaining: "2" });
  const stock = await get<{ projection: { current: { quantity: string } } }>(page, `/api/lp2/inventory?id=${output.product_id}`);
  expect(stock.projection.current.quantity).toBe("2");
  const history = await get<{ items: { movement_kind: string; status: string }[] }>(page, `/api/lp2/inventory-movements?product_id=${material.product_id}`);
  expect(history.items.filter(row => row.status === "active" && row.movement_kind === "use")).toHaveLength(1);
  await page.goto(`/domains/food?entry=${cookingId}`);
  await page.getByRole("button", { name: "取消・使用終了の影響を確認", exact: true }).click();
  const impacts = page.getByTestId("food-impacts");
  await expect(impacts.getByText("この調理から食べた記録があります。先にその摂取を訂正・取消してください。")).toBeVisible();
  await expect(impacts.getByRole("link", { name: new RegExp(`^摂取1-${tag}`) })).toBeVisible();
  await expect(page.getByRole("button", { name: /取消・使用終了$/ })).toHaveCount(0);
});

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
test("a weekly plan is carried out by cooking, drives exact shortages and an observed correction needs the reviewed impact", async ({ page }) => {
  await login(page); await page.setViewportSize({ width: 390, height: 900 });
  const material = await product(page, `献立材料-${tag}`, "material"), output = await product(page, `献立料理-${tag}`, "prepared");
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${material.product_id}&value_kind=exact&quantity=1`);
  await command(page, "inventory.observation.record_current", { product_id: material.product_id, value: { kind: "exact", quantity: 1 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const plan = { kind: "plan", title: `献立-${tag}`, occurred_on: today(), ingredients: [{ product_id: material.product_id, quantity: 3, position: { kind: "unresolved" } }] };
  const preview = await page.request.post("/api/lp2/food-preview", { data: plan, headers: { origin: origin() } });
  expect(preview.status(), await preview.text()).toBe(200);
  await command(page, "food.record", { ...plan, expected_revisions: (await preview.json()).refs });
  await page.goto("/domains/food");
  const shopping = page.getByRole("region", { name: "買い足しの候補" });
  const line = shopping.getByRole("listitem").filter({ hasText: `献立材料-${tag}` });
  await expect(line.getByText("不足 2食", { exact: true })).toBeVisible();
  await expect(line.getByText("献立で使う量 3食 ／ 今の在庫 1食")).toBeVisible();
  const week = page.getByRole("region", { name: "この期間の献立" });
  await expect(week.getByRole("listitem").filter({ hasText: `献立-${tag}` }).getByText("実施の記録なし")).toBeVisible();
  await week.getByRole("button", { name: `「献立-${tag}」の調理を記録`, exact: true }).click();
  const panel = page.getByRole("region", { name: "食事を入力" });
  await expect(panel.getByLabel("実施した献立（任意）")).toHaveValue(/.+/);
  await expect(panel.getByLabel("食事・料理の名前", { exact: true })).toHaveValue(`献立-${tag}`);
  await panel.getByRole("button", { name: "出来上がり品を追加", exact: true }).click();
  const produced = panel.getByRole("group", { name: "出来上がり品 1", exact: true });
  await chooseProduct(page, produced.getByLabel("品目", { exact: true }), output.product_id);
  await produced.getByLabel("数量（不明なら空欄）").fill("2");
  await produced.getByLabel("残量確認との前後関係").selectOption("before_first");
  await save(page);
  await expect(week.getByRole("listitem").filter({ hasText: `献立-${tag}` }).getByText("実施を記録済み")).toBeVisible();
  await expect(shopping.getByRole("listitem").filter({ hasText: `献立材料-${tag}` })).toHaveCount(0);
  const history = page.getByRole("region", { name: "食事の履歴", exact: true });
  const cooked = history.getByRole("listitem").filter({ has: page.getByText("調理", { exact: true }) }).filter({ has: page.getByRole("link", { name: `献立-${tag}`, exact: true }) });
  await expect(cooked).toHaveCount(1);
  await cooked.getByRole("link", { name: `献立-${tag}`, exact: true }).click();
  const detail = page.getByRole("region", { name: "食事の詳細" });
  await expect(detail).toBeVisible();
  await expect(detail.getByText(/^調理 ·/)).toBeVisible();
  await detail.getByRole("button", { name: "訂正", exact: true }).click();
  await expect(panel.getByLabel("記録の種類", { exact: true })).toHaveValue("cooking");
  await panel.getByLabel("食事・料理の名前", { exact: true }).fill(`献立訂正-${tag}`);
  await panel.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
  await expect(panel.getByRole("table", { name: `献立材料-${tag}の在庫への影響` })).toBeVisible();
  await panel.getByRole("button", { name: "在庫への影響を確認したうえで保存", exact: true }).click();
  await expect(panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("external meal preserves unknown nutrition and works at 360 pixels", async ({ page }) => {
  await login(page); await page.setViewportSize({ width: 360, height: 820 });
  await page.goto("/domains/food");
  await page.getByRole("button", { name: "摂取を記録", exact: true }).click();
  await page.getByLabel("食事・料理の名前", { exact: true }).fill(`外食-${tag}`);
  await page.getByRole("button", { name: "外食・在庫にしない惣菜を追加", exact: true }).click();
  await page.getByLabel("食べた内容", { exact: true }).fill("外食の昼食");
  await save(page);
  await page.getByRole("link", { name: `外食-${tag}`, exact: true }).click();
  await expect(page.getByText("栄養は未入力です。不明な値は0にしません。")).toBeVisible();
  const id = new URL(page.url()).searchParams.get("entry")!;
  const detail = await get<{ movement_ids: string[]; nutrition: null; items: { quantity: null }[] }>(page, `/api/lp2/food?id=${id}`);
  expect(detail.movement_ids).toEqual([]); expect(detail.nutrition).toBeNull(); expect(detail.items[0].quantity).toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "訂正", exact: true }).click();
  await page.getByLabel("食事・料理の名前", { exact: true }).fill(`訂正外食-${tag}`);
  await save(page);
  await expect(page.getByRole("heading", { name: `訂正外食-${tag}`, exact: true })).toBeVisible();
});

/** #92: a far-future day whose week holds no food record and no Activity, so the list, the picker and the Activity see only this test's records. */
async function freeDay(page: Page) {
  // 2180-01-01 plus up to 3000 days and 20 retries of 8 days stays well before the 2199-12-31 date limit.
  let timestamp = Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 3000) * 86400000;
  for (let attempt = 0; attempt < 20; attempt++, timestamp += 8 * 86400000) {
    const day = new Date(timestamp).toISOString().slice(0, 10), weekBefore = new Date(timestamp - 6 * 86400000).toISOString().slice(0, 10);
    const food = await get<{ items: unknown[] }>(page, `/api/lp2/food?status=all&from=${weekBefore}&to=${day}&limit=1`);
    const timeline = await get<{ items: unknown[] }>(page, `/api/lp2/timeline?from=${weekBefore}&to=${day}&tz=Asia%2FTokyo&limit=1`);
    if (!food.items.length && !timeline.items.length) return day;
  }
  throw new Error("no free synthetic day for the food time test");
}
async function startExternalIntake(page: Page, title: string) {
  await page.getByRole("button", { name: "摂取を記録", exact: true }).click();
  const panel = page.getByRole("region", { name: "食事を入力" });
  await panel.getByLabel("食事・料理の名前", { exact: true }).fill(title);
  await panel.getByRole("button", { name: "外食・在庫にしない惣菜を追加", exact: true }).click();
  await panel.getByLabel("食べた内容", { exact: true }).fill("定食");
  return { panel, time: panel.getByRole("group", { name: "時間の記録", exact: true }) };
}
type FoodActivityView = { activity: { id: string; title: string | null; revision: number; domains: string[]; time: { kind: string; duration_minutes?: number } }; foods: { id: string; title: string }[] };
test("#92 a meal's time is recorded as an Activity, food and Activity details link both ways, and a recorded Activity gains the food domain", async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const day = await freeDay(page), title = `時間つき-${tag}`;
  await page.goto(`/domains/food?from=${day}&to=${day}&tz=Asia%2FTokyo&food-kind=intake`);
  const { panel, time } = await startExternalIntake(page, title);
  // Default: no time is recorded; the new Activity starts on its minutes and the meal's date.
  await expect(time.getByRole("radio", { name: "記録しない", exact: true })).toBeChecked();
  await time.getByRole("radio", { name: "新しく活動として記録する", exact: true }).check();
  await expect(time.getByRole("radio", { name: "時間だけ（分）", exact: true })).toBeChecked();
  await expect(time.getByLabel("日付", { exact: true })).toHaveValue(day);
  await time.getByLabel("かかった時間（分）", { exact: true }).fill("30");
  await panel.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
  await expect(panel.getByRole("table", { name: "時間の記録" })).toContainText(`新しい活動「${title}」として記録します`);
  await expect(panel.getByRole("table", { name: "時間の記録" })).toContainText("30分");
  await panel.getByRole("button", { name: "確認した内容で保存", exact: true }).click();
  await expect(panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
  await panel.getByRole("button", { name: "閉じる", exact: true }).click();

  await page.getByRole("link", { name: title, exact: true }).click();
  await expect(page).toHaveURL(/[?&]entry=[0-9a-f-]{36}/);
  const foodDetail = page.url(), entryId = new URL(foodDetail).searchParams.get("entry")!;
  const detail = page.getByRole("region", { name: "食事の詳細" });
  await expect(detail.getByTestId("food-activity")).toContainText("30分");
  await detail.getByRole("link", { name: "時間の記録（活動）を開く", exact: true }).click();
  await expect(page).toHaveURL(/\/records\/activity\/[0-9a-f-]{36}\?/);
  const activityId = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect(page.getByTestId("activity-domains")).toHaveText("食事");
  const related = page.getByTestId("activity-foods");
  await related.getByRole("link", { name: `${title}（摂取 · ${day}）`, exact: true }).click();
  // The food entry opened from the Activity returns to it, and the Activity returns to the filtered food list.
  await expect(page.getByRole("region", { name: "食事の詳細" }).getByRole("heading", { name: title, exact: true })).toBeVisible();
  await page.getByRole("region", { name: "食事の詳細" }).getByRole("link", { name: "元の画面へ戻る", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${activityId}\?`));
  await page.getByRole("link", { name: "← 一覧に戻る", exact: true }).click();
  await expect(page).toHaveURL(/\/domains\/food\?/);
  const back = new URL(page.url());
  expect(Object.fromEntries(back.searchParams)).toMatchObject({ "food-kind": "intake", entry: entryId, from: day, to: day });
  await expect(page.getByLabel("記録の種類", { exact: true })).toHaveValue("intake");
  const created = await get<FoodActivityView>(page, `/api/lp2/activities?id=${activityId}`);
  expect(created.activity).toMatchObject({ title, domains: ["food"], time: { kind: "duration", duration_minutes: 30 } });
  expect(created.foods.map(f => f.id)).toEqual([entryId]);

  // A recorded generic Activity, created through the API, is attached with the picker; only the food domain is added.
  const lunch = await command<{ activity_id: string; refs: Ref[] }>(page, "activity.create", { title: `昼休み-${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 40 }, domains: ["household"] });
  const attached = await startExternalIntake(page, `付ける-${tag}`);
  await attached.time.getByRole("radio", { name: "記録済みの活動に付ける", exact: true }).check();
  const picker = page.getByTestId("food-existing-picker");
  await picker.getByRole("button", { name: /までの7日間の活動から選ぶ/ }).click();
  await picker.getByRole("radio", { name: new RegExp(`昼休み-${tag}`) }).check();
  await attached.panel.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
  await expect(attached.panel.getByRole("table", { name: "時間の記録" })).toContainText(`記録済みの活動「昼休み-${tag}」`);
  await attached.panel.getByRole("button", { name: "確認した内容で保存", exact: true }).click();
  await expect(attached.panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
  const gained = await get<FoodActivityView>(page, `/api/lp2/activities?id=${lunch.activity_id}`);
  expect(gained.activity).toMatchObject({ title: `昼休み-${tag}`, revision: 2, time: { kind: "duration", duration_minutes: 40 } });
  expect([...gained.activity.domains].sort()).toEqual(["food", "household"]);
  expect(gained.foods.map(f => f.title)).toEqual([`付ける-${tag}`]);
});
