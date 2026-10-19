import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Real public Commands and read APIs against the isolated synthetic LP2 database.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2150, 0, 1) + Math.floor(Math.random() * 8_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function login(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "shared household test login").toBe(200);
  session = await page.context().cookies();
}
async function read<T = Record<string, unknown>>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function command<T = Record<string, unknown>>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", {
    headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } },
  });
  const body = await response.json();
  expect(response.status(), `${kind}: ${JSON.stringify(body)}`).toBe(200);
  return body;
}
interface Ref { type: string; id: string; revision: number }
interface ChoreRead { chore: { id: string; name: string }; current_routine: { refs: Ref[] } | null; last_performed: { task_id: string } | null; products: unknown[] }
interface TaskRead { task: { state: string; title: string; completed_on: string | null; routine_id: string | null }; activities: { id: string }[]; refs: Ref[] }
interface ActivityRead { activity: { domains: string[]; time: { kind: string; duration_minutes?: number; minutes?: number } } }
interface SummaryRead { totals: { recorded_count: number; duration_only_minutes: number; interval_union_minutes: number; unknown_time_count: number } }
interface HistoryRead { items: { id: string; state: string; membership: string; status: string; activities: { id: string }[] }[] }
const detail = (page: Page, id: string, day: string) => read<ChoreRead>(page, `/api/lp2/household?id=${id}&as_of=${day}`);
const watchErrors = (page: Page) => { const errors: string[] = []; page.on("pageerror", error => errors.push(error.message)); return errors; };

test("keyboard registration and ad hoc performance remain canonical through task cancellation", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const day = dayAt(20);
  const resourcesUrl = `/api/lp2/resources?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`;
  const resourcesBefore = await read(page, resourcesUrl);
  await page.goto(`/domains/chores?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`);
  const opener = page.getByTestId("household-actions").getByRole("button", { name: "家事を登録", exact: true });
  await opener.focus(); await page.keyboard.press("Enter");
  const create = page.getByTestId("household-create");
  await expect(create.getByRole("heading", { level: 2, name: "家事を登録" })).toBeFocused();
  const name = `家事単発 ${tag}`;
  const nameField = create.getByLabel("家事の名前", { exact: true });
  await nameField.fill(name); await nameField.press("Enter");
  await expect(create.getByTestId("create-confirm")).toBeVisible();
  await create.getByRole("button", { name: "この内容で登録", exact: true }).click();
  const registered = create.getByRole("link", { name: "登録した家事を開く", exact: true });
  await expect(registered).toBeVisible(); await registered.click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(name);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  expect(new URL(page.url()).searchParams.get("to")).toBe(day);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  const panel = page.getByTestId("record-panel");
  await expect(panel.getByRole("heading", { name: "実施を記録" })).toBeFocused();
  await panel.getByLabel("タスク名", { exact: true }).fill(`完了した ${name}`);
  await panel.getByRole("button", { name: "内容を確認", exact: true }).click();
  await expect(panel.getByTestId("record-confirm")).toBeVisible();
  await panel.getByRole("button", { name: "この内容で記録", exact: true }).click();
  await expect.poll(async () => (await read<{ last_performed: { task_id: string } | null }>(page, `/api/lp2/household?id=${id}&as_of=${day}`)).last_performed?.task_id).toBeTruthy();
  const current = await detail(page, id, day);
  const taskId = current.last_performed!.task_id;
  const task = await read<TaskRead>(page, `/api/lp2/tasks?id=${taskId}`);
  expect(task.task).toMatchObject({ state: "completed", title: `完了した ${name}`, completed_on: day, routine_id: null });
  expect(task.activities).toEqual([]);
  const history = await read<HistoryRead>(page, `/api/lp2/household-history?chore_id=${id}&status=all`);
  expect(history.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: taskId, state: "completed", membership: "standalone" })]));

  const taskRead = await read<TaskRead>(page, `/api/lp2/tasks?id=${taskId}`);
  await command(page, "task.cancel", { task_id: taskId, expected_revisions: taskRead.refs });
  await page.reload();
  await expect(page.getByTestId("chore-last")).toContainText("まだ実施の記録はありません");
  const cancelledHistory = await read<HistoryRead>(page, `/api/lp2/household-history?chore_id=${id}&status=all`);
  expect(cancelledHistory.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: taskId, status: "cancelled" })]));
  expect((await detail(page, id, day)).products).toEqual([]);
  expect(await read(page, resourcesUrl)).toEqual(resourcesBefore);
  expect(errors).toEqual([]);
});

async function seedPendingChore(page: Page, suffix: string, location: string | null = null) {
  const day = dayAt(8);
  const created = await command<{ chore_id: string; routine_id: string }>(page, "household.chore.create", {
    name: `予定家事 ${tag} ${suffix}`, location, note: "", products: [],
    routine: { title: `予定家事 ${tag} ${suffix}`, note: "", rule: { kind: "weekly", weekdays: [new Date(`${day}T00:00:00Z`).getUTCDay()], anchor_on: day, timezone: zone }, domains: ["household"] },
    expected_revisions: [],
  });
  const choreId = created.chore_id;
  const before = await detail(page, choreId, day);
  const made = await command<{ task_id: string }>(page, "routine.materialize_next", { routine_id: created.routine_id, as_of: day, expected_revisions: before.current_routine!.refs });
  return { choreId, taskId: made.task_id, day };
}

for (const mode of ["duration", "interval", "unknown"] as const) {
  test(`records a scheduled occurrence with ${mode} Activity through the household UI`, async ({ page }) => {
    const errors = watchErrors(page);
    await login(page);
    const seeded = await seedPendingChore(page, mode);
    const summaryUrl = `/api/lp2/time-summary?from=${seeded.day}&to=${seeded.day}&tz=${encodeURIComponent(zone)}`;
    const beforeSummary = await read<SummaryRead>(page, summaryUrl);
    await page.goto(`/records/household-chore/${seeded.choreId}?from=${seeded.day}&to=${seeded.day}&tz=${encodeURIComponent(zone)}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(`予定家事 ${tag} ${mode}`);
    await page.getByRole("button", { name: "実施を記録", exact: true }).click();
    const panel = page.getByTestId("record-panel");
    await panel.getByLabel("未完了の予定回を完了にする", { exact: true }).check();
    await panel.getByLabel("新しく活動として記録する", { exact: true }).check();
    if (mode === "duration") {
      await panel.getByLabel("時間だけ（分）", { exact: true }).check();
      await panel.getByLabel("かかった時間（分）", { exact: true }).fill("25");
    } else if (mode === "interval") {
      await panel.getByLabel("開始と終了の時刻", { exact: true }).check();
      await panel.getByLabel("開始時刻", { exact: true }).fill("10:00");
      await panel.getByLabel("終了時刻", { exact: true }).fill("10:20");
    } else {
      await panel.getByLabel("時間は不明", { exact: true }).check();
    }
    await panel.getByRole("button", { name: "内容を確認", exact: true }).click();
    await expect(panel.getByTestId("record-confirm")).toContainText(mode === "unknown" ? "時間不明" : mode === "duration" ? "25分" : "10:00");
    await panel.getByRole("button", { name: "この内容で記録", exact: true }).click();

    await expect.poll(async () => (await read<TaskRead>(page, `/api/lp2/tasks?id=${seeded.taskId}`)).task.state).toBe("completed");
    const task = await read<TaskRead>(page, `/api/lp2/tasks?id=${seeded.taskId}`);
    expect(task.activities).toHaveLength(1);
    const activityId = task.activities[0].id;
    const activity = await read<ActivityRead>(page, `/api/lp2/activities?id=${activityId}`);
    expect(activity.activity.domains).toContain("household");
    if (mode === "duration") expect(activity.activity.time).toMatchObject({ kind: "duration", duration_minutes: 25 });
    if (mode === "interval") expect(activity.activity.time).toMatchObject({ kind: "interval", minutes: 20 });
    if (mode === "unknown") expect(activity.activity.time).toMatchObject({ kind: "unknown" });
    const history = await read<HistoryRead>(page, `/api/lp2/household-history?chore_id=${seeded.choreId}&status=all`);
    expect(history.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: seeded.taskId, state: "completed", activities: [expect.objectContaining({ id: activityId })] })]));
    await expect(page.getByTestId("record-result")).toContainText("完了");
    await expect(page.getByTestId("record-result-activities").getByRole("link", { name: "活動を開く", exact: true })).toBeVisible();
    const afterSummary = await read<SummaryRead>(page, summaryUrl);
    expect(afterSummary.totals.recorded_count).toBe(beforeSummary.totals.recorded_count + 1);
    expect(afterSummary.totals.duration_only_minutes).toBe(beforeSummary.totals.duration_only_minutes + (mode === "duration" ? 25 : 0));
    expect(afterSummary.totals.unknown_time_count).toBe(beforeSummary.totals.unknown_time_count + (mode === "unknown" ? 1 : 0));
    expect(errors).toEqual([]);
  });
}

test("record panel keeps unique ids, returns focus on cancel, and fits loaded views at desktop and phone widths", async ({ page }) => {
  await login(page);
  const seeded = await seedPendingChore(page, "responsive");
  await page.goto(`/records/household-chore/${seeded.choreId}?from=${seeded.day}&to=${seeded.day}&tz=${encodeURIComponent(zone)}`);
  const opener = page.getByRole("button", { name: "実施を記録", exact: true });
  await opener.click();
  const panel = page.getByTestId("record-panel");
  await expect(panel.getByRole("heading", { name: "実施を記録" })).toBeFocused();
  await panel.getByRole("button", { name: "記録をやめる", exact: true }).click();
  await expect(opener).toBeFocused();
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const duplicateIds = await page.evaluate(() => { const ids = [...document.querySelectorAll("[id]")].map(node => node.id); return ids.filter((id, index) => ids.indexOf(id) !== index); });
    expect(duplicateIds).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `horizontal overflow at ${width}px`).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: test.info().outputPath(`household-responsive-${width}.png`), fullPage: true });
    await opener.click();
    await expect(page.getByTestId("record-panel")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: test.info().outputPath(`household-record-${width}.png`), fullPage: true });
    await page.getByTestId("record-panel").getByRole("button", { name: "記録をやめる", exact: true }).click();
  }
});

test("filtered Household list survives Task and Routine detours and its create form fits phone widths", async ({ page }) => {
  await login(page);
  const suffix = "往復" + "掃".repeat(30), location = "東".repeat(20);
  const seeded = await seedPendingChore(page, suffix, location), name = `予定家事 ${tag} ${suffix}`;
  const list = `/domains/chores?${new URLSearchParams({ from: seeded.day, to: seeded.day, tz: zone, hq: name, hloc: location, hstatus: "all", hsched: "running" })}`;
  await page.goto(list);
  await page.getByTestId("chore-list").getByRole("link", { name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/household-chore/${seeded.choreId}`));
  await page.getByTestId("chore-next").getByRole("link", { name: "その回を開く", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/task/${seeded.taskId}`));
  await page.locator("main a.lp2-back").click();
  await expect(page).toHaveURL(new RegExp(`/records/household-chore/${seeded.choreId}`));
  const routineLink = page.getByTestId("chore-routine").locator('a[href^="/records/routine/"]');
  await expect(routineLink).toHaveText(name);
  await routineLink.click();
  await expect(page).toHaveURL(/\/records\/routine\//);
  await page.locator("main a.lp2-back").click();
  await expect(page).toHaveURL(new RegExp(`/records/household-chore/${seeded.choreId}`));
  await page.locator("main a.lp2-back").click();
  await expect(page).toHaveURL(url => url.pathname === "/domains/chores" && url.searchParams.get("hq") === name && url.searchParams.get("hloc") === location && url.searchParams.get("hstatus") === "all" && url.searchParams.get("hsched") === "running" && url.searchParams.get("to") === seeded.day);
  await expect(page.getByTestId("chore-list").getByTestId("chore-row")).toHaveCount(1);
  await page.getByRole("button", { name: "家事を登録", exact: true }).click();
  await expect(page.getByTestId("household-create")).toBeVisible();
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: test.info().outputPath(`household-create-${width}.png`), fullPage: true });
  }
});

test("choosing a rule before typing the name initializes its title once; correction Back restores focus and retirement keeps the performance", async ({ page }) => {
  await login(page);
  const day = dayAt(70), name = `名前より先に規則 ${tag}`, customTitle = `独立した規則名 ${tag}`;
  await page.goto(`/domains/chores?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`);
  await page.getByRole("button", { name: "家事を登録", exact: true }).click();
  const create = page.getByTestId("household-create");
  await create.getByRole("radio", { name: "繰返しを作る", exact: true }).check();
  const nameField = create.getByLabel("家事の名前", { exact: true });
  await nameField.pressSequentially(name);
  await nameField.press("Tab");
  await expect(create.getByLabel("繰返しの名前", { exact: true })).toHaveValue(name);
  await create.getByLabel("繰返しの名前", { exact: true }).fill(customTitle);
  await nameField.fill(`${name} 修正`);
  await expect(create.getByLabel("繰返しの名前", { exact: true })).toHaveValue(customTitle);
  await create.getByRole("radio", { name: "完了した日から数える", exact: true }).check();
  await create.getByLabel("間隔（日）", { exact: true }).fill("3");
  await create.getByRole("button", { name: "内容を確認", exact: true }).click();
  await create.getByRole("button", { name: "この内容で登録", exact: true }).click();
  await create.getByRole("link", { name: "登録した家事を開く", exact: true }).click();
  await expect(page).toHaveURL(/\/records\/household-chore\/[0-9a-f-]+/);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const initial = await read<{ current_routine: { refs: Ref[] }; action_refs: { record_materialize: Ref[] } }>(page, `/api/lp2/household?id=${id}&as_of=${day}`);
  const performance = await command<{ task_id: string; activity_id: string }>(page, "household.record", { chore_id: id, completed_on: day, target: { kind: "materialize", as_of: day }, activity: { action: "create", value: { title: name, time: { kind: "unknown", local_date: day }, domains: ["household"] } }, expected_revisions: initial.action_refs.record_materialize });
  const taskBefore = await read<TaskRead>(page, `/api/lp2/tasks?id=${performance.task_id}`);
  const activityBefore = await read<ActivityRead>(page, `/api/lp2/activities?id=${performance.activity_id}`);
  await page.reload();
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("場所（任意）", { exact: true }).fill("東の玄関");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("chore-confirm")).toBeVisible();
  await page.getByTestId("chore-confirm").getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page.getByRole("button", { name: "変更内容を確認", exact: true })).toBeFocused();
  await page.getByLabel("家事の名前", { exact: true }).fill(`${name} 新しい名前`);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await page.getByTestId("chore-confirm").getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("chore-message")).toContainText("訂正しました");
  await expect(page.getByTestId("chore-location")).toContainText("東の玄関");
  await expect(page.getByTestId("chore-routine")).toContainText(customTitle);
  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await expect(page.getByTestId("retire-running")).toBeVisible();
  await expect(page.getByRole("button", { name: "使用終了にする", exact: true })).toBeDisabled();
  const latest = await read<{ current_routine: { routine: { id: string }; refs: Ref[] } }>(page, `/api/lp2/household?id=${id}&as_of=${day}`);
  await command(page, "routine.pause", { routine_id: latest.current_routine.routine.id, paused_on: day, expected_revisions: latest.current_routine.refs });
  await page.reload();
  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await expect(page.getByTestId("chore-retired")).toBeVisible();
  const taskAfter = await read<TaskRead>(page, `/api/lp2/tasks?id=${performance.task_id}`);
  expect(taskAfter.task).toEqual(taskBefore.task);
  expect(taskAfter.activities).toEqual(taskBefore.activities);
  expect(await read<ActivityRead>(page, `/api/lp2/activities?id=${performance.activity_id}`)).toEqual(activityBefore);
});
