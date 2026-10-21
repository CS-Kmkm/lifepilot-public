import { expect, test, type Page } from "@playwright/test";

const today = "2026-10-21";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const result = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { ...payload, operation_key: crypto.randomUUID() } } });
  expect(result.status(), await result.text()).toBe(200); return result.json();
}
for (const role of ["ingredients", "outputs", "items"] as const) for (const correction of [false, true]) {
  test(`${role} selection retains its unit when another tab changes Product before ${correction ? "correction" : "creation"} preview`, async ({ page }) => {
    test.setTimeout(120000);
    const loggedIn = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } });
    expect(loggedIn.status()).toBe(200);
    const title = `Food-unit-${crypto.randomUUID().slice(0, 8)}`;
    const chosen = await command<{ product_id: string }>(page, "product.create", { name: title, unit: "kg", product_kind: role === "outputs" ? "prepared" : "material", domains: ["food"] });
    let entryId: string | undefined;
    if (correction) {
      const initial = { kind: role === "items" ? "intake" : "recipe", title, occurred_on: today, ...(role === "items" ? { items: [{ kind: "external", description: "元の内容", quantity: null, unit: null }] } : {}) };
      const read = await page.request.post("/api/lp2/food-preview", { headers: { origin: origin() }, data: initial });
      expect(read.status()).toBe(200);
      entryId = (await command<{ entry_id: string }>(page, "food.record", { ...initial, expected_revisions: (await read.json()).refs })).entry_id;
    }
    await page.goto(`/domains/food${entryId ? `?entry=${entryId}` : ""}`);
    await page.getByRole("button", { name: correction ? "訂正" : role === "items" ? "摂取を記録" : "レシピを記録", exact: true }).click();
    const editor = page.getByRole("region", { name: "食事を入力", exact: true });
    await editor.getByLabel("食事・料理の名前", { exact: true }).fill(title);
    await editor.getByRole("button", { name: role === "items" ? "在庫から食べたものを追加" : role === "outputs" ? "出来上がり品を追加" : "材料を追加", exact: true }).click();
    const row = editor.getByRole("group", { name: role === "items" ? "摂取 2 · 在庫から" : role === "outputs" ? "出来上がり品 1" : "材料 1", exact: true });
    // A new intake has no external row; a corrected one deliberately retains that original row.
    const selectedRow = role === "items" && !correction ? editor.getByRole("group", { name: "摂取 1 · 在庫から", exact: true }) : row;
    const picker = selectedRow.getByLabel("品目", { exact: true });
    await expect.poll(async () => {
      if (await picker.locator(`option[value="${chosen.product_id}"]`).count()) return true;
      const more = editor.getByRole("button", { name: "品目の続きを読み込む", exact: true });
      if (await more.isVisible() && await more.isEnabled()) await more.click();
      return false;
    }, { timeout: 30000 }).toBe(true);
    await picker.selectOption(chosen.product_id);
    await selectedRow.getByLabel("数量（不明なら空欄）", { exact: true }).fill("1");
    await expect(selectedRow.getByTestId("food-product-basis")).toContainText("入力の単位：kg");

    const other = await page.context().newPage();
    await other.goto(`/manage/products?id=${chosen.product_id}`);
    await other.getByLabel("単位（履歴がある場合は変更できません）", { exact: true }).fill("g");
    await other.getByRole("button", { name: "品目と在庫への影響を確認", exact: true }).click();
    const corrected = other.waitForResponse(response => response.url().endsWith("/api/lp2/commands") && response.request().method() === "POST");
    await other.getByRole("button", { name: "この影響を確認して保存", exact: true }).click();
    expect((await corrected).status()).toBe(200);
    const freshProduct = await other.request.get(`/api/lp2/products?id=${chosen.product_id}`);
    expect(freshProduct.status()).toBe(200); expect(await freshProduct.json()).toMatchObject({ unit: "g", ref: { revision: 2 } });
    await other.close();

    const refused = page.waitForResponse(response => response.url().endsWith("/api/lp2/food-preview") && response.request().method() === "POST");
    await editor.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
    expect((await refused).status()).toBe(409);
    await expect(editor.getByRole("alert")).toContainText("更新されています");
    await expect(selectedRow.getByLabel("数量（不明なら空欄）", { exact: true })).toHaveValue("1");
    await expect(selectedRow.getByTestId("food-product-basis")).toContainText("入力の単位：kg");
    await selectedRow.getByRole("button", { name: "入力を残して、最新の品目と比べる", exact: true }).click();
    const comparison = selectedRow.getByRole("region", { name: "最新の品目との違い", exact: true });
    await expect(comparison).toContainText("kg"); await expect(comparison).toContainText("g、版 2");
    await comparison.getByRole("button", { name: "数量を変えず、最新の単位「g」で続ける", exact: true }).click();
    await expect(selectedRow.getByLabel("数量（不明なら空欄）", { exact: true })).toHaveValue("1");
    await editor.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
    const saveResponse = page.waitForResponse(response => response.url().endsWith("/api/lp2/commands") && response.request().method() === "POST");
    await editor.getByRole("button", { name: "確認した内容で保存", exact: true }).click();
    await expect(editor.getByText("食事を保存しました。", { exact: false })).toBeVisible();
    const savedId = (await (await saveResponse).json()).entry_id;
    const detail = await page.request.get(`/api/lp2/food?id=${savedId}`); expect(detail.status()).toBe(200);
    const saved = await detail.json() as { parts: { product_id: string | null; quantity: string | null; unit: string | null }[] };
    expect(saved.parts.find(part => part.product_id === chosen.product_id)).toMatchObject({ quantity: "1", unit: "g" });
  });
}
