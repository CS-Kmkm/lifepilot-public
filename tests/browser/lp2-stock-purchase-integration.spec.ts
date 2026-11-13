import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";

/** #211: the shell's notice after a save links the saved record; a form opened without a return screen stays. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}

// One authenticated public-API/UI journey across Purchase and Stock on a synthetic local server.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const active = <T extends { status: string }>(items: T[]) => items.filter(item => item.status === "active");

interface Ref { type: string; id: string; revision: number }
interface PurchaseFacts {
  purchase: { id: string; status: string };
  lines: { id: string; status: string; product_id: string; stock_effect: string; quantity: number | null; amount: number }[];
  transactions: { status: string; kind: string; amount: number }[];
  stock_movements: { id: string; status: string; product_id: string; purchase_line_id: string; quantity: number | null }[];
}
interface StockDetail { projection: { current: { status: string; quantity: string | null } } }
interface StockMovement { id: string; status: string; quantity: string | null; receipt: { purchase_id: string } | null }

async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}

async function command<T>(page: Page, kind: string, payload: Record<string, unknown>): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", {
    data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } },
    headers: { origin: origin() },
  });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return response.json();
}

async function chooseProduct(page: Page, line: Locator, productId: string) {
  await expect(page.getByTestId("catalog-note")).toBeVisible();
  const select = line.getByLabel("品目", { exact: true });
  const option = select.locator(`option[value="${productId}"]`);
  for (let i = 0; i < 200 && !await option.count(); i++) {
    await page.getByRole("button", { name: "品目の続きを読み込む", exact: true }).click();
    await expect(page.getByRole("button", { name: "品目を読み込んでいます…", exact: true })).toHaveCount(0);
  }
  await expect(option).toHaveCount(1);
  await select.selectOption(productId);
}

async function expectNoOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}

test("one observed Product links a Purchase expense and owned receipt to current Stock, with a safe round trip", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 360, height: 900 });
  const tag = crypto.randomUUID().slice(0, 8);
  const day = new Date(Date.UTC(2093, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000).toISOString().slice(0, 10);
  const productName = `統合小麦 ${tag}`;
  const purchaseTitle = `統合購入 ${tag}`;

  await apiLogin(page, origin(), password);
  const { product_id: productId } = await command<{ product_id: string }>(page, "product.create", {
    name: productName, unit: "個", product_kind: "material", domains: ["food"], tracking: "tracked",
  });
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page,
    `/api/lp2/inventory-impact?action=observation.record_current&product_id=${productId}&value_kind=exact&quantity=10`);
  const { observation_id: observationId } = await command<{ observation_id: string }>(page, "inventory.observation.record_current", {
    product_id: productId, covers_all_recorded_actuals: true, value: { kind: "exact", quantity: 10 },
    expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement,
  });

  await page.goto(`/records/purchase/new?from=${day}&to=${day}&tz=Asia%2FTokyo`);
  await page.getByLabel("購入の名前（店名など）").fill(purchaseTitle);
  await page.getByLabel("日付", { exact: true }).fill(day);
  const line = page.getByRole("group", { name: "明細1", exact: true });
  await chooseProduct(page, line, productId);
  await expect(line.getByRole("radio", { name: "在庫に入れる" })).toBeChecked();
  await line.getByRole("textbox", { name: /^数量/ }).fill("3");
  await line.getByLabel("金額（円）").fill("450");
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認1件");
  const placement = line.getByLabel("残量確認との前後");
  await expect(placement).toHaveValue("");
  await placement.selectOption(`after:${observationId}`);
  await expectNoOverflow(page);

  await page.getByRole("button", { name: "購入を保存" }).click();
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const purchaseId = /\/records\/purchase\/([0-9a-f-]{36})/.exec(page.url())![1];
  await expect(page.getByTestId("purchase-expense")).toContainText("450");
  await expectNoOverflow(page);

  const assertCanonicalFacts = async () => {
    const facts = await get<PurchaseFacts>(page, `/api/lp2/purchases?id=${purchaseId}`);
    expect(facts.purchase.status).toBe("active");
    expect(active(facts.lines)).toEqual([expect.objectContaining({ product_id: productId, stock_effect: "receive", quantity: 3, amount: 450 })]);
    expect(active(facts.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 450 })]);
    expect(active(facts.stock_movements)).toEqual([expect.objectContaining({ product_id: productId, quantity: 3 })]);
    const stock = await get<StockDetail>(page, `/api/lp2/inventory?id=${productId}`);
    expect(stock.projection.current).toMatchObject({ status: "exact", quantity: "13" });
    const history = await get<{ items: StockMovement[] }>(page, `/api/lp2/inventory-movements?product_id=${productId}&limit=100`);
    const receipts = active(history.items).filter(item => item.receipt?.purchase_id === purchaseId);
    expect(receipts).toEqual([expect.objectContaining({ quantity: "3" })]);
    return receipts[0].id;
  };
  const receiptId = await assertCanonicalFacts();

  await page.getByRole("navigation", { name: "この購入の関連画面" }).getByRole("link", { name: "在庫で見る" }).click();
  await expect(page).toHaveURL(/\/manage\/inventory\?/);
  await page.getByText("条件を変える", { exact: true }).click();
  await page.getByLabel("名前で探す").fill(tag);
  await page.getByRole("button", { name: "この条件で表示" }).click();
  await expect(page).toHaveURL(new RegExp(`[/]manage[/]inventory[?].*q=${tag}`));
  const row = page.getByTestId("inventory-list").locator(`[data-product-id="${productId}"]`);
  await expect(row.getByTestId("inventory-current")).toHaveText("13個");
  await expectNoOverflow(page);
  await row.getByRole("link", { name: productName }).click();
  await expect(page).toHaveURL(new RegExp(`[/]manage[/]inventory[/]${productId}[?]`));
  const stockDetailUrl = page.url();
  await expect(page.getByTestId("stock-current")).toHaveText("13個");
  await expect(page.locator(".lp2-crumb")).toContainText("見る");
  await expect(page.locator(".lp2-nav a[aria-current='page']")).toHaveText("在庫");
  const receipt = page.locator(`[data-testid="movement-row"][data-movement-id="${receiptId}"]`);
  await expect(receipt.getByTestId("movement-owned")).toBeVisible();
  await expect(receipt.getByRole("button", { name: "訂正" })).toHaveCount(0);
  await expect(receipt.getByRole("button", { name: "取消" })).toHaveCount(0);
  await expectNoOverflow(page);

  await receipt.getByRole("link", { name: purchaseTitle }).click();
  await expect(page).toHaveURL(new RegExp(`[/]records[/]purchase[/]${purchaseId}[?]`));
  await expect(page.getByTestId("purchase-expense")).toContainText("450");
  await expectNoOverflow(page);
  const back = page.getByRole("link", { name: "← 戻る" });
  expect(new URL((await back.getAttribute("href"))!, origin()).href).toBe(stockDetailUrl);
  await back.click();
  await expect(page).toHaveURL(stockDetailUrl);
  await expect(page.getByTestId("stock-current")).toHaveText("13個");
  await expect(receipt.getByTestId("movement-owned")).toBeVisible();
  await expectNoOverflow(page);
  const stockBack = page.getByRole("link", { name: "← 戻る" });
  expect(new URL((await stockBack.getAttribute("href"))!, origin()).searchParams.get("q")).toBe(tag);
  await assertCanonicalFacts();
});
