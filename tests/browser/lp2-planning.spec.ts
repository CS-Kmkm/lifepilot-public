import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { measure } from "./burden";

// LP2 Task/Routine slice against a synthetic server (LIFEPILOT_TEST_ORIGIN) with a dedicated LP2 test
// database. Every story writes far-future dates (2150–2175) with a run tag and asserts what the
// canonical planning APIs read back. The login limiter admits 10 attempts a minute: every story shares
// one session kept in memory, and only the expiry story signs in once through the login UI.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2150, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
/** The first date on or after day that falls on the given weekday. */
const onOrAfter = (day: string, wanted: number) => plusDays(day, (wanted - weekday(day) + 7) % 7);
/** The UI's date text (model.ts formatDate). */
const jp = (day: string) => { const d = new Date(`${day}T00:00:00Z`); return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${"日月火水木金土"[d.getUTCDay()]}）`; };
const zone = "Asia/Tokyo";
const tz = `tz=${encodeURIComponent(zone)}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
}
async function signIn(page: Page) {
  const field = page.getByLabel("パスワード", { exact: true });
  await expect(field).toBeVisible({ timeout: 30_000 });
  await field.fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(field).toBeHidden({ timeout: 30_000 });
}
type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface TaskRow { id: string; title: string; state: string; revision: number; status: string; intended_on: string | null; occurrence_on: string | null; routine_id: string | null; completed_on: string | null; skipped_on: string | null; estimated_minutes: number | null }
interface TaskBody { task: TaskRow & { deadline: Fields }; dependencies: (Fields & { id: string })[]; activities: Ref[]; schedules: Ref[]; refs: Ref[] }
interface RoutineBody { routine: Fields & { id: string }; pending_task: TaskRow | null; last_completion: TaskRow | null; next_candidate: string | null; refs: Ref[] }
interface PageBody<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function send(page: Page, kind: string, payload: Fields) {
  return page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
}
async function command<T = Fields>(page: Page, kind: string, payload: Fields): Promise<T> {
  const response = await send(page, kind, payload);
  expect(response.status(), kind).toBe(200);
  return response.json();
}
const task = (page: Page, id: string) => api<TaskBody>(page, `/api/lp2/tasks?id=${id}`);
const routine = (page: Page, id: string, asOf: string) => api<RoutineBody>(page, `/api/lp2/routines?id=${id}&as_of=${asOf}`);
const newTask = (page: Page, payload: Fields) => command<{ task_id: string }>(page, "task.create", payload).then(result => result.task_id);
const idFrom = (page: Page) => uuid.exec(new URL(page.url()).pathname)![0];
const tasksPanel = (page: Page) => page.getByRole("tabpanel", { name: "タスク", exact: true });
const routinesPanel = (page: Page) => page.getByRole("tabpanel", { name: "繰返し", exact: true });
async function expectNoHorizontalOverflow(page: Page, where: string) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow on ${where}`).toBeLessThanOrEqual(size.width);
  await page.screenshot({ path: test.info().outputPath(`${where.replace(/[^a-zA-Z0-9]+/g, "-")}.png`), fullPage: true });
}

test("a title-only Task is added, stays final until the next one is asked for, and is completed on a chosen date without any Activity", async ({ page }) => {
  const day = dayAt(1);
  await useSession(page);
  await page.goto(`/manage/tasks?${tz}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("タスク・習慣");
  const title = `タイトルだけ ${tag}`;
  const field = tasksPanel(page).getByLabel("タスク名");
  await field.fill(title);
  await tasksPanel(page).getByRole("button", { name: "タスクを追加" }).click();
  await expect(tasksPanel(page).getByText(`「${title}」を追加しました。`)).toBeVisible();
  // The saved form stays locked: nothing is sent twice until the person starts the next one.
  await expect(field).toBeDisabled();
  await expect(tasksPanel(page).getByRole("button", { name: "タスクを追加" })).toBeDisabled();
  await tasksPanel(page).getByRole("link", { name: "追加したタスクを開く" }).click();
  await expect(page).toHaveURL(/\/records\/task\//);
  const id = idFrom(page);
  const created = await task(page, id);
  expect(created.task).toMatchObject({ title, state: "todo", status: "active", revision: 1, intended_on: null, estimated_minutes: null, domains: [], deadline: { kind: "none" } });
  await expect(page.getByTestId("task-deadline")).toHaveText("期限は設定していません");
  await expect(page.getByTestId("task-estimate")).toHaveText("見積なし");
  await expect(page.getByTestId("task-intended")).toHaveText("日付なし");

  await page.getByRole("button", { name: "完了にする" }).click();
  await page.getByLabel("完了した日").fill(day);
  await page.getByRole("button", { name: "この日で完了にする" }).click();
  await expect(page.getByText(`${jp(day)}に完了したと記録しました。活動や支払いは作っていません。`)).toBeVisible();
  await expect(page.getByTestId("task-state")).toHaveText(`完了（${jp(day)}）`);
  const done = await task(page, id);
  expect(done.task).toMatchObject({ state: "completed", completed_on: day, revision: 2 });
  expect(done.activities).toEqual([]);
  const timeline = await api<{ items: { title: string | null }[] }>(page, `/api/lp2/timeline?from=${day}&to=${day}&${tz}&status=all`);
  expect(timeline.items.filter(item => item.title === title)).toHaveLength(0);

  // Reopen is explicit and clears the date; the record stays the same Task.
  await page.getByRole("button", { name: "未完了に戻す" }).click();
  await page.getByRole("button", { name: "未完了に戻す" }).click();
  await expect(page.getByTestId("task-state")).toHaveText("未完了");
  expect((await task(page, id)).task).toMatchObject({ id, state: "todo", completed_on: null, revision: 3 });

  await page.getByRole("button", { name: "取消する" }).click();
  await expect(page.getByRole("heading", { name: "このタスクを取消しますか？" })).toBeVisible();
  await page.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(page.getByTestId("task-cancelled")).toBeVisible();
  expect((await task(page, id)).task).toMatchObject({ id, state: "todo", status: "cancelled", revision: 4 });
  await expect(page.getByRole("button", { name: "完了にする", exact: true })).toHaveCount(0);
});

test("a date deadline corrected to unknown and then to not set: three different facts, and a cleared estimate is not zero", async ({ page }) => {
  const day = dayAt(10), due = dayAt(14);
  await useSession(page);
  await page.goto(`/manage/tasks?${tz}`);
  const title = `期限の訂正 ${tag}`;
  await tasksPanel(page).getByLabel("タスク名").fill(title);
  await tasksPanel(page).getByText("予定日・見積・期限・領域・メモ（任意）").click();
  await tasksPanel(page).getByLabel("予定日（任意）").fill(day);
  await tasksPanel(page).getByLabel("見積（分・任意）").fill("30");
  await tasksPanel(page).getByLabel("日付で決める").check();
  await tasksPanel(page).getByLabel("期限の日付").fill(due);
  await tasksPanel(page).getByLabel("学習", { exact: true }).check();
  await tasksPanel(page).getByRole("button", { name: "タスクを追加" }).click();
  await tasksPanel(page).getByRole("link", { name: "追加したタスクを開く" }).click();
  await expect(page).toHaveURL(/\/records\/task\//);
  const id = idFrom(page);
  expect((await task(page, id)).task).toMatchObject({ intended_on: day, estimated_minutes: 30, domains: ["learning"], deadline: { kind: "date", due_on: due } });
  await expect(page.getByTestId("task-deadline")).toHaveText(`${jp(due)}まで`);

  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("不明として記録").check();
  await page.getByLabel("見積（分・任意）").fill("");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = page.getByRole("table", { name: "訂正前と訂正後" });
  // Rows are named from their cells; the title row also contains "期限", so match the leading label.
  await expect(diff.getByRole("row", { name: /^期限/ })).toContainText(`${jp(due)}まで`);
  await expect(diff.getByRole("row", { name: /^期限/ })).toContainText("期限は不明");
  await expect(diff.getByRole("row", { name: /^見積/ })).toContainText("30分");
  await expect(diff.getByRole("row", { name: /^見積/ })).toContainText("見積なし");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("task-deadline")).toHaveText("期限は不明（不明として記録）");
  await expect(page.getByTestId("task-estimate")).toHaveText("見積なし");
  expect((await task(page, id)).task).toMatchObject({ id, state: "todo", revision: 2, estimated_minutes: null, intended_on: day, deadline: { kind: "unknown" } });

  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("設定しない").check();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("task-deadline")).toHaveText("期限は設定していません");
  expect((await task(page, id)).task).toMatchObject({ revision: 3, deadline: { kind: "none" } });
});

test("a weekly Routine makes one occurrence on request; postpone keeps the occurrence, skip is not done, pause and resume never fill a backlog", async ({ page }) => {
  test.setTimeout(120_000);
  const anchor = dayAt(40), day = weekday(anchor);
  const names = "日月火水木金土";
  await useSession(page);
  await page.goto(`/manage/tasks?${tz}`);
  await page.getByRole("tab", { name: "繰返し" }).click();
  const title = `掃除 ${tag}`;
  await routinesPanel(page).getByLabel("繰返しの名前").fill(title);
  await routinesPanel(page).getByLabel(names[day], { exact: true }).check();
  await routinesPanel(page).getByLabel("開始日").fill(anchor);
  await routinesPanel(page).getByRole("button", { name: "繰返しを追加" }).click();
  await expect(routinesPanel(page).getByText("タスクはまだ作っていません。")).toBeVisible();
  await routinesPanel(page).getByRole("link", { name: "追加した繰返しを開く" }).click();
  await expect(page).toHaveURL(/\/records\/routine\//);
  const id = idFrom(page);

  // Reading shows a candidate only.
  await expect(page.getByTestId("routine-candidate")).toContainText(jp(anchor));
  await expect(page.getByTestId("routine-candidate")).toContainText("まだタスクにはなっていません");
  expect(await routine(page, id, anchor)).toMatchObject({ pending_task: null, next_candidate: anchor });

  await page.getByRole("button", { name: "次の一件を用意…" }).click();
  await page.getByLabel("基準日").fill(anchor);
  await expect(page.getByTestId("materialize-candidate")).toContainText(jp(anchor));
  await page.getByRole("button", { name: `${jp(anchor)}の回を用意する` }).click();
  await expect(page.getByText("をタスクとして用意しました。")).toBeVisible();
  const first = await routine(page, id, anchor);
  expect(first.pending_task).toMatchObject({ occurrence_on: anchor, intended_on: anchor, state: "todo", routine_id: id });
  expect(first.next_candidate).toBeNull();
  const occurrence = first.pending_task!.id;
  await expect(page.getByTestId("routine-next-state")).toContainText("未完了の回があります");
  await expect(page.getByRole("button", { name: "次の一件を用意…" })).toHaveCount(0);
  // A second occurrence is refused while one is open, also outside this page.
  const again = await send(page, "routine.materialize_next", { routine_id: id, as_of: anchor, expected_revisions: first.refs });
  expect(again.status()).toBe(409);
  expect(await again.json()).toMatchObject({ code: "routine_pending" });

  // Postpone the open occurrence: same Task, same occurrence date, new intended date.
  await page.getByTestId("routine-next-state").getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(new RegExp(`/records/task/${occurrence}`));
  await expect(page.getByTestId("task-routine")).toContainText(`${jp(anchor)}の回`);
  await page.getByRole("button", { name: "予定日を変える" }).click();
  await page.getByLabel("新しい予定日").fill(plusDays(anchor, 2));
  await page.getByRole("button", { name: "予定日を変える" }).click();
  await expect(page.getByTestId("task-intended")).toHaveText(jp(plusDays(anchor, 2)));
  expect((await task(page, occurrence)).task).toMatchObject({ id: occurrence, intended_on: plusDays(anchor, 2), occurrence_on: anchor, state: "todo" });

  // Skip it: not done, not cancelled.
  await page.getByRole("button", { name: "見送る" }).click();
  await page.getByLabel("見送った日").fill(plusDays(anchor, 2));
  await page.getByRole("button", { name: "この日で見送る" }).click();
  await expect(page.getByTestId("task-state")).toHaveText(`見送り（${jp(plusDays(anchor, 2))}）`);
  expect((await task(page, occurrence)).task).toMatchObject({ state: "skipped", skipped_on: plusDays(anchor, 2), status: "active", occurrence_on: anchor });

  await page.getByTestId("task-routine").getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/records/routine/${id}`));
  await expect(page.getByTestId("routine-last")).toContainText("まだ完了した回はありません");
  expect((await routine(page, id, anchor)).last_completion).toBeNull();

  // Pause, then resume a month later: no occurrence for the paused weeks.
  await page.getByRole("button", { name: "休止する" }).click();
  await page.getByLabel("休止する日").fill(plusDays(anchor, 3));
  await page.getByRole("button", { name: "この日から休止する" }).click();
  await expect(page.getByTestId("routine-state")).toHaveText(`休止中（${jp(plusDays(anchor, 3))}から）`);
  await expect(page.getByTestId("routine-next-state")).toContainText("休止中のため");
  await expect(page.getByRole("button", { name: "次の一件を用意…" })).toHaveCount(0);
  await page.getByRole("button", { name: "再開する" }).click();
  await page.getByLabel("再開する日").fill(plusDays(anchor, 30));
  await page.getByRole("button", { name: "この日から再開する" }).click();
  await expect(page.getByTestId("routine-state")).toHaveText("続けている");
  const resumed = await routine(page, id, plusDays(anchor, 3));
  expect(resumed.routine).toMatchObject({ state: "running", resume_from: plusDays(anchor, 30), paused_on: null });
  const expected = onOrAfter(plusDays(anchor, 30), day);
  expect(resumed.next_candidate).toBe(expected);

  // As of a day inside the pause, the one candidate is still after the resume date.
  await page.getByRole("button", { name: "次の一件を用意…" }).click();
  await page.getByLabel("基準日").fill(plusDays(anchor, 3));
  await expect(page.getByTestId("materialize-candidate")).toContainText(jp(expected));
  await page.getByRole("button", { name: `${jp(expected)}の回を用意する` }).click();
  await expect(page.getByText("をタスクとして用意しました。")).toBeVisible();
  const list = await api<PageBody<TaskRow>>(page, `/api/lp2/tasks?status=all&undated=false&from=${anchor}&to=${plusDays(anchor, 60)}&limit=100`);
  const mine = list.items.filter(item => item.routine_id === id).sort((a, b) => a.occurrence_on!.localeCompare(b.occurrence_on!));
  expect(mine.map(item => [item.occurrence_on, item.state])).toEqual([[anchor, "skipped"], [expected, "todo"]]);

  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await expect(page.getByTestId("routine-retired")).toBeVisible();
  const retired = await routine(page, id, expected);
  expect(retired.routine).toMatchObject({ status: "cancelled" });
  expect(retired.pending_task).toMatchObject({ state: "todo", status: "active", occurrence_on: expected });
  expect(retired.next_candidate).toBeNull();
});

test("an instant deadline keeps its local time and chosen offset when the Task is corrected", async ({ page }) => {
  const day = dayAt(80);
  await useSession(page);
  const id = await newTask(page, { title: `日時の期限 ${tag}`, deadline: { kind: "instant", due_at: `${day}T18:30:00+09:00`, timezone: zone } });
  await page.goto(`/records/task/${id}?${tz}`);
  await expect(page.getByTestId("task-deadline")).toHaveText(`${jp(day)} 18:30まで（Asia/Tokyo・UTC+09:00）`);
  await page.getByRole("button", { name: "訂正する" }).click();
  await expect(page.getByLabel("期限の日付")).toHaveValue(day);
  await expect(page.getByLabel("期限の時刻")).toHaveValue("18:30");
  await page.getByLabel("メモ（任意）").fill("時刻はそのまま");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。表示は保存された内容です。")).toBeVisible();
  const saved = (await task(page, id)).task.deadline;
  expect(saved).toMatchObject({ kind: "instant", timezone: zone });
  expect(Date.parse(saved.due_at as string)).toBe(Date.parse(`${day}T18:30:00+09:00`));
});

test("an unreadable committed Task creation freezes its draft and retries exactly the same operation once", async ({ page }) => {
  await useSession(page);
  await page.goto(`/manage/tasks?${tz}`);
  const panel = tasksPanel(page), title = `結果不明 ${tag}`;
  await panel.getByLabel("タスク名").fill(title);
  let firstBody = "", savedId = "";
  await page.route("**/api/lp2/commands", async route => {
    firstBody = route.request().postData() ?? "";
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    savedId = (await response.json()).task_id;
    await route.fulfill({ status: 200, contentType: "application/json", body: "{" });
  }, { times: 1 });
  await panel.getByRole("button", { name: "タスクを追加" }).click();
  await expect(panel.getByText("保存できたか確認できません。")).toBeVisible();
  await expect(panel.getByLabel("タスク名")).toBeDisabled();
  await page.route(url => url.pathname === "/api/lp2/operations", route => route.fulfill({ status: 404, json: { code: "not_found" } }), { times: 1 });
  await panel.getByRole("button", { name: "保存されたか確認する" }).click();
  await expect(panel.getByText("この時点ではまだ保存は確認できません。")).toBeVisible();
  await expect(panel.getByLabel("タスク名")).toBeDisabled();
  const retry = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await panel.getByRole("button", { name: "同じ操作で再試行" }).click();
  expect((await retry).postData()).toBe(firstBody);
  await expect(panel.getByText(`「${title}」を追加しました。`)).toBeVisible();
  expect((await task(page, savedId)).task).toMatchObject({ id: savedId, title, revision: 1 });
});

test("paged activity selection retains existing links and compares a changed target before saving real revisions", async ({ page }) => {
  test.setTimeout(120_000);
  await useSession(page);
  const day = dayAt(90), earlier = plusDays(day, -1), id = await newTask(page, { title: `活動を結ぶ ${tag}`, intended_on: day });
  const kept = await command<{ activity_id: string; refs: Ref[] }>(page, "activity.create", { title: `残す活動 ${tag}`, time: { kind: "unknown", local_date: earlier }, domains: [] });
  await command(page, "task.set_activities", { task_id: id, activities: kept.refs, expected_revisions: [...(await task(page, id)).refs, ...kept.refs] });
  const activities: { activity_id: string; refs: Ref[] }[] = [];
  for (let n = 0; n < 51; n++) activities.push(await command(page, "activity.create", { title: `選ぶ活動 ${tag} ${n}`, time: { kind: "unknown", local_date: day }, domains: ["learning"] }));
  await page.goto(`/records/task/${id}?${tz}`);
  await page.getByRole("button", { name: "活動を結ぶ・外す" }).click();
  await expect(page.getByTestId("activity-choices")).toContainText(`残す活動 ${tag}`);
  await page.getByRole("button", { name: "この期間の活動を表示" }).click();
  await expect(page.getByTestId("activity-picker-count")).toContainText("記録50件");
  await page.getByRole("button", { name: "さらに表示" }).click();
  await expect(page.getByTestId("activity-picker-count")).toContainText("記録51件");
  await page.getByRole("button", { name: `「選ぶ活動 ${tag} 50」を結ぶ` }).click();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const old = await api<{ activity: { activity_kind: string }; refs: Ref[] }>(page, `/api/lp2/activities?id=${kept.activity_id}`);
  await command(page, "activity.correct", { activity_id: kept.activity_id, title: `残す活動（訂正） ${tag}`, activity_kind: old.activity.activity_kind, time: { kind: "unknown", local_date: earlier }, domains: [], expected_revisions: old.refs });
  await page.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByRole("button", { name: "最新の内容と比べ直す" })).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で保存" })).toBeDisabled();
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await page.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("関連する活動を保存しました。活動の時間や領域は変わっていません。")).toBeVisible();
  const links = (await task(page, id)).activities;
  expect(links.map(ref => [ref.id, ref.revision]).sort()).toEqual([[kept.activity_id, 2], [activities[50].activity_id, 1]].sort());
});

test("a stale base keeps the prerequisite draft: the conflict is shown, compared again by the person, then saved; a waiver needs a reason", async ({ page }) => {
  const day = dayAt(100);
  await useSession(page);
  const prerequisite = await newTask(page, { title: `前提 ${tag}`, intended_on: day });
  const id = await newTask(page, { title: `本体 ${tag}`, intended_on: day });
  await page.goto(`/records/task/${id}?${tz}`);
  await page.getByRole("button", { name: "前提を変える" }).click();
  await page.getByLabel("予定日の始まり（任意）").fill(day);
  await page.getByLabel("予定日の終わり（任意）").fill(day);
  await page.getByRole("button", { name: "この条件でタスクを表示" }).click();
  await page.getByRole("button", { name: `「前提 ${tag}」を前提に加える` }).click();
  await expect(page.getByRole("button", { name: `「本体 ${tag}」を前提に加える` })).toBeDisabled();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const confirm = page.getByTestId("dependency-confirm");
  await expect(confirm).toContainText(`前提に加える: 前提 ${tag}`);

  // Another operation corrects the Task meanwhile.
  const before = await task(page, id);
  await command(page, "task.correct", { task_id: id, title: `本体（別の操作） ${tag}`, note: "", intended_on: day,
    estimated_minutes: null, deadline: { kind: "none" }, domains: [], expected_revisions: before.refs });
  await page.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await expect(confirm).toContainText(`前提に加える: 前提 ${tag}`);
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByText("このタスクは、操作を始めた後にほかの操作で変更されました。")).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で保存" })).toBeDisabled();
  await expect(confirm).toContainText(`前提に加える: 前提 ${tag}`);
  expect((await task(page, id)).dependencies).toEqual([]);
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await page.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("前提を保存しました。")).toBeVisible();
  const saved = await task(page, id);
  expect(saved.task).toMatchObject({ title: `本体（別の操作） ${tag}`, revision: 3 });
  expect(saved.dependencies).toMatchObject([{ id: prerequisite, waived: false, state: "todo" }]);
  expect(saved.refs.map(ref => ref.id).sort()).toEqual([id, prerequisite].sort());

  // The unfinished prerequisite blocks completion until it is waived with a reason.
  await page.getByRole("button", { name: "完了にする" }).click();
  await expect(page.getByTestId("complete-blocked")).toContainText(`前提 ${tag}`);
  await expect(page.getByRole("button", { name: "この日で完了にする" })).toBeDisabled();
  await page.getByTestId("complete-blocked").getByRole("button", { name: "前提を変える" }).click();
  await page.getByLabel("免除する（前提を完了扱いにはしません）").check();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByText(`「前提 ${tag}」の免除の理由を書いてください。`)).toBeVisible();
  await page.getByLabel("免除の理由").fill("今回は別の方法で済ませた");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByTestId("dependency-confirm")).toContainText("免除する（理由: 今回は別の方法で済ませた）");
  await page.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("前提を保存しました。")).toBeVisible();
  await page.getByRole("button", { name: "完了にする" }).click();
  await page.getByLabel("完了した日").fill(day);
  await page.getByRole("button", { name: "この日で完了にする" }).click();
  await expect(page.getByTestId("task-state")).toHaveText(`完了（${jp(day)}）`);
  const done = await task(page, id);
  expect(done.dependencies).toMatchObject([{ id: prerequisite, waived: true, waiver_note: "今回は別の方法で済ませた", state: "todo" }]);
  expect((await task(page, prerequisite)).task).toMatchObject({ state: "todo" });
});

test("a materialize conflict refreshes its candidate and can be compared again without changing the chosen date", async ({ page }) => {
  await useSession(page);
  const day = dayAt(140), next = plusDays(day, 2), title = `候補を読み直す ${tag}`;
  const created = await command<{ routine_id: string }>(page, "routine.create", { title, rule: { kind: "after_completion", timezone: zone, anchor_on: day, interval_days: 3 } });
  const id = created.routine_id;
  await page.goto(`/records/routine/${id}?${tz}`);
  await page.getByRole("button", { name: "次の一件を用意…" }).click();
  await expect(page.getByRole("heading", { name: "次の一件を用意", exact: true })).toBeFocused();
  await page.getByLabel("基準日").fill(day);
  await expect(page.getByTestId("materialize-candidate")).toContainText(jp(day));
  const before = await routine(page, id, day);
  await command(page, "routine.correct", { routine_id: id, title, note: "別の操作で開始日を変更", domains: [],
    rule: { kind: "after_completion", timezone: zone, anchor_on: next, interval_days: 3 }, expected_revisions: before.refs });
  await page.getByRole("button", { name: `${jp(day)}の回を用意する` }).click();
  await expect(page.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByTestId("materialize-candidate")).toContainText(jp(next));
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(page.getByRole("button", { name: `${jp(next)}の回を用意する` })).toBeEnabled();
  await expect(page.getByLabel("基準日")).toHaveValue(day);
  await page.getByRole("button", { name: `${jp(next)}の回を用意する` }).click();
  await expect(page.getByText("をタスクとして用意しました。")).toBeVisible();
  expect((await routine(page, id, day)).pending_task).toMatchObject({ occurrence_on: next, state: "todo" });
});

for (const kind of ["task", "activity", "schedule"] as const) {
  test(`a newly picked ${kind} gets an explicit refreshed comparison after its revision changes`, async ({ page }) => {
    await useSession(page);
    const day = dayAt(kind === "task" ? 150 : kind === "activity" ? 151 : 152), title = `追加先 ${kind} ${tag}`;
    const id = await newTask(page, { title: `選択元 ${kind} ${tag}`, intended_on: day });
    const target = kind === "task" ? await newTask(page, { title, intended_on: day })
      : (await command(page, `${kind}.create`, { title, domains: [], time: kind === "activity" ? { kind: "unknown", local_date: day } : { kind: "date", local_date: day, estimated_minutes: 20 } }))[`${kind}_id`] as string;
    await page.goto(`/records/task/${id}?${tz}`);
    const trigger = page.getByRole("button", { name: kind === "task" ? "前提を変える" : kind === "activity" ? "活動を結ぶ・外す" : "予定を結ぶ・外す" });
    await trigger.click();
    await expect(page.getByRole("heading", { name: kind === "task" ? "前提タスクを変える" : kind === "activity" ? "関連する活動を変える" : "関連する予定を変える", exact: true })).toBeFocused();
    if (kind === "task") {
      await page.getByLabel("予定日の始まり（任意）").fill(day);
      await page.getByLabel("予定日の終わり（任意）").fill(day);
      await page.getByRole("button", { name: "この条件でタスクを表示" }).click();
      await page.getByRole("button", { name: `「${title}」を前提に加える` }).click();
    } else {
      await page.getByRole("button", { name: `この期間の${kind === "activity" ? "活動" : "予定"}を表示` }).click();
      await page.getByRole("button", { name: `「${title}」を結ぶ` }).click();
    }
    await page.getByRole("button", { name: "変更内容を確認" }).click();
    await expect(page.getByRole("heading", { name: kind === "task" ? "前提タスクの変更内容" : `関連する${kind === "activity" ? "活動" : "予定"}の変更内容`, exact: true })).toBeFocused();
    await page.getByRole("button", { name: "入力に戻る" }).click();
    await expect(page.getByRole("button", { name: "変更内容を確認" })).toBeFocused();
    await page.getByRole("button", { name: "変更内容を確認" }).click();
    await expect(page.getByRole("button", { name: "この内容で保存" })).toBeEnabled();
    const changed = `${title}（訂正）`;
    if (kind === "task") {
      await command(page, "task.correct", { task_id: target, title: changed, note: "", domains: [], intended_on: day, estimated_minutes: null, deadline: { kind: "none" }, expected_revisions: (await task(page, target)).refs });
    } else {
      const before = await api<{ refs: Ref[] }>(page, `/api/lp2/${kind === "activity" ? "activities" : "schedules"}?id=${target}`);
      await command(page, `${kind}.correct`, { [`${kind}_id`]: target, title: changed, ...(kind === "activity" ? { activity_kind: "generic" } : {}), domains: [],
        time: kind === "activity" ? { kind: "unknown", local_date: day } : { kind: "date", local_date: day, estimated_minutes: 20 }, expected_revisions: before.refs });
    }
    await page.getByRole("button", { name: "この内容で保存" }).click();
    await expect(page.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
    await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
    await expect(page.getByTestId("picked-changed")).toContainText(changed);
    await expect(page.getByRole("button", { name: "この内容で保存" })).toBeDisabled();
    await page.getByRole("button", { name: "選んだ記録と比べ直す" }).click();
    await page.getByRole("button", { name: "この内容で保存" }).click();
    await expect(page.getByText(kind === "task" ? "前提を保存しました。" : kind === "activity" ? "関連する活動を保存しました。活動の時間や領域は変わっていません。" : "関連する予定を保存しました。予定の内容は変わっていません。")).toBeVisible();
    const saved = await task(page, id);
    const refs = kind === "task" ? saved.dependencies : kind === "activity" ? saved.activities : saved.schedules;
    expect(refs).toMatchObject([{ id: target, revision: 2 }]);
    await trigger.click();
    await page.getByRole("button", { name: "やめる", exact: true }).click();
    await expect(trigger).toBeFocused();
  });
}

test("completing a pending occurrence elsewhere refreshes an open materialize card and allows its next candidate", async ({ page }) => {
  await useSession(page);
  const day = dayAt(160), completed = plusDays(day, 2), next = plusDays(completed, 3);
  const id = (await command<{ routine_id: string }>(page, "routine.create", { title: `未完了の回の更新 ${tag}`,
    rule: { kind: "after_completion", timezone: zone, anchor_on: day, interval_days: 3 } })).routine_id;
  await page.goto(`/records/routine/${id}?${tz}`);
  await page.getByRole("button", { name: "次の一件を用意…" }).click();
  await page.getByLabel("基準日").fill(day);
  await expect(page.getByRole("button", { name: `${jp(day)}の回を用意する` })).toBeEnabled();
  const external = await command<{ task_id: string }>(page, "routine.materialize_next", { routine_id: id, as_of: day, expected_revisions: (await routine(page, id, day)).refs });
  await page.getByRole("button", { name: `${jp(day)}の回を用意する` }).click();
  await expect(page.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByTestId("materialize-candidate")).toContainText("未完了の回があるため");
  const pending = await task(page, external.task_id);
  const routineRevision = (await routine(page, id, day)).refs[0].revision;
  await command(page, "task.complete", { task_id: external.task_id, completed_on: completed, expected_revisions: pending.refs });
  expect((await routine(page, id, day)).refs[0].revision).toBe(routineRevision + 1);
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByTestId("materialize-candidate")).toContainText(jp(next));
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(page.getByRole("button", { name: `${jp(next)}の回を用意する` })).toBeEnabled();
  await page.getByRole("button", { name: `${jp(next)}の回を用意する` }).click();
  await expect(page.getByText("をタスクとして用意しました。")).toBeVisible();
  expect((await routine(page, id, day)).pending_task).toMatchObject({ occurrence_on: next, state: "todo" });
});

test("list filters send only their own query family; totals cover the whole match and continuation reaches every row", async ({ page }) => {
  test.setTimeout(120_000);
  const from = dayAt(200), to = dayAt(202);
  await useSession(page);
  for (let n = 0; n < 23; n++) await newTask(page, { title: `一覧 ${tag} ${String(n).padStart(2, "0")}`, intended_on: plusDays(from, n % 3) });
  for (let n = 0; n < 2; n++) {
    const id = await newTask(page, { title: `一覧 完了 ${tag} ${n}`, intended_on: from });
    await command(page, "task.complete", { task_id: id, completed_on: from, expected_revisions: (await task(page, id)).refs });
  }
  await newTask(page, { title: `一覧 日付なし ${tag}` });
  await page.goto(`/manage/tasks?${tz}`);
  const panel = tasksPanel(page);
  await panel.getByText("条件を変える").click();
  await panel.getByLabel("日付ありのみ（期間も指定できます）").check();
  await panel.getByLabel("期間の始まり（任意）").fill(from);
  await panel.getByLabel("期間の終わり（任意）").fill(to);
  const dated = page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === "/api/lp2/tasks" && url.searchParams.get("from") === from; });
  await panel.getByRole("button", { name: "この条件で表示" }).click();
  const datedUrl = new URL((await dated).url());
  expect(Object.fromEntries(datedUrl.searchParams)).toEqual({ status: "active", undated: "false", from, to, limit: "20" });
  await expect(panel.getByTestId("task-count")).toHaveText("条件に合う25件のうち20件を表示しています");
  await panel.getByRole("button", { name: "さらに表示" }).click();
  await expect(panel.getByTestId("task-count")).toHaveText("条件に合う25件のうち25件を表示しています");
  await expect(panel.getByTestId("task-row")).toHaveCount(25);
  await expect(panel.getByRole("button", { name: "さらに表示" })).toHaveCount(0);
  await expect(panel.getByRole("link", { name: `一覧 日付なし ${tag}` })).toHaveCount(0);

  await panel.getByLabel("実行状態").selectOption("completed");
  await panel.getByRole("button", { name: "この条件で表示" }).click();
  await expect(panel.getByTestId("task-count")).toHaveText("条件に合う2件のうち2件を表示しています");
  await expect(panel.getByTestId("task-conditions")).toContainText("完了");

  // Undated never carries a period; the shown total is the API's total for the same query.
  await panel.getByLabel("実行状態").selectOption("");
  await panel.getByLabel("日付なしのみ").check();
  const undated = page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === "/api/lp2/tasks" && url.searchParams.get("undated") === "true"; });
  await panel.getByRole("button", { name: "この条件で表示" }).click();
  const undatedUrl = new URL((await undated).url());
  expect(Object.fromEntries(undatedUrl.searchParams)).toEqual({ status: "active", undated: "true", limit: "20" });
  const undatedTotal = (await api<PageBody<TaskRow>>(page, `${undatedUrl.pathname}${undatedUrl.search}`)).total_count;
  await expect(panel.getByTestId("task-count")).toContainText(`条件に合う${undatedTotal}件のうち`);

  // The Routine list takes no Task date conditions.
  await page.getByRole("tab", { name: "繰返し" }).click();
  const routines = routinesPanel(page);
  await routines.getByText("条件を変える").click();
  await routines.getByLabel("状態", { exact: true }).selectOption("paused");
  await routines.getByLabel("記録", { exact: true }).selectOption("all");
  const routineRequest = page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === "/api/lp2/routines" && url.searchParams.get("state") === "paused"; });
  await routines.getByRole("button", { name: "この条件で表示" }).click();
  const routineUrl = new URL((await routineRequest).url());
  expect(Object.fromEntries(routineUrl.searchParams)).toEqual({ status: "all", state: "paused", limit: "20" });
  const routineTotal = (await api<PageBody<Fields>>(page, `${routineUrl.pathname}${routineUrl.search}`)).total_count;
  if (routineTotal === 0) await expect(routines.getByTestId("routine-empty")).toHaveText("この条件に合う繰返しはありません。");
  else await expect(routines.getByTestId("routine-count")).toContainText(`条件に合う${routineTotal}件のうち`);
});

test("keyboard and narrow screens: tabs keep both drafts, a new login keeps them, Enter adds once, nothing overflows at 1440/390/360", async ({ page }) => {
  test.setTimeout(120_000);
  await useSession(page);
  const longTitle = `とても長いタスク名が折り返されて画面からはみ出さないことを確かめるための見出し ${tag} ${"あ".repeat(60)}`;
  const id = await newTask(page, { title: longTitle, intended_on: dayAt(300), estimated_minutes: 45, deadline: { kind: "instant", due_at: `${dayAt(301)}T18:30:00+09:00`, timezone: zone } });
  const routineId = (await command<{ routine_id: string }>(page, "routine.create", { title: `長い繰返し ${tag} ${"い".repeat(60)}`, rule: { kind: "after_completion", timezone: zone, anchor_on: dayAt(300), interval_days: 3 } })).routine_id;
  for (const [width, height] of [[1440, 900], [390, 844], [360, 740]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/manage/tasks?${tz}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("タスク・習慣");
    await expect(tasksPanel(page).getByTestId("task-list").or(tasksPanel(page).getByTestId("task-empty"))).toBeVisible();
    await expectNoHorizontalOverflow(page, `/manage/tasks ${width}`);
    await page.getByRole("tab", { name: "繰返し" }).click();
    await expectNoHorizontalOverflow(page, `/manage/tasks routines ${width}`);
    await page.goto(`/records/task/${id}?${tz}`);
    await expect(page.getByTestId("task-deadline")).toContainText("18:30まで（Asia/Tokyo・UTC+09:00）");
    await expectNoHorizontalOverflow(page, `task ${width}`);
    await page.getByRole("button", { name: "前提を変える" }).click();
    await expectNoHorizontalOverflow(page, `task dependencies ${width}`);
    await page.goto(`/records/routine/${routineId}?${tz}`);
    await expect(page.getByTestId("routine-rule")).toHaveText("完了した日から3日後");
    await expectNoHorizontalOverflow(page, `routine ${width}`);
  }

  // Keyboard on a phone: the tablist moves with arrows, both panels keep what was typed.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/manage/tasks?${tz}`);
  const taskTitle = tasksPanel(page).getByLabel("タスク名");
  await taskTitle.fill(`下書き ${tag}`);
  await page.getByRole("tab", { name: "タスク", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "繰返し" })).toBeFocused();
  await expect(page.getByRole("tab", { name: "繰返し" })).toHaveAttribute("aria-selected", "true");
  const routineTitle = routinesPanel(page).getByLabel("繰返しの名前");
  await routineTitle.fill(`下書きの繰返し ${tag}`);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "タスク", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(taskTitle).toHaveValue(`下書き ${tag}`);

  // An expired session keeps both drafts through one login in the page.
  await page.context().clearCookies();
  await tasksPanel(page).getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await signIn(page);
  await expect(taskTitle).toHaveValue(`下書き ${tag}`);
  await page.getByRole("tab", { name: "繰返し" }).click();
  await expect(routineTitle).toHaveValue(`下書きの繰返し ${tag}`);
  await page.getByRole("tab", { name: "タスク", exact: true }).click();

  // Enter in the title adds the Task once; the next form starts only on request, with focus in its title.
  const sent: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") sent.push(request.postData() ?? ""); });
  await taskTitle.focus();
  await page.keyboard.press("Enter");
  await expect(tasksPanel(page).getByText(`「下書き ${tag}」を追加しました。`)).toBeVisible();
  await page.keyboard.press("Enter");
  expect(sent).toHaveLength(1);
  await tasksPanel(page).getByRole("button", { name: "続けて追加する" }).focus();
  await page.keyboard.press("Enter");
  await expect(taskTitle).toBeFocused();
  await expect(taskTitle).toHaveValue("");
  await expectNoHorizontalOverflow(page, "/manage/tasks after add 390");
});

test("a weekly Routine with a schedule makes four weeks of plans; a time change moves the unused ones and keeps a recorded one; pausing cancels them", async ({ page }) => {
  test.setTimeout(120_000);
  // Occurrences are created from the server's real today, four weeks ahead: this story uses real dates in Tokyo.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date()), tomorrow = plusDays(today, 1);
  const names = "日月火水木金土", title = `朝の散歩 ${tag}`;
  await useSession(page);
  await page.goto(`/manage/tasks?${tz}`);
  await page.getByRole("tab", { name: "繰返し" }).click();
  const panel = routinesPanel(page);
  const counts = await measure(page, "routine-with-schedule", ["routine.create"], async () => {
    await panel.getByLabel("繰返しの名前").fill(title);
    await panel.getByLabel(names[weekday(tomorrow)], { exact: true }).check();
    await panel.getByLabel("開始日").fill(today);
    await panel.getByLabel("曜日ごとの回を予定として作る（4週間先まで）").check();
    await panel.getByLabel("開始時刻").fill("07:00");
    await panel.getByLabel("長さ（分）").fill("30");
    await panel.getByRole("button", { name: "繰返しを追加" }).click();
    await expect(panel.getByRole("link", { name: "追加した繰返しを開く" })).toBeVisible();
  });
  expect(counts).toMatchObject({ confirmations: 1, page_transitions: 0 });
  await panel.getByRole("link", { name: "追加した繰返しを開く" }).click();
  await expect(page).toHaveURL(/\/records\/routine\//);
  const id = idFrom(page);
  await expect(page.getByTestId("routine-schedule")).toHaveText("07:00から30分・予定（時間を確保する）");
  const list = page.getByTestId("routine-occurrences").getByRole("listitem");
  await expect(list).toHaveCount(4);
  await expect(list.first()).toContainText(jp(tomorrow));

  // Record an actual from the first occurrence: it is used, and a time change keeps it.
  const before = (await api<RoutineBody & { occurrences: { ref: Ref; occurrence_on: string; start: string }[] }>(page, `/api/lp2/routines?id=${id}&as_of=${today}`)).occurrences;
  const firstPlan = await api<{ refs: Ref[] }>(page, `/api/lp2/schedules?id=${before[0].ref.id}`);
  await command(page, "activity.record_from_schedule", { schedule: firstPlan.refs[0], changes: {} });
  await page.reload();
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("開始時刻").fill("06:30");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /^予定/ })).toContainText("06:30から30分");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("予定は、これからのまだ使っていない回だけが新しい内容になります。")).toBeVisible();
  const after = (await api<RoutineBody & { occurrences: { ref: Ref; occurrence_on: string; start: string }[] }>(page, `/api/lp2/routines?id=${id}&as_of=${today}`)).occurrences;
  expect(after[0].ref.id).toBe(before[0].ref.id);
  expect(after[0].start.slice(11, 16)).toBe("07:00");
  expect(after.slice(1).every(o => o.start.slice(11, 16) === "06:30" && !before.some(b => b.ref.id === o.ref.id))).toBe(true);
  // The occurrence's own page names its Routine.
  await page.getByTestId("routine-occurrences").getByRole("link").nth(1).click();
  await expect(page.getByTestId("plan-routine")).toContainText("繰返しの");
  await page.goBack();

  // Pausing cancels the unused future occurrences; the recorded one stays.
  await page.getByRole("button", { name: "休止する" }).click();
  await page.getByRole("button", { name: "この日から休止する" }).click();
  await expect(list).toHaveCount(1);
  await expect(list.first()).toContainText(jp(tomorrow));
});
