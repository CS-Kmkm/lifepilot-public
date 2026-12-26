import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin, formLogin } from "./login";
import { measure, type Counts } from "./burden";
import { onUnusedToday } from "./own-data";

// #212: one entry point 「＋」 (記録を追加) and re-recording from recent records. Real Commands and reads against a
// synthetic LP2 database. The scene of UX-04 「最近の記録からの再記録」 is measured here with the rules of
// docs/refactoring/operation-baseline-20261113.md (measure() of burden.ts), not added to the baseline spec.
// The recent list shows the six newest records of the last 30 days, so each test puts the browser on an unused day of its
// own (own-data.ts): records of other tests, specs or earlier runs are never among them.
const zone = "Asia/Tokyo";
const widths = [{ width: 1440, height: 900 }, { width: 360, height: 800 }] as const;
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const tag = crypto.randomUUID().slice(0, 8);
let ownDay = "";
/** The day the browser is on in this test. */
const today = () => ownDay;
/** Signs in and moves the browser to an unused day; call it before the first page load. */
async function signIn(page: Page) { await apiLogin(page, origin()); ownDay = await onUnusedToday(page); }
type Activity = { id: string; title: string | null; time: { kind: string; local_date?: string; duration_minutes?: number }; domains: string[]; status: string };

async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
const period = (day: string) => new URLSearchParams({ from: day, to: day, tz: zone }).toString();
/** Today's active Activities with this title, read from the timeline. */
async function activitiesTitled(page: Page, title: string): Promise<Activity[]> {
  const view = await read<{ items: (Activity & { type: string })[] }>(page, `/api/lp2/timeline?${period(today())}&types=activity&limit=100`);
  return view.items.filter(item => item.title === title);
}
async function timeTotals(page: Page) {
  const summary = await read<{ totals: { recorded_count: number; duration_only_minutes: number } }>(page, `/api/lp2/time-summary?${period(today())}`);
  return summary.totals;
}
async function report(name: string, value: object) {
  const body = JSON.stringify({ name, ...value });
  console.log(`LP2-PLUS ${body}`);
  await test.info().attach(name, { body, contentType: "application/json" });
}
/** The 「＋」 of the width: the top bar's 「＋ 記録」 from 960px, the bottom bar's 「＋」 below. */
const plus = (page: Page) => page.getByRole("button", { name: "記録を追加" }).filter({ visible: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "記録を追加" });
const recentItem = (page: Page, title: string) => dialog(page).getByTestId("quick-recent").getByRole("button", { name: new RegExp(`^${title}`) });
const savedNotice = (page: Page, title: string) => page.getByTestId("lp2-saved").getByRole("link", { name: `「${title}」を開く`, exact: true });
/** Moves focus with Tab only until target has it. */
async function tabTo(page: Page, target: Locator, shift = false) {
  for (let presses = 0; presses < 120; presses++) {
    await page.keyboard.press(shift ? "Shift+Tab" : "Tab");
    if (await target.evaluate(element => element === document.activeElement)) return;
  }
  throw new Error("not reachable with Tab");
}
const inDialog = (page: Page) => page.evaluate(() => !!document.activeElement?.closest("dialog[open]"));

test("empty recent list keeps manual entry reachable at 320px with enlarged text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await signIn(page);
  await page.goto("/home");
  await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
  await plus(page).click();
  const sheet = dialog(page);
  await expect(sheet.getByTestId("quick-recent-empty")).toBeVisible();
  const entry = sheet.getByRole("link", { name: "活動", exact: true });
  await entry.scrollIntoViewIfNeeded();
  await expect(entry).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("quick-add--320--text-200.png") });
});

for (const size of widths) {
  test(`UX-04: 「＋」から最近の活動を選んで保存 (${size.width}px)`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(size);
    await signIn(page);
    const title = `ジョギング-${tag}-${size.width}`;
    // Fixture: one earlier Activity, 30 minutes only, Domain 運動, dated today.
    const earlier = await command<{ activity_id: string }>(page, "activity.create", { title, time: { kind: "duration", local_date: today(), duration_minutes: 30 }, domains: ["exercise"] });
    const before = await timeTotals(page);
    await page.goto("/home");
    await expect(page.locator("#lp2-main h1").first()).toBeVisible();
    await expect(plus(page)).toBeVisible();
    const counts: Counts = await measure(page, `plus-again-${size.width}-counts.json`, ["activity.create"], async () => {
      await plus(page).click();
      await recentItem(page, title).click();
      await dialog(page).getByRole("button", { name: "保存", exact: true }).click();
      await expect(savedNotice(page, title)).toBeVisible();
    });
    await report(`scene-plus-again-${size.width}`, { scene: "plus-again", width: size.width, input_fields: counts.input_fields, choice_fields: counts.choice_fields, confirmations: counts.confirmations,
      page_transitions: counts.page_transitions, activations: counts.activations.length, activation_texts: counts.activations, elapsed_ms: counts.elapsed_ms });
    expect(counts.input_fields + counts.choice_fields).toBeLessThanOrEqual(1);
    expect(counts.confirmations).toBe(1);
    expect(counts.page_transitions).toBe(0);
    // Completion: a new Activity with another id, the same content on today; the earlier one unchanged. The list closed.
    await expect(dialog(page)).toHaveCount(0);
    const records = await activitiesTitled(page, title);
    expect(records).toHaveLength(2);
    const created = records.find(item => item.id !== earlier.activity_id)!;
    expect(created).toMatchObject({ status: "active", time: { kind: "duration", local_date: today(), duration_minutes: 30 }, domains: ["exercise"] });
    const original = await read<{ activity: Activity & { revision: number } }>(page, `/api/lp2/activities?id=${earlier.activity_id}`);
    expect(original.activity).toMatchObject({ status: "active", revision: 1, time: { duration_minutes: 30 } });
    // Counted once in the time summary.
    const after = await timeTotals(page);
    expect(after.recorded_count - before.recorded_count).toBe(1);
    expect(after.duration_only_minutes - before.duration_only_minutes).toBe(30);
    await expect(savedNotice(page, title)).toHaveAttribute("href", new RegExp(`/records/activity/${created.id}\\?`));
  });
}

for (const size of widths) {
  test(`keyboard only: open, close, select and save; focus stays in the list and returns to 「＋」 (${size.width}px)`, async ({ page }) => {
    await page.setViewportSize(size);
    await signIn(page);
    const title = `読書-${tag}-${size.width}`;
    await command(page, "activity.create", { title, time: { kind: "interval", start: `${today()}T06:00:00+09:00`, end: `${today()}T06:45:00+09:00`, timezone: zone }, domains: ["learning"] });
    await page.goto("/home");
    await expect(page.locator("#lp2-main h1").first()).toBeVisible();
    const button = plus(page);
    await tabTo(page, button);
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator("[aria-label=記録を追加]:visible")).toHaveAttribute("aria-expanded", "true");
    expect(await inDialog(page)).toBe(true);
    // Esc closes and gives the focus back to 「＋」.
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(button).toBeFocused();
    // Space opens it again; Tab and Shift+Tab never leave it.
    await page.keyboard.press("Space");
    await expect(dialog(page)).toBeVisible();
    await expect(recentItem(page, title)).toBeVisible();
    for (let presses = 0; presses < 12; presses++) { await page.keyboard.press("Tab"); expect(await page.evaluate(() => document.activeElement === document.body || Boolean(document.activeElement?.closest("dialog[open]")))).toBe(true); }

    // Select with the keyboard: the record opens in place with today's date and the same times, and Enter on 保存 saves it.
    await tabTo(page, recentItem(page, title));
    await page.keyboard.press("Enter");
    await expect(recentItem(page, title)).toHaveAttribute("aria-expanded", "true");
    const panel = dialog(page).getByTestId("again-panel");
    await expect(panel).toContainText("06:00〜06:45（Asia/Tokyo、前回と同じ時刻）");
    await page.screenshot({ path: test.info().outputPath(`quick-add--${size.width}.png`) });
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    await tabTo(page, panel.getByRole("button", { name: "保存", exact: true }));
    await page.keyboard.press("Enter");
    await expect(savedNotice(page, title)).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(button).toBeFocused();
    const records = await activitiesTitled(page, title);
    expect(records).toHaveLength(2);
    expect(records.map(item => item.time)).toEqual([
      expect.objectContaining({ kind: "interval", start: `${today()}T06:00:00+09:00`, end: `${today()}T06:45:00+09:00` }),
      expect.objectContaining({ kind: "interval", start: `${today()}T06:00:00+09:00`, end: `${today()}T06:45:00+09:00` }),
    ]);
    // The explicit close button also restores focus.
    await button.click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole("button", { name: "閉じる" }).click();
    await expect(dialog(page)).toHaveCount(0);
  });
}

test("360px: 「＋」 is in the bottom bar; the open list sits above it and scrolls inside", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page);
  await page.goto("/home");
  await expect(page.locator("#lp2-main h1").first()).toBeVisible();
  const bar = page.getByRole("navigation", { name: "主な移動先" });
  await expect(bar.getByRole("link")).toHaveText(["ホーム", "記録", "予定"]);
  const add = bar.getByRole("button", { name: "記録を追加" });
  await expect(add).toBeVisible();
  // The order of the bar: ホーム・記録・＋・予定・メニュー.
  const order = await bar.evaluate(nav => [...nav.querySelectorAll("a, button")].map(item => item.getAttribute("aria-label") ?? item.textContent?.trim()));
  expect(order).toEqual(["ホーム", "記録", "記録を追加", "予定", "メニュー"]);
  await expect(page.locator(".lp2-topbar").getByRole("button", { name: "記録を追加" })).toBeHidden();
  await add.click();
  const sheet = dialog(page);
  await expect(sheet.getByRole("heading", { name: "最近の記録" })).toBeVisible();
  const box = await sheet.boundingBox(), barBox = await page.locator(".lp2-tabbar").boundingBox();
  expect(box && barBox && box.y + box.height <= barBox.y).toBe(true);
  // The final entry remains reachable within the sheet above the bar.
  const last = sheet.getByRole("link", { name: "メモ・日記" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  const lastBox = await last.boundingBox();
  expect(lastBox && barBox && lastBox.y + lastBox.height <= barBox.y).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(add).toBeFocused();
});

test("opening 「＋」 over a form with input keeps the input; leaving through its links asks first", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const asked: string[] = [];
  page.on("dialog", prompt => { asked.push(prompt.message()); void prompt.dismiss(); });
  await page.goto("/records/new");
  const field = page.getByLabel("内容", { exact: true });
  await field.fill(`入力中-${tag}`);
  await plus(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveURL(url => new URL(url).pathname === "/records/new");
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue(`入力中-${tag}`);
  expect(asked).toEqual([]);
  // 購入 is another screen: the existing leave confirmation asks, and staying keeps the input.
  await plus(page).click();
  await dialog(page).getByRole("link", { name: "購入", exact: true }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain("入力中の内容はまだ保存されていません");
  await expect(page).toHaveURL(url => new URL(url).pathname === "/records/new");
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue(`入力中-${tag}`);
});

test("re-recording a two-line purchase: no product, unit or Domain typed; a new purchase counted once in money and stock", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const day = today(), title = `ドラッグストア-${tag}`;
  const lines = [
    { name: `石けん-${tag}`, unit: "個", product_kind: "material", quantity: 2, amount: 300, domains: ["household"], stock_effect: "receive" },
    { name: `スポンジ-${tag}`, unit: "枚", product_kind: "material", quantity: 1, amount: 200, domains: ["household"], stock_effect: "receive" },
  ];
  const earlier = await command<{ purchase_id: string }>(page, "purchase.create", { title, purchased_on: day, paid_total: 550, lines });
  type Facts = { purchase: { id: string; title: string; purchased_on: string | null; status: string }; lines: { product_id: string; status: string; quantity: number | null; amount: number; name: string; unit: string; domains: string[]; stock_effect: string }[] };
  const before = await read<Facts>(page, `/api/lp2/purchases?id=${earlier.purchase_id}`);
  const products = before.lines.map(line => line.product_id);
  type Resources = { purchases: { items: { id: string; title: string }[] }; money: { dated: { totals: { all_domains_total: number } } } };
  const resources = () => read<Resources>(page, `/api/lp2/resources?${period(day)}&limit=100`);
  // Read per product: the period's list holds only the first 100 of the whole inventory.
  const recorded = () => Promise.all(products.map(async id => {
    const { projection } = await read<{ projection: { recorded: { known_delta: string; count: number } } }>(page, `/api/lp2/inventory?id=${id}`);
    return [Number(projection.recorded.known_delta), projection.recorded.count];
  }));
  const first = await resources(), stockBefore = await recorded();
  await page.goto(`/records/purchase/${earlier.purchase_id}?${period(day)}`);
  await expect(page.getByRole("heading", { name: title }).first()).toBeVisible();
  const counts = await measure(page, "purchase-again-counts.json", ["purchase.create"], async () => {
    await page.getByRole("link", { name: "同じ内容で記録", exact: true }).click();
    await expect(page.getByTestId("again-note")).toBeVisible();
    await page.getByRole("button", { name: "購入を保存", exact: true }).click();
    await expect(savedNotice(page, title)).toBeVisible();
  });
  await report("scene-purchase-again-1440", { scene: "purchase-again", width: 1440, input_fields: counts.input_fields, choice_fields: counts.choice_fields, confirmations: counts.confirmations,
    page_transitions: counts.page_transitions, activations: counts.activations.length, activation_texts: counts.activations, elapsed_ms: counts.elapsed_ms });
  // No item, unit or Domain typed or chosen (nor anything else): the earlier lines were taken over.
  expect(counts.input_fields).toBe(0);
  expect(counts.choice_fields).toBe(0);
  expect(counts.confirmations).toBe(1);
  // Saved: back on the earlier purchase (the screen it was opened from), which is unchanged.
  await expect(page).toHaveURL(url => new URL(url).pathname === `/records/purchase/${earlier.purchase_id}`);
  const unchanged = await read<Facts>(page, `/api/lp2/purchases?id=${earlier.purchase_id}`);
  expect({ purchase: unchanged.purchase, lines: unchanged.lines }).toEqual({ purchase: before.purchase, lines: before.lines });
  const second = await resources();
  const created = second.purchases.items.filter(item => item.title === title && item.id !== earlier.purchase_id);
  expect(created).toHaveLength(1);
  const facts = await read<Facts>(page, `/api/lp2/purchases?id=${created[0].id}`);
  expect(facts.purchase).toMatchObject({ title, purchased_on: day, status: "active" });
  const activeLineValues = (view: Facts) => view.lines.filter(line => line.status === "active")
    .sort((a, b) => a.product_id.localeCompare(b.product_id))
    .map(line => [line.product_id, line.name, line.unit, line.quantity, line.amount, line.domains, line.stock_effect]);
  expect(activeLineValues(facts)).toEqual(activeLineValues(before));
  // The paid total and each stock movement count exactly once.
  expect(second.money.dated.totals.all_domains_total - first.money.dated.totals.all_domains_total).toBe(550);
  expect(await recorded()).toEqual(stockBefore.map(([delta, count], index) => [delta + before.lines[index].quantity!, count + 1]));
});

test("a work session recorded again from its detail keeps its project, not its result note, as a new session", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page);
  const project = await command<{ context_id: string }>(page, "context.create", { name: `案件-${tag}`, context_kind: "project", note: "", domains: ["work"] });
  const contexts = await read<{ context: { revision: number } }>(page, `/api/lp2/contexts?id=${project.context_id}`);
  const title = `資料づくり-${tag}`;
  const earlier = await command<{ work_id: string; activity_id: string }>(page, "work.record", { content: `${title}の内容`, result_note: "半分まで", project: { type: "context", id: project.context_id, revision: contexts.context.revision }, task: null,
    activity: { title, time: { kind: "duration", local_date: today(), duration_minutes: 90 }, domains: ["work"] } });
  await page.goto(`/records/work/${earlier.work_id}?tz=Asia%2FTokyo`);
  await page.getByRole("button", { name: "同じ内容で記録", exact: true }).click();
  const panel = page.getByTestId("again-panel");
  await expect(panel).toContainText(`案件-${tag}`);
  await panel.getByLabel("長さ（分）").fill("60");
  // Two quick presses save once.
  await panel.getByRole("button", { name: "保存", exact: true }).dblclick();
  await expect(savedNotice(page, title)).toBeVisible();
  const list = await read<{ items: { work: { id: string; content: string; result_note: string | null; project_id: string | null }; activity: { activity: { time: { duration_minutes?: number }; id: string } } }[] }>(page, `/api/lp2/work?status=active&${period(today())}&limit=100`);
  const sessions = list.items.filter(item => item.work.content === `${title}の内容`);
  expect(sessions).toHaveLength(2);
  const created = sessions.find(item => item.work.id !== earlier.work_id)!;
  expect(created.work).toMatchObject({ result_note: null, project_id: project.context_id });
  expect(created.activity.activity.id).not.toBe(earlier.activity_id);
  expect(created.activity.activity.time.duration_minutes).toBe(60);
});

test("double press in the list saves once and the memo entry opens capture", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const title = `ストレッチ-${tag}`;
  await command(page, "activity.create", { title, time: { kind: "duration", local_date: today(), duration_minutes: 15 }, domains: ["exercise"] });
  const sends: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands" && request.postDataJSON()?.kind === "activity.create") sends.push(request.postDataJSON().payload.operation_key); });
  await page.goto("/home");
  await plus(page).click();
  await recentItem(page, title).click();
  await dialog(page).getByRole("button", { name: "保存", exact: true }).dblclick();
  await expect(savedNotice(page, title)).toBeVisible();
  expect(new Set(sends).size).toBe(1);
  expect(await activitiesTitled(page, title)).toHaveLength(2);

  await plus(page).click();
  await dialog(page).getByRole("link", { name: "メモ・日記" }).click();
  await expect(page).toHaveURL(url => new URL(url).pathname === "/capture");
  await expect(dialog(page)).toHaveCount(0);
});

test("a lost save response survives repeated Escape and retries the same operation", async ({ page }) => {
  await signIn(page);
  const title = `結果確認-${tag}`;
  await command(page, "activity.create", { title, time: { kind: "duration", local_date: today(), duration_minutes: 10 }, domains: [] });
  const keys: string[] = [];
  await page.route("**/api/lp2/commands", async route => {
    const body = route.request().postDataJSON();
    if (body?.kind !== "activity.create") return route.continue();
    keys.push(body.payload.operation_key);
    if (keys.length > 1) return route.continue();
    const saved = await route.fetch();
    expect(saved.status()).toBe(200);
    await route.abort();
  });
  await page.goto("/home");
  await plus(page).click();
  await recentItem(page, title).click();
  await dialog(page).getByRole("button", { name: "保存", exact: true }).click();
  const retry = dialog(page).getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(retry).toBeVisible();

  // An expired session must expose the login while preserving the same pending operation.
  await page.route("**/api/lp2/operations?*", route => route.fulfill({ status: 401, json: {} }), { times: 1 });
  await dialog(page).getByRole("button", { name: "保存されたか確認する" }).click();
  await expect(dialog(page)).toBeHidden();
  await formLogin(page);
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(savedNotice(page, title)).toBeVisible();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(await activitiesTitled(page, title)).toHaveLength(2);
});

test("a login that expired while the recent list was read brings the list back after the login", async ({ page }) => {
  await signIn(page);
  await command(page, "activity.create", { title: `読み直し-${tag}`, time: { kind: "duration", local_date: today(), duration_minutes: 5 }, domains: [] });
  await page.goto("/home");
  await page.route("**/api/lp2/work?*", route => route.fulfill({ status: 401, json: {} }));
  await plus(page).click();
  await expect(page.getByLabel("パスワード", { exact: true })).toBeVisible();
  await expect(dialog(page)).toBeHidden();
  await page.unroute("**/api/lp2/work?*");
  await formLogin(page);
  // The list itself, not this record: same-day records without a start time have no fixed order, and only six are shown.
  await expect(dialog(page).getByTestId("quick-recent").getByRole("button").first()).toBeVisible();
});
