import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// #231 B06: the Dialog and Tabs primitives in a real browser, on the screens that use them: 「＋」 (記録を追加) is a Dialog
// and タスク・習慣 (/manage/tasks) switches its two panels with Tabs. tests/lp2/primitives.test.ts checks their markup.
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const plus = (page: Page) => page.getByRole("button", { name: "記録を追加" }).filter({ visible: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "記録を追加" });
const focusInDialog = (page: Page) => page.evaluate(() => !!document.activeElement?.closest("dialog[open]"));

test("Dialog: showModal makes the page inert, Esc and 閉じる close it and focus returns to the opener", async ({ page }) => {
  await apiLogin(page, origin());
  await page.goto("/home");
  await expect(page.locator("#lp2-main h1").first()).toBeVisible();
  const opener = plus(page);
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  // A modal in the top layer: the rest of the page is inert and focus is inside.
  expect(await dialog(page).evaluate(element => element.matches(":modal"))).toBe(true);
  expect(await focusInDialog(page)).toBe(true);
  expect(await page.locator("#lp2-main").evaluate(element => { const box = element.getBoundingClientRect(); const hit = document.elementFromPoint(box.left + 5, box.top + 5); return !hit || !element.contains(hit) || !!hit.closest("dialog"); })).toBe(true);
  for (let presses = 0; presses < 10; presses++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement?.closest("dialog[open]"))).toBe(true);
  }
  // Esc (a close request through onCancel) closes it and gives focus back.
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();
  // 閉じる goes the same way (requestClose fires cancel first).
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("Dialog: a close refused by onCancel keeps it open with its content", async ({ page }) => {
  await apiLogin(page, origin());
  await page.goto("/home");
  await expect(page.locator("#lp2-main h1").first()).toBeVisible();
  await plus(page).click();
  const fold = dialog(page).getByTestId("quick-food");
  await fold.locator("summary").click();
  const name = fold.getByLabel("外食・惣菜の名前", { exact: true });
  await name.fill("送信中の確認");
  // Hold the Command unsettled: while it is, 「＋」 refuses Esc and keeps the typed name.
  let release: () => void = () => {}, reached: () => void = () => {};
  const held = new Promise<void>(resolve => { reached = resolve; });
  await page.route(url => url.pathname === "/api/lp2/commands", async route => { reached(); await new Promise<void>(resolve => { release = resolve; }); await route.abort("failed"); }, { times: 1 });
  await fold.getByRole("button", { name: "名前だけで記録", exact: true }).click();
  // Esc only once the Command is in flight: before that (the preview is still loading) nothing is held and 「＋」 may close.
  await held;
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  await expect(name).toHaveValue("送信中の確認");
  release();
});

test("Tabs: arrows, Home and End move and select with one Tab stop, and both panels keep their input", async ({ page }) => {
  await apiLogin(page, origin());
  await page.goto(`/manage/tasks?tz=${encodeURIComponent("Asia/Tokyo")}`);
  const tasks = page.getByRole("tab", { name: "タスク", exact: true }), routines = page.getByRole("tab", { name: "繰返し", exact: true });
  await expect(page.getByRole("tablist", { name: "表示するもの" })).toBeVisible();
  // Roving tabIndex: only the selected tab is in the Tab order.
  await expect(tasks).toHaveAttribute("tabindex", "0");
  await expect(routines).toHaveAttribute("tabindex", "-1");
  await tasks.focus();
  await page.keyboard.press("ArrowRight");
  await expect(routines).toBeFocused();
  await expect(routines).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "繰返し", exact: true })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "タスク", exact: true })).toBeHidden();
  // Wrapping, Home and End.
  await page.keyboard.press("ArrowRight");
  await expect(tasks).toBeFocused();
  await page.keyboard.press("End");
  await expect(routines).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tasks).toBeFocused();
  await expect(tasks).toHaveAttribute("aria-selected", "true");
  await expect(routines).toHaveAttribute("tabindex", "-1");
  // Both panels stay mounted: typed input survives a switch.
  const title = page.getByRole("tabpanel", { name: "タスク", exact: true }).getByLabel("タスク名");
  await title.fill("切り替えても残る");
  await routines.click();
  await tasks.click();
  await expect(title).toHaveValue("切り替えても残る");
});
