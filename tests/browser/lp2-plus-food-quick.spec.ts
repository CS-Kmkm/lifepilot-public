import { expect, test, type Locator, type Page } from "@playwright/test";
import { measure } from "./burden";
import { apiLogin } from "./login";

// #231 B07 close-out: 食事をすばやく記録 in 「＋」 (記録を追加). The same food.record after /api/lp2/food-preview as the food
// screen's panel (tests/browser/lp2-food-quick.spec.ts), reached from another page and from the food screen itself.
interface Ref { type: string; id: string; revision: number }
type Entry = { id: string; title: string; status: string; plan_id: string | null; fulfilled_by: { id: string }[]; items: { kind: string; description?: string }[] };
const tag = Math.random().toString(36).slice(2, 8);
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
const foodUrl = () => `/domains/food?from=${today()}&to=${today()}&tz=Asia%2FTokyo`;
const unresolved = { kind: "unresolved" };
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const result = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(result.status(), await result.text()).toBe(200);
  return result.json();
}
async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json();
}
const previewRequest = (page: Page, data: object) => page.request.post("/api/lp2/food-preview", { data, headers: { origin: origin() } });
async function record(page: Page, content: object) {
  const preview = await previewRequest(page, content);
  expect(preview.status(), await preview.text()).toBe(200);
  return (await command<{ entry_id: string }>(page, "food.record", { ...content, expected_revisions: ((await preview.json()) as { refs: Ref[] }).refs })).entry_id;
}
const product = async (page: Page, name: string, product_kind: "prepared" | "material") => (await command<{ product_id: string }>(page, "product.create", { name, unit: "食", product_kind, domains: ["food"] })).product_id;
function foodCommands(page: Page) {
  const sent: string[] = [];
  page.on("request", request => {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/lp2/commands") return;
    const body = request.postDataJSON() as { kind: string };
    if (body.kind.startsWith("food.")) sent.push(body.kind);
  });
  return sent;
}
const plus = (page: Page) => page.getByRole("button", { name: "記録を追加" }).filter({ visible: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "記録を追加" });
/** Opens 「＋」 and its 食事をすばやく記録 fold. */
async function openQuickFood(page: Page) {
  await plus(page).click();
  const fold = dialog(page).getByTestId("quick-food");
  await fold.locator("summary").click();
  await expect(fold.getByRole("region", { name: "今日の献立", exact: true })).toBeVisible();
  return fold;
}
/** A quick start inside one source, opening 「ほかにN件」 when other specs filled the first rows. */
async function quick(fold: Locator, source: string, name: string) {
  const area = fold.getByRole("region", { name: source, exact: true });
  const button = area.getByRole("button", { name, exact: true }), more = area.locator("summary");
  await expect(button.or(more).first()).toBeVisible();
  if (!(await button.count())) await more.click();
  await expect(button).toBeVisible();
  return button;
}
const savedNotice = (page: Page, title: string) => page.getByTestId("lp2-saved").getByRole("link", { name: `「${title}」を開く`, exact: true });

test("from another page, a known plan is cooked in one click with no field and no navigation, and 「＋」 closes", async ({ page }) => {
  test.setTimeout(120000);
  await apiLogin(page, origin());
  const rice = await product(page, `米-${tag}`, "material"), curry = await product(page, `カレー-${tag}`, "prepared");
  const title = `＋献立-${tag}`;
  const planId = await record(page, { kind: "plan", title, occurred_on: today(), ingredients: [{ product_id: rice, quantity: 2, position: unresolved }], outputs: [{ product_id: curry, quantity: 3, position: unresolved }] });
  await page.goto("/home");
  await expect(page.locator("#lp2-main h1").first()).toBeVisible();
  const fold = await openQuickFood(page);
  const start = await quick(fold, "今日の献立", `「${title}」を調理として記録`);
  const before = page.url();
  const counts = await measure(page, "plus-quick-known-plan-counts.json", ["food.record"], async () => {
    await start.click();
    await expect(savedNotice(page, title)).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 0, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  // B07-05: the person stays on the page; the notice opens the entry on the food screen.
  expect(page.url()).toBe(before);
  await expect(dialog(page)).toHaveCount(0);
  const href = await savedNotice(page, title).getAttribute("href");
  expect(new URL(href!, origin()).pathname).toBe("/domains/food");
  const plan = await get<Entry>(page, `/api/lp2/food?id=${planId}`);
  expect(plan.fulfilled_by).toHaveLength(1);
});

test("a new name eaten out takes one field and one confirmation from 「＋」; 詳しく入力 opens the full form with that name", async ({ page }) => {
  await apiLogin(page, origin());
  const name = `＋外食-${tag}`;
  await page.goto("/home");
  let fold = await openQuickFood(page);
  const field = fold.getByLabel("外食・惣菜の名前", { exact: true });
  const counts = await measure(page, "plus-quick-new-name-counts.json", ["food.record"], async () => {
    await field.fill(name);
    await fold.getByRole("button", { name: "名前だけで記録", exact: true }).click();
    await expect(savedNotice(page, name)).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 1, confirmations: 1, page_transitions: 0 });
  // B07-03: 詳しく入力 carries the typed name into the food screen's full form; nothing is saved on the way.
  const sent = foodCommands(page);
  const detailed = `＋詳しく-${tag}`;
  fold = await openQuickFood(page);
  await fold.getByLabel("外食・惣菜の名前", { exact: true }).fill(detailed);
  await fold.getByRole("button", { name: "詳しく入力", exact: true }).click();
  await expect(page).toHaveURL(/\/domains\/food\?/);
  await expect(page.locator("#food-title")).toHaveValue(detailed);
  expect(sent).toEqual([]);
});

test("on the food screen a 「＋」 record refreshes the quick list, a stale start is refused, and 変えて記録 opens the form in place", async ({ page }) => {
  test.setTimeout(120000);
  await apiLogin(page, origin());
  const rice = await product(page, `米2-${tag}`, "material"), curry = await product(page, `カレー2-${tag}`, "prepared");
  const title = `二重-${tag}`;
  const content = { kind: "plan", title, occurred_on: today(), ingredients: [{ product_id: rice, quantity: 2, position: unresolved }], outputs: [{ product_id: curry, quantity: 3, position: unresolved }] };
  const planId = await record(page, content);
  await page.goto(foodUrl());
  const panel = page.getByRole("region", { name: "すばやく記録", exact: true });
  await expect(await quick(panel, "今日の献立", `「${title}」を調理として記録`)).toBeVisible();
  // B07-02: recorded from 「＋」 while the food screen is shown, the plan leaves the screen's own quick list.
  const fold = await openQuickFood(page);
  await (await quick(fold, "今日の献立", `「${title}」を調理として記録`)).click();
  await expect(savedNotice(page, title)).toBeVisible();
  await expect(panel.getByRole("button", { name: `「${title}」を調理として記録`, exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "この期間の献立" }).getByRole("listitem").filter({ hasText: title }).getByText("実施を記録済み")).toBeVisible();
  // ACC-02: a start shown before that save is refused by the server; nothing more uses the ingredient.
  const stale = { kind: "cooking", title, occurred_on: today(), plan_id: planId, ingredients: content.ingredients, outputs: content.outputs, plan_fulfilled_by: [] };
  expect((await previewRequest(page, stale)).status()).toBe(409);
  const uses = await get<{ items: { movement_kind: string; status: string }[] }>(page, `/api/lp2/inventory-movements?product_id=${rice}`);
  expect(uses.items.filter(row => row.status === "active" && row.movement_kind === "use")).toHaveLength(1);
  // B07-03 on the shown food screen: 変えて記録 from 「＋」 opens the full form here with the source's content.
  const staple = `＋定番-${tag}`;
  await record(page, { kind: "preset", title: staple, occurred_on: null, items: [{ kind: "external", description: `日替わり-${tag}`, quantity: null, unit: null }] });
  await page.reload();
  const again = await openQuickFood(page);
  const area = again.getByRole("region", { name: "外食・惣菜（名称のみ）", exact: true });
  const change = area.getByRole("button", { name: `「${staple}」を変えて記録`, exact: true });
  if (!(await change.isVisible())) await area.locator("summary").click();
  await change.click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator("#food-title")).toHaveValue(staple);
});

test("a pick whose stock needs review saves nothing in 「＋」 and hands over to the food screen", async ({ page }) => {
  await apiLogin(page, origin());
  const low = await product(page, `＋残り1-${tag}`, "material");
  const impact = await get<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${low}&value_kind=exact&quantity=1`);
  await command(page, "inventory.observation.record_current", { product_id: low, value: { kind: "exact", quantity: 1 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const short = `＋足りない-${tag}`;
  await record(page, { kind: "preset", title: short, occurred_on: null, items: [{ kind: "stock", product_id: low, quantity: 3, position: unresolved }] });
  const sent = foodCommands(page);
  await page.goto("/home");
  const fold = await openQuickFood(page);
  await (await quick(fold, "定番・レシピ", `「${short}」を摂取として記録`)).click();
  const review = fold.getByTestId("quick-food-review");
  await expect(review).toContainText(`「${short}」はまだ記録していません`);
  expect(sent).toEqual([]);
  // The dialog stays open and the hand-off link goes to the food screen.
  await expect(dialog(page)).toBeVisible();
  await review.getByRole("link", { name: "食事の画面で確認して記録", exact: true }).click();
  await expect(page).toHaveURL(/\/domains\/food/);
  expect(sent).toEqual([]);
});
