import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { HouseholdChoreDetail, HouseholdChoreResult, HouseholdHistoryItem, HouseholdPage } from "../../src/contracts/lp2-household";
import type { TaskDetailDto } from "../../src/contracts/lp2-planning";
import type { HouseholdConsumptionPage } from "../../src/contracts/lp2-household-consumption";

// Public Commands seed synthetic records; every UI action talks to the actual production server.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = `家連${Math.random().toString(36).slice(2, 8)}`;
const base = Date.UTC(2155, 0, 1) + Math.floor(Math.random() * 7000) * 86400000;
const dayAt = (offset: number) => new Date(base + offset * 86400000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const period = (day: string) => new URLSearchParams({ from: day, to: day, tz: zone }).toString();
const origin = () => new URL(test.info().project.use.baseURL!).origin;
type Ref = { type: string; id: string; revision: number };
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function login(page: Page) {
  if (session) { await page.context().addCookies(session); return; }
  const response = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password } });
  expect(response.status()).toBe(200); session = await page.context().cookies();
}
async function read<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200); return response.json();
}
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  const body = await response.json(); expect(response.status(), `${kind}: ${JSON.stringify(body)}`).toBe(200); return body;
}
const chore = (page: Page, id: string, day: string) => read<HouseholdChoreDetail>(page, `/api/lp2/household?id=${id}&as_of=${day}`);
const history = (page: Page, id: string) => read<HouseholdPage<HouseholdHistoryItem>>(page, `/api/lp2/household-history?chore_id=${id}&status=all&limit=100`);
async function seedChore(page: Page, name: string, extra: object = {}) {
  return command<HouseholdChoreResult>(page, "household.chore.create", { name, ...extra });
}
async function openRecord(page: Page, id: string, day: string) {
  await page.goto(`/records/household-chore/${id}?${period(day)}`);
  await page.getByRole("button", { name: "実施を記録", exact: true }).click();
  await expect(page.getByTestId("record-panel").getByRole("heading", { name: "実施を記録", exact: true })).toBeFocused();
}
async function confirmRecord(page: Page) {
  await page.getByTestId("record-panel").getByRole("button", { name: "内容を確認", exact: true }).click();
  await expect(page.getByTestId("record-confirm")).toBeVisible();
  await page.getByTestId("record-confirm").getByRole("button", { name: "この内容で記録", exact: true }).click();
  await expect(page.getByTestId("record-result")).toBeVisible();
}

test("extra performance leaves a pending occurrence alone; a past rule's occurrence is selected explicitly and keeps its Activity links", async ({ page }) => {
  await login(page);
  const day = dayAt(0), later = dayAt(20), name = `${tag} 予定と追加`;
  const created = await seedChore(page, name, { routine: { title: `${name} 旧規則`, domains: ["household"], rule: { kind: "after_completion", timezone: zone, anchor_on: day, interval_days: 3 } } });
  const view = await chore(page, created.chore_id, day);
  const made = await command<{ task_id: string }>(page, "routine.materialize_next", { routine_id: created.routine_id, as_of: day, expected_revisions: view.current_routine!.refs });
  const activity = await command<{ activity_id: string; refs: Ref[] }>(page, "activity.create", { title: `${tag} 前からある時間`, time: { kind: "duration", local_date: day, duration_minutes: 12 }, domains: ["work"] });
  const pendingTask = await read<TaskDetailDto>(page, `/api/lp2/tasks?id=${made.task_id}`);
  await command(page, "task.set_activities", { task_id: made.task_id, activities: activity.refs, expected_revisions: [...pendingTask.refs, ...activity.refs] });
  await openRecord(page, created.chore_id, day);
  await page.getByRole("radio", { name: "追加の実施として記録する（繰返しの次の回は変わりません）", exact: true }).check();
  await confirmRecord(page);
  expect((await read<TaskDetailDto>(page, `/api/lp2/tasks?id=${made.task_id}`)).task.state).toBe("todo");
  const afterExtra = await chore(page, created.chore_id, day);
  expect(afterExtra.current_routine!.pending_task!.id).toBe(made.task_id);
  expect(afterExtra.last_performed!.task_id).not.toBe(made.task_id);
  await command(page, "routine.pause", { routine_id: created.routine_id, paused_on: day, expected_revisions: afterExtra.current_routine!.refs });
  const paused = await chore(page, created.chore_id, later);
  await command(page, "household.chore.correct", { chore_id: created.chore_id, name, note: "", location: null, products: [], scheduling: { mode: "replace", routine: { title: `${name} 新規則`, domains: ["household"], rule: { kind: "after_completion", timezone: zone, anchor_on: later, interval_days: 7 } } }, expected_revisions: paused.action_refs.correct });
  await page.goto(`/records/household-chore/${created.chore_id}?${period(later)}`);
  const row = page.getByTestId("history-row").filter({ has: page.getByRole("link", { name: `${name} 旧規則`, exact: true }) });
  await row.getByRole("button", { name: /この回を記録する/ }).click();
  await expect(page.getByRole("radio", { name: "選んだ過去の予定回を完了にする", exact: true })).toBeChecked();
  await page.getByTestId("record-panel").getByRole("button", { name: "内容を確認", exact: true }).click();
  await expect(page.getByTestId("record-consequences")).toContainText("すでにある活動の関連や、その時間の集計は変えません");
  await page.getByTestId("record-confirm").getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page.getByTestId("record-panel").getByRole("button", { name: "内容を確認", exact: true })).toBeFocused();
  await confirmRecord(page);
  await expect(page.getByTestId("record-result-activities").getByRole("link", { name: "活動を開く", exact: true })).toHaveAttribute("href", new RegExp(`/records/activity/${activity.activity_id}`));
  await expect(page.getByTestId("record-result-next")).toContainText("次の候補");
  await expect(page.getByTestId("record-result-next")).not.toContainText("休止中");
  const saved = await read<TaskDetailDto>(page, `/api/lp2/tasks?id=${made.task_id}`);
  expect(saved.task).toMatchObject({ state: "completed", completed_on: later, routine_id: created.routine_id });
  expect(saved.activities.map(link => link.id)).toEqual([activity.activity_id]);
  const final = await chore(page, created.chore_id, later);
  expect(final.current_routine!.routine.title).toBe(`${name} 新規則`);
  expect(final.current_routine!.pending_task).toBeNull();
  expect(final.current_routine!.next_candidate).toBe(later);
});

test("a Product after page one and an existing Activity are linked by name without another stock or money fact", async ({ page }) => {
  test.setTimeout(180000);
  await login(page);
  const day = dayAt(40), prefix = `${tag} 消耗品`;
  const purchase = await command<{ purchase_id: string }>(page, "purchase.create", { title: prefix, purchased_on: day, lines: Array.from({ length: 33 }, (_, n) => ({ name: `${prefix}${String(n).padStart(2, "0")}`, unit: "本", product_kind: "material", quantity: 2, amount: 10, domains: ["household"] })) });
  const products = await read<{ items: { id: string; name: string }[] }>(page, `/api/lp2/products?kind=material&q=${encodeURIComponent(prefix)}&limit=100`);
  const selected = products.items.at(-1)!;
  const purchaseBefore = await read<object>(page, `/api/lp2/purchases?id=${purchase.purchase_id}`);
  const activity = await command<{ activity_id: string }>(page, "activity.create", { title: `${tag} 共通の掃除`, time: { kind: "duration", local_date: day, duration_minutes: 25 }, domains: ["work"] });
  const before = await read<{ activity: { revision: number; title: string; time: unknown; domains: string[] } }>(page, `/api/lp2/activities?id=${activity.activity_id}`);
  const timeBefore = await read<{ totals: { recorded_count: number; duration_only_minutes: number } }>(page, `/api/lp2/time-summary?${period(day)}`);
  const created = await seedChore(page, `${tag} 消耗品と時間`);
  await openRecord(page, created.chore_id, day);
  const record = page.getByTestId("record-panel");
  await record.getByRole("radio", { name: "記録済みの活動を結び付ける", exact: true }).check();
  const activities = page.getByTestId("record-existing-picker");
  await activities.getByRole("button", { name: /までの7日間の活動から選ぶ/ }).click();
  await activities.getByRole("radio", { name: new RegExp(`${tag} 共通の掃除`) }).check();
  const picker = page.getByTestId("record-products-picker");
  await picker.getByRole("button", { name: "品目から選ぶ", exact: true }).click();
  await picker.getByLabel("品目を名前で探す", { exact: true }).fill(prefix);
  await picker.getByRole("button", { name: "この条件で探す", exact: true }).click();
  await expect(page.getByTestId("record-products-count")).toContainText("全33件のうち30件");
  await picker.getByRole("button", { name: "品目の続きを読み込む", exact: true }).click();
  await expect(page.getByTestId("record-products-count")).toContainText("全33件をすべて");
  await picker.getByRole("checkbox", { name: new RegExp(selected.name) }).check();
  await confirmRecord(page);
  const savedHistory = await history(page, created.chore_id);
  expect(savedHistory.items).toHaveLength(1);
  expect(savedHistory.items[0].products.map(product => product.id)).toEqual([selected.id]);
  expect(savedHistory.items[0].activities.map(entry => entry.id)).toEqual([activity.activity_id]);
  expect(await read(page, `/api/lp2/purchases?id=${purchase.purchase_id}`)).toEqual(purchaseBefore);
  const after = await read<typeof before>(page, `/api/lp2/activities?id=${activity.activity_id}`);
  expect(after.activity).toMatchObject({ title: before.activity.title, time: before.activity.time, revision: before.activity.revision + 1, domains: ["household", "work"] });
  expect((await read<typeof timeBefore>(page, `/api/lp2/time-summary?${period(day)}`)).totals).toMatchObject(timeBefore.totals);
});

test("a lost Household record response retries the identical operation through an expired login", async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const day = dayAt(70), created = await seedChore(page, `${tag} 応答不明`);
  await openRecord(page, created.chore_id, day);
  await page.getByTestId("record-panel").getByRole("button", { name: "内容を確認", exact: true }).click();
  const bodies: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") bodies.push(request.postData() ?? ""); });
  await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await page.getByTestId("record-confirm").getByRole("button", { name: "この内容で記録", exact: true }).click();
  const retry = page.getByTestId("record-confirm").getByRole("button", { name: "同じ操作で再試行", exact: true });
  await expect(retry).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で記録", exact: true })).toBeDisabled();
  await page.context().clearCookies();
  await retry.click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await page.getByLabel("パスワード", { exact: true }).fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  await retry.click();
  await expect(page.getByTestId("record-result")).toBeVisible();
  expect(bodies).toHaveLength(3);
  expect(new Set(bodies).size).toBe(1);
  expect((await history(page, created.chore_id)).total_count).toBe(1);
});

test("list and location continuation, filters and detail back links retain the chosen view and an open draft", async ({ page }) => {
  test.setTimeout(240000);
  await login(page);
  const day = dayAt(100), prefix = `${tag} 続き`;
  const ids: string[] = [];
  for (let n = 0; n < 101; n++) ids.push((await seedChore(page, `${prefix}${String(n).padStart(3, "0")}`, { location: `${prefix}場所${String(n).padStart(3, "0")}` })).chore_id);
  await page.goto(`/domains/chores?${period(day)}&hq=${encodeURIComponent(prefix)}`);
  await expect(page.getByTestId("chore-count")).toContainText("全101件のうち30件");
  for (const count of [60, 90, 101]) {
    await page.getByRole("button", { name: "家事の続きを読み込む", exact: true }).click();
    await expect(page.getByTestId("chore-list").getByTestId("chore-row")).toHaveCount(count);
  }
  await page.getByRole("button", { name: "家事を登録", exact: true }).click();
  await page.getByTestId("chore-create").getByLabel("家事の名前", { exact: true }).fill(`${tag} 書きかけ`);
  const locations = page.getByTestId("household-locations");
  await locations.locator("summary").click();
  await locations.getByLabel("場所を文字で探す", { exact: true }).fill(prefix);
  await locations.getByRole("button", { name: "場所を探す", exact: true }).click();
  await expect(page.getByTestId("location-count")).toContainText("全101か所のうち50か所");
  await locations.getByRole("button", { name: "場所の続きを読み込む", exact: true }).click();
  await expect(page.getByTestId("location-count")).toContainText("全101か所のうち100か所");
  await locations.getByRole("button", { name: "場所の続きを読み込む", exact: true }).click();
  await expect(page.getByTestId("location-count")).toContainText("全101か所をすべて");
  await locations.getByRole("link", { name: `${prefix}場所100（1件）`, exact: true }).click();
  await expect(page.getByTestId("chore-create").getByLabel("家事の名前", { exact: true })).toHaveValue(`${tag} 書きかけ`);
  await expect(page.getByTestId("chore-list").getByTestId("chore-row")).toHaveCount(1);
  await page.getByTestId("chore-create").getByLabel("家事の名前", { exact: true }).clear();
  await page.getByTestId("household-create").getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByTestId("chore-list").getByRole("link", { name: `${prefix}100`, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(`${prefix}100`);
  expect(new URL(page.url()).searchParams.get("to")).toBe(day);
  await page.locator("main a.lp2-back").click();
  await expect(page).toHaveURL(url => url.pathname === "/domains/chores" && url.searchParams.get("hloc") === `${prefix}場所100` && url.searchParams.get("hq") === prefix && url.searchParams.get("to") === day);
  await expect(page.getByTestId("chore-count")).toContainText("全1件をすべて");
  expect(ids).toHaveLength(101);
});

test("actual Household consumption survives Task reopening and its explicit cancellation restores stock without money or time", async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const day = dayAt(140), name = `${tag} 実消費`, productName = `${name} 洗剤`;
  const product = await command<{ product_id: string }>(page, "product.create", { name: productName, unit: "ml", product_kind: "material", domains: ["household"] });
  const impact = await read<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${product.product_id}&value_kind=exact&quantity=10`);
  await command(page, "inventory.observation.record_current", { product_id: product.product_id, value: { kind: "exact", quantity: 10 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const inventory = () => read<{ product: { ref: Ref }; projection: { current: { status: string; quantity: string | null } } }>(page, `/api/lp2/inventory?id=${product.product_id}`);
  const initial = await inventory();
  expect(initial.projection.current).toMatchObject({ status: "exact", quantity: "10" });
  const created = await seedChore(page, name, { products: [initial.product.ref], expected_revisions: [initial.product.ref] });
  const consumption = () => read<HouseholdConsumptionPage>(page, `/api/lp2/household-consumptions?chore_id=${created.chore_id}&status=all&limit=30`);
  const money = () => read<{ items: unknown[] }>(page, `/api/lp2/search?type=transaction&from=${day}&to=${day}&undated=false&limit=100`);
  const time = () => read<{ totals: object }>(page, `/api/lp2/time-summary?${period(day)}`);
  const moneyBefore = await money(), timeBefore = await time();

  await openRecord(page, created.chore_id, day);
  const record = page.getByTestId("record-panel");
  await record.getByRole("button", { name: "この家事の既定の消耗品を加える（1件）", exact: true }).click();
  const usage = record.getByRole("group", { name: `${productName}の実消費（任意）`, exact: true });
  await usage.getByRole("checkbox", { name: "実際に使ったことを在庫へ記録する", exact: true }).check();
  await usage.getByLabel("使った量（ml、量不明なら空欄）", { exact: true }).fill("2");
  await usage.getByLabel("残量確認との前後関係", { exact: true }).selectOption("after_latest");
  await confirmRecord(page);
  expect((await inventory()).projection.current).toMatchObject({ status: "exact", quantity: "8" });
  const recorded = await consumption();
  expect(recorded.items).toHaveLength(1);
  const used = recorded.items[0];
  expect(used).toMatchObject({ status: "active", product_id: product.product_id, quantity: "2", activity_id: null, position: { kind: "after_observation" }, sources: { task: { state: "completed" } } });
  const completed = await read<TaskDetailDto>(page, `/api/lp2/tasks?id=${used.task_id}`);
  await command(page, "task.reopen", { task_id: used.task_id, expected_revisions: completed.refs });
  expect((await inventory()).projection.current.quantity).toBe("8");
  expect((await consumption()).items[0]).toMatchObject({ status: "active", sources: { task: { state: "todo" } } });

  await page.goto(`/records/household-chore/${created.chore_id}?${period(day)}`);
  const actual = page.getByRole("region", { name: "家事の実消費", exact: true });
  const row = actual.getByRole("listitem").filter({ hasText: productName });
  await expect(row).toContainText("未完了に戻っています");
  await row.getByRole("button", { name: "この消費の取消を確認", exact: true }).click();
  await expect(row).toContainText("現在量：8 → 10");
  expect((await inventory()).projection.current.quantity).toBe("8");
  await row.getByRole("button", { name: "確認した消費を取り消す", exact: true }).click();
  await expect(row).toContainText("消費を取消済み");
  expect((await inventory()).projection.current).toMatchObject({ status: "exact", quantity: "10" });
  expect((await consumption()).items[0]).toMatchObject({ id: used.id, status: "cancelled", sources: { task: { state: "todo" } } });
  expect((await read<TaskDetailDto>(page, `/api/lp2/tasks?id=${used.task_id}`)).task.state).toBe("todo");
  expect(await money()).toEqual(moneyBefore);
  expect((await time()).totals).toEqual(timeBefore.totals);
});
