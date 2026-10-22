import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// LP2 sleep and health slice (/domains/sleep, /records/sleep/[id], /records/measurement/[id])
// against a fresh synthetic server (LIFEPILOT_TEST_ORIGIN) with a dedicated lifepilot_lp2_ test
// database. Every test writes to its own far-future dates and asserts values read back from the
// canonical health Queries. Setup goes through the same authenticated Command endpoint the UI uses.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2041, 0, 1) + Math.floor(Math.random() * 18_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const view = (from: string, to = from, extra = "") => `from=${from}&to=${to}&tz=${encodeURIComponent(zone)}${extra}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
/** The Japanese date as the pages write it, without the weekday. */
const jp = (date: string) => { const day = new Date(`${date}T00:00:00Z`); return `${day.getUTCFullYear()}年${day.getUTCMonth() + 1}月${day.getUTCDate()}日`; };

async function signIn(page: Page) {
  const field = page.getByLabel("パスワード", { exact: true });
  await expect(field).toBeVisible({ timeout: 30_000 });
  await field.fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(field).toBeHidden({ timeout: 30_000 });
}
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
/** One shared session for the stories that are not about signing in (the login limiter admits 10 a minute). */
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
}

type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface SleepBody { sleep: Fields & { id: string; revision: number }; bed: null | { activity: Fields & { id: string; status: string; time: Fields }; refs: Ref[] }; refs: Ref[] }
interface SleepPageBody { items: SleepBody[]; total: number; has_more: boolean; next_cursor: string | null; summary: Fields & { excluded: { cancelled: number; not_user_confirmed: number } } }
interface MeasurementBody { measurement: Fields & { id: string; revision: number }; refs: Ref[] }
interface MeasurementPageBody { items: MeasurementBody[]; total: number; has_more: boolean; summary: Fields }
interface ActivityBody { activity: Fields & { activity_kind: string; domains: string[]; title: string | null }; refs: Ref[] }
interface SleepResult { sleep_id: string; activity_id?: string; refs: Ref[] }
interface MeasurementResult { measurement_id: string; refs: Ref[] }

async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function command<T>(page: Page, kind: string, payload: Fields): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), kind).toBe(200);
  return response.json();
}
const sleeps = (page: Page, from: string, to = from, status = "active") => api<SleepPageBody>(page, `/api/lp2/sleep?${view(from, to)}&status=${status}&limit=30`);
const measurements = (page: Page, from: string, to = from) => api<MeasurementPageBody>(page, `/api/lp2/measurements?${view(from, to)}&status=active&limit=30`);
const at = (date: string, time: string) => `${date}T${time}:00+09:00`;
const bed = (from: string, start: string, to: string, end: string) => ({ kind: "interval", start: at(from, start), end: at(to, end), timezone: zone });
const createSleep = (page: Page, fields: Fields) => command<SleepResult>(page, "sleep.create", { timezone: zone, sleep_minutes: null, quality: null, note: null, bed: null, ...fields });
const createMeasurement = (page: Page, fields: Fields) => command<MeasurementResult>(page, "health.measurement.create",
  { measured_at: null, timezone: zone, metric: "body_weight", unit: "kg", method: "manual", source_label: null, note: null, ...fields });
const commandSent = (page: Page) => page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
const entry = (page: Page) => page.getByRole("region", { name: "記録する" });
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, "horizontal overflow").toBeLessThanOrEqual(size.width);
}

test("a night of 8 hours in bed and 7 hours asleep is saved once, summed apart, and the form stays locked until the next entry", async ({ page }) => {
  const night = dayAt(-1), day = dayAt(0);
  await useSession(page);
  await page.goto(`/domains/sleep?${view(night, day)}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("睡眠・体調");
  await expect(page.getByTestId("sleep-empty")).toBeVisible();
  await expect(page.getByTestId("sleep-total")).toHaveText("未記録");

  // Nothing typed: the form names what is missing and sends nothing.
  const posts: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") posts.push(request.postData() ?? ""); });
  await entry(page).getByRole("button", { name: "睡眠を保存" }).click();
  await expect(page.getByTestId("sleep-new-content-error")).toBeVisible();
  expect(posts).toEqual([]);

  await page.getByLabel("眠った時間（時間）").fill("7");
  await page.getByLabel("布団にいた時間帯も記録する").check();
  await page.getByLabel("布団に入った日").fill(night);
  await page.getByLabel("布団に入った時刻").fill("23:00");
  await page.getByLabel("布団を出た日").fill(day);
  await page.getByLabel("布団を出た時刻").fill("07:00");
  await expect(page.getByTestId("sleep-new-derived-date")).toContainText(jp(day));
  await entry(page).getByRole("radio", { name: "4 やや良い" }).check();
  const sent = commandSent(page);
  await entry(page).getByRole("button", { name: "睡眠を保存" }).click();
  expect(JSON.parse((await sent).postData()!)).toMatchObject({ kind: "sleep.create", payload: {
    sleep_date: day, timezone: zone, sleep_minutes: 420, quality: 4, note: null, bed: bed(night, "23:00", day, "07:00"),
  } });
  await expect(entry(page).getByText("睡眠を記録しました。")).toBeVisible();
  // The saved entry is terminal: its inputs and save stay locked until the next entry is asked for.
  await expect(page.getByLabel("眠った時間（時間）")).toBeDisabled();
  await expect(entry(page).getByRole("button", { name: "睡眠を保存" })).toBeDisabled();

  const read = await sleeps(page, night, day);
  expect(read.items).toHaveLength(1);
  expect(read.items[0].sleep).toMatchObject({ sleep_date: day, timezone: zone, sleep_minutes: 420, quality: 4, status: "active", revision: 1 });
  expect(read.items[0].bed?.activity).toMatchObject({ status: "active", time: { kind: "interval", minutes: 480 } });
  expect(read.summary).toMatchObject({ recorded_count: 1, sleep_minutes_known: 420, bed_interval_union_minutes: 480 });
  // The histories and summary are read again after the save.
  await expect(page.getByTestId("sleep-total")).toHaveText("7時間");
  await expect(page.getByTestId("bed-total")).toHaveText("8時間");
  const row = page.getByTestId("sleep-row");
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("row-sleep-minutes")).toHaveText("7時間");
  await expect(row.getByTestId("row-bed-minutes")).toHaveText("8時間");
  await expect(row.getByTestId("row-quality")).toHaveText("4（やや良い）");

  await entry(page).getByRole("button", { name: "次の睡眠を入力" }).click();
  await expect(page.getByLabel("眠った時間（時間）")).toBeEnabled();
  await expect(page.getByLabel("眠った時間（時間）")).toHaveValue("");
  expect(posts).toHaveLength(1);

  // The detail is source-linked and links the bed interval to its own Activity and the Time view.
  await row.getByRole("link").first().click();
  await expect(page).toHaveURL(new RegExp(`/records/sleep/${read.items[0].sleep.id}\\?`));
  await expect(page.getByTestId("sleep-minutes")).toHaveText("7時間");
  await expect(page.getByTestId("sleep-bed-minutes")).toHaveText("8時間");
  await expect(page.getByTestId("sleep-quality")).toHaveText("4（やや良い）");
  await expect(page.getByRole("link", { name: "就床区間の活動を開く" })).toHaveAttribute("href", new RegExp(`/records/activity/${read.items[0].bed!.activity.id}\\?`));
  await expect(page.getByRole("link", { name: "時間の画面で見る" })).toHaveAttribute("href", `/manage/time?${view(night, day)}`);
  await page.getByRole("link", { name: "← 戻る" }).click();
  await expect(page).toHaveURL(new RegExp(`/domains/sleep\\?from=${night}&to=${day}`));
});

test("an optional quality left out and a sleep without bed time are shown as unrecorded, never as zero", async ({ page }) => {
  const day = dayAt(2);
  await useSession(page);
  await createSleep(page, { sleep_date: day, sleep_minutes: 360 });
  await createSleep(page, { sleep_date: day, quality: 2 });
  await page.goto(`/domains/sleep?${view(day)}`);
  await expect(page.getByTestId("sleep-row")).toHaveCount(2);
  const minutesOnly = page.getByTestId("sleep-row").filter({ hasText: "6時間" });
  await expect(minutesOnly.getByTestId("row-quality")).toHaveText("未記録");
  await expect(minutesOnly.getByTestId("row-bed-minutes")).toHaveText("未記録");
  const qualityOnly = page.getByTestId("sleep-row").filter({ hasText: "2（やや悪い）" });
  await expect(qualityOnly.getByTestId("row-sleep-minutes")).toHaveText("未記録");
  const read = await sleeps(page, day);
  expect(read.summary).toMatchObject({ recorded_count: 2, sleep_minutes_known: 360, sleep_minutes_unknown_count: 1, quality_known_count: 1, quality_unknown_count: 1 });
  await expect(page.getByTestId("sleep-total")).toHaveText("6時間");
  await expect(page.getByTestId("sleep-total-note")).toContainText("未記録の1件は含めていません");
  // No bed interval at all: the bed total is unrecorded, not 0分.
  await expect(page.getByTestId("bed-total")).toHaveText("未記録");
  await expect(page.getByTestId("quality-counts")).toHaveText("睡眠の質: 記録あり1件・未記録1件");
});

test("a correction shows before/after, removing the bed cancels its Activity, and cancellation is confirmed and leaves the summary", async ({ page }) => {
  const night = dayAt(3), day = dayAt(4);
  await useSession(page);
  const created = await createSleep(page, { sleep_date: day, sleep_minutes: 450, bed: bed(night, "22:30", day, "06:30") });
  const first = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  const bedId = first.bed!.activity.id;
  await page.goto(`/records/sleep/${created.sleep_id}?${view(night, day)}`);
  await expect(page.getByTestId("sleep-quality")).toHaveText("未記録");

  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("眠った時間（時間）").fill("7");
  await page.getByLabel("眠った時間（分）").fill("15");
  await page.getByRole("radio", { name: "3 ふつう" }).check();
  await page.getByLabel("布団にいた時間帯も記録する").uncheck();
  await page.getByLabel("睡眠の日付（起きた日）").fill(day);
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(diff.getByRole("row", { name: /眠った時間/ })).toContainText("7時間30分");
  await expect(diff.getByRole("row", { name: /眠った時間/ })).toContainText("7時間15分");
  await expect(diff.getByRole("row", { name: /睡眠の質/ })).toContainText("未記録");
  await expect(diff.getByRole("row", { name: /布団にいた時間帯/ })).toContainText("今の就床区間を取消します");
  await expect(page.getByTestId("bed-removal")).toBeVisible();
  const sent = commandSent(page);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await sent).postData()!)).toMatchObject({ kind: "sleep.correct", payload: { sleep_id: created.sleep_id, sleep_minutes: 435, quality: 3, bed: null, expected_revisions: first.refs } });
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("sleep-minutes")).toHaveText("7時間15分");
  const corrected = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  expect(corrected.sleep).toMatchObject({ revision: 2, sleep_minutes: 435, quality: 3, status: "active" });
  expect(corrected.bed === null || corrected.bed.activity.status === "cancelled").toBe(true);
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`)).activity).toMatchObject({ status: "cancelled" });

  // Cancellation asks first, says what it does, and keeps the record as cancelled.
  await page.getByRole("button", { name: "取消する" }).click();
  await expect(page.getByRole("table", { name: "取消前と取消後" })).toContainText("取消済み");
  await page.getByRole("button", { name: "やめる" }).click();
  expect((await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`)).sleep).toMatchObject({ status: "active", revision: 2 });
  await page.getByRole("button", { name: "取消する" }).click();
  await page.getByRole("button", { name: "睡眠の記録を取消する" }).click();
  await expect(page.getByTestId("sleep-status")).toHaveText("取消済み（期間の集計に含めません）");
  await expect(page.getByRole("button", { name: "訂正する" })).toHaveCount(0);
  expect((await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`)).sleep).toMatchObject({ status: "cancelled", revision: 3 });
  const active = await sleeps(page, day);
  expect(active.items.map(item => item.sleep.id)).not.toContain(created.sleep_id);
  expect((await sleeps(page, day, day, "all")).items.map(item => item.sleep.id)).toContain(created.sleep_id);
  await page.goto(`/domains/sleep?${view(day, day, "&status=all")}`);
  await expect(page.locator(`[data-sleep-id="${created.sleep_id}"]`)).toContainText("取消済み");
});

test("a generic bed correction makes an open sleep edit stale, then an explicit rebase keeps the new canonical bed", async ({ page }) => {
  const night = dayAt(5), day = dayAt(6);
  await useSession(page);
  const created = await createSleep(page, { sleep_date: day, sleep_minutes: 400, quality: 4, bed: bed(night, "23:00", day, "06:40") });
  await page.goto(`/records/sleep/${created.sleep_id}?${view(night, day)}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("眠った時間（分）").fill("50");
  await page.getByRole("button", { name: "変更内容を確認" }).click();

  // Meanwhile the bed interval is corrected as an Activity of its own.
  const read = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  const activity = await api<ActivityBody>(page, `/api/lp2/activities?id=${read.bed!.activity.id}`);
  await command(page, "activity.correct", { title: activity.activity.title, activity_kind: activity.activity.activity_kind, time: bed(night, "23:30", day, "06:40"),
    domains: activity.activity.domains, activity_id: read.bed!.activity.id, expected_revisions: activity.refs });

  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("ほかの操作でこの記録が変わっています")).toBeVisible();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByRole("button", { name: "最新の内容と比べ直す" })).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toBeDisabled();
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  // Only sleep minutes were typed; the exact canonical bed is kept rather than reconstructed.
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const bedRow = page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /布団にいた時間帯/ });
  await expect(bedRow).toContainText("23:30");
  await expect(bedRow.locator(".lp2-badge")).toHaveCount(0);
  const stored = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  expect(stored.sleep).toMatchObject({ sleep_minutes: 400, revision: read.sleep.revision });
  const sent = commandSent(page);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await sent).postData()!)).toMatchObject({ kind: "sleep.correct", payload: { bed: { kind: "keep" } } });
  await expect(page.getByText("訂正しました。")).toBeVisible();
  expect((await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`)).bed?.activity.time).toMatchObject({ start: at(night, "23:30") });
});

test("rebasing after an independent bed cancellation keeps its history and never creates a replacement interval", async ({ page }) => {
  const night = dayAt(90), day = dayAt(91);
  await useSession(page);
  const created = await createSleep(page, { sleep_date: day, sleep_minutes: 400, bed: bed(night, "23:00", day, "06:40") });
  const first = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  const bedId = first.bed!.activity.id;
  await page.goto(`/records/sleep/${created.sleep_id}?${view(night, day)}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("眠った時間（分）").fill("50");
  await page.getByLabel("布団に入った時刻").fill("23:10");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toBeEnabled();

  const activity = await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`);
  await command(page, "activity.cancel", { activity_id: bedId, expected_revisions: activity.refs });
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("ほかの操作でこの記録が変わっています")).toBeVisible();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();

  await expect(page.getByTestId("sleep-correct-held-bed")).toBeVisible();
  await expect(page.getByTestId("sleep-correct-held-bed-kept")).toBeVisible();
  await expect(page.getByLabel("眠った時間（分）")).toHaveValue("50");
  const discardAsked = page.waitForEvent("dialog");
  const stopEditing = page.getByRole("button", { name: "訂正をやめる" }).click();
  const discard = await discardAsked;
  expect(discard.message()).toContain("破棄しますか");
  await discard.dismiss(); await stopEditing;
  await expect(page.getByLabel("眠った時間（分）")).toHaveValue("50");
  await expect(page.getByLabel("布団にいた時間帯も記録する")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toHaveCount(0);
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByTestId("bed-kept")).toBeVisible();
  const sent = commandSent(page);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await sent).postData()!)).toMatchObject({ kind: "sleep.correct", payload: {
    sleep_id: created.sleep_id, sleep_minutes: 410, bed: { kind: "keep" }, expected_revisions: expect.arrayContaining([{ type: "activity", id: bedId, revision: 2 }]),
  } });
  await expect(page.getByText("訂正しました。")).toBeVisible();
  const stored = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  expect(stored.sleep).toMatchObject({ sleep_minutes: 410, bed_activity_id: bedId });
  expect(stored.bed?.activity).toMatchObject({ id: bedId, status: "cancelled" });
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`)).activity).toMatchObject({ status: "cancelled" });
});

test("a manual measurement is validated exactly, saved once with its unit, corrected and cancelled", async ({ page }) => {
  const day = dayAt(8);
  await useSession(page);
  await page.goto(`/domains/sleep?${view(day)}`);
  await entry(page).getByRole("radio", { name: "体調・計測" }).check();
  await expect(entry(page).getByRole("radio", { name: "体重", exact: true })).toBeChecked();
  const value = page.getByLabel("体重（kg）");
  await page.getByLabel("測った日").fill(day);
  await page.getByLabel("測った時刻（任意）").fill("07:30");
  await entry(page).getByRole("button", { name: "計測を保存" }).click();
  await expect(entry(page).getByText("値を入力してください。")).toBeVisible();
  await value.fill("65.4567");
  await entry(page).getByRole("button", { name: "計測を保存" }).click();
  await expect(entry(page).getByText("小数は3桁までで入力してください。")).toBeVisible();
  await value.fill("65.4");
  const sent = commandSent(page);
  await entry(page).getByRole("button", { name: "計測を保存" }).click();
  expect(JSON.parse((await sent).postData()!)).toEqual({ kind: "health.measurement.create", payload: {
    operation_key: expect.stringMatching(uuid), measured_on: day, measured_at: at(day, "07:30"), timezone: zone, metric: "body_weight", value: 65.4, unit: "kg", method: "manual", source_label: null, note: null,
  } });
  await expect(entry(page).getByText("計測を記録しました。")).toBeVisible();
  await expect(value).toBeDisabled();
  const read = await measurements(page, day);
  expect(read.items).toHaveLength(1);
  expect(read.items[0].measurement).toMatchObject({ metric: "body_weight", value: 65.4, unit: "kg", method: "manual", measured_on: day, revision: 1 });
  await expect(page.getByTestId("measurement-row").getByTestId("row-value")).toHaveText("65.4 kg");

  // A condition score is chosen, never typed as zero.
  await entry(page).getByRole("button", { name: "次の計測を入力" }).click();
  await entry(page).getByRole("radio", { name: "体調（5段階）" }).check();
  await page.getByLabel("測った日").fill(day);
  await entry(page).getByRole("button", { name: "計測を保存" }).click();
  await expect(entry(page).getByText("体調を1〜5から選んでください。")).toBeVisible();
  await entry(page).getByRole("radio", { name: "4 やや好調" }).check();
  const condition = commandSent(page);
  await entry(page).getByRole("button", { name: "計測を保存" }).click();
  expect(JSON.parse((await condition).postData()!).payload).toMatchObject({ metric: "condition", value: 4, unit: "score_1_5", measured_at: null });
  await expect(entry(page).getByText("計測を記録しました。")).toBeVisible();

  const id = read.items[0].measurement.id;
  await page.locator(`[data-measurement-id="${id}"]`).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/records/measurement/${id}\\?`));
  await expect(page.getByTestId("measurement-value")).toHaveText("65.4 kg");
  await expect(page.getByTestId("measurement-method")).toHaveText("手入力");
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("体重（kg）").fill("65.2");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /^値/ });
  await expect(diff).toContainText("65.4 kg");
  await expect(diff).toContainText("65.2 kg");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("measurement-value")).toHaveText("65.2 kg");
  expect((await api<MeasurementBody>(page, `/api/lp2/measurements?id=${id}`)).measurement).toMatchObject({ value: 65.2, revision: 2, status: "active" });
  await page.getByRole("button", { name: "取消する" }).click();
  await page.getByRole("button", { name: "計測を取消する" }).click();
  await expect(page.getByTestId("measurement-status")).toHaveText("取消済み（期間の集計に含めません）");
  expect((await api<MeasurementBody>(page, `/api/lp2/measurements?id=${id}`)).measurement).toMatchObject({ status: "cancelled", revision: 3 });
});

test("correcting an imported synthetic measurement keeps its method, source label and source link", async ({ page }) => {
  const day = dayAt(60);
  await useSession(page);
  // A synthetic import written through the authenticated API: no external provider is involved.
  const label = `合成テストデータ ${tag}`;
  const created = await createMeasurement(page, { measured_on: day, value: 70.1, method: "synthetic", source_label: label, note: "取り込み時" });
  const before = await api<MeasurementBody>(page, `/api/lp2/measurements?id=${created.measurement_id}`);
  expect(before.measurement).toMatchObject({ method: "synthetic", source_label: label });
  await page.goto(`/records/measurement/${created.measurement_id}?${view(day)}`);
  await expect(page.getByTestId("measurement-method")).toHaveText(`テスト用の合成データ（${label}）`);
  // No source item link is named as such, never as manual entry.
  await expect(page.getByTestId("measurement-source")).toHaveText(before.measurement.source_item_id ? "根拠の項目にリンクしています" : "根拠へのリンクなし");

  await page.getByRole("button", { name: "訂正する" }).click();
  await expect(page.getByTestId("correct-provenance-note")).toContainText("元のまま残り");
  await expect(page.getByText("記録方法は手入力になります")).toHaveCount(0);
  await page.getByLabel("体重（kg）").fill("70.3");
  await page.getByLabel("計測のメモ（任意）").fill(`訂正 ${tag}`);
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(diff.getByRole("row", { name: /^記録方法/ })).toContainText(`テスト用の合成データ（${label}）（元のまま）`);
  await expect(diff).not.toContainText("手入力");
  const sent = commandSent(page);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await sent).postData()!)).toMatchObject({ kind: "health.measurement.correct", payload: {
    measurement_id: created.measurement_id, value: 70.3, unit: "kg", note: `訂正 ${tag}`, method: "synthetic", source_label: label, expected_revisions: before.refs,
  } });
  await expect(page.getByTestId("measurement-value")).toHaveText("70.3 kg");
  await expect(page.getByTestId("measurement-method")).toHaveText(`テスト用の合成データ（${label}）`);
  const after = await api<MeasurementBody>(page, `/api/lp2/measurements?id=${created.measurement_id}`);
  expect(after.measurement).toMatchObject({ value: 70.3, note: `訂正 ${tag}`, method: "synthetic", source_label: label,
    source_item_id: before.measurement.source_item_id, revision: before.measurement.revision + 1, status: "active" });
});

test("an ordinary correction keeps an independently cancelled bed linked as history and never restores its time", async ({ page }) => {
  const night = dayAt(62), day = dayAt(63);
  await useSession(page);
  const created = await createSleep(page, { sleep_date: day, sleep_minutes: 420, quality: 3, note: "元のメモ", bed: bed(night, "23:00", day, "06:00") });
  const bedId = (await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`)).bed!.activity.id;
  // The bed Activity is cancelled on its own, through the generic Activity Command.
  const activity = await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`);
  await command(page, "activity.cancel", { activity_id: bedId, expected_revisions: activity.refs });
  const cancelled = await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`);
  expect(cancelled.activity).toMatchObject({ status: "cancelled" });
  const read = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  expect(read.sleep).toMatchObject({ bed_activity_id: bedId });

  await page.goto(`/records/sleep/${created.sleep_id}?${view(night, day)}`);
  await expect(page.getByTestId("bed-cancelled")).toBeVisible();
  await page.getByRole("button", { name: "訂正する" }).click();
  // The link is kept by default: no new bed time is drafted and the date and zone stay the stored ones.
  await expect(page.getByTestId("sleep-correct-held-bed-kept")).toBeVisible();
  const unlink = page.getByLabel("取消済みの就床区間との関連を外す");
  await expect(unlink).not.toBeChecked();
  await expect(page.getByLabel("布団にいた時間帯も記録する")).toHaveCount(0);
  await expect(page.getByTestId("sleep-correct-kept-date")).toContainText(jp(day));
  // The optional quality goes back to unrecorded; only the note is typed.
  await page.getByRole("radio", { name: "未記録" }).check();
  await page.getByLabel("メモ（任意）", { exact: true }).fill(`就床取消後 ${tag}`);
  await page.getByLabel("眠った時間（時間）").fill("");
  await page.getByLabel("眠った時間（分）").fill("");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByTestId("bed-kept")).toBeVisible();
  await expect(page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /眠った時間/ })).toContainText("未記録");
  await page.getByRole("button", { name: "入力に戻る" }).click();
  await page.getByLabel("眠った時間（時間）").fill("7");
  await page.getByLabel("眠った時間（分）").fill("0");

  // Opting out is explicit and previewed as such, and opting back in restores keeping.
  await unlink.check();
  await expect(page.getByTestId("sleep-correct-held-bed-unlink")).toBeVisible();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /布団にいた時間帯/ })).toContainText("関連を外します");
  await expect(page.getByTestId("bed-unlink")).toBeVisible();
  await page.getByRole("button", { name: "入力に戻る" }).click();
  await unlink.uncheck();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(diff.getByRole("row", { name: /布団にいた時間帯/ })).toContainText("関連を残します");
  await expect(diff.getByRole("row", { name: /睡眠の質/ })).toContainText("3（ふつう）");
  await expect(page.getByTestId("bed-kept")).toBeVisible();
  await expect(page.getByTestId("bed-unlink")).toHaveCount(0);
  const sent = commandSent(page);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await sent).postData()!)).toMatchObject({ kind: "sleep.correct", payload: {
    sleep_id: created.sleep_id, sleep_date: day, timezone: zone, sleep_minutes: 420, quality: null, note: `就床取消後 ${tag}`, bed: { kind: "keep" }, expected_revisions: read.refs,
  } });
  await expect(page.getByText("訂正しました。")).toBeVisible();
  await expect(page.getByTestId("sleep-quality")).toHaveText("未記録");
  await expect(page.getByTestId("sleep-bed-minutes")).toHaveText("取消済み");

  const corrected = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  expect(corrected.sleep).toMatchObject({ revision: read.sleep.revision + 1, quality: null, note: `就床取消後 ${tag}`, bed_activity_id: bedId, status: "active" });
  expect(corrected.bed?.activity).toMatchObject({ id: bedId, status: "cancelled", revision: cancelled.activity.revision });
  // Same cancelled Activity at the same revision and interval: its time is not counted again.
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`)).activity).toMatchObject({ status: "cancelled", revision: cancelled.activity.revision, time: cancelled.activity.time });
  expect((await sleeps(page, night, day)).summary).toMatchObject({ bed_interval_union_minutes: 0 });
});

test("cancelling a sleep says first that its active bed is cancelled with it; a bed already cancelled stays as it is", async ({ page }) => {
  const night = dayAt(65), day = dayAt(66);
  await useSession(page);
  const created = await createSleep(page, { sleep_date: day, sleep_minutes: 450, bed: bed(night, "22:00", day, "06:00") });
  const first = await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`);
  const bedId = first.bed!.activity.id;
  await page.goto(`/records/sleep/${created.sleep_id}?${view(night, day)}`);
  await page.getByRole("button", { name: "取消する" }).click();
  const note = page.getByTestId("cancel-bed-note");
  await expect(note).toContainText("この取消と同時に取消されます");
  await expect(note).toContainText("時間の記録とカレンダーから");
  await expect(note).toContainText("どちらも取消済みとして履歴に残ります");
  await expect(page.getByRole("table", { name: "取消前と取消後" }).getByRole("row", { name: /就床区間/ })).toContainText("取消済み");
  await page.getByRole("button", { name: "睡眠の記録を取消する" }).click();
  await expect(page.getByTestId("sleep-status")).toHaveText("取消済み（期間の集計に含めません）");
  expect((await api<SleepBody>(page, `/api/lp2/sleep?id=${created.sleep_id}`)).sleep).toMatchObject({ status: "cancelled", revision: first.sleep.revision + 1 });
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${bedId}`)).activity).toMatchObject({ status: "cancelled" });
  expect((await sleeps(page, night, day)).summary).toMatchObject({ recorded_count: 0, bed_interval_union_minutes: 0 });

  // A bed cancelled on its own beforehand is named as staying cancelled, and is not touched again.
  const otherNight = dayAt(67), otherDay = dayAt(68);
  const other = await createSleep(page, { sleep_date: otherDay, quality: 2, bed: bed(otherNight, "23:30", otherDay, "07:00") });
  const otherBedId = (await api<SleepBody>(page, `/api/lp2/sleep?id=${other.sleep_id}`)).bed!.activity.id;
  await command(page, "activity.cancel", { activity_id: otherBedId, expected_revisions: (await api<ActivityBody>(page, `/api/lp2/activities?id=${otherBedId}`)).refs });
  const otherBed = await api<ActivityBody>(page, `/api/lp2/activities?id=${otherBedId}`);
  await page.goto(`/records/sleep/${other.sleep_id}?${view(otherNight, otherDay)}`);
  await page.getByRole("button", { name: "取消する" }).click();
  await expect(page.getByTestId("cancel-bed-note")).toContainText("取消済みのまま変わりません");
  await page.getByRole("button", { name: "睡眠の記録を取消する" }).click();
  await expect(page.getByTestId("sleep-status")).toHaveText("取消済み（期間の集計に含めません）");
  expect((await api<SleepBody>(page, `/api/lp2/sleep?id=${other.sleep_id}`)).sleep).toMatchObject({ status: "cancelled" });
  expect((await api<ActivityBody>(page, `/api/lp2/activities?id=${otherBedId}`)).activity).toMatchObject({ status: "cancelled", revision: otherBed.activity.revision });
});

test("session expiry keeps the typed sleep and saves it once after signing in again", async ({ page, context }) => {
  const day = dayAt(10);
  await useSession(page);
  await page.goto(`/domains/sleep?${view(day)}`);
  const hours = page.getByLabel("眠った時間（時間）");
  await page.getByLabel("睡眠の日付（起きた日）").fill(day);
  await hours.fill("6");
  await page.getByLabel("眠った時間（分）").fill("45");
  await page.getByLabel("メモ（任意）", { exact: true }).fill(`期限切れ ${tag}`);
  await context.clearCookies();
  await entry(page).getByRole("button", { name: "睡眠を保存" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await expect(hours).toHaveValue("6");
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、保存していません。")).toBeVisible();
  await expect(hours).toHaveValue("6");
  session = await context.cookies();
  await entry(page).getByRole("button", { name: "睡眠を保存" }).click();
  await expect(entry(page).getByText("睡眠を記録しました。")).toBeVisible();
  const read = await sleeps(page, day);
  expect(read.items.filter(item => item.sleep.note === `期限切れ ${tag}`).map(item => item.sleep.sleep_minutes)).toEqual([405]);
});

test("an unknown save stays locked and the same-key resend stores the sleep once", async ({ page }) => {
  const day = dayAt(11);
  await useSession(page);
  await page.goto(`/domains/sleep?${view(day)}`);
  await page.getByLabel("睡眠の日付（起きた日）").fill(day);
  await page.getByLabel("眠った時間（時間）").fill("5");
  await page.getByLabel("メモ（任意）", { exact: true }).fill(`応答なし ${tag}`);
  const first: { body?: string } = {};
  // The Command commits; only its answer is lost on the way back.
  await page.route("**/api/lp2/commands", async route => { first.body = route.request().postData() ?? undefined; await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await entry(page).getByRole("button", { name: "睡眠を保存" }).click();
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  await expect(page.getByLabel("眠った時間（時間）")).toBeDisabled();
  const resent = commandSent(page);
  await retry.click();
  expect((await resent).postData()).toBe(first.body);
  await expect(entry(page).getByText("睡眠を記録しました。")).toBeVisible();
  const read = await sleeps(page, day);
  expect(read.items.filter(item => item.sleep.note === `応答なし ${tag}`)).toHaveLength(1);
});

test("long histories continue page by page while the summary counts every matching record", async ({ page }) => {
  const from = dayAt(20), to = dayAt(50);
  await useSession(page);
  for (let n = 0; n < 31; n++) await createSleep(page, { sleep_date: dayAt(20 + n), sleep_minutes: 400 + n });
  // Values written as exact decimals (60.000, 60.001, …), never built by float arithmetic.
  for (let n = 0; n < 33; n++) await createMeasurement(page, { measured_on: dayAt(20 + (n % 31)), value: Number(`60.${String(n).padStart(3, "0")}`) });
  const firstPage = await sleeps(page, from, to);
  expect(firstPage).toMatchObject({ total: 31, has_more: true });
  expect(firstPage.items).toHaveLength(30);
  expect(firstPage.summary).toMatchObject({ recorded_count: 31 });

  await page.goto(`/domains/sleep?${view(from, to)}`);
  await expect(page.getByTestId("sleep-count")).toHaveText("31件");
  await expect(page.getByTestId("sleep-row")).toHaveCount(30);
  await expect(page.getByTestId("sleep-shown")).toHaveText("全31件のうち30件を表示しています。");
  await page.getByTestId("sleep-history").getByRole("button", { name: "さらに表示" }).click();
  await expect(page.getByTestId("sleep-row")).toHaveCount(31);
  await expect(page.getByTestId("sleep-history").getByRole("button", { name: "さらに表示" })).toHaveCount(0);
  const ids = await page.getByTestId("sleep-row").evaluateAll(rows => rows.map(row => row.getAttribute("data-sleep-id")));
  expect(new Set(ids).size).toBe(31);

  await expect(page.getByTestId("measurement-row")).toHaveCount(30);
  await page.getByTestId("measurement-history").getByRole("button", { name: "さらに表示" }).click();
  await expect(page.getByTestId("measurement-row")).toHaveCount(33);
  // The metric filter reads its own first page.
  await page.getByRole("radio", { name: "体温" }).check();
  await expect(page.getByTestId("measurement-empty")).toBeVisible();
});

test("a missing record and unsafe return targets stay inside the health pages", async ({ page }) => {
  const day = dayAt(12);
  await useSession(page);
  await page.goto(`/records/sleep/${crypto.randomUUID()}?${view(day)}`);
  await expect(page.getByRole("heading", { name: "睡眠の記録が見つかりません" })).toBeVisible();
  await page.goto(`/records/measurement/not-a-uuid?${view(day)}`);
  await expect(page.getByRole("heading", { name: "計測の記録が見つかりません" })).toBeVisible();
  const created = await createSleep(page, { sleep_date: day, sleep_minutes: 300 });
  for (const unsafe of ["https://evil.example/domains/sleep", "//evil.example/", "javascript:alert(1)", "/api/lp2/sleep"]) {
    await page.goto(`/records/sleep/${created.sleep_id}?${view(day)}&return=${encodeURIComponent(unsafe)}`);
    await expect(page.getByRole("link", { name: "← 戻る" })).toHaveAttribute("href", `/domains/sleep?${view(day)}`);
  }
  await page.goto(`/records/sleep/${created.sleep_id}?${view(day)}&return=${encodeURIComponent(`/domains/sleep?from=${day}&tz=UTC&x=1`)}`);
  await expect(page.getByRole("link", { name: "← 戻る" })).toHaveAttribute("href", `/domains/sleep?from=${day}&to=${day}&tz=UTC`);
});

for (const width of [390, 360]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });
    test("the sleep page, both forms and a detail fit without horizontal overflow", async ({ page }) => {
      // Each width writes its own night, so the second run does not see the first one's records.
      const night = dayAt(width === 390 ? 14 : 16), day = dayAt(width === 390 ? 15 : 17);
      await useSession(page);
      const created = await createSleep(page, { sleep_date: day, sleep_minutes: 455, quality: 5, note: `とても長いメモ${"あ".repeat(80)} ${tag}`, bed: bed(night, "23:10", day, "07:05") });
      await createMeasurement(page, { measured_on: day, value: 123.456 });
      await page.goto(`/domains/sleep?${view(night, day)}`);
      await expect(page.getByTestId("sleep-row")).toHaveCount(1);
      await page.getByLabel("布団にいた時間帯も記録する").check();
      await page.getByText("タイムゾーン:").first().click();
      await expectNoHorizontalOverflow(page);
      await entry(page).getByRole("radio", { name: "体調・計測" }).check();
      await expectNoHorizontalOverflow(page);
      for (const target of await entry(page).getByRole("radio").all()) {
        const box = await target.evaluate(input => input.closest("label")!.getBoundingClientRect().toJSON() as { x: number; width: number; height: number });
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      await page.goto(`/records/sleep/${created.sleep_id}?${view(night, day)}`);
      await expect(page.getByTestId("sleep-minutes")).toHaveText("7時間35分");
      await expectNoHorizontalOverflow(page);
      await page.getByRole("button", { name: "訂正する" }).click();
      await page.getByRole("button", { name: "変更内容を確認" }).click();
      await expect(page.getByText("変更がありません。")).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });
  });
}
