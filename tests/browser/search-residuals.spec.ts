import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { logIn } from "./login";

test("search opens a cooking entry from stock history and navigates a procedure to its source page", async ({ page }) => {
  test.setTimeout(180000); page.setDefaultTimeout(15000);
  await logIn(page);
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const send = async (kind: string, payload: object) => {
    const response = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind, payload, operation_key: randomUUID(), ...(kind === "procedure.add" ? {} : { expected_version: (await snapshot()).state.revision }) } });
    expect(response.ok(), await response.text()).toBeTruthy(); return response.json();
  };
  const day = (await snapshot()).today.date, unique = randomUUID(), ingredientName = `合成検索材料 ${unique}`, cookingName = `合成検索調理 ${unique}`, procedureName = `合成検索手続き ${unique}`;
  const ingredient = await send("product.save", { name: ingredientName, unit: "個", quantity: 5, expiry: null, threshold: 0 });
  await send("cooking.save", { date: day, title: cookingName, quantity: 2, consumption: [{ product_id: ingredient.id, quantity: 1 }], output: { name: `合成料理 ${unique}`, unit: "食", expiry: null } });
  await send("procedure.add", { title: procedureName, state: "preparing", task_ids: [], deadline: { kind: "unknown" }, deadline_timezone: "Asia/Tokyo", deadline_evidence: null, evidence_confirmed_on: null, guidance_source: "合成案内", required_documents: "書類", next_action: "確認", counterpart_status: "unknown" });
  await page.reload();
  const nav = page.getByRole("navigation", { name: "メインメニュー", exact: true });
  await nav.getByRole("button", { name: "横断検索", exact: true }).click();
  await page.getByLabel("横断検索のキーワード", { exact: true }).fill(ingredientName);
  const product = page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: ingredientName, exact: true }) });
  await product.getByRole("button", { name: "詳細・関連記録", exact: true }).click();
  const detail = page.getByRole("region", { name: "横断検索の詳細", exact: true });
  await detail.getByRole("button", { name: "入出庫に関連する調理を開く", exact: true }).click();
  await expect(detail.getByRole("heading", { name: cookingName, exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "元の領域で確認・訂正", exact: true }).click();
  await expect(page.getByRole("heading", { name: "在庫と補充", exact: true })).toBeVisible();
  await nav.getByRole("button", { name: "横断検索", exact: true }).click();
  await page.getByLabel("横断検索のキーワード", { exact: true }).fill(procedureName);
  const procedure = page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: procedureName, exact: true }) });
  await procedure.getByRole("button", { name: "詳細・関連記録", exact: true }).click();
  await expect(detail).toContainText("準備中");
  await detail.getByRole("button", { name: "元の領域で確認・訂正", exact: true }).click();
  await expect(page.getByRole("heading", { name: "手続きの準備・提出・確認", exact: true })).toBeVisible();
});
