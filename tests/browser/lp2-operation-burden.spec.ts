import { expect, test, type Page, type Locator, type Request } from "@playwright/test";

type Ref = { id: string; type: string; revision: number };
type Counts = { input_fields: number; choice_fields: number; confirmations: number; page_transitions: number; activations: string[]; elapsed_ms: number };
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
async function activate(target: Locator, keyboard: boolean) { if (keyboard) { await target.focus(); await target.press("Enter"); } else await target.click(); }
/** Count real input/change events, final Command submissions and actual top-level URL changes.
 * Timings describe automated Chromium on synthetic local data, not human completion speed.
 */
async function measure(page: Page, name: string, kinds: string[], action: () => Promise<void>): Promise<Counts> {
  await page.evaluate(() => {
    const state = { fields: new Set<Element>(), choices: new Set<Element>(), activations: [] as string[] };
    const input = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLSelectElement || target instanceof HTMLInputElement && ["radio", "checkbox"].includes(target.type)) state.choices.add(target);
      else if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) state.fields.add(target);
    };
    const click = (event: Event) => { const target = event.target instanceof Element ? event.target.closest("button,a,summary") : null; if (target) state.activations.push((target.textContent ?? "").trim()); };
    document.addEventListener("input", input); document.addEventListener("change", input); document.addEventListener("click", click);
    (window as unknown as { burden: { state: typeof state; stop(): void } }).burden = { state, stop() { document.removeEventListener("input", input); document.removeEventListener("change", input); document.removeEventListener("click", click); } };
  });
  let confirmations = 0, transitions = 0, previous = page.url();
  const request = (request: Request) => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands" && kinds.includes(request.postDataJSON()?.kind)) confirmations++; };
  const navigation = () => { if (page.url() !== previous) { transitions++; previous = page.url(); } };
  page.on("request", request); page.on("framenavigated", navigation);
  const start = Date.now();
  try {
    await action();
    const events = await page.evaluate(() => { const value = (window as unknown as { burden: { state: { fields: Set<Element>; choices: Set<Element>; activations: string[] }; stop(): void } }).burden; value.stop(); return { input_fields: value.state.fields.size, choice_fields: value.state.choices.size, activations: value.state.activations }; });
    const counts = { ...events, confirmations, page_transitions: transitions, elapsed_ms: Date.now() - start };
    await test.info().attach(name, { body: JSON.stringify({ ...counts, timing_basis: "automated local Chromium; not a human timing study" }, null, 2), contentType: "application/json" });
    return counts;
  } finally { page.off("request", request); page.off("framenavigated", navigation); }
}

for (const [width, keyboard] of [[1440, false], [360, false], [1440, true]] as const) test(`known meal and mixed receipt operation burden (${width}px, ${keyboard ? "keyboard" : "pointer"})`, async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width, height: 1000 });
  const login = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } }); expect(login.status()).toBe(200);
  const tag = crypto.randomUUID().slice(0, 8);
  let timestamp = Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 6000) * 86400000;
  let day = "", nextDay = "", free = false;
  for (let attempt = 0; attempt < 20; attempt++, timestamp += 2 * 86400000) {
    day = new Date(timestamp).toISOString().slice(0, 10); nextDay = new Date(timestamp + 86400000).toISOString().slice(0, 10);
    const existing = await read<{ items: unknown[] }>(page, `/api/lp2/search?type=purchase&from=${day}&to=${nextDay}&undated=false&limit=1`);
    if (!existing.items.length) { free = true; break; }
  }
  expect(free, "find independent synthetic dates without ambiguous existing purchases").toBe(true);
  const product = async (name: string, kind: "material" | "prepared", domain: "food" | "household") => (await command<{ product_id: string }>(page, "product.create", { name: `${name}-${tag}`, unit: "個", product_kind: kind, domains: [domain] })).product_id;
  const rice = await product("米", "material", "food"), soap = await product("洗剤", "material", "household"), meal = await product("食事", "prepared", "food");
  const position = { kind: "before_first" };
  const plan = { kind: "plan", title: `予定どおり-${tag}`, occurred_on: day, ingredients: [{ product_id: rice, quantity: 2, position }], outputs: [{ product_id: meal, quantity: 3, position }] };
  const preview = await page.request.post("/api/lp2/food-preview", { headers: { origin: origin() }, data: plan }); expect(preview.status()).toBe(200);
  await command(page, "food.record", { ...plan, expected_revisions: (await preview.json()).refs });
  await page.goto(`/domains/food?from=${day}&to=${day}`);
  const startMeal = page.getByRole("button", { name: `「予定どおり-${tag}」の調理を記録`, exact: true }); await expect(startMeal).toBeVisible();
  const mealCounts = await measure(page, "known-meal-counts.json", ["food.record"], async () => {
    await activate(startMeal, keyboard);
    const panel = page.getByRole("region", { name: "食事を入力", exact: true });
    await activate(panel.getByRole("button", { name: "在庫への影響を確認", exact: true }), keyboard);
    await activate(panel.getByRole("button", { name: "確認した内容で保存", exact: true }), keyboard);
    await expect(panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
  });
  expect(mealCounts).toMatchObject({ input_fields: 0, confirmations: 1, page_transitions: 0 });
  // #92: the same known meal with its duration. The 時間の記録 choice is one radio (新しく活動として記録する), the time
  // opens on 時間だけ（分） with the meal's date and the meal's title as the Activity name, so the only entered field
  // is the minutes; preview and save stay one food.record Command on the same page.
  const timedPlan = { ...plan, title: `時間つき-${tag}` };
  const timedPreview = await page.request.post("/api/lp2/food-preview", { headers: { origin: origin() }, data: timedPlan }); expect(timedPreview.status()).toBe(200);
  await command(page, "food.record", { ...timedPlan, expected_revisions: (await timedPreview.json()).refs });
  await page.goto(`/domains/food?from=${day}&to=${day}`);
  const startTimed = page.getByRole("button", { name: `「時間つき-${tag}」の調理を記録`, exact: true }); await expect(startTimed).toBeVisible();
  const timedCounts = await measure(page, "known-meal-with-duration-counts.json", ["food.record"], async () => {
    await activate(startTimed, keyboard);
    const panel = page.getByRole("region", { name: "食事を入力", exact: true });
    const create = panel.getByRole("group", { name: "時間の記録", exact: true }).getByRole("radio", { name: "新しく活動として記録する", exact: true });
    if (keyboard) { await create.focus(); await create.press("Space"); } else await create.check();
    await panel.getByLabel("かかった時間（分）", { exact: true }).fill("30");
    await activate(panel.getByRole("button", { name: "在庫への影響を確認", exact: true }), keyboard);
    await activate(panel.getByRole("button", { name: "確認した内容で保存", exact: true }), keyboard);
    await expect(panel.getByText("食事を保存しました。", { exact: false })).toBeVisible();
  });
  expect(timedCounts).toMatchObject({ input_fields: 1, choice_fields: 1, confirmations: 1, page_transitions: 0 });
  const timed = await read<{ items: { title: string; activity: { ref: Ref; time: { kind: string; duration_minutes?: number }; domains: string[] } | null }[] }>(page, `/api/lp2/food?kind=cooking&status=active&from=${day}&to=${day}&limit=30`);
  expect(timed.items.find(item => item.title === `時間つき-${tag}`)?.activity).toMatchObject({ time: { kind: "duration", duration_minutes: 30 }, domains: ["food"] });
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `計測-${tag}`, method: "synthetic", authorized: true, auto_apply: true, external_send: false });
  const line = (product_id: string, name: string, domain: string, amount: number) => ({ product_id, name: `${name}-${tag}`, unit: "個", product_kind: "material", quantity: 1, amount, domains: [domain], stock_effect: "receive", stock_position: position });
  const candidate = { kind: "purchase", content: { title: `混在-${tag}`, purchased_on: day, lines: [line(rice, "米", "food", 800), line(soap, "洗剤", "household", 200)] } };
  const received = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: tag, source_revision: "1", raw_text: "synthetic mixed receipt 800+200", observed_on: day, candidate });
  await page.goto(`/records/review?source=${received.id}`);
  const panel = page.getByRole("region", { name: "取り込み内容の確認" }); await expect(panel).toBeVisible();
  const purchaseCounts = await measure(page, "mixed-purchase-counts.json", ["ingestion.apply"], async () => {
    await activate(panel.getByRole("button", { name: "反映する差分を確認", exact: true }), keyboard);
    await activate(panel.getByRole("button", { name: "確認した内容で反映", exact: true }), keyboard);
    await expect(panel.getByText("本人確認で反映", { exact: false })).toBeVisible();
  });
  expect(purchaseCounts).toMatchObject({ input_fields: 0, confirmations: 1, page_transitions: 0 });
  const item = await read<{ effects: Ref[] }>(page, `/api/lp2/ingestion?id=${received.id}`);
  const purchaseId = item.effects.find(e => e.type === "purchase")!.id;
  const purchase = await read<{ lines: { product_id: string; amount: number | string; domains: string[] }[] }>(page, `/api/lp2/purchases?id=${purchaseId}`);
  expect(purchase.lines).toHaveLength(2);
  expect(purchase.lines.find(l => l.product_id === rice)).toMatchObject({ amount: 800, domains: ["food"] });
  expect(purchase.lines.find(l => l.product_id === soap)).toMatchObject({ amount: 200, domains: ["household"] });
  expect(item.effects.filter(e => e.type === "transaction")).toHaveLength(1);
  // Measure rule configuration separately from the genuinely new next-day synthetic event.
  const rule = panel.locator("form").filter({ has: page.getByRole("heading", { name: "確認済みの商品対応を限定規則にする", exact: true }) });
  await expect(rule).toBeVisible();
  const ruleCounts = await measure(page, "rule-configuration-counts.json", ["ingestion.rule.save"], async () => {
    await rule.getByLabel("金額の上限（円）", { exact: true }).fill("1000");
    await rule.getByLabel("数量の上限", { exact: true }).fill("2");
    await rule.getByLabel("規則の開始日", { exact: true }).fill(day);
    await rule.getByLabel("規則の終了日", { exact: true }).fill(nextDay);
    const enable = rule.getByRole("checkbox", { name: "この範囲の自動反映を許可する" });
    if (keyboard) { await enable.focus(); await enable.press("Space"); } else await enable.check();
    await activate(rule.getByRole("button", { name: "限定規則を保存", exact: true }), keyboard);
    await expect(rule.getByRole("status")).toContainText("限定規則を保存しました。");
    await expect(rule.getByRole("button", { name: "限定規則を保存", exact: true })).toBeDisabled();
  });
  expect(ruleCounts).toMatchObject({ input_fields: 4, choice_fields: 1, confirmations: 1, page_transitions: 0 });
  let automaticId = "";
  const automaticCounts = await measure(page, "new-event-automation-counts.json", ["ingestion.apply"], async () => {
    const automatic = await command<{ id: string; state: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: `${tag}-new`, source_revision: "1", raw_text: "synthetic NEW next-day mixed receipt without stock ordering", observed_on: nextDay, candidate: { ...candidate, content: { ...candidate.content, purchased_on: nextDay, lines: candidate.content.lines.map(({ stock_position: _position, ...line }) => ({ ...line, stock_effect: "none" })) } } });
    expect(automatic.state).toBe("applied"); automaticId = automatic.id;
  });
  expect(automaticCounts).toMatchObject({ input_fields: 0, confirmations: 0, page_transitions: 0 });
  const automaticItem = await read<{ rule_application: { product_ids: string[] }; effects: Ref[] }>(page, `/api/lp2/ingestion?id=${automaticId}`);
  expect(automaticItem.rule_application.product_ids.sort()).toEqual([rice, soap].sort());
  expect(automaticItem.effects.find(e => e.type === "transaction")!.id).not.toBe(item.effects.find(e => e.type === "transaction")!.id);
  // A saved rule is terminal, not an unsaved draft. Leaving must not ask to discard it.
  const dialogs: string[] = [];
  const unexpectedDialog = (dialog: import("@playwright/test").Dialog) => { dialogs.push(dialog.message()); void dialog.accept(); };
  page.on("dialog", unexpectedDialog);
  await page.goto(`/domains/work?from=${day}&to=${day}`);
  page.off("dialog", unexpectedDialog);
  expect(dialogs, "A saved rule must not block leaving as unsaved input").toEqual([]);
  const work = page.getByRole("region", { name: "仕事を記録", exact: true }); await expect(work).toBeVisible();
  const workCounts = await measure(page, "duration-work-counts.json", ["work.record"], async () => {
    await work.getByLabel("仕事の内容").fill(`資料をまとめる-${tag}`);
    await work.getByLabel("日付", { exact: true }).fill(day);
    await work.getByLabel("かかった時間（分）").fill("45");
    await activate(work.getByRole("button", { name: "仕事を記録する", exact: true }), keyboard);
    await expect(work.getByText("仕事を記録しました。活動も一緒に記録しました。", { exact: true })).toBeVisible();
  });
  expect(workCounts).toMatchObject({ input_fields: 3, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  const exercise = await command<{ entry_id: string }>(page, "exercise.plan.create", { title: `散歩-${tag}`, items: [{ name: "歩く", note: null, sets: null, reps: null, distance_m: null, load_kg: null }], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["exercise"] });
  await page.goto(`/records/exercise/${exercise.entry_id}?from=${day}&to=${day}`);
  const startExercise = page.getByRole("button", { name: "実施を記録", exact: true }); await expect(startExercise).toBeVisible();
  const exerciseCounts = await measure(page, "shortened-exercise-counts.json", ["exercise.record_from_plan"], async () => {
    await activate(startExercise, keyboard);
    // UX-04 運動短縮: the estimated plan opens on its minutes, so the shorter session is one changed field and no choice.
    await expect(page.getByRole("radio", { name: "かかった時間だけ変える", exact: true })).toBeChecked();
    await expect(page.getByLabel("実際にかかった時間（分）", { exact: true })).toHaveValue("30");
    await page.getByLabel("実際にかかった時間（分）", { exact: true }).fill("20");
    await activate(page.getByRole("button", { name: "記録内容を確認", exact: true }), keyboard);
    await activate(page.getByRole("button", { name: "実績を記録する", exact: true }), keyboard);
    await expect(page.getByText("実績を記録しました。", { exact: false })).toBeVisible();
  });
  expect(exerciseCounts).toMatchObject({ input_fields: 1, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  const actual = await read<{ actual: { recorded_count: number; duration_only_minutes: number } }>(page, `/api/lp2/exercise?id=${exercise.entry_id}`);
  expect(actual.actual).toMatchObject({ recorded_count: 1, duration_only_minutes: 20 });
  // #95: a new chore with a weekly cycle. The start date, timezone, Domain and the cycle's name come from the shown
  // period and the chore's name, so the person types the name and picks the cycle and one weekday.
  await page.goto(`/domains/chores?from=${day}&to=${day}&tz=Asia%2FTokyo`);
  const open = page.getByTestId("household-actions").getByRole("button", { name: "家事を登録", exact: true }); await expect(open).toBeVisible();
  const chore = page.getByTestId("household-create");
  const check = async (target: Locator) => { if (keyboard) { await target.focus(); await target.press("Space"); } else await target.check(); };
  // Measured from the chore list, so opening the form is one of the counted activations.
  const cycleCounts = await measure(page, "weekly-chore-cycle-counts.json", ["household.chore.create"], async () => {
    await activate(open, keyboard); await expect(chore).toBeVisible();
    await chore.getByLabel("家事の名前", { exact: true }).fill(`掃除-${tag}`);
    await check(chore.getByRole("radio", { name: "繰返しを作る", exact: true }));
    await check(chore.getByRole("checkbox", { name: "月", exact: true }));
    await activate(chore.getByRole("button", { name: "内容を確認", exact: true }), keyboard);
    await activate(chore.getByRole("button", { name: "この内容で登録", exact: true }), keyboard);
    await expect(chore.getByRole("link", { name: "登録した家事を開く", exact: true })).toBeVisible();
  });
  expect(cycleCounts).toMatchObject({ input_fields: 1, choice_fields: 2, confirmations: 1, page_transitions: 0, activations: ["家事を登録", "内容を確認", "この内容で登録"] });
  const choreId = new URL(await chore.getByRole("link", { name: "登録した家事を開く", exact: true }).getAttribute("href") ?? "", origin()).pathname.split("/").at(-1)!;
  const saved = await read<{ chore: { name: string }; current_routine: { routine: { title: string; rule_kind: string; weekdays: number[]; anchor_on: string; timezone: string; domains: string[] } } | null }>(page, `/api/lp2/household?id=${choreId}&as_of=${day}`);
  expect(saved.current_routine?.routine).toMatchObject({ title: `掃除-${tag}`, rule_kind: "weekly", weekdays: [1], anchor_on: day, timezone: "Asia/Tokyo", domains: ["household"] });
  // #90 sleep, wardrobe: these forms default to the real today, so they are measured from today's view and everything
  // they create is cancelled again, also after a failure, to leave today's views of the shared test data as they were.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const created = (kind: string) => page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/lp2/commands" && response.request().postDataJSON()?.kind === kind && response.status() === 200);
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    // Sleep: last night's hours; the date is the day of waking up, bed time and quality are optional.
    await page.goto(`/domains/sleep?from=${today}&to=${today}&tz=Asia%2FTokyo`);
    const sleep = page.getByRole("region", { name: "記録する" }); await expect(sleep).toBeVisible();
    await expect(sleep.getByLabel("睡眠の日付（起きた日）", { exact: true })).toHaveValue(today);
    const sleepSent = created("sleep.create");
    const sleepCounts = await measure(page, "sleep-hours-counts.json", ["sleep.create"], async () => {
      await sleep.getByLabel("眠った時間（時間）").fill("7");
      await activate(sleep.getByRole("button", { name: "睡眠を保存", exact: true }), keyboard);
      await expect(sleep.getByText("睡眠を記録しました。")).toBeVisible();
    });
    const slept = await sleepSent, sleepId = (await slept.json() as { sleep_id: string }).sleep_id;
    cleanup.push(async () => command(page, "sleep.cancel", { sleep_id: sleepId, expected_revisions: (await read<{ refs: Ref[] }>(page, `/api/lp2/sleep?id=${sleepId}`)).refs }));
    expect(sleepCounts).toMatchObject({ input_fields: 1, choice_fields: 0, confirmations: 1, page_transitions: 0 });
    expect(slept.request().postDataJSON().payload).toMatchObject({ sleep_date: today, sleep_minutes: 420, bed: null });
    // Wardrobe: an owned garment by its name alone, then today's wear of it found by name.
    await page.goto("/domains/wardrobe?tz=Asia%2FTokyo");
    const wardrobeActions = page.getByTestId("wardrobe-actions"); await expect(wardrobeActions).toBeVisible();
    const garment = `シャツ-${tag}`, itemSent = created("owned_item.create");
    const itemCounts = await measure(page, "owned-item-name-counts.json", ["owned_item.create"], async () => {
      await activate(wardrobeActions.getByRole("button", { name: "持ち物を登録", exact: true }), keyboard);
      await page.getByTestId("wardrobe-create").getByLabel("名前", { exact: true }).fill(garment);
      await activate(page.getByTestId("wardrobe-create").getByRole("button", { name: "登録する", exact: true }), keyboard);
      await expect(page.getByTestId("create-saved")).toContainText(`「${garment}」を登録しました`);
    });
    const itemId = (await (await itemSent).json() as { owned_item_id: string }).owned_item_id;
    cleanup.push(async () => command(page, "owned_item.cancel", { owned_item_id: itemId, expected_revisions: (await read<{ refs: Ref[] }>(page, `/api/lp2/owned-items?id=${itemId}`)).refs }));
    expect(itemCounts).toMatchObject({ input_fields: 1, choice_fields: 0, confirmations: 1, page_transitions: 0, activations: ["持ち物を登録", "登録する"] });
    await page.goto("/domains/wardrobe?tz=Asia%2FTokyo&tab=wear");
    await expect(wardrobeActions).toBeVisible();
    const wearSent = created("wear.create");
    const wearCounts = await measure(page, "wear-today-counts.json", ["wear.create"], async () => {
      await activate(wardrobeActions.getByRole("button", { name: "着用を記録", exact: true }), keyboard);
      const wear = page.getByTestId("wear-create");
      await expect(wear.getByLabel("着用日", { exact: true })).toHaveValue(today);
      await wear.getByTestId("wear-create-items-picker").getByLabel("服を名前で探す", { exact: true }).fill(garment);
      await activate(wear.getByTestId("wear-create-items-picker").getByRole("button", { name: "この条件で探す", exact: true }), keyboard);
      await check(wear.getByTestId("wear-create-items-options").getByLabel(garment, { exact: false }));
      await activate(wear.getByRole("button", { name: "着用を記録", exact: true }), keyboard);
      await expect(page.getByTestId("create-saved")).toContainText("服1点");
    });
    const wearId = (await (await wearSent).json() as { wear_id: string }).wear_id;
    // The wear goes before the garment it snapshots.
    cleanup.splice(1, 0, async () => command(page, "wear.cancel", { wear_id: wearId, expected_revisions: (await read<{ refs: Ref[] }>(page, `/api/lp2/wear?id=${wearId}`)).refs }));
    expect(wearCounts).toMatchObject({ input_fields: 1, choice_fields: 1, confirmations: 1, page_transitions: 0, activations: ["着用を記録", "この条件で探す", "着用を記録"] });
  } finally {
    for (const undo of cleanup) await undo();
  }
  // #90 learning: a 45-minute session without material, on the synthetic day — content, date and minutes, as for work.
  await page.goto(`/domains/learning?from=${day}&to=${day}&tz=Asia%2FTokyo`);
  const learning = page.getByRole("region", { name: "学習を記録", exact: true }); await expect(learning).toBeVisible();
  const learningCounts = await measure(page, "duration-learning-counts.json", ["learning.record"], async () => {
    await learning.getByLabel("学習の内容").fill(`英単語-${tag}`);
    await learning.getByLabel("日付", { exact: true }).fill(day);
    await learning.getByLabel("かかった時間（分）").fill("45");
    await activate(learning.getByRole("button", { name: "学習を記録する", exact: true }), keyboard);
    await expect(learning.getByText("学習を記録しました。", { exact: false })).toBeVisible();
  });
  expect(learningCounts).toMatchObject({ input_fields: 3, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

// #108 Records, UX-04 「訂正開始から根拠と影響差分へ2選択以内、元フィルタへ戻って再検索不要」: a purchase applied from
// ingestion, opened from a filtered search, corrected, and left through the detail's own back link (never browser Back).
for (const [width, keyboard] of [[1440, false], [360, false], [1440, true]] as const) test(`ingested purchase correction reaches its source and diff within two choices and returns to the filter (${width}px, ${keyboard ? "keyboard" : "pointer"})`, async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width, height: 1000 });
  const login = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } }); expect(login.status()).toBe(200);
  const tag = crypto.randomUUID().slice(0, 8);
  let timestamp = Date.UTC(2150, 0, 1) + Math.floor(Math.random() * 10000) * 86400000, day = "", free = false;
  for (let attempt = 0; attempt < 20; attempt++, timestamp += 2 * 86400000) {
    day = new Date(timestamp).toISOString().slice(0, 10);
    const existing = await read<{ items: unknown[] }>(page, `/api/lp2/search?type=purchase&from=${day}&to=${day}&undated=false&limit=1`);
    if (!existing.items.length) { free = true; break; }
  }
  expect(free, "find an independent synthetic date without existing purchases").toBe(true);
  // The record arrives through ingestion and is applied, so its detail names a source (src/features/lp2/RecordProvenance.tsx).
  const title = `根拠を確かめる購入-${tag}`, renamed = `根拠を確かめた購入-${tag}`, raw = `synthetic receipt ${tag}: 布巾 2枚 400円`;
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `記録の訂正-${tag}`, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
  const received = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: tag, source_revision: "1", raw_text: raw, observed_on: day,
    candidate: { kind: "purchase", content: { title, purchased_on: day, lines: [{ name: `布巾-${tag}`, unit: "枚", product_kind: "material", quantity: 2, amount: 400, domains: ["household"], stock_effect: "none" }] } } });
  const preparation = await page.request.post("/api/lp2/ingestion", { headers: { origin: origin() }, data: { source_item_id: received.id } });
  expect(preparation.status(), await preparation.text()).toBe(200);
  const prepared = await preparation.json() as { refs: Ref[]; digest: string; conflict: boolean; similar: unknown[] };
  expect(prepared).toMatchObject({ conflict: false, similar: [] });
  await command(page, "ingestion.apply", { source_item_id: received.id, expected_revisions: prepared.refs, preview_digest: prepared.digest });
  const purchaseId = (await read<{ effects: Ref[] }>(page, `/api/lp2/ingestion?id=${received.id}`)).effects.find(e => e.type === "purchase")!.id;
  type Facts = { purchase: { title: string }; lines: { status: string; amount: number }[]; refs: Ref[] };
  const before = await read<Facts>(page, `/api/lp2/purchases?id=${purchaseId}`);
  // The list URL carries a non-default filter: this run's text, the purchase type and the synthetic day, dated records only.
  const filter = `/search?${new URLSearchParams({ q: tag, type: "purchase", from: day, to: day, tz: "Asia/Tokyo", undated: "false" })}`;
  await page.goto(filter);
  await activate(page.getByRole("link", { name: title, exact: true }), keyboard);
  await expect(page).toHaveURL(url => url.pathname === `/records/purchase/${purchaseId}`);
  const correct = page.getByRole("button", { name: "訂正する", exact: true }); await expect(correct).toBeEnabled();
  const evidence = page.getByRole("complementary", { name: "記録の取り込み元", exact: true });
  const source = evidence.getByRole("link", { name: "取り込み元 1の原文と反映履歴を確認", exact: true });
  const diff = page.getByRole("table", { name: "訂正前と訂正後", exact: true });
  // What is counted (UX-04, docs/refactoring/experience-spec.md:56-64): measuring starts on a screen that already shows the
  // target, and manual inputs, confirmations and page transitions are kept apart. Counting starts here, on the record's own
  // detail opened from the filtered list, before the correction is started. A choice is what measure() records as one: an
  // activation of a button, link or summary (a pointer click, or Enter, which the browser dispatches as a click) and every
  // select, radio or checkbox the person changes. Typed fields are manual inputs (input_fields), not choices. The activation
  // that starts the correction (訂正する) is itself counted, so the bound covers the whole way from the shown record until
  // the impact diff, the 変更前/変更後 table (fields.tsx DiffTable, 訂正前と訂正後) with the changed name and paid amount, is
  // on the page, with the record's source panel (RecordProvenance.tsx, 記録の取り込み元) linking its source item still beside
  // it. "On the page" is Playwright visibility, not both inside one viewport at 360px.
  // Reading decided by the main session: "訂正開始から根拠と影響差分へ2選択以内" is checked as two separate bounds, each
  // within 2 choices: the impact diff (訂正する, 変更内容を確認) here, and the evidence below (the source link, then
  // 保存した原文・版, after which the raw text itself is visible).
  const reachCounts = await measure(page, "records-correction-evidence-diff-counts.json", ["purchase.correct"], async () => {
    await activate(correct, keyboard);
    await page.getByLabel("購入の名前（店名など）", { exact: true }).fill(renamed);
    await page.getByRole("group", { name: "明細1", exact: true }).getByLabel("金額（円）", { exact: true }).fill("450");
    await activate(page.getByRole("button", { name: "変更内容を確認", exact: true }), keyboard);
    await expect(diff.getByRole("columnheader", { name: "変更前", exact: true })).toBeVisible();
    await expect(diff.getByRole("columnheader", { name: "変更後", exact: true })).toBeVisible();
    await expect(diff.getByRole("row", { name: /購入の名前/ })).toContainText(renamed);
    const paid = diff.getByRole("row", { name: /支払い/ });
    await expect(paid).toContainText("400円"); await expect(paid).toContainText("450円");
    await expect(source).toBeVisible();
    await expect(source).toHaveAttribute("href", new RegExp(`^/records/review\\?source=${received.id}(&|$)`));
  });
  expect(reachCounts.activations.length + reachCounts.choice_fields, "UX-04: choices from the start of the correction until its source and diff are shown").toBeLessThanOrEqual(2);
  expect(reachCounts).toMatchObject({ input_fields: 2, choice_fields: 0, confirmations: 0, page_transitions: 0, activations: ["訂正する", "変更内容を確認"] });
  await activate(page.getByRole("button", { name: "この内容で訂正", exact: true }), keyboard);
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  await expect(page.getByRole("heading", { name: new RegExp(renamed), level: 1 })).toBeVisible();
  await expect(page.getByTestId("purchase-expense")).toHaveText("450円");
  const after = await read<Facts>(page, `/api/lp2/purchases?id=${purchaseId}`);
  expect(after.purchase.title).toBe(renamed);
  expect(after.lines.filter(line => line.status === "active").map(line => line.amount)).toEqual([450]);
  const revision = (facts: Facts) => facts.refs.find(ref => ref.id === purchaseId)!.revision;
  expect(revision(after)).toBeGreaterThan(revision(before));
  // The evidence bound: the source panel is navigation metadata only (src/contracts/lp2-provenance.ts: no raw text), so the
  // evidence counts as reached when the source's raw text is visible on its review page, a link and a summary away.
  const rawCounts = await measure(page, "records-source-raw-text-counts.json", [], async () => {
    await activate(source, keyboard);
    await expect(page).toHaveURL(url => url.pathname === "/records/review" && url.searchParams.get("source") === received.id);
    const review = page.getByRole("region", { name: "取り込み内容の確認", exact: true });
    await activate(review.getByText("保存した原文・版", { exact: true }), keyboard);
    await expect(review.getByText(raw, { exact: true })).toBeVisible();
  });
  expect(rawCounts.activations.length + rawCounts.choice_fields, "UX-04: choices from the corrected record until its raw source text is shown").toBeLessThanOrEqual(2);
  expect(rawCounts).toMatchObject({ input_fields: 0, choice_fields: 0, confirmations: 0, page_transitions: 1, activations: ["取り込み元 1の原文と反映履歴を確認", "保存した原文・版"] });
  await activate(page.getByRole("link", { name: "元の画面へ戻る", exact: true }), keyboard);
  await expect(page).toHaveURL(url => url.pathname === `/records/purchase/${purchaseId}`);
  await expect(page.getByRole("heading", { name: new RegExp(renamed), level: 1 })).toBeVisible();
  // The detail's own back link reopens the list exactly as filtered, showing the corrected revision: nothing is searched again.
  const returnCounts = await measure(page, "records-return-to-filter-counts.json", [], async () => {
    await activate(page.getByRole("link", { name: "← 戻る", exact: true }), keyboard);
    await expect(page).toHaveURL(url => url.pathname + url.search === filter);
    await expect(page.getByRole("link", { name: renamed, exact: true })).toBeVisible();
  });
  expect(returnCounts).toMatchObject({ input_fields: 0, choice_fields: 0, confirmations: 0, page_transitions: 1, activations: ["← 戻る"] });
  await expect(page.getByLabel("内容・教材・メモ", { exact: true })).toHaveValue(tag);
  await expect(page.getByLabel("記録の種類", { exact: true })).toHaveValue("purchase");
  await expect(page.getByLabel("開始日", { exact: true })).toHaveValue(day);
  await expect(page.getByLabel("終了日", { exact: true })).toHaveValue(day);
  await expect(page.getByLabel("日付のない記録", { exact: true })).toHaveValue("false");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
});
