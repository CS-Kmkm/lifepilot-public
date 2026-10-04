import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("synthetic core workflow, append-only credential, replay, trash and mobile pages", async ({ page, request }) => {
  const faults: string[] = [];
  page.on("pageerror", error => faults.push(error.message));
  expect((await request.get("/api/state")).status()).toBe(401);
  expect((await request.post("/api/auth/login", { data: { password: "lifepilot-local" } })).status()).toBe(403);
  await page.goto("/");
  await page.getByLabel("パスワード", { exact: true }).fill("lifepilot-local");
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByRole("heading", { name: "今日を、心地よく。" })).toBeVisible();
  const cmd = async (kind: string, payload: object, expected_version?: number, key = randomUUID()) => {
    const response = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind, payload, operation_key: key, ...(expected_version === undefined ? {} : { expected_version }) } });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const memo = `合成テスト：書類を提出する ${randomUUID()}`;
  const title = `合成テスト：提出 ${randomUUID().slice(0, 8)}`;
  await page.getByLabel("すぐメモ（分類不要）").fill(memo);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByLabel("すぐメモ（分類不要）")).toHaveValue("");
  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "Inbox" }).click();
  await page.locator(".lp-memo").filter({ hasText: memo }).getByRole("button", { name: "タスクにする", exact: true }).click();
  await page.getByRole("dialog").getByLabel(/^タスク名/).fill(title);
  await page.getByRole("button", { name: "確認してタスクにする" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "今日", exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await page.getByRole("button", { name: `「${title}」を完了にする`, exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toHaveCount(0);
  expect((await snapshot()).state.tasks.find((task: {title: string}) => task.title === title).state).toBe("completed");
  const originalCompletion = (await snapshot()).state.tasks.find((task: {title: string}) => task.title === title).completed_at;
  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "タスク", exact: true }).click();
  await page.getByRole("combobox", { name: "タスクの状態", exact: true }).selectOption("completed");
  await page.locator(".lp-life-row").filter({ hasText: title }).getByRole("button", { name: "編集", exact: true }).click();
  await page.getByRole("dialog").getByLabel(/^タスク名/).fill(`${title} 訂正`);
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const corrected = (await snapshot()).state.tasks.find((task: {title: string}) => task.title === `${title} 訂正`);
  expect(corrected.completed_at).toBe(originalCompletion);
  expect(corrected.state).toBe("completed");

  // Commit at the server, then deliberately lose its response. The retry must reuse the original key.
  const lostText = `応答を失ったメモ ${randomUUID()}`;
  const keys: string[] = [];
  let first = true;
  await page.route("**/api/commands", async route => {
    const body = route.request().postDataJSON();
    if (body.kind !== "capture.add" || body.payload.raw_text !== lostText) return route.continue();
    keys.push(body.operation_key);
    if (first) { first = false; await route.fetch(); await route.abort("failed"); }
    else await route.continue();
  });
  await page.getByLabel("すぐメモ（分類不要）").fill(lostText);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("button", { name: "同じ操作を再確認", exact: true })).toBeVisible();
  await expect(page.getByLabel("すぐメモ（分類不要）")).toHaveValue(lostText);
  await page.getByRole("button", { name: "同じ操作を再確認", exact: true }).click();
  await expect(page.getByLabel("すぐメモ（分類不要）")).toHaveValue("");
  await page.unroute("**/api/commands");
  expect(keys).toHaveLength(2); expect(keys[1]).toBe(keys[0]);
  expect((await snapshot()).state.inbox.filter((item: {raw_text: string}) => item.raw_text === lostText)).toHaveLength(1);

  const key = randomUUID();
  const a = await cmd("capture.add", { raw_text: "再送のメモ" }, undefined, key);
  const b = await cmd("capture.add", { raw_text: "再送のメモ" }, undefined, key);
  expect(b.id).toBe(a.id);
  const conflict = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind: "capture.add", payload: { raw_text: "変更したメモ" }, operation_key: key } });
  expect(conflict.status()).toBe(409);
  const credential = await cmd("credential.create", { label: "合成テスト専用" });
  const captureKey = randomUUID();
  const external = await request.post("/api/capture", { headers: { Authorization: `Bearer ${credential.token}` }, data: { raw_text: "追加専用の入力", operation_key: captureKey } });
  expect(external.ok(), await external.text()).toBeTruthy();
  expect((await request.get("/api/state", { headers: { Authorization: `Bearer ${credential.token}` } })).status()).toBe(401);
  await cmd("credential.revoke", { id: credential.id }, (await snapshot()).state.revision);
  expect((await request.post("/api/capture", { headers: { Authorization: `Bearer ${credential.token}` }, data: { raw_text: "追加専用の入力", operation_key: captureKey } })).status()).toBe(401);
  const bundle = await (await page.request.get("/api/export")).json();
  expect(JSON.stringify(bundle)).not.toContain(credential.token);
  expect(JSON.stringify(bundle)).not.toContain("secret_hash");

  await cmd("inbox.delete", { id: a.id }, 1);
  await page.reload();
  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "設定", exact: true }).click();
  const trash = page.locator(".lp-trash article").filter({ hasText: "再送のメモ" });
  await expect(trash).toBeVisible();
  await trash.getByRole("button", { name: "復元", exact: true }).click();
  await expect(trash).toHaveCount(0);
  const recovered = (await snapshot()).state.inbox.find((item: { id: string }) => item.id === a.id);
  expect(recovered.deleted_at).toBeNull();
  await cmd("inbox.delete", { id: a.id }, recovered.version);
  await cmd("inbox.purge", { id: a.id }, recovered.version + 1);
  expect((await snapshot()).state.inbox.some((item: { id: string }) => item.id === a.id)).toBe(false);

  await page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name: "今日", exact: true }).click();
  await page.screenshot({ path: ".ai/test-results/desktop.png", fullPage: true });
  await page.setViewportSize({ width: 360, height: 780 });
  for (const name of ["今日", "タスク", "食事", "在庫・買い物", "支出"]) {
    await page.getByRole("navigation", { name: "モバイルメニュー" }).getByRole("button", { name, exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.getByRole("button", { name: "時間の使い方", exact: true }).filter({ visible: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("navigation", { name: "モバイルメニュー" }).getByRole("button", { name: "今日", exact: true }).click();
  await page.screenshot({ path: ".ai/test-results/mobile.png", fullPage: true });
  expect(faults).toEqual([]);
});
