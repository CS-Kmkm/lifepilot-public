import { expect, test, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import { apiLogin, formLogin } from "./login";

// LP2 Activity/plan/time slice against a fresh synthetic server (LIFEPILOT_TEST_ORIGIN) whose
// LP2 database is a dedicated lifepilot_lp2_ test database. Every test writes to its own
// far-future dates with a run tag, and asserts values read back from the canonical APIs.
// The real login limiter admits 10 attempts a minute, successes included: stories about signing
// in use the login UI (6 attempts in a full run), the others share one session kept in memory.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 18_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
/** The first Sunday of November in the year after this run's base: New York repeats 01:00–01:59 that night. */
const fallBack = (() => {
  const year = new Date(base).getUTCFullYear() + 1;
  for (let date = 1; date <= 7; date++) if (new Date(Date.UTC(year, 10, date)).getUTCDay() === 0) return `${year}-11-0${date}`;
  throw new Error("no Sunday in the first week of November");
})();
const zone = "Asia/Tokyo";
const view = (day: string, extra = "") => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}${extra}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function signIn(page: Page) {
  await formLogin(page, password);
}
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
/** Signs this page's context in with the session shared by the stories that are not about signing in. */
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin(), password);
  session = await page.context().cookies();
}
// Only the fields the assertions read; toMatchObject checks the rest.
type Fields = Record<string, unknown>;
interface ScheduleBody { schedule: Fields; actual: Fields & { activities: (Fields & { id: string })[] } }
interface ActivityBody { activity: Fields; refs: Fields[] }
interface SummaryBody { totals: Fields; plan: { totals: Fields }; excluded: { cancelled: number }; domain_minutes_additive: boolean }
interface TimelineBody { items: (Fields & { id: string; title: string | null })[] }
interface Created { activity_id: string; schedule_id: string }
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
/** Setup through the same authenticated Command endpoint the UI uses. */
async function command(page: Page, kind: string, payload: Fields): Promise<Created> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), kind).toBe(200);
  return response.json();
}
const timelineTitled = async (page: Page, day: string, title: string) => (await api<TimelineBody>(page, `/api/lp2/timeline?${view(day)}`)).items.filter(item => item.title === title);
/**
 * Answers each leave/discard confirmation with the next queued choice and records every one asked.
 * before runs while the confirmation is still open, so the page cannot react to anything it does yet.
 */
function prompts(page: Page) {
  const answers: { accept: boolean; before?: () => Promise<void> }[] = [], messages: string[] = [];
  page.on("dialog", async dialog => {
    messages.push(dialog.message());
    const next = answers.shift();
    await next?.before?.();
    // An unexpected confirmation is dismissed and still recorded, so the count assertions catch it.
    if (next?.accept) await dialog.accept(); else await dialog.dismiss();
  });
  return { messages, answer: (accept: boolean, before?: () => Promise<void>) => { answers.push({ accept, before }); } };
}
const summary = (page: Page, day: string) => api<SummaryBody>(page, `/api/lp2/time-summary?${view(day)}`);
const idFrom = (page: Page) => uuid.exec(new URL(page.url()).pathname)![0];
/** #211: the shell's notice after a save, with its link to the saved record. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
/** The saved record the notice links to (href matching target), opened through that link; the story continues on its detail. */
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}
/** The id of the saved record the notice links to, without leaving the page. */
async function savedId(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  return uuid.exec((await savedLink(page).getAttribute("href"))!)![0];
}
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, "horizontal overflow").toBeLessThanOrEqual(size.width);
}
/** Counts what a person does on the measured path: typed fields and confirmations. */
function measured() {
  const counts = { fields: 0, confirmations: 0 };
  return {
    counts,
    fill: async (locator: Locator, value: string) => { counts.fields++; await locator.fill(value); },
    confirm: async (locator: Locator) => { counts.confirmations++; await locator.click(); },
  };
}
const record = (name: string, counts: object) => test.info().annotations.push({ type: "interaction-count", description: `${name}: ${JSON.stringify(counts)}` });
/** The desktop menu: Home/Records, the Domain workspaces, the whole-life views (plans first). Recording starts from 「＋」 (#212). */
const menuLabels = ["ホーム", "記録", "確認待ち", "1日の締め", "取得元と許可", "食事", "睡眠・体調", "運動", "仕事", "学習", "日用品", "家事", "衣服・所有物", "取り込み", "品目の整理", "表示と許可", "検索", "振り返り", "予定", "目標", "手続き", "プロジェクト・文脈", "タスク・習慣", "時間", "お金", "在庫"];
/** The page area an accepted move leaves: inert, with no recovery control outside it. */
const pageArea = (page: Page) => page.locator(".lp2-page");
const movingNotice = (page: Page) => page.getByTestId("lp2-moving");
/** Same-key recovery buttons a person could press: those not inside an inert subtree. */
const pressableRecovery = (page: Page) => page.evaluate(() => [...document.querySelectorAll("button")]
  .filter(button => /同じ操作で再試行|保存されたか確認する/.test(button.textContent ?? "") && !button.closest("[inert]")).length);

test("a direct detail URL asks for the password, stays on that URL and shows a missing record explicitly", async ({ page }) => {
  const day = dayAt(0);
  const missing = crypto.randomUUID();
  const target = `/records/activity/${missing}?${view(day, "&domains=exercise")}`;
  await page.goto(target);
  await expect(page.getByRole("heading", { name: "ログイン" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("navigation", { name: "メニュー" })).toHaveCount(0);
  await signIn(page);
  await expect(page).toHaveURL(new URL(target, page.url()).href);
  await expect(page.getByRole("heading", { name: "活動が見つかりません" })).toBeVisible();
  await expect(page.getByRole("link", { name: "← 一覧に戻る" }).first()).toHaveAttribute("href", `/manage/calendar?${view(day, "&domains=exercise")}`);
  // Only implemented destinations are in the menu: Home/Records, the Domain workspaces and the whole-life views.
  // Domain order is owner-configurable; every implemented destination must remain reachable.
  await expect.poll(async () => (await page.getByRole("navigation", { name: "メニュー" }).getByRole("link").allTextContents()).sort()).toEqual([...menuLabels].sort());
  await expect(page.getByRole("navigation", { name: "メニュー" }).getByText("生活領域", { exact: true })).toBeVisible();
  for (const heading of ["見る", "計画", "取り込みと設定"]) await expect(page.getByRole("navigation", { name: "メニュー" }).getByText(heading, { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "メニュー" }).getByText("全体管理", { exact: true })).toHaveCount(0);
  await page.goto("/");
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("heading", { name: "今日", exact: true })).toBeVisible();
});

test("a 30-minute plan becomes a 20-minute actual with one field and one confirmation; as planned needs none", async ({ page }) => {
  const day = dayAt(1);
  await useSession(page);
  await page.goto(`/records/new?mode=plan&${view(day)}`);
  await page.getByLabel("予定の内容").fill(`運動 ${tag}`);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("見積（分・任意）").fill("30");
  await page.getByLabel("運動", { exact: true }).check();
  await page.getByRole("button", { name: "予定を保存" }).click();
  await openSaved(page, /\/records\/schedule\//);
  const planId = idFrom(page);
  await expect(page.getByTestId("plan-minutes")).toHaveText("30分");

  // Measured: changed duration from the displayed plan.
  const changed = measured();
  await page.getByRole("button", { name: "時間を変えて記録" }).click();
  await changed.fill(page.getByLabel("実際にかかった時間（分）"), "20");
  await changed.confirm(page.getByRole("button", { name: "記録する" }));
  await expect(page.getByText("20分の実績を記録しました。")).toBeVisible();
  await expect(page.getByTestId("plan-actual-duration")).toHaveText("20分");
  await expect(page.getByTestId("plan-minutes")).toHaveText("30分");
  expect(changed.counts).toEqual({ fields: 1, confirmations: 1 });
  record("plan30-changed-to-actual20", changed.counts);

  const plan = await api<ScheduleBody>(page, `/api/lp2/schedules?id=${planId}`);
  expect(plan.schedule).toMatchObject({ revision: 1, status: "active", planned_minutes: 30, time: { kind: "date", local_date: day, estimated_minutes: 30 } });
  expect(plan.actual).toMatchObject({ duration_only_minutes: 20, interval_union_minutes: 0, recorded_count: 1 });
  expect(plan.actual.activities).toHaveLength(1);
  const actual = await api<ActivityBody>(page, `/api/lp2/activities?id=${plan.actual.activities[0].id}`);
  expect(actual.activity).toMatchObject({ title: `運動 ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 20 }, domains: ["exercise"], schedules: [{ id: planId, revision: 1, status: "active" }] });

  // Measured: as planned, with a lost response in between. The same operation is retried and replayed, not duplicated.
  const second = await command(page, "schedule.create", { title: `読書 ${tag}`, time: { kind: "date", local_date: day, estimated_minutes: 45 }, domains: ["learning"] });
  await page.goto(`/records/schedule/${second.schedule_id}?${view(day)}`);
  const asPlanned = measured();
  await page.getByRole("button", { name: "予定どおり記録" }).click();
  await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await asPlanned.confirm(page.getByRole("button", { name: "記録する" }));
  await expect(page.getByRole("button", { name: "同じ操作で再試行" })).toBeVisible();
  await page.getByRole("button", { name: "同じ操作で再試行" }).click();
  await expect(page.getByText("予定どおりの実績を記録しました。")).toBeVisible();
  expect(asPlanned.counts).toEqual({ fields: 0, confirmations: 1 });
  record("plan-as-planned", asPlanned.counts);
  const secondView = await api<ScheduleBody>(page,`/api/lp2/schedules?id=${second.schedule_id}`);
  expect(secondView.schedule).toMatchObject({ revision: 1, planned_minutes: 45 });
  expect(secondView.actual).toMatchObject({ duration_only_minutes: 45, recorded_count: 1 });
  expect(secondView.actual.activities).toHaveLength(1);

  // Plan and actual stay separate series in the canonical summary.
  const totals = await summary(page, day);
  expect(totals.totals).toMatchObject({ duration_only_minutes: 65, interval_union_minutes: 0, recorded_count: 2 });
  expect(totals.plan.totals).toMatchObject({ duration_only_minutes: 75, recorded_count: 2 });
  await page.goto(`/manage/time?${view(day)}`);
  await expect(page.getByTestId("actual-duration")).toHaveText("1時間5分");
  await expect(page.getByTestId("plan-estimate")).toHaveText("1時間15分");
});

test("a Task-less walk+learning interval counts 30 overall and 30 per Domain, a 20-minute duration stays separate, and correction/cancel update it", async ({ page }) => {
  const day = dayAt(2);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  await page.getByLabel("内容", { exact: true }).fill(`散歩しながら学習 ${tag}`);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("開始時刻（任意）").fill("20:00");
  await page.getByLabel("終了時刻（任意）").fill("20:30");
  await expect(page.getByLabel("長さ（分）")).toHaveValue("30");
  await expect(page.getByLabel("タイムゾーン")).toHaveValue(zone);
  await page.getByLabel("運動", { exact: true }).check();
  await page.getByLabel("学習", { exact: true }).check();
  await page.getByRole("button", { name: "記録を保存" }).click();
  await openSaved(page, /\/records\/activity\//);
  const walkId = idFrom(page);
  await expect(page.getByTestId("activity-time")).toContainText("20:00〜20:30（Asia/Tokyo、30分）");
  await expect(page.getByTestId("activity-domains")).toHaveText("運動・学習");

  // Measured: a new duration-only Activity needs at most content, date and minutes.
  await page.goto(`/records/new?${view(day)}`);
  const quick = measured();
  await quick.fill(page.getByLabel("内容", { exact: true }), `時刻不明の運動 ${tag}`);
  await quick.fill(page.getByLabel("日付", { exact: true }), day);
  await quick.fill(page.getByLabel("長さ（分）"), "20");
  await page.getByLabel("運動", { exact: true }).check();
  await page.getByRole("button", { name: "記録を保存" }).click();
  await openSaved(page, /\/records\/activity\//);
  const runId = idFrom(page);
  expect(quick.counts.fields).toBeLessThanOrEqual(3);
  record("new-duration-activity-required-fields", quick.counts);

  const first = await summary(page, day);
  expect(first.totals).toMatchObject({ interval_union_minutes: 30, interval_domain_minutes: { exercise: 30, learning: 30 }, duration_only_minutes: 20, duration_only_domain_minutes: { exercise: 20 }, recorded_count: 2 });
  expect(first.domain_minutes_additive).toBe(false);
  await page.goto(`/manage/time?${view(day)}`);
  await expect(page.getByTestId("actual-interval")).toHaveText("30分");
  await expect(page.getByTestId("actual-duration")).toHaveText("20分");
  await expect(page.getByTestId("actual-domain-exercise-interval")).toHaveText("30分");
  await expect(page.getByTestId("actual-domain-learning-interval")).toHaveText("30分");
  await expect(page.getByTestId("actual-domain-exercise-duration")).toHaveText("20分");
  await expect(page.getByTestId("domain-note")).toBeVisible();
  await expect(page.getByTestId("completeness")).toContainText("全体の取得範囲は不明");
  // No combined "day total" of interval and duration-only minutes is shown.
  await expect(page.getByText("50分")).toHaveCount(0);

  // Correct the same record: before/after is shown before saving.
  await page.goto(`/records/activity/${runId}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("長さ（分）").fill("25");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(diff.getByRole("row", { name: /時間/ })).toContainText("20分");
  await expect(diff.getByRole("row", { name: /時間/ })).toContainText("25分");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("activity-time")).toContainText("25分");
  await expect(page).toHaveURL(new RegExp(runId));
  const corrected = await api<ActivityBody>(page,`/api/lp2/activities?id=${runId}`);
  expect(corrected.activity).toMatchObject({ id: runId, revision: 2, time: { kind: "duration", duration_minutes: 25 } });
  expect((await summary(page, day)).totals).toMatchObject({ duration_only_minutes: 25, interval_union_minutes: 30, recorded_count: 2 });

  // Cancel it: the record stays, marked cancelled, and leaves the summary.
  await page.getByRole("button", { name: "取消する" }).click();
  await expect(page.getByRole("table", { name: "取消前と取消後" })).toContainText("取消済み");
  await page.getByRole("button", { name: "取消する" }).last().click();
  await expect(page.getByTestId("activity-status")).toHaveText("取消済み（時間の集計に含めません）");
  await expect(page.getByRole("button", { name: "訂正する" })).toHaveCount(0);
  const cancelled = await summary(page, day);
  expect(cancelled.totals).toMatchObject({ duration_only_minutes: 0, interval_union_minutes: 30, recorded_count: 1 });
  expect(cancelled.excluded.cancelled).toBe(1);
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${runId}`)).activity).toMatchObject({ status: "cancelled", revision: 3 });
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${walkId}`)).activity).toMatchObject({ status: "active", revision: 1 });
});

test("#230 B03: the counting definitions open from the heading's 「？」 by keyboard, and the Domain note shows only when the rows do not add up", async ({ page }) => {
  const day = dayAt(29);
  await useSession(page);
  // Two single-Domain records: the Domain rows add up to the overall figures, so the note stays behind 「？」.
  await command(page, "activity.create", { title: `朝の運動 ${tag}`, time: { kind: "interval", start: `${day}T08:00:00+09:00`, end: `${day}T08:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
  await command(page, "activity.create", { title: `学習 ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 40 }, domains: ["learning"] });
  await page.goto(`/manage/time?${view(day)}`);
  await expect(page.getByTestId("actual-interval")).toHaveText("30分");
  await expect(page.getByTestId("actual-duration")).toHaveText("40分");
  await expect(page.getByTestId("domain-note")).toHaveCount(0);
  await expect(page.locator("main .lp2-hint:visible")).toHaveCount(0);
  const help = page.getByRole("button", { name: "実績の数え方", exact: true });
  await expect(help).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("actual-help")).toBeHidden();
  await help.focus();
  await page.keyboard.press("Enter");
  await expect(help).toHaveAttribute("aria-expanded", "true");
  // The panel is labelled by its heading, so it is announced with 実績.
  const panel = page.getByRole("group", { name: "実績", exact: true });
  await expect(panel).toContainText("重なった時間は1回だけ数えます");
  await expect(panel).toContainText("時刻のある記録と合計しません");
  await expect(panel).toContainText("それぞれの領域に全量を数え");
  await page.keyboard.press("Space");
  await expect(help).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("actual-help")).toBeHidden();
  await page.getByRole("button", { name: "予定の数え方", exact: true }).click();
  await expect(page.getByRole("group", { name: "予定", exact: true })).toContainText("予定と実績は足し引きしません");
  await expect(page.getByTestId("plan-domain-note")).toHaveCount(0);
  // One record in two Domains counts in both rows: the rows exceed the overall figure and the note is shown inline.
  await command(page, "activity.create", { title: `散歩しながら学習 ${tag}`, time: { kind: "interval", start: `${day}T20:00:00+09:00`, end: `${day}T20:30:00+09:00`, timezone: zone }, domains: ["exercise", "learning"] });
  await page.reload();
  await expect(page.getByTestId("actual-interval")).toHaveText("1時間");
  await expect(page.getByTestId("domain-note")).toBeVisible();
  // A plan in two Domains does the same for the plan rows; a record with no time keeps the meaning of its count inline.
  await command(page, "schedule.create", { title: `二つの領域の予定 ${tag}`, time: { kind: "interval", start: `${day}T10:00:00+09:00`, end: `${day}T11:00:00+09:00`, timezone: zone }, domains: ["work", "learning"] });
  await command(page, "activity.create", { title: `時間不明 ${tag}`, time: { kind: "unknown", local_date: day }, domains: ["exercise"] });
  await page.reload();
  await expect(page.getByTestId("plan-domain-note")).toBeVisible();
  await expect(page.getByTestId("actual-unknown")).toHaveText("1件");
  await expect(page.getByTestId("actual-unknown-note")).toHaveText("分数には数えません。");
});

test("URL filters survive detail, back link, browser history and reload; return targets stay inside LP2", async ({ page }) => {
  const day = dayAt(3);
  await useSession(page);
  const walk = await command(page, "activity.create", { title: `朝の運動 ${tag}`, time: { kind: "interval", start: `${day}T08:00:00+09:00`, end: `${day}T08:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
  await command(page, "activity.create", { title: `学習 ${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 40 }, domains: ["learning"] });
  const listUrl = `/manage/calendar?${view(day, "&domains=exercise")}`;
  await page.goto(listUrl);
  await expect(page.getByRole("link", { name: `朝の運動 ${tag}` })).toBeVisible();
  await expect(page.getByRole("link", { name: `学習 ${tag}` })).toHaveCount(0);
  await expect(page.getByTestId("view-conditions")).toContainText("運動");

  await page.getByRole("link", { name: `朝の運動 ${tag}` }).click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${walk.activity_id}\\?`));
  // Soft navigations and history steps settle asynchronously: URLs after them are awaited assertions.
  const listHref = new URL(listUrl, page.url()).href;
  await page.getByRole("link", { name: "← 一覧に戻る" }).click();
  await expect(page).toHaveURL(listHref);
  await expect(page.getByRole("link", { name: `朝の運動 ${tag}` })).toBeVisible();

  await page.getByRole("link", { name: `朝の運動 ${tag}` }).click();
  await expect(page.getByTestId("activity-time")).toContainText("08:00〜08:30");
  await page.goBack();
  await expect(page).toHaveURL(listHref);
  await page.reload();
  await expect(page.getByRole("link", { name: `朝の運動 ${tag}` })).toBeVisible();
  await expect(page.getByTestId("view-conditions")).toContainText("運動");
  await page.goForward();
  await expect(page.getByTestId("activity-time")).toContainText("08:00〜08:30");
  await page.goBack();

  // Changing the filter is a history entry of its own.
  await page.getByText("条件を変える").click();
  await page.locator("#filter-domains-exercise").uncheck();
  await page.locator("#filter-domains-learning").check();
  await page.getByRole("button", { name: "この条件で表示" }).click();
  await expect(page).toHaveURL(/domains=learning/);
  await expect(page.getByRole("link", { name: `学習 ${tag}` })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("link", { name: `朝の運動 ${tag}` })).toBeVisible();
  await expect(page).toHaveURL(listHref);

  // Unsafe return targets fall back to the LP2 list; a safe one keeps only validated view state.
  for (const unsafe of ["https://evil.example/home", "//evil.example/home", "javascript:alert(1)", "/api/state"]) {
    await page.goto(`/records/activity/${walk.activity_id}?${view(day)}&return=${encodeURIComponent(unsafe)}`);
    await expect(page.getByRole("link", { name: "← 一覧に戻る" })).toHaveAttribute("href", `/manage/calendar?${view(day)}`);
  }
  await page.goto(`/records/activity/${walk.activity_id}?${view(day)}&return=${encodeURIComponent(`/home?from=${day}&tz=UTC&x=1`)}`);
  await expect(page.getByRole("link", { name: "← 一覧に戻る" })).toHaveAttribute("href", `/home?from=${day}&to=${day}&tz=UTC`);
});

test("session expiry keeps the typed Activity and saves it once after signing in again", async ({ page, context }) => {
  const day = dayAt(4);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = `期限切れ後に保存 ${tag}`;
  await page.getByLabel("内容", { exact: true }).fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill("15");
  await context.clearCookies();
  await page.getByRole("button", { name: "記録を保存" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(title);
  await expect(page.getByLabel("長さ（分）")).toHaveValue("15");
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、保存していません。")).toBeVisible();
  await expect(page.getByLabel("内容", { exact: true })).toHaveValue(title);
  await page.getByRole("button", { name: "記録を保存" }).click();
  await openSaved(page, /\/records\/activity\//);
  const timeline = await api<TimelineBody>(page, `/api/lp2/timeline?${view(day)}`);
  expect(timeline.items.filter(item => item.title === title)).toHaveLength(1);
  expect(timeline.items[0]).toMatchObject({ type: "activity", time: { kind: "duration", local_date: day, duration_minutes: 15 } });
});

test("an unknown save stays locked with its key through an early missing lookup and a later expiry, and the delayed original is stored once", async ({ page, context }) => {
  const day = dayAt(6);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = `遅れて届く保存 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await field.fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill("15");
  // The browser transport keeps the first send and reports a lost connection; it reaches the server only later.
  const held: { body?: string } = {};
  await page.route("**/api/lp2/commands", async route => { held.body = route.request().postData() ?? undefined; await route.abort("connectionreset"); }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  expect(held.body).toBeTruthy();
  const key = (JSON.parse(held.body!) as { payload: { operation_key: string } }).payload.operation_key;
  await expect(field).toBeDisabled();
  await expect(page.getByRole("button", { name: "記録を保存" })).toBeDisabled();

  // An early lookup finds nothing stored yet: that is not a failure, and nothing unlocks.
  await page.getByRole("button", { name: "保存されたか確認する" }).click();
  await expect(page.getByText("この時点ではまだ保存は確認できません")).toBeVisible();
  expect((await page.request.get(`/api/lp2/operations?key=${key}`)).status()).toBe(404);
  expect(await timelineTitled(page, day, title)).toHaveLength(0);
  await expect(field).toBeDisabled();
  await expect(field).toHaveValue(title);

  // A later check meets an expired session; the uncertainty survives signing in again.
  await context.clearCookies();
  await page.getByRole("button", { name: "保存されたか確認する" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、まだ確認できていません。")).toBeVisible();
  await expect(field).toBeDisabled();
  await expect(field).toHaveValue(title);
  await expect(retry).toBeEnabled();

  // The delayed original now commits, then the same operation is resent unchanged and replayed.
  const delivered = await page.request.post("/api/lp2/commands", { data: held.body, headers: { "content-type": "application/json", origin: origin() } });
  expect(delivered.status()).toBe(200);
  const stored = await delivered.json() as Created;
  const resent = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await retry.click();
  expect((await resent).postData()).toBe(held.body);
  await openSaved(page, new RegExp(`/records/activity/${stored.activity_id}\\?`));
  const saved = await timelineTitled(page, day, title);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: stored.activity_id, revision: 1, time: { kind: "duration", local_date: day, duration_minutes: 15 } });
});

test("a committed save whose successful answer cannot be read is unknown, and the same-key resend replays it once", async ({ page }) => {
  const day = dayAt(7);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = `読めない応答 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await field.fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill("35");
  // The Command really commits; only the body of its 200 answer arrives corrupted.
  const first: { body?: string; status?: number; result?: Created } = {};
  await page.route("**/api/lp2/commands", async route => {
    first.body = route.request().postData() ?? undefined;
    const response = await route.fetch();
    first.status = response.status();
    first.result = await response.json();
    // Only status and type are kept: the original length/encoding headers would not match the cut body.
    await route.fulfill({ status: response.status(), contentType: "application/json", body: "{\"activity_id\":" });
  }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  await expect(page.getByText("保存できたか確認できません。")).toBeVisible();
  await expect(page).toHaveURL(/\/records\/new\?/);
  await expect(field).toBeDisabled();
  expect(first.status).toBe(200);
  expect(first.result?.activity_id).toMatch(uuid);
  expect(await timelineTitled(page, day, title)).toHaveLength(1);

  const resent = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await page.getByRole("button", { name: "同じ操作で再試行" }).click();
  expect((await resent).postData()).toBe(first.body);
  await openSaved(page, new RegExp(`/records/activity/${first.result!.activity_id}\\?`));
  const saved = await timelineTitled(page, day, title);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: first.result!.activity_id, revision: 1, time: { kind: "duration", duration_minutes: 35 } });
});

/** A browser-side round trip finished after the old answer: its handlers have run, and the current session still holds. */
const sessionHolds = (page: Page) => page.evaluate(() => fetch("/api/auth/status", { cache: "no-store" }).then(response => response.json()));

test("leaving for Time while a save is sent keeps Time: the late successful answer does not navigate, and the record is stored once", async ({ page }) => {
  const day = dayAt(13);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = `送信中に離れる ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await field.fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill("25");
  // The Command really reaches the server and commits; only its answer is held until released.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let committed!: (result: Created) => void;
  const stored = new Promise<Created>(resolve => { committed = resolve; });
  await page.route("**/api/lp2/commands", async route => {
    const response = await route.fetch();
    committed(await response.json() as Created);
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  const created = await stored;
  await expect(field).toBeDisabled();
  expect((await timelineTitled(page, day, title)).map(item => item.id)).toEqual([created.activity_id]);

  // The warning names the sent save as possibly stored and not cancelled; the person leaves for Time.
  asked.answer(true);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).click();
  await expect(page).toHaveURL(/\/manage\/time\?/);
  const timeUrl = page.url();
  await expect(page.getByTestId("actual-duration")).toHaveText("25分");
  expect(asked.messages).toHaveLength(1);
  expect(asked.messages[0]).toContain("取り消されません");
  expect(asked.messages[0]).not.toContain("失われます");

  // Anything the old answer could start: a request for or a move to the old detail page.
  const strays: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/records/activity/")) strays.push(request.url()); });
  page.on("framenavigated", frame => { if (frame === page.mainFrame() && frame.url() !== timeUrl) strays.push(frame.url()); });
  const answer = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/commands");
  release();
  const delivered = await answer;
  expect(delivered.status()).toBe(200);
  await delivered.finished();
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  // Time still renders and takes input after the old answer was handled.
  await page.getByText("条件を変える").click();
  await page.locator("#filter-domains-exercise").check();
  await expect(page.locator("#filter-domains-exercise")).toBeChecked();
  await expect(page).toHaveURL(timeUrl);
  await expect(page.getByTestId("actual-duration")).toHaveText("25分");
  await expect(page.getByLabel("パスワード", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("lp2-saved")).toHaveCount(0);
  expect(strays).toEqual([]);
  expect(asked.messages).toHaveLength(1);
  const saved = await timelineTitled(page, day, title);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: created.activity_id, revision: 1, time: { kind: "duration", local_date: day, duration_minutes: 25 } });
});

test("switching to a plan while a save is sent starts a new form: a late 401 to the old save opens no login and leaves the plan input", async ({ page }) => {
  const day = dayAt(14);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = `古い送信への401 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await field.fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill("10");
  // The old request is held, then refused with 401 as if its session had ended before it arrived. It never reaches the server.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const intercepted = new Promise<void>(resolve => { reached = resolve; });
  await page.route("**/api/lp2/commands", async route => {
    reached();
    await held;
    await route.fulfill({ status: 401, json: { code: "unauthenticated", message: "ログインが必要です。" } });
  }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  await intercepted;
  await expect(field).toBeDisabled();

  // The same page component with another URL: the person accepts leaving the sent save and types a plan.
  asked.answer(true);
  await page.getByRole("navigation", { name: "作るものを選ぶ" }).getByRole("link", { name: "予定を作る" }).click();
  await expect(page).toHaveURL(/\/records\/new\?.*mode=plan/);
  const planUrl = page.url();
  const planTitle = page.getByLabel("予定の内容");
  await planTitle.fill(`新しい予定 ${tag}`);
  expect(asked.messages).toEqual([expect.stringContaining("取り消されません")]);

  const answer = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/commands");
  release();
  const delivered = await answer;
  expect(delivered.status()).toBe(401);
  await delivered.finished();
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  // The plan form still renders typed input after the old answer was handled, and nothing asks for the password.
  await planTitle.fill(`新しい予定（続き） ${tag}`);
  await expect(planTitle).toHaveValue(`新しい予定（続き） ${tag}`);
  await expect(planTitle).toBeEnabled();
  await expect(page.getByRole("button", { name: "予定を保存" })).toBeEnabled();
  await expect(page.getByLabel("パスワード", { exact: true })).toHaveCount(0);
  await expect(page.getByText("ログインの有効期限が切れたため")).toHaveCount(0);
  await expect(page).toHaveURL(planUrl);
  expect(asked.messages).toHaveLength(1);
  expect(await timelineTitled(page, day, title)).toHaveLength(0);
});

/** Fills the new Activity form with a duration-only record. */
async function typeActivity(page: Page, title: string, day: string, minutes: string) {
  await page.getByLabel("内容", { exact: true }).fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill(minutes);
}
/** Lets the first Command really commit and holds only its successful answer until release; later Commands reach the server untouched. */
async function holdSuccess(page: Page) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let committed!: (result: Created) => void;
  const stored = new Promise<Created>(resolve => { committed = resolve; });
  // Kept installed rather than `times: 1`: Playwright stops intercepting once its last route is gone, which would answer the held request early.
  let taken = false;
  await page.route("**/api/lp2/commands", async route => {
    if (taken) return route.continue();
    taken = true;
    const response = await route.fetch();
    committed(await response.json() as Created);
    await held;
    await route.fulfill({ response });
  });
  return { release, stored };
}
const detailPath = (url: string) => new URL(url).pathname.startsWith("/records/activity/");

test("accepting a menu link abandons the sent save at once: its success arriving before Time is rendered opens no detail, and Time is shown", async ({ page }) => {
  const day = dayAt(19);
  const asked = prompts(page);
  await useSession(page);
  // Every request for the Time route (prefetch or navigation) is held: until released the router cannot render Time, and the left form stays mounted.
  let openTime!: () => void;
  const timeHeld = new Promise<void>(resolve => { openTime = resolve; });
  const timeRequests: string[] = [];
  await page.route(url => url.pathname === "/manage/time", async route => {
    timeRequests.push(route.request().url());
    await timeHeld;
    // A held prefetch the router gave up on may be gone by now; there is nothing left to answer then.
    await route.continue().catch(() => undefined);
  });
  await page.goto(`/records/new?${view(day)}`);
  const title = `描画前に届く成功 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await typeActivity(page, title, day, "25");
  const save = await holdSuccess(page);
  await page.getByRole("button", { name: "記録を保存" }).click();
  const created = await save.stored;
  await expect(field).toBeDisabled();

  asked.answer(true);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).click();
  await expect.poll(() => asked.messages.length).toBe(1);
  await expect.poll(() => timeRequests.length).toBeGreaterThan(0);
  // Leaving is accepted, yet the form is still the page shown. It says it is moving and takes no input:
  // the same-key retry the leave made available cannot be pressed to open the record over Time.
  await expect(field).toHaveValue(title);
  await expect(page.getByTestId("actual-duration")).toHaveCount(0);
  await expect(movingNotice(page)).toContainText("「時間」へ移動しています");
  await expect(pageArea(page)).toHaveAttribute("inert", "");
  await expect(pageArea(page)).toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".lp2-page[inert] button", { hasText: "同じ操作で再試行" })).toHaveCount(1);
  expect(await pressableRecovery(page)).toBe(0);
  await expect(movingNotice(page).getByRole("button", { name: "同じ操作で再試行" })).toHaveCount(0);

  const strays: string[] = [];
  page.on("request", request => { if (detailPath(request.url())) strays.push(request.url()); });
  page.on("framenavigated", frame => { if (frame === page.mainFrame() && detailPath(frame.url())) strays.push(frame.url()); });
  const answer = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/commands");
  save.release();
  const delivered = await answer;
  expect(delivered.status()).toBe(200);
  await delivered.finished();
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  // The successful answer was handled while the left form was still mounted, and it started nothing; the page still waits for Time.
  await expect(field).toHaveValue(title);
  await expect(page.getByTestId("actual-duration")).toHaveCount(0);
  await expect(movingNotice(page)).toBeVisible();
  expect(await pressableRecovery(page)).toBe(0);
  expect(strays).toEqual([]);

  openTime();
  await expect(page).toHaveURL(/\/manage\/time\?/);
  await expect(page.getByTestId("actual-duration")).toHaveText("25分");
  await expect(field).toHaveCount(0);
  // The move is over: nothing stays inert or says it is moving, and the abandoned save announces nothing.
  await expect(movingNotice(page)).toHaveCount(0);
  await expect(page.getByTestId("lp2-saved")).toHaveCount(0);
  await expect(pageArea(page)).not.toHaveAttribute("inert");
  await expect(page.getByLabel("パスワード", { exact: true })).toHaveCount(0);
  expect(strays).toEqual([]);
  expect(asked.messages).toEqual([expect.stringContaining("取り消されません")]);
  const saved = await timelineTitled(page, day, title);
  expect(saved.map(item => item.id)).toEqual([created.activity_id]);
});

test("an accepted menu move whose client navigation fails is completed by the browser itself: no second question, nothing left inert", async ({ page }) => {
  const day = dayAt(25);
  const asked = prompts(page);
  await useSession(page);
  // Every client (RSC) request for Time fails; the browser's own document request for it is answered normally.
  let failed = 0;
  await page.route(url => url.pathname === "/manage/time", async route => {
    if (route.request().headers()["rsc"] === "1") { failed++; return route.abort("connectionreset"); }
    return route.continue();
  });
  await page.goto(`/records/new?${view(day)}`);
  await page.getByLabel("内容", { exact: true }).fill(`移動の失敗 ${tag}`);
  asked.answer(true);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).click();
  // The router falls back to loading the document; the leave was already accepted, so the page's unload guard asks nothing more.
  await expect(page).toHaveURL(/\/manage\/time\?/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("時間");
  expect(failed).toBeGreaterThan(0);
  expect(asked.messages).toEqual([expect.stringContaining("失われます")]);
  await expect(movingNotice(page)).toHaveCount(0);
  await expect(pageArea(page)).not.toHaveAttribute("inert");
});

test("staying after an accepted move that has not arrived ends the move: the page is usable, the abandoned Time never replaces it, and the same key opens the one record", async ({ page }) => {
  const day = dayAt(26);
  const asked = prompts(page);
  await useSession(page);
  // Every request for Time is held until released.
  let openTime!: () => void;
  const timeHeld = new Promise<void>(resolve => { openTime = resolve; });
  const timeRequests = new Set<Request>();
  const timeSettled = new Set<Request>();
  await page.route(url => url.pathname === "/manage/time", async route => {
    timeRequests.add(route.request());
    await timeHeld;
    await route.continue().catch(() => undefined);
  });
  const isTime = (url: string) => new URL(url).pathname === "/manage/time";
  page.on("requestfinished", request => { if (isTime(request.url())) timeSettled.add(request); });
  page.on("requestfailed", request => { if (isTime(request.url())) timeSettled.add(request); });
  await page.goto(`/records/new?${view(day)}`);
  const title = `移動をやめて続ける ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await typeActivity(page, title, day, "30");
  const sent: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") sent.push(request.postData() ?? ""); });
  const save = await holdSuccess(page);
  await page.getByRole("button", { name: "記録を保存" }).click();
  const created = await save.stored;
  await expect(field).toBeDisabled();

  asked.answer(true);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).click();
  await expect.poll(() => timeRequests.size).toBeGreaterThan(0);
  await expect(movingNotice(page)).toBeVisible();
  expect(await pressableRecovery(page)).toBe(0);
  // The held save answer arrives while moving and starts nothing.
  const answer = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/commands");
  save.release();
  await (await answer).finished();
  await expect(page).toHaveURL(/\/records\/new\?/);

  // The person stays: the page is usable again and offers the same-key recovery the accepted leave left.
  await movingNotice(page).getByRole("button", { name: "この画面で続ける" }).click();
  await expect(movingNotice(page)).toHaveCount(0);
  await expect(pageArea(page)).not.toHaveAttribute("inert");
  await expect(leftNotice(page)).toBeVisible();
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeEnabled();
  await expect(field).toHaveValue(title);

  // The abandoned Time answers now: they do not replace this page.
  openTime();
  // Next can also prefetch/retry Time requests that never reach this route handler. Wait for
  // each request actually held here, instead of comparing unrelated global event counts.
  await expect.poll(() => [...timeRequests].every(request => timeSettled.has(request))).toBe(true);
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  await expect(page).toHaveURL(/\/records\/new\?/);
  await expect(field).toHaveValue(title);
  await expect(page.getByTestId("actual-duration")).toHaveCount(0);

  // The same bytes replay the one stored record, and its own move to it is not blocked.
  const resent = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await retry.click();
  expect((await resent).postData()).toBe(sent[0]);
  await openSaved(page, new RegExp(`/records/activity/${created.activity_id}\\?`));
  expect(asked.messages).toEqual([expect.stringContaining("取り消されません")]);
  const saved = await timelineTitled(page, day, title);
  expect(saved.map(item => item.id)).toEqual([created.activity_id]);
});

test("accepting Back abandons the sent save at once: a 401 delivered while the leave was being confirmed opens no login on Home", async ({ page }) => {
  const day = dayAt(20);
  const asked = prompts(page);
  await useSession(page);
  const home = `/home?${view(day)}`;
  await page.goto(home);
  await page.getByRole("main").getByRole("link", { name: "活動を記録", exact: true }).click();
  await expect(page).toHaveURL(/\/records\/new\?/);
  const homeHref = new URL(home, page.url()).href;
  const title = `戻る確認中の401 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await typeActivity(page, title, day, "10");
  // The old request is held, then refused with 401 without reaching the server.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const intercepted = new Promise<void>(resolve => { reached = resolve; });
  let answered!: () => void;
  const fulfilled = new Promise<void>(resolve => { answered = resolve; });
  await page.route("**/api/lp2/commands", async route => {
    reached();
    await held;
    await route.fulfill({ status: 401, json: { code: "unauthenticated", message: "ログインが必要です。" } });
    answered();
  }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  await intercepted;
  await expect(field).toBeDisabled();

  // The 401 is handed to the browser before the person answers: the page can act on it only once Back is accepted.
  // Limited as a negative control: Back's target cannot be held, so the form may unmount before the 401 is read.
  // The held-target menu story above is the deterministic regression for an answer arriving after an accepted leave.
  asked.answer(true, async () => { release(); await fulfilled; });
  await page.goBack();
  await expect(page).toHaveURL(homeHref);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("この日");
  // The accepted Back move ended on Home: it is not left inert or announced as still moving.
  await expect(movingNotice(page)).toHaveCount(0);
  await expect(pageArea(page)).not.toHaveAttribute("inert");
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  await expect(page.getByLabel("パスワード", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  await expect(page).toHaveURL(homeHref);
  expect(asked.messages).toEqual([expect.stringContaining("取り消されません")]);
  expect(await timelineTitled(page, day, title)).toHaveLength(0);
});

test("staying keeps the sent save: after a refused menu link and Back, its answer still opens the saved record, sent once with its key", async ({ page }) => {
  const day = dayAt(21);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/home?${view(day)}`);
  await page.getByRole("main").getByRole("link", { name: "活動を記録", exact: true }).click();
  await expect(page).toHaveURL(/\/records\/new\?/);
  const form = page.url();
  const title = `とどまって完了 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await typeActivity(page, title, day, "15");
  const sent: string[] = [];
  // Only this form's save: Home, which the save returns to, sends its own routine extension.
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands" && request.postDataJSON()?.kind === "activity.create") sent.push(request.postData() ?? ""); });
  const save = await holdSuccess(page);
  await page.getByRole("button", { name: "記録を保存" }).click();
  const created = await save.stored;
  await expect(field).toBeDisabled();

  asked.answer(false);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).click();
  await expect.poll(() => asked.messages.length).toBe(1);
  asked.answer(false);
  await page.goBack();
  await expect.poll(() => asked.messages.length).toBe(2);
  await expect(page).toHaveURL(form);
  await expect(field).toHaveValue(title);

  // The same operation finishes on the page that stayed, and its own move back to Home (where the form was opened)
  // is not blocked; Home says it was saved and links the record.
  save.release();
  await expect(page).toHaveURL(/\/home\?/);
  await openSaved(page, new RegExp(`/records/activity/${created.activity_id}\\?`));
  expect(sent).toHaveLength(1);
  const key = (JSON.parse(sent[0]) as { payload: { operation_key: string } }).payload.operation_key;
  expect(await api<Created>(page, `/api/lp2/operations?key=${key}`)).toMatchObject({ activity_id: created.activity_id });
  expect(asked.messages).toHaveLength(2);
  expect(await timelineTitled(page, day, title)).toHaveLength(1);
});

/** The typed value is still in the same input element: the form was not mounted again. */
async function kept(field: Locator, element: Awaited<ReturnType<Locator["elementHandle"]>>, value: string) {
  await expect(field).toHaveValue(value);
  expect(await element!.evaluate(node => node.isConnected)).toBe(true);
}
const formTabs = (page: Page) => page.getByRole("navigation", { name: "作るものを選ぶ" });
/**
 * The link to the Activity form of the shown view, under 「＋」 (記録を追加). It was the menu's 活動を記録 until #212 and carries
 * the same view. Opens the list first.
 */
async function menuRecord(page: Page) {
  await page.locator(".lp2-topbar").getByRole("button", { name: "記録を追加" }).click();
  return page.getByRole("dialog", { name: "記録を追加" }).getByRole("link", { name: "活動", exact: true });
}

test("the bare new-record URL and its spelled-out form are one form: the active tab, Back/Forward and the menu keep the typed input without asking", async ({ page }) => {
  const asked = prompts(page);
  await useSession(page);
  // The bare URL is the Activity form of today in Asia/Tokyo; its active tab spells that out, and Back returns to the bare text.
  await page.goto("/records/new");
  const title = page.getByLabel("内容", { exact: true });
  const draft = `同じフォーム ${tag}`;
  await title.fill(draft);
  const typed = await title.elementHandle();
  await formTabs(page).getByRole("link", { name: "活動を記録" }).click();
  await expect(page).toHaveURL(/\/records\/new\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}&tz=Asia%2FTokyo$/);
  const spelled = page.url();
  await kept(title, typed, draft);
  await page.goBack();
  await expect(page).toHaveURL(/\/records\/new$/);
  await kept(title, typed, draft);
  await page.goForward();
  await expect(page).toHaveURL(spelled);
  // The menu now carries the spelled-out view: still this form.
  await (await menuRecord(page)).click();
  await expect(page).toHaveURL(spelled);
  await kept(title, typed, draft);
  expect(asked.messages).toEqual([]);
});

test("a bare new-record form opened before midnight stays one form after midnight: its tab, Back and the menu keep the input without asking", async ({ page }) => {
  const day = dayAt(27);
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const asked = prompts(page);
  // The browser's clock (not the server's) starts two minutes before midnight in Asia/Tokyo and keeps running.
  await page.clock.install({ time: new Date(`${day}T23:58:00+09:00`) });
  await useSession(page);
  await page.goto("/records/new");
  const title = page.getByLabel("内容", { exact: true });
  await expect(page.getByLabel("日付", { exact: true })).toHaveValue(day);
  const draft = `日付をまたぐ入力 ${tag}`;
  await title.fill(draft);
  const typed = await title.elementHandle();
  // Midnight passes while the form is open.
  await page.clock.setSystemTime(new Date(`${next}T00:02:00+09:00`));
  // The active tab spells out the day this form shows, not the new day: the same form, nothing asked.
  const spelled = new URL(`/records/new?${view(day)}`, page.url()).href;
  await formTabs(page).getByRole("link", { name: "活動を記録" }).click();
  await expect(page).toHaveURL(spelled);
  await kept(title, typed, draft);
  await expect(page.getByLabel("日付", { exact: true })).toHaveValue(day);
  // Back to the bare URL and Forward again are still this form, compared under the day it was shown.
  await page.goBack();
  await expect(page).toHaveURL(/\/records\/new$/);
  await kept(title, typed, draft);
  await page.goForward();
  await expect(page).toHaveURL(spelled);
  await kept(title, typed, draft);
  // The menu carries the spelled-out view of the same shown day.
  const entry = await menuRecord(page);
  await expect(entry).toHaveAttribute("href", `/records/new?${view(day)}`);
  await entry.click();
  await expect(page).toHaveURL(spelled);
  await kept(title, typed, draft);
  expect(asked.messages).toEqual([]);
  await expect(movingNotice(page)).toHaveCount(0);
  // A different form (the plan tab) still asks, and staying keeps the input.
  asked.answer(false);
  await formTabs(page).getByRole("link", { name: "予定を作る" }).click();
  await expect.poll(() => asked.messages.length).toBe(1);
  expect(asked.messages[0]).toContain("失われます");
  await expect(page).toHaveURL(spelled);
  await kept(title, typed, draft);
});

test("a plan URL with mode first and the period reordered is the same form as its active tab; the menu's Activity form still asks", async ({ page }) => {
  const day = dayAt(22);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?mode=plan&tz=${encodeURIComponent(zone)}&to=${day}&from=${day}`);
  const planTitle = page.getByLabel("予定の内容");
  const planDraft = `同じ予定フォーム ${tag}`;
  await planTitle.fill(planDraft);
  const planTyped = await planTitle.elementHandle();
  await formTabs(page).getByRole("link", { name: "予定を作る" }).click();
  await expect(page).toHaveURL(new URL(`/records/new?${view(day)}&mode=plan`, page.url()).href);
  const planUrl = page.url();
  await kept(planTitle, planTyped, planDraft);
  expect(asked.messages).toEqual([]);
  // The menu's 記録 opens the Activity form of this view: a different form, so it asks, and staying keeps the plan.
  asked.answer(false);
  await (await menuRecord(page)).click();
  await expect.poll(() => asked.messages.length).toBe(1);
  expect(asked.messages[0]).toContain("失われます");
  await expect(page).toHaveURL(planUrl);
  await kept(planTitle, planTyped, planDraft);
});

test("a detail correction survives session expiry, then a concurrent change is compared again explicitly before the same record is saved", async ({ page, context }) => {
  const day = dayAt(8);
  await useSession(page);
  const title = `訂正中に期限切れ ${tag}`;
  const created = await command(page, "activity.create", { title, time: { kind: "duration", local_date: day, duration_minutes: 20 }, domains: [] });
  const id = created.activity_id;
  await page.goto(`/records/activity/${id}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  const minutes = page.getByLabel("長さ（分）");
  await minutes.fill("25");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const timeRow = page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /時間/ });
  await expect(timeRow).toContainText("20分");
  await expect(timeRow).toContainText("25分");

  // Another authenticated request changes 20 -> 22 while this page still shows revision 1.
  const before = await api<ActivityBody>(page, `/api/lp2/activities?id=${id}`);
  await command(page, "activity.correct", { title, activity_kind: before.activity.activity_kind, time: { kind: "duration", local_date: day, duration_minutes: 22 }, domains: [], activity_id: id, expected_revisions: before.refs });

  // Saving meets an expired session: the proposal and typed value stay on screen.
  await context.clearCookies();
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await expect(timeRow).toContainText("25分");
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、保存していません。")).toBeVisible();
  // The refetch after login shows the newer record and refuses to send the old comparison.
  await expect(page.getByTestId("activity-time")).toContainText("22分");
  await expect(page.getByText("操作を始めた後にほかの操作で変更されました")).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toBeDisabled();
  await page.getByRole("button", { name: "入力に戻る" }).click();
  await expect(minutes).toHaveValue("25");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(page.getByText("操作を始めた後にほかの操作で変更されました")).toHaveCount(0);
  await expect(timeRow).toContainText("22分");
  await expect(timeRow).toContainText("25分");
  await expect(timeRow).not.toContainText("20分");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("activity-time")).toContainText("25分");
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${id}`)).activity).toMatchObject({ id, revision: 3, time: { kind: "duration", duration_minutes: 25 } });
  expect(await timelineTitled(page, day, title)).toHaveLength(1);
});

test("typed input asks before a link or browser Back/Forward leaves it; staying keeps the input and history, leaving discards it", async ({ page }) => {
  const day = dayAt(9);
  const asked = prompts(page);
  await useSession(page);
  const home = `/home?${view(day)}`;
  await page.goto(home);
  await page.getByRole("main").getByRole("link", { name: "活動を記録", exact: true }).click();
  await expect(page).toHaveURL(/\/records\/new\?/);
  const form = page.url();
  const title = page.getByLabel("内容", { exact: true });
  const draft = `途中の入力 ${tag}`;
  await title.fill(draft);
  let entries = await page.evaluate(() => history.length);
  const stayed = async (count: number) => {
    await expect.poll(() => asked.messages.length).toBe(count);
    await expect(page).toHaveURL(form);
    await expect(title).toHaveValue(draft);
    expect(await page.evaluate(() => history.length)).toBe(entries);
  };

  // A menu link activated from the keyboard, the return link, and browser Back: stay each time.
  asked.answer(false);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).press("Enter");
  await stayed(1);
  asked.answer(false);
  await page.getByRole("link", { name: "← 戻る" }).click();
  await stayed(2);
  asked.answer(false);
  await page.goBack();
  await stayed(3);

  // Back again, this time leaving.
  asked.answer(true);
  await page.goBack();
  await expect(page).toHaveURL(new URL(home, form).href);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("この日");

  // Nothing unsaved remains, so Forward asks nothing and finds the discarded form empty.
  await page.goForward();
  await expect(page).toHaveURL(form);
  await expect(title).toHaveValue("");
  expect(asked.messages).toHaveLength(4);
  // Leaving by a menu link; Back from a page with nothing typed asks nothing.
  await title.fill(draft);
  asked.answer(true);
  await page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name: "時間" }).click();
  await expect(page).toHaveURL(/\/manage\/time\?/);
  await page.goBack();
  await expect(page).toHaveURL(form);
  expect(asked.messages).toHaveLength(5);

  // Browser Forward from typed input: stay, then leave.
  entries = await page.evaluate(() => history.length);
  await title.fill(draft);
  asked.answer(false);
  await page.goForward();
  await stayed(6);
  asked.answer(true);
  await page.goForward();
  await expect(page).toHaveURL(/\/manage\/time\?/);
  expect(asked.messages).toHaveLength(7);
  for (const message of asked.messages) expect(message).toContain("離れますか");
});

test("a typed changed duration or plan correction asks before it is discarded, and a saved one navigates without a warning", async ({ page }) => {
  const day = dayAt(10);
  const asked = prompts(page);
  await useSession(page);
  const plan = await command(page, "schedule.create", { title: `変える途中 ${tag}`, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: [] });
  const detail = `/records/schedule/${plan.schedule_id}?${view(day)}`;
  await page.goto(detail);
  const here = page.url();
  await page.getByRole("button", { name: "時間を変えて記録" }).click();
  const minutes = page.getByLabel("実際にかかった時間（分）");
  await minutes.fill("15");

  // Cancel and the return link ask; staying keeps the value.
  asked.answer(false);
  await page.getByRole("button", { name: "やめる", exact: true }).click();
  await expect.poll(() => asked.messages.length).toBe(1);
  expect(asked.messages[0]).toContain("破棄しますか");
  await expect(minutes).toHaveValue("15");
  asked.answer(false);
  await page.getByRole("link", { name: "← 一覧に戻る" }).click();
  await expect.poll(() => asked.messages.length).toBe(2);
  expect(asked.messages[1]).toContain("離れますか");
  await expect(page).toHaveURL(here);
  await expect(minutes).toHaveValue("15");
  asked.answer(true);
  await page.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(minutes).toHaveCount(0);

  // The plan correction form asks before its edited values are discarded.
  await page.getByRole("button", { name: "予定を訂正" }).click();
  const planTitle = page.getByLabel("予定の内容");
  await planTitle.fill(`変える途中（訂正） ${tag}`);
  asked.answer(false);
  await page.getByRole("button", { name: "訂正をやめる" }).click();
  await expect.poll(() => asked.messages.length).toBe(4);
  await expect(planTitle).toHaveValue(`変える途中（訂正） ${tag}`);
  asked.answer(true);
  await page.getByRole("button", { name: "訂正をやめる" }).click();
  await expect(planTitle).toHaveCount(0);
  expect(asked.messages.slice(2)).toEqual(Array(3).fill(expect.stringContaining("破棄しますか")));

  // A recorded changed duration is saved: moving on asks nothing.
  await page.getByRole("button", { name: "時間を変えて記録" }).click();
  await minutes.fill("15");
  await page.getByRole("button", { name: "記録する", exact: true }).click();
  await expect(page.getByText("15分の実績を記録しました。")).toBeVisible();
  await page.getByRole("link", { name: "記録した実績を開く" }).click();
  await expect(page).toHaveURL(/\/records\/activity\//);
  expect(asked.messages).toHaveLength(5);
  const saved = await api<ScheduleBody>(page, `/api/lp2/schedules?id=${plan.schedule_id}`);
  expect(saved.schedule).toMatchObject({ revision: 1, title: `変える途中 ${tag}`, planned_minutes: 30 });
  expect(saved.actual).toMatchObject({ duration_only_minutes: 15, recorded_count: 1 });
});

test("a logout that did not complete keeps the page and its input until a retry signs out", async ({ page }) => {
  const day = dayAt(11);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = page.getByLabel("内容", { exact: true });
  await title.fill(`ログアウト前 ${tag}`);
  const logout = page.getByRole("button", { name: "ログアウト", exact: true });
  const passwordField = page.getByLabel("パスワード", { exact: true });
  // Neither the logout nor the status check reaches the server: the outcome is unknown.
  await page.route("**/api/auth/logout", route => route.abort("connectionrefused"), { times: 2 });
  await page.route("**/api/auth/status", route => route.abort("connectionrefused"), { times: 1 });
  asked.answer(true);
  await logout.click();
  await expect(page.getByRole("alert").filter({ hasText: "ログアウトできたか確認できませんでした" })).toBeVisible();
  await expect(passwordField).toHaveCount(0);
  await expect(title).toHaveValue(`ログアウト前 ${tag}`);
  // The status check answers: the session is still there, and the page says so.
  asked.answer(true);
  await page.getByRole("button", { name: "もう一度ログアウトする" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "ログアウトできませんでした。まだログインしたままです。" })).toBeVisible();
  await expect(passwordField).toHaveCount(0);
  await expect(title).toHaveValue(`ログアウト前 ${tag}`);
  expect((await api<{ authenticated: boolean }>(page, "/api/auth/status")).authenticated).toBe(true);
  // The logout reaches the server.
  asked.answer(true);
  await logout.click();
  await expect(passwordField).toBeVisible();
  expect((await api<{ authenticated: boolean }>(page, "/api/auth/status")).authenticated).toBe(false);
  expect(asked.messages).toHaveLength(3);
});

test("choosing to stay at the logout prompt keeps the page, its typed input and the session", async ({ page }) => {
  const day = dayAt(28);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = page.getByLabel("内容", { exact: true });
  await title.fill(`留まる ${tag}`);
  const before = page.url();
  let logouts = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/auth/logout") logouts++; });
  asked.answer(false);
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect.poll(() => asked.messages.length).toBe(1);
  expect(asked.messages[0]).toContain("このページを離れると失われます");
  await expect(title).toHaveValue(`留まる ${tag}`);
  expect(page.url()).toBe(before);
  await expect(page.getByLabel("パスワード", { exact: true })).toHaveCount(0);
  expect(logouts).toBe(0);
  expect((await api<{ authenticated: boolean }>(page, "/api/auth/status")).authenticated).toBe(true);
});

test("an unsaved settings change states where it is kept, asks before Reload and is not restored by it", async ({ page }) => {
  await useSession(page);
  await page.goto("/settings");
  await expect(page.getByText("未保存の入力はこの画面にいる間だけ保持されます。", { exact: true })).toBeVisible();
  const toggle = page.getByLabel("仕事情報を検索に表示", { exact: true });
  const saved = await toggle.isChecked();
  await toggle.click();
  await expect(toggle).toBeChecked({ checked: !saved });
  const kinds: string[] = [];
  page.once("dialog", async dialog => { kinds.push(dialog.type()); await dialog.accept(); });
  await page.reload();
  expect(kinds).toEqual(["beforeunload"]);
  // Reload is no promise to keep the draft: the stored value comes back.
  await expect(page.getByLabel("仕事情報を検索に表示", { exact: true })).toBeChecked({ checked: saved });
});

/** The next logout is answered 503 without reaching the server; the real status check then finds the session still there. */
const refuseLogout = (page: Page) => page.route("**/api/auth/logout", route => route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "一時的に利用できません。" } }), { times: 1 });
const leftNotice = (page: Page) => page.getByText("この画面を離れる操作を受け付けたため");
const logoutRefused = (page: Page) => page.getByRole("alert").filter({ hasText: "ログアウトできませんでした。まだログインしたままです。" });

test("a failed logout accepted while a save is sent leaves it unknown, not saving: the late success opens nothing, and the same-key retry completes the one record", async ({ page }) => {
  const day = dayAt(23);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  // The next logout is refused while the status remains authenticated.
  await refuseLogout(page);
  const title = `ログアウト失敗後の再試行 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await typeActivity(page, title, day, "20");
  const sent: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") sent.push(request.postData() ?? ""); });
  const save = await holdSuccess(page);
  await page.getByRole("button", { name: "記録を保存" }).click();
  const created = await save.stored;
  await expect(page.getByText("保存しています…")).toBeVisible();
  await expect(field).toBeDisabled();

  asked.answer(true);
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect(logoutRefused(page)).toBeVisible();
  // At the accepted logout the sent save stopped being awaited here: it is unknown with both recoveries, not still saving.
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  const lookup = page.getByRole("button", { name: "保存されたか確認する" });
  await expect(leftNotice(page)).toBeVisible();
  await expect(page.getByText("保存しています…")).toHaveCount(0);
  await expect(retry).toBeEnabled();
  await expect(lookup).toBeEnabled();

  const strays: string[] = [];
  page.on("request", request => { if (detailPath(request.url())) strays.push(request.url()); });
  page.on("framenavigated", frame => { if (frame === page.mainFrame() && detailPath(frame.url())) strays.push(frame.url()); });
  const answer = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/commands");
  save.release();
  const delivered = await answer;
  expect(delivered.status()).toBe(200);
  await delivered.finished();
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  // The old success was handled and changed nothing: same form, locked input, the recovery still offered.
  await expect(page).toHaveURL(/\/records\/new\?/);
  await expect(field).toHaveValue(title);
  await expect(field).toBeDisabled();
  await expect(leftNotice(page)).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(page.getByLabel("パスワード", { exact: true })).toHaveCount(0);
  expect(strays).toEqual([]);
  expect(sent).toHaveLength(1);

  // The person retries on the page that stayed: the same bytes and key replay the stored record, and its own move to it follows.
  const resent = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await retry.click();
  expect((await resent).postData()).toBe(sent[0]);
  await openSaved(page, new RegExp(`/records/activity/${created.activity_id}\\?`));
  expect(sent).toHaveLength(2);
  expect(asked.messages).toEqual([expect.stringContaining("取り消されません")]);
  const saved = await timelineTitled(page, day, title);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: created.activity_id, revision: 1, time: { kind: "duration", local_date: day, duration_minutes: 20 } });
});

test("a failed logout accepted while a lookup is checking ends the checking: its late found answer opens nothing, and a new lookup of the same key completes once", async ({ page }) => {
  const day = dayAt(24);
  const asked = prompts(page);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  // The next logout is refused while the status remains authenticated.
  await refuseLogout(page);
  const title = `ログアウト失敗後の照会 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await typeActivity(page, title, day, "40");
  // The save really commits; only its answer is lost.
  const first: { body?: string; result?: Created } = {};
  await page.route("**/api/lp2/commands", async route => {
    first.body = route.request().postData() ?? undefined;
    first.result = await (await route.fetch()).json() as Created;
    await route.abort("connectionreset");
  }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  const lookup = page.getByRole("button", { name: "保存されたか確認する" });
  await expect(lookup).toBeEnabled();
  expect(first.result?.activity_id).toMatch(uuid);
  const key = (JSON.parse(first.body!) as { payload: { operation_key: string } }).payload.operation_key;

  // The lookup reaches the server and finds the result; only its answer is held.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reached!: (status: number) => void;
  const found = new Promise<number>(resolve => { reached = resolve; });
  // Kept installed so the one-shot logout route is never the last one removed while this lookup is held; later lookups reach the server untouched.
  let taken = false;
  await page.route(url => url.pathname === "/api/lp2/operations", async route => {
    if (taken) return route.continue();
    taken = true;
    const response = await route.fetch();
    reached(response.status());
    await held;
    await route.fulfill({ response });
  });
  await lookup.click();
  expect(await found).toBe(200);
  const checking = page.getByRole("button", { name: "確認しています…" });
  await expect(checking).toBeDisabled();

  asked.answer(true);
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect(logoutRefused(page)).toBeVisible();
  // The held lookup is no longer awaited here: checking ends and both recoveries are offered again.
  await expect(leftNotice(page)).toBeVisible();
  await expect(checking).toHaveCount(0);
  await expect(lookup).toBeEnabled();
  await expect(page.getByRole("button", { name: "同じ操作で再試行" })).toBeEnabled();

  const strays: string[] = [];
  page.on("request", request => { if (detailPath(request.url())) strays.push(request.url()); });
  page.on("framenavigated", frame => { if (frame === page.mainFrame() && detailPath(frame.url())) strays.push(frame.url()); });
  const answer = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/operations");
  release();
  const delivered = await answer;
  expect(delivered.status()).toBe(200);
  await delivered.finished();
  expect(await sessionHolds(page)).toMatchObject({ authenticated: true });
  // The found result of the old lookup completes nothing here.
  await expect(page).toHaveURL(/\/records\/new\?/);
  await expect(field).toHaveValue(title);
  await expect(field).toBeDisabled();
  await expect(leftNotice(page)).toBeVisible();
  await expect(lookup).toBeEnabled();
  expect(strays).toEqual([]);

  // A lookup the person starts now asks for the same key and completes with the one stored record.
  const again = page.waitForRequest(request => new URL(request.url()).pathname === "/api/lp2/operations");
  await lookup.click();
  expect(new URL((await again).url()).searchParams.get("key")).toBe(key);
  await openSaved(page, new RegExp(`/records/activity/${first.result!.activity_id}\\?`));
  expect(asked.messages).toEqual([expect.stringContaining("取り消されません")]);
  const saved = await timelineTitled(page, day, title);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: first.result!.activity_id, revision: 1, time: { kind: "duration", local_date: day, duration_minutes: 40 } });
});

test("a correction whose answer was lost is settled by its own key after expiry and login: no other-operation notice or rebase, one revision", async ({ page, context }) => {
  const day = dayAt(15);
  await useSession(page);
  const title = `自分の訂正の結果 ${tag}`;
  const id = (await command(page, "activity.create", { title, time: { kind: "duration", local_date: day, duration_minutes: 20 }, domains: [] })).activity_id;
  await page.goto(`/records/activity/${id}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("長さ（分）").fill("25");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  // The correction really commits; only its answer is lost.
  const first: { body?: string; status?: number } = {};
  await page.route("**/api/lp2/commands", async route => {
    first.body = route.request().postData() ?? undefined;
    first.status = (await route.fetch()).status();
    await route.abort("connectionreset");
  }, { times: 1 });
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  const resolve = page.getByRole("button", { name: "保存されたか確認する" });
  await expect(resolve).toBeVisible();
  expect(first.status).toBe(200);
  const key = (JSON.parse(first.body!) as { payload: { operation_key: string } }).payload.operation_key;
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${id}`)).activity).toMatchObject({ revision: 2, time: { duration_minutes: 25 } });

  // The lookup meets an expired session; signing in reads the record again, now at revision 2.
  await context.clearCookies();
  await resolve.click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、まだ確認できていません。")).toBeVisible();
  await expect(page.getByTestId("activity-time")).toContainText("25分");
  // The newer version may be this page's own correction: not called another operation's change, and nothing offers to rebase.
  await expect(page.getByTestId("moved-pending")).toBeVisible();
  await expect(page.getByText("ほかの操作")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "最新の内容と比べ直す" })).toHaveCount(0);
  const timeRow = page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /時間/ });
  await expect(timeRow).toContainText("20分");
  await expect(timeRow).toContainText("25分");

  // The same key settles it: the lookup finds the stored result.
  const lookup = page.waitForRequest(request => new URL(request.url()).pathname === "/api/lp2/operations");
  await resolve.click();
  expect(new URL((await lookup).url()).searchParams.get("key")).toBe(key);
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("moved-pending")).toHaveCount(0);
  await expect(page.getByText("ほかの操作")).toHaveCount(0);
  await expect(page.getByTestId("activity-time")).toContainText("25分");
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${id}`)).activity).toMatchObject({ id, revision: 2, time: { kind: "duration", duration_minutes: 25 } });
  expect(await timelineTitled(page, day, title)).toHaveLength(1);
});

test("resends refused before the Command (a missing-route page, a rate limit, an origin refusal) keep the same body locked; the original then commits and the resend replays one record", async ({ page }) => {
  const day = dayAt(16);
  await useSession(page);
  await page.goto(`/records/new?${view(day)}`);
  const title = `手前で断られた再送 ${tag}`;
  const field = page.getByLabel("内容", { exact: true });
  await field.fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）").fill("30");
  const held: { body?: string } = {};
  await page.route("**/api/lp2/commands", async route => { held.body = route.request().postData() ?? undefined; await route.abort("connectionreset"); }, { times: 1 });
  await page.getByRole("button", { name: "記録を保存" }).click();
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  expect(held.body).toBeTruthy();

  // None of these answers comes from the Command, so none of them says whether the first send is stored.
  const answers = [
    { status: 404, contentType: "text/html", body: "<!DOCTYPE html><title>404: This page could not be found.</title>" },
    { status: 429, contentType: "application/json", body: JSON.stringify({ code: "RATE_LIMITED", message: "少し待ってから、もう一度お試しください。" }) },
    { status: 403, contentType: "application/json", body: JSON.stringify({ code: "ORIGIN_REJECTED", message: "この画面からの操作を確認できません。" }) },
  ];
  const resent: string[] = [];
  for (const answer of answers) {
    await page.route("**/api/lp2/commands", async route => { resent.push(route.request().postData() ?? ""); await route.fulfill(answer); }, { times: 1 });
    await retry.click();
    await expect.poll(() => resent.length).toBe(answers.indexOf(answer) + 1);
    await expect(retry).toBeVisible();
    await expect(page.getByText("保存できたか確認できません。")).toBeVisible();
    await expect(field).toBeDisabled();
    await expect(field).toHaveValue(title);
    await expect(page.getByRole("button", { name: "記録を保存" })).toBeDisabled();
    expect(await timelineTitled(page, day, title)).toHaveLength(0);
  }
  expect(resent).toEqual(answers.map(() => held.body));

  // The original reaches the server now; the same body is resent and replayed.
  const delivered = await page.request.post("/api/lp2/commands", { data: held.body, headers: { "content-type": "application/json", origin: origin() } });
  expect(delivered.status()).toBe(200);
  const stored = await delivered.json() as Created;
  const last = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await retry.click();
  expect((await last).postData()).toBe(held.body);
  await openSaved(page, new RegExp(`/records/activity/${stored.activity_id}\\?`));
  const saved = await timelineTitled(page, day, title);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: stored.activity_id, revision: 1, time: { kind: "duration", local_date: day, duration_minutes: 30 } });
});

test("a repeated-hour interval corrected to its later occurrence shows both offsets, is saved as a change and stores the later instants", async ({ page }) => {
  await useSession(page);
  const york = "America/New_York";
  const id = (await command(page, "activity.create", { title: `2回ある時刻 ${tag}`, time: { kind: "interval", start: `${fallBack}T01:10:00-04:00`, end: `${fallBack}T01:40:00-04:00`, timezone: york }, domains: [] })).activity_id;
  await page.goto(`/records/activity/${id}?${view(fallBack)}`);
  await expect(page.getByTestId("activity-time")).toContainText("01:10（1回目・UTC-04:00）〜01:40（1回目・UTC-04:00）（America/New_York、30分）");
  await page.getByRole("button", { name: "訂正する" }).click();
  const start = page.getByRole("group", { name: /開始の01:10は/ }), end = page.getByRole("group", { name: /終了の01:40は/ });
  await expect(start.getByRole("radio", { name: "早い方（UTC-04:00）" })).toBeChecked();
  await expect(end.getByRole("radio", { name: "早い方（UTC-04:00）" })).toBeChecked();
  await start.getByRole("radio", { name: "遅い方（UTC-05:00）" }).check();
  await end.getByRole("radio", { name: "遅い方（UTC-05:00）" }).check();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByText("変更がありません。")).toHaveCount(0);
  const timeRow = page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /時間/ });
  await expect(timeRow).toContainText("変更");
  await expect(timeRow).toContainText("01:10（1回目・UTC-04:00）〜01:40（1回目・UTC-04:00）");
  await expect(timeRow).toContainText("01:10（2回目・UTC-05:00）〜01:40（2回目・UTC-05:00）");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("activity-time")).toContainText("01:10（2回目・UTC-05:00）〜01:40（2回目・UTC-05:00）（America/New_York、30分）");
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${id}`)).activity).toMatchObject({
    id, revision: 2, time: { kind: "interval", start: `${fallBack}T01:10:00-05:00`, end: `${fallBack}T01:40:00-05:00`, timezone: york, minutes: 30 },
  });
});

test("Calendar pages show each record once: one corrected past the page boundary appears only in its new place", async ({ page }) => {
  const day = dayAt(17);
  await useSession(page);
  const errors: string[] = [];
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const name = (n: number) => `頁${String(n).padStart(2, "0")} ${tag}`;
  const at = (minute: number) => `${day}T${String(10 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+09:00`;
  // 51 one-minute intervals from 10:00, each its own Command: one more than a Calendar page.
  const ids: string[] = [];
  for (let n = 0; n < 51; n++) ids.push((await command(page, "activity.create", { title: name(n), time: { kind: "interval", start: at(n), end: at(n + 1), timezone: zone }, domains: [] })).activity_id);
  await page.goto(`/manage/calendar?${view(day)}`);
  const list = page.getByTestId(`actuals-${day}`);
  const links = list.getByRole("link");
  await expect(links).toHaveCount(50);
  await expect(links.first()).toHaveText(name(0));
  await expect(links.last()).toHaveText(name(49));

  // After the first page was read, the first record is corrected to 11:30, past the cursor (10:49).
  const before = await api<ActivityBody>(page, `/api/lp2/activities?id=${ids[0]}`);
  await command(page, "activity.correct", { title: name(0), activity_kind: "generic", time: { kind: "interval", start: at(90), end: at(91), timezone: zone }, domains: [], activity_id: ids[0], expected_revisions: before.refs });
  const next = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/timeline" && new URL(response.url()).searchParams.has("cursor"));
  await page.getByRole("button", { name: "さらに表示" }).click();
  // The Query really returns the corrected record again on page two.
  const second = await (await next).json() as TimelineBody;
  expect(second.items.map(item => item.id)).toEqual([ids[50], ids[0]]);
  await expect(page.getByRole("button", { name: "さらに表示" })).toHaveCount(0);
  await expect(links).toHaveCount(51);
  expect(await links.allTextContents()).toEqual([...Array.from({ length: 50 }, (_, n) => name(n + 1)), name(0)]);
  const moved = list.getByRole("listitem").filter({ hasText: name(0) });
  await expect(moved).toHaveCount(1);
  await expect(moved).toContainText("11:30〜11:31");
  expect(errors.filter(text => text.includes("same key"))).toEqual([]);
});

test("Home -> plan -> linked actual -> related plan returns to Home with its filters; the plan's actual previews come with its own read", async ({ page }) => {
  const day = dayAt(18);
  await useSession(page);
  const title = `戻り先をたどる ${tag}`;
  const plan = await command(page, "schedule.create", { title, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["exercise"] });
  const done = await command(page, "activity.record_from_schedule", { schedule: { type: "schedule", id: plan.schedule_id, revision: 1 }, changes: { duration_minutes: 20 } });
  const activityReads: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/lp2/activities") activityReads.push(request.url()); });
  const homeUrl = `/home?${view(day, "&domains=exercise")}`;
  await page.goto(homeUrl);
  const homeHref = new URL(homeUrl, page.url()).href;
  // One day on Home is 「この日にやること」 (#230 B02): the plan's row links its detail with this Home as the return.
  await page.getByTestId("home-today").getByRole("link", { name: title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/schedule/${plan.schedule_id}\\?`));
  const actuals = page.getByRole("region", { name: "この予定の実績" });
  await expect(actuals.getByRole("listitem")).toHaveCount(1);
  await expect(actuals.getByRole("listitem").filter({ hasText: title })).toContainText("時間だけ 20分");
  await expect(page.getByTestId("plan-actual-duration")).toHaveText("20分");

  // The linked actual is corrected elsewhere. Recording another actual here reloads the plan: its previews and figures change together.
  const before = await api<ActivityBody>(page, `/api/lp2/activities?id=${done.activity_id}`);
  const renamed = `戻り先をたどる（訂正） ${tag}`;
  await command(page, "activity.correct", { title: renamed, activity_kind: "generic", time: { kind: "duration", local_date: day, duration_minutes: 25 }, domains: ["exercise"], activity_id: done.activity_id, expected_revisions: before.refs });
  await page.getByRole("button", { name: "時間を変えて記録" }).click();
  await page.getByLabel("実際にかかった時間（分）").fill("15");
  await page.getByRole("button", { name: "記録する", exact: true }).click();
  await expect(page.getByText("15分の実績を記録しました。")).toBeVisible();
  await expect(page.getByTestId("plan-actual-duration")).toHaveText("40分");
  await expect(actuals.getByRole("listitem")).toHaveCount(2);
  await expect(actuals.getByRole("listitem").filter({ hasText: renamed })).toContainText("時間だけ 25分");
  await expect(actuals.getByRole("link", { name: title, exact: true })).toBeVisible();
  // No Activity was read one by one: the previews came with the plan.
  expect(activityReads).toEqual([]);

  // Through the linked actual and back to its plan, the back link stays the starting Home list.
  await actuals.getByRole("link", { name: renamed, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${done.activity_id}\\?`));
  await expect(page.getByRole("link", { name: "← 一覧に戻る" })).toHaveAttribute("href", `/home?${view(day, "&domains=exercise")}`);
  const relatedPlan = page.getByRole("link", { name: "予定を開く" });
  // The back link renders before the Activity's read. Take the baseline only after that read
  // has produced the related-plan link; otherwise its own request races this assertion.
  await expect(relatedPlan).toBeVisible();
  expect(activityReads).toEqual([new URL(`/api/lp2/activities?id=${done.activity_id}`, page.url()).href]);
  const seen = activityReads.length;
  await relatedPlan.click();
  await expect(page).toHaveURL(new RegExp(`/records/schedule/${plan.schedule_id}\\?`));
  await expect(actuals.getByRole("listitem")).toHaveCount(2);
  expect(activityReads).toHaveLength(seen);
  await page.getByRole("link", { name: "← 一覧に戻る" }).click();
  await expect(page).toHaveURL(homeHref);
  await expect(page.getByTestId("home-period")).toContainText("運動");
  await expect(page.getByTestId("home-today").getByRole("link", { name: title, exact: true })).toBeVisible();

  // The root Time view links to no record; a detail given it as return passes it on the same way.
  const timeUrl = `/manage/time?${view(day, "&domains=exercise")}`;
  await page.goto(`/records/schedule/${plan.schedule_id}?${view(day)}&return=${encodeURIComponent(timeUrl)}`);
  await actuals.getByRole("link", { name: renamed, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${done.activity_id}\\?`));
  await page.getByRole("link", { name: "予定を開く" }).click();
  await expect(page).toHaveURL(new RegExp(`/records/schedule/${plan.schedule_id}\\?`));
  await page.getByRole("link", { name: "← 一覧に戻る" }).click();
  await expect(page).toHaveURL(new URL(timeUrl, page.url()).href);
  await expect(page.getByTestId("actual-duration")).toHaveText("40分");
});

// Presentation only. Manual saves are always user-confirmed, so this rewrites the browser's copies
// of the read DTOs into the values the canonical rule yields for non-confirmed records. It shows how
// such DTOs are displayed; it does not create, store or prove anything about persisted records.
interface SummaryFixture { totals: Fields; days: Fields[]; excluded: { cancelled: number; not_user_confirmed: number }; records: unknown[]; plan: { totals: Fields; days: Fields[]; excluded: { cancelled: number; not_user_confirmed: number }; records: unknown[] }; coverage: unknown[] }
test("display fixture (not a database check): DTOs of an active, estimated plan and actual are marked as not counted and their exclusions are shown", async ({ page }) => {
  const day = dayAt(12);
  await useSession(page);
  const plan = await command(page, "schedule.create", { title: `推定の予定 ${tag}`, time: { kind: "date", local_date: day, estimated_minutes: 45 }, domains: [] });
  const done = await command(page, "activity.record_from_schedule", { schedule: { type: "schedule", id: plan.schedule_id, revision: 1 } });
  // The stored records are user-confirmed and are this day's only records (page.request is not routed).
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${done.activity_id}`)).activity).toMatchObject({ status: "active", certainty: "user_confirmed" });
  const real = await api<SummaryFixture>(page, `/api/lp2/time-summary?${view(day)}`);
  expect(real.totals).toMatchObject({ duration_only_minutes: 45, recorded_count: 1 });
  expect(real.plan.totals).toMatchObject({ duration_only_minutes: 45, recorded_count: 1 });
  expect(real.coverage).toEqual([]);
  // The plan read carries its linked actual's preview, which the page shows without reading the Activity.
  expect((await api<ScheduleBody>(page, `/api/lp2/schedules?id=${plan.schedule_id}`)).actual.activities).toEqual([{ type: "activity", id: done.activity_id, revision: 1, status: "active",
    certainty: "user_confirmed", title: `推定の予定 ${tag}`, activity_kind: "generic", time: { kind: "duration", local_date: day, duration_minutes: 45 } }]);

  const fixture = new Set([plan.schedule_id, done.activity_id]);
  const rewrite = <T>(path: string, change: (body: T) => void) => page.route(url => url.pathname === path, async route => {
    const response = await route.fetch();
    const body = await response.json() as T;
    change(body);
    await route.fulfill({ status: response.status(), json: body });
  });
  // What the canonical rule (active AND user_confirmed) yields once these two records are estimated.
  const uncounted = (totals: Fields) => { for (const [key, value] of Object.entries(totals)) if (typeof value === "number") totals[key] = 0; else if (value && typeof value === "object") totals[key] = {}; };
  await rewrite<ActivityBody>("/api/lp2/activities", body => { if (fixture.has(String(body.activity.id))) body.activity.certainty = "estimated"; });
  await rewrite<ScheduleBody>("/api/lp2/schedules", body => {
    body.schedule.certainty = "estimated";
    Object.assign(body.actual, { interval_union_minutes: 0, duration_only_minutes: 0, unknown_time_count: 0, recorded_count: 0, records: [], excluded: { cancelled: 0, not_user_confirmed: 1 } });
    for (const linked of body.actual.activities) if (fixture.has(linked.id)) linked.certainty = "estimated";
  });
  await rewrite<TimelineBody>("/api/lp2/timeline", body => { for (const item of body.items) if (fixture.has(item.id)) item.certainty = "estimated"; });
  await rewrite<SummaryFixture>("/api/lp2/time-summary", body => {
    for (const series of [body, body.plan]) { uncounted(series.totals); series.days.forEach(uncounted); series.records = []; series.excluded.not_user_confirmed += 1; }
  });

  await page.goto(`/records/activity/${done.activity_id}?${view(day)}`);
  await expect(page.getByTestId("activity-status")).toHaveText("有効・本人の確認なし（時間の集計に含めません）");
  await expect(page.getByTestId("activity-certainty")).toHaveText("推定の記録（本人の確認なし）");
  await expect(page.getByTestId("activity-unconfirmed")).toBeVisible();
  // Correction and cancellation stay; nothing offers to confirm the record.
  await expect(page.getByRole("button", { name: "訂正する" })).toBeVisible();
  await expect(page.getByRole("button", { name: /確認/ })).toHaveCount(0);

  await page.goto(`/records/schedule/${plan.schedule_id}?${view(day)}`);
  await expect(page.getByTestId("plan-status")).toHaveText("有効・本人の確認なし（予定の集計に含めません）");
  await expect(page.getByTestId("plan-certainty")).toHaveText("推定の記録（本人の確認なし）");
  await expect(page.getByTestId("plan-minutes")).toHaveText("45分");
  await expect(page.getByTestId("plan-actual-count")).toHaveText("0件");
  await expect(page.getByTestId("plan-actual-excluded")).toHaveText("本人の確認がない実績1件（推定・観測・確かさ不明）は数えていません。");
  // The plan itself and its linked actual.
  await expect(page.getByTestId("unconfirmed-badge")).toHaveCount(2);

  await page.goto(`/manage/calendar?${view(day)}`);
  await expect(page.getByTestId(`actuals-${day}`).getByTestId("unconfirmed-badge")).toHaveText("本人の確認なし（推定）・集計外");
  await expect(page.getByTestId(`plans-date-${day}`).getByTestId("unconfirmed-badge")).toHaveText("本人の確認なし（推定）・集計外");

  await page.goto(`/manage/time?${view(day)}`);
  await expect(page.getByTestId("actual-duration")).toHaveText("0分");
  await expect(page.getByTestId("actual-excluded")).toHaveText("本人の確認がない記録1件（推定・観測・確かさ不明）は数えていません。");
  await expect(page.getByTestId("plan-estimate")).toHaveText("0分");
  await expect(page.getByTestId("plan-excluded")).toHaveText("本人の確認がない予定1件（推定・観測・確かさ不明）は数えていません。");
  await expect(page.getByTestId("coverage-none")).toContainText("取得範囲を確認できる情報がありません");
  await expect(page.getByTestId("coverage-none")).not.toContainText("手で記録したものだけです");
  await expect(page.getByTestId("completeness")).toContainText("全体の取得範囲は不明");
  await expect(page.getByTestId("completeness")).toContainText("何もしなかったという意味ではありません");

  // Home's day layout (#230 B02) has no time card: the excluded record is listed under 確かめたいこと.
  await page.goto(`/home?${view(day)}`);
  await expect(page.getByTestId("home-attention-confirm")).toHaveText("本人の確認がない記録 1件（集計外）");
});

test.describe("at 360px with the keyboard", () => {
  test.use({ viewport: { width: 360, height: 780 } });
  test("every screen fits without horizontal overflow and a duration Activity is saved from the keyboard", async ({ page }) => {
    const day = dayAt(5);
    await page.goto(`/home?${view(day)}`);
    await formLogin(page, password, { keyboard: true });
    // The bottom bar holds Home, Records, Plans and the full menu; the grouped menu opens above it.
    const bar = page.getByRole("navigation", { name: "主な移動先" });
    await expect(bar.getByRole("link")).toHaveText(["ホーム", "記録", "予定"]);
    const menuButton = bar.getByRole("button", { name: "メニュー" });
    const menu = page.getByRole("navigation", { name: "メニュー" });
    await expect(menu).toBeHidden();
    for (const target of [...await bar.getByRole("link").all(), menuButton]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // The fixed bar never covers the end of the page: the main area leaves at least its height free below.
    const room = await page.evaluate(() => ({ padding: parseFloat(getComputedStyle(document.getElementById("lp2-main")!).paddingBottom), bar: document.querySelector(".lp2-tabbar")!.getBoundingClientRect().height }));
    expect(room.padding).toBeGreaterThan(room.bar);
    await expectNoHorizontalOverflow(page);
    await menuButton.click();
    await expect(menuButton).toHaveAttribute("aria-expanded", "true");
    await expect.poll(async () => (await menu.getByRole("link").allTextContents()).sort()).toEqual([...menuLabels].sort());
    await expect(menu.getByRole("link").first()).toBeFocused();
    // Every menu entry is reachable inside the screen, none clipped.
    for (const link of await menu.getByRole("link").all()) {
      await link.scrollIntoViewIfNeeded();
      await expect(link).toBeInViewport();
      const box = (await link.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(360);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(menuButton).toBeFocused();
    await expect(menuButton).toHaveAttribute("aria-expanded", "false");
    // A freshly loaded document starts sequential navigation at its beginning (the login moved
    // focus into the page, so it is reloaded rather than clicked into): the first Tab reaches the
    // skip link with a visible focus ring.
    await page.reload();
    await expect(bar).toBeVisible();
    expect(await page.evaluate(() => document.activeElement === document.body), "nothing focused before the first Tab").toBe(true);
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "本文へ移動" });
    await expect(skip).toBeFocused();
    // Off screen until focused.
    await expect(skip).toBeInViewport();
    const ring = await page.evaluate(() => { const style = getComputedStyle(document.activeElement as Element); return { text: (document.activeElement as HTMLElement).innerText, style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });
    expect(ring.text).toBe("本文へ移動");
    expect(ring.style).not.toBe("none");
    expect(ring.width).toBeGreaterThan(0);

    await page.goto(`/records/new?${view(day)}`);
    await expectNoHorizontalOverflow(page);
    const title = page.getByLabel("内容", { exact: true });
    await title.focus();
    await page.keyboard.type(`キーボード ${tag}`);
    // Tab through the defaulted date to the minutes field; the date keeps today's default.
    for (let step = 0; step < 12 && !(await page.getByLabel("長さ（分）").evaluate(element => element === document.activeElement)); step++) await page.keyboard.press("Tab");
    await expect(page.getByLabel("長さ（分）")).toBeFocused();
    await page.keyboard.type("10");
    await page.keyboard.press("Enter");
    // Opened without a return screen, the form stays, emptied, with the focus back on its first field for the next record.
    const savedActivity = await savedId(page, /\/records\/activity\//);
    await expect(page).toHaveURL(/\/records\/new\?/);
    await expect(title).toHaveValue("");
    await expect(title).toBeFocused();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const saved = await api<ActivityBody>(page,`/api/lp2/activities?id=${savedActivity}`);
    expect(saved.activity).toMatchObject({ title: `キーボード ${tag}`, time: { kind: "duration", local_date: today, duration_minutes: 10 }, domains: [] });
    await expectNoHorizontalOverflow(page);

    for (const path of ["/manage/time", "/manage/calendar", `/records/new?mode=plan&${view(day)}`]) {
      await page.goto(path.includes("?") ? path : `${path}?${view(today)}`);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    }
  });
});
