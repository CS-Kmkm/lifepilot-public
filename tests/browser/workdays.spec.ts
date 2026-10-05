import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { localInstant } from "../../src/modules/rules/time";

test("optional workdays, explicitly confirmed lunch, impact preview, full dated override and mobile", async ({ page }) => {
  test.setTimeout(180000);
  const faults: string[] = [];
  page.on("pageerror", error => faults.push(error.message));
  await page.goto("/");
  await page.getByLabel("パスワード", { exact: true }).fill("lifepilot-local");
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByRole("heading", { name: "今日を、心地よく。" })).toBeVisible();
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const command = async (kind: string, payload: object, expected_version?: number) => {
    const response = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind, payload, operation_key: randomUUID(), ...(expected_version === undefined ? {} : { expected_version }) } });
    expect(response.ok(), await response.text()).toBeTruthy(); return response.json();
  };
  // This test runs only against the issue-local fresh synthetic database.
  await command("data.clear", { confirmation: "DELETE" }, (await snapshot()).state.revision);
  await page.reload();
  const current = await snapshot(), date: string = current.today.date;
  const day = ["日", "月", "火", "水", "木", "金", "土"][new Date(`${date}T00:00:00Z`).getUTCDay()];
  const nav = (name: string) => page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name, exact: true });
  const saveSettings = async () => {
    await page.getByRole("button", { name: "勤務設定の影響を確認", exact: true }).click();
    await page.getByRole("button", { name: "影響を確認して勤務設定を保存", exact: true }).click();
    await expect(page.getByRole("button", { name: "勤務設定の影響を確認", exact: true })).toBeVisible();
  };
  await nav("時間の使い方").click();
  await expect(page.getByRole("combobox", { name: `${day}曜日 勤務形態`, exact: true })).toHaveValue("unknown");
  await page.getByRole("combobox", { name: `${day}曜日 勤務形態`, exact: true }).selectOption("office");
  // Another setting on the same page advances the owner revision while the workday draft stays open.
  await page.getByRole("button", { name: "時間の設定を保存", exact: true }).click();
  await expect(page.locator(".lp-error")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: `${day}曜日 勤務形態`, exact: true })).toHaveValue("office");
  await saveSettings();
  // Saving unchanged values also refreshes the form revision and closes the review.
  await saveSettings();
  await nav("食事").click();
  const panel = page.locator("section.lp-panel").filter({ has: page.getByRole("heading", { name: "勤務・昼食からの7日分の候補", exact: true }) });
  await expect(panel.getByRole("button", { name: "この昼食候補を確認", exact: true })).toHaveCount(0);
  await nav("時間の使い方").click();
  await page.getByRole("combobox", { name: `${day}曜日 昼食の意向`, exact: true }).selectOption("packed");
  await page.getByRole("combobox", { name: `${day}曜日 昼食の調達方法`, exact: true }).selectOption("convenience");
  await saveSettings();
  await nav("食事").click();
  const lunchRow = panel.locator("article.lp-override").filter({ hasText: date });
  await expect(lunchRow).toContainText("弁当を用意");
  await lunchRow.getByRole("button", { name: "この昼食候補を確認", exact: true }).click();
  const title = `合成勤務弁当 ${randomUUID().slice(0, 8)}`;
  await lunchRow.getByLabel("候補の昼食名", { exact: true }).fill(title);
  await lunchRow.getByRole("button", { name: "確認して昼食予定を保存", exact: true }).click();
  await expect(lunchRow).toContainText(title);
  const mealBefore = (await snapshot()).state.lifestyle.meals[0];
  expect(mealBefore).toMatchObject({ source: "convenience", serving_context: "packed", status: "planned", date });
  const task = await command("task.add", { title: "合成勤務の準備", duration_minutes: 10, preparation_minutes: 0, workday_condition: { mode: "office", lunch: "packed", source: "convenience" } });
  await command("task.edit", { id: task.id, intended_on: date, planned_start: localInstant(date, "21:00", current.state.timezone).toISOString(), planned_end: localInstant(date, "21:10", current.state.timezone).toISOString() }, 1);
  const taskBefore = (await snapshot()).state.tasks[0];
  await page.reload(); await nav("時間の使い方").click();
  await page.getByRole("combobox", { name: `${day}曜日 勤務形態`, exact: true }).selectOption("home");
  await page.getByRole("combobox", { name: `${day}曜日 昼食の意向`, exact: true }).selectOption("home");
  await page.getByRole("combobox", { name: `${day}曜日 昼食の調達方法`, exact: true }).selectOption("home");
  await page.getByRole("button", { name: "勤務設定の影響を確認", exact: true }).click();
  const impact = page.getByRole("status").filter({ has: page.getByRole("heading", { name: "変更の影響と候補" }) });
  await expect(impact).toContainText(title); await expect(impact).toContainText("合成勤務の準備"); await expect(impact).toContainText("一致しません");
  await page.getByRole("button", { name: "影響を確認して勤務設定を保存", exact: true }).click();
  await expect(page.getByRole("button", { name: "勤務設定の影響を確認", exact: true })).toBeVisible();
  const updated = await snapshot(); expect(updated.state.tasks[0]).toEqual(taskBefore); expect(updated.state.lifestyle.meals[0]).toEqual(mealBefore);
  await page.getByText("勤務・昼食の日別例外", { exact: true }).click();
  await page.getByLabel("勤務例外の日付", { exact: true }).fill(date);
  await page.getByRole("button", { name: "勤務例外を追加", exact: true }).click();
  await expect(page.getByRole("combobox", { name: `${date} 勤務形態`, exact: true })).toHaveValue("unknown");
  await saveSettings();
  expect((await snapshot()).state.work_schedule.overrides[0]).toEqual({ date, context: { mode: "unknown", lunch: "unknown", source: "unknown" } });
  await page.setViewportSize({ width: 360, height: 780 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: ".ai/test-results/workday-settings-mobile.png", fullPage: true });
  expect(faults).toEqual([]);
});
