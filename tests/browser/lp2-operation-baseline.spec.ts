import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";
import { density, measure, visibleHintTexts, type Counts, type Density } from "./burden";
import { onlyProductsNamed, onlyQueueOf, onUnusedToday } from "./own-data";

// #210 baseline. Scenes, fixtures, completion conditions and counting rules are fixed in
// docs/refactoring/operation-baseline-20261113.md; later issues may change only the path (which controls are used).
// Real canonical Commands and reads against a synthetic LP2 database; no mocked DTOs. The screens show what they show on a
// fresh one (own-data.ts, #266): unused days, this run's queue and this run's products, whatever the server already holds.
type Ref = { id: string; type: string; revision: number };
const zone = "Asia/Tokyo";
const widths = [{ width: 1440, height: 900 }, { width: 360, height: 800 }] as const;
const origin = () => new URL(test.info().project.use.baseURL!).origin;

async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }

/** One result line in the log and one JSON file in the test output, besides the attachment measure() makes. */
async function report(name: string, value: object) {
  const body = JSON.stringify({ name, ...value });
  console.log(`LP2-BASELINE ${body}`);
  await test.info().attach(name, { body, contentType: "application/json" });
}

/** How many digits the month and the day of a fixture day have. Dates are shown unpadded (2153年9月4日), so the length of
 * a screen's text depends on them: a density fixture day keeps the digit lengths of the recorded baseline run. */
type Digits = { month: 1 | 2; day: 1 | 2 };
/**
 * A far-future day with no record of any kind on it, so this run's fixture is alone in its period. The server reads dates
 * only up to 2199-12-31: the year is base to base+7 (every base is at most 2180). Months and days are drawn at random,
 * within the given digit lengths when given; days stop at 28 so every month has them.
 */
async function freeDay(page: Page, base: number, digits?: Digits): Promise<string> {
  const draw = (low: number, high: number) => low + Math.floor(Math.random() * (high - low + 1));
  for (let attempt = 0; attempt < 40; attempt++) {
    const month = digits ? (digits.month === 1 ? draw(1, 9) : draw(10, 12)) : draw(1, 12);
    const date = digits ? (digits.day === 1 ? draw(1, 9) : draw(10, 28)) : draw(1, 28);
    const day = `${draw(base, base + 7)}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
    const timeline = await read<{ items: unknown[] }>(page, `/api/lp2/timeline?from=${day}&to=${day}&tz=Asia%2FTokyo&status=all&limit=1`);
    const purchases = await read<{ items: unknown[] }>(page, `/api/lp2/search?type=purchase&from=${day}&to=${day}&undated=false&limit=1`);
    if (!timeline.items.length && !purchases.items.length) return day;
  }
  throw new Error("no unused synthetic day");
}
const at = (day: string, time: string) => `${day}T${time}:00+09:00`;

/** Waits until the screen's own data is shown: the given elements are visible and nothing in main is still loading, computing or failed. */
async function settled(page: Page, ready: Locator[]) {
  for (const locator of ready) await expect(locator).toBeVisible();
  const main = page.locator("main");
  // Every progress text of these screens ends in "…" after います or 中 (読み込んでいます…, 計算しています…, 読み込み中…, 読込中…).
  await expect(main.getByText(/(います|中)…/)).toHaveCount(0);
  await expect(main.locator("[role=alert]")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function measureScreen(page: Page, screen: string, url: string, ready: (page: Page) => Locator[]) {
  for (const size of widths) {
    await page.setViewportSize(size);
    await page.goto(url);
    await settled(page, ready(page));
    const value: Density = await density(page);
    // hint_texts (#230 B03) lists the hints counted in visible_hints; it is evidence, not a measured value.
    await report(`density-${screen}-${size.width}`, { screen, url, width: size.width, height: size.height, ...value, hint_texts: await visibleHintTexts(page) });
  }
}

test("density of the five screens at 1440px and 360px", async ({ page }) => {
  test.setTimeout(240_000);
  await apiLogin(page, origin());
  const tag = crypto.randomUUID().slice(0, 8);
  // 活動の記録 and 購入の記録 are measured first, with no product yet, from their bare URLs.
  await onlyProductsNamed(page, tag);
  await measureScreen(page, "activity-new", "/records/new", p => [p.getByLabel("内容", { exact: true }), p.getByRole("button", { name: "記録を保存", exact: true })]);
  await measureScreen(page, "purchase-new", "/records/purchase/new", p => [p.getByTestId("catalog-note"), p.getByRole("button", { name: "購入を保存", exact: true })]);
  // Home: one day with two reserved plans with times and one recorded activity with its minutes, all user-confirmed.
  const homeDay = await freeDay(page, 2150, { month: 1, day: 1 });
  await command(page, "schedule.create", { title: `朝の打合せ-${tag}`, time: { kind: "interval", start: at(homeDay, "09:00"), end: at(homeDay, "10:00"), timezone: zone }, domains: ["work"] });
  await command(page, "schedule.create", { title: `夕方の散歩-${tag}`, time: { kind: "interval", start: at(homeDay, "17:00"), end: at(homeDay, "17:30"), timezone: zone }, domains: ["exercise"] });
  await command(page, "activity.create", { title: `読書-${tag}`, time: { kind: "duration", local_date: homeDay, duration_minutes: 30 }, domains: ["learning"] });
  // #230 B02 (from #213) removed one day's 予定と記録・お金 cards from Home and shows 確かめたいこと only when it has an item,
  // so the loaded state is read from what replaced them: both plans in 「この日にやること」, the activity in the time
  // figure's note, and the spending figure (docs/refactoring/operation-baseline-20261113.md, 「#230 B02 の後の値」).
  await measureScreen(page, "home", `/home?from=${homeDay}&to=${homeDay}&tz=Asia%2FTokyo`, p => [
    p.getByTestId("home-today").getByRole("link", { name: `朝の打合せ-${tag}`, exact: true }),
    p.getByTestId("home-today").getByRole("link", { name: `夕方の散歩-${tag}`, exact: true }),
    p.getByText("時間だけの記録 30分は別に数えます", { exact: true }), p.getByTestId("home-glance-money"),
  ]);
  // 時間 (added by #230 B03, a #215 target screen; it keeps the five-screen test title for run continuity): the same day as
  // Home, so its plans give the plan figures and its activity the duration-only figure.
  await measureScreen(page, "time", `/manage/time?from=${homeDay}&to=${homeDay}&tz=Asia%2FTokyo`, p => [
    p.getByTestId("actual-duration").getByText("30分", { exact: true }), p.getByTestId("plan-interval").getByText("1時間30分", { exact: true }),
  ]);
  // 食事: one day with one meal plan of known products and quantities (the known-meal fixture of lp2-operation-burden).
  const foodDay = await freeDay(page, 2160, { month: 1, day: 2 });
  const product = async (name: string, kind: "material" | "prepared") => (await command<{ product_id: string }>(page, "product.create", { name: `${name}-${tag}`, unit: "個", product_kind: kind, domains: ["food"] })).product_id;
  const rice = await product("米", "material"), meal = await product("食事", "prepared");
  const position = { kind: "before_first" };
  const plan = { kind: "plan", title: `予定どおり-${tag}`, occurred_on: foodDay, ingredients: [{ product_id: rice, quantity: 2, position }], outputs: [{ product_id: meal, quantity: 3, position }] };
  const preview = await page.request.post("/api/lp2/food-preview", { headers: { origin: origin() }, data: plan }); expect(preview.status()).toBe(200);
  await command(page, "food.record", { ...plan, expected_revisions: (await preview.json()).refs });
  await measureScreen(page, "food", `/domains/food?from=${foodDay}&to=${foodDay}&tz=Asia%2FTokyo`, p => [p.getByRole("button", { name: `「予定どおり-${tag}」の調理を記録`, exact: true }),
    // The shopping proposal is computed by its own read; its line for the plan's ingredient shows it has finished.
    p.getByRole("region", { name: "買い足しの候補" }).getByText(`米-${tag}`, { exact: true })]);
  // 確認待ち: two received short-text purchase memos waiting for review, each with a known date, quantity and amount.
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `メモ-${tag}`, method: "manual", authorized: true, auto_apply: false, external_send: false });
  await onlyQueueOf(page, connection.id);
  for (const [name, amount] of [["牛乳", 200], ["卵", 300]] as const) {
    const title = `${name}-${tag}`;
    const received = await command<{ state: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: null, source_revision: null, raw_text: `${title} ${amount}円 1個`, observed_on: foodDay,
      candidate: { kind: "purchase", content: { title, purchased_on: foodDay, lines: [{ name: title, unit: "個", product_kind: "material", quantity: 1, amount, domains: [], stock_effect: "none" }] } } });
    expect(received.state).toBe("needs_review");
  }
  await measureScreen(page, "review", "/records/review", p => [
    p.getByRole("region", { name: "確認待ちの記録" }).getByRole("heading", { name: `牛乳-${tag}`, exact: true }),
    p.getByRole("region", { name: "確認待ちの記録" }).getByRole("heading", { name: `卵-${tag}`, exact: true }),
  ]);
});

/** Runs one scene from its start screen, reports measure()'s counts with the scene and width, and returns them. */
/**
 * LP2_BASELINE_RULE=literal (opt-in, #211): S1, S2, S3 and S6 count the old on-screen confirmation too, following the
 * saved notice's link to the record's heading (h1) inside the counted scene. The default counts up to the notice.
 */
const literal = process.env.LP2_BASELINE_RULE === "literal";
async function scene(page: Page, id: string, width: number, kinds: string[], action: () => Promise<void>): Promise<Counts> {
  const counts = await measure(page, `${id}-${width}-counts.json`, kinds, action);
  await report(`scene-${id}-${width}`, { scene: id, width, ...(literal ? { rule: "literal" } : {}), input_fields: counts.input_fields, choice_fields: counts.choice_fields, confirmations: counts.confirmations, page_transitions: counts.page_transitions, activations: counts.activations.length, activation_texts: counts.activations, elapsed_ms: counts.elapsed_ms });
  return counts;
}

for (const size of widths) {
  const width = size.width;
  test.describe(`scenes at ${width}px (pointer)`, () => {
    test.beforeEach(async ({ page }) => { test.setTimeout(120_000); await page.setViewportSize(size); await apiLogin(page, origin()); });
    /** Ids of Activities the page created, in order, from its own activity.create answers. */
    const created = (page: Page) => {
      const ids: string[] = [];
      page.on("response", response => { if (response.request().method() === "POST" && new URL(response.url()).pathname === "/api/lp2/commands" && response.request().postDataJSON()?.kind === "activity.create" && response.status() === 200) void response.json().then((body: { activity_id: string }) => ids.push(body.activity_id)); });
      return ids;
    };
    /**
     * #211: a save returns to the screen the form was opened from (or stays on the form) and the shell says it was saved,
     * with a link to the record. The scene ends when that notice names the record; the record's own heading (h1) is then
     * checked outside the counted scene by following the link (see 「#211 の後の値」 in the baseline document).
     */
    const savedNotice = (page: Page, title: string) => page.getByTestId("lp2-saved").getByRole("link", { name: `「${title}」を開く`, exact: true });
    const openSaved = async (page: Page, title: string) => {
      await savedNotice(page, title).click();
      await expect(page.getByRole("heading", { name: new RegExp(title), level: 1 })).toBeVisible();
    };
    type ActivityBody = { activity: { title: string; status: string; domains: string[]; time: { kind: string; local_date?: string; duration_minutes?: number; start?: string; end?: string } } };

    test(`S1 a duration-only activity (${width}px)`, async ({ page }) => {
      const title = `S1-${crypto.randomUUID().slice(0, 8)}`, ids = created(page), today = await onUnusedToday(page);
      await page.goto("/records");
      await expect(page.getByRole("heading", { name: "記録", level: 1, exact: true })).toBeVisible();
      await scene(page, "S1", width, ["activity.create"], async () => {
        await page.locator("main").getByRole("link", { name: "活動を記録", exact: true }).click();
        await page.getByLabel("内容", { exact: true }).fill(title);
        await page.getByLabel("長さ（分）", { exact: true }).fill("30");
        await page.getByRole("button", { name: "記録を保存", exact: true }).click();
        await expect(savedNotice(page, title)).toBeVisible();
        await expect(page.getByTestId("records-timeline").getByRole("link", { name: title, exact: true })).toBeVisible();
        if (literal) await openSaved(page, title);
      });
      if (!literal) await openSaved(page, title);
      await expect.poll(() => ids.length).toBe(1);
      expect((await read<ActivityBody>(page, `/api/lp2/activities?id=${ids[0]}`)).activity).toMatchObject({ title, status: "active", time: { kind: "duration", local_date: today, duration_minutes: 30 } });
    });

    test(`S2 an activity with start and end times (${width}px)`, async ({ page }) => {
      const title = `S2-${crypto.randomUUID().slice(0, 8)}`, ids = created(page), today = await onUnusedToday(page);
      await page.goto("/records");
      await expect(page.getByRole("heading", { name: "記録", level: 1, exact: true })).toBeVisible();
      await scene(page, "S2", width, ["activity.create"], async () => {
        await page.locator("main").getByRole("link", { name: "活動を記録", exact: true }).click();
        await page.getByLabel("内容", { exact: true }).fill(title);
        await page.getByLabel("開始時刻（任意）", { exact: true }).fill("09:00");
        await page.getByLabel("終了時刻（任意）", { exact: true }).fill("10:00");
        await page.getByRole("button", { name: "記録を保存", exact: true }).click();
        await expect(savedNotice(page, title)).toBeVisible();
        await expect(page.getByTestId("records-timeline").getByRole("link", { name: title, exact: true })).toBeVisible();
        if (literal) await openSaved(page, title);
      });
      if (!literal) await openSaved(page, title);
      await expect.poll(() => ids.length).toBe(1);
      const time = (await read<ActivityBody>(page, `/api/lp2/activities?id=${ids[0]}`)).activity.time;
      expect(time.kind).toBe("interval");
      const local = (value: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value));
      expect(local(time.start!)).toBe(`${today} 09:00`);
      expect(local(time.end!)).toBe(`${today} 10:00`);
    });

    test(`S3 three activities with the same content in a row (${width}px)`, async ({ page }) => {
      const title = `S3-${crypto.randomUUID().slice(0, 8)}`, ids = created(page), today = await onUnusedToday(page);
      await page.goto("/records");
      await expect(page.getByRole("heading", { name: "記録", level: 1, exact: true })).toBeVisible();
      await scene(page, "S3", width, ["activity.create"], async () => {
        await page.locator("main").getByRole("link", { name: "活動を記録", exact: true }).click();
        for (let index = 0; index < 3; index++) {
          // 保存して続けて記録 stays on the emptied form; the next record starts there.
          await expect(page.getByLabel("内容", { exact: true })).toHaveValue("");
          await page.getByLabel("内容", { exact: true }).fill(title);
          await page.getByLabel("長さ（分）", { exact: true }).fill("20");
          await page.getByRole("checkbox", { name: "運動", exact: true }).check();
          await page.getByRole("button", { name: "保存して続けて記録", exact: true }).click();
          await expect.poll(() => ids.length).toBe(index + 1);
          await expect(savedNotice(page, title).and(page.locator(`[href^="/records/activity/${ids[index]}?"]`))).toBeVisible();
        }
        if (literal) await openSaved(page, title);
      });
      if (!literal) await openSaved(page, title);
      expect(new Set(ids).size).toBe(3);
      for (const id of ids) expect((await read<ActivityBody>(page, `/api/lp2/activities?id=${id}`)).activity).toMatchObject({ title, status: "active", domains: ["exercise"], time: { kind: "duration", local_date: today, duration_minutes: 20 } });
    });

    test(`S4 an actual as planned, from Home (${width}px)`, async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8), day = await freeDay(page, 2170), title = `S4-${tag}`;
      const plan = await command<{ schedule_id: string }>(page, "schedule.create", { title, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["household"] });
      await page.goto(`/home?from=${day}&to=${day}&tz=Asia%2FTokyo`);
      // #230 B02: the plan's row in 「この日にやること」 records it as planned on Home (same start screen, fixture and API check).
      const start = page.getByTestId("home-today").getByRole("listitem").filter({ hasText: title }).getByRole("button", { name: "予定どおり", exact: true });
      await expect(start).toBeVisible();
      await scene(page, "S4", width, ["activity.record_from_schedule"], async () => {
        await start.click();
        await expect(page.getByText("予定どおりの実績を記録しました。", { exact: false })).toBeVisible();
      });
      const schedule = await read<{ actual: { activities: { status: string; time: { kind: string; local_date?: string; duration_minutes?: number } }[] } }>(page, `/api/lp2/schedules?id=${plan.schedule_id}`);
      expect(schedule.actual.activities).toHaveLength(1);
      expect(schedule.actual.activities[0]).toMatchObject({ status: "active", time: { kind: "duration", local_date: day, duration_minutes: 30 } });
    });

    test(`S5 a meal as its plan (${width}px)`, async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8), day = await freeDay(page, 2180);
      const product = async (name: string, kind: "material" | "prepared") => (await command<{ product_id: string }>(page, "product.create", { name: `${name}-${tag}`, unit: "個", product_kind: kind, domains: ["food"] })).product_id;
      const rice = await product("米", "material"), meal = await product("食事", "prepared");
      const position = { kind: "before_first" };
      const plan = { kind: "plan", title: `S5-${tag}`, occurred_on: day, ingredients: [{ product_id: rice, quantity: 2, position }], outputs: [{ product_id: meal, quantity: 3, position }] };
      const preview = await page.request.post("/api/lp2/food-preview", { headers: { origin: origin() }, data: plan }); expect(preview.status()).toBe(200);
      await command(page, "food.record", { ...plan, expected_revisions: (await preview.json()).refs });
      await page.goto(`/domains/food?from=${day}&to=${day}&tz=Asia%2FTokyo`);
      const start = page.getByRole("button", { name: `「S5-${tag}」の調理を記録`, exact: true });
      await expect(start).toBeVisible();
      await scene(page, "S5", width, ["food.record"], async () => {
        await start.click();
        const panel = page.getByRole("region", { name: "食事を入力", exact: true });
        await panel.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
        await panel.getByRole("button", { name: "確認した内容で保存", exact: true }).click();
        await expect(panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
      });
      type Entry = { id: string; title: string; plan_id: string | null; occurred_on: string | null; ingredients: { product_id: string | null; quantity: number | string | null }[]; outputs: { product_id: string | null; quantity: number | string | null }[] };
      const plans = await read<{ items: Entry[] }>(page, `/api/lp2/food?kind=plan&status=active&from=${day}&to=${day}&limit=30`);
      const planId = plans.items.find(item => item.title === `S5-${tag}`)!.id;
      const cooked = (await read<{ items: Entry[] }>(page, `/api/lp2/food?kind=cooking&status=active&from=${day}&to=${day}&limit=30`)).items.filter(item => item.plan_id === planId);
      expect(cooked).toHaveLength(1);
      expect(cooked[0].occurred_on).toBe(day);
      const rows = (list: Entry["ingredients"]) => list.map(row => ({ product_id: row.product_id, quantity: Number(row.quantity) }));
      expect(rows(cooked[0].ingredients)).toEqual([{ product_id: rice, quantity: 2 }]);
      expect(rows(cooked[0].outputs)).toEqual([{ product_id: meal, quantity: 3 }]);
    });

    test(`S6 a purchase of two existing products (${width}px)`, async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8), title = `S6-${tag}`, today = await onUnusedToday(page);
      await onlyProductsNamed(page, tag);
      const product = async (name: string) => (await command<{ product_id: string }>(page, "product.create", { name: `${name}-${tag}`, unit: "個", product_kind: "material", domains: ["household"] })).product_id;
      const soap = await product("洗剤"), sponge = await product("スポンジ");
      await page.goto("/records");
      await expect(page.getByRole("heading", { name: "記録", level: 1, exact: true })).toBeVisible();
      await scene(page, "S6", width, ["purchase.create"], async () => {
        await page.locator("main").getByRole("link", { name: "購入を記録", exact: true }).click();
        await page.getByLabel("購入の名前（店名など）", { exact: true }).fill(title);
        for (const [index, id, quantity, amount] of [[1, soap, "1", "300"], [2, sponge, "2", "200"]] as const) {
          if (index > 1) await page.getByRole("button", { name: "明細を追加", exact: true }).click();
          const line = page.getByRole("group", { name: `明細${index}`, exact: true });
          const choice = line.getByLabel("品目", { exact: true });
          await expect(choice.locator(`option[value="${id}"]`)).toHaveCount(1);
          await choice.selectOption(id);
          await line.getByRole("textbox", { name: /^数量/ }).fill(quantity);
          await line.getByLabel("金額（円）", { exact: true }).fill(amount);
        }
        await page.getByRole("button", { name: "購入を保存", exact: true }).click();
        await expect(savedNotice(page, title)).toBeVisible();
        await expect(page.getByTestId("records-purchases").getByRole("link", { name: title, exact: true })).toBeVisible();
        if (literal) await openSaved(page, title);
      });
      if (!literal) await openSaved(page, title);
      await expect(page).toHaveURL(/\/records\/purchase\/[0-9a-f-]{36}\?/);
      const id = /\/records\/purchase\/([0-9a-f-]{36})/.exec(page.url())![1];
      const stored = await read<{ purchase: { title: string; purchased_on: string | null }; lines: { status: string; product_id: string; quantity: number | string; amount: number | string }[]; refs: Ref[] }>(page, `/api/lp2/purchases?id=${id}`);
      expect(stored.purchase).toMatchObject({ title, purchased_on: today });
      const lines = stored.lines.filter(line => line.status === "active");
      expect(lines).toHaveLength(2);
      expect(lines.find(line => line.product_id === soap)).toMatchObject({ amount: 300 });
      expect(lines.find(line => line.product_id === sponge)).toMatchObject({ amount: 200 });
    });
  });
}
