import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { measure } from "./burden";
import { apiLogin } from "./login";

// #223 B07: すばやく記録 on /domains/food. Every quick record is one food.record after /api/lp2/food-preview, on the same page.
interface Ref { type: string; id: string; revision: number }
type Entry = { id: string; title: string; status: string; ref: Ref; plan_id: string | null; recipe_snapshot: { id: string } | null; nutrition: unknown; activity: unknown; movement_ids: string[]; items: { kind: string; description?: string; quantity: unknown }[]; allocation: { produced: string | null; consumed: string | null; remaining: string | null } | null };
const tag = Math.random().toString(36).slice(2, 8);
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
const foodUrl = () => `/domains/food?from=${today()}&to=${today()}&tz=Asia%2FTokyo`;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const result = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(result.status(), await result.text()).toBe(200);
  return result.json();
}
async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json();
}
async function preview(page: Page, data: object): Promise<{ refs: Ref[]; acknowledgement: string | null }> {
  const response = await page.request.post("/api/lp2/food-preview", { data, headers: { origin: origin() } });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}
/** Records food content through the API exactly as the form does: preview, then food.record with its refs. */
async function record(page: Page, content: object) {
  return (await command<{ entry_id: string }>(page, "food.record", { ...content, expected_revisions: (await preview(page, content)).refs })).entry_id;
}
const product = async (page: Page, name: string, product_kind: "prepared" | "material") => (await command<{ product_id: string }>(page, "product.create", { name, unit: "食", product_kind, domains: ["food"] })).product_id;
const unresolved = { kind: "unresolved" };
/** Counts the food Commands the browser sends, to prove that nothing is saved before the person's confirmation. */
function foodCommands(page: Page) {
  const sent: { kind: string; operation_key: string }[] = [];
  page.on("request", request => {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/lp2/commands") return;
    const body = request.postDataJSON() as { kind: string; payload: { operation_key: string } };
    if (body.kind.startsWith("food.")) sent.push({ kind: body.kind, operation_key: body.payload.operation_key });
  });
  return sent;
}
async function open(page: Page) {
  await page.goto(foodUrl());
  const panel = page.getByRole("region", { name: "すばやく記録", exact: true });
  await expect(panel).toBeVisible();
  return panel;
}
/** A quick start inside one source, opening 「ほかにN件」 when earlier specs filled the first rows. */
async function quick(panel: Locator, source: string, name: string) {
  const area = panel.getByRole("region", { name: source, exact: true });
  const button = area.getByRole("button", { name, exact: true }), more = area.locator("summary");
  await expect(button.or(more).first()).toBeVisible();
  if (!(await button.count())) await more.click();
  await expect(button).toBeVisible();
  return button;
}
/** #231 B05/B06: when the pressed control goes away (閉じる, やめる, 最新の内容を読み込む) focus moves to the panel heading. */
const expectHeadingFocused = (page: Page) => expect(page.locator("#food-quick-title")).toBeFocused();
const saved = (panel: Locator, title: string, kind: string) => panel.getByRole("status").filter({ hasText: `「${title}」を${kind}として記録しました。` });
async function savedEntry(page: Page, panel: Locator) {
  const href = await panel.getByRole("link", { name: "記録を開いて訂正・取消", exact: true }).getAttribute("href");
  const id = new URL(href!, origin()).searchParams.get("entry")!;
  return get<Entry>(page, `/api/lp2/food?id=${id}`);
}

test("a known plan is cooked in one click on the same page, and 3 cooked − 1 eaten leaves 2 without a second ingredient use", async ({ page }) => {
  test.setTimeout(120000);
  await apiLogin(page, origin());
  const rice = await product(page, `米-${tag}`, "material"), curry = await product(page, `カレー-${tag}`, "prepared");
  const title = `献立-${tag}`;
  const planId = await record(page, { kind: "plan", title, occurred_on: today(), ingredients: [{ product_id: rice, quantity: 3, position: unresolved }], outputs: [{ product_id: curry, quantity: 3, position: unresolved }], items: [{ kind: "stock", product_id: curry, quantity: 1, position: unresolved }] });
  const panel = await open(page);
  const start = await quick(panel, "今日の献立", `「${title}」を調理として記録`);
  const before = page.url();
  const counts = await measure(page, "quick-known-plan-counts.json", ["food.record"], async () => {
    await start.click();
    await expect(saved(panel, title, "調理")).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 0, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  expect(page.url()).toBe(before);
  const cooking = await savedEntry(page, panel);
  expect(cooking).toMatchObject({ title, plan_id: planId, activity: null });
  // ACC-02: the same-time serving is eaten from this cooking; the ingredient is used once.
  expect(cooking.allocation).toEqual({ produced: "3", consumed: "1", remaining: "2" });
  const uses = await get<{ items: { movement_kind: string; status: string }[] }>(page, `/api/lp2/inventory-movements?product_id=${rice}`);
  expect(uses.items.filter(row => row.status === "active" && row.movement_kind === "use")).toHaveLength(1);
  const stock = await get<{ projection: { recorded: { known_delta: string } } }>(page, `/api/lp2/inventory?id=${curry}`);
  expect(Number(stock.projection.recorded.known_delta)).toBe(2);
  // The carried-out plan leaves the quick list; the week shows it as carried out.
  await expect(panel.getByRole("button", { name: `「${title}」を調理として記録`, exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "この期間の献立" }).getByRole("listitem").filter({ hasText: title }).getByText("実施を記録済み")).toBeVisible();
  // Undo: the saved record opens in place and is cancelled with its movements after the usual impact check.
  await panel.getByRole("link", { name: "記録を開いて訂正・取消", exact: true }).click();
  const detail = page.getByRole("region", { name: "食事の詳細" });
  await detail.getByRole("button", { name: "取消・使用終了の影響を確認", exact: true }).click();
  await detail.getByRole("button", { name: /^(確認した内容で|在庫への影響を確認したうえで)取消・使用終了$/ }).click();
  await expect(detail.getByText(/· 取消・使用終了$/)).toBeVisible();
  expect((await get<Entry>(page, `/api/lp2/food?id=${cooking.id}`)).status).toBe("cancelled");
  const after = await get<{ items: { movement_kind: string; status: string }[] }>(page, `/api/lp2/inventory-movements?product_id=${rice}`);
  expect(after.items.filter(row => row.status === "active" && row.movement_kind === "use")).toHaveLength(0);
});

test("a staple eaten out takes no field and a new one only its name, each one confirmation with nutrition left unknown", async ({ page }) => {
  await apiLogin(page, origin());
  const staple = `社食-${tag}`;
  const presetId = await record(page, { kind: "preset", title: staple, occurred_on: null, items: [{ kind: "external", description: `日替わり-${tag}`, quantity: null, unit: null }] });
  const panel = await open(page);
  const start = await quick(panel, "外食・惣菜（名称のみ）", `「${staple}」を摂取として記録`);
  const stapleCounts = await measure(page, "quick-staple-eating-out-counts.json", ["food.record"], async () => {
    await start.click();
    await expect(saved(panel, staple, "摂取")).toBeVisible();
  });
  expect(stapleCounts).toMatchObject({ input_fields: 0, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  const eaten = await savedEntry(page, panel);
  expect(eaten).toMatchObject({ title: staple, recipe_snapshot: { id: presetId }, nutrition: null, activity: null, movement_ids: [] });

  const name = `駅前の定食-${tag}`;
  const newCounts = await measure(page, "quick-new-eating-out-counts.json", ["food.record"], async () => {
    await panel.getByLabel("外食・惣菜の名前", { exact: true }).fill(name);
    await panel.getByRole("button", { name: "名前だけで記録", exact: true }).click();
    await expect(saved(panel, name, "摂取")).toBeVisible();
  });
  expect(newCounts).toMatchObject({ input_fields: 1, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  const named = await savedEntry(page, panel);
  expect(named).toMatchObject({ title: name, nutrition: null, activity: null, movement_ids: [], items: [{ kind: "external", description: name, quantity: null }] });
  // The name field is empty again for the next meal; 詳しく入力 opens the full form with the name kept.
  await expect(panel.getByLabel("外食・惣菜の名前", { exact: true })).toHaveValue("");
  await panel.getByLabel("外食・惣菜の名前", { exact: true }).fill(`詳しく-${tag}`);
  await panel.getByRole("button", { name: "詳しく入力", exact: true }).click();
  const form = page.getByRole("region", { name: "食事を入力" });
  await expect(form.getByLabel("食事・料理の名前", { exact: true })).toHaveValue(`詳しく-${tag}`);
  await expect(form.getByLabel("食べた内容", { exact: true })).toHaveValue(`詳しく-${tag}`);
  await expect(form.getByRole("group", { name: "時間の記録", exact: true }).getByRole("radio", { name: "記録しない", exact: true })).toBeChecked();
});

test("a stale plan is refused before saving, and a shortage waits for an explicit confirmation", async ({ page }) => {
  test.setTimeout(120000);
  await apiLogin(page, origin());
  const sent = foodCommands(page);
  const title = `更新される献立-${tag}`;
  const plan = { kind: "plan", title, occurred_on: today(), items: [{ kind: "external", description: "弁当", quantity: null, unit: null }] };
  const planId = await record(page, plan);
  const panel = await open(page);
  const start = await quick(panel, "今日の献立", `「${title}」を摂取として記録`);
  // The plan changes after it is shown: the quick record is refused by the preview, never saved against the old version.
  const shown = await get<Entry>(page, `/api/lp2/food?id=${planId}`);
  const changed = { ...plan, note: "量を増やす" };
  const reviewed = await preview(page, { ...changed, action: "correct", entry_id: planId, basis_refs: [shown.ref] });
  await command(page, "food.correct", { ...changed, entry_id: planId, expected_revisions: reviewed.refs, impact_acknowledgement: reviewed.acknowledgement });
  const before = sent.length;
  await start.click();
  await expect(panel.getByRole("alert").filter({ hasText: "更新されています" })).toBeVisible();
  expect(sent.length).toBe(before);
  await panel.getByRole("button", { name: "最新の内容を読み込む", exact: true }).click();
  await expectHeadingFocused(page);
  await (await quick(panel, "今日の献立", `「${title}」を摂取として記録`)).click();
  await expect(saved(panel, title, "摂取")).toBeVisible();
  await panel.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(saved(panel, title, "摂取")).toHaveCount(0);
  await expectHeadingFocused(page);
  expect(sent.slice(before).map(s => s.kind)).toEqual(["food.record"]);

  // A preset eats 3 from a stock observed at exactly 1: the before/after is shown and nothing is sent until confirmed.
  const low = await product(page, `残り1-${tag}`, "material");
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${low}&value_kind=exact&quantity=1`);
  await command(page, "inventory.observation.record_current", { product_id: low, value: { kind: "exact", quantity: 1 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const short = `足りない定番-${tag}`;
  await record(page, { kind: "preset", title: short, occurred_on: null, items: [{ kind: "stock", product_id: low, quantity: 3, position: unresolved }] });
  await page.reload();
  const review = panel.getByRole("region", { name: "すばやく記録の確認" });
  const pending = sent.length;
  await (await quick(panel, "定番・レシピ", `「${short}」を摂取として記録`)).click();
  await expect(review.getByTestId("food-quick-stock").getByText("在庫が足りません")).toBeVisible();
  await expect(review.getByText("使う量 3食", { exact: false })).toBeVisible();
  await review.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(review).toHaveCount(0);
  await expectHeadingFocused(page);
  expect(sent.length).toBe(pending);
  await (await quick(panel, "定番・レシピ", `「${short}」を摂取として記録`)).click();
  await review.getByRole("button", { name: /^(確認した内容で記録|在庫への影響を確認したうえで記録)$/ }).click();
  await expect(saved(panel, short, "摂取")).toBeVisible();
  expect(sent.slice(pending).map(s => s.kind)).toEqual(["food.record"]);
  expect((await savedEntry(page, panel)).movement_ids).toHaveLength(1);
});

test("a quick record whose answer is lost is resent with the same operation key and saved once", async ({ page }) => {
  await apiLogin(page, origin());
  const sent = foodCommands(page);
  const name = `再送-${tag}`;
  const panel = await open(page);
  await panel.getByLabel("外食・惣菜の名前", { exact: true }).fill(name);
  // The server stores the send; the browser then loses its answer, so the outcome is unknown until resent.
  await page.route(url => url.pathname === "/api/lp2/commands", async route => { await route.fetch(); await route.abort("failed"); }, { times: 1 });
  await panel.getByRole("button", { name: "名前だけで記録", exact: true }).click();
  await panel.getByRole("button", { name: "同じ操作で再試行", exact: true }).click();
  await expect(saved(panel, name, "摂取")).toBeVisible();
  expect(sent.map(s => s.kind)).toEqual(["food.record", "food.record"]);
  expect(sent[1].operation_key).toBe(sent[0].operation_key);
  const intakes = await get<{ items: Entry[] }>(page, `/api/lp2/food?kind=intake&status=all&from=${today()}&to=${today()}&limit=100`);
  expect(intakes.items.filter(item => item.title === name)).toHaveLength(1);
});

test("the quick panel has no serious accessibility violations and fits 360 pixels", async ({ page }) => {
  await apiLogin(page, origin());
  await record(page, { kind: "preset", title: `幅の確認-${tag}`, occurred_on: null, items: [{ kind: "external", description: "定食", quantity: null, unit: null }] });
  await page.setViewportSize({ width: 360, height: 820 });
  const panel = await open(page);
  await expect(panel.getByText(/候補を読み込んでいます…/)).toHaveCount(0);
  const result = await new AxeBuilder({ page }).include("[data-testid=food-quick-panel]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.filter(v => v.impact === "serious" || v.impact === "critical").map(v => v.id)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
