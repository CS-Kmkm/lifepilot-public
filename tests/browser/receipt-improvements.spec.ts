import { test, expect, type Page } from "@playwright/test";
import { logIn } from "./login";

const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=", "base64");
async function state(page: Page) { return (await (await page.request.get("/api/state")).json()).state; }
async function command(page: Page, kind: string, payload: object) {
  const response = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind, payload, operation_key: crypto.randomUUID(), expected_version: (await state(page)).revision } });
  expect(response.ok(), await response.text()).toBe(true); return response.json();
}
async function openReceipt(page: Page) {
  await logIn(page);
  const providers = await (await page.request.get("/api/receipts")).json();
  test.skip(!providers.providers.some((p: { model: string }) => p.model === "receipt-test-fixture"), "Synthetic local provider required.");
  await command(page, "data.clear", { confirmation: "DELETE" });
  await page.reload();
  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "支出", exact: true }).click();
  const panel = page.locator(".lp-receipts");
  await panel.getByLabel("レシート画像を選ぶ", { exact: true }).setInputFiles({ name: "synthetic.png", mimeType: "image/png", buffer: image });
  await expect(panel.getByRole("heading", { name: "読取り内容を確認", exact: true })).toBeVisible();
  return panel;
}

test("analysis keeps local typing, reports progress and can be cancelled without refunding an attempt", async ({ page }) => {
  const panel = await openReceipt(page);
  // Hold delivery so even a fast fixture leaves time to type; the underlying service still runs normally.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/receipts/analyze", async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }); });
  await panel.getByRole("button", { name: "読み取って自動分類", exact: true }).click();
  await expect(panel.getByRole("button", { name: "解析を中止", exact: true })).toBeVisible();
  await panel.getByLabel("レシートの店名", { exact: true }).fill("手入力を保持する店");
  release();
  await expect(panel.getByText("新しい読取り結果があります。", { exact: false })).toBeVisible();
  await expect(panel.getByLabel("レシートの店名", { exact: true })).toHaveValue("手入力を保持する店");
  await page.unroute("**/api/receipts/analyze");
  page.once("dialog", dialog => dialog.accept());
  await panel.getByRole("button", { name: "読取り結果を使う", exact: true }).click();
  await expect(panel.getByLabel("レシートの店名", { exact: true })).toHaveValue("合成テスト商店");
  await panel.getByRole("button", { name: "もう一度読み取る", exact: true }).click();
  await expect(panel.getByRole("status").filter({ hasText: "生成中" })).toBeVisible();
  await panel.getByRole("button", { name: "解析を中止", exact: true }).click();
  await expect(panel.getByRole("status").filter({ hasText: "解析を中止しました" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "解析を中止", exact: true })).not.toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "今回の試行は回数に含まれます" })).toBeVisible();
  const receipt = (await state(page)).receipts[0];
  expect(receipt.attempts).toBe(2); expect(receipt.job).toBeNull(); expect(receipt.status).toBe("draft");
  const anonymous = await page.context().browser()!.newContext();
  const origin = new URL(page.url()).origin;
  expect((await anonymous.request.get(`${origin}/api/receipts/${receipt.id}/progress`)).status()).toBe(401);
  expect((await anonymous.request.post(`${origin}/api/receipts/cancel`, { headers: { Origin: origin }, data: { id: receipt.id, receipt_version: receipt.version, job_id: crypto.randomUUID() } })).status()).toBe(401);
  await anonymous.close();
  expect((await page.request.post("/api/receipts/cancel", { headers: { Origin: "https://invalid.example" }, data: {} })).status()).toBe(403);
});

test("reviewed inventory candidates learn mappings and partial tax stays unclassified", async ({ page }) => {
  const panel = await openReceipt(page);
  const product = await command(page, "product.save", { name: "卵", unit: "パック", quantity: 0, threshold: 0, expiry: null });
  await panel.getByRole("button", { name: "レシートの最新の状態を取得", exact: true }).click();
  await panel.getByRole("button", { name: "読み取って自動分類", exact: true }).click();
  await expect(panel.getByRole("spinbutton", { name: /卵の購入数量$/ })).toHaveValue("1");
  await expect(panel.getByLabel("登録するカテゴリ集計")).toContainText("24円");
  expect((await state(page)).lifestyle.products[0].quantity).toBe(0);
  await panel.getByRole("spinbutton", { name: /卵の購入数量$/ }).press("Enter");
  expect((await state(page)).lifestyle.expenses).toHaveLength(0);
  await panel.getByRole("button", { name: /卵 この行を確認$/ }).click();
  await panel.getByRole("button", { name: "確認済み1行をまとめて選択", exact: true }).click();
  await panel.getByRole("button", { name: "確認してまとめて登録", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "登録したレシート", exact: true })).toBeVisible();
  const after = await state(page);
  expect(after.lifestyle.products.find((p: { id: string }) => p.id === product.id).quantity).toBe(1);
  expect(after.receipt_mappings).toHaveLength(1);
  expect(after.lifestyle.expenses.reduce((sum: number, e: { amount: number }) => sum + e.amount, 0)).toBe(324);
  expect(after.lifestyle.expenses.find((e: { shopping_id: string | null }) => e.shopping_id)?.amount).toBe(100);
  await panel.getByRole("button", { name: "レシートを閉じる", exact: true }).click();
  await panel.getByText("保存した商品名の対応（1件）", { exact: true }).click();
  const factor = panel.getByRole("spinbutton", { name: /卵 換算倍率$/ });
  await factor.fill("2"); await factor.press("Enter");
  expect((await state(page)).receipt_mappings[0].factor).toBe(1);
  expect((await state(page)).lifestyle.expenses).toHaveLength(after.lifestyle.expenses.length);
  page.once("dialog", dialog => dialog.dismiss());
  await panel.getByRole("button", { name: /卵 対応を削除$/ }).click();
  expect((await state(page)).receipt_mappings).toHaveLength(1);
});

test("discount ownership is explicit and server registration errors appear beside submit", async ({ page }) => {
  const panel = await openReceipt(page);
  const receipt = (await state(page)).receipts[0];
  const draft = { date: "2026-10-01", store: "値引テスト商店", total: 90, adjustment: 0, warnings: [], items: [
    { name: "卵", raw_name: "卵", amount: 100, category: "groceries", quantity: 1, unit: "パック", uncertain: false },
    { name: "商品値引", raw_name: "商品値引", amount: -10, category: "other", quantity: null, unit: "", uncertain: true },
  ] };
  await command(page, "receipt.edit", { id: receipt.id, receipt_version: receipt.version, draft });
  await panel.getByRole("button", { name: "レシートの最新の状態を取得", exact: true }).click();
  await panel.getByRole("combobox", { name: "品目2の値引き対象", exact: true }).selectOption("0");
  await expect(panel.getByLabel("品目1の金額（円）", { exact: true })).toHaveValue("90");
  // Another inventory change invalidates this form's snapshot; server returns the actual conflict.
  await command(page, "product.save", { name: "別の合成商品", unit: "個", quantity: 0, threshold: 0, expiry: null });
  await panel.getByRole("button", { name: "確認してまとめて登録", exact: true }).click();
  await expect(panel.getByText(/ページ上部の共通表示枠から/)).toBeVisible();
  await expect(panel.getByLabel("品目1の金額（円）", { exact: true })).toHaveValue("90");
});
