import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";

/** #211: the shell's notice after a save links the saved record; a form opened without a return screen stays. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}

// ACC-09a (#87/#99): a generic learning Activity of 45 minutes, reviewed with its missing days, and the next plan
// changed from 30 to 45 minutes after comparing the change. No learning-material screen is involved.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const tz = "Asia%2FTokyo";
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
async function command(page: Page, kind: string, payload: Record<string, unknown>) {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}
async function read<T>(page: Page, url: string): Promise<T> {
  const response = await page.request.get(url);
  expect(response.status(), url).toBe(200);
  return response.json();
}
type Review = { time: { totals: { recorded_count: number }; records: { type: string; id: string; revision: number }[]; plan: { totals: { recorded_count: number } } }; counted: { items: { id: string }[]; total: number } };
/** A far-future Monday whose week and next week hold no actual or plan yet, so the review's numbers are this test's own. */
async function freshMonday(page: Page) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const start = new Date(Date.UTC(2125, 0, 1) + Math.floor(Math.random() * 1_400) * 7 * 86_400_000);
    start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
    const monday = start.toISOString().slice(0, 10);
    const weeks = await Promise.all([monday, plus(monday, 7)].map(anchor => read<Review>(page, `/api/lp2/review?anchor=${anchor}&period=week&tz=${tz}`)));
    if (weeks.every(week => week.time.totals.recorded_count === 0 && week.time.plan.totals.recorded_count === 0)) return monday;
  }
  throw new Error("no unused week found");
}

test("ACC-09a: a 45-minute learning Activity is reviewed with its missing days and the next plan changes from 30 to 45 after a comparison", async ({ page }) => {
  await apiLogin(page, origin(), password);
  const tag = crypto.randomUUID().slice(0, 8), monday = await freshMonday(page), day = plus(monday, 2), planDay = plus(monday, 8);
  // A learning Goal measured in minutes: recording or reviewing time never achieves it by itself.
  const goal = await command(page, "goal.create", { goal_kind: "achievement", title: `45分学ぶ ${tag}`, measure_unit: "分", target_quantity: 45 });
  const goalBefore = (await read<{ goal: unknown }>(page, `/api/lp2/goals?id=${goal.goal_id}`)).goal;

  // The actual: a generic Activity with the learning Domain, no Task and no material, saved from the new-record form.
  await page.goto(`/records/new?from=${day}&to=${day}&tz=${tz}`);
  await page.getByLabel("内容", { exact: true }).fill(`学習 ${tag}`);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("長さ（分）", { exact: true }).fill("45");
  await page.getByRole("checkbox", { name: "学習", exact: true }).check();
  await page.getByRole("button", { name: "記録を保存", exact: true }).click();
  await openSaved(page, /\/records\/activity\/[0-9a-f-]+/);
  const activityId = new URL(page.url()).pathname.split("/").at(-1)!;
  const activity = await read<{ activity: { revision: number; time: unknown; domains: string[] }; schedules: unknown[] }>(page, `/api/lp2/activities?id=${activityId}`);
  expect(activity.activity).toMatchObject({ time: { kind: "duration", local_date: day, duration_minutes: 45 }, domains: ["learning"] });
  // The review counts exactly this record, by its RecordRef.
  const counted = await read<Review>(page, `/api/lp2/review?anchor=${day}&period=week&tz=${tz}`);
  expect(counted.time.records).toEqual([{ type: "activity", id: activityId, revision: activity.activity.revision }]);
  expect(counted.counted).toMatchObject({ total: 1, items: [{ id: activityId }] });
  // The next plan: 30 minutes on a day of the following week.
  const plan = await command(page, "schedule.create", { title: `次の学習 ${tag}`, time: { kind: "date", local_date: planDay, estimated_minutes: 30 }, domains: ["learning"] });

  // Review: the 45 minutes, the six days without a record, and the same Activity behind the number.
  const review = `/review?anchor=${day}&period=week&tz=${tz}`;
  await page.goto(review);
  await expect(page.getByTestId("actual-duration").first()).toHaveText("45分");
  const unrecorded = page.getByTestId("review-unrecorded-days");
  await expect(unrecorded).toContainText("実施しなかった日とは限りません");
  for (let n = 0; n < 7; n++) {
    const shown = new Date(`${plus(monday, n)}T00:00:00Z`), label = `${shown.getUTCMonth() + 1}月${shown.getUTCDate()}日`;
    if (n === 2) await expect(unrecorded).not.toContainText(label); else await expect(unrecorded).toContainText(label);
  }
  const countedList = page.getByTestId("review-counted");
  await expect(countedList).toContainText("数えた活動（1件）");
  await countedList.getByRole("link", { name: `学習 ${tag}`, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${activityId}`));
  // Its detail returns to the review.
  await page.getByRole("link", { name: "← 一覧に戻る", exact: true }).first().click();
  await expect(page).toHaveURL(/\/review\?/);

  // The next plan is changed from the review, after the before/after comparison; the actual stays as it was.
  await page.goto(review);
  const next = page.getByTestId("review-next-plans");
  await next.getByRole("link", { name: `次の学習 ${tag}`, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/schedule/${plan.schedule_id}`));
  await page.getByRole("button", { name: "予定を訂正", exact: true }).click();
  await page.getByLabel("見積（分・任意）", { exact: true }).fill("45");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const changed = page.locator("table.lp2-diff tr.lp2-changed");
  await expect(changed).toHaveCount(1);
  await expect(changed).toContainText("30分"); await expect(changed).toContainText("45分");
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByText("予定を訂正しました。", { exact: false })).toBeVisible();

  const changedPlan = await read<{ schedule: { revision: number; time: unknown } }>(page, `/api/lp2/schedules?id=${plan.schedule_id}`);
  expect(changedPlan.schedule).toMatchObject({ revision: 2, time: { kind: "date", local_date: planDay, estimated_minutes: 45 } });
  expect((await read<{ activity: unknown }>(page, `/api/lp2/activities?id=${activityId}`)).activity).toEqual(activity.activity);
  const after = await read<Review>(page, `/api/lp2/review?anchor=${day}&period=week&tz=${tz}`);
  expect(after.time.records).toEqual(counted.time.records);
  expect((await read<{ goal: unknown }>(page, `/api/lp2/goals?id=${goal.goal_id}`)).goal).toEqual(goalBefore);
});
