import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { apiLogin, formLogin } from "./login";
import type { ProductDto, ProductPage } from "../../src/contracts/lp2-products";

/** #211: the shell's notice after a save links the saved record; a form opened without a return screen stays. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}

// Real synthetic-server reads and Commands; only the deliberate failed/late reads are intercepted.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const day = new Date(Date.UTC(2161, 0, 1) + Math.floor(Math.random() * 9000) * 86400000).toISOString().slice(0, 10);
const query = `from=${day}&to=${day}&tz=Asia%2FTokyo&domains=wardrobe`;
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function login(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin(), password);
  session = await page.context().cookies();
}
async function read<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function seed(page: Page) {
  const response = await page.request.post("/api/lp2/commands", {
    headers: { origin: origin() }, data: { kind: "purchase.create", payload: {
      operation_key: crypto.randomUUID(), title: `品目の用意 ${tag}`, purchased_on: null,
      lines: Array.from({ length: 65 }, (_, i) => ({ name: `品目 ${tag} ${i}`, unit: "点", product_kind: i % 3 === 0 ? "durable" : i % 3 === 1 ? "prepared" : "material", quantity: null, amount: 0, domains: [] })),
    } },
  });
  expect(response.status()).toBe(200);
}
async function catalog(page: Page): Promise<ProductDto[]> {
  const items: ProductDto[] = [];
  let cursor: string | null = null;
  do {
    const pageOf: ProductPage = await read<ProductPage>(page, `/api/lp2/products?status=active&limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    items.push(...pageOf.items);
    cursor = pageOf.has_more ? pageOf.next_cursor : null;
  } while (cursor);
  return items;
}
const continuation = (url: URL) => url.pathname === "/api/lp2/products" && url.searchParams.has("cursor");
const purchaseCommand = (url: string, method: string) => method === "POST" && new URL(url).pathname === "/api/lp2/commands";
async function screenshots(page: Page, name: string) {
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${name}: overflow at ${width}px`).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), fullPage: true });
  }
}

test("all Product pages include reusable durable items; failures and expiry preserve the chosen purchase and money is recorded once without stock", async ({ page }) => {
  test.setTimeout(180000);
  await login(page);
  await seed(page);
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  const before = await catalog(page);
  const target = before.slice(30).find(product => product.product_kind === "durable")!;
  expect(target).toBeTruthy();
  const requests: URL[] = [];
  page.on("request", request => { const url = new URL(request.url()); if (url.pathname === "/api/lp2/products") requests.push(url); });
  await page.goto(`/records/purchase/new?${query}`);
  await expect(page.getByTestId("catalog-note")).toContainText(`全${before.length}件`);
  const line = page.getByTestId("purchase-line");
  const choice = line.getByLabel("品目", { exact: true });
  await expect(choice.locator("option")).toHaveCount(31);
  await expect(choice.locator(`option[value="${target.id}"]`)).toHaveCount(0);
  await page.getByLabel("購入の名前（店名など）").fill(`衣服の購入 ${tag}`);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await line.getByLabel("品名", { exact: true }).fill("入力途中の品名");
  await line.getByRole("textbox", { name: /^数量/ }).fill("2");
  await line.getByLabel("金額（円）", { exact: true }).fill("4200");
  await page.route(continuation, route => route.abort("failed"), { times: 1 });
  await page.getByRole("button", { name: "品目の続きを読み込む", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "品目の続きを読み込めませんでした" })).toBeVisible();
  await expect(line.getByLabel("品名", { exact: true })).toHaveValue("入力途中の品名");
  await expect(line.getByLabel("金額（円）", { exact: true })).toHaveValue("4200");
  await page.getByRole("button", { name: "品目の続きを再試行", exact: true }).click();
  await expect(page.getByRole("button", { name: "品目を読み込んでいます…", exact: true })).toHaveCount(0);
  for (let i = 0; i < 100; i++) {
    const more = page.getByRole("button", { name: "品目の続きを読み込む", exact: true });
    if (!await more.count()) break;
    await more.click();
    await expect(page.getByRole("button", { name: "品目を読み込んでいます…", exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: "品目の続きを読み込む", exact: true })).toHaveCount(0);
  await expect(choice.locator("option")).toHaveCount(before.length + 1);
  await expect(page.getByTestId("catalog-note")).toContainText("最後まで読み込みました");
  await choice.selectOption(target.id);
  await expect(line.getByTestId("line-product")).toContainText("所有物（衣服・耐久品）");
  await expect(line.getByText("所有物の購入数量として残します。", { exact: false })).toBeVisible();
  await line.getByLabel("数量が分からない", { exact: true }).check();
  await expect(line.getByText("購入数量は0ではなく「不明」として残します。", { exact: false })).toBeVisible();
  await line.getByLabel("数量が分からない", { exact: true }).uncheck();
  await expect(line.getByRole("textbox", { name: /^数量/ })).toHaveValue("2");
  await screenshots(page, "durable-purchase");

  const bodies: string[] = [];
  page.on("request", request => { if (purchaseCommand(request.url(), request.method())) bodies.push(request.postData()!); });
  await page.context().clearCookies();
  await page.getByRole("button", { name: "購入を保存", exact: true }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await expect(choice).toHaveValue(target.id);
  await formLogin(page, password);
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  await expect(choice).toHaveValue(target.id);
  await expect(line.getByLabel("金額（円）", { exact: true })).toHaveValue("4200");
  await expect(line.getByRole("textbox", { name: /^数量/ })).toHaveValue("2");
  await page.getByRole("button", { name: "購入を保存", exact: true }).click();
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  await expect(page.getByTestId("purchase-line-row")).toContainText("衣服・耐久品の購入です。消耗品在庫には加えていません");
  await screenshots(page, "durable-detail");
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  const sent = JSON.parse(bodies[1]);
  expect(sent.payload.lines).toEqual([{ product_id: target.id, name: target.name, unit: target.unit, product_kind: "durable", quantity: 2, amount: 4200, domains: ["wardrobe"], stock_effect: "none" }]);
  const id = /\/purchase\/([0-9a-f-]{36})/.exec(page.url())![1];
  const stored = await read<{ lines: { product_id: string; product_kind: string; quantity: number; amount: number }[]; transactions: { status: string; kind: string; amount: number }[]; stock_movements: unknown[] }>(page, `/api/lp2/purchases?id=${id}`);
  expect(stored.lines).toEqual([expect.objectContaining({ product_id: target.id, product_kind: "durable", quantity: 2, amount: 4200 })]);
  expect(stored.stock_movements).toEqual([]);
  expect(stored.transactions.filter(item => item.status === "active")).toEqual([expect.objectContaining({ kind: "expense", amount: 4200 })]);
  const resources = await read<{ money: { dated: { totals: { total: number } } }; inventory: { items: { product_id: string }[] } }>(page, `/api/lp2/resources?${query}&limit=100`);
  expect(resources.money.dated.totals.total).toBe(4200);
  expect(resources.inventory.items.some(item => item.product_id === target.id)).toBe(false);
  expect((await catalog(page)).length).toBe(before.length);
  expect(requests.some(url => url.searchParams.has("cursor"))).toBe(true);
  for (const url of requests.filter(url => !url.searchParams.has("id"))) {
    expect([...url.searchParams.keys()].sort()).toEqual(url.searchParams.has("cursor") ? ["cursor", "limit", "status"] : ["limit", "status"]);
    expect(url.searchParams.get("limit")).toBe("30");
  }
  expect(pageErrors).toEqual([]);
});

test("a continuation answered after accepted navigation cannot expire the destination session", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await login(page);
  // Independent execution is supported even when this test is selected alone.
  await seed(page);
  await page.goto(`/records/purchase/new?${query}`);
  await expect(page.getByTestId("catalog-note")).toBeVisible();
  await page.getByLabel("購入の名前（店名など）").fill(`離れる入力 ${tag}`);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const intercepted = new Promise<void>(resolve => { started = resolve; });
  let settled!: () => void;
  const finished = new Promise<void>(resolve => { settled = resolve; });
  await page.route(continuation, async route => {
    started();
    await gate;
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "unauthenticated" }) }).catch(() => {});
    settled();
  }, { times: 1 });
  await page.getByRole("button", { name: "品目の続きを読み込む", exact: true }).click();
  await intercepted;
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("link", { name: "← 戻る", exact: true }).click();
  await expect(page).toHaveURL(/\/records\?/);
  release();
  await finished;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "ログイン", exact: true })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
