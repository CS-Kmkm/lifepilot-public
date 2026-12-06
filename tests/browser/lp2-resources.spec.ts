import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { apiLogin, formLogin } from "./login";
import type { InventoryDetailDto } from "../../src/contracts/lp2-inventory";

/** #211: the shell's notice after a save links the saved record; a form opened without a return screen stays. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}

// LP2 purchase/money/inventory slice against a fresh synthetic server (LIFEPILOT_TEST_ORIGIN) whose
// LP2 database is a dedicated synthetic test database. Every story writes to its own far-future
// purchase date with a run tag and asserts values read back from the canonical APIs, so period
// totals are isolated per run. Inventory is all-time: the actual name filter finds this run's
// Products, and canonical stock assertions read their exact ids instead of a bounded overview.
// The login limiter admits 10 attempts a minute: one story signs in through the UI, the others
// share one session kept in memory.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2041, 0, 1) + Math.floor(Math.random() * 18_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const view = (from: string, to = from, extra = "") => `from=${from}&to=${to}&tz=${encodeURIComponent(zone)}${extra}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function signIn(page: Page) {
  await formLogin(page, password);
}
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
/** Signs this page's context in with the session shared by the stories that are not about signing in. */
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin(), password);
  session = await page.context().cookies();
}

type Fields = Record<string, unknown>;
interface List<T> { items: T[]; total: number; has_more: boolean }
interface Facts {
  purchase: Fields & { id: string; status: string };
  lines: (Fields & { id: string; status: string; product_id: string; name: string })[];
  transactions: (Fields & { status: string; kind: string; amount: number })[];
  allocations: (Fields & { status: string })[];
  stock_movements: (Fields & { status: string })[];
}
interface Totals { total: number; all_domains_total: number; named: { multi_domain_unallocated: number; by_domain: Fields }; unresolved: { total: number; unclassified_assigned: number } }
interface Resources {
  purchases: List<{ id: string; title: string }>; undated_purchases: List<{ id: string; title: string }>;
  money: { dated: { totals: Totals; transactions: List<{ purchase_id: string }> }; undated: { totals: Totals; transactions: List<{ purchase_id: string }> } };
  inventory: List<{ product_id: string; name: string; stock: { current: { status: string; quantity: string | null }; recorded: { count: number; known_delta: string; unknown_quantity_count: number } } }>;
}
interface Created { purchase_id: string; transaction_id: string }
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
const resources = (page: Page, from: string, extra = "") => api<Resources>(page, `/api/lp2/resources?${view(from, from, extra)}&limit=100`);
const facts = (page: Page, id: string) => api<Facts>(page, `/api/lp2/purchases?id=${id}`);
const active = <T extends { status: string }>(items: T[]) => items.filter(item => item.status === "active");
/** Setup through the same authenticated Command endpoint the UI uses. */
async function command(page: Page, kind: string, payload: Fields): Promise<Created> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), kind).toBe(200);
  return response.json();
}
const line = (name: string, unit: string, quantity: number | null, amount: number, domains: string[]) => ({ name, unit, product_kind: "material", quantity, amount, domains });
const idFrom = (page: Page) => uuid.exec(new URL(page.url()).pathname)![0];
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}
/** Replaces a field's text with the keyboard only. */
async function typeInto(page: Page, field: Locator, value: string) {
  await field.focus();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  if (value) await page.keyboard.type(value);
}
async function press(page: Page, target: Locator, key: "Enter" | "Space") {
  await target.focus();
  await page.keyboard.press(key);
}
const lineGroup = (page: Page, n: number) => page.getByRole("group", { name: `明細${n}`, exact: true });
const quantityField = (group: Locator) => group.getByRole("textbox", { name: /^数量/ });
/** A correction line by its chosen Product's text (the select options of every line list every Product). */
const lineWithProduct = (page: Page, name: string) => page.getByTestId("purchase-line").filter({ has: page.getByTestId("line-product").filter({ hasText: name }) });
const inventoryItem = (page: Page, productId: string) => page.locator(`[data-testid="inventory-item"][data-product-id="${productId}"]`);
const inventory = (page: Page, productId: string) => api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${productId}`);
const foodLinks = (page: Page) => page.getByRole("navigation", { name: "食事の関連画面", exact: true });
async function expectView(page: Page, path: string, day: string, domain: string) {
  await expect(page).toHaveURL(url => url.pathname === path && url.searchParams.get("from") === day && url.searchParams.get("to") === day && url.searchParams.get("tz") === zone && url.searchParams.get("domains") === domain);
}
async function filterInventory(page: Page) {
  const filters = page.getByRole("region", { name: "一覧の条件", exact: true });
  await press(page, filters.locator("summary"), "Enter");
  await typeInto(page, filters.getByLabel("名前で探す", { exact: true }), tag);
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/inventory" && new URL(response.url()).searchParams.get("q") === tag);
  await press(page, filters.getByRole("button", { name: "この条件で表示", exact: true }), "Enter");
  const response = await refreshed;
  expect(response.status()).toBe(200);
  const result = await response.json() as { total_count: number };
  await expect(page).toHaveURL(url => url.searchParams.get("q") === tag);
  await expect(page.getByTestId("inventory-conditions")).toContainText(`名前に「${tag}」`);
  await expect(page.getByTestId("inventory-pages-meta")).toContainText(`全${result.total_count}品目`);
}

test("a direct purchase URL asks for the password, stays on that URL and shows a missing purchase explicitly", async ({ page }) => {
  const day = dayAt(0);
  const target = `/records/purchase/${crypto.randomUUID()}?${view(day, day, "&domains=food")}`;
  await page.goto(target);
  await expect(page.getByRole("heading", { name: "ログイン" })).toBeVisible({ timeout: 30_000 });
  await signIn(page);
  await expect(page).toHaveURL(new URL(target, page.url()).href);
  await expect(page.getByRole("heading", { name: "購入が見つかりません" })).toBeVisible();
  await expect(page.getByRole("link", { name: "← 一覧に戻る" })).toHaveAttribute("href", `/records?${view(day, day, "&domains=food")}`);
  await page.goto(`/records/purchase/not-a-purchase?${view(day)}`);
  await expect(page.getByRole("heading", { name: "購入が見つかりません" })).toBeVisible();
});

for (const width of [1440, 390, 360]) {
  test(`at ${width}px, one mixed purchase from the food workspace is entered by keyboard once and every view reads the same facts`, async ({ page }) => {
    const day = dayAt(width === 1440 ? 1 : width === 390 ? 2 : 3);
    const title = `まとめ買い ${tag} ${width}`, food = `トマト ${tag} ${width}`, supply = `洗剤 ${tag} ${width}`;
    await page.setViewportSize({ width, height: 900 });
    await useSession(page);
    await page.goto(`/domains/food?${view(day)}`);
    await expect(page.getByRole("heading", { name: "食事", level: 1, exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await press(page, foodLinks(page).getByRole("link", { name: "食費", exact: true }), "Enter");
    await expectView(page, "/manage/money", day, "food");
    await expect(page.getByTestId("money-dated-total")).toHaveText("0円");
    await press(page, page.getByRole("main").getByRole("link", { name: "購入を記録", exact: true }), "Enter");
    await expect(page.getByRole("heading", { name: "買った物と金額を記録" })).toBeVisible();
    await expect(page).toHaveURL(/\/records\/purchase\/new\?.*domains=food/);
    const first = lineGroup(page, 1);
    // The workspace's Domain starts the line; the person can still change it.
    await expect(first.getByTestId("line-domains-toggle")).toContainText("食事");
    await press(page, first.getByTestId("line-domains-toggle"), "Enter");
    await expect(first.getByRole("checkbox", { name: "食事" })).toBeChecked();

    const titleField = page.getByLabel("購入の名前（店名など）");
    await typeInto(page, titleField, title);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("radio", { name: "日付が分かる" })).toBeFocused();
    await page.keyboard.press("Tab");
    const date = page.getByLabel("日付", { exact: true });
    await expect(date).toBeFocused();
    await date.fill(day);
    await typeInto(page, first.getByLabel("品名", { exact: true }), food);
    await expect(first.getByLabel("単位", { exact: true })).toHaveValue("個");
    await typeInto(page, quantityField(first), "2");
    await typeInto(page, first.getByLabel("金額（円）"), "800");

    await press(page, page.getByRole("button", { name: "明細を追加" }), "Enter");
    const second = lineGroup(page, 2);
    await expect(second.getByLabel("品目", { exact: true })).toBeFocused();
    await typeInto(page, second.getByLabel("品名", { exact: true }), supply);
    await typeInto(page, second.getByLabel("単位", { exact: true }), "本");
    await typeInto(page, quantityField(second), "1");
    await typeInto(page, second.getByLabel("金額（円）"), "200");
    await press(page, second.getByTestId("line-domains-toggle"), "Enter");
    await press(page, second.getByRole("checkbox", { name: "食事" }), "Space");
    await press(page, second.getByRole("checkbox", { name: "家事" }), "Space");
    await expect(second.getByRole("checkbox", { name: "食事" })).not.toBeChecked();
    await expect(second.getByRole("checkbox", { name: "家事" })).toBeChecked();
    await expect(page.getByTestId("purchase-total-preview")).toHaveText("入力した金額の合計: 1,000円");
    await expectNoHorizontalOverflow(page);
    const save = page.getByRole("button", { name: "購入を保存" });
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await press(page, save, "Enter");

    // #211: saving returns to the money view the form was opened from, which says it was saved and links the purchase.
    await expectView(page, "/manage/money", day, "food");
    await expect(savedLink(page)).toHaveAttribute("href", /\/records\/purchase\/[0-9a-f-]{36}\?/);
    await expect(page.getByTestId("money-dated-entries").getByRole("link", { name: title })).toBeVisible();
    await press(page, savedLink(page), "Enter");
    await expect(page).toHaveURL(new RegExp("/records/purchase/[0-9a-f-]{36}\\?"));
    const id = idFrom(page);
    await expect(page.getByTestId("purchase-expense")).toHaveText("1,000円");
    await expect(page.getByTestId("purchase-line-row")).toHaveCount(2);
    await expectNoHorizontalOverflow(page);

    // One purchase, one expense, one allocation and one stock movement per line.
    const stored = await facts(page, id);
    expect(stored.purchase).toMatchObject({ title, purchased_on: day, status: "active" });
    expect(stored.transactions).toEqual([expect.objectContaining({ kind: "expense", amount: 1000, status: "active" })]);
    expect(active(stored.lines)).toHaveLength(2);
    expect(active(stored.allocations)).toHaveLength(2);
    expect(active(stored.stock_movements)).toHaveLength(2);
    const foodProduct = stored.lines.find(item => item.name === food)!.product_id, supplyProduct = stored.lines.find(item => item.name === supply)!.product_id;
    const read = await resources(page, day);
    expect(read.purchases.items.map(item => item.id)).toEqual([id]);
    expect(read.money.dated.totals).toMatchObject({ total: 1000, all_domains_total: 1000, named: { by_domain: { food: 800, household: 200 } } });

    await page.goto(`/manage/money?${view(day)}`);
    await expect(page.getByTestId("money-dated-total")).toHaveText("1,000円");
    await expect(page.getByTestId("money-dated-domain-food")).toHaveText("800円");
    await expect(page.getByTestId("money-dated-domain-household")).toHaveText("200円");
    await expect(page.getByTestId("money-dated-entries").getByTestId("transaction-row")).toHaveCount(1);
    await expect(page.getByTestId("money-dated-entries").getByRole("link", { name: title })).toHaveAttribute("href", new RegExp(`^/records/purchase/${id}\\?`));
    await expectNoHorizontalOverflow(page);

    await page.goto(`/manage/inventory?${view(day)}`);
    await filterInventory(page);
    // Purchased quantities are recorded change, not a current remainder: without an observation the current amount is unknown.
    await expect(inventoryItem(page, foodProduct).getByTestId("inventory-recorded")).toHaveText("+2個");
    await expect(inventoryItem(page, supplyProduct).getByTestId("inventory-recorded")).toHaveText("+1本");
    await expect(inventoryItem(page, foodProduct).getByTestId("inventory-current")).toHaveText("不明（残量の確認がありません）");
    await expectNoHorizontalOverflow(page);

    await page.goto(`/domains/food?${view(day)}`);
    await press(page, foodLinks(page).getByRole("link", { name: "食費", exact: true }), "Enter");
    await expectView(page, "/manage/money", day, "food");
    await expect(page.getByTestId("money-dated-total")).toHaveText("800円");
    await expect(page.getByTestId("money-dated-entries").getByRole("link", { name: title, exact: true })).toBeVisible();
    await page.goto(`/domains/food?${view(day)}`);
    await press(page, foodLinks(page).getByRole("link", { name: "食材・作り置きの在庫", exact: true }), "Enter");
    await expectView(page, "/manage/inventory", day, "food");
    await filterInventory(page);
    await expect(inventoryItem(page, foodProduct)).toBeVisible();
    await expect(inventoryItem(page, supplyProduct)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await page.goto(`/domains/household?${view(day)}`);
    await expect(page.getByRole("heading", { name: "日用品", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByTestId("workspace-spend")).toHaveText("200円");
    await expect(page.getByTestId("workspace-purchases").getByRole("link", { name: title, exact: true })).toBeVisible();
    await press(page, page.getByRole("link", { name: "在庫の一覧で見る", exact: true }), "Enter");
    await expectView(page, "/manage/inventory", day, "household");
    await filterInventory(page);
    await expect(inventoryItem(page, supplyProduct)).toBeVisible();
    await expect(inventoryItem(page, foodProduct)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    await page.goto(`/records?${view(day)}`);
    await expect(page.getByTestId("records-purchases").getByRole("link", { name: title, exact: true })).toBeVisible();
    await expect(page.getByTestId("records-undated").getByRole("link", { name: title, exact: true })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });
}

test("a correction keeps the purchase id and replaces amounts and stock everywhere; a cancellation removes them everywhere", async ({ page }) => {
  const day = dayAt(4);
  const title = `訂正 ${tag}`, food = `玉ねぎ ${tag}`, supply = `スポンジ ${tag}`;
  await useSession(page);
  const created = await command(page, "purchase.create", { title, purchased_on: day, lines: [line(food, "個", 2, 800, ["food"]), line(supply, "個", 1, 200, ["household"])] });
  const before = await facts(page, created.purchase_id);
  const foodProduct = before.lines.find(item => item.name === food)!.product_id;
  await page.goto(`/records/purchase/${created.purchase_id}?${view(day)}`);
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,000円");

  await page.getByRole("button", { name: "訂正する" }).click();
  const edited = lineWithProduct(page, food);
  await expect(edited).toHaveCount(1);
  await quantityField(edited).fill("3");
  await edited.getByLabel("金額（円）").fill("900");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const paid = page.getByRole("row", { name: /支払い/ });
  await expect(paid).toContainText("1,000円");
  await expect(paid).toContainText("1,100円");
  await expect(page.getByRole("row", { name: new RegExp(food) })).toContainText("900円");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,100円");
  expect(idFrom(page)).toBe(created.purchase_id);

  const corrected = await facts(page, created.purchase_id);
  expect(corrected.purchase.id).toBe(created.purchase_id);
  expect(active(corrected.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 1100 })]);
  expect(active(corrected.lines)).toHaveLength(2);
  expect(corrected.lines.filter(item => item.status === "cancelled")).toHaveLength(2);
  // The kept Product was reused by id, not re-created by name.
  expect(active(corrected.lines).find(item => item.name === food)!.product_id).toBe(foodProduct);
  let read = await resources(page, day);
  expect(read.money.dated.totals).toMatchObject({ total: 1100, named: { by_domain: { food: 900, household: 200 } } });
  expect((await inventory(page, foodProduct)).projection.recorded.known_delta).toBe("3");
  await page.goto(`/manage/money?${view(day)}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("1,100円");
  await page.goto(`/manage/inventory?${view(day)}`);
  await filterInventory(page);
  await expect(inventoryItem(page, foodProduct).getByTestId("inventory-recorded")).toHaveText("+3個");
  await page.goto(`/records/purchase/${created.purchase_id}?${view(day)}`);
  await expect(page.getByTestId("purchase-history")).toContainText("以前の明細");

  await page.getByRole("button", { name: "取消する" }).click();
  await expect(page.getByRole("heading", { name: "この購入を取消しますか？" })).toBeVisible();
  await page.getByRole("button", { name: "購入を取消する" }).click();
  await expect(page.getByTestId("purchase-status")).toContainText("取消済み");
  await expect(page.getByRole("button", { name: "訂正する" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "取消する" })).toHaveCount(0);
  read = await resources(page, day);
  expect(read.purchases.total).toBe(0);
  expect(read.money.dated.totals.total).toBe(0);
  // The tracked Product stays listed with no active recorded change; its cancelled receipts are history, not stock.
  expect((await inventory(page, foodProduct)).projection.recorded).toEqual({ count: 0, known_delta: "0", unknown_quantity_count: 0 });
  await page.goto(`/manage/money?${view(day)}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("0円");
  await expect(page.getByTestId("money-dated-entries").getByTestId("transaction-row")).toHaveCount(0);
  await page.goto(`/manage/inventory?${view(day)}`);
  await filterInventory(page);
  await expect(inventoryItem(page, foodProduct).getByTestId("inventory-recorded")).toHaveText("0個");
  await page.goto(`/domains/food?${view(day)}`);
  await press(page, foodLinks(page).getByRole("link", { name: "食材・作り置きの在庫", exact: true }), "Enter");
  await expectView(page, "/manage/inventory", day, "food");
  await filterInventory(page);
  await expect(inventoryItem(page, foodProduct)).toHaveCount(0);
});

test("a lost answer locks the input and the same-key resend stores the purchase exactly once", async ({ page }) => {
  const day = dayAt(5);
  const title = `再送 ${tag}`;
  await useSession(page);
  await page.goto(`/records/purchase/new?${view(day)}`);
  await page.getByLabel("購入の名前（店名など）").fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  const first = lineGroup(page, 1);
  await first.getByLabel("品名", { exact: true }).fill(`牛乳 ${tag}`);
  await quantityField(first).fill("1");
  await first.getByLabel("金額（円）").fill("250");
  const bodies: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") bodies.push(request.postData() ?? ""); });
  // The Command commits; only its answer is lost on the way back.
  await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await page.getByRole("button", { name: "購入を保存" }).click();
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  await expect(page.getByLabel("購入の名前（店名など）")).toBeDisabled();
  await expect(page.getByLabel("購入の名前（店名など）")).toHaveValue(title);
  await retry.click();
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  const read = await resources(page, day);
  expect(read.purchases.items.filter(item => item.title === title)).toHaveLength(1);
  expect(read.money.dated.totals.total).toBe(250);
});

test("an unknown date and an unknown quantity stay unknown: separate lists, no zero stock, no dated spend", async ({ page }) => {
  const day = dayAt(6);
  // Keep the unknown-date purchase separate from dated totals; stock is read by its exact Product id.
  const title = `日付不明 ${tag}`, item = `ノート ${tag}`;
  await useSession(page);
  await page.goto(`/records/purchase/new?${view(day, day, "&domains=learning")}`);
  await page.getByLabel("購入の名前（店名など）").fill(title);
  await page.getByRole("radio", { name: "購入日が分からない" }).check();
  await expect(page.getByLabel("日付", { exact: true })).toHaveCount(0);
  const first = lineGroup(page, 1);
  await expect(first.getByTestId("line-domains-toggle")).toContainText("学習");
  await press(page, first.getByTestId("line-domains-toggle"), "Enter");
  await expect(first.getByRole("checkbox", { name: "学習" })).toBeChecked();
  await first.getByLabel("品名", { exact: true }).fill(item);
  await first.getByLabel("単位", { exact: true }).fill("冊");
  await first.getByRole("checkbox", { name: "数量が分からない" }).check();
  await expect(quantityField(first)).toBeDisabled();
  await first.getByLabel("金額（円）").fill("300");
  await page.getByRole("button", { name: "購入を保存" }).click();
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const id = idFrom(page);
  await expect(page.getByTestId("purchase-date")).toHaveText("購入日不明");
  await expect(page.getByTestId("purchase-line-row")).toContainText("数量不明");

  const stored = await facts(page, id);
  expect(stored.purchase).toMatchObject({ purchased_on: null });
  expect(active(stored.lines)).toEqual([expect.objectContaining({ quantity: null, amount: 300 })]);
  // The receipt exists with an explicitly unknown magnitude; it is never a zero.
  expect(active(stored.stock_movements)).toEqual([expect.objectContaining({ quantity: null })]);
  const productId = stored.lines[0].product_id;
  const read = await resources(page, day, "&domains=learning");
  expect(read.purchases.items.some(entry => entry.id === id)).toBe(false);
  expect(read.undated_purchases.items.some(entry => entry.id === id)).toBe(true);
  expect(read.money.dated.totals.total).toBe(0);
  expect((await inventory(page, productId)).projection).toMatchObject({ current: { status: "not_observed", quantity: null }, recorded: { count: 1, known_delta: "0", unknown_quantity_count: 1 } });

  await page.goto(`/records?${view(day, day, "&domains=learning")}`);
  await expect(page.getByTestId("records-undated").getByRole("link", { name: title, exact: true })).toBeVisible();
  await expect(page.getByTestId("records-purchases").getByRole("link", { name: title, exact: true })).toHaveCount(0);
  await page.goto(`/manage/money?${view(day, day, "&domains=learning")}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("0円");
  await expect(page.locator(`[data-testid="money-undated-entries"] [data-purchase-id="${id}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-testid="money-dated-entries"] [data-purchase-id="${id}"]`)).toHaveCount(0);
  await page.goto(`/manage/inventory?${view(day, day, "&domains=learning")}`);
  await filterInventory(page);
  await expect(inventoryItem(page, productId).getByTestId("inventory-recorded")).toHaveText("数量不明");
  await expect(inventoryItem(page, productId).getByTestId("inventory-unknown")).toContainText("数量不明の記録 1件");
});

test("a line in two Domains is counted once, and amounts without a Domain stay outside a filtered total", async ({ page }) => {
  const day = dayAt(7);
  const title = `共用 ${tag}`;
  await useSession(page);
  await command(page, "purchase.create", { title, purchased_on: day, lines: [line(`米 ${tag}`, "袋", 1, 600, ["food", "household"]), line(`電池 ${tag}`, "個", 4, 100, [])] });
  await page.goto(`/manage/money?${view(day)}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("700円");
  await expect(page.getByTestId("money-dated-multi")).toContainText("600円");
  await expect(page.getByTestId("money-dated-unclassified")).toHaveText("100円");
  // by_domain carries single-Domain allocations only: the shared line is not split into food and household.
  const unfiltered = await resources(page, day);
  expect(unfiltered.money.dated.totals.named.by_domain.food ?? 0).toBe(0);
  expect(unfiltered.money.dated.totals.named.by_domain.household ?? 0).toBe(0);
  await page.goto(`/manage/money?${view(day, day, "&domains=food")}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("600円");
  await expect(page.getByTestId("money-dated-all")).toHaveText("700円");
  await expect(page.getByTestId("money-dated-unresolved")).toHaveText("100円");
  await page.goto(`/manage/money?${view(day, day, "&domains=food,household")}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("600円");
  await page.goto(`/domains/food?${view(day)}`);
  await press(page, foodLinks(page).getByRole("link", { name: "食費", exact: true }), "Enter");
  await expectView(page, "/manage/money", day, "food");
  await expect(page.getByTestId("money-dated-total")).toHaveText("600円");
  await expect(page.getByTestId("money-dated-unresolved")).toHaveText("100円");
  const read = await resources(page, day, "&domains=food,household");
  expect(read.money.dated.totals).toMatchObject({ total: 600, all_domains_total: 700, unresolved: { total: 100 } });
});

test("filters push their conditions, and a source purchase opened from money returns to the same filtered view", async ({ page }) => {
  const day = dayAt(8), next = dayAt(9);
  const title = `戻り ${tag}`;
  await useSession(page);
  const created = await command(page, "purchase.create", { title, purchased_on: day, lines: [line(`パン ${tag}`, "個", 1, 180, ["food"])] });
  await page.goto(`/manage/money?${view(day, day, "&domains=food")}`);
  await page.getByText("条件を変える").click();
  await page.getByLabel("終了日").fill(next);
  await page.getByRole("checkbox", { name: "家事" }).check();
  await page.getByRole("button", { name: "この条件で表示" }).click();
  const filtered = `/manage/money?${view(day, next, "&domains=food%2Chousehold")}`;
  await expect(page).toHaveURL(new URL(filtered, page.url()).href);
  await expect(page.getByTestId("view-conditions")).toContainText("食事・家事");
  await expect(page.getByTestId("money-dated-total")).toHaveText("180円");
  await page.getByTestId("money-dated-entries").getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(new RegExp(`/records/purchase/${created.purchase_id}\\?`));
  const back = page.getByRole("link", { name: "← 戻る" });
  await expect(back).toHaveAttribute("href", filtered);
  await back.click();
  await expect(page).toHaveURL(new URL(filtered, page.url()).href);
  await expect(page.getByTestId("money-dated-total")).toHaveText("180円");
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/records/purchase/${created.purchase_id}\\?`));
  await expect(page.getByTestId("purchase-expense")).toHaveText("180円");
});

test("Home reads the same purchase facts as the resource views", async ({ page }) => {
  // Dated today so the integrated Home shows it; the run tag keeps it distinguishable from other runs.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const title = `ホーム ${tag}`;
  await useSession(page);
  await command(page, "purchase.create", { title, purchased_on: today, lines: [line(`卵 ${tag}`, "パック", 1, 260, ["food"])] });
  // Today's Home (#230 B02) shows the day's spending as one figure, read by the same resources Query as the money view.
  const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/resources" && response.status() === 200);
  await page.goto(`/home?tz=${encodeURIComponent(zone)}`);
  const resources = await (await answered).json() as { money: { dated: { totals: { total: string | number } } } };
  const total = Number(resources.money.dated.totals.total);
  expect(total).toBeGreaterThanOrEqual(260);
  await expect(page.getByTestId("home-glance-money")).toContainText(`${total.toLocaleString("ja-JP")}円`);
  await expect(page.getByTestId("home-glance-money")).toHaveAttribute("href", /^\/manage\/money\?/);
});

test("a bare new purchase open across Tokyo month-end keeps its input, date, period and identity; an equivalent URL neither asks nor discards", async ({ page }) => {
  // 23:59:30 on 31 October in Tokyo, then 00:00:30 on 1 November: the bare URL's default day and month both change.
  const before = new Date("2026-10-31T14:59:30Z"), after = new Date("2026-10-31T15:00:30Z");
  const october = `/records?${view("2026-10-01", "2026-10-31")}`;
  const octoberForm = `/records/purchase/new?${view("2026-10-01", "2026-10-31")}`;
  // The sidebar holds the explicit-month menu link this story follows.
  await page.setViewportSize({ width: 1440, height: 1000 });
  const title = `月末 ${tag}`, item = `味噌 ${tag}`;
  const dialogs: string[] = [];
  page.on("dialog", dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  const catalogReads: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/lp2/products") catalogReads.push(url.search);
  });
  await useSession(page);
  // Date only; timers keep running, so the page renders and answers as usual.
  await page.clock.setFixedTime(before);
  await page.goto("/records/purchase/new");
  await expect(page.getByRole("heading", { name: "買った物と金額を記録" })).toBeVisible();
  const back = page.getByRole("link", { name: "← 戻る" });
  const date = page.getByLabel("日付", { exact: true });
  const titleField = page.getByLabel("購入の名前（店名など）");
  const first = lineGroup(page, 1);
  await expect(back).toHaveAttribute("href", october);
  await expect(date).toHaveValue("2026-10-31");
  await expect(page.getByTestId("catalog-note")).toBeVisible();
  await titleField.fill(title);
  await first.getByLabel("品名", { exact: true }).fill(item);
  await first.getByLabel("金額（円）").fill("400");
  await expect.poll(() => catalogReads.length).toBeGreaterThan(0);
  const initialCatalogReads = [...catalogReads];

  await page.clock.setFixedTime(after);
  // A rerender of the form, then of the whole view under another spelling of the same view (its default zone written out).
  await page.getByRole("button", { name: "明細を追加" }).click();
  await expect(lineGroup(page, 2)).toBeVisible();
  await page.evaluate(() => window.history.pushState(null, "", "/records/purchase/new?tz=Asia%2FTokyo"));
  await expect(page).toHaveURL(/\/records\/purchase\/new\?tz=Asia%2FTokyo$/);
  // The menu carries the period the bare resource page shows (its month up to the shown day), never the new month or the day alone.
  const recordsTab = page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "記録", exact: true });
  // The 購入 entry under 「＋」 (the menu's 購入を記録 until #212) carries the same conditions.
  const openAdd = () => page.locator(".lp2-topbar").getByRole("button", { name: "記録を追加" }).click();
  const purchaseEntry = page.getByRole("dialog", { name: "記録を追加" }).getByRole("link", { name: "購入", exact: true });
  await expect(recordsTab).toHaveAttribute("href", october);
  await openAdd();
  await expect(purchaseEntry).toHaveAttribute("href", octoberForm);
  await page.keyboard.press("Escape");
  await expect(purchaseEntry).toHaveCount(0);
  const unchanged = async () => {
    await expect(titleField).toHaveValue(title);
    await expect(first.getByLabel("品名", { exact: true })).toHaveValue(item);
    await expect(first.getByLabel("金額（円）")).toHaveValue("400");
    await expect(lineGroup(page, 2)).toBeVisible();
    await expect(date).toHaveValue("2026-10-31");
    await expect(back).toHaveAttribute("href", october);
    await expect(page.getByTestId("catalog-note")).toBeVisible();
  };
  await unchanged();

  // The explicit October URL of this form is the same view: the link moves without asking, and the form keeps its input.
  await openAdd();
  await purchaseEntry.click();
  await expect(purchaseEntry).toHaveCount(0);
  await expect(page).toHaveURL(new URL(octoberForm, page.url()).href);
  await expect(page.getByTestId("lp2-moving")).toHaveCount(0);
  await expect(recordsTab).toHaveAttribute("href", october);
  await unchanged();
  expect(dialogs).toEqual([]);

  // Back through both entries to the bare one is the same view under the shown clock: nothing is asked or lost.
  await page.goBack();
  await expect(page).toHaveURL(/\/records\/purchase\/new\?tz=Asia%2FTokyo$/);
  await unchanged();
  await page.goBack();
  await expect(page).toHaveURL(/\/records\/purchase\/new$/);
  await unchanged();
  await expect(recordsTab).toHaveAttribute("href", october);
  expect(dialogs).toEqual([]);
  // Reusable Products are independent of purchase dates. Equivalent URL spellings and a
  // changed clock must neither restart this catalog nor change the mounted purchase draft.
  expect(catalogReads).toEqual(initialCatalogReads);
  for (const query of catalogReads) {
    const params = new URLSearchParams(query);
    expect(params.has("from")).toBe(false); expect(params.has("to")).toBe(false);
  }

  // The draft is still registered: another view still asks, and dismissing keeps the page and its input.
  await back.click();
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain("入力中の内容はまだ保存されていません");
  await expect(page).toHaveURL(/\/records\/purchase\/new$/);
  await unchanged();
});
