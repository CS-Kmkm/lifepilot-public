import { expect, test, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import { apiLogin, formLogin } from "./login";

/** #211: the shell's notice after a save links the saved record; a form opened without a return screen stays. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}

// Purchase stock decisions in the real new-Purchase/correction UI against a fresh synthetic server whose
// LP2 database is a dedicated synthetic test database. Setup and the "other" concurrent changes go through
// the same authenticated Command/Query endpoints the UI uses; every assertion reads canonical facts back.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2093, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const view = (day: string) => `from=${day}&to=${day}&tz=Asia%2FTokyo`;
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin(), password);
  session = await page.context().cookies();
}

type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface Facts {
  purchase: { id: string; status: string };
  lines: { id: string; status: string; product_id: string; stock_effect: string; quantity: number | null; amount: number }[];
  transactions: { status: string; kind: string; amount: number }[];
  stock_movements: { id: string; status: string; product_id: string; purchase_line_id: string; quantity: number | null }[];
  refs: Ref[];
}
interface Detail { state: { tracking: string; ref: Ref }; observation_count: number; projection: { current: { status: string; quantity: string | null }; historical_count: number; unresolved_count: number } }
async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function command<T = Fields>(page: Page, kind: string, payload: Fields): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return response.json();
}
const facts = (page: Page, id: string) => get<Facts>(page, `/api/lp2/purchases?id=${id}`);
const detail = (page: Page, productId: string) => get<Detail>(page, `/api/lp2/inventory?id=${productId}`);
const active = <T extends { status: string }>(items: T[]) => items.filter(item => item.status === "active");
const newProduct = async (page: Page, name: string, tracking?: "catalog_only") =>
  (await command<{ product_id: string }>(page, "product.create", { name, unit: "個", product_kind: "material", domains: ["food"], ...(tracking ? { tracking } : {}) })).product_id;
/** A current confirmation, through its impact preview, as the Stock screens send it. */
async function observe(page: Page, productId: string, quantity: number): Promise<string> {
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${productId}&value_kind=exact&quantity=${quantity}`);
  return (await command<{ observation_id: string }>(page, "inventory.observation.record_current", {
    product_id: productId, covers_all_recorded_actuals: true, value: { kind: "exact", quantity }, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement,
  })).observation_id;
}
async function cancelObservation(page: Page, id: string) {
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.cancel&observation_id=${id}`);
  await command(page, "inventory.observation.cancel", { observation_id: id, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
}
const isCommand = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands";
const lineGroup = (page: Page, n: number) => page.getByRole("group", { name: `明細${n}`, exact: true });
const idFrom = (page: Page) => /\/purchase\/([0-9a-f-]{36})/.exec(page.url())![1];
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `overflow at ${page.url()}`).toBe(true);
}
/** Selects an existing Product by id, reading further catalog pages until it is listed. */
async function chooseProduct(page: Page, line: Locator, productId: string) {
  await expect(page.getByTestId("catalog-note")).toBeVisible();
  const select = line.getByLabel("品目", { exact: true });
  for (let i = 0; i < 200 && !await select.locator(`option[value="${productId}"]`).count(); i++) {
    await page.getByRole("button", { name: "品目の続きを読み込む", exact: true }).click();
    await expect(page.getByRole("button", { name: "品目を読み込んでいます…", exact: true })).toHaveCount(0);
  }
  await select.selectOption(productId);
}
async function startPurchase(page: Page, day: string, title: string) {
  await page.goto(`/records/purchase/new?${view(day)}`);
  await page.getByLabel("購入の名前（店名など）").fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
}
async function addLine(page: Page, n: number) {
  await page.getByRole("button", { name: "明細を追加" }).click();
  return lineGroup(page, n);
}
type HeldRead = { gate: Promise<void>; reach(): void };
const heldReads = new WeakMap<Page, Map<string, HeldRead[]>>();
/** One handler per Product queues held reads, so two outstanding reads never re-handle the same route. */
async function hold(page: Page, productId: string) {
  let release!: () => void, reach!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { reach = resolve; });
  let products = heldReads.get(page);
  if (!products) { products = new Map(); heldReads.set(page, products); }
  let queue = products.get(productId);
  if (!queue) {
    queue = [];
    products.set(productId, queue);
    const readings = queue;
    await page.route(url => url.pathname === "/api/lp2/inventory" && url.searchParams.get("id") === productId, async route => {
      const reading = readings.shift();
      if (reading) { reading.reach(); await reading.gate; }
      await route.continue();
    });
  }
  queue.push({ gate, reach });
  return { reached, release };
}
/**
 * Releases a held read and waits until its whole answer reached the browser: the state, then (if that was
 * read) the confirmation history it goes on to ask for. The held request may carry an earlier session.
 */
async function heldAnswered(page: Page, productId: string, release: () => void) {
  const of = (path: string, key: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === path && url.searchParams.get(key) === productId;
  });
  const state = of("/api/lp2/inventory", "id"), history = of("/api/lp2/inventory-observations", "product_id");
  void history.catch(() => undefined);
  release();
  const read = await state;
  await (read.ok() ? await history : read).finished();
  // Lets the page handle the answer before asserting what it must not have changed.
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 250)));
}

test("receive and none are chosen per line independently of quantity; durable and catalog-only lines change no stock; a resend stores nothing twice", async ({ page }) => {
  const day = dayAt(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await useSession(page);
  const catalogOnly = await newProduct(page, `カタログのみ ${tag}`, "catalog_only");
  await startPurchase(page, day, `入庫の選択 ${tag}`);

  const milk = lineGroup(page, 1);
  // A new consumable line visibly starts as a receipt; an unknown quantity still records one receipt.
  await expect(milk.getByRole("radio", { name: "在庫に入れる" })).toBeChecked();
  await milk.getByLabel("品名", { exact: true }).fill(`牛乳 ${tag}`);
  await milk.getByRole("checkbox", { name: "数量が分からない" }).check();
  await expect(milk.getByText("数量が分からなくても、入庫を1件（数量不明）として記録します。")).toBeVisible();
  await milk.getByLabel("金額（円）").fill("250");

  const battery = await addLine(page, 2);
  await battery.getByLabel("品名", { exact: true }).fill(`電池 ${tag}`);
  await battery.getByRole("textbox", { name: /^数量/ }).fill("4");
  await battery.getByRole("radio", { name: "在庫に入れない" }).check();
  await expect(battery.getByText("数量があっても在庫は変えず、購入と支出だけを記録します。")).toBeVisible();
  await battery.getByLabel("金額（円）").fill("400");

  const coat = await addLine(page, 3);
  await coat.getByLabel("品名", { exact: true }).fill(`上着 ${tag}`);
  await coat.getByTestId("line-kind-toggle").click();
  await coat.getByLabel("種類", { exact: true }).selectOption("durable");
  await expect(coat.getByRole("radio", { name: "在庫に入れる" })).toHaveCount(0);
  await expect(coat.getByText("衣服・耐久品は消耗品の在庫に入れません。", { exact: false })).toBeVisible();
  await coat.getByRole("textbox", { name: /^数量/ }).fill("1");
  await coat.getByLabel("金額（円）").fill("5000");

  const listed = await addLine(page, 4);
  await chooseProduct(page, listed, catalogOnly);
  await listed.getByRole("radio", { name: "在庫に入れない" }).check();
  await listed.getByRole("textbox", { name: /^数量/ }).fill("2");
  await listed.getByLabel("金額（円）").fill("300");
  // A none line on an existing Product reads no stock basis and offers no placement.
  await expect(listed.getByLabel("残量確認との前後")).toHaveCount(0);
  await noOverflow(page);

  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "購入を保存" }).click();
  const body = (await sent).postData()!;
  const payload = JSON.parse(body).payload;
  expect(payload).not.toHaveProperty("inventory_states");
  expect(payload.lines.map((line: Fields) => [line.stock_effect, "stock_position" in line, line.quantity])).toEqual([["receive", false, null], ["none", false, 4], ["none", false, 1], ["none", false, 2]]);
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const id = idFrom(page);
  const row = (name: string) => page.getByTestId("purchase-line-row").filter({ hasText: name }).getByTestId("purchase-line-stock");
  await expect(row(`牛乳 ${tag}`)).toContainText("在庫に数量不明の入庫を1件記録");
  await expect(row(`電池 ${tag}`)).toHaveText("在庫には入れていません（購入の記録だけです）");
  await expect(row(`上着 ${tag}`)).toHaveText("衣服・耐久品の購入です。消耗品在庫には加えていません");

  const stored = await facts(page, id);
  expect(active(stored.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 5950 })]);
  expect(active(stored.stock_movements)).toEqual([expect.objectContaining({ quantity: null })]);
  expect((await detail(page, catalogOnly)).state.tracking).toBe("catalog_only");
  // The identical body again replays the stored purchase: one expense, one receipt.
  const replay = await page.request.post("/api/lp2/commands", { data: body, headers: { origin: origin(), "content-type": "application/json" } });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).purchase_id).toBe(id);
  const again = await facts(page, id);
  expect(active(again.transactions)).toHaveLength(1);
  expect(active(again.stock_movements)).toHaveLength(1);
});

test("an observed Product needs an explicit placement from its complete history; two lines share one basis and a cancelled confirmation is a selectable anchor", async ({ page }) => {
  const day = dayAt(1);
  await page.setViewportSize({ width: 390, height: 900 });
  await useSession(page);
  const flour = await newProduct(page, `小麦粉 ${tag}`);
  await observe(page, flour, 5);
  const cancelled = await observe(page, flour, 9);
  await cancelObservation(page, cancelled);
  const before = await detail(page, flour);

  await startPurchase(page, day, `確認の後 ${tag}`);
  const first = lineGroup(page, 1);
  await chooseProduct(page, first, flour);
  await first.getByRole("textbox", { name: /^数量/ }).fill("3");
  await first.getByLabel("金額（円）").fill("300");
  const second = await addLine(page, 2);
  await chooseProduct(page, second, flour);
  await second.getByRole("textbox", { name: /^数量/ }).fill("4");
  await second.getByLabel("金額（円）").fill("400");

  await expect(first.getByTestId("stock-basis")).toContainText("残量確認2件（取消済み1件を含む）");
  await expect(first.getByTestId("stock-basis")).toContainText("この品目の明細2行で共通");
  const position = first.getByLabel("残量確認との前後");
  await expect(position).toHaveValue("");
  await expect(position.locator(`option[value="after:${cancelled}"]`)).toHaveText(/2回目の確認.*（取消済み）の後/);
  // Nothing is chosen for the person: saving now names the missing placements.
  await page.getByRole("button", { name: "購入を保存" }).click();
  await expect(first.getByText("残量確認との前後関係を選んでください。", { exact: false })).toBeVisible();
  await expect(position).toBeFocused();
  await position.selectOption(`after:${cancelled}`);
  await second.getByLabel("残量確認との前後").selectOption("before_first");
  await noOverflow(page);
  await page.setViewportSize({ width: 360, height: 900 });
  await noOverflow(page);

  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "購入を保存" }).click();
  const payload = JSON.parse((await sent).postData()!).payload;
  expect(payload.inventory_states).toEqual([before.state.ref]);
  expect(payload.lines.map((line: Fields) => line.stock_position)).toEqual([{ kind: "after_observation", observation_id: cancelled }, { kind: "before_first" }]);
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const stored = await facts(page, idFrom(page));
  expect(active(stored.stock_movements).map(item => item.quantity).sort()).toEqual([3, 4]);
  const after = await detail(page, flour);
  // One state bump for the whole purchase; after the (cancelled) later anchor adds 3, before-first is historical.
  expect(after.state.ref.revision).toBe(before.state.ref.revision + 1);
  expect(after.projection.current).toMatchObject({ status: "exact" });
  expect(Number(after.projection.current.quantity)).toBe(8);
  expect(after.projection.historical_count).toBe(1);
});

test("a stock change after the decision is refused; typed lines and the placement survive an explicit recheck; a lost answer is retried with the same body", async ({ page }) => {
  const day = dayAt(2);
  await useSession(page);
  const sugar = await newProduct(page, `砂糖 ${tag}`), salt = await newProduct(page, `塩 ${tag}`);
  // A late answer for a Product the line no longer uses must not become its basis.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === "/api/lp2/inventory" && url.searchParams.get("id") === salt, async route => { await gate; await route.continue(); }, { times: 1 });
  await startPurchase(page, day, `比べ直し ${tag}`);
  const line = lineGroup(page, 1);
  await chooseProduct(page, line, salt);
  await chooseProduct(page, line, sugar);
  await line.getByRole("textbox", { name: /^数量/ }).fill("2");
  await line.getByLabel("金額（円）").fill("180");
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認なし");
  const before = await detail(page, sugar);
  release();
  // Never observed: before the first confirmation is the shown default.
  await expect(line.getByLabel("残量確認との前後")).toHaveValue("before_first");

  // Another change confirms the Product after this form read it.
  await observe(page, sugar, 7);
  const refused = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "購入を保存" }).click();
  const first = await refused;
  expect(JSON.parse(first.postData()!).payload.inventory_states).toEqual([before.state.ref]);
  expect((await first.response())!.status()).toBe(409);
  await expect(line.getByText("保存の時点で在庫の状態が変わっていた可能性があります。", { exact: false })).toBeVisible();
  await expect(line.getByRole("textbox", { name: /^数量/ })).toHaveValue("2");
  await expect(line.getByLabel("金額（円）")).toHaveValue("180");
  await expect(line.getByLabel("品目", { exact: true })).toHaveValue(sugar);

  await line.getByRole("button", { name: "最新の在庫の状態と比べる" }).click();
  const comparison = line.getByTestId("stock-compare");
  await expect(comparison).toContainText("読み込んだ時: 今の在庫");
  await expect(comparison).toContainText("残量確認なし");
  await expect(comparison).toContainText("残量確認1件");
  // Until the newer state is adopted the old basis is not sent.
  await page.getByRole("button", { name: "購入を保存" }).click();
  await expect(line.getByText("最新の状態と比べて確認してから保存してください。", { exact: false })).toBeVisible();
  await comparison.getByRole("button", { name: "最新の状態で確かめる" }).click();
  // Now observed: the shown default is gone and an explicit choice is required.
  await expect(line.getByLabel("残量確認との前後")).toHaveValue("");
  await line.getByLabel("残量確認との前後").selectOption("unresolved");

  const latest = await detail(page, sugar);
  const bodies: string[] = [];
  page.on("request", request => { if (isCommand(request)) bodies.push(request.postData()!); });
  await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await page.getByRole("button", { name: "購入を保存" }).click();
  const retry = page.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  await expect(line.getByLabel("残量確認との前後")).toBeDisabled();
  // Stock changes again while the outcome is unknown; the same key still answers with the stored purchase.
  await observe(page, sugar, 3);
  await retry.click();
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(JSON.parse(bodies[0]).payload.inventory_states).toEqual([latest.state.ref]);
  const stored = await facts(page, idFrom(page));
  expect(active(stored.stock_movements)).toHaveLength(1);
  // The receipt committed before the later confirmation, which therefore covers it.
  expect((await detail(page, sugar)).projection.unresolved_count).toBe(0);
});

test("more than 100 confirmations stay reachable and the oldest is a chosen anchor", async ({ page }) => {
  test.setTimeout(300_000);
  const day = dayAt(3);
  await useSession(page);
  const rice = await newProduct(page, `米 ${tag}`);
  const oldest = await observe(page, rice, 1);
  for (let n = 2; n <= 101; n++) await observe(page, rice, n);
  await startPurchase(page, day, `古い確認 ${tag}`);
  const line = lineGroup(page, 1);
  await chooseProduct(page, line, rice);
  await line.getByLabel("金額（円）").fill("2000");
  await line.getByRole("textbox", { name: /^数量/ }).fill("5");
  const position = line.getByLabel("残量確認との前後");
  await expect(position.locator(`option[value="after:${oldest}"]`)).toHaveCount(0);
  await line.getByRole("button", { name: "以前の確認を読み込む（全101件中100件を表示）" }).click();
  await expect(position.locator(`option[value="after:${oldest}"]`)).toHaveText(/^1回目の確認/);
  await expect(line.getByRole("button", { name: /以前の確認を読み込む/ })).toHaveCount(0);
  await position.selectOption(`after:${oldest}`);
  await page.getByRole("button", { name: "購入を保存" }).click();
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const receipt = active((await facts(page, idFrom(page))).stock_movements)[0];
  const movement = await get<{ movement: { position: { kind: string; observation_id: string | null } } }>(page, `/api/lp2/inventory-movements?id=${receipt.id}`);
  expect(movement.movement.position).toMatchObject({ kind: "after_observation", observation_id: oldest });
});

test("correction keeps an observed none line money-only, refuses turning it into a receipt, and an observed receipt purchase offers no correction or cancellation", async ({ page }) => {
  const day = dayAt(4);
  await page.setViewportSize({ width: 390, height: 900 });
  await useSession(page);
  const tea = await newProduct(page, `茶葉 ${tag}`);
  await observe(page, tea, 2);
  const created = await command<{ purchase_id: string }>(page, "purchase.create", { title: `訂正 ${tag}`, purchased_on: day, lines: [
    { product_id: tea, name: `茶葉 ${tag}`, unit: "個", product_kind: "material", quantity: 1, amount: 600, domains: ["food"], stock_effect: "none" },
    { name: `菓子 ${tag}`, unit: "個", product_kind: "material", quantity: null, amount: 200, domains: ["food"], stock_effect: "receive", stock_position: { kind: "unresolved" } },
  ] });
  await page.goto(`/records/purchase/${created.purchase_id}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  const teaLine = page.getByTestId("purchase-line").filter({ has: page.getByTestId("line-product").filter({ hasText: `茶葉 ${tag}` }) });
  await expect(teaLine.getByRole("radio", { name: "在庫に入れない" })).toBeChecked();
  // Turning the observed none line into a receipt is shown as unsupported and is not sent.
  await teaLine.getByRole("radio", { name: "在庫に入れる" }).check();
  await expect(teaLine.getByTestId("stock-correct-refusal")).toBeVisible();
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(teaLine.getByText("訂正では在庫に入れられません", { exact: false }).first()).toBeVisible();
  await teaLine.getByRole("radio", { name: "在庫に入れない" }).check();
  await teaLine.getByLabel("金額（円）").fill("650");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const table = page.getByRole("table", { name: "訂正前と訂正後" });
  // The unedited receipt keeps its stored unresolved placement.
  await expect(table.getByRole("row", { name: /菓子/ })).not.toHaveClass(/lp2-changed/);
  await expect(table.getByRole("row", { name: /菓子/ })).toContainText("残量確認との前後は未確定");
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  const payload = JSON.parse((await sent).postData()!).payload;
  expect(payload.lines.find((line: Fields) => line.product_id === tea)).toMatchObject({ stock_effect: "none", amount: 650 });
  expect(payload.lines.find((line: Fields) => line.product_id === tea)).not.toHaveProperty("stock_position");
  expect(payload.inventory_states).toHaveLength(1);
  expect(payload.inventory_states[0].id).not.toBe((await detail(page, tea)).state.ref.id);
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  expect(active((await facts(page, created.purchase_id)).transactions)).toEqual([expect.objectContaining({ amount: 850 })]);

  // Direct correction and cancellation are withheld; the explicit reconciliation route and refund remain available.
  const received = await command<{ purchase_id: string }>(page, "purchase.create", { title: `確認済み入庫 ${tag}`, purchased_on: day, lines: [
    { product_id: tea, name: `茶葉 ${tag}`, unit: "個", product_kind: "material", quantity: 1, amount: 600, domains: ["food"], stock_effect: "receive", stock_position: { kind: "unresolved" } },
  ], inventory_states: [(await detail(page, tea)).state.ref] });
  await page.goto(`/records/purchase/${received.purchase_id}?${view(day)}`);
  await expect(page.getByTestId("purchase-stock-locked")).toContainText(`茶葉 ${tag}`);
  await expect(page.getByRole("button", { name: "訂正する" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "取消する", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "照合して訂正・取消する", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "返金を記録", exact: true })).toBeVisible();
  await noOverflow(page);
});

test("an expired session while reading a basis keeps the draft and blocks the decision until it is read again", async ({ page }) => {
  const day = dayAt(5);
  await useSession(page);
  const oil = await newProduct(page, `油 ${tag}`);
  await startPurchase(page, day, `期限切れ ${tag}`);
  const line = lineGroup(page, 1);
  await line.getByLabel("金額（円）").fill("500");
  await page.route(url => url.pathname === "/api/lp2/inventory" && url.searchParams.get("id") === oil,
    route => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "unauthenticated" }) }), { times: 1 });
  await chooseProduct(page, line, oil);
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await formLogin(page, password);
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  session = await page.context().cookies();
  // Not "no confirmations": the line says the basis is unknown, and saving is refused on the page.
  await expect(line.getByText("残量確認の有無が分からないため", { exact: false })).toBeVisible();
  await expect(line.getByLabel("金額（円）")).toHaveValue("500");
  await page.getByRole("button", { name: "購入を保存" }).click();
  await expect(line.getByText("在庫の状態を読み込めていません", { exact: false })).toBeVisible();
  await line.getByRole("button", { name: "在庫の状態を読み込み直す" }).click();
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認なし");
  await line.getByRole("textbox", { name: /^数量/ }).fill("1");
  const read = await detail(page, oil);
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "購入を保存" }).click();
  expect(JSON.parse((await sent).postData()!).payload.inventory_states).toEqual([read.state.ref]);
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
});

test("a comparison still being read when the line stops receiving never lands; receiving again reads afresh with usable controls and an explicit comparison is adopted and saved", async ({ page }) => {
  const day = dayAt(6);
  await useSession(page);
  const vinegar = await newProduct(page, `酢 ${tag}`);
  const first = await observe(page, vinegar, 2);
  await startPurchase(page, day, `比べる途中の切り替え ${tag}`);
  const line = lineGroup(page, 1);
  await chooseProduct(page, line, vinegar);
  await line.getByRole("textbox", { name: /^数量/ }).fill("3");
  await line.getByLabel("金額（円）").fill("330");
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認1件");
  await line.getByLabel("残量確認との前後").selectOption(`after:${first}`);

  const stale = await hold(page, vinegar);
  await line.getByRole("button", { name: "最新の在庫の状態と比べる" }).click();
  await stale.reached;
  await expect(line.getByRole("button", { name: "最新の状態を読み込んでいます…" })).toBeDisabled();
  // Away from receiving and back while the comparison is out: the Product is read again from the start.
  await line.getByRole("radio", { name: "在庫に入れない" }).check();
  await expect(line.getByTestId("stock-basis")).toHaveCount(0);
  await line.getByRole("radio", { name: "在庫に入れる" }).check();
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認1件");
  const compare = line.getByRole("button", { name: "最新の在庫の状態と比べる" });
  await expect(compare).toBeEnabled();
  await expect(line.getByLabel("品目", { exact: true })).toHaveValue(vinegar);
  await expect(line.getByRole("textbox", { name: /^数量/ })).toHaveValue("3");
  await expect(line.getByLabel("金額（円）")).toHaveValue("330");
  // Changing the effect cleared the placement; nothing is chosen for the person.
  await expect(line.getByLabel("残量確認との前後")).toHaveValue("");

  // Another change confirms the Product; the abandoned comparison then reads it, but its answer is not shown.
  const second = await observe(page, vinegar, 6);
  await heldAnswered(page, vinegar, stale.release);
  await expect(line.getByTestId("stock-compare")).toHaveCount(0);
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認1件");
  await expect(compare).toBeEnabled();

  await compare.click();
  const comparison = line.getByTestId("stock-compare");
  await expect(comparison.getByText("読み込んだ時:", { exact: false })).toContainText("残量確認1件");
  await expect(comparison.getByText("最新:", { exact: false })).toContainText("残量確認2件");
  await comparison.getByRole("button", { name: "最新の状態で確かめる" }).click();
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認2件");
  await line.getByLabel("残量確認との前後").selectOption(`after:${second}`);

  const latest = await detail(page, vinegar);
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "購入を保存" }).click();
  const payload = JSON.parse((await sent).postData()!).payload;
  expect(payload.inventory_states).toEqual([latest.state.ref]);
  expect(payload.lines).toEqual([expect.objectContaining({ product_id: vinegar, quantity: 3, amount: 330, stock_effect: "receive", stock_position: { kind: "after_observation", observation_id: second } })]);
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const stored = await facts(page, idFrom(page));
  expect(active(stored.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 330 })]);
  expect(active(stored.stock_movements)).toEqual([expect.objectContaining({ product_id: vinegar, quantity: 3 })]);
  const after = await detail(page, vinegar);
  expect(after.state.ref.revision).toBe(latest.state.ref.revision + 1);
  expect(after.projection.current).toMatchObject({ status: "exact" });
  expect(Number(after.projection.current.quantity)).toBe(9);
});

test("another login during a delayed comparison abandons it; the comparison can be asked again and the late answer neither lands nor ends the newer reading", async ({ page }) => {
  const day = dayAt(7);
  await useSession(page);
  const miso = await newProduct(page, `味噌 ${tag}`), soy = await newProduct(page, `醤油 ${tag}`);
  await startPurchase(page, day, `比べる途中の再ログイン ${tag}`);
  const line = lineGroup(page, 1);
  await chooseProduct(page, line, miso);
  await line.getByRole("textbox", { name: /^数量/ }).fill("2");
  await line.getByLabel("金額（円）").fill("420");
  await expect(line.getByTestId("stock-basis")).toContainText("残量確認なし");

  const late = await hold(page, miso);
  await line.getByRole("button", { name: "最新の在庫の状態と比べる" }).click();
  await late.reached;
  const reading = line.getByRole("button", { name: "最新の状態を読み込んでいます…" });
  await expect(reading).toBeDisabled();
  // Another line's read finds the session expired; logging in again starts another session.
  await page.route(url => url.pathname === "/api/lp2/inventory" && url.searchParams.get("id") === soy,
    route => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "unauthenticated" }) }), { times: 1 });
  const other = await addLine(page, 2);
  await chooseProduct(page, other, soy);
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await formLogin(page, password);
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  session = await page.context().cookies();

  // The reading begun before the login no longer holds the line: it can be compared again at once.
  const compare = line.getByRole("button", { name: "最新の在庫の状態と比べる" });
  await expect(compare).toBeEnabled();
  await expect(line.getByLabel("品目", { exact: true })).toHaveValue(miso);
  await expect(line.getByRole("textbox", { name: /^数量/ })).toHaveValue("2");
  await expect(line.getByLabel("金額（円）")).toHaveValue("420");
  const confirmed = await observe(page, miso, 5);
  const newer = await hold(page, miso);
  await compare.click();
  await newer.reached;
  await expect(reading).toBeDisabled();
  // The abandoned answer, which already sees the confirmation, arrives first: not shown, and the newer reading stays busy.
  await heldAnswered(page, miso, late.release);
  await expect(line.getByTestId("stock-compare")).toHaveCount(0);
  await expect(reading).toBeDisabled();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  newer.release();
  const comparison = line.getByTestId("stock-compare");
  await expect(comparison.getByText("読み込んだ時:", { exact: false })).toContainText("残量確認なし");
  await expect(comparison.getByText("最新:", { exact: false })).toContainText("残量確認1件");
  await comparison.getByRole("button", { name: "最新の状態で確かめる" }).click();
  await expect(line.getByLabel("残量確認との前後")).toHaveValue("");
  await line.getByLabel("残量確認との前後").selectOption(`after:${confirmed}`);

  // The read refused before the login is retried explicitly under the new one.
  await other.getByRole("button", { name: "在庫の状態を読み込み直す" }).click();
  await expect(other.getByTestId("stock-basis")).toContainText("残量確認なし");
  await other.getByRole("textbox", { name: /^数量/ }).fill("1");
  await other.getByLabel("金額（円）").fill("280");

  const misoLatest = await detail(page, miso), soyRead = await detail(page, soy);
  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "購入を保存" }).click();
  const payload = JSON.parse((await sent).postData()!).payload;
  expect(payload.inventory_states).toHaveLength(2);
  expect(payload.inventory_states).toEqual(expect.arrayContaining([misoLatest.state.ref, soyRead.state.ref]));
  expect(payload.lines).toEqual([
    expect.objectContaining({ product_id: miso, quantity: 2, amount: 420, stock_effect: "receive", stock_position: { kind: "after_observation", observation_id: confirmed } }),
    expect.objectContaining({ product_id: soy, quantity: 1, amount: 280, stock_effect: "receive", stock_position: { kind: "before_first" } }),
  ]);
  await openSaved(page, /\/records\/purchase\/[0-9a-f-]{36}\?/);
  const stored = await facts(page, idFrom(page));
  expect(active(stored.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 700 })]);
  expect(active(stored.stock_movements).map(item => [item.product_id, item.quantity])).toEqual(expect.arrayContaining([[miso, 2], [soy, 1]]));
  expect(active(stored.stock_movements)).toHaveLength(2);
  const after = await detail(page, miso);
  expect(after.state.ref.revision).toBe(misoLatest.state.ref.revision + 1);
  expect(Number(after.projection.current.quantity)).toBe(7);
});
