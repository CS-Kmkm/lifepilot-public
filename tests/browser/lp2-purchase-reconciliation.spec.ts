import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const uid = () => crypto.randomUUID().slice(0, 6);
async function api(page: Page) {
  const origin = new URL(test.info().project.use.baseURL!).origin, headers = { origin };
  expect((await page.request.post("/api/auth/login", { data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" }, headers })).status()).toBe(200);
  const command = async (request: APIRequestContext, kind: string, payload: Record<string, unknown>) => { const r = await request.post("/api/lp2/commands", { headers, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } }); expect(r.status(), await r.text()).toBe(200); return r.json(); };
  return { headers, command: (kind: string, payload: Record<string, unknown>) => command(page.request, kind, payload) };
}
/** An observed purchase: one receive line whose Product has a current-stock confirmation of 8. */
async function observedPurchase(page: Page, name = `照合米 ${uid()}`) {
  const { command } = await api(page);
  const made = await command("purchase.create", { title: `照合テスト ${uid()}`, purchased_on: "2026-10-20", lines: [{ name, unit: "個", product_kind: "material", quantity: 10, amount: 100, domains: ["food"] }] });
  const facts = await (await page.request.get(`/api/lp2/purchases?id=${made.purchase_id}`)).json(), product = facts.lines[0].product_id;
  const impact = await (await page.request.get(`/api/lp2/inventory-impact?action=observation.record_current&product_id=${product}&value_kind=exact&quantity=8`)).json();
  await command("inventory.observation.record_current", { product_id: product, value: { kind: "exact", quantity: 8 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  return { id: made.purchase_id as string, product: product as string, transaction: made.transaction_id as string, command };
}

for (const width of [1440, 390, 360]) test(`observed purchase correction with a new line, lost answer and cancellation at ${width}px`, async ({ page }) => {
  const f = await observedPurchase(page), extra = `追加の塩 ${uid()}`;
  await f.command("product.create", { name: extra, unit: "袋", product_kind: "material", domains: ["food"], tracking: "tracked" });
  await page.setViewportSize({ width, height: 900 }); await page.goto(`/records/purchase/${f.id}`);
  await page.getByRole("button", { name: "照合して訂正・取消する", exact: true }).click();
  const first = page.getByTestId("reconcile-line").first();
  await first.getByLabel("数量（不明なら空欄）", { exact: true }).fill("12"); await first.getByLabel("金額（円）", { exact: true }).fill("150");
  await expect(first.getByText("残量確認との前後関係と確認済みの範囲をそのまま保持します", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "明細を追加", exact: true }).click();
  const added = page.getByTestId("reconcile-line").nth(1), choice = added.getByLabel("品目", { exact: true });
  // The canonical catalog is paged explicitly; read further pages until the new Product is offered.
  for (let page_ = 0; page_ < 50 && !(await choice.locator("option", { hasText: extra }).count()); page_++) await page.getByRole("button", { name: "品目の続きを読み込む", exact: true }).click();
  await choice.selectOption({ label: `${extra}（袋）` });
  await added.getByLabel("数量（不明なら空欄）", { exact: true }).fill("1"); await added.getByLabel("金額（円）", { exact: true }).fill("50");
  await added.getByLabel("残量確認との前後関係", { exact: true }).selectOption("unresolved");
  await page.getByRole("button", { name: "金額と在庫への影響を確認", exact: true }).click();
  const preview = page.getByTestId("reconcile-preview");
  await expect(preview.getByText("支払い: 100円 → 200円", { exact: true })).toBeVisible();
  await expect(preview.getByText(/現在量 8 → 8/)).toBeVisible();
  await expect(preview.getByText(/新しい明細 → 明細2/)).toBeVisible(); await expect(preview.getByText(/残量確認との関係を保持/)).toBeVisible();
  const bodies: string[] = []; let lost = false;
  await page.route("**/api/lp2/commands", async route => { const body = route.request().postData()!; if (!body.includes("purchase.reconcile")) return route.continue(); bodies.push(body); if (!lost) { lost = true; const answer = await route.fetch(); expect(answer.status()).toBe(200); await answer.body(); await route.abort("failed"); } else await route.continue(); });
  await page.getByRole("button", { name: "この影響を確認して保存", exact: true }).click();
  await expect(page.getByRole("button", { name: "同じ操作で再試行", exact: true })).toBeVisible();
  await expect(page.getByLabel("購入名", { exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "同じ操作で再試行", exact: true }).click();
  await expect.poll(() => bodies.length).toBe(2); expect(bodies[0]).toBe(bodies[1]); await page.unroute("**/api/lp2/commands");
  await expect(page.getByTestId("purchase-expense")).toContainText("200");
  await page.getByRole("button", { name: "照合して訂正・取消する", exact: true }).click();
  await page.getByLabel("操作", { exact: true }).selectOption("cancel");
  await page.getByRole("button", { name: "金額と在庫への影響を確認", exact: true }).click();
  await expect(page.getByText("支払い: 200円 → 0円", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "この影響を確認して保存", exact: true }).click();
  await expect(page.getByTestId("purchase-expense")).toContainText("有効な支払いはありません");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("a stale draft keeps its input, compares with the newer purchase and continues only after explicit rebase (keyboard)", async ({ page }) => {
  const f = await observedPurchase(page);
  await page.goto(`/records/purchase/${f.id}`);
  await page.getByRole("button", { name: "照合して訂正・取消する", exact: true }).click();
  const quantity = page.getByTestId("reconcile-line").first().getByLabel("数量（不明なら空欄）", { exact: true });
  await quantity.fill("11");
  // Another tab records a refund: the draft's basis is now stale and must not be adopted silently.
  const facts = await (await page.request.get(`/api/lp2/purchases?id=${f.id}`)).json();
  await f.command("transaction.refund", { transaction_id: f.transaction, amount: 10, expected_revisions: facts.refs });
  await page.getByRole("button", { name: "金額と在庫への影響を確認", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "確認できませんでした" })).toBeVisible();
  await expect(page.getByTestId("reconcile-preview")).toHaveCount(0);
  await page.getByRole("button", { name: "入力を残して、最新の購入と比べる", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(page.getByTestId("reconcile-difference")).toContainText("支払い・返金・在庫など関連する記録の版が変わっています");
  await page.getByRole("button", { name: "入力を残し、最新の購入を基準にする", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(quantity).toHaveValue("11");
  await page.getByRole("button", { name: "金額と在庫への影響を確認", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(page.getByTestId("reconcile-preview").getByText(/返金済み 10円は変わりません/)).toBeVisible();
  await page.getByRole("button", { name: "この影響を確認して保存", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(page.getByTestId("purchase-refund")).toContainText("10");
  await expect(page.getByTestId("purchase-lines")).toContainText("11");
});
