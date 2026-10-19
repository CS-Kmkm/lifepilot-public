import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Synthetic real-API fixtures for due completion, routine lifecycle, correction drift and late answers.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = `家生${Math.random().toString(36).slice(2, 8)}`;
const base = Date.UTC(2150, 0, 1) + Math.floor(Math.random() * 7_000) * 86_400_000;
const dayAt = (offset: number) => new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const period = (day: string) => new URLSearchParams({ from: day, to: day, tz: zone }).toString();
const origin = () => new URL(test.info().project.use.baseURL!).origin;
type Ref = { type: string; id: string; revision: number };
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function login(page: Page) {
  if (session) { await page.context().addCookies(session); return; }
  const response = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password } });
  expect(response.status(), "shared lifecycle test login").toBe(200);
  session = await page.context().cookies();
}
async function read<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  const body = await response.json();
  expect(response.status(), `${kind}: ${JSON.stringify(body)}`).toBe(200);
  return body;
}
interface ChoreDetail {
  chore: { id: string; name: string; note: string; location: string | null; revision: number };
  current_routine: { routine: { id: string; title: string; state: string; status: string; paused_on: string | null }; refs: Ref[]; pending_task: { id: string; title: string; occurrence_on: string | null; state: string } | null; next_candidate: string | null } | null;
  products: { id: string; name: string; status: string; revision: number; product_kind: string }[];
  action_refs: { correct: Ref[]; record_materialize: Ref[] | null };
  history_total_count: number;
  last_performed: { task_id: string } | null;
}
interface RoutineRead { routine: { id: string; state: string; status: string; paused_on: string | null; resume_from: string }; pending_task: { id: string; state: string; occurrence_on: string | null } | null; next_candidate: string | null; refs: Ref[] }
interface TaskRead { task: { id: string; state: string; status: string; title: string; completed_on: string | null; occurrence_on: string | null; routine_id: string | null }; activities: { id: string }[]; refs: Ref[] }
interface HistoryRead { items: { id: string; state: string; status: string; membership: string }[]; total_count: number }
const chore = (page: Page, id: string, day: string) => read<ChoreDetail>(page, `/api/lp2/household?id=${id}&as_of=${day}`);

async function seedRoutine(page: Page, suffix: string, day: string) {
  const name = `${tag} ${suffix}`;
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const made = await command<{ chore_id: string; routine_id: string }>(page, "household.chore.create", {
    name,
    routine: { title: `${name} の繰返し`, domains: ["household"], rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [weekday] } },
  });
  return { ...made, name };
}

test("materialize a due occurrence in the UI and refuse a completion date before its due day", async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const day = dayAt(50), early = dayAt(49), seeded = await seedRoutine(page, "期限", day);
  const before = await chore(page, seeded.chore_id, day);
  expect(before.current_routine?.next_candidate).toBe(day);
  expect(before.history_total_count).toBe(0);
  await page.goto(`/records/household-chore/${seeded.chore_id}?${period(day)}`);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  const panel = page.getByTestId("record-panel");
  await panel.getByLabel("次の予定回を作って完了にする", { exact: true }).check();
  await panel.getByLabel("実施した日", { exact: true }).fill(early);
  await panel.getByRole("button", { name: "内容を確認", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("実施日より後");
  expect(await chore(page, seeded.chore_id, day)).toMatchObject({ history_total_count: 0, current_routine: { pending_task: null, next_candidate: day } });
  await panel.getByLabel("実施した日", { exact: true }).fill(day);
  await panel.getByRole("button", { name: "内容を確認", exact: true }).click();
  await expect(page.getByTestId("record-consequences")).toContainText("の回を1件作り");
  await page.getByTestId("record-confirm").getByRole("button", { name: "この内容で記録", exact: true }).click();
  await expect(page.getByTestId("record-result")).toBeVisible();
  const after = await chore(page, seeded.chore_id, day);
  expect(after.history_total_count).toBe(1);
  expect(after.last_performed?.task_id).toBeTruthy();
  const task = await read<TaskRead>(page, `/api/lp2/tasks?id=${after.last_performed!.task_id}`);
  expect(task.task).toMatchObject({ state: "completed", completed_on: day, occurrence_on: day, routine_id: seeded.routine_id });
  expect(task.activities).toEqual([]);
  expect((await read<HistoryRead>(page, `/api/lp2/household-history?chore_id=${seeded.chore_id}&status=all`)).items).toEqual([
    expect.objectContaining({ id: task.task.id, state: "completed", membership: "scheduled" }),
  ]);
});

test("long routine pause and resume preserve an existing pending Task without filling missed dates", async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const day = dayAt(100), pauseDay = dayAt(101), resumeDay = dayAt(500), seeded = await seedRoutine(page, "長期休止", day);
  const initial = await chore(page, seeded.chore_id, day);
  const materialized = await command<{ task_id: string }>(page, "routine.materialize_next", { routine_id: seeded.routine_id, as_of: day, expected_revisions: initial.current_routine!.refs });
  const pendingBefore = await read<TaskRead>(page, `/api/lp2/tasks?id=${materialized.task_id}`);
  await page.goto(`/records/routine/${seeded.routine_id}?tz=${encodeURIComponent(zone)}`);
  await page.getByRole("button", { name: "休止する", exact: true }).click();
  await page.getByLabel("休止する日", { exact: true }).fill(pauseDay);
  await page.getByRole("button", { name: "この日から休止する", exact: true }).click();
  await expect(page.getByTestId("routine-state")).toContainText("休止中");
  const paused = await read<RoutineRead>(page, `/api/lp2/routines?id=${seeded.routine_id}&as_of=${pauseDay}`);
  expect(paused).toMatchObject({ routine: { state: "paused", paused_on: pauseDay }, pending_task: { id: materialized.task_id, state: "todo" }, next_candidate: null });
  await page.getByRole("button", { name: "再開する", exact: true }).click();
  await page.getByLabel("再開する日", { exact: true }).fill(resumeDay);
  await page.getByRole("button", { name: "この日から再開する", exact: true }).click();
  await expect(page.getByTestId("routine-state")).not.toContainText("休止中");
  const resumed = await read<RoutineRead>(page, `/api/lp2/routines?id=${seeded.routine_id}&as_of=${resumeDay}`);
  expect(resumed.routine.resume_from).toBe(resumeDay);
  expect(resumed.pending_task).toMatchObject({ id: materialized.task_id, state: "todo", occurrence_on: day });
  expect(resumed.next_candidate).toBeNull();
  const pendingAfter = await read<TaskRead>(page, `/api/lp2/tasks?id=${materialized.task_id}`);
  expect(pendingAfter.task).toEqual(pendingBefore.task);
  expect(pendingAfter.activities).toEqual(pendingBefore.activities);
  const household = await chore(page, seeded.chore_id, resumeDay);
  expect(household).toMatchObject({ history_total_count: 1, current_routine: { pending_task: { id: materialized.task_id, state: "todo" }, next_candidate: null } });
  expect((await read<HistoryRead>(page, `/api/lp2/household-history?chore_id=${seeded.chore_id}&status=all`)).total_count).toBe(1);
});

test("correction rebase keeps the edited location, adopts untouched outside metadata, and retains its linked Product", async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const day = dayAt(200), prefix = `${tag} 洗剤`;
  await command(page, "purchase.create", { title: `${tag} 購入`, purchased_on: day, lines: [{ name: prefix, unit: "本", product_kind: "material", quantity: 1, amount: 100, domains: ["household"] }] });
  const productPage = await read<{ items: { id: string; name: string; status: string; ref: Ref }[] }>(page, `/api/lp2/products?kind=material&q=${encodeURIComponent(prefix)}&limit=100`);
  const product = productPage.items.find(item => item.name === prefix)!;
  const created = await command<{ chore_id: string }>(page, "household.chore.create", { name: `${tag} 既定品`, note: "元のメモ", location: "西の棚", products: [product.ref], expected_revisions: [product.ref] });
  await page.goto(`/records/household-chore/${created.chore_id}?${period(day)}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("場所（任意）", { exact: true }).fill("東の棚");
  const old = await chore(page, created.chore_id, day);
  await command(page, "household.chore.correct", {
    chore_id: created.chore_id, name: old.chore.name, note: "外から更新したメモ", location: old.chore.location,
    products: old.products.map(item => ({ type: "product", id: item.id, revision: item.revision })), scheduling: { mode: "keep" }, expected_revisions: old.action_refs.correct,
  });
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const moved = page.getByRole("button", { name: "最新の内容と比べ直す", exact: true });
  await expect(moved).toBeVisible();
  await moved.click();
  await expect(page.getByLabel("場所（任意）", { exact: true })).toHaveValue("東の棚");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const confirmation = page.getByTestId("chore-confirm");
  await expect(confirmation).toContainText("外から更新したメモ");
  await expect(confirmation).toContainText("東の棚");
  await expect(confirmation).toContainText(prefix);
  await confirmation.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("chore-location")).toContainText("東の棚");
  const final = await chore(page, created.chore_id, day);
  expect(final.chore.note).toBe("外から更新したメモ");
  expect(final.products).toMatchObject([{ id: product.id, status: "active" }]);
});

test("accepted navigation during a delayed real record response keeps the chosen destination and stores one fact", async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const day = dayAt(300), created = await command<{ chore_id: string }>(page, "household.chore.create", { name: `${tag} 遅延応答` });
  await page.goto(`/records/household-chore/${created.chore_id}?${period(day)}`);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  const panel = page.getByTestId("record-panel");
  await panel.getByRole("button", { name: "内容を確認", exact: true }).click();

  let release!: () => void, markFetched!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const fetched = new Promise<void>(resolve => { markFetched = resolve; });
  await page.route("**/api/lp2/commands", async route => {
    const response = await route.fetch();
    markFetched();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByTestId("record-confirm").getByRole("button", { name: "この内容で記録", exact: true }).click();
  await fetched;
  const beforeLeave = await chore(page, created.chore_id, day);
  expect(beforeLeave.history_total_count).toBe(1);
  const dialogAccepted = page.waitForEvent("dialog").then(dialog => dialog.accept());
  try {
    await page.getByRole("navigation", { name: "メニュー", exact: true }).getByRole("link", { name: "ホーム", exact: true }).click();
    await dialogAccepted;
    await expect(page).toHaveURL(/\/home(?:\?|$)/);
  } finally { release(); }
  await expect(page).toHaveURL(/\/home(?:\?|$)/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const history = await read<HistoryRead>(page, `/api/lp2/household-history?chore_id=${created.chore_id}&status=all`);
  expect(history.total_count).toBe(1);
  expect(history.items).toHaveLength(1);
  const task = await read<TaskRead>(page, `/api/lp2/tasks?id=${history.items[0].id}`);
  expect(task.task.state).toBe("completed");
  expect(task.activities).toEqual([]);
});
