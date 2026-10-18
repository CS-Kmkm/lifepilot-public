import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

// Goal and Procedure screens on the actual API with synthetic records. Only the unknown-outcome and
// session-expiry stories control one Command answer; every other fact is read from the server.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 9);
const base = Date.UTC(2120, 0, 1) + Math.floor(Math.random() * 20_000) * 86_400_000;
const day = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
type Ref = { type: string; id: string; revision: number };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("pageerror", error => errors.push(error.message));
});
test.afterEach(({ page }) => { expect(pageErrors.get(page) ?? [], "uncaught browser errors").toEqual([]); });

let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
}
async function send(page: Page, kind: string, payload: Record<string, unknown>) {
  return page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
}
async function command(page: Page, kind: string, payload: Record<string, unknown>): Promise<Json> {
  const response = await send(page, kind, payload);
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return response.json();
}
async function read(page: Page, url: string): Promise<Json> {
  const response = await page.request.get(url);
  expect(response.status(), url).toBe(200);
  return response.json();
}
const goalFields = { note: "", state: "active", achieved_on: null, target_on: null, measure_unit: null, target_quantity: null, domains: [] };
const createGoal = (page: Page, fields: Record<string, unknown>) => command(page, "goal.create", { goal_kind: "achievement", ...fields });
const goalDetail = (page: Page, id: string) => read(page, `/api/lp2/goals?id=${id}`);
const procedureDetail = (page: Page, id: string) => read(page, `/api/lp2/procedures?id=${id}`);
async function createTask(page: Page, title: string): Promise<string> { return (await command(page, "task.create", { title })).task_id; }
async function taskAction(page: Page, kind: "task.cancel" | "task.complete", id: string, extra: Record<string, unknown> = {}) {
  const detail = await read(page, `/api/lp2/tasks?id=${id}`);
  return command(page, kind, { task_id: id, expected_revisions: detail.refs, ...extra });
}
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}
async function press(page: Page, target: Locator, key: "Enter" | "Space") {
  await target.focus();
  await page.keyboard.press(key);
}
const commandRequest = (page: Page) => page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
/** Loads further picker pages until the control for a Task appears; the name filter narrows only what is loaded. */
async function findInPicker(picker: Locator, control: Locator) {
  const more = picker.getByRole("button", { name: "さらに表示", exact: true });
  for (let attempt = 0; attempt < 80; attempt++) {
    await expect(control.or(more).first()).toBeVisible();
    if (await control.isVisible()) return;
    await more.click();
  }
  throw new Error("the Task never appeared in the picker");
}
/** The n-th Sunday (1-based) of a month, as a local date. */
function sunday(year: number, month: number, n: number) {
  const first = new Date(Date.UTC(year, month, 1)), offset = (7 - first.getUTCDay()) % 7;
  return new Date(Date.UTC(year, month, 1 + offset + (n - 1) * 7)).toISOString().slice(0, 10);
}

test("unknown is not zero: no share without a unit, target or progress; an explicit 0 and over 100% never achieve the Goal", async ({ page }) => {
  await useSession(page);
  await page.goto("/manage/goals");
  await expect(page.getByRole("heading", { name: "目標", level: 1 })).toBeVisible();
  const baseline = (await read(page, "/api/lp2/goals?status=active&limit=1")).total_count as number;
  const create = page.getByTestId("goal-create");
  const title = `読書 ${tag}`;
  await create.getByLabel("目標の名前").fill(title);
  await create.getByRole("radio", { name: "達成（到達したい量や状態）" }).check();
  await create.getByText("単位・目標量・目標日・領域・メモ（任意）").click();
  await create.getByLabel("単位（任意）").fill("ページ");
  // A target of 0 is refused; an empty target is "not set", never zero.
  await create.getByLabel("目標量（任意）").fill("0");
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByLabel("目標量（任意）")).toHaveAttribute("aria-invalid", "true");
  await expect(create.getByLabel("目標量（任意）")).toHaveAccessibleDescription(/目標量は0より大きい数/);
  await create.getByLabel("目標量（任意）").fill("1,5");
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByLabel("目標量（任意）")).toHaveAttribute("aria-invalid", "true");
  await create.getByLabel("目標量（任意）").fill("１，２３４．５");
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByTestId("create-summary")).toContainText("1,234.5ページ");
  await create.getByRole("button", { name: "入力に戻る" }).click();
  if (!await create.getByLabel("目標量（任意）").isVisible()) await create.getByText("単位・目標量・目標日・領域・メモ（任意）").click();
  await create.getByLabel("目標量（任意）").fill("１００");
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByTestId("create-summary")).toContainText("100ページ");
  await create.getByRole("button", { name: "この内容で作成" }).click();
  await expect(create.getByRole("heading", { name: "目標を作成しました" })).toBeVisible();
  // The finished form stays finished until another one is asked for.
  await expect(create.getByLabel("目標の名前")).toHaveCount(0);
  await expect(page.getByTestId("goals-list").getByTestId("page-count")).toContainText(`全${baseline + 1}件`);
  await create.getByRole("link", { name: "作成した目標を開く" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(title);
  await expect(page.getByTestId("goal-latest")).toHaveText("「ページ」の確認済みの進捗はまだありません");
  await expect(page.getByTestId("goal-percentage")).toContainText("0%ではありません");

  // Progress left empty is not recorded as 0.
  const progress = page.getByTestId("goal-progress");
  await progress.getByRole("button", { name: "進捗を記録" }).click();
  const add = page.getByTestId("progress-add");
  await expect(add.getByRole("heading", { name: "進捗を記録" })).toBeFocused();
  await add.getByLabel("観測した日").fill(day(1));
  await add.getByRole("button", { name: "内容を確認" }).click();
  await expect(add.getByLabel("到達した量")).toHaveAccessibleDescription(/0にはしません/);
  // An explicit 0 is a fact and gives 0%.
  await add.getByLabel("到達した量").fill("0");
  await add.getByRole("button", { name: "内容を確認" }).click();
  await add.getByRole("button", { name: "この進捗を記録" }).click();
  await expect(page.getByTestId("goal-percentage")).toHaveText("0%");
  await progress.getByRole("button", { name: "進捗を記録" }).click();
  await page.getByTestId("progress-add").getByLabel("観測した日").fill(day(2));
  await page.getByTestId("progress-add").getByLabel("到達した量").fill("120");
  await page.getByTestId("progress-add").getByRole("button", { name: "内容を確認" }).click();
  await page.getByTestId("progress-add").getByRole("button", { name: "この進捗を記録" }).click();
  await expect(page.getByTestId("goal-latest")).toContainText("120ページ");
  await expect(page.getByTestId("goal-percentage")).toHaveText("120%");
  await expect(page.getByTestId("goal-over-target")).toBeVisible();
  await expect(page.getByTestId("goal-state")).toHaveText("取り組み中");
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  expect((await goalDetail(page, id)).goal).toMatchObject({ state: "active", achieved_on: null });

  // No unit: nothing is compared. Maintenance and protection never get a share, even with a target.
  const bare = await createGoal(page, { title: `単位なし ${tag}` });
  await page.goto(`/records/goal/${bare.goal_id}`);
  await expect(page.getByTestId("goal-latest")).toHaveText("単位が未設定のため比べていません");
  await expect(page.getByTestId("goal-percentage")).toHaveText("単位が未設定のため、割合は出しません。");
  for (const kind of ["maintenance", "protection"]) {
    const kept = await createGoal(page, { title: `${kind} ${tag}`, goal_kind: kind, measure_unit: "日", target_quantity: 30 });
    await command(page, "goal.progress.create", { goal_id: kept.goal_id, expected_revisions: kept.refs, recorded_on: day(3), value: 45, unit: "日" });
    await page.goto(`/records/goal/${kept.goal_id}`);
    await expect(page.getByTestId("goal-latest")).toContainText("45日");
    await expect(page.getByTestId("goal-percentage")).toHaveText("維持・保護の目標には割合を出しません");
    await expect(page.getByTestId("goal-percentage")).not.toContainText("%");
  }
});

test("a full Goal correction keeps observations in their old unit; set_state asks for the achievement date or unknown", async ({ page }) => {
  page.on("dialog", dialog => void dialog.accept());
  await useSession(page);
  const goal = await createGoal(page, { title: `走る ${tag}`, measure_unit: "km", target_quantity: 10, target_on: day(40), domains: ["exercise"] });
  await command(page, "goal.progress.create", { goal_id: goal.goal_id, expected_revisions: goal.refs, recorded_on: day(4), value: 3, unit: "km" });
  await page.goto(`/records/goal/${goal.goal_id}`);
  await expect(page.getByTestId("goal-percentage")).toHaveText("30%");
  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = page.getByTestId("goal-correct");
  await expect(correct.getByRole("heading", { name: "目標を訂正" })).toBeFocused();
  await correct.getByLabel("単位（任意）").fill("マイル");
  await correct.getByLabel("目標量（任意）").fill("6");
  await correct.getByRole("group", { name: "目標日" }).getByRole("radio", { name: "目標日なし" }).check();
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(correct.getByTestId("goal-unit-note")).toContainText("これまでの進捗は記録した単位のまま残ります");
  await expect(correct.getByRole("row", { name: /目標日/ })).toContainText("目標日なし");
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("goal-message")).toBeVisible();
  const corrected = (await goalDetail(page, goal.goal_id)).goal;
  expect(corrected).toMatchObject({ measure_unit: "マイル", target_quantity: 6, target_on: null, domains: ["exercise"] });
  // The km observation stays km, outside the comparison.
  const row = page.getByTestId("progress-row").filter({ hasText: "3km" });
  await expect(row).toContainText("目標の単位と違う（比較に使いません）");
  await expect(page.getByTestId("goal-percentage")).toContainText("比べられる進捗がまだない");
  await row.getByRole("button", { name: "訂正" }).click();
  const edit = page.getByTestId("progress-edit");
  await expect(edit.getByTestId("progress-old-unit")).toBeVisible();
  await edit.getByLabel("到達した量").fill("4");
  await edit.getByRole("button", { name: "変更内容を確認" }).click();
  await edit.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("progress-row").filter({ hasText: "4km" })).toBeVisible();
  // A new observation must use the Goal's current unit.
  await page.getByTestId("goal-progress").getByRole("button", { name: "進捗を記録" }).click();
  const add = page.getByTestId("progress-add");
  await add.getByLabel("観測した日").fill(day(5));
  await add.getByLabel("到達した量").fill("2");
  await add.getByLabel("単位", { exact: true }).fill("km");
  await add.getByRole("button", { name: "内容を確認" }).click();
  await expect(add.getByLabel("単位", { exact: true })).toHaveAccessibleDescription(/目標の単位「マイル」と一致させてください/);
  await add.getByRole("button", { name: "やめる" }).click();
  await expect(page.getByRole("button", { name: "進捗を記録" })).toBeFocused();

  await page.getByRole("button", { name: "状態を変える" }).click();
  const state = page.getByTestId("goal-state-panel");
  await state.getByRole("radio", { name: "達成", exact: true }).check();
  await state.getByRole("button", { name: "変更内容を確認" }).click();
  // Nothing is chosen for the person: neither today nor unknown.
  await expect(state.getByRole("radio", { name: "達成日は不明" })).toHaveAccessibleDescription(/達成日を「日付を指定」で入力するか/);
  await state.getByRole("radio", { name: "達成日は不明" }).check();
  await state.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(state.getByRole("row", { name: /達成日/ })).toContainText("達成日は不明");
  await state.getByRole("button", { name: "この状態にする" }).click();
  await expect(page.getByTestId("goal-state")).toHaveText("達成");
  await expect(page.getByTestId("goal-achieved")).toHaveText("達成日は不明");
  expect((await goalDetail(page, goal.goal_id)).goal).toMatchObject({ state: "achieved", achieved_on: null, measure_unit: "マイル" });
});

test("over 30 linked Tasks: the editor keeps unseen and cancelled links, and Task, milestone and Goal states stay independent", async ({ page }) => {
  test.setTimeout(180_000);
  await useSession(page);
  const titles = Array.from({ length: 33 }, (_, n) => `関連 ${tag} ${String(n).padStart(2, "0")}`);
  const ids: string[] = [];
  for (const title of titles) ids.push(await createTask(page, title));
  const goal = await createGoal(page, { title: `たくさんのタスク ${tag}` });
  await command(page, "goal.set_tasks", { goal_id: goal.goal_id, tasks: ids.map(id => ({ type: "task", id, revision: 1 })), expected_revisions: [...goal.refs, ...ids.map(id => ({ type: "task", id, revision: 1 }))] });
  await taskAction(page, "task.cancel", ids[0]);
  await taskAction(page, "task.complete", ids[1], { completed_on: day(6) });
  const extra = `追加 ${tag}`, extraId = await createTask(page, extra);

  await page.goto(`/records/goal/${goal.goal_id}`);
  const section = page.getByTestId("goal-tasks");
  await expect(section.getByTestId("page-count")).toHaveText("全33件のうち30件の関連するタスクを表示しています。");
  await section.getByRole("button", { name: "さらに表示" }).click();
  await expect(section.getByTestId("page-count")).toHaveText("全33件の関連するタスク");
  await expect(section.getByTestId("goal-task-row").filter({ hasText: titles[0] })).toContainText("取消済み");

  await section.getByRole("button", { name: "関連を編集" }).click();
  const editor = page.getByTestId("goal-tasks-edit");
  await expect(editor.getByRole("heading", { name: "関連するタスクを編集" })).toBeFocused();
  await expect(editor.getByTestId("goal-tasks-counts")).toContainText("関連中のタスク33件");
  await expect(editor.getByTestId("goal-tasks-counts")).toContainText("名前を読み込めたのは33件");
  await editor.getByRole("button", { name: new RegExp(`^外す.*${escape(titles[5])}$`) }).click();
  const picker = editor.getByTestId("goal-tasks-pick-picker");
  await picker.getByLabel("タスク名で絞り込む").fill(extra);
  await picker.getByLabel("タスク名で絞り込む").press("Enter");
  await expect(editor.getByRole("heading", { name: "関連するタスクを編集", exact: true })).toBeVisible();
  await expect(editor.getByRole("button", { name: "変更内容を確認", exact: true })).toBeVisible();
  const box = picker.getByRole("checkbox", { name: new RegExp(escape(extra)) });
  await findInPicker(picker, box);
  await box.check();
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(editor.getByRole("row", { name: /外すタスク/ })).toContainText(titles[5]);
  await expect(editor.getByRole("row", { name: /追加するタスク/ })).toContainText(extra);
  await expect(editor.getByRole("row", { name: /関連するタスクの数/ })).toContainText("33件");
  const sent = commandRequest(page);
  await editor.getByRole("button", { name: "この内容で関連を更新" }).click();
  const body = JSON.parse((await sent).postData()!);
  expect(body.kind).toBe("goal.set_tasks");
  // Every previous link (cancelled and beyond the first page too), the new Task, and the Goal.
  expect(body.payload.expected_revisions).toHaveLength(35);
  expect(body.payload.tasks.map((ref: Ref) => ref.id).sort()).toEqual([...ids.filter(id => id !== ids[5]), extraId].sort());
  await expect(page.getByTestId("goal-message")).toContainText("タスクの関連を更新しました");
  const after = await read(page, `/api/lp2/goal-tasks?goal_id=${goal.goal_id}&status=all&limit=100`);
  expect(after.total_count).toBe(33);
  const linked = after.items.map((task: Ref) => task.id);
  expect(linked).toContain(ids[0]);
  expect(linked).toContain(ids[1]);
  expect(linked).toContain(extraId);
  expect(linked).not.toContain(ids[5]);
  // A completed Task does not achieve the Goal; neither does a reached milestone.
  await page.getByTestId("goal-milestones").getByRole("button", { name: "節目を追加" }).click();
  const milestone = page.getByTestId("milestone-add");
  await milestone.getByLabel("節目の名前").fill(`半分 ${tag}`);
  await milestone.getByRole("radio", { name: "到達", exact: true }).check();
  await milestone.getByRole("button", { name: "内容を確認" }).click();
  await expect(milestone.getByRole("radio", { name: "到達日は不明" })).toHaveAccessibleDescription(/到達日を「日付を指定」で入力するか/);
  await milestone.getByRole("radio", { name: "到達日は不明" }).check();
  await milestone.getByRole("button", { name: "内容を確認" }).click();
  await milestone.getByRole("button", { name: "この節目を追加" }).click();
  await expect(page.getByTestId("milestone-row").filter({ hasText: `半分 ${tag}` })).toContainText("到達（到達日は不明）");
  await expect(page.getByTestId("goal-state")).toHaveText("取り組み中");
  expect((await goalDetail(page, goal.goal_id)).goal.state).toBe("active");
  expect((await read(page, `/api/lp2/tasks?id=${ids[1]}`)).task.state).toBe("completed");
});

test("a chosen Task changed meanwhile is read again by id and adopted only by an explicit compare; a stale Goal correction is compared again", async ({ page }) => {
  await useSession(page);
  const linked = await createTask(page, `既存 ${tag}`), chosen = `新しく選ぶ ${tag}`, chosenId = await createTask(page, chosen);
  const goal = await createGoal(page, { title: `古い参照 ${tag}` });
  await command(page, "goal.set_tasks", { goal_id: goal.goal_id, tasks: [{ type: "task", id: linked, revision: 1 }], expected_revisions: [...goal.refs, { type: "task", id: linked, revision: 1 }] });
  await page.goto(`/records/goal/${goal.goal_id}`);
  await page.getByRole("button", { name: "関連を編集" }).click();
  const editor = page.getByTestId("goal-tasks-edit");
  const picker = editor.getByTestId("goal-tasks-pick-picker");
  await picker.getByLabel("タスク名で絞り込む").fill(chosen);
  const box = picker.getByRole("checkbox", { name: new RegExp(escape(chosen)) });
  await findInPicker(picker, box);
  await box.check();
  // The chosen Task changes without the Goal changing.
  await taskAction(page, "task.complete", chosenId, { completed_on: day(7) });
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  await editor.getByRole("button", { name: "この内容で関連を更新" }).click();
  await expect(editor.getByRole("alert").filter({ hasText: "最新の版" }).first()).toBeVisible();
  const moved = editor.getByTestId("goal-tasks-moved");
  await expect(moved).toContainText(chosen);
  await expect(editor.getByRole("button", { name: "この内容で関連を更新" })).toBeDisabled();
  await moved.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(moved).toHaveCount(0);
  const sent = commandRequest(page);
  await editor.getByRole("button", { name: "この内容で関連を更新" }).click();
  expect(JSON.parse((await sent).postData()!).payload.tasks).toContainEqual({ type: "task", id: chosenId, revision: 2 });
  await expect(page.getByTestId("goal-message")).toContainText("タスクの関連を更新しました");

  // Another operation corrects the Goal while this correction is open.
  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = page.getByTestId("goal-correct");
  await correct.getByLabel("目標の名前").fill(`古い参照（訂正） ${tag}`);
  const current = (await goalDetail(page, goal.goal_id));
  await command(page, "goal.correct", { ...goalFields, title: current.goal.title, goal_kind: "achievement", note: "ほかの画面で変更", goal_id: goal.goal_id, expected_revisions: current.refs });
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await correct.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await correct.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  // The comparison now shows that this draft would also replace the other note.
  await expect(correct.getByRole("row", { name: /メモ/ })).toContainText("ほかの画面で変更");
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("goal-message")).toContainText("目標を訂正しました");
  expect((await goalDetail(page, goal.goal_id)).goal.title).toBe(`古い参照（訂正） ${tag}`);
});

test("a retired Goal keeps its history: existing children can be corrected, new children and Task changes are closed", async ({ page }) => {
  await useSession(page);
  const goal = await createGoal(page, { title: `使用終了 ${tag}`, measure_unit: "回", target_quantity: 5 });
  const progress = await command(page, "goal.progress.create", { goal_id: goal.goal_id, expected_revisions: goal.refs, recorded_on: day(8), value: 2, unit: "回" });
  const task = await createTask(page, `使用終了のタスク ${tag}`);
  await command(page, "goal.set_tasks", { goal_id: goal.goal_id, tasks: [{ type: "task", id: task, revision: 1 }], expected_revisions: [progress.refs[0], { type: "task", id: task, revision: 1 }] });
  await page.goto(`/records/goal/${goal.goal_id}`);
  await page.getByRole("button", { name: "使用終了にする" }).click();
  const retire = page.getByTestId("goal-retire");
  await expect(retire.getByRole("heading", { name: "この目標を使用終了にしますか？" })).toBeFocused();
  await expect(retire.getByRole("row", { name: /関連するタスク/ })).toContainText("1件のまま残る");
  await retire.getByRole("button", { name: "使用終了にする" }).click();
  await expect(page.getByTestId("goal-retired")).toBeVisible();
  await expect(page.getByTestId("goal-tasks-frozen")).toBeVisible();
  await expect(page.getByRole("button", { name: "進捗を記録" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "節目を追加" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "関連を編集" })).toHaveCount(0);
  await page.getByTestId("progress-row").filter({ hasText: "2回" }).getByRole("button", { name: "訂正" }).click();
  const edit = page.getByTestId("progress-edit");
  await edit.getByLabel("到達した量").fill("3");
  await edit.getByRole("button", { name: "変更内容を確認" }).click();
  await edit.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("progress-row").filter({ hasText: "3回" })).toBeVisible();
  const detail = await goalDetail(page, goal.goal_id);
  expect(detail.goal.status).toBe("cancelled");
  expect(detail.task_link_refs.map((ref: Ref) => ref.id)).toContain(task);
  const refused = await send(page, "goal.progress.create", { goal_id: goal.goal_id, expected_revisions: detail.refs, recorded_on: day(9), value: 4, unit: "回" });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).code).toBe("planning_conflict");
});

test("a picked Task cancelled during confirmation stays blocked after compare until the invalid addition is removed", async ({ page }) => {
  await useSession(page);
  const invalidTitle = `確認中に取消 ${tag}`, validTitle = `残す追加 ${tag}`;
  const invalidId = await createTask(page, invalidTitle), validId = await createTask(page, validTitle);
  const goal = await createGoal(page, { title: `再比較後の検証 ${tag}` });
  await page.goto(`/records/goal/${goal.goal_id}`);
  await page.getByRole("button", { name: "関連を編集" }).click();
  const editor = page.getByTestId("goal-tasks-edit"), picker = editor.getByTestId("goal-tasks-pick-picker");
  for (const title of [invalidTitle, validTitle]) {
    await picker.getByLabel("タスク名で絞り込む").fill(title);
    const box = picker.getByRole("checkbox", { name: new RegExp(escape(title)) });
    await findInPicker(picker, box);
    await box.check();
  }
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  await taskAction(page, "task.cancel", invalidId);
  await editor.getByRole("button", { name: "この内容で関連を更新" }).click();
  const moved = editor.getByTestId("goal-tasks-moved");
  await expect(moved).toContainText("取消済み");
  await moved.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(editor.getByRole("heading", { name: "関連の変更の確認", exact: true })).toBeVisible();
  await expect(editor.getByRole("alert").filter({ hasText: "新しく関連付けられません" })).toContainText(invalidTitle);
  await expect(editor.getByRole("button", { name: "この内容で関連を更新" })).toBeDisabled();
  expect((await goalDetail(page, goal.goal_id)).tasks.total_count).toBe(0);
  await editor.getByRole("button", { name: "入力に戻る" }).click();
  await editor.getByRole("button", { name: new RegExp(`^追加をやめる.*${escape(invalidTitle)}$`) }).click();
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(editor.getByRole("button", { name: "この内容で関連を更新" })).toBeEnabled();
  await editor.getByRole("button", { name: "この内容で関連を更新" }).click();
  await expect(page.getByTestId("goal-message")).toContainText("タスクの関連を更新しました");
  expect((await goalDetail(page, goal.goal_id)).tasks.items.map((task: Ref) => task.id)).toEqual([validId]);
});

test("progress history pages count every match, and cancelled observations stay visible as history", async ({ page }) => {
  test.setTimeout(120_000);
  await useSession(page);
  const goal = await createGoal(page, { title: `回数 ${tag}`, measure_unit: "回", target_quantity: 100 });
  let refs: Ref[] = goal.refs, last: Json = null;
  for (let n = 0; n < 35; n++) {
    last = await command(page, "goal.progress.create", { goal_id: goal.goal_id, expected_revisions: [refs[0]], recorded_on: day(10 + n), value: n, unit: "回" });
    refs = last.refs;
  }
  const progressId = last.progress_id as string;
  const child = await read(page, `/api/lp2/goal-progress?id=${progressId}`);
  await command(page, "goal.progress.cancel", { progress_id: progressId, expected_revisions: child.refs });
  await page.goto(`/records/goal/${goal.goal_id}`);
  const section = page.getByTestId("goal-progress");
  await expect(section.getByTestId("page-count")).toHaveText("全34件のうち30件の進捗を表示しています。");
  await section.getByRole("button", { name: "さらに表示" }).click();
  await expect(section.getByTestId("page-count")).toHaveText("全34件の進捗");
  await expect(section.getByTestId("progress-row")).toHaveCount(34);
  // The latest comparable observation is the latest active one by date.
  await expect(page.getByTestId("goal-latest")).toContainText("33回");
  await section.getByLabel("表示", { exact: true }).selectOption("cancelled");
  await expect(section.getByTestId("page-count")).toHaveText("全1件の進捗");
  await expect(section.getByTestId("progress-row")).toContainText("取消済み");
  await section.getByLabel("表示", { exact: true }).selectOption("all");
  await expect(section.getByTestId("page-count")).toHaveText("全35件のうち30件の進捗を表示しています。");
});

test("Procedure deadlines: instant with an explicit repeated wall time round-trips its offset; date, unknown and none stay what they are", async ({ page }) => {
  page.on("dialog", dialog => void dialog.accept());
  await useSession(page);
  const year = 2120 + Math.floor(Math.random() * 70);
  await page.goto("/manage/procedures");
  await expect(page.getByRole("heading", { name: "手続き", level: 1 })).toBeVisible();
  const create = page.getByTestId("procedure-create");
  const title = `転出届 ${tag}`;
  await create.getByLabel("手続きの名前").fill(title);
  await create.getByText("受付番号・期限・領域・メモ（任意）").click();
  await create.getByLabel("受付番号など（任意）").fill(`A-${tag}`);
  await create.getByRole("radio", { name: "日時まで" }).check();
  // A wall time skipped by the spring transition is refused.
  await create.getByLabel("期限の日付（現地）").fill(sunday(year, 2, 2));
  await create.getByLabel("期限の時刻（現地）").fill("02:30");
  await create.getByLabel("タイムゾーン").fill("");
  await create.getByLabel("タイムゾーン").pressSequentially("America/New_Yor");
  await expect(create.getByLabel("手続きの名前")).toHaveValue(title);
  await expect(create.getByLabel("タイムゾーン")).toHaveValue("America/New_Yor");
  await create.getByLabel("タイムゾーン").pressSequentially("k");
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByLabel("期限の日付（現地）")).toHaveAccessibleDescription(/時刻の切替で存在しません/);
  // A repeated one is chosen explicitly.
  await create.getByLabel("期限の日付（現地）").fill(sunday(year, 10, 1));
  await create.getByLabel("期限の時刻（現地）").fill("01:30");
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByLabel("期限の日付（現地）")).toHaveAccessibleDescription(/2回あります/);
  await create.getByRole("radio", { name: /遅い方（UTC-05:00）/ }).check();
  await create.getByRole("button", { name: "内容を確認" }).click();
  await expect(create.getByTestId("create-summary")).toContainText("01:30まで（America/New_York、UTC-05:00）");
  await create.getByRole("button", { name: "この内容で作成" }).click();
  await create.getByRole("link", { name: "作成した手続きを開く" }).click();
  await expect(page.getByTestId("procedure-deadline")).toContainText("01:30まで（America/New_York、UTC-05:00）");
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  expect((await procedureDetail(page, id)).procedure.deadline).toEqual({ kind: "instant", due_at: `${sunday(year, 10, 1)}T01:30:00-05:00`, timezone: "America/New_York" });

  // Reopening the correction keeps the later occurrence; changing to a date adds no time.
  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = page.getByTestId("procedure-correct");
  await expect(correct.getByRole("radio", { name: /遅い方（UTC-05:00）/ })).toBeChecked();
  await correct.getByRole("radio", { name: "日付まで" }).check();
  await correct.getByLabel("期限の日付", { exact: true }).fill(day(20));
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(correct.getByRole("row", { name: /期限/ })).toContainText("（時刻なし）");
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("procedure-deadline")).toContainText("（時刻なし）");
  expect((await procedureDetail(page, id)).procedure.deadline).toEqual({ kind: "date", due_on: day(20) });

  const unknown = await command(page, "procedure.create", { title: `期限不明 ${tag}`, deadline: { kind: "unknown" } });
  await page.goto(`/records/procedure/${unknown.procedure_id}`);
  await expect(page.getByTestId("procedure-deadline")).toHaveText("期限はあるが日付は不明");
  const none = await command(page, "procedure.create", { title: `期限なし ${tag}` });
  await page.goto(`/records/procedure/${none.procedure_id}`);
  await expect(page.getByTestId("procedure-deadline")).toHaveText("期限なし");
});

test("a Procedure completed externally keeps its pending steps; dates are explicit and in order; equal positions keep the Query order", async ({ page }) => {
  await useSession(page);
  const procedure = await command(page, "procedure.create", { title: `補助金の申請 ${tag}` });
  let parent: Ref = procedure.refs[0];
  for (const [title, position] of [[`書類 ${tag}`, 10], [`写し ${tag}`, 10], [`下書き ${tag}`, 5]] as const) {
    parent = (await command(page, "procedure.step.create", { procedure_id: procedure.procedure_id, expected_revisions: [parent], title, position })).refs[0];
  }
  const order = (await read(page, `/api/lp2/procedure-steps?procedure_id=${procedure.procedure_id}`)).items.map((step: { title: string }) => step.title);
  expect(order[0]).toBe(`下書き ${tag}`);
  await page.goto(`/records/procedure/${procedure.procedure_id}`);
  await expect(page.getByTestId("step-row")).toHaveCount(3);
  for (const [n, title] of order.entries()) await expect(page.getByTestId("step-row").nth(n)).toContainText(title);

  await page.getByRole("button", { name: "状態を変える" }).click();
  const panel = page.getByTestId("procedure-state-panel");
  await expect(panel.getByRole("heading", { name: "外部での状態を変える" })).toBeFocused();
  await panel.getByRole("radio", { name: "完了", exact: true }).check();
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(panel.getByRole("radio", { name: "提出日は不明・記録しない" })).toHaveAccessibleDescription(/提出日を「日付を指定」で入力するか/);
  await expect(panel.getByRole("radio", { name: "完了日は不明" })).toHaveAccessibleDescription(/完了日を「日付を指定」で入力するか/);
  await panel.getByRole("group", { name: "提出日", exact: true }).getByRole("radio", { name: "日付を指定" }).check();
  await panel.getByLabel("提出日（日付）").fill(day(30));
  await panel.getByRole("group", { name: "完了日", exact: true }).getByRole("radio", { name: "日付を指定" }).check();
  await panel.getByLabel("完了日（日付）").fill(day(29));
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(panel.getByLabel("完了日（日付）")).toHaveAccessibleDescription(/提出日と同じ日かそれより後/);
  await panel.getByRole("radio", { name: "完了日は不明" }).check();
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(panel.getByTestId("procedure-complete-pending")).toContainText("未確認のステップが3件");
  await panel.getByRole("button", { name: "この状態にする" }).click();
  await expect(page.getByTestId("procedure-state")).toHaveText("完了");
  await expect(page.getByTestId("procedure-completed")).toHaveText("完了日は不明");
  await expect(page.getByTestId("procedure-pending-steps")).toContainText("3件が未確認");
  const detail = await procedureDetail(page, procedure.procedure_id);
  expect(detail.procedure).toMatchObject({ state: "completed", submitted_on: day(30), completed_on: null });
  expect(detail.steps.items.every((step: { state: string }) => step.state === "pending")).toBe(true);
});

test("a cancelled Procedure keeps steps, Tasks and history; an existing step is corrected, a new step is refused", async ({ page }) => {
  await useSession(page);
  const task = await createTask(page, `書類のタスク ${tag}`);
  const procedure = await command(page, "procedure.create", { title: `解約 ${tag}` });
  const step = await command(page, "procedure.step.create", { procedure_id: procedure.procedure_id, expected_revisions: [procedure.refs[0], { type: "task", id: task, revision: 1 }], title: `解約書 ${tag}`, position: 1, task: { type: "task", id: task, revision: 1 } });
  await page.goto(`/records/procedure/${procedure.procedure_id}`);
  await expect(page.getByTestId("step-task")).toContainText(`書類のタスク ${tag}`);
  await page.getByRole("button", { name: "取消する" }).click();
  const cancel = page.getByTestId("procedure-cancel");
  await expect(cancel.getByRole("row", { name: /有効なステップ/ })).toContainText("1件のまま残る");
  await cancel.getByRole("button", { name: "手続きを取消する" }).click();
  await expect(page.getByTestId("procedure-cancelled")).toBeVisible();
  await expect(page.getByRole("button", { name: "ステップを追加" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "状態を変える" })).toHaveCount(0);
  await page.getByTestId("step-row").getByRole("button", { name: "訂正" }).click();
  const edit = page.getByTestId("step-edit");
  await edit.getByLabel("ステップの名前").fill(`解約書（控え） ${tag}`);
  await edit.getByLabel("表示順", { exact: true }).fill("１２");
  await edit.getByRole("button", { name: "変更内容を確認" }).click();
  await edit.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("step-row")).toContainText(`解約書（控え） ${tag}`);
  await expect(page.getByTestId("step-task")).toContainText(`書類のタスク ${tag}`);
  const detail = await procedureDetail(page, procedure.procedure_id);
  expect(detail.procedure.status).toBe("cancelled");
  expect(detail.steps.items[0]).toMatchObject({ id: step.step_id, position: 12, task: { id: task } });
  const refused = await send(page, "procedure.step.create", { procedure_id: procedure.procedure_id, expected_revisions: detail.refs, title: `追加 ${tag}`, position: 2 });
  expect(refused.status()).toBe(409);
});

test("an unknown create outcome resends the identical bytes once; an expired session keeps the checked draft", async ({ page }) => {
  await useSession(page);
  await page.goto("/manage/goals");
  const create = page.getByTestId("goal-create");
  const title = `再送 ${tag}`;
  await create.getByLabel("目標の名前").fill(title);
  await create.getByRole("radio", { name: "保護（守りたい状態）" }).check();
  await create.getByText("単位・目標量・目標日・領域・メモ（任意）").click();
  await create.getByRole("checkbox", { name: "衣服" }).check();
  await create.getByRole("button", { name: "内容を確認" }).click();
  const bodies: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") bodies.push(request.postData() ?? ""); });
  // The first send reaches the server, but its answer is lost.
  await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await create.getByRole("button", { name: "この内容で作成" }).click();
  await expect(create.getByRole("alert").filter({ hasText: "保存できたか確認できません" })).toBeVisible();
  await expect(create.getByRole("button", { name: "入力に戻る" })).toBeDisabled();
  await create.getByRole("button", { name: "同じ操作で再試行" }).click();
  await expect(create.getByRole("heading", { name: "目標を作成しました" })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  let matches = 0, cursor: string | null = null;
  for (let pageNo = 0; pageNo < 100; pageNo++) {
    const list: Json = await read(page, `/api/lp2/goals?status=all&goal_kind=protection&domain=wardrobe&limit=100${cursor ? `&cursor=${cursor}` : ""}`);
    matches += list.items.filter((goal: { title: string }) => goal.title === title).length;
    cursor = list.has_more ? list.next_cursor : null;
    if (!cursor) break;
  }
  expect(matches).toBe(1);

  await page.goto("/manage/procedures");
  const procedure = page.getByTestId("procedure-create");
  const name = `ログイン切れ ${tag}`;
  await procedure.getByLabel("手続きの名前").fill(name);
  await procedure.getByRole("button", { name: "内容を確認" }).click();
  const sent: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") sent.push(request.postData() ?? ""); });
  // Refused before any work, as an expired session would be.
  await page.route("**/api/lp2/commands", route => route.fulfill({ status: 401, json: { code: "unauthenticated", message: "ログインが必要です。" } }), { times: 1 });
  await procedure.getByRole("button", { name: "この内容で作成" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await page.getByLabel("パスワード", { exact: true }).fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByLabel("パスワード", { exact: true })).toBeHidden();
  await expect(procedure.getByTestId("create-summary")).toContainText(name);
  await expect(procedure.getByRole("alert")).toContainText("保存していません");
  await procedure.getByRole("button", { name: "この内容で作成" }).click();
  await expect(procedure.getByRole("heading", { name: "手続きを作成しました" })).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
});

test("removing a cancelled Task warns before saving both Goal and step links", async ({ page }) => {
  await useSession(page);
  const taskId = await createTask(page, `取消済みを外す ${tag}`);
  const taskRef = { type: "task", id: taskId, revision: 1 };
  const goal = await createGoal(page, { title: `関連の確認 ${tag}` });
  await command(page, "goal.set_tasks", { goal_id: goal.goal_id, tasks: [taskRef], expected_revisions: [...goal.refs, taskRef] });
  const procedure = await command(page, "procedure.create", { title: `ステップの関連 ${tag}` });
  const step = await command(page, "procedure.step.create", { procedure_id: procedure.procedure_id, expected_revisions: [...procedure.refs, taskRef], title: `関連を外すステップ ${tag}`, position: 1, task: taskRef });
  await taskAction(page, "task.cancel", taskId);
  await page.goto(`/records/goal/${goal.goal_id}`);
  await page.getByTestId("goal-tasks").getByRole("button", { name: "関連を編集" }).click();
  const editor = page.getByTestId("goal-tasks-edit");
  await editor.getByRole("button", { name: new RegExp(`^外す.*取消済みを外す ${tag}`) }).click();
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(editor.getByTestId("goal-task-remove-warning")).toContainText("外すと再び関連付けられません");
  await expect(editor.getByTestId("goal-task-remove-warning")).toContainText(`取消済みを外す ${tag}`);
  await editor.getByRole("button", { name: "この内容で関連を更新" }).click();
  await expect(page.getByTestId("goal-message")).toContainText("タスクの関連を更新しました");
  expect((await goalDetail(page, goal.goal_id)).task_link_refs.map((ref: Ref) => ref.id)).not.toContain(taskId);
  await page.goto(`/records/procedure/${procedure.procedure_id}`);
  const row = page.locator(`[data-step-id="${step.step_id}"]`);
  await row.getByRole("button", { name: "訂正" }).click();
  const correction = page.getByTestId("step-edit");
  await correction.getByRole("button", { name: "関連付けを外す" }).click();
  await correction.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(correction.getByTestId("step-task-remove-warning")).toContainText(`取消済みのタスク「取消済みを外す ${tag}」`);
  await expect(correction.getByTestId("step-task-remove-warning")).toContainText("再び関連付けられません");
  await correction.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("procedure-message")).toContainText("ステップを訂正しました");
  expect((await read(page, `/api/lp2/procedure-steps?id=${step.step_id}`)).step.task).toBeNull();
  expect((await read(page, `/api/lp2/tasks?id=${taskId}`)).task.status).toBe("cancelled");
});

test("a step with a Task records its check state and cancellation independently using exact refs", async ({ page }) => {
  await useSession(page);
  const taskId = await createTask(page, `独立したタスク ${tag}`), taskRef = { type: "task", id: taskId, revision: 1 };
  const procedure = await command(page, "procedure.create", { title: `独立した確認 ${tag}` });
  const title = `本人の確認 ${tag}`;
  const step = await command(page, "procedure.step.create", { procedure_id: procedure.procedure_id, expected_revisions: [...procedure.refs, taskRef], title, position: 1, task: taskRef });
  await page.goto(`/records/procedure/${procedure.procedure_id}`);
  const row = page.locator(`[data-step-id="${step.step_id}"]`);
  await expect(row.getByRole("button", { name: /確認を記録/ })).toHaveAccessibleName(new RegExp(`^確認を記録\\s*:\\s*${escape(title)}$`));
  await row.getByRole("button", { name: /確認を記録/ }).click();
  const panel = page.getByTestId("step-edit");
  await panel.getByRole("radio", { name: "確認済み", exact: true }).check();
  await panel.getByRole("radio", { name: "確認した日は不明", exact: true }).check();
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  await panel.getByRole("button", { name: "この状態にする" }).click();
  await expect(row.getByTestId("step-state")).toContainText("確認済み（確認した日は不明）");
  expect((await read(page, `/api/lp2/tasks?id=${taskId}`)).task).toMatchObject({ state: "todo", status: "active", revision: 1 });
  await row.getByRole("button", { name: /取消/ }).click();
  await page.getByTestId("step-edit").getByRole("button", { name: "ステップを取消する" }).click();
  await expect(page.getByTestId("procedure-message")).toContainText("ステップを取消しました");
  const final = await read(page, `/api/lp2/procedure-steps?id=${step.step_id}`);
  expect(final.step).toMatchObject({ state: "done", done_on: null, status: "cancelled", task: { id: taskId, state: "todo", status: "active" } });
  expect((await procedureDetail(page, procedure.procedure_id)).procedure.state).toBe("preparing");
});

test("milestone state rebase preserves concurrent metadata and compares only the state command fields", async ({ page }) => {
  await useSession(page);
  const goal = await createGoal(page, { title: `節目の比較 ${tag}` });
  const milestone = await command(page, "goal.milestone.create", { goal_id: goal.goal_id, expected_revisions: goal.refs, title: `元の節目 ${tag}` });
  await page.goto(`/records/goal/${goal.goal_id}`);
  await page.locator(`[data-milestone-id="${milestone.milestone_id}"]`).getByRole("button", { name: /到達を記録/ }).click();
  const panel = page.getByTestId("milestone-edit");
  await panel.getByRole("radio", { name: "到達", exact: true }).check();
  await panel.getByRole("radio", { name: "到達日は不明", exact: true }).check();
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  const before = await read(page, `/api/lp2/goal-milestones?id=${milestone.milestone_id}`);
  const changed = `別の操作の節目 ${tag}`;
  await command(page, "goal.milestone.correct", { milestone_id: milestone.milestone_id, expected_revisions: before.refs, title: changed, note: "残すメモ", target_on: day(90), state: "open", reached_on: null });
  await panel.getByRole("button", { name: "この状態にする" }).click();
  await expect(panel.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await panel.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await panel.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(panel.getByRole("button", { name: "変更内容を確認" })).toBeVisible();
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(panel.getByRole("row", { name: /^名前/ })).toHaveCount(0);
  await expect(panel.getByRole("row", { name: /^メモ/ })).toHaveCount(0);
  await expect(panel.getByRole("row", { name: /^状態/ })).toContainText("到達日は不明");
  await panel.getByRole("button", { name: "この状態にする" }).click();
  await expect(page.getByTestId("goal-message")).toContainText("節目を「到達」にしました");
  expect((await read(page, `/api/lp2/goal-milestones?id=${milestone.milestone_id}`)).milestone).toMatchObject({ title: changed, note: "残すメモ", target_on: day(90), state: "reached", reached_on: null });
});

test("unknown dates whose meanings change are marked as changes and a preparing transition explains the lost submission context", async ({ page }) => {
  await useSession(page);
  const goal = await createGoal(page, { title: `不明の達成日 ${tag}`, state: "achieved", achieved_on: null });
  await page.goto(`/records/goal/${goal.goal_id}`);
  await page.getByRole("button", { name: "状態を変える", exact: true }).click();
  const state = page.getByTestId("goal-state-panel");
  await state.getByRole("radio", { name: "一時停止", exact: true }).check();
  await state.getByRole("button", { name: "変更内容を確認" }).click();
  const achieved = state.getByRole("row", { name: /^達成日/ });
  await expect(achieved).toContainText("達成日は不明");
  await expect(achieved.getByText("変更", { exact: true })).toBeVisible();
  await state.getByRole("button", { name: "この状態にする" }).click();
  await expect(page.getByTestId("goal-state")).toHaveText("一時停止");
  const procedure = await command(page, "procedure.create", { title: `不明の提出日 ${tag}`, state: "submitted", submitted_on: null });
  await page.goto(`/records/procedure/${procedure.procedure_id}`);
  await page.getByRole("button", { name: "状態を変える", exact: true }).click();
  const panel = page.getByTestId("procedure-state-panel");
  await panel.getByRole("radio", { name: "準備中", exact: true }).check();
  await panel.getByRole("button", { name: "変更内容を確認" }).click();
  const submitted = panel.getByRole("row", { name: /^提出日/ });
  await expect(submitted).toContainText("提出日は不明");
  await expect(submitted).toContainText("記録なし");
  await expect(submitted.getByText("変更", { exact: true })).toBeVisible();
  await expect(panel.getByText("過去に提出したことは、この日付欄だけでは残せません。", { exact: false })).toBeVisible();
  await panel.getByRole("button", { name: "この状態にする" }).click();
  await expect(page.getByTestId("procedure-submitted")).toHaveText("記録なし");
});

for (const width of [1440, 390, 360]) {
  test(`at ${width}px the Goal and Procedure screens fit, open panels by keyboard and return focus`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await useSession(page);
    const goal = await createGoal(page, { title: `とても長い名前の目標で、折り返しても画面の幅を超えないことを確かめる ${tag} ${width}`, measure_unit: "ページ", target_quantity: 300, domains: ["learning", "work"] });
    const procedure = await command(page, "procedure.create", { title: `長い名前の手続きで、狭い画面でもはみ出さないことを確かめる ${tag} ${width}`, reference: `REF-${tag}-${width}-0000000000`, deadline: { kind: "instant", due_at: `${day(50)}T09:00:00+09:00`, timezone: "Asia/Tokyo" } });
    await command(page, "procedure.step.create", { procedure_id: procedure.procedure_id, expected_revisions: procedure.refs, title: `確認するステップ ${tag}`, position: 1 });

    await page.goto("/manage/goals");
    await expect(page.getByTestId("goals-list")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`goals-${width}.png`), fullPage: true });
    await press(page, page.getByRole("button", { name: "目標を作る", exact: true }), "Enter");
    await expect(page.getByTestId("goal-create").getByLabel("目標の名前")).toBeFocused();
    await expect(page.getByTestId("goal-create").getByLabel("目標の名前")).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath(`goal-create-focus-${width}.png`) });

    await page.goto(`/records/goal/${goal.goal_id}`);
    await expect(page.getByTestId("goal-percentage")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const opener = page.getByRole("button", { name: "訂正する" });
    await press(page, opener, "Enter");
    await expect(page.getByRole("heading", { name: "目標を訂正" })).toBeFocused();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`goal-correct-${width}.png`), fullPage: true });
    await press(page, page.getByTestId("goal-correct").getByRole("button", { name: "やめる" }), "Enter");
    await expect(opener).toBeFocused();

    await page.goto("/manage/procedures");
    await expect(page.getByTestId("procedures-list")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`procedures-${width}.png`), fullPage: true });
    await press(page, page.getByRole("button", { name: "手続きを作る", exact: true }), "Enter");
    await expect(page.getByTestId("procedure-create").getByLabel("手続きの名前")).toBeFocused();
    await expect(page.getByTestId("procedure-create").getByLabel("手続きの名前")).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath(`procedure-create-focus-${width}.png`) });

    await page.goto(`/records/procedure/${procedure.procedure_id}`);
    await expect(page.getByTestId("procedure-deadline")).toContainText("09:00まで（Asia/Tokyo、UTC+09:00）");
    await expectNoHorizontalOverflow(page);
    const state = page.getByRole("button", { name: "状態を変える" });
    await press(page, state, "Enter");
    await expect(page.getByRole("heading", { name: "外部での状態を変える" })).toBeFocused();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`procedure-state-${width}.png`), fullPage: true });
    await press(page, page.getByTestId("procedure-state-panel").getByRole("button", { name: "やめる" }), "Enter");
    await expect(state).toBeFocused();
    await press(page, page.getByTestId("step-row").getByRole("button", { name: "確認を記録" }), "Enter");
    await expect(page.getByRole("heading", { name: "ステップの確認を記録" })).toBeFocused();
    await expectNoHorizontalOverflow(page);
  });
}
