import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// #86: after a plan (a Schedule) and a Task deadline are corrected and then cancelled, every view that shows them follows.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const dayAfter = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const tz = "Asia%2FTokyo";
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
/** Opens a view after its named reads answered 200, so an absence below is about the data and not a failed or missing read. */
async function open(page: Page, url: string, reads: string[]) {
  const answered = reads.map(path => page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === "GET" && response.status() === 200));
  await page.goto(url);
  await Promise.all(answered);
  const main = page.getByRole("main");
  await expect(main.getByRole("status").filter({ hasText: "読み込んでいます" })).toHaveCount(0);
  await expect(main.getByRole("alert")).toHaveCount(0);
}
type Summary = { plan: { totals: { interval_union_minutes: number; duration_only_minutes: number; unknown_time_count: number }; excluded: { cancelled: number; not_user_confirmed: number } } };
const emptyPlans = (summary: Summary) => summary.plan.totals.interval_union_minutes === 0 && summary.plan.totals.duration_only_minutes === 0 && summary.plan.totals.unknown_time_count === 0 && summary.plan.excluded.cancelled === 0 && summary.plan.excluded.not_user_confirmed === 0;
/** A far-future day whose day and Review week hold no plan yet in this shared database, so the exact totals below are this test's own. */
async function freshDay(page: Page) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const day = new Date(Date.UTC(2120, 0, 1) + Math.floor(Math.random() * 10_000) * 86_400_000).toISOString().slice(0, 10);
    const summary = await read<Summary>(page, `/api/lp2/time-summary?from=${day}&to=${day}&tz=${tz}`);
    const review = await read<{ time: Summary }>(page, `/api/lp2/review?anchor=${day}&period=week&tz=${tz}`);
    const tasks = await read<{ items: unknown[] }>(page, `/api/lp2/tasks?status=all&undated=false&from=${day}&to=${day}&limit=1`);
    if (emptyPlans(summary) && emptyPlans(review.time) && tasks.items.length === 0) return day;
  }
  throw new Error("no unused day found");
}

test("a corrected and then cancelled plan and Task deadline are followed by Home, Calendar, Records, Search, Tasks, Time and Review", async ({ page }) => {
  await apiLogin(page, origin(), password);
  const tag = crypto.randomUUID().slice(0, 8), day = await freshDay(page), next = dayAfter(day, 1);
  const oldPlan = `計画 ${tag}`, newPlan = `計画（訂正） ${tag}`, taskTitle = `期限 ${tag}`;
  const interval = (start: string, end: string) => ({ kind: "interval", start: `${day}T${start}:00+09:00`, end: `${day}T${end}:00+09:00`, timezone: "Asia/Tokyo" });
  const scheduleId: string = (await command(page, "schedule.create", { title: oldPlan, time: interval("09:00", "10:00"), domains: ["learning"] })).schedule_id;
  const taskId: string = (await command(page, "task.create", { title: taskTitle, intended_on: day, deadline: { kind: "date", due_on: day }, domains: [] })).task_id;

  // Correction: the plan gets a new title and a 45-minute time, the deadline moves to the next day.
  const plan = await read<{ refs: unknown[] }>(page, `/api/lp2/schedules?id=${scheduleId}`);
  await command(page, "schedule.correct", { schedule_id: scheduleId, title: newPlan, time: interval("13:00", "13:45"), domains: ["learning"], expected_revisions: plan.refs });
  const before = await read<{ task: { note: string; domains: string[]; intended_on: string | null; estimated_minutes: number | null }; refs: unknown[] }>(page, `/api/lp2/tasks?id=${taskId}`);
  await command(page, "task.correct", { task_id: taskId, title: taskTitle, note: before.task.note, domains: before.task.domains, intended_on: before.task.intended_on, estimated_minutes: before.task.estimated_minutes, deadline: { kind: "date", due_on: next }, expected_revisions: before.refs });

  const period = `from=${day}&to=${day}&tz=${tz}`, main = page.getByRole("main");
  // Timeline rows (Home's plans, Calendar and Records) and the deadline panel are separate lists: each is checked on its own.
  const timelineRow = main.locator(".lp2-list > li").filter({ has: page.locator(`a[href*="/records/schedule/${scheduleId}"]`) });
  const deadlines = page.getByRole("region", { name: "期限と確保した時間" });
  const deadlineRow = (id: string) => deadlines.locator("li").filter({ has: page.locator(`a[href*="${id}"]`) });

  // One day on Home is 「この日にやること」 (#230 B02), read from the today Query.
  await open(page, `/home?${period}`, ["/api/lp2/settings", "/api/lp2/today"]);
  await expect(page.getByTestId("today-schedule")).toHaveCount(1);
  await expect(page.getByTestId("today-schedule")).toContainText(newPlan); await expect(main).not.toContainText(oldPlan);
  await open(page, `/manage/calendar?from=${day}&to=${next}&tz=${tz}`, ["/api/lp2/timeline", "/api/lp2/deadlines"]);
  await expect(timelineRow).toHaveCount(1);
  await expect(timelineRow).toContainText(newPlan); await expect(timelineRow).toContainText("13:00");
  await expect(deadlineRow(scheduleId)).toHaveCount(1);
  await expect(deadlineRow(scheduleId)).toContainText(newPlan); await expect(deadlineRow(scheduleId)).toContainText("13:00");
  await expect(deadlineRow(taskId)).toHaveCount(1);
  await expect(deadlineRow(taskId)).toContainText(`タスクの期限 · ${next}`); await expect(deadlineRow(taskId)).not.toContainText(`タスクの期限 · ${day}`);
  await expect(main).not.toContainText(oldPlan);
  await open(page, `/records?${period}`, ["/api/lp2/timeline"]);
  await expect(timelineRow).toHaveCount(1); await expect(timelineRow).toContainText(newPlan); await expect(main).not.toContainText(oldPlan);
  await open(page, `/search?q=${encodeURIComponent(tag)}`, ["/api/lp2/search"]);
  await expect(main.locator(`a[href*="/records/schedule/${scheduleId}"]`)).toHaveText(newPlan); await expect(main).not.toContainText(oldPlan);
  await open(page, `/records/task/${taskId}`, ["/api/lp2/tasks"]);
  await expect(page.getByTestId("task-deadline")).toContainText(`${Number(next.slice(5, 7))}月${Number(next.slice(8, 10))}日`);
  await open(page, `/manage/time?${period}`, ["/api/lp2/time-summary"]);
  await expect(page.getByTestId("plan-interval")).toHaveText("45分");
  await open(page, `/review?anchor=${day}&period=week&tz=${tz}`, ["/api/lp2/review"]);
  await expect(page.getByTestId("plan-interval")).toHaveText("45分");
  await expect(page.getByTestId("review-plan-excluded")).toHaveCount(0);

  // The Task list filtered to the day shows the Task while it is active.
  const showDay = async () => {
    await open(page, "/manage/tasks", ["/api/lp2/tasks"]);
    await page.locator(".lp2-filters").filter({ has: page.getByTestId("task-conditions") }).getByText("条件を変える", { exact: true }).click();
    await page.locator("#task-filter-dates-dated").check();
    await page.locator("#task-filter-from").fill(day); await page.locator("#task-filter-to").fill(day);
    const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/tasks" && response.url().includes(`from=${day}`) && response.status() === 200);
    await page.getByRole("button", { name: "この条件で表示", exact: true }).click();
    await answered;
  };
  await showDay();
  await expect(page.getByTestId("task-list").getByRole("link", { name: taskTitle })).toHaveCount(1);

  // Cancel: both leave every active view; the series that count plans say one was left out.
  await command(page, "schedule.cancel", { schedule_id: scheduleId, expected_revisions: (await read<{ refs: unknown[] }>(page, `/api/lp2/schedules?id=${scheduleId}`)).refs });
  await command(page, "task.cancel", { task_id: taskId, expected_revisions: (await read<{ refs: unknown[] }>(page, `/api/lp2/tasks?id=${taskId}`)).refs });
  await showDay();
  await expect(page.getByTestId("task-empty")).toBeVisible();
  await open(page, `/home?${period}`, ["/api/lp2/settings", "/api/lp2/today"]);
  await expect(page.getByTestId("today-schedule")).toHaveCount(0); await expect(main).not.toContainText(newPlan);
  await open(page, `/manage/calendar?from=${day}&to=${next}&tz=${tz}`, ["/api/lp2/timeline", "/api/lp2/deadlines"]);
  await expect(page.getByTestId("calendar-empty")).toBeVisible();
  await expect(deadlineRow(scheduleId)).toHaveCount(0); await expect(deadlineRow(taskId)).toHaveCount(0);
  await open(page, `/records?${period}`, ["/api/lp2/timeline"]);
  await expect(timelineRow).toHaveCount(0); await expect(main).not.toContainText(newPlan);
  await open(page, `/search?q=${encodeURIComponent(tag)}`, ["/api/lp2/search"]);
  await expect(main).not.toContainText(newPlan); await expect(main).not.toContainText(taskTitle);
  // The cancelled plan stays findable as history, and the Task's detail says it is cancelled.
  await open(page, `/search?q=${encodeURIComponent(tag)}&status=cancelled`, ["/api/lp2/search"]);
  await expect(main.locator(`a[href*="/records/schedule/${scheduleId}"]`)).toHaveText(newPlan);
  await open(page, `/records/task/${taskId}`, ["/api/lp2/tasks"]);
  await expect(page.getByRole("heading", { level: 1 }).locator(".lp2-badge-off")).toBeVisible();
  await open(page, `/manage/time?${period}`, ["/api/lp2/time-summary"]);
  await expect(page.getByTestId("plan-interval")).toHaveText("0分");
  await expect(page.getByTestId("plan-excluded")).toHaveText("取消済みなど有効でない予定1件は数えていません。");
  await open(page, `/review?anchor=${day}&period=week&tz=${tz}`, ["/api/lp2/review"]);
  await expect(page.getByTestId("plan-interval")).toHaveText("0分");
  await expect(page.getByTestId("review-plan-excluded")).toHaveText("取消済みなど有効でない予定1件は数えていません。");
});
