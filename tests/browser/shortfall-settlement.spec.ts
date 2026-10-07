import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { logIn } from "./login";

test("partial plan settlement requires confirmation, preserves actuals and can be reopened on mobile", async ({ page }) => {
  test.setTimeout(180000); page.setDefaultTimeout(15000);
  await logIn(page);
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const send = async (kind: string, payload: object) => {
    const response = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind, payload, operation_key: randomUUID(), expected_version: (await snapshot()).state.revision } });
    expect(response.ok(), await response.text()).toBeTruthy(); return response.json();
  };
  const day = (await snapshot()).today.date, title = `合成不足精算 ${randomUUID()}`;
  const p = await send("payment.plan.save", { title, due_on: day, amount: 1000, kind: "expense", currency: "JPY", category: "other", store: "", source: "synthetic" });
  const actual = { title, date: day, amount: 980, kind: "expense", currency: "JPY", status: "paid", category: "other", store: "", source: "synthetic", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "other", amount: 980 }] };
  const a = await send("transaction.save", actual);
  await send("payment.match", { allocations: [{ plan_id: p.id, transaction_id: a.id, amount: 980 }] });
  const before = (await snapshot()).state.lifestyle;
  await page.reload();
  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "支出", exact: true }).click();
  const row = page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: title, exact: true }) }).filter({ hasText: "予定総額" });
  await row.getByRole("button", { name: "不足額を免除して精算", exact: true }).click();
  await page.getByLabel("手動精算の理由", { exact: true }).fill("合成の不足免除");
  expect((await snapshot()).state.lifestyle).toEqual(before);
  await page.getByLabel("不足額を免除して精算することを確認しました", { exact: true }).check();
  await page.getByRole("button", { name: "確認して手動精算", exact: true }).click();
  await expect(row).toContainText("手動精算済み"); await expect(row).toContainText("免除した不足額 20円");
  await expect(row.getByRole("button", { name: "支払予定を訂正", exact: true })).toBeDisabled();
  expect((await snapshot()).state.lifestyle.expenses).toEqual(before.expenses);
  await page.setViewportSize({ width: 360, height: 900 });
  await row.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await row.getByRole("button", { name: "支払予定を再開", exact: true }).click();
  await expect(row).toContainText("不足額の免除を解除して予定を再開します。");
  await row.getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row).toContainText("一部支払"); await expect(row).toContainText("未払残額 20円");
});
