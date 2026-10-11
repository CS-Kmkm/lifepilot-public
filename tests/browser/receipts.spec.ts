import { test, expect } from "@playwright/test";
import { logIn } from "./login";

// Run on a dedicated data directory with tests/fixtures/receipt-local.mjs, never real records.
test("receipt upload, automatic categories, correction, atomic save and duplicate recovery on mobile", async ({ page }) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  await logIn(page);
  const providers = await page.request.get("/api/receipts");
  const available = (await providers.json()).providers.find((p: { id: string }) => p.id === "local");
  test.skip(available?.model !== "receipt-test-fixture", "The synthetic local provider must be configured explicitly.");
  const initial = await (await page.request.get("/api/state")).json();
  const cleared = await page.request.post("/api/commands", { data: { kind: "data.clear", payload: { confirmation: "DELETE" }, operation_key: crypto.randomUUID(), expected_version: initial.state.revision }, headers: { Origin: new URL(page.url()).origin } });
  expect(cleared.ok()).toBe(true);
  await page.reload();
  await page.setViewportSize({ width: 375, height: 812 });
  const navigation = page.getByRole("navigation", { name: "モバイルメニュー" });
  await navigation.getByRole("button", { name: "支出", exact: true }).click();
  let imageRequests = 0;
  page.on("request", request => { if (/\/api\/receipts\/[^/]+\/image/.test(request.url())) imageRequests++; });
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "レシートから記録", exact: true }) });
  // Render a synthetic merchant receipt; screenshot creates the upload fixture.
  const fixture = await page.context().newPage();
  await fixture.setContent('<main style="font:24px sans-serif;padding:24px;background:white;width:330px;color:black"><h2>合成テスト商店</h2><p>2026年10月1日</p><p>卵　100円</p><p>石けん　200円</p><p>税　24円</p><h3>合計　324円</h3><small>試験用・実在の取引ではありません</small></main>');
  const image = await fixture.locator("main").screenshot({ path: ".ai/test-results/receipt-fixture.png" }); await fixture.close();
  await panel.getByLabel("レシート画像を選ぶ", { exact: true }).setInputFiles({ name: "synthetic-receipt.png", mimeType: "image/png", buffer: image });
  await expect(panel.getByRole("heading", { name: "読取り内容を確認" })).toBeVisible();
  await panel.getByRole("button", { name: "読み取って自動分類" }).click();
  await expect(panel.getByLabel("レシートの総額（円）", { exact: true })).toHaveValue("324");
  await expect(panel.getByLabel("登録するカテゴリ集計")).toContainText("自炊食材");
  await expect(panel.getByLabel("登録するカテゴリ集計")).toContainText("100円");
  await expect(panel.getByLabel("登録するカテゴリ集計")).toContainText("24円");
  // Every row's category stays visible for review even when the totals reconcile and the model reports no doubt.
  await expect(panel.getByLabel("品目と分類の一覧").getByRole("listitem")).toHaveCount(2);
  await expect(panel.getByRole("combobox", { name: "品目1のカテゴリ", exact: true })).toBeVisible();
  // A choice outside the draft (here the details setting) is unsaved work: uploading another image asks first.
  let prompt = "";
  page.once("dialog", dialog => { prompt = dialog.message(); void dialog.dismiss(); });
  await panel.getByLabel("明細からカテゴリ別に集計する", { exact: true }).uncheck();
  await panel.getByLabel("レシート画像を選ぶ", { exact: true }).setInputFiles({ name: "other.png", mimeType: "image/png", buffer: image });
  await expect.poll(() => prompt).toContain("未保存");
  await expect(panel.getByRole("heading", { name: "読取り内容を確認" })).toBeVisible();
  await panel.getByLabel("明細からカテゴリ別に集計する", { exact: true }).check();
  await panel.getByLabel("レシートの総額（円）", { exact: true }).fill("300");
  await panel.getByLabel("明細の外にある税・値引きの合計（円）", { exact: true }).fill("");
  await panel.getByRole("button", { name: "明細に税・値引きが含まれることを確認（調整0円）", exact: true }).click();
  await expect(panel.getByLabel("登録するカテゴリ集計")).toContainText("100円");
  await panel.getByLabel("レシートの総額（円）", { exact: true }).fill("324");
  await panel.getByLabel("明細の外にある税・値引きの合計（円）", { exact: true }).fill("24");
  await panel.getByRole("button", { name: "品目を追加", exact: true }).click();
  await panel.getByRole("button", { name: "下書きを保存", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("品目3の入力を確認");
  await panel.getByRole("button", { name: "品目3を外す", exact: true }).click();
  await panel.getByRole("combobox", { name: "品目2のカテゴリ", exact: true }).selectOption("household");
  await panel.getByRole("button", { name: "下書きを保存", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "下書きを保存しました" })).toBeVisible();
  const before = await (await page.request.get("/api/state")).json();
  expect(before.state.lifestyle.expenses).toHaveLength(0);
  await panel.getByRole("button", { name: "確認してまとめて登録", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "登録したレシート", exact: true })).toBeVisible();
  const after = await (await page.request.get("/api/state")).json();
  expect(after.state.lifestyle.expenses).toHaveLength(1); expect(after.state.lifestyle.expenses[0].amount).toBe(324);
  expect(after.state.receipts[0].original.base64).toBeUndefined();
  await panel.getByLabel("レシート画像を選ぶ", { exact: true }).setInputFiles({ name: "same.png", mimeType: "image/png", buffer: image });
  await expect(panel.getByRole("status").filter({ hasText: "同じ画像は保存済み" })).toBeVisible();
  expect((await (await page.request.get("/api/state")).json()).state.receipts).toHaveLength(1);
  // Closed details must not download the original; it loads only when the user opens it.
  expect(imageRequests).toBe(0);
  await panel.getByText("レシート画像を見る", { exact: true }).click();
  await expect(panel.getByRole("img")).toBeVisible();
  await expect.poll(() => panel.getByRole("img").evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: ".ai/test-results/receipt-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: ".ai/test-results/receipt-desktop.png", fullPage: true });
  const id = after.state.receipts[0].id;
  const original = await page.request.get(`/api/receipts/${id}/image`); expect(original.ok()).toBe(true); expect(original.headers()["cache-control"]).toContain("no-store");
  const anonymous = await page.context().browser()!.newContext();
  expect((await anonymous.request.get(`${new URL(page.url()).origin}/api/receipts/${id}/image`)).status()).toBe(401); await anonymous.close();
});

test("photos over the 3 MiB pilot limit are downscaled on the device instead of rejected", async ({ page }) => {
  test.setTimeout(120000);
  await logIn(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("navigation", { name: "モバイルメニュー" }).getByRole("button", { name: "支出", exact: true }).click();
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "レシートから記録", exact: true }) });
  // Random pixels keep the PNG incompressible, like a large camera photo.
  const png = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 1100; canvas.height = 1100;
    const context = canvas.getContext("2d")!, pixels = context.createImageData(1100, 1100);
    for (let i = 0; i < pixels.data.length; i += 4) { pixels.data[i] = Math.random() * 255; pixels.data[i + 1] = Math.random() * 255; pixels.data[i + 2] = Math.random() * 255; pixels.data[i + 3] = 255; }
    context.putImageData(pixels, 0, 0);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), "image/png"));
    return [...new Uint8Array(await blob.arrayBuffer())];
  });
  expect(png.length).toBeGreaterThan(3 * 1024 * 1024);
  await panel.getByLabel("レシート画像を選ぶ", { exact: true }).setInputFiles({ name: "large-photo.png", mimeType: "image/png", buffer: Buffer.from(png) });
  await expect(page.getByRole("status").filter({ hasText: "縮小" })).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const saved = state.state.receipts.find((r: { original: { name: string } }) => r.original.name === "large-photo.png");
  expect(saved.original.mime).toBe("image/jpeg"); expect(saved.original.size).toBeLessThanOrEqual(3 * 1024 * 1024);
});
