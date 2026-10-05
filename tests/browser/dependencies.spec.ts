import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("synthetic prerequisites and manual procedure confirmation", async ({ page }) => {
  const faults: string[] = []; page.on("pageerror", error => faults.push(error.message));
  await page.goto("/"); await page.getByLabel("パスワード", { exact: true }).fill("lifepilot-local");
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByRole("heading", { name: "今日を、心地よく。" })).toBeVisible();
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const command = async (kind: string, payload: object, expected_version?: number) => {
    const response = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) } });
    expect(response.ok(), await response.text()).toBeTruthy(); return response.json();
  };
  const suffix = randomUUID().slice(0, 8), prerequisite = `合成の書類準備 ${suffix}`, submit = `合成の提出 ${suffix}`, name = `合成の行政手続き ${suffix}`;
  const date = (await snapshot()).today.date;
  const a = await command("task.add", { title: prerequisite, intended_on: date });
  const b = await command("task.add", { title: submit, intended_on: date });
  await page.reload();
  const nav = page.getByRole("navigation", { name: "メインメニュー", exact: true });
  await nav.getByRole("button", { name: "タスク", exact: true }).click();
  const editor = page.locator("details.lp-planning-details").filter({ has: page.locator("summary").filter({ hasText: submit }) });
  await editor.locator("summary").click(); await editor.getByRole("checkbox", { name: `${prerequisite}（未完了）`, exact: true }).check();
  await editor.getByRole("button", { name: "前提を保存", exact: true }).click();
  const row = page.locator(".lp-task").filter({ hasText: submit });
  await expect(row.getByRole("button", { name: `「${submit}」を完了にする`, exact: true })).toBeDisabled();
  await expect(row).toContainText(`前提待ち: ${prerequisite}`);
  await nav.getByRole("button", { name: "手続き", exact: true }).click();
  await page.getByRole("button", { name: "手続きを追加", exact: true }).click();
  await page.getByLabel("手続き名", { exact: true }).fill(name);
  await page.getByRole("combobox", { name: "手続きの期限", exact: true }).selectOption("date");
  await page.getByLabel("手続きの期限日", { exact: true }).fill("2026-12-31");
  await page.getByRole("textbox", { name: "期限の根拠", exact: true }).fill("合成の案内を本人確認");
  await page.getByLabel("根拠を確認した日", { exact: true }).fill(date);
  await page.getByLabel("案内元", { exact: true }).fill("合成の窓口案内");
  await page.getByRole("textbox", { name: "次の行動（差戻し時は必須）", exact: true }).fill("書類を準備");
  await page.getByRole("checkbox", { name: `${submit}（未完了）`, exact: true }).check();
  await page.getByRole("button", { name: "手続きを保存", exact: true }).click();
  const procedure = page.locator(".lp-life-row").filter({ hasText: name });
  await expect(procedure).toContainText("準備 · 相手先: 不明・未確認");
  await nav.getByRole("button", { name: "タスク", exact: true }).click();
  await page.getByRole("button", { name: `「${prerequisite}」を完了にする`, exact: true }).click();
  await expect(row.getByRole("button", { name: `「${submit}」を完了にする`, exact: true })).toBeEnabled();
  await row.getByRole("button", { name: `「${submit}」を完了にする`, exact: true }).click();
  await nav.getByRole("button", { name: "手続き", exact: true }).click();
  await expect(procedure).toContainText("準備 · 相手先: 不明・未確認");
  for (const state of ["submitted", "waiting", "returned", "confirmed"]) {
    await procedure.getByRole("button", { name: "手続きを編集・状態を確認", exact: true }).click();
    await page.getByRole("combobox", { name: "手続きの状態", exact: true }).selectOption(state);
    if (state === "returned") {
      await page.getByRole("textbox", { name: "次の行動（差戻し時は必須）", exact: true }).fill("");
      await expect(page.getByRole("button", { name: "手続きを保存", exact: true })).toBeDisabled();
      await page.getByRole("textbox", { name: "次の行動（差戻し時は必須）", exact: true }).fill("差戻し書類を訂正して再提出");
    }
    if (state === "confirmed") await page.getByRole("combobox", { name: "相手先の確認状況", exact: true }).selectOption("confirmed");
    await page.getByRole("button", { name: "手続きを保存", exact: true }).click();
    await expect(procedure.getByRole("button", { name: "手続きを編集・状態を確認", exact: true })).toBeVisible();
  }
  await expect(procedure).toContainText("確認済み · 相手先: 結果を本人確認");
  await procedure.locator("summary").filter({ hasText: "本人確認の履歴" }).click();
  await expect(procedure).toContainText("差戻し書類を訂正して再提出");
  await page.screenshot({ path: test.info().outputPath("procedures-desktop.png"), fullPage: true });
  await nav.getByRole("button", { name: "タスク", exact: true }).click();
  await page.getByRole("combobox", { name: "タスクの状態", exact: true }).selectOption("completed");
  await page.locator(".lp-life-row").filter({ hasText: prerequisite }).getByRole("button", { name: "未完了に戻す", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(submit);
  await page.getByRole("button", { name: "確認して未完了に戻す", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const result = await snapshot();
  expect(result.state.tasks.find((task: { id: string }) => task.id === b.id).state).toBe("completed");
  expect(result.state.tasks.find((task: { id: string }) => task.id === a.id).state).toBe("unscheduled");
  expect(result.state.procedures.find((item: { title: string }) => item.title === name).state).toBe("confirmed");
  await nav.getByRole("button", { name: "手続き", exact: true }).click();
  await expect(procedure).toContainText(`関連タスクの前提待ち: ${submit}: ${prerequisite}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath("procedures-mobile.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  expect(faults).toEqual([]);
});
