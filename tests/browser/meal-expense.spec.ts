import { test, expect } from "@playwright/test";
import { logIn } from "./login";
import { randomUUID } from "node:crypto";
import type { AppSnapshot } from "../../src/contracts/domain";

test("cancelled, partly matched and fully matched meal plans block confirmation on Today and Meals", async ({ page }) => {
  test.setTimeout(180000);
  await logIn(page);
  await expect(page.getByRole("heading", { name: "今日を、心地よく。" })).toBeVisible();
  const snapshot = async (): Promise<AppSnapshot> => (await page.request.get("/api/state")).json();
  const send = async (kind: string, payload: object) => page.request.post("/api/commands", {
    headers: { Origin: new URL(page.url()).origin },
    data: { kind, payload, operation_key: randomUUID(), expected_version: (await snapshot()).state.revision },
  });
  const save = async (kind: string, payload: object) => {
    const response = await send(kind, payload);
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  const nav = (name: string) => page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name, exact: true });
  const today = (await snapshot()).today.date;

  for (const scenario of ["cancelled", "partial", "settled"] as const) {
    await test.step(scenario, async () => {
      const title = `合成確定拒否 ${scenario} ${randomUUID().slice(0, 8)}`;
      const product = await save("product.save", { name: title, unit: "個", quantity: 3, expiry: null, threshold: 0 });
      const meal = await save("meal.save", {
        title, date: today, slot: "lunch", source: "restaurant", status: "planned", tags: [],
        nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" },
        consumption: [{ product_id: product.id, quantity: 1 }],
        expense: { mode: "save", title, date: today, amount: 1000, category: "dining", store: "合成店" },
      });
      const planId = (await snapshot()).state.lifestyle.meals.find(m => m.id === meal.id)!.payment_plan_id;
      expect(planId).toBeTruthy();
      const todayRow = page.locator(".lp-life-today .lp-life-row").filter({ has: page.getByRole("heading", { name: `昼食 · ${title}`, exact: true }) });
      const mealRow = page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: title, exact: true }) });

      // Establish that the meal's dates and ingredients allow confirmation.
      await page.reload();
      await expect(todayRow.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeEnabled();
      await nav("食事").click();
      await expect(mealRow.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeEnabled();

      if (scenario === "cancelled") {
        await save("payment.plan.cancel", { id: planId });
      } else {
        const actual = await save("transaction.save", {
          title, date: today, amount: 1000, kind: "expense", category: "dining", store: "合成店",
          status: "paid", currency: "JPY", source: "synthetic receipt", confirmation: "confirmed",
          account_id: null, destination_account_id: null, refund_of: null,
          allocations: [{ category: "dining", amount: 1000 }],
        });
        await save("payment.match", { allocations: [{ plan_id: planId, transaction_id: actual.id, amount: scenario === "partial" ? 400 : 1000 }] });
      }
      const before = (await snapshot()).state;
      const explanation = scenario === "cancelled" ? "は取り消されています。" : "には既に充当があります。";
      await page.reload();
      await expect(todayRow).toContainText(explanation);
      await expect(todayRow.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeDisabled();
      await nav("食事").click();
      await expect(mealRow).toContainText(explanation);
      await expect(mealRow.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeDisabled();

      // A stale client must not bypass the guard or consume stock/create actuals.
      const refused = await send("meal.confirm", { id: meal.id });
      expect(refused.status()).toBe(409);
      expect((await refused.json()).code).toBe("payment_dependency");
      expect((await snapshot()).state).toEqual(before);

      // Removing the payment blocker restores the normal confirmation path.
      if (scenario === "cancelled") await save("payment.plan.reopen", { id: planId });
      else {
        const match = before.lifestyle.payment_matches!.find(m => m.plan_id === planId)!;
        await save("payment.unmatch", { id: match.id });
      }
      await page.reload();
      await expect(todayRow.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeEnabled();
      await nav("食事").click();
      await expect(mealRow.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeEnabled();
    });
  }
});

test("one meal confirmation records an expense; correction, cancellation, deletion and late linking show their effects", async ({ page }) => {
  test.setTimeout(180000);
  const faults: string[] = [];
  page.on("pageerror", e => faults.push(e.message));
  await logIn(page);
  await expect(page.getByRole("heading", { name: "今日を、心地よく。" })).toBeVisible();
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const nav = (name: string) => page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name, exact: true });
  const title = `合成連携定食 ${randomUUID().slice(0, 8)}`;
  await nav("食事").click();
  await page.getByRole("button", { name: "食事を追加", exact: true }).click();
  await page.getByLabel("食事名", { exact: true }).fill(title);
  await page.getByRole("combobox", { name: "調達方法", exact: true }).selectOption("restaurant");
  await page.getByRole("combobox", { name: "食事に関連する支出", exact: true }).selectOption("save");
  await page.getByLabel("関連支出の金額（円）", { exact: true }).fill("820");
  await page.getByLabel("関連支出の店・支払先", { exact: true }).fill("合成食堂");
  await expect(page.getByText("食事と支払済み支出 820円をまとめて保存します。", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "食事を保存", exact: true }).click();
  const row = page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  await expect(row).toBeVisible();
  let state = (await snapshot()).state;
  const m = state.lifestyle.meals.find((v: { title: string }) => v.title === title);
  const e = state.lifestyle.expenses.find((v: { id: string }) => v.id === m.expense_id);
  expect(e).toMatchObject({ amount: 820, status: "paid", meal_id: m.id, store: "合成食堂" });
  const older = await (await page.request.get("/api/export")).json();
  await row.getByRole("button", { name: "食事を編集", exact: true }).click();
  await page.getByLabel("関連支出の金額（円）", { exact: true }).fill("900");
  await page.getByRole("button", { name: "食事を保存", exact: true }).click();
  await expect(row).toContainText("900円");
  state = (await snapshot()).state;
  expect(state.lifestyle.expenses.filter((v: { meal_id: string }) => v.meal_id === m.id)).toHaveLength(1);
  await row.getByRole("button", { name: "実績を取り消す", exact: true }).click();
  await expect(row).toContainText("実績集計から除きます");
  await row.getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row.getByRole("button", { name: "予定どおり食べた", exact: true })).toBeVisible();
  expect((await snapshot()).state.lifestyle.expenses.find((v: { id: string }) => v.id === e.id).status).toBe("cancelled");
  await row.getByRole("button", { name: "予定どおり食べた", exact: true }).click();
  await expect(row).toContainText("確認済み実績と同額の充当を新しく作ります");
  await row.getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row.getByRole("button", { name: "実績を取り消す", exact: true })).toBeVisible();
  const confirmed = (await snapshot()).state;
  const confirmedId = confirmed.lifestyle.meals.find((v: { id: string }) => v.id === m.id).expense_id;
  const matched = confirmed.lifestyle.payment_matches.find((v: { transaction_id: string }) => v.transaction_id === confirmedId);
  const unmatched = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind: "payment.unmatch", payload: { id: matched.id }, operation_key: randomUUID(), expected_version: confirmed.revision } });
  expect(unmatched.ok()).toBeTruthy(); await page.reload(); await nav("食事").click();
  await row.getByRole("button", { name: "食事を削除", exact: true }).click();
  await expect(row).toContainText("削除し、集計から除きます");
  await row.getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row).toHaveCount(0);
  const restored = await page.request.post("/api/restore", { headers: { Origin: new URL(page.url()).origin }, data: { bundle: older, operation_key: randomUUID(), expected_revision: (await snapshot()).state.revision } });
  expect(restored.ok(), await restored.text()).toBeTruthy();
  state = (await snapshot()).state;
  expect(state.lifestyle.meals.some((v: { id: string }) => v.id === m.id)).toBe(false);
  expect(state.lifestyle.expenses.find((v: { id: string }) => v.id === e.id).meal_id).toBeNull();
  expect(state.lifestyle.expenses.some((v: { id: string }) => v.id === confirmedId)).toBe(false);
  await page.reload();
  await nav("食事").click();
  const lateTitle = `${title} 金額不明`;
  await page.getByRole("button", { name: "食事を追加", exact: true }).click();
  await page.getByLabel("食事名", { exact: true }).fill(lateTitle);
  await page.getByRole("button", { name: "食事を保存", exact: true }).click();
  const lateRow = page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: lateTitle, exact: true }) });
  await expect(lateRow).toBeVisible();
  const paid = await page.request.post("/api/commands", { headers: { Origin: new URL(page.url()).origin }, data: { kind: "expense.save", payload: { title: lateTitle, date: (await snapshot()).today.date, amount: 750, store: "合成店", category: "convenience", status: "paid" }, operation_key: randomUUID(), expected_version: (await snapshot()).state.revision } });
  expect(paid.ok(), await paid.text()).toBeTruthy();
  const paidId = (await paid.json()).id;
  await page.reload(); await nav("食事").click();
  await lateRow.getByRole("button", { name: "食事を編集", exact: true }).click();
  await page.getByRole("combobox", { name: "食事に関連する支出", exact: true }).selectOption("link");
  await page.getByRole("combobox", { name: "リンクする既存支出", exact: true }).selectOption(paidId);
  await expect(page.getByText("新しい支出は作りません。", { exact: false })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 780 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: ".ai/test-results/meal-expense-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "食事を保存", exact: true }).click();
  await expect(lateRow).toContainText("既存支出にリンク");
  await lateRow.getByRole("button", { name: "食事を削除", exact: true }).click();
  await expect(lateRow).toContainText("支払状態・集計を保って残します");
  await lateRow.getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(lateRow).toHaveCount(0);
  expect((await snapshot()).state.lifestyle.expenses.filter((v: { id: string }) => v.id === paidId)).toHaveLength(1);
  expect(faults).toEqual([]);
});

test("related expense dates follow new meals until overridden and actionable due entries route to meals", async ({ page }) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(15000);
  const faults: string[] = [];
  page.on("pageerror", e => faults.push(e.message));
  await logIn(page);
  await expect(page.getByRole("heading", { name: "今日を、心地よく。" })).toBeVisible();
  const snapshot = async () => (await page.request.get("/api/state")).json();
  const initial = await snapshot(), today = initial.today.date;
  const shifted = (offset: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
  const lastMonth = new Date(`${today}T12:00:00Z`); lastMonth.setUTCDate(0);
  const priorLast = lastMonth.toISOString().slice(0, 10), priorFirst = `${priorLast.slice(0, 7)}-01`;
  const dueCount = initial.state.lifestyle.payment_plans.filter((p: { id: string; cancelled: boolean; due_on: string; amount: number }) => !p.cancelled && p.due_on <= today && p.amount > initial.state.lifestyle.payment_matches.filter((v: { plan_id: string }) => v.plan_id === p.id).reduce((s: number, v: { amount: number }) => s + v.amount, 0) && initial.state.lifestyle.meals.some((m: { payment_plan_id: string; date: string }) => m.payment_plan_id === p.id && m.date <= today)).length;
  const nav = (name: string) => page.getByRole("navigation", { name: "メインメニュー", exact: true }).getByRole("button", { name, exact: true });
  const row = (title: string) => page.locator("article.lp-life-row").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  const mealDate = page.getByLabel("食事の日付", { exact: true }), expenseDate = page.getByLabel("関連支出の日付", { exact: true });
  const save = () => page.getByRole("button", { name: "食事を保存", exact: true }).click();
  const pastTitle = `合成過去日付 ${randomUUID().slice(0, 8)}`;
  await nav("食事").click();
  await page.getByRole("button", { name: "食事を追加", exact: true }).click();
  await page.getByLabel("食事名", { exact: true }).fill(pastTitle);
  await mealDate.fill(priorLast);
  await page.getByRole("combobox", { name: "食事に関連する支出", exact: true }).selectOption("save");
  await page.getByLabel("関連支出の金額（円）", { exact: true }).fill("40");
  await expect(expenseDate).toHaveValue(priorLast);
  await save();
  await expect(page.getByRole("button", { name: "食事を保存", exact: true })).toHaveCount(0);
  await page.getByLabel("食事の表示月", { exact: true }).fill(priorLast.slice(0, 7));
  await row(pastTitle).getByRole("button", { name: "食事を編集", exact: true }).click();
  await mealDate.fill(priorFirst);
  await expect(expenseDate).toHaveValue(priorLast);
  await save();
  await expect(row(pastTitle)).toContainText(priorFirst);
  const pastState = (await snapshot()).state.lifestyle;
  const pastMeal = pastState.meals.find((m: { title: string }) => m.title === pastTitle);
  expect(pastState.expenses.find((e: { id: string }) => e.id === pastMeal.expense_id).date).toBe(priorLast);
  await row(pastTitle).getByRole("button", { name: "実績を取り消す", exact: true }).click();
  await row(pastTitle).getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row(pastTitle).getByRole("button", { name: "予定どおり食べた", exact: true })).toBeVisible();
  await nav("今日").click();
  await page.getByRole("button", { name: `${pastTitle} · ${priorFirst} の支払予定を確認`, exact: true }).click();
  await expect(page.getByLabel("食事の表示月", { exact: true })).toHaveValue(priorFirst.slice(0, 7));
  await row(pastTitle).getByRole("button", { name: "予定どおり食べた", exact: true }).click();
  await row(pastTitle).getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row(pastTitle).getByRole("button", { name: "実績を取り消す", exact: true })).toBeVisible();
  await nav("今日").click();
  await nav("食事").click();
  await expect(page.getByLabel("食事の表示月", { exact: true })).toHaveValue(today.slice(0, 7));
  const futureTitle = `合成予定日付 ${randomUUID().slice(0, 8)}`;
  await page.getByRole("button", { name: "食事を追加", exact: true }).click();
  await page.getByLabel("食事名", { exact: true }).fill(futureTitle);
  await page.getByRole("combobox", { name: "予定と実績", exact: true }).selectOption("planned");
  await mealDate.fill(shifted(1));
  await page.getByRole("combobox", { name: "食事に関連する支出", exact: true }).selectOption("save");
  await page.getByLabel("関連支出の金額（円）", { exact: true }).fill("50");
  await expect(expenseDate).toHaveValue(shifted(1));
  await expenseDate.fill(today);
  await mealDate.fill(shifted(2));
  await expect(expenseDate).toHaveValue(today);
  await save();
  await expect(page.getByRole("button", { name: "食事を保存", exact: true })).toHaveCount(0);
  const managedAlert = page.locator(".lp-life-alert").filter({ hasText: "食事に連動した" });
  await nav("今日").click();
  if (dueCount) await expect(managedAlert).toHaveText(`食事に連動した今日までの支払予定 ${dueCount}件`);
  else await expect(managedAlert).toHaveCount(0);
  await nav("食事").click();
  await page.getByLabel("食事の表示月", { exact: true }).fill(shifted(2).slice(0, 7));
  await row(futureTitle).getByRole("button", { name: "食事を編集", exact: true }).click();
  await mealDate.fill(today);
  await expect(expenseDate).toHaveValue(today);
  await save();
  await expect(page.getByRole("button", { name: "食事を保存", exact: true })).toHaveCount(0);
  await nav("今日").click();
  await expect(managedAlert).toHaveText(`食事に連動した今日までの支払予定 ${dueCount + 1}件`);
  await page.getByRole("button", { name: `${futureTitle} · ${today} の支払予定を確認`, exact: true }).click();
  await row(futureTitle).getByRole("button", { name: "予定どおり食べた", exact: true }).click();
  await row(futureTitle).getByRole("button", { name: "確認して実行", exact: true }).click();
  await expect(row(futureTitle).getByRole("button", { name: "実績を取り消す", exact: true })).toBeVisible();
  const finalLife = (await snapshot()).state.lifestyle;
  const confirmed = finalLife.meals.find((m: { title: string }) => m.title === futureTitle);
  expect(finalLife.expenses.find((e: { id: string }) => e.id === confirmed.expense_id)).toMatchObject({ date: today, status: "paid" });
  await nav("今日").click();
  if (dueCount) await expect(managedAlert).toHaveText(`食事に連動した今日までの支払予定 ${dueCount}件`);
  else await expect(managedAlert).toHaveCount(0);
  expect(faults).toEqual([]);
});
