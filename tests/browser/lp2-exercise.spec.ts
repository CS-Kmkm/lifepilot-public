import { expect, test, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import { measure } from "./burden";

// LP2 Exercise specialist screens against a synthetic server (LIFEPILOT_TEST_ORIGIN) whose LP2 database is a
// dedicated synthetic test database. Setup and "other" changes go through the same authenticated Command
// endpoint the UI uses; the only interceptions are intentional network failures after the server already
// received a Command. Every story writes to its own far-future day with a run tag, so the full-match counts
// it asserts are its own. The stories share one API login (the limiter admits 10 a minute); only the expiry
// story signs in again through the UI.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2131, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const view = (day: string) => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const exercise = ["exercise"];

type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface Item { name: string; note: string | null; sets: number | null; reps: number | null; distance_m: string | null; load_kg: string | null }
interface Actual { ref: Ref; title: string | null; status: string; certainty: string; entry_ref: Ref | null }
interface Entry {
  id: string; kind: "plan" | "session"; title: string | null; note: string | null; items: Item[]; menu_ref: Ref | null; from_plan_ref: Ref | null;
  outcome: string; time: Fields & { kind: string }; planned_minutes: number | null; status: string; revision: number; domains: string[];
  actual: { interval_union_minutes: number; duration_only_minutes: number; unknown_time_count: number; recorded_count: number; excluded: { cancelled: number; not_user_confirmed: number }; activities: Actual[] } | null;
  time_ref: Ref; ref: Ref; decision_refs: Ref[]; cancel_refs: Ref[];
}
interface EntryList { items: Entry[]; total: number; has_more: boolean; next_cursor: string | null; summary: Fields }
interface Menu { id: string; name: string; note: string | null; items: Item[]; status: string; revision: number; ref: Ref }

const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
/** Signs this page's context in with the session shared by the stories. */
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
  const limited = page.getByRole("alert").filter({ hasText: "少し待って" });
  await expect(field.or(limited)).toBeHidden({ timeout: 30_000 }).catch(async () => {
    throw new Error(await limited.isVisible() ? "login is rate limited: run this spec on a fresh synthetic server" : "login did not complete");
  });
}
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
/** A Command through the authenticated endpoint, without asserting its answer. */
async function attempt(page: Page, kind: string, payload: Fields): Promise<{ status: number; body: Fields }> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  return { status: response.status(), body: await response.json() };
}
async function command<T = Fields>(page: Page, kind: string, payload: Fields): Promise<T> {
  const answer = await attempt(page, kind, payload);
  expect(answer.status, `${kind}: ${JSON.stringify(answer.body)}`).toBe(200);
  return answer.body as T;
}
const entry = (page: Page, id: string) => api<Entry>(page, `/api/lp2/exercise?id=${id}`);
const menuOf = (page: Page, id: string) => api<Menu>(page, `/api/lp2/exercise-menus?id=${id}`);
const entries = (page: Page, day: string, extra = "") => api<EntryList>(page, `/api/lp2/exercise?${view(day)}&status=active${extra}&limit=100`);
const item = (name: string, figures: Partial<Item> = {}): Item => ({ name, note: null, sets: null, reps: null, distance_m: null, load_kg: null, ...figures });
const strip = (ref: Ref): Ref => ({ type: ref.type, id: ref.id, revision: ref.revision });
const sortRefs = (refs: Ref[]) => refs.map(strip).sort((a, b) => a.id.localeCompare(b.id));
const isCommand = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands";
/** Every Command body the page sends from now on, byte for byte. */
function commandBodies(page: Page): string[] {
  const bodies: string[] = [];
  page.on("request", request => { if (isCommand(request)) bodies.push(request.postData()!); });
  return bodies;
}
/** The server receives and stores the next Command; the browser then sees the connection fail, so the outcome is unknown. */
async function loseNextAnswer(page: Page) {
  await page.route(url => url.pathname === "/api/lp2/commands", async route => {
    await route.fetch();
    await route.abort("failed");
  }, { times: 1 });
}
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}
async function expectUniqueIds(page: Page) {
  const duplicates = await page.evaluate(() => {
    const seen = new Map<string, number>();
    for (const element of document.querySelectorAll("[id]")) seen.set(element.id, (seen.get(element.id) ?? 0) + 1);
    return [...seen].filter(([, count]) => count > 1).map(([id]) => id);
  });
  expect(duplicates, `duplicate ids at ${page.url()}`).toEqual([]);
}
async function press(page: Page, target: Locator, key: "Enter" | "Space") {
  await target.focus();
  await page.keyboard.press(key);
}
const group = (page: Page, n: number) => page.getByRole("group", { name: `種目${n}`, exact: true });
/** A row of a paged list, loading further pages explicitly until it appears (the shared database holds other runs). */
async function findRow(page: Page, list: string, row: string, attribute: string, id: string): Promise<Locator> {
  const container = page.getByTestId(list);
  await expect(container).toBeVisible();
  const target = container.locator(`[data-testid="${row}"][${attribute}="${id}"]`);
  for (let step = 0; step < 100 && await target.count() === 0; step++) {
    const more = container.getByRole("button", { name: "続きを読み込む", exact: true });
    if (await more.count() === 0) break;
    await more.click();
    await expect(container.getByRole("button", { name: "読み込んでいます…" })).toHaveCount(0);
  }
  await expect(target).toHaveCount(1);
  return target;
}

test("a plan started from a menu keeps its own item snapshot after the menu is corrected and then retired", async ({ page }) => {
  const day = dayAt(0);
  const name = `脚の日 ${tag}`, squat = `スクワット ${tag}`;
  await useSession(page);
  const { menu_id: menuId } = await command<{ menu_id: string }>(page, "exercise.menu.create", {
    name, note: null, items: [item(squat, { sets: 3, reps: 10, load_kg: "0" }), item(`ランジ ${tag}`, { sets: 2, reps: 12 })],
  });
  const original = await menuOf(page, menuId);
  // A zero load is a recorded 0; an unrecorded figure stays null.
  expect(original.items).toEqual([item(squat, { sets: 3, reps: 10, load_kg: "0.000" }), item(`ランジ ${tag}`, { sets: 2, reps: 12 })]);

  await page.goto(`/records/exercise-menu/${menuId}?${view(day)}`);
  const menuItems = page.getByTestId("menu-items").getByTestId("exercise-item");
  await expect(menuItems).toHaveCount(2);
  await expect(menuItems.nth(0)).toContainText("負荷 0kg");
  await expect(menuItems.nth(1)).toContainText("記録なし: 距離・負荷");
  await expectNoHorizontalOverflow(page);

  await page.getByRole("link", { name: "このメニューで予定を作る" }).click();
  await expect(page).toHaveURL(/\/domains\/exercise\?.*create=plan/);
  await expect(page.getByRole("heading", { name: "運動の予定を作る" })).toBeFocused();
  await expect(page.getByTestId("selected-menu")).toContainText(`選んだメニュー: ${name}`);
  await expect(page.getByRole("radio", { name: "メニューから選ぶ" })).toBeChecked();
  await page.getByLabel("内容", { exact: true }).fill(`脚の予定 ${tag}`);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("見積（分・任意）", { exact: true }).fill("45");
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "予定を保存", exact: true }).click();
  const body = JSON.parse((await sent).postData()!);
  expect(body).toMatchObject({ kind: "exercise.plan.create", payload: {
    title: `脚の予定 ${tag}`, menu_ref: strip(original.ref), time: { kind: "date", local_date: day, estimated_minutes: 45 }, domains: exercise,
  } });
  expect(body.payload).not.toHaveProperty("items");
  await expect(page.getByRole("heading", { name: "保存しました" })).toBeFocused();
  await expect(page.getByRole("button", { name: "予定を保存", exact: true })).toBeDisabled();
  const href = await page.getByRole("link", { name: "保存した予定を開く" }).getAttribute("href");
  const planId = uuid.exec(href!)![0];
  const plan = await entry(page, planId);
  expect(plan).toMatchObject({ kind: "plan", outcome: "pending", menu_ref: strip(original.ref), planned_minutes: 45 });
  expect(plan.items).toEqual(original.items);

  // Correct the menu: rename the first item and give it a load.
  await page.goto(`/records/exercise-menu/${menuId}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await expect(page.getByRole("heading", { name: "メニューを訂正" })).toBeFocused();
  await group(page, 1).getByLabel("種目名", { exact: true }).fill(`ブルガリアンスクワット ${tag}`);
  await group(page, 1).getByLabel("負荷（kg・任意）", { exact: true }).fill("10.5");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByRole("heading", { name: "訂正の内容を確認" })).toBeFocused();
  const table = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(table.getByRole("row", { name: /^種目1/ })).toHaveClass(/lp2-changed/);
  await expect(table.getByRole("row", { name: /^種目2/ })).not.toHaveClass(/lp2-changed/);
  const correction = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await correction).postData()!).payload.expected_revisions).toEqual([strip(original.ref)]);
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  await expect(menuItems.first()).toContainText("負荷 10.5kg");

  await page.getByRole("button", { name: "引退させる" }).click();
  await expect(page.getByRole("heading", { name: "このメニューを引退させますか？" })).toBeFocused();
  await page.getByRole("button", { name: "引退を確定する" }).click();
  await expect(page.getByTestId("menu-retired")).toBeVisible();
  await expect(page.getByRole("button", { name: "訂正する", exact: true })).toHaveCount(0);
  const retired = await menuOf(page, menuId);
  expect(retired).toMatchObject({ status: "cancelled", revision: 3 });
  expect(retired.items[0]).toMatchObject({ name: `ブルガリアンスクワット ${tag}`, load_kg: "10.500" });

  // The plan's items are the menu as it was when the plan was made.
  const after = await entry(page, planId);
  expect(after.items).toEqual(original.items);
  expect(after.menu_ref).toEqual(strip(original.ref));
  expect(after.revision).toBe(plan.revision);
  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  const snapshot = page.getByTestId("entry-items").getByTestId("exercise-item");
  await expect(snapshot.first()).toContainText(squat);
  await expect(snapshot.first()).not.toContainText("ブルガリアン");
  await expect(snapshot.first()).toContainText("負荷 0kg");
  await expect(page.getByTestId("entry-menu-note")).toContainText("引退済み");

  // A retired menu is refused for new entries, and stays readable in the workspace history.
  const refused = await attempt(page, "exercise.plan.create", { title: `引退後 ${tag}`, menu_ref: strip(retired.ref), time: { kind: "date", local_date: day, estimated_minutes: null }, domains: exercise });
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("exercise_conflict");
  await page.goto(`/domains/exercise?${view(day)}`);
  const retiredList = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/lp2/exercise-menus" && url.searchParams.get("status") === "cancelled" && !url.searchParams.has("cursor");
  });
  await page.getByLabel("表示するメニュー", { exact: true }).selectOption("cancelled");
  await retiredList;
  await expect(await findRow(page, "exercise-menus", "exercise-menu-row", "data-menu-id", menuId)).toContainText("引退済み");
});

test("a plan of 30 minutes done in 20 records one duration-only actual once, through an unknown outcome and a same-key retry", async ({ page }) => {
  const day = dayAt(1);
  const title = `ジョギング ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title, items: [item(`ジョグ ${tag}`, { distance_m: "3000" })], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: exercise,
  });
  const plan = await entry(page, planId);
  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  await expect(page.getByTestId("entry-planned-minutes")).toHaveText("30分");
  await expect(page.getByTestId("entry-outcome")).toHaveText("未実施");
  await expect(page.getByTestId("entry-actual-count")).toHaveText("0件");
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  await expect(page.getByRole("heading", { name: "実施を記録", exact: true })).toBeFocused();
  await page.getByRole("radio", { name: "かかった時間だけ変える" }).check();
  await page.getByLabel("実際にかかった時間（分）", { exact: true }).fill("20");
  await page.getByRole("button", { name: "記録内容を確認" }).click();
  await expect(page.getByRole("heading", { name: "この内容で実績を記録しますか？" })).toBeFocused();
  await expect(page.getByTestId("record-planned")).toHaveText("30分");
  await expect(page.getByTestId("record-actual")).toHaveText("時間だけ 20分");
  // The preview creates nothing.
  expect((await entry(page, planId)).actual!.activities).toHaveLength(0);

  const bodies = commandBodies(page);
  await loseNextAnswer(page);
  await page.getByRole("button", { name: "実績を記録する" }).click();
  const unknown = page.getByRole("alert").filter({ hasText: "保存できたか確認できません" });
  await expect(unknown).toBeVisible();
  await expect(page.getByRole("button", { name: "入力に戻る" })).toBeDisabled();
  // The lost answer was stored: the retry must replay it, not record a second actual.
  await expect.poll(async () => (await entry(page, planId)).actual!.recorded_count).toBe(1);
  await unknown.getByRole("button", { name: "同じ操作で再試行" }).click();
  await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  const sent = JSON.parse(bodies[0]);
  expect(sent).toMatchObject({ kind: "exercise.record_from_plan", payload: { plan: strip(plan.ref), schedule: strip(plan.time_ref), linked_activities: [] } });
  expect(sent.payload.changes).toEqual({ duration_minutes: 20 });

  const sessions = (await entries(page, day, "&kind=session")).items;
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({ title, from_plan_ref: strip(plan.ref), time: { kind: "duration", local_date: day, duration_minutes: 20 }, outcome: "performed" });
  expect(sessions[0].items).toEqual(plan.items);
  const done = await entry(page, planId);
  // The plan keeps its own planned time and stored state; the actual is a separate series.
  expect(done).toMatchObject({ outcome: "performed", planned_minutes: 30, time: plan.time, revision: plan.revision });
  expect(done.actual).toMatchObject({ recorded_count: 1, duration_only_minutes: 20, interval_union_minutes: 0, unknown_time_count: 0 });
  await expect(page.getByTestId("entry-actual-count")).toHaveText("1件");
  await expect(page.getByTestId("entry-actual-duration")).toHaveText("20分");
  await expect(page.getByTestId("entry-plan-minutes")).toHaveText("30分");
  await expect(page.getByTestId("entry-linked-row").getByRole("link", { name: "運動の実績として開く" })).toBeVisible();
  await expect(page.getByRole("button", { name: "見送りにする", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("entry-performed-note")).toBeVisible();

  // Performed plans and typed sessions are counted separately, never added into one workout count.
  await page.goto(`/domains/exercise?${view(day)}`);
  await expect(page.getByTestId("exercise-total")).toHaveText("2件");
  await expect(page.getByTestId("exercise-performed-plans")).toHaveText("1件");
  await expect(page.getByTestId("exercise-sessions")).toHaveText("1件");
  await expect(page.getByTestId("exercise-pending")).toHaveText("0件");
});

test("a generic Activity recorded from the plan's Schedule fulfils the plan without typed items, and skipping it is refused", async ({ page }) => {
  const day = dayAt(2);
  const title = `朝ラン ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title, items: [item(`ラン ${tag}`)], time: { kind: "interval", start: `${day}T07:00:00+09:00`, end: `${day}T07:30:00+09:00`, timezone: zone }, domains: exercise,
  });
  const plan = await entry(page, planId);
  const generic = await command<{ activity_id: string }>(page, "activity.record_from_schedule", { schedule: strip(plan.time_ref) });
  const fulfilled = await entry(page, planId);
  // The plan's own versions did not move; only its linked set did.
  expect(fulfilled.ref).toEqual(plan.ref);
  expect(fulfilled.time_ref).toEqual(plan.time_ref);
  expect(fulfilled).toMatchObject({ outcome: "performed", actual: { recorded_count: 1, interval_union_minutes: 30 } });
  expect(fulfilled.actual!.activities).toEqual([expect.objectContaining({ ref: expect.objectContaining({ id: generic.activity_id }), entry_ref: null })]);

  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  await expect(page.getByTestId("outcome-badge")).toHaveText("実施済み");
  await expect(page.getByTestId("entry-outcome")).toContainText("実施済み");
  await expect(page.getByTestId("entry-actual-interval")).toHaveText("30分");
  await expect(page.getByTestId("entry-plan-minutes")).toHaveText("30分");
  const row = page.getByTestId("entry-linked-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("一般の活動の記録（種目の記録はありません）");
  await expect(row.getByRole("link", { name: "運動の実績として開く" })).toHaveCount(0);
  await expect(row.getByRole("link").first()).toHaveAttribute("href", new RegExp(`^/records/activity/${generic.activity_id}\\?`));
  for (const name of ["見送りにする", "実施を記録"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "この運動の関連画面" }).getByRole("link", { name: "共通の予定の詳細で見る" }))
    .toHaveAttribute("href", new RegExp(`^/records/schedule/${plan.time_ref.id}\\?`));

  await page.goto(`/domains/exercise?${view(day)}`);
  await expect(page.getByTestId("exercise-plans")).toHaveText("1件");
  await expect(page.getByTestId("exercise-performed-plans")).toHaveText("1件");
  await expect(page.getByTestId("exercise-sessions")).toHaveText("0件");
  await expect(page.getByTestId("exercise-total")).toHaveText("1件");
  const listed = page.getByTestId("exercise-entry-row").filter({ hasText: title });
  await expect(listed.getByTestId("outcome-badge")).toHaveText("実施済み");
  await expect(listed.getByTestId("entry-row-minutes")).toHaveText("予定 30分・実績: 確認済みの実績1件・時刻あり 30分");

  const refused = await attempt(page, "exercise.plan.set_outcome", { plan_id: planId, outcome: "skipped", expected_revisions: fulfilled.decision_refs.map(strip) });
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("exercise_conflict");
});

test("skip and reset change only the plan, are sent with every linked ref, and a cancelled linked record is not counted as performed", async ({ page }) => {
  const day = dayAt(3);
  const title = `筋トレ ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title, items: [item(`腕立て ${tag}`, { reps: 20 })], time: { kind: "date", local_date: day, estimated_minutes: null }, domains: exercise,
  });
  const plan = await entry(page, planId);
  const linked = await command<{ activity_id: string }>(page, "activity.record_from_schedule", { schedule: strip(plan.time_ref) });
  const activity = await api<{ refs: Ref[] }>(page, `/api/lp2/activities?id=${linked.activity_id}`);
  await command(page, "activity.cancel", { activity_id: linked.activity_id, expected_revisions: activity.refs.map(strip) });
  const before = await entry(page, planId);
  expect(before).toMatchObject({ outcome: "pending", actual: { recorded_count: 0, excluded: { cancelled: 1 } } });
  expect(before.decision_refs).toHaveLength(3);

  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  // Without an estimate the planned time is unknown, never 0 minutes.
  await expect(page.getByTestId("entry-planned-minutes")).toHaveText("見積なし（分からない）");
  await expect(page.getByTestId("entry-outcome")).toContainText("未実施（関連する記録はありますが");
  await expect(page.getByTestId("entry-actual-excluded")).toContainText("取消済みなど有効でない実績1件は数えていません。");
  await expect(page.getByTestId("entry-linked-row")).toContainText("取消済み");

  await page.getByRole("button", { name: "見送りにする", exact: true }).click();
  await expect(page.getByRole("heading", { name: "この予定を見送りにしますか？" })).toBeFocused();
  await expect(page.getByText("関連する記録1件は、取消済みか本人の確認がないため", { exact: false })).toBeVisible();
  const skip = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "見送りを確定する" }).click();
  const skipBody = JSON.parse((await skip).postData()!);
  expect(skipBody).toMatchObject({ kind: "exercise.plan.set_outcome", payload: { plan_id: planId, outcome: "skipped" } });
  expect(sortRefs(skipBody.payload.expected_revisions)).toEqual(sortRefs(before.decision_refs));
  await expect(page.getByText("見送りにしました。", { exact: false })).toBeFocused();
  await expect(page.getByTestId("outcome-badge")).toHaveText("見送り");
  await expect(page.getByRole("button", { name: "実施を記録", exact: true })).toHaveCount(0);
  const skipped = await entry(page, planId);
  expect(skipped).toMatchObject({ outcome: "skipped", status: "active", time_ref: before.time_ref });
  expect(skipped.ref.revision).toBe(before.ref.revision + 1);
  // The Schedule and the linked record are untouched.
  expect(sortRefs(skipped.decision_refs.filter(ref => ref.type !== "exercise_entry"))).toEqual(sortRefs(before.decision_refs.filter(ref => ref.type !== "exercise_entry")));

  await page.goto(`/domains/exercise?${view(day)}`);
  await expect(page.getByTestId("exercise-skipped")).toHaveText("1件");
  await expect(page.getByTestId("exercise-pending")).toHaveText("0件");
  await page.getByTestId("exercise-entry-row").getByRole("link", { name: title }).click();
  const reset = page.getByRole("button", { name: "未実施に戻す", exact: true });
  await reset.click();
  await expect(page.getByRole("heading", { name: "この予定を未実施に戻しますか？" })).toBeFocused();
  // Leaving the confirmation returns focus to the action that opened it.
  await page.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(reset).toBeFocused();
  await reset.click();
  await page.getByRole("button", { name: "未実施に戻すことを確定する" }).click();
  await expect(page.getByTestId("outcome-badge")).toHaveText("未実施");
  await expect(page.getByRole("button", { name: "実施を記録", exact: true })).toBeVisible();
  const pending = await entry(page, planId);
  expect(pending.outcome).toBe("pending");
  const again = await attempt(page, "exercise.plan.set_outcome", { plan_id: planId, outcome: "pending", expected_revisions: pending.decision_refs.map(strip) });
  expect(again.status).toBe(409);
  expect(again.body.code).toBe("exercise_conflict");
});

test("a correction that leaves the time untouched sends the stored interval as read; cancelling shows its effects and keeps the history", async ({ page }) => {
  const day = dayAt(4);
  await useSession(page);
  // Another zone than the page's: an untouched time must not be reinterpreted in Asia/Tokyo.
  const time = { kind: "interval", start: `${day}T06:30:00+05:30`, end: `${day}T07:15:00+05:30`, timezone: "Asia/Kolkata" };
  const { entry_id: sessionId } = await command<{ entry_id: string }>(page, "exercise.session.create", {
    title: `散歩 ${tag}`, note: "公園まで", items: [item(`ウォーキング ${tag}`, { distance_m: "4200.5" })], time, domains: exercise,
  });
  const stored = await entry(page, sessionId);
  expect(stored.time).toMatchObject({ kind: "interval", minutes: 45 });
  // ICU versions may canonicalize this zone to either equivalent IANA name.
  expect(["Asia/Kolkata", "Asia/Calcutta"]).toContain(stored.time.timezone);
  await page.goto(`/records/exercise/${sessionId}?${view(day)}`);
  await expect(page.getByTestId("entry-actual-time")).toHaveText("時刻あり 45分");
  await expect(page.getByTestId("entry-items")).toContainText("距離 4200.5m");
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await expect(page.getByRole("heading", { name: "運動の記録を訂正" })).toBeFocused();
  await page.getByLabel("内容", { exact: true }).fill(`夜の散歩 ${tag}`);
  await group(page, 1).getByLabel("距離（m・任意）", { exact: true }).fill("4300");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByRole("heading", { name: "訂正の内容を確認" })).toBeFocused();
  const table = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(table.getByRole("row", { name: /^内容/ })).toHaveClass(/lp2-changed/);
  await expect(table.getByRole("row", { name: /^時間/ })).not.toHaveClass(/lp2-changed/);
  await expect(table.getByRole("row", { name: /^種目1/ })).toHaveClass(/lp2-changed/);
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  const body = JSON.parse((await sent).postData()!);
  expect(body.kind).toBe("exercise.entry.correct");
  expect(body.payload.time).toEqual({ kind: "interval", start: stored.time.start, end: stored.time.end, timezone: stored.time.timezone });
  expect(sortRefs(body.payload.expected_revisions)).toEqual(sortRefs(stored.decision_refs));
  expect(body.payload.items).toEqual([{ ...stored.items[0], distance_m: "4300.000" }]);
  expect(body.payload).toMatchObject({ entry_id: sessionId, title: `夜の散歩 ${tag}`, note: "公園まで", domains: exercise });
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  const corrected = await entry(page, sessionId);
  expect(corrected.time).toEqual(stored.time);
  const shared = await api<{ activity: { title: string; time: Fields; status: string } }>(page, `/api/lp2/activities?id=${stored.time_ref.id}`);
  expect(shared.activity).toMatchObject({ title: `夜の散歩 ${tag}`, time: stored.time, status: "active" });

  await page.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(page.getByRole("heading", { name: "この運動の記録を取消しますか？" })).toBeFocused();
  await expect(page.getByRole("table", { name: "取消前と取消後" }).getByRole("row", { name: /^共通の活動/ })).toContainText("時間の集計に含めません");
  await expect(page.getByText("取消した記録は消えず", { exact: false })).toBeVisible();
  const cancel = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "取消を確定する" }).click();
  expect(sortRefs(JSON.parse((await cancel).postData()!).payload.expected_revisions)).toEqual(sortRefs(corrected.cancel_refs));
  await expect(page.getByTestId("entry-cancelled")).toBeVisible();
  await expect(page.getByTestId("entry-status")).toContainText("取消済み");
  await expect(page.getByRole("button", { name: "訂正する", exact: true })).toHaveCount(0);
  const history = await entry(page, sessionId);
  expect(history).toMatchObject({ status: "cancelled", title: `夜の散歩 ${tag}`, time: stored.time });
  expect(history.items).toEqual(corrected.items);
  expect((await api<{ activity: { status: string } }>(page, `/api/lp2/activities?id=${stored.time_ref.id}`)).activity.status).toBe("cancelled");
});

test("cancelling a session recorded from a plan sends the plan's refs too, returns the plan to pending, and keeps the link as history", async ({ page }) => {
  const day = dayAt(5);
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title: `ストレッチ ${tag}`, items: [item(`前屈 ${tag}`, { sets: 2 })], time: { kind: "date", local_date: day, estimated_minutes: 20 }, domains: exercise,
  });
  const plan = await entry(page, planId);
  const { entry_id: sessionId } = await command<{ entry_id: string }>(page, "exercise.record_from_plan", { plan: strip(plan.ref), schedule: strip(plan.time_ref), linked_activities: [] });
  const recorded = await entry(page, sessionId);
  expect(recorded.from_plan_ref).toEqual(strip(plan.ref));
  // The read returns the whole cancellation set: the session, its Activity, the source plan and its Schedule.
  expect(recorded.cancel_refs.map(ref => ref.id)).toEqual(expect.arrayContaining([sessionId, recorded.time_ref.id, planId, plan.time_ref.id]));
  expect(recorded.cancel_refs).toHaveLength(4);

  await page.goto(`/records/exercise/${sessionId}?${view(day)}`);
  await expect(page.getByTestId("entry-outcome")).toHaveText("実施（予定から記録した実績）");
  await expect(page.getByRole("link", { name: "元の予定を開く" })).toHaveAttribute("href", new RegExp(`^/records/exercise/${planId}\\?`));
  await page.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(page.getByText("元の予定は変わりません。ほかに確認済みの実績がなければ、元の予定は未実施の表示に戻ります。")).toBeVisible();
  const cancel = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "取消を確定する" }).click();
  expect(sortRefs(JSON.parse((await cancel).postData()!).payload.expected_revisions)).toEqual(sortRefs(recorded.cancel_refs));
  await expect(page.getByTestId("entry-cancelled")).toBeVisible();

  const after = await entry(page, planId);
  expect(after).toMatchObject({ outcome: "pending", revision: plan.revision, status: "active", actual: { recorded_count: 0, excluded: { cancelled: 1 } } });
  expect(after.actual!.activities).toEqual([expect.objectContaining({ status: "cancelled", entry_ref: expect.objectContaining({ id: sessionId }) })]);
  await page.getByRole("link", { name: "元の予定を開く" }).click();
  await expect(page.getByTestId("outcome-badge")).toHaveText("未実施");
  const row = page.getByTestId("entry-linked-row");
  await expect(row).toContainText("取消済み");
  await expect(row.getByRole("link", { name: "運動の実績として開く" })).toBeVisible();
  await expect(page.getByRole("button", { name: "実施を記録", exact: true })).toBeVisible();
});

test("a correction started before a generic actual was linked is refused, re-compared with every linked revision, and then saved", async ({ page }) => {
  const day = dayAt(6);
  const title = `体幹 ${tag}`, renamed = `体幹トレーニング ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title, items: [item(`プランク ${tag}`, { sets: 3 })], time: { kind: "date", local_date: day, estimated_minutes: 40 }, domains: exercise,
  });
  const plan = await entry(page, planId);
  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("内容", { exact: true }).fill(renamed);
  await page.getByRole("button", { name: "変更内容を確認" }).click();

  // Another operation links a generic actual: the plan's own refs stay the same, its decision set grows.
  await command(page, "activity.record_from_schedule", { schedule: strip(plan.time_ref) });
  const other = await entry(page, planId);
  expect(other.ref).toEqual(plan.ref);
  expect(other.time_ref).toEqual(plan.time_ref);
  expect(other.decision_refs).toHaveLength(3);

  const first = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  const refusedRequest = await first;
  expect(sortRefs(JSON.parse(refusedRequest.postData()!).payload.expected_revisions)).toEqual(sortRefs(plan.decision_refs));
  const refusedResponse = (await refusedRequest.response())!;
  expect(refusedResponse.status()).toBe(409);
  expect((await refusedResponse.json()).code).toBe("revision_conflict");
  expect((await entry(page, planId)).title).toBe(title);
  const conflict = page.getByRole("alert").filter({ hasText: "ほかの操作でこの記録が変わっています" });
  await conflict.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByTestId("entry-actual-count")).toHaveText("1件");
  const moved = page.getByRole("alert").filter({ hasText: "操作を始めた後にほかの操作で変更されました" });
  await expect(moved).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toBeDisabled();
  await moved.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(moved).toHaveCount(0);
  await expect(page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /^内容/ })).toContainText(renamed);

  const second = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  const payload = JSON.parse((await second).postData()!).payload;
  expect(sortRefs(payload.expected_revisions)).toEqual(sortRefs(other.decision_refs));
  expect(payload.time).toEqual({ kind: "date", local_date: day, estimated_minutes: 40 });
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  const saved = await entry(page, planId);
  expect(saved).toMatchObject({ title: renamed, planned_minutes: 40, outcome: "performed" });
  expect(sortRefs(saved.decision_refs.filter(ref => ref.type === "activity"))).toEqual(sortRefs(other.decision_refs.filter(ref => ref.type === "activity")));
});

test("recording from a plan whose shared Schedule was corrected elsewhere is refused without an Activity, then re-compared and recorded once", async ({ page }) => {
  const day = dayAt(7);
  const title = `水泳 ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title, items: [item(`クロール ${tag}`, { distance_m: "500" })], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: exercise,
  });
  const plan = await entry(page, planId);
  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  await page.getByRole("radio", { name: "かかった時間だけ変える" }).check();
  await page.getByLabel("実際にかかった時間（分）", { exact: true }).fill("25");
  await page.getByRole("button", { name: "記録内容を確認" }).click();

  const schedule = await api<{ refs: Ref[] }>(page, `/api/lp2/schedules?id=${plan.time_ref.id}`);
  await command(page, "schedule.correct", { schedule_id: plan.time_ref.id, expected_revisions: schedule.refs.map(strip), title, time: { kind: "date", local_date: day, estimated_minutes: 50 }, domains: exercise });

  const first = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "実績を記録する" }).click();
  expect(((await (await first).response())!).status()).toBe(409);
  await expect(page.getByRole("alert").filter({ hasText: "ほかの操作でこの記録が変わっています" })).toBeVisible();
  expect((await entry(page, planId)).actual!.activities).toHaveLength(0);
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  const moved = page.getByRole("alert").filter({ hasText: "操作を始めた後にほかの操作で変更されました" });
  await moved.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(page.getByTestId("record-planned")).toHaveText("50分");
  await expect(page.getByTestId("record-actual")).toHaveText("時間だけ 25分");

  const second = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "実績を記録する" }).click();
  const payload = JSON.parse((await second).postData()!).payload;
  expect(payload.schedule).toEqual({ ...strip(plan.time_ref), revision: plan.time_ref.revision + 1 });
  expect(payload.changes).toEqual({ duration_minutes: 25 });
  await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
  const sessions = (await entries(page, day, "&kind=session")).items;
  expect(sessions).toHaveLength(1);
  expect(sessions[0].time).toEqual({ kind: "duration", local_date: day, duration_minutes: 25 });
  expect((await entry(page, planId)).planned_minutes).toBe(50);
});

test("a session draft survives an expired session, an unknown outcome settles by lookup with the same bytes, and the saved form stays terminal", async ({ page }) => {
  const day = dayAt(8);
  const title = `自重トレ ${tag}`, plank = `プランク ${tag}`, pushUps = `腕立て伏せ ${tag}`;
  await page.setViewportSize({ width: 390, height: 900 });
  await useSession(page);
  await page.goto(`/domains/exercise?${view(day)}`);
  await press(page, page.getByRole("button", { name: "実績を記録", exact: true }), "Enter");
  await expect(page.getByRole("heading", { name: "運動の実績を記録" })).toBeFocused();
  await page.getByLabel("内容", { exact: true }).fill(title);
  await group(page, 1).getByLabel("種目名", { exact: true }).fill(plank);
  await group(page, 1).getByLabel("セット数（任意）", { exact: true }).fill("3");
  await group(page, 1).getByLabel("負荷（kg・任意）", { exact: true }).fill("0");
  await page.getByRole("button", { name: "種目を追加" }).click();
  await expect(group(page, 2).getByLabel("種目名", { exact: true })).toBeFocused();
  await group(page, 2).getByLabel("種目名", { exact: true }).fill(pushUps);
  await group(page, 2).getByLabel("回数（任意）", { exact: true }).fill("15");
  // Reordering by keyboard keeps focus on the moved row.
  await press(page, page.getByRole("button", { name: "種目2を上へ" }), "Enter");
  await expect(group(page, 1).getByLabel("種目名", { exact: true })).toHaveValue(pushUps);
  await expect(page.getByRole("button", { name: "種目1を下へ" })).toBeFocused();
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("かかった時間（分）", { exact: true }).fill("25");
  await expectNoHorizontalOverflow(page);
  const kept = async () => {
    await expect(page.getByLabel("内容", { exact: true })).toHaveValue(title);
    await expect(group(page, 1).getByLabel("種目名", { exact: true })).toHaveValue(pushUps);
    await expect(group(page, 2).getByLabel("負荷（kg・任意）", { exact: true })).toHaveValue("0");
    await expect(page.getByLabel("かかった時間（分）", { exact: true })).toHaveValue("25");
  };

  const bodies = commandBodies(page);
  const save = page.getByRole("button", { name: "実績を保存", exact: true });
  await page.context().clearCookies();
  await save.click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await kept();
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、保存していません。", { exact: false })).toBeVisible();
  await kept();

  await loseNextAnswer(page);
  await save.click();
  const unknown = page.getByRole("alert").filter({ hasText: "保存できたか確認できません" });
  await expect(unknown).toBeVisible();
  await expect(page.getByLabel("内容", { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "やめる", exact: true })).toBeDisabled();
  const lookup = page.waitForRequest(request => new URL(request.url()).pathname === "/api/lp2/operations");
  await unknown.getByRole("button", { name: "保存されたか確認する" }).click();
  const key = new URL((await lookup).url()).searchParams.get("key");
  await expect(page.getByRole("heading", { name: "保存しました" })).toBeFocused();
  // The refused send, the lost send and the lookup are one operation: identical bytes, one key.
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  const sent = JSON.parse(bodies[0]);
  expect(sent.payload.operation_key).toBe(key);
  expect(sent).toMatchObject({ kind: "exercise.session.create", payload: { title, menu_ref: null, time: { kind: "duration", local_date: day, duration_minutes: 25 }, domains: exercise } });
  expect(sent.payload.items).toEqual([item(pushUps, { reps: 15 }), item(plank, { sets: 3, load_kg: "0.000" })]);

  // Terminal until the next entry is chosen: neither the button nor a dispatched submit sends again.
  await expect(save).toBeDisabled();
  await save.locator("xpath=ancestor::form").evaluate(form => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(bodies).toHaveLength(2);
  const listed = (await entries(page, day, "&kind=session")).items.filter(found => found.title === title);
  expect(listed).toHaveLength(1);
  expect(listed[0].items).toEqual([item(pushUps, { reps: 15 }), item(plank, { sets: 3, load_kg: "0.000" })]);
  await expect(page.getByTestId("exercise-sessions")).toHaveText("1件");

  await page.getByRole("button", { name: "続けてもう1件入力する" }).click();
  await expect(page.getByRole("heading", { name: "運動の実績を記録" })).toBeFocused();
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("内容", { exact: true })).toBeEnabled();
  expect(bodies).toHaveLength(2);
});

test("more than 30 entries: counts cover the whole match, the next page loads only when asked by keyboard, and filters use the strict Query", async ({ page }) => {
  test.setTimeout(180_000);
  const day = dayAt(9);
  await useSession(page);
  for (let n = 0; n < 31; n++) {
    await command(page, "exercise.plan.create", { title: `一覧の予定 ${tag} ${String(n).padStart(2, "0")}`, items: [item(`種目 ${tag}`)], time: { kind: "date", local_date: day, estimated_minutes: null }, domains: exercise });
  }
  for (let n = 0; n < 2; n++) {
    await command(page, "exercise.session.create", { title: `一覧の実績 ${tag} ${n}`, items: [item(`種目 ${tag}`)], time: { kind: "unknown", local_date: day }, domains: exercise });
  }
  const first = await api<EntryList>(page, `/api/lp2/exercise?${view(day)}&status=active&limit=30`);
  expect(first).toMatchObject({ total: 33, has_more: true, summary: { plans: 31, sessions: 2, pending: 31, skipped: 0, performed_plans: 0 } });
  // A cursor belongs to the exact conditions it was issued for.
  const misuse = await page.request.get(`/api/lp2/exercise?${view(day)}&status=active&kind=plan&limit=30&cursor=${encodeURIComponent(first.next_cursor!)}`);
  expect(misuse.status()).toBe(422);

  const list = page.getByTestId("exercise-entries");
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/domains/exercise?${view(day)}`);
    await expect(page.getByTestId("exercise-total")).toHaveText("33件");
    await expect(page.getByTestId("exercise-plans")).toHaveText("31件");
    await expect(page.getByTestId("exercise-sessions")).toHaveText("2件");
    await expect(page.getByTestId("exercise-pending")).toHaveText("31件");
    await expect(page.getByTestId("exercise-performed-plans")).toHaveText("0件");
    const rows = list.getByTestId("exercise-entry-row");
    await expect(rows).toHaveCount(30);
    await expect(page.getByTestId("exercise-entries-meta")).toHaveText("全33件のうち30件を表示しています。");
    await expectNoHorizontalOverflow(page);
    const more = list.getByRole("button", { name: "続きを読み込む", exact: true });
    await press(page, more, "Enter");
    await expect(rows).toHaveCount(33);
    await expect(page.getByTestId("exercise-entries-meta")).toHaveText("全33件を表示しています。");
    await expect(page.getByTestId("exercise-entries-meta")).toBeFocused();
    await expect(more).toHaveCount(0);
    // Unknown time is a count, never 0 minutes; a missing estimate is unknown planned time.
    await expect(rows.filter({ hasText: `一覧の実績 ${tag} 0` }).getByTestId("entry-row-minutes")).toHaveText("時間不明（0分とはみなしません）");
    await expect(rows.filter({ hasText: `一覧の予定 ${tag} 00` }).getByTestId("entry-row-minutes")).toHaveText("予定 見積なし（分からない）・実績: 実績なし");
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`exercise-workspace-${width}.png`), fullPage: true });
  }

  await page.getByText("条件を変える", { exact: true }).click();
  await page.getByLabel("種類", { exact: true }).selectOption("session");
  await page.getByRole("button", { name: "この条件で表示" }).click();
  await expect(page).toHaveURL(/kind=session/);
  await expect(page.getByTestId("exercise-conditions")).toContainText("実績だけ");
  await expect(page.getByTestId("exercise-total")).toHaveText("2件");
  await expect(list.getByTestId("exercise-entry-row")).toHaveCount(2);
  await expect(list.getByRole("button", { name: "続きを読み込む", exact: true })).toHaveCount(0);
  await page.goto(`/domains/exercise?${view(day)}&outcome=pending&kind=bogus`);
  await expect(page.getByText("種類の指定を確認できないため", { exact: false })).toBeVisible();
  await expect(page.getByTestId("exercise-total")).toHaveText("31件");
  await expect(page.getByTestId("exercise-sessions")).toHaveText("0件");
});

test("at 1440, 390 and 360px each exercise page fits, opens steps on their heading, returns focus on cancel, and keeps ids unique", async ({ page }) => {
  const day = dayAt(10);
  await useSession(page);
  const { menu_id: menuId } = await command<{ menu_id: string }>(page, "exercise.menu.create", {
    name: `幅のメニュー ${tag}`, note: "長いメモでも折り返して表示されることを確かめるための文章です。".repeat(3),
    items: [item(`とても長い種目名で幅を確かめるためのサーキットトレーニング ${tag}`, { sets: 10000, reps: 1000000, distance_m: "9999999.999", load_kg: "9999.999" })],
  });
  const menu = await menuOf(page, menuId);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title: `幅の確認 ${tag}`, menu_ref: strip(menu.ref), time: { kind: "interval", start: `${day}T19:00:00+09:00`, end: `${day}T20:00:00+09:00`, timezone: zone }, domains: exercise,
  });
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/domains/exercise?${view(day)}`);
    await expect(page.getByRole("heading", { name: "運動の予定と実績", level: 1 })).toBeVisible();
    const open = page.getByRole("button", { name: "予定を作る", exact: true });
    await press(page, open, "Enter");
    await expect(page.getByRole("heading", { name: "運動の予定を作る" })).toBeFocused();
    await page.getByRole("radio", { name: "時間帯を予約" }).check();
    await expectNoHorizontalOverflow(page);
    await expectUniqueIds(page);
    await page.screenshot({ path: test.info().outputPath(`exercise-create-${width}.png`), fullPage: true });
    page.once("dialog", dialog => void dialog.accept());
    await page.getByRole("button", { name: "やめる", exact: true }).click();
    await expect(open).toBeFocused();

    await page.goto(`/records/exercise/${planId}?${view(day)}`);
    await expect(page.getByRole("heading", { name: new RegExp(`幅の確認 ${tag}`), level: 1 })).toBeVisible();
    await expect(page.getByTestId("entry-items")).toContainText("負荷 9999.999kg");
    await expectNoHorizontalOverflow(page);
    const correct = page.getByRole("button", { name: "訂正する", exact: true });
    await press(page, correct, "Enter");
    await expect(page.getByRole("heading", { name: "運動の記録を訂正" })).toBeFocused();
    await expectNoHorizontalOverflow(page);
    await expectUniqueIds(page);
    await page.getByRole("button", { name: "訂正をやめる" }).click();
    await expect(correct).toBeFocused();
    const record = page.getByRole("button", { name: "実施を記録", exact: true });
    await press(page, record, "Enter");
    await expect(page.getByRole("heading", { name: "実施を記録", exact: true })).toBeFocused();
    await page.getByRole("radio", { name: "時刻や記録方法を入力し直す" }).check();
    await expectNoHorizontalOverflow(page);
    await expectUniqueIds(page);
    await page.screenshot({ path: test.info().outputPath(`exercise-record-${width}.png`), fullPage: true });
    page.once("dialog", dialog => void dialog.accept());
    await page.getByRole("button", { name: "やめる", exact: true }).click();
    await expect(record).toBeFocused();

    await page.goto(`/records/exercise-menu/${menuId}?${view(day)}`);
    await expectNoHorizontalOverflow(page);
    const correctMenu = page.getByRole("button", { name: "訂正する", exact: true });
    await press(page, correctMenu, "Enter");
    await expect(page.getByRole("heading", { name: "メニューを訂正" })).toBeFocused();
    await expectNoHorizontalOverflow(page);
    await expectUniqueIds(page);
    await page.getByRole("button", { name: "訂正をやめる" }).click();
    await expect(correctMenu).toBeFocused();
  }
});

test("a selected menu changed elsewhere is compared before explicitly adopting its latest snapshot", async ({ page }) => {
  const day = dayAt(11), name = `比較するメニュー ${tag}`, renamed = `訂正したメニュー ${tag}`;
  await useSession(page);
  const { menu_id: menuId } = await command<{ menu_id: string }>(page, "exercise.menu.create", {
    name, note: "変更前のメモ", items: [item(`変更前の種目 ${tag}`, { sets: 2 })],
  });
  const original = await menuOf(page, menuId);
  await page.goto(`/domains/exercise?${view(day)}&create=plan&menu=${menuId}`);
  await expect(page.getByTestId("selected-menu")).toContainText(name);
  const chooser = page.getByRole("group", { name: "使うメニュー", exact: true });
  for (let i = 0; i < 100 && await chooser.getByRole("radio", { name: new RegExp(name) }).count() === 0; i++) {
    const more = chooser.getByRole("button", { name: "続きを読み込む", exact: true });
    if (!await more.count()) break;
    await more.click();
    await expect(chooser.getByRole("button", { name: "読み込んでいます…", exact: true })).toHaveCount(0);
  }
  await expect(chooser.getByRole("radio", { name: new RegExp(name) })).toBeChecked();
  await page.getByLabel("内容", { exact: true }).fill(`メニュー比較の予定 ${tag}`);
  await page.getByLabel("日付", { exact: true }).fill(day);

  await command(page, "exercise.menu.correct", {
    menu_id: menuId, expected_revisions: [strip(original.ref)], name: renamed, note: "変更後のメモ",
    items: [item(`変更後の種目 ${tag}`, { reps: 12 })],
  });
  const latest = await menuOf(page, menuId);
  const refused = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "予定を保存", exact: true }).click();
  expect((await (await refused).response())!.status()).toBe(409);
  await expect(page.getByRole("alert").filter({ hasText: "選んだメニューが読み込んだ後に変更されたため" })).toBeVisible();
  expect((await entries(page, day)).total).toBe(0);
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(`メニュー比較の予定 ${tag}`);
  await page.getByRole("button", { name: "選んだメニューの最新を確かめる" }).click();
  const comparison = page.getByRole("table", { name: "読み込んだ時点と最新のメニュー" });
  await expect(comparison).toContainText(name);
  await expect(comparison).toContainText(renamed);
  await expect(comparison.getByRole("row", { name: /^メモ/ })).toContainText("変更前のメモ");
  await expect(comparison.getByRole("row", { name: /^メモ/ })).toContainText("変更後のメモ");
  await expect(comparison).toContainText(`変更後の種目 ${tag}`);
  await page.getByRole("button", { name: "最新の内容を使う", exact: true }).click();
  await expect(page.getByTestId("selected-menu-items")).toContainText(`変更後の種目 ${tag}`);
  await expect(page.getByRole("button", { name: "一覧の最新の内容を使う", exact: true })).toHaveCount(0);
  const saved = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "予定を保存", exact: true }).click();
  expect(JSON.parse((await saved).postData()!).payload.menu_ref).toEqual(strip(latest.ref));
  await expect(page.getByRole("heading", { name: "保存しました" })).toBeFocused();
  const plans = (await entries(page, day, "&kind=plan")).items;
  expect(plans).toHaveLength(1);
  expect(plans[0].items).toEqual(latest.items);
  expect(plans[0].menu_ref).toEqual(strip(latest.ref));
});

test("re-comparing a title-only entry correction preserves concurrent canonical time and untouched facts, including after returning to input", async ({ page }) => {
  const day = dayAt(12), nextDay = dayAt(13), title = `訂正の予定 ${tag}`, edited = `自分の表題 ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
    title, note: "最初のメモ", items: [item(`最初の種目 ${tag}`, { sets: 2 })], time: { kind: "date", local_date: day, estimated_minutes: 40 }, domains: exercise,
  });
  const original = await entry(page, planId);
  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("内容", { exact: true }).fill(edited);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await command(page, "schedule.correct", {
    schedule_id: original.time_ref.id, expected_revisions: [strip(original.time_ref)], title: `ほかの操作の表題 ${tag}`,
    time: { kind: "interval", start: `${day}T23:30:00+05:30`, end: `${nextDay}T00:20:00+05:30`, timezone: "Asia/Kolkata" }, domains: ["exercise", "household"],
  });
  const scheduled = await entry(page, planId);
  const { minutes: _minutes, ...canonicalTime } = scheduled.time;
  await command(page, "exercise.entry.correct", {
    entry_id: planId, expected_revisions: scheduled.decision_refs.map(strip), title: scheduled.title,
    note: "ほかの操作のメモ", items: [item(`ほかの操作の種目 ${tag}`, { reps: 12 })], time: canonicalTime, domains: scheduled.domains,
  });
  const latest = await entry(page, planId);
  const refused = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  expect((await (await refused).response())!.status()).toBe(409);
  await page.getByRole("button", { name: "最新の内容を読み込む", exact: true }).click();
  await expect(page.getByTestId("entry-note")).toHaveText(latest.note!);
  await page.getByRole("button", { name: "最新の内容と比べ直す", exact: true }).click();
  const comparison = page.getByRole("table", { name: "訂正前と訂正後" });
  for (const field of ["時間", "メモ", "領域", "種目1"]) await expect(comparison.getByRole("row", { name: new RegExp(`^${field}`) })).not.toHaveClass(/lp2-changed/);
  await expect(comparison.getByRole("row", { name: /^内容/ })).toHaveClass(/lp2-changed/);
  await page.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(edited);
  await expect(page.getByLabel("メモ（任意）", { exact: true })).toHaveValue(latest.note!);
  await expect(group(page, 1).getByLabel("種目名", { exact: true })).toHaveValue(latest.items[0].name);
  await expect(page.getByLabel("開始日", { exact: true })).toHaveValue(day);
  await expect(page.getByLabel("開始時刻", { exact: true })).toHaveValue("23:30");
  await expect(page.getByLabel("終了日", { exact: true })).toHaveValue(nextDay);
  await expect(page.getByRole("checkbox", { name: "家事", exact: true })).toBeChecked();
  let asked = false;
  page.once("dialog", dialog => { asked = true; void dialog.dismiss(); });
  await page.getByRole("link", { name: "共通の予定の詳細で見る", exact: true }).click();
  expect(asked).toBe(true);
  await expect(page).toHaveURL(new RegExp(`/records/exercise/${planId}\\?`));
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const saved = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  const payload = JSON.parse((await saved).postData()!).payload;
  expect(payload).toMatchObject({ title: edited, note: latest.note, items: latest.items, time: canonicalTime, domains: latest.domains });
  expect(sortRefs(payload.expected_revisions)).toEqual(sortRefs(latest.decision_refs));
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  const result = await entry(page, planId);
  expect(result).toMatchObject({ title: edited, note: latest.note, items: latest.items, time: latest.time, domains: latest.domains });
  for (const label of ["予定の画面で見る", "時間の画面で見る"]) {
    const href = await page.getByRole("link", { name: label, exact: true }).getAttribute("href");
    const linked = new URL(href!, origin());
    expect(linked.searchParams.get("from")).toBe(nextDay);
    expect(linked.searchParams.get("to")).toBe(nextDay);
  }
});

test("re-comparing a name-only menu correction retains concurrent note and items in the preview, input and saved menu", async ({ page }) => {
  const day = dayAt(13), name = `訂正するメニュー ${tag}`, edited = `自分のメニュー名 ${tag}`;
  await useSession(page);
  const { menu_id: menuId } = await command<{ menu_id: string }>(page, "exercise.menu.create", {
    name, note: "最初のメモ", items: [item(`最初の種目 ${tag}`, { sets: 2 })],
  });
  const original = await menuOf(page, menuId);
  await page.goto(`/records/exercise-menu/${menuId}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("メニュー名", { exact: true }).fill(edited);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await command(page, "exercise.menu.correct", {
    menu_id: menuId, expected_revisions: [strip(original.ref)], name: `ほかの操作のメニュー名 ${tag}`,
    note: "ほかの操作のメモ", items: [item(`ほかの操作の種目 ${tag}`, { reps: 12 })],
  });
  const latest = await menuOf(page, menuId);
  const refused = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  expect((await (await refused).response())!.status()).toBe(409);
  await page.getByRole("button", { name: "最新の内容を読み込む", exact: true }).click();
  await expect(page.getByTestId("menu-note")).toHaveText(latest.note!);
  await page.getByRole("button", { name: "最新の内容と比べ直す", exact: true }).click();
  const comparison = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(comparison.getByRole("row", { name: /^メニュー名/ })).toHaveClass(/lp2-changed/);
  await expect(comparison.getByRole("row", { name: /^メモ/ })).not.toHaveClass(/lp2-changed/);
  await expect(comparison.getByRole("row", { name: /^種目1/ })).not.toHaveClass(/lp2-changed/);
  await page.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page.getByLabel("メニュー名", { exact: true })).toHaveValue(edited);
  await expect(page.getByLabel("メニューのメモ（任意）", { exact: true })).toHaveValue(latest.note!);
  await expect(group(page, 1).getByLabel("種目名", { exact: true })).toHaveValue(latest.items[0].name);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const saved = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  const payload = JSON.parse((await saved).postData()!).payload;
  expect(payload).toMatchObject({ name: edited, note: latest.note, items: latest.items, expected_revisions: [strip(latest.ref)] });
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  expect(await menuOf(page, menuId)).toMatchObject({ name: edited, note: latest.note, items: latest.items });
});

test("after re-comparing a cancelled plan, record, skip and reset stay unavailable", async ({ page }) => {
  await useSession(page);
  for (const [index, action] of (["record", "skip", "reset"] as const).entries()) {
    const day = dayAt(100 + index);
    const { entry_id: id } = await command<{ entry_id: string }>(page, "exercise.plan.create", {
      title: `取消後の操作 ${action} ${tag}`, items: [item("散歩")], time: { kind: "date", local_date: day, estimated_minutes: 20 }, domains: exercise,
    });
    if (action === "reset") {
      const plan = await entry(page, id);
      await command(page, "exercise.plan.set_outcome", { plan_id: id, outcome: "skipped", expected_revisions: plan.decision_refs.map(strip) });
    }
    await page.goto(`/records/exercise/${id}?${view(day)}`);
    if (action === "record") {
      await page.getByRole("button", { name: "実施を記録", exact: true }).click();
      await page.getByRole("button", { name: "記録内容を確認" }).click();
    } else await page.getByRole("button", { name: action === "skip" ? "見送りにする" : "未実施に戻す", exact: true }).click();
    const latest = await entry(page, id);
    await command(page, "exercise.entry.cancel", { entry_id: id, expected_revisions: latest.cancel_refs.map(strip) });
    const label = action === "record" ? "実績を記録する" : action === "skip" ? "見送りを確定する" : "未実施に戻すことを確定する";
    const request = page.waitForRequest(isCommand);
    await page.getByRole("button", { name: label, exact: true }).click();
    expect((await (await request).response())!.status()).toBe(409);
    await page.getByRole("button", { name: "最新の内容を読み込む", exact: true }).click();
    await page.getByRole("button", { name: "最新の内容と比べ直す", exact: true }).click();
    await expect(page.getByRole("button", { name: label, exact: true })).toBeDisabled();
    const cancelled = await entry(page, id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.actual!.activities).toHaveLength(0);
  }
});

test("recording opens on the estimate's minutes for an estimated plan and as planned for a timed or unestimated one", async ({ page }) => {
  const day = dayAt(14);
  await useSession(page);
  const plan = (title: string, time: Fields) => command<{ entry_id: string }>(page, "exercise.plan.create", { title: `${title} ${tag}`, items: [item(`${title}の種目 ${tag}`)], time, domains: exercise }).then(result => result.entry_id);
  const open = async (id: string) => {
    await page.goto(`/records/exercise/${id}?${view(day)}`);
    await page.getByRole("button", { name: "実施を記録", exact: true }).click();
    await expect(page.getByRole("heading", { name: "実施を記録", exact: true })).toBeFocused();
  };
  // Estimated: the shortened session is one field; confirming it unchanged records the estimate, like "as planned".
  const estimated = await plan("見積のある散歩", { kind: "date", local_date: day, estimated_minutes: 40 });
  await open(estimated);
  await expect(page.getByRole("radio", { name: "かかった時間だけ変える" })).toBeChecked();
  await expect(page.getByLabel("実際にかかった時間（分）", { exact: true })).toHaveValue("40");
  await page.getByRole("button", { name: "記録内容を確認" }).click();
  await expect(page.getByTestId("record-actual")).toHaveText("時間だけ 40分");
  await page.getByRole("button", { name: "実績を記録する" }).click();
  await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
  expect((await entry(page, estimated)).actual).toMatchObject({ recorded_count: 1, duration_only_minutes: 40 });
  // Timed and unestimated plans open as planned: their clock times and unknown length are kept, never guessed.
  const timed = await plan("時刻のある水泳", { kind: "interval", start: `${day}T07:00:00+09:00`, end: `${day}T07:45:00+09:00`, timezone: zone });
  await open(timed);
  await expect(page.getByRole("radio", { name: "予定どおり" })).toBeChecked();
  await expect(page.getByTestId("record-as-planned")).toBeVisible();
  await page.getByRole("button", { name: "記録内容を確認" }).click();
  await page.getByRole("button", { name: "実績を記録する" }).click();
  await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
  expect((await entry(page, timed)).actual).toMatchObject({ recorded_count: 1, interval_union_minutes: 45, duration_only_minutes: 0 });
  const unestimated = await plan("見積のない体操", { kind: "date", local_date: day, estimated_minutes: null });
  await open(unestimated);
  await expect(page.getByRole("radio", { name: "予定どおり" })).toBeChecked();
});

test("an untouched estimate is recorded as planned: re-compared after the estimate changed elsewhere, it records the latest estimate", async ({ page }) => {
  const day = dayAt(15), title = `見積が変わるヨガ ${tag}`;
  await useSession(page);
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", { title, items: [item(`ヨガの種目 ${tag}`)], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: exercise });
  const plan = await entry(page, planId);
  await page.goto(`/records/exercise/${planId}?${view(day)}`);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  await expect(page.getByLabel("実際にかかった時間（分）", { exact: true })).toHaveValue("30");
  await page.getByRole("button", { name: "記録内容を確認" }).click();
  await expect(page.getByTestId("record-actual")).toHaveText("時間だけ 30分");
  const schedule = await api<{ refs: Ref[] }>(page, `/api/lp2/schedules?id=${plan.time_ref.id}`);
  await command(page, "schedule.correct", { schedule_id: plan.time_ref.id, expected_revisions: schedule.refs.map(strip), title, time: { kind: "date", local_date: day, estimated_minutes: 50 }, domains: exercise });
  await page.getByRole("button", { name: "実績を記録する" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "ほかの操作でこの記録が変わっています" })).toBeVisible();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await page.getByRole("alert").filter({ hasText: "操作を始めた後にほかの操作で変更されました" }).getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(page.getByTestId("record-planned")).toHaveText("50分");
  await expect(page.getByTestId("record-actual")).toHaveText("時間だけ 50分");
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "実績を記録する" }).click();
  expect(JSON.parse((await sent).postData()!).payload.changes).toEqual({});
  await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
  expect((await entries(page, day, "&kind=session")).items.map(session => session.time)).toEqual([{ kind: "duration", local_date: day, duration_minutes: 50 }]);

  // Typing the estimate back is the person's actual: it is sent and kept through the same re-compare.
  const second = await command<{ entry_id: string }>(page, "exercise.plan.create", { title: `${title}（打ち直し）`, items: [item(`ヨガの種目 ${tag}`)], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: exercise });
  const secondPlan = await entry(page, second.entry_id);
  await page.goto(`/records/exercise/${second.entry_id}?${view(day)}`);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  // Retyping: clear the field, then enter the same minutes (a same-value fill fires no change, as no keystroke would).
  await page.getByLabel("実際にかかった時間（分）", { exact: true }).fill("");
  await page.getByLabel("実際にかかった時間（分）", { exact: true }).fill("30");
  await page.getByRole("button", { name: "記録内容を確認" }).click();
  const secondSchedule = await api<{ refs: Ref[] }>(page, `/api/lp2/schedules?id=${secondPlan.time_ref.id}`);
  await command(page, "schedule.correct", { schedule_id: secondPlan.time_ref.id, expected_revisions: secondSchedule.refs.map(strip), title: `${title}（打ち直し）`, time: { kind: "date", local_date: day, estimated_minutes: 50 }, domains: exercise });
  await page.getByRole("button", { name: "実績を記録する" }).click();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await page.getByRole("alert").filter({ hasText: "操作を始めた後にほかの操作で変更されました" }).getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(page.getByTestId("record-actual")).toHaveText("時間だけ 30分");
  const typed = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "実績を記録する" }).click();
  expect(JSON.parse((await typed).postData()!).payload.changes).toEqual({ duration_minutes: 30 });
  await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
});

interface ActivityRead { activity: { id: string; status: string; domains: string[]; revision: number; schedules: Ref[] }; refs: Ref[]; exercise_session: Ref | null }
const activityRead = (page: Page, id: string) => api<ActivityRead>(page, `/api/lp2/activities?id=${id}`);

test("#161 an existing Activity becomes an exercise actual from its detail, by entered item or from the day's pending plan", async ({ page }) => {
  const day = dayAt(16);
  await useSession(page);
  const { activity_id: gym } = await command<{ activity_id: string }>(page, "activity.create", { title: `ジム ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 40 }, domains: [] });
  await page.goto(`/records/activity/${gym}?${view(day)}`);
  await expect(page.getByText("運動の実績（種目）は付いていません。")).toBeVisible();
  const counts = await measure(page, "161-activity-attach-item", ["exercise.session.attach"], async () => {
    await page.getByRole("button", { name: "運動の実績として記録", exact: true }).click();
    await page.getByLabel("種目", { exact: true }).fill(`スクワット ${tag}`);
    await page.getByRole("button", { name: "運動の実績として記録する" }).click();
    await expect(page.getByText("運動の実績として記録しました。", { exact: false })).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 1, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  const attached = await activityRead(page, gym);
  expect(attached.activity).toMatchObject({ status: "active", domains: ["exercise"], revision: 2 });
  const session = await entry(page, attached.exercise_session!.id);
  expect(session).toMatchObject({ kind: "session", title: `ジム ${tag}`, outcome: "performed", items: [item(`スクワット ${tag}`)] });
  await expect(page.getByRole("link", { name: "運動の実績を開く" })).toHaveAttribute("href", new RegExp(`^/records/exercise/${session.id}\\?`));
  await expect(page.getByRole("button", { name: "運動の実績として記録", exact: true })).toHaveCount(0);

  // From the day's pending plan: one choice, the plan's items, and the plan is performed.
  const { entry_id: planId } = await command<{ entry_id: string }>(page, "exercise.plan.create", { title: `ラン ${tag}`, items: [item(`5km ${tag}`)], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: exercise });
  const { activity_id: run } = await command<{ activity_id: string }>(page, "activity.create", { title: `外を走る ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 28 }, domains: exercise });
  await page.goto(`/records/activity/${run}?${view(day)}`);
  const fromPlan = await measure(page, "161-activity-attach-plan", ["exercise.session.attach"], async () => {
    await page.getByRole("button", { name: "運動の実績として記録", exact: true }).click();
    await page.getByLabel("種目の決め方").selectOption({ label: `予定: ラン ${tag}` });
    await page.getByRole("button", { name: "運動の実績として記録する" }).click();
    await expect(page.getByText("運動の実績として記録しました。", { exact: false })).toBeVisible();
  });
  expect(fromPlan).toMatchObject({ input_fields: 0, choice_fields: 1, confirmations: 1, page_transitions: 0 });
  expect(await entry(page, planId)).toMatchObject({ outcome: "performed" });
  expect((await entry(page, (await activityRead(page, run)).exercise_session!.id))).toMatchObject({ from_plan_ref: expect.objectContaining({ id: planId }), items: [item(`5km ${tag}`)] });
});

test("#161 cancelling a session can keep its Activity, which stays in the time series and can take a new detail", async ({ page }) => {
  const day = dayAt(17);
  await useSession(page);
  const { entry_id: sessionId } = await command<{ entry_id: string }>(page, "exercise.session.create", { title: `水泳 ${tag}`, items: [item(`クロール ${tag}`)], time: { kind: "duration", local_date: day, duration_minutes: 30 }, domains: exercise });
  const made = await entry(page, sessionId);
  await page.goto(`/records/exercise/${sessionId}?${view(day)}`);
  await page.getByRole("button", { name: "取消する", exact: true }).click();
  await page.getByLabel("活動は残す（種目の記録だけを取り消す）").check();
  await expect(page.getByRole("table", { name: "取消前と取消後" }).getByRole("row", { name: /^共通の活動/ })).toContainText("活動は残ります");
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "取消を確定する" }).click();
  expect(JSON.parse((await sent).postData()!).payload).toMatchObject({ entry_id: sessionId, activity_action: "keep" });
  await expect(page.getByText("運動の実績を取消しました。活動は時間とともに残っています。")).toBeVisible();
  const kept = await activityRead(page, made.time_ref.id);
  expect(kept).toMatchObject({ activity: { status: "active", domains: ["exercise"] }, exercise_session: null });
  // The default still cancels both, and sends the request as before #161.
  const { entry_id: other } = await command<{ entry_id: string }>(page, "exercise.session.create", { title: `ヨガ ${tag}`, items: [item(`ヨガ ${tag}`)], time: { kind: "duration", local_date: day, duration_minutes: 20 }, domains: exercise });
  await page.goto(`/records/exercise/${other}?${view(day)}`);
  await page.getByRole("button", { name: "取消する", exact: true }).click();
  const plain = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "取消を確定する" }).click();
  expect(JSON.parse((await plain).postData()!).payload).not.toHaveProperty("activity_action");
  await expect(page.getByTestId("entry-cancelled")).toBeVisible();
  expect((await activityRead(page, (await entry(page, other)).time_ref.id)).activity.status).toBe("cancelled");
  // The kept Activity takes a new detail from its own page.
  await page.goto(`/records/activity/${made.time_ref.id}?${view(day)}`);
  await page.getByRole("button", { name: "運動の実績として記録", exact: true }).click();
  await page.getByLabel("種目", { exact: true }).fill(`平泳ぎ ${tag}`);
  await page.getByRole("button", { name: "運動の実績として記録する" }).click();
  await expect(page.getByRole("link", { name: "運動の実績を開く" })).toBeVisible();
});

test("#161 an observed Activity is confirmed as an exercise actual in the same apply from the review screen", async ({ page }) => {
  const day = dayAt(18);
  await useSession(page);
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `時計 ${tag}`, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
  const received = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: `watch-${tag}`, source_revision: "1", raw_text: `workout ${tag}`, observed_on: day,
    candidate: { kind: "activity", content: { title: `時計の運動 ${tag}`, activity_kind: "generic", domains: [], time: { kind: "duration", local_date: day, duration_minutes: 35 } } } });
  await page.goto(`/records/review?source=${received.id}`);
  const counts = await measure(page, "161-review-exercise", ["ingestion.apply"], async () => {
    await page.getByRole("button", { name: "運動の実績としても記録する" }).click();
    await page.getByLabel("種目", { exact: true }).fill(`ウォーク ${tag}`);
    await page.getByRole("button", { name: "この内容で運動の実績にする" }).click();
    await expect(page.getByTestId("candidate-exercise")).toContainText(`ウォーク ${tag}`);
    await page.getByRole("button", { name: "反映する差分を確認" }).click();
    await expect(page.getByRole("region", { name: "反映する差分" })).toContainText("運動の実績を一緒に追加");
    await page.getByRole("button", { name: "確認した内容で反映" }).click();
    await expect(page.getByRole("heading", { name: "反映した記録" })).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 1, confirmations: 1, page_transitions: 0 });
  const listed = await entries(page, day, "&kind=session");
  const recorded = listed.items.find(e => e.title === `時計の運動 ${tag}`)!;
  expect(recorded).toMatchObject({ outcome: "performed", items: [item(`ウォーク ${tag}`)], domains: exercise });
  await expect(page.getByRole("link", { name: /運動の実績（反映時の版 1/ })).toHaveAttribute("href", new RegExp(`^/records/exercise/${recorded.id}\\?`));
});

test("#161 the attach form reaches every active menu past the first page", async ({ page }) => {
  const day = dayAt(19);
  await useSession(page);
  for (let n = 0; n < 31; n++) await command(page, "exercise.menu.create", { name: `頁 ${tag} ${n}`, items: [item(`種目 ${tag} ${n}`)] });
  const { activity_id } = await command<{ activity_id: string }>(page, "activity.create", { title: `頁の確認 ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 10 }, domains: [] });
  await page.goto(`/records/activity/${activity_id}?${view(day)}`);
  await page.getByRole("button", { name: "運動の実績として記録", exact: true }).click();
  const options = page.getByLabel("種目の決め方").locator("option", { hasText: `頁 ${tag}` });
  await expect(page.getByRole("button", { name: "メニューの続きを表示" })).toBeVisible();
  const more = page.getByRole("button", { name: "メニューの続きを表示" });
  // Menus are paged by id, so a page may hold none of this story's menus: every page adds options to the whole list.
  const all = page.getByLabel("種目の決め方").locator("option");
  while (await more.isVisible()) { const before = await all.count(); await more.click(); await expect.poll(() => all.count()).toBeGreaterThan(before); }
  await expect(options).toHaveCount(31);
});

test("2026-10-27 a new session takes the title and items of a chosen past session, never its time, and is saved only by the form", async ({ page }) => {
  const older = dayAt(20), newer = dayAt(21), today = dayAt(22);
  const run = `ジョグの日 ${tag}`, gym = `ジムの日 ${tag}`, squat = `スクワット ${tag}`, pullUps = `懸垂 ${tag}`;
  await page.setViewportSize({ width: 360, height: 900 });
  // The browser's today is the story's own far-future day, so the newest window holds its past sessions.
  await page.clock.setFixedTime(new Date(`${today}T12:00:00+09:00`));
  await useSession(page);
  await command(page, "exercise.session.create", { title: run, note: null, items: [item(`ジョグ ${tag}`, { distance_m: "5000" })], time: { kind: "duration", local_date: older, duration_minutes: 30 }, domains: exercise });
  const gymItems = [item(squat, { sets: 3, reps: 10, load_kg: "40.500", note: "深めに" }), item(pullUps, { sets: 2, load_kg: "0.000" })];
  await command(page, "exercise.session.create", {
    title: gym, note: "前回のメモ", items: gymItems, time: { kind: "interval", start: `${newer}T18:00:00+09:00`, end: `${newer}T18:45:00+09:00`, timezone: zone }, domains: exercise,
  });

  await page.goto(`/domains/exercise?${view(today)}`);
  const bodies = commandBodies(page);
  const copy = page.getByRole("button", { name: "選んだ実績の内容を写す" });
  const counts = await measure(page, "exercise-session-same-as-past", ["exercise.session.create"], async () => {
    await press(page, page.getByRole("button", { name: "実績を記録", exact: true }), "Enter");
    await expect(page.getByRole("heading", { name: "運動の実績を記録" })).toBeFocused();
    await press(page, page.getByText("過去の実績と同じ内容にする（任意）", { exact: true }), "Enter");
    const picker = page.getByTestId("past-sessions");
    // Newest day first: of this story's sessions the gym day comes before the jog day (other stories of the run share the window).
    const mine = picker.getByRole("radio", { name: new RegExp(`(ジムの日|ジョグの日) ${tag}`) });
    await expect(mine).toHaveCount(2);
    await expect(mine.nth(0)).toHaveAccessibleName(new RegExp(gym));
    await expect(mine.nth(1)).toHaveAccessibleName(new RegExp(run));
    await expectNoHorizontalOverflow(page);
    // Nothing chosen yet: copying asks for a choice instead of guessing.
    await copy.click();
    await expect(picker.getByRole("alert")).toHaveText("写す実績を選んでください。");
    await mine.nth(0).focus();
    await page.keyboard.press("Space");
    await expect(mine.nth(0)).toBeChecked();
    await press(page, copy, "Enter");
    await expect(picker).toHaveCount(0);
    await expect(page.getByLabel("内容", { exact: true })).toBeFocused();
    await expect(page.getByTestId("past-copied")).toContainText(`「${gym}」の内容と種目を写しました。時間は写していません。`);
    await expect(page.getByLabel("内容", { exact: true })).toHaveValue(gym);
    await expect(page.getByTestId("exercise-item-input")).toHaveCount(2);
    await expect(group(page, 1).getByLabel("種目名", { exact: true })).toHaveValue(squat);
    await expect(group(page, 1).getByLabel("セット数（任意）", { exact: true })).toHaveValue("3");
    await expect(group(page, 1).getByLabel("回数（任意）", { exact: true })).toHaveValue("10");
    await expect(group(page, 1).getByLabel("負荷（kg・任意）", { exact: true })).toHaveValue("40.5");
    await expect(group(page, 1).getByLabel("種目のメモ（任意）", { exact: true })).toHaveValue("深めに");
    await expect(group(page, 2).getByLabel("種目名", { exact: true })).toHaveValue(pullUps);
    await expect(group(page, 2).getByLabel("回数（任意）", { exact: true })).toHaveValue("");
    await expect(group(page, 2).getByLabel("負荷（kg・任意）", { exact: true })).toHaveValue("0");
    // The time stays this form's own (today, no minutes), the entry's note is not copied, and nothing is sent yet.
    await expect(page.getByLabel("日付", { exact: true })).toHaveValue(today);
    await expect(page.getByLabel("かかった時間（分）", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("メモ（任意）", { exact: true })).toHaveValue("");
    expect(bodies).toHaveLength(0);
    await page.getByLabel("かかった時間（分）", { exact: true }).fill("50");
    await page.getByRole("button", { name: "実績を保存", exact: true }).click();
    await expect(page.getByRole("heading", { name: "保存しました" })).toBeFocused();
  });
  expect(counts).toMatchObject({ input_fields: 1, choice_fields: 1, confirmations: 1, page_transitions: 0 });
  expect(counts.activations).toEqual(["実績を記録", "過去の実績と同じ内容にする（任意）", "選んだ実績の内容を写す", "選んだ実績の内容を写す", "実績を保存"]);
  expect(bodies).toHaveLength(1);
  expect(JSON.parse(bodies[0])).toMatchObject({ kind: "exercise.session.create", payload: { title: gym, note: null, menu_ref: null, time: { kind: "duration", local_date: today, duration_minutes: 50 }, domains: exercise } });
  const saved = (await entries(page, today, "&kind=session")).items.filter(found => found.title === gym);
  expect(saved).toHaveLength(1);
  expect(saved[0].items).toEqual(gymItems);
  expect(saved[0].time).toMatchObject({ kind: "duration", local_date: today, duration_minutes: 50 });
  expect(saved[0].note).toBeNull();
  // The copied session itself is unchanged.
  const source = (await entries(page, newer, "&kind=session")).items.filter(found => found.title === gym);
  expect(source).toHaveLength(1);
  expect(source[0]).toMatchObject({ note: "前回のメモ", items: gymItems, time: { kind: "interval", minutes: 45 } });

  // Typed input is replaced only after the person agrees.
  await page.getByRole("button", { name: "続けてもう1件入力する" }).click();
  const typed = `入力中 ${tag}`;
  await page.getByLabel("内容", { exact: true }).fill(typed);
  await page.getByText("過去の実績と同じ内容にする（任意）", { exact: true }).click();
  const jog = page.getByTestId("past-sessions").getByRole("radio", { name: new RegExp(run) });
  await jog.check();
  // Closing the section forgets the choice: after reopening, the list is read again and nothing is chosen.
  await page.getByText("過去の実績と同じ内容にする（任意）", { exact: true }).click();
  await expect(page.getByTestId("past-sessions")).toHaveCount(0);
  await page.getByText("過去の実績と同じ内容にする（任意）", { exact: true }).click();
  await expect(jog).not.toBeChecked();
  await copy.click();
  await expect(page.getByTestId("past-sessions").getByRole("alert")).toHaveText("写す実績を選んでください。");
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(typed);
  await jog.check();
  const dialogs: string[] = [];
  page.once("dialog", dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await copy.click();
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain("時間・領域・メモはそのまま残します。");
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(typed);
  await expect(page.getByTestId("past-sessions")).toBeVisible();
  page.once("dialog", dialog => void dialog.accept());
  await copy.click();
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(run);
  await expect(group(page, 1).getByLabel("距離（m・任意）", { exact: true })).toHaveValue("5000");
  await expectUniqueIds(page);
  expect(bodies).toHaveLength(1);
});
