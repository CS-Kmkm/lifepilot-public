import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// #213: Home's 「この日にやること」 against the real today Query and Commands on the synthetic server; no mocked DTOs.
// Each test uses its own free day long in the past (1981–1999): no other story's open Task, chore or bill is due by
// then, so the day's rows are this test's fixture plus the owner-wide review count.
type Ref = { type: string; id: string; revision: number };
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const weekdays = ["日", "月", "火", "水", "木", "金", "土"];
const formatDate = (date: string) => { const d = new Date(`${date}T00:00:00Z`); return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${weekdays[d.getUTCDay()]}）`; };
const plus = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function command<T = { refs: Ref[] }>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
async function freeDay(page: Page): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const day = `${1981 + Math.floor(Math.random() * 19)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}-${String(1 + Math.floor(Math.random() * 28)).padStart(2, "0")}`;
    const timeline = await read<{ items: unknown[] }>(page, `/api/lp2/timeline?from=${day}&to=${plus(day, 7)}&tz=Asia%2FTokyo&status=all&limit=1`);
    if (!timeline.items.length) return day;
  }
  throw new Error("no unused synthetic day");
}
interface Fixture { day: string; tag: string; walk: string; papers: string; dueTask: string; overdueTask: string; chore: string; bill: string; reviewCount: number }
/** The 7-row fixture: plans 2, a Task due that day, an overdue Task, a chore, 3 items waiting for review, a bill. */
async function seed(page: Page): Promise<Fixture> {
  const day = await freeDay(page), tag = crypto.randomUUID().slice(0, 8);
  const papers = await command<{ schedule_id: string }>(page, "schedule.create", { title: `書類の整理-${tag}`, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["household"] });
  const walk = await command<{ schedule_id: string }>(page, "schedule.create", { title: `朝の散歩-${tag}`, time: { kind: "interval", start: `${day}T09:00:00+09:00`, end: `${day}T09:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
  const dueTask = await command<{ task_id: string }>(page, "task.create", { title: `請求書を確認-${tag}`, deadline: { kind: "date", due_on: day } });
  const overdueTask = await command<{ task_id: string }>(page, "task.create", { title: `粗大ごみ-${tag}`, deadline: { kind: "date", due_on: plus(day, -2) }, intended_on: plus(day, -2) });
  const chore = await command<{ chore_id: string }>(page, "household.chore.create", { name: `風呂掃除-${tag}`, routine: { title: `風呂掃除-${tag}`, domains: ["household"], rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [new Date(`${day}T00:00:00Z`).getUTCDay()] } } });
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `メモ-${tag}`, method: "manual", authorized: true, auto_apply: false, external_send: false });
  for (const name of ["牛乳", "卵", "パン"]) {
    const title = `${name}-${tag}`;
    await command(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: null, source_revision: null, raw_text: `${title} 200円 1個`, observed_on: day,
      candidate: { kind: "purchase", content: { title, purchased_on: day, lines: [{ name: title, unit: "個", product_kind: "material", quantity: 1, amount: 200, domains: [], stock_effect: "none" }] } } });
  }
  const bill = await command<{ id: string }>(page, "finance.bill.save", { expected_revisions: [], title: `電気料金-${tag}`, contract_id: null, amount: 5400, due_on: plus(day, 3), state: "open" });
  const today = await read<{ review: { count: number } }>(page, `/api/lp2/today?date=${day}&tz=${encodeURIComponent(zone)}`);
  expect(today.review.count).toBeGreaterThanOrEqual(3);
  return { day, tag, walk: walk.schedule_id, papers: papers.schedule_id, dueTask: dueTask.task_id, overdueTask: overdueTask.task_id, chore: chore.chore_id, bill: bill.id, reviewCount: today.review.count };
}
const home = (day: string) => `/home?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`;
const list = (page: Page) => page.getByTestId("home-today");
const row = (page: Page, text: string) => list(page).getByRole("listitem").filter({ hasText: text });
async function opened(page: Page, f: Fixture) {
  await page.goto(home(f.day));
  await expect(page.getByRole("heading", { name: "この日にやること", level: 2 })).toBeVisible();
  await expect(row(page, `電気料金-${f.tag}`)).toBeVisible();
  await expect(page.getByTestId("home-glance-time")).not.toHaveText("読込中…");
}
async function scheduleActuals(page: Page, id: string) {
  return (await read<{ actual: { activities: { id: string; status: string }[] } }>(page, `/api/lp2/schedules?id=${id}`)).actual.activities;
}
async function timeOn(page: Page, day: string) {
  return (await read<{ totals: { interval_union_minutes: number } }>(page, `/api/lp2/time-summary?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`)).totals.interval_union_minutes;
}
async function noOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, "horizontal overflow").toBeLessThanOrEqual(size.width);
}
const press = (target: Locator) => target.click();

for (const size of [{ width: 1440, height: 900 }, { width: 360, height: 800 }]) {
  test(`the 7 rows in order, finished and undone on Home (${size.width}px)`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize(size);
    await apiLogin(page, origin());
    const f = await seed(page);
    await opened(page, f);
    await noOverflow(page);
    // The fixture's rows in the decided order: plans by time (date-only after), overdue then due Task, the chore, the review line, the bill.
    const texts = await list(page).getByRole("listitem").allInnerTexts();
    const ours = texts.filter(text => text.includes(f.tag) || text.startsWith("確認待ち"));
    expect(ours.map(text => text.split("\n")[0])).toEqual([`朝の散歩-${f.tag}`, `書類の整理-${f.tag}`, `粗大ごみ-${f.tag}`, `請求書を確認-${f.tag}`, `風呂掃除-${f.tag}`, `確認待ち ${f.reviewCount}件`, `電気料金-${f.tag}`]);
    await expect(row(page, `確認待ち ${f.reviewCount}件`).getByRole("link")).toHaveAttribute("href", "/records/review");
    await expect(row(page, `粗大ごみ-${f.tag}`)).toContainText(`期限切れ（${formatDate(plus(f.day, -2))}）`);
    await expect(row(page, `電気料金-${f.tag}`)).toContainText("残り 5,400円");
    // 変えて記録 opens the plan's detail with Home as its return.
    await expect(row(page, `朝の散歩-${f.tag}`).getByRole("link", { name: "変えて記録", exact: true })).toHaveAttribute("href", new RegExp(`/records/schedule/${f.walk}\\?.*return=%2Fhome`));

    // 予定どおり, pressed twice in quick succession: one actual, the row is done, and Home's time figure is the Query's.
    const walk = row(page, `朝の散歩-${f.tag}`);
    expect(await timeOn(page, f.day)).toBe(0);
    await walk.getByRole("button", { name: "予定どおり", exact: true }).dblclick();
    await expect(walk.getByTestId("today-done")).toBeVisible();
    await expect(walk).toContainText("予定どおりの実績を記録しました。");
    await expect(walk.getByRole("button", { name: "予定どおり", exact: true })).toHaveCount(0);
    const actuals = await scheduleActuals(page, f.walk);
    expect(actuals).toHaveLength(1);
    expect(await timeOn(page, f.day)).toBe(30);
    await expect(page.getByTestId("home-glance-time")).toHaveText("30分");

    // 完了 and 実施した: the rows are done; the chore's last and next are the chore list's for the same day.
    const overdue = row(page, `粗大ごみ-${f.tag}`), chore = row(page, `風呂掃除-${f.tag}`);
    await press(overdue.getByRole("button", { name: "完了", exact: true }));
    await expect(overdue.getByTestId("today-done")).toBeVisible();
    expect((await read<{ task: { state: string; completed_on: string } }>(page, `/api/lp2/tasks?id=${f.overdueTask}`)).task).toMatchObject({ state: "completed", completed_on: f.day });
    await press(chore.getByRole("button", { name: "実施した", exact: true }));
    await expect(chore.getByTestId("today-done")).toBeVisible();
    await expect(chore.getByTestId("today-chore-last")).toHaveText(formatDate(f.day));
    await expect(chore.getByTestId("today-chore-next")).toHaveText(formatDate(plus(f.day, 7)));
    // 延期 moves the Task due that day to the next day.
    const due = row(page, `請求書を確認-${f.tag}`);
    await press(due.getByRole("button", { name: "延期", exact: true }));
    await expect(due.getByTestId("today-done")).toBeVisible();
    expect((await read<{ task: { intended_on: string | null } }>(page, `/api/lp2/tasks?id=${f.dueTask}`)).task.intended_on).toBe(plus(f.day, 1));
    await noOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`home-today-done-${size.width}.png`), fullPage: true });

    // After a reload the recorded plan stays done (the Query's flag); finished Tasks and the chore leave the list.
    await page.reload();
    await expect(row(page, `朝の散歩-${f.tag}`).getByTestId("today-done")).toBeVisible();
    await expect(row(page, `粗大ごみ-${f.tag}`)).toHaveCount(0);
    await expect(row(page, `風呂掃除-${f.tag}`)).toHaveCount(0);
    const chores = `/domains/chores?from=${f.day}&to=${f.day}&tz=${encodeURIComponent(zone)}&hq=${encodeURIComponent(`風呂掃除-${f.tag}`)}`;
    await page.goto(chores);
    const listed = page.getByTestId("chore-row").filter({ hasText: `風呂掃除-${f.tag}` });
    await expect(listed.getByTestId("chore-last")).toHaveText(formatDate(f.day));
    await expect(listed.getByTestId("chore-next")).toContainText(`次の候補: ${formatDate(plus(f.day, 7))}`);
    await page.goto(`/manage/time?from=${f.day}&to=${f.day}&tz=${encodeURIComponent(zone)}`);
    await expect(page.locator("main")).toContainText("30分");
  });
}

test("each action is undone on Home and the previous state returns (keyboard only)", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await apiLogin(page, origin());
  const f = await seed(page);
  await opened(page, f);
  const choreBefore = await read<{ last_performed: unknown; current_routine: { next_candidate: string | null; pending_task: unknown } }>(page, `/api/lp2/household?id=${f.chore}&as_of=${f.day}`);
  // Keyboard only: Tab from the row's title link to its first action, then Enter; the same for 取り消す.
  const act = async (title: string, name: string) => {
    const target = row(page, title);
    await target.getByRole("link", { name: title, exact: true }).focus();
    for (let step = 0; step < 4; step++) {
      await page.keyboard.press("Tab");
      if (await target.getByRole("button", { name, exact: true }).evaluate(element => element === document.activeElement).catch(() => false)) break;
    }
    await expect(target.getByRole("button", { name, exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
  };
  const undo = async (title: string) => { await expect(row(page, title).getByTestId("today-done")).toBeVisible(); await act(title, "取り消す"); await expect(row(page, title).getByTestId("today-done")).toHaveCount(0); };

  await act(`書類の整理-${f.tag}`, "予定どおり");
  await undo(`書類の整理-${f.tag}`);
  const papers = await scheduleActuals(page, f.papers);
  expect(papers.map(item => item.status)).toEqual(["cancelled"]);
  expect(await timeOn(page, f.day)).toBe(0);
  await expect(row(page, `書類の整理-${f.tag}`).getByRole("button", { name: "予定どおり", exact: true })).toBeVisible();

  await act(`粗大ごみ-${f.tag}`, "完了");
  await undo(`粗大ごみ-${f.tag}`);
  expect((await read<{ task: { state: string; intended_on: string | null } }>(page, `/api/lp2/tasks?id=${f.overdueTask}`)).task).toMatchObject({ state: "todo", intended_on: plus(f.day, -2) });

  await act(`粗大ごみ-${f.tag}`, "延期");
  await undo(`粗大ごみ-${f.tag}`);
  expect((await read<{ task: { state: string; intended_on: string | null } }>(page, `/api/lp2/tasks?id=${f.overdueTask}`)).task).toMatchObject({ state: "todo", intended_on: plus(f.day, -2) });

  await act(`風呂掃除-${f.tag}`, "実施した");
  await undo(`風呂掃除-${f.tag}`);
  const choreAfter = await read<{ last_performed: unknown; current_routine: { next_candidate: string | null; pending_task: { occurrence_on: string; state: string } | null } }>(page, `/api/lp2/household?id=${f.chore}&as_of=${f.day}`);
  // The performance is gone; the occurrence made by the record stays as the pending occurrence of that day.
  expect(choreBefore.last_performed).toBeNull();
  expect(choreAfter.last_performed).toBeNull();
  expect(choreAfter.current_routine.pending_task).toMatchObject({ occurrence_on: f.day, state: "todo" });
  // The undone chore can be finished again from Home, now as that pending occurrence.
  await act(`風呂掃除-${f.tag}`, "実施した");
  await expect(row(page, `風呂掃除-${f.tag}`).getByTestId("today-chore-last")).toHaveText(formatDate(f.day));
});

test("the restricted Home lists only allowed rows from the same Query and no review count", async ({ page }) => {
  test.setTimeout(180_000);
  await apiLogin(page, origin());
  const before = await read<{ revision: number; config: Record<string, unknown> }>(page, "/api/lp2/settings");
  const save = async (config: object) => { const latest = await read<{ revision: number }>(page, "/api/lp2/settings"); await command(page, "settings.save", { expected_revision: latest.revision, config }); };
  const f = await seed(page);
  await command(page, "schedule.create", { title: `会議-${f.tag}`, time: { kind: "date", local_date: f.day, estimated_minutes: 30 }, domains: ["work"] });
  await command(page, "task.create", { title: `資料-${f.tag}`, intended_on: f.day, domains: ["work"] });
  try {
    await save({ ...before.config, home_work: false });
    for (const size of [{ width: 1440, height: 900 }, { width: 360, height: 800 }]) {
      await page.setViewportSize(size);
      await page.goto(home(f.day));
      await expect(page.getByText("合算すると非表示の情報を含むため、ホームの時間・金銭・在庫の集計と確認件数は表示していません。未記録や0を意味しません。", { exact: true })).toBeVisible();
      await expect(row(page, `電気料金-${f.tag}`)).toBeVisible();
      await expect(row(page, `朝の散歩-${f.tag}`)).toBeVisible();
      await expect(row(page, `会議-${f.tag}`)).toHaveCount(0);
      await expect(row(page, `資料-${f.tag}`)).toHaveCount(0);
      await expect(page.getByTestId("today-review")).toHaveCount(0);
      await expect(page.getByTestId("home-glance-time")).toHaveCount(0);
      await noOverflow(page);
    }
    // A row still finishes here under the restriction.
    await row(page, `朝の散歩-${f.tag}`).getByRole("button", { name: "予定どおり", exact: true }).click();
    await expect(row(page, `朝の散歩-${f.tag}`).getByTestId("today-done")).toBeVisible();
    expect(await scheduleActuals(page, f.walk)).toHaveLength(1);
  } finally { await save(before.config); }
});
