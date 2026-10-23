import { expect, test, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import type { InventoryDetailDto } from "../../src/contracts/lp2-inventory";

// LP2 purchase actions (refund, correction against a purchase that moved on, an expired session
// while entering) against a fresh synthetic server (LIFEPILOT_TEST_ORIGIN) whose LP2 database is a
// dedicated synthetic test database. Every story writes to its own far-future purchase date with a
// run tag and asserts values read back from the canonical APIs, so period totals are isolated per run.
// The login limiter admits 10 attempts a minute: the stories share one session kept in memory (one
// API login), and only the expiry story signs in again through the UI.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2091, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const view = (from: string, to = from, extra = "") => `from=${from}&to=${to}&tz=${encodeURIComponent(zone)}${extra}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const minus = "−";

async function signIn(page: Page) {
  const field = page.getByLabel("パスワード", { exact: true });
  await expect(field).toBeVisible({ timeout: 30_000 });
  await field.fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  const limited = page.getByRole("alert").filter({ hasText: "少し待って" });
  await expect(field.or(limited)).toBeHidden({ timeout: 30_000 }).catch(async () => {
    throw new Error(await limited.isVisible() ? "login is rate limited: run this spec on a fresh synthetic server" : "login did not complete");
  });
}
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
/** Signs this page's context in with the session shared by the stories. */
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
}

type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface Line { id: string; status: string; product_id: string; name: string; unit: string; product_kind: string; quantity: number | null; amount: number; domains: string[] }
interface Facts {
  purchase: { id: string; title: string; purchased_on: string | null; status: string };
  lines: Line[];
  transactions: { id: string; purchase_id: string; status: string; kind: string; amount: number; refund_of: string | null }[];
  allocations: { id: string; status: string; transaction_id: string; purchase_line_id: string; refund_of_allocation_id: string | null; amount: number }[];
  stock_movements: { id: string; status: string; product_id: string; purchase_line_id: string; quantity: number }[];
  refs: Ref[];
}
interface Totals { total: number; all_domains_total: number; named: { by_domain: Fields }; unresolved: { total: number } }
interface Resources {
  purchases: { items: { id: string; title: string }[] };
  money: { dated: { totals: Totals } };
  inventory: { items: { product_id: string; stock: { recorded: { known_delta: string } } }[] };
}
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
const resources = (page: Page, day: string, extra = "") => api<Resources>(page, `/api/lp2/resources?${view(day, day, extra)}&limit=100`);
const facts = (page: Page, id: string) => api<Facts>(page, `/api/lp2/purchases?id=${id}`);
const active = <T extends { status: string }>(items: T[]) => items.filter(item => item.status === "active");
/** Setup and the "other" change, through the same authenticated Command endpoint the UI uses. */
async function command(page: Page, kind: string, payload: Fields): Promise<{ purchase_id: string; transaction_id: string }> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), kind).toBe(200);
  return response.json();
}
const line = (name: string, unit: string, quantity: number | null, amount: number, domains: string[]) => ({ name, unit, product_kind: "material", quantity, amount, domains });
/** The Command input of an active line, reusing its Product by id. */
const sameLine = (fact: Line, amount: number) => ({ product_id: fact.product_id, ...line(fact.name, fact.unit, fact.quantity, amount, fact.domains) });
const idFrom = (page: Page) => uuid.exec(new URL(page.url()).pathname)![0];
const isCommand = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands";
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}
async function press(page: Page, target: Locator, key: "Enter" | "Space") {
  await target.focus();
  await page.keyboard.press(key);
}
const lineGroup = (page: Page, n: number) => page.getByRole("group", { name: `明細${n}`, exact: true });
const quantityField = (group: Locator) => group.getByRole("textbox", { name: /^数量/ });
/** A correction line by its chosen Product's text (the select options of every line list every Product). */
const lineWithProduct = (page: Page, name: string) => page.getByTestId("purchase-line").filter({ has: page.getByTestId("line-product").filter({ hasText: name }) });

test("a food-only partial refund by line keeps the purchase and its stock, lowers food spend only, and ends correction and cancellation", async ({ page }) => {
  const day = dayAt(0);
  const title = `返金 ${tag}`, food = `鶏肉 ${tag}`, supply = `ゴミ袋 ${tag}`;
  await page.setViewportSize({ width: 390, height: 900 });
  await useSession(page);
  const created = await command(page, "purchase.create", { title, purchased_on: day, lines: [line(food, "パック", 2, 800, ["food"]), line(supply, "袋", 1, 200, ["household"])] });
  const id = created.purchase_id;
  const before = await facts(page, id);
  const foodLine = active(before.lines).find(item => item.name === food)!, supplyLine = active(before.lines).find(item => item.name === supply)!;
  const foodAllocation = active(before.allocations).find(item => item.purchase_line_id === foodLine.id)!;
  const expense = active(before.transactions).find(item => item.kind === "expense")!;

  await page.goto(`/records/purchase/${id}?${view(day)}`);
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,000円");
  // Correction is the primary action; refund is secondary; cancellation is destructive and placed apart.
  const correct = page.getByRole("button", { name: "訂正する" });
  const refund = page.getByRole("button", { name: "返金を記録", exact: true });
  const cancel = page.getByRole("button", { name: "取消する", exact: true });
  await expect(correct).toHaveClass(/lp2-primary/);
  await expect(refund).not.toHaveClass(/lp2-primary/);
  await expect(cancel).toHaveClass(/lp2-danger/);
  await expect(correct.locator("xpath=..").getByRole("button", { name: "取消する" })).toHaveCount(0);
  const related = page.getByRole("navigation", { name: "この購入の関連画面" });
  await expect(related.getByRole("link", { name: "金銭で見る" })).toBeVisible();
  await expect(related.locator(".lp2-button")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await refund.click();
  await expect(page.getByRole("heading", { name: "返金を記録" })).toBeVisible();
  await page.getByLabel(`${food}（返金できる額 800円）`, { exact: true }).fill("300");
  await expect(page.getByLabel(`${supply}（返金できる額 200円）`, { exact: true })).toHaveValue("");
  await expect(page.getByTestId("refund-total")).toHaveText("返金の合計: 300円");
  await page.getByRole("button", { name: "返金内容を確認" }).click();
  const diff = page.getByRole("table", { name: "記録する返金" });
  const foodRow = diff.getByRole("row", { name: new RegExp(food) });
  await expect(foodRow).toContainText("返金できる額 800円");
  await expect(foodRow).toContainText("返金 300円");
  await expect(diff.getByRole("row", { name: new RegExp(supply) })).toHaveCount(0);

  const sent = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "返金を記録する" }).click();
  const refundBody = (await sent).postData()!;
  expect(JSON.parse(refundBody)).toMatchObject({ kind: "transaction.refund", payload: { transaction_id: expense.id, amount: 300, allocations: [{ allocation_id: foodAllocation.id, amount: 300 }] } });
  await expect(page.getByText("返金を記録しました。", { exact: false })).toBeVisible();

  // Direct replacement/cancellation stays closed; the separate reconciliation flow preserves refund lineage.
  expect(idFrom(page)).toBe(id);
  await expect(page.getByTestId("purchase-refund")).toHaveText(`${minus}300円`);
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,000円");
  await expect(page.getByTestId("purchase-locked")).toContainText("返金額を保って訂正できます。");
  await expect(page.getByTestId("purchase-locked")).toContainText("購入の取消では返金も取り消します。");
  await expect(page.getByRole("button", { name: "照合して訂正・取消する", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "訂正する" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "取消する", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "返金を記録", exact: true })).toBeVisible();
  await expect(page.getByTestId("purchase-line-row").filter({ hasText: food })).toContainText("在庫に2パックを記録");

  const after = await facts(page, id);
  expect(after.purchase).toMatchObject({ id, status: "active" });
  const refunds = active(after.transactions).filter(item => item.kind === "refund");
  expect(refunds).toEqual([expect.objectContaining({ purchase_id: id, amount: 300, refund_of: expense.id })]);
  // The refund's allocation points at the food line's original allocation; nothing targets the household line.
  expect(active(after.allocations).filter(item => item.refund_of_allocation_id !== null)).toEqual([
    expect.objectContaining({ transaction_id: refunds[0].id, purchase_line_id: foodLine.id, refund_of_allocation_id: foodAllocation.id, amount: 300 }),
  ]);
  expect(active(after.allocations).some(item => item.purchase_line_id === supplyLine.id && item.refund_of_allocation_id !== null)).toBe(false);
  // Lines and stock are unchanged by a refund.
  expect(active(after.lines).map(item => item.id).sort()).toEqual(active(before.lines).map(item => item.id).sort());
  expect(active(after.stock_movements)).toEqual(active(before.stock_movements));

  // The exact request body again (same operation key) replays the stored refund; it is not recorded twice.
  const replay = await page.request.post("/api/lp2/commands", { data: refundBody, headers: { origin: origin(), "content-type": "application/json" } });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).transaction_id).toBe(refunds[0].id);
  expect(active((await facts(page, id)).transactions).filter(item => item.kind === "refund")).toHaveLength(1);
  // The Command rule the page explained: a refunded purchase cannot be corrected.
  const refused = await page.request.post("/api/lp2/commands", {
    data: { kind: "purchase.correct", payload: { operation_key: crypto.randomUUID(), purchase_id: id, title, purchased_on: day, lines: [sameLine(foodLine, 800), sameLine(supplyLine, 200)], expected_revisions: after.refs } },
    headers: { origin: origin() },
  });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).code).toBe("purchase_conflict");

  const read = await resources(page, day);
  expect(read.money.dated.totals).toMatchObject({ total: 700, all_domains_total: 700, named: { by_domain: { food: 500, household: 200 } }, unresolved: { total: 0 } });
  expect((await resources(page, day, "&domains=food")).money.dated.totals).toMatchObject({ total: 500, all_domains_total: 700 });
  expect((await resources(page, day, "&domains=household")).money.dated.totals).toMatchObject({ total: 200, all_domains_total: 700 });
  // A refund never changes stock: the recorded change of each receipt is unchanged.
  // The overview is paged across every Product, independently of this purchase's date. Read the exact ledgers.
  expect((await api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${foodLine.product_id}`)).projection.recorded.known_delta).toBe("2");
  expect((await api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${supplyLine.product_id}`)).projection.recorded.known_delta).toBe("1");

  // Money shows the canonical total, the refund as its own entry linking to the source, and the breakdown on request.
  await page.goto(`/manage/money?${view(day)}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("700円");
  const entries = page.getByTestId("money-dated-entries").getByTestId("transaction-row");
  await expect(entries).toHaveCount(2);
  const refundEntry = entries.filter({ has: page.locator(".lp2-badge", { hasText: "返金" }) });
  await expect(refundEntry).toHaveCount(1);
  await expect(refundEntry.getByRole("link", { name: title })).toHaveAttribute("href", new RegExp(`^/records/purchase/${id}\\?`));
  // No unresolved amount: it is not a headline figure, but its zero stays in the named details.
  await expect(page.getByTestId("money-dated-unresolved")).toBeHidden();
  await expect(page.getByTestId("money-dated-unresolved")).toHaveText("0円");
  // The dated section comes first; each section has its own details.
  await press(page, page.getByText("内訳（領域別・口座）").first(), "Enter");
  await expect(page.getByTestId("money-dated-domain-food")).toBeVisible();
  await expect(page.getByTestId("money-dated-domain-food")).toHaveText("500円");
  await expect(page.getByTestId("money-dated-domain-household")).toHaveText("200円");
  await expectNoHorizontalOverflow(page);
  // With a Domain filter the amount without a Domain is a visible figure outside the selected total.
  await page.goto(`/manage/money?${view(day, day, "&domains=food")}`);
  await expect(page.getByTestId("money-dated-total")).toHaveText("500円");
  await expect(page.getByTestId("money-dated-all")).toHaveText("700円");
  await expect(page.getByTestId("money-dated-unresolved")).toBeVisible();
  await expect(page.getByTestId("money-dated-unresolved")).toHaveText("0円");
  await expectNoHorizontalOverflow(page);
});

test("a correction sent with the refs it started from is refused after another change, then re-compared with the latest and saved without losing the typed change", async ({ page }) => {
  const day = dayAt(1);
  const title = `比べ直し ${tag}`, renamed = `比べ直し後 ${tag}`, food = `人参 ${tag}`, supply = `布巾 ${tag}`;
  await useSession(page);
  const created = await command(page, "purchase.create", { title, purchased_on: day, lines: [line(food, "本", 3, 800, ["food"]), line(supply, "枚", 1, 200, ["household"])] });
  const id = created.purchase_id;
  const original = await facts(page, id);
  const foodLine = active(original.lines).find(item => item.name === food)!, supplyLine = active(original.lines).find(item => item.name === supply)!;

  await page.goto(`/records/purchase/${id}?${view(day)}`);
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,000円");
  await page.getByRole("button", { name: "訂正する" }).click();
  const titleField = page.getByLabel("購入の名前（店名など）");
  await titleField.fill(renamed);
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  const table = page.getByRole("table", { name: "訂正前と訂正後" });
  await expect(table.getByRole("row", { name: /購入の名前/ })).toContainText(renamed);

  // Another authenticated request corrects the same purchase from the same refs this page started from (food 800 -> 900).
  await command(page, "purchase.correct", { purchase_id: id, title, purchased_on: day, lines: [sameLine(foodLine, 900), sameLine(supplyLine, 200)], expected_revisions: original.refs });
  const other = await facts(page, id);
  expect(active(other.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 1100 })]);

  // This page still sends its frozen refs: the server refuses them, and nothing is overwritten.
  const first = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  const refusedRequest = await first;
  expect(JSON.parse(refusedRequest.postData()!).payload.expected_revisions).toEqual(original.refs.map(({ type, id: ref, revision }) => ({ type, id: ref, revision })));
  const refusedResponse = (await refusedRequest.response())!;
  expect(refusedResponse.status()).toBe(409);
  expect((await refusedResponse.json()).code).toBe("revision_conflict");
  const conflict = page.getByRole("alert").filter({ hasText: "ほかの操作でこの記録が変わっています" });
  await expect(conflict).toBeVisible();
  expect(await facts(page, id)).toEqual(other);

  // Reading the latest names the other change and refuses to send the old comparison.
  await conflict.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,100円");
  const moved = page.getByRole("alert").filter({ hasText: "操作を始めた後にほかの操作で変更されました" });
  await expect(moved).toBeVisible();
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toBeDisabled();
  await moved.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(moved).toHaveCount(0);

  // Re-compared with the latest: the typed name is kept, and saving now would undo the other change (900 -> 800).
  await expect(table.getByRole("row", { name: /購入の名前/ })).toContainText(title);
  await expect(table.getByRole("row", { name: /購入の名前/ })).toContainText(renamed);
  const paid = table.getByRole("row", { name: /支払い/ });
  await expect(paid).toContainText("1,100円");
  await expect(paid).toContainText("1,000円");
  // Regression: a line replaced by the other correction is compared with its replacement, not shown as removed and re-added.
  const foodRow = table.getByRole("row", { name: new RegExp(food) });
  await expect(foodRow).toHaveCount(1);
  await expect(foodRow).toContainText("900円");
  await expect(foodRow).toContainText("800円");
  await expect(table.getByRole("row", { name: /追加する明細/ })).toHaveCount(0);
  await expect(table.getByText("（この明細を削除）")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "この内容で訂正" })).toBeEnabled();

  // Back to the input: the typed correction is still there; keep the other change's amount, then compare again.
  await page.getByRole("button", { name: "入力に戻る" }).click();
  await expect(titleField).toHaveValue(renamed);
  const foodInput = lineWithProduct(page, food);
  await expect(foodInput.getByLabel("金額（円）")).toHaveValue("800");
  await foodInput.getByLabel("金額（円）").fill("900");
  // The other correction also replaced receipts. Recompare and explicitly adopt each Product's
  // newer stock basis before sending the preserved draft; purchase refs alone are not enough.
  for (const input of [foodInput, lineWithProduct(page, supply)]) {
    await input.getByRole("button", { name: "最新の在庫の状態と比べる", exact: true }).click();
    await input.getByRole("button", { name: "最新の状態で確かめる", exact: true }).click();
  }
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(table.getByRole("row", { name: /購入の名前/ })).toHaveClass(/lp2-changed/);
  await expect(table.getByRole("row", { name: /支払い/ })).not.toHaveClass(/lp2-changed/);
  await expect(foodRow).not.toHaveClass(/lp2-changed/);

  const second = page.waitForRequest(isCommand);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  expect(JSON.parse((await second).postData()!).payload.expected_revisions).toEqual(other.refs.map(({ type, id: ref, revision }) => ({ type, id: ref, revision })));
  await expect(page.getByText("訂正しました。", { exact: false })).toBeVisible();
  await expect(page.getByRole("heading", { name: new RegExp(renamed), level: 1 })).toBeVisible();
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,100円");
  expect(idFrom(page)).toBe(id);

  const saved = await facts(page, id);
  expect(saved.purchase).toMatchObject({ id, title: renamed, status: "active" });
  expect(active(saved.transactions)).toEqual([expect.objectContaining({ kind: "expense", amount: 1100 })]);
  expect(active(saved.lines).map(item => ({ product_id: item.product_id, amount: item.amount })).sort((a, b) => a.amount - b.amount))
    .toEqual([{ product_id: supplyLine.product_id, amount: 200 }, { product_id: foodLine.product_id, amount: 900 }]);
  expect(saved.lines.filter(item => item.status === "cancelled")).toHaveLength(4);
  expect((await resources(page, day)).money.dated.totals).toMatchObject({ total: 1100, named: { by_domain: { food: 900, household: 200 } } });
});

test("at 360px a line keeps its required fields open and optional choices behind summaries; the draft survives an expired session and saves once", async ({ page }) => {
  const day = dayAt(2);
  const title = `期限切れ ${tag}`, item = `電球 ${tag}`;
  await page.setViewportSize({ width: 360, height: 800 });
  await useSession(page);
  await page.goto(`/records/purchase/new?${view(day, day, "&domains=household")}`);
  await expect(page.getByRole("heading", { name: "買った物と金額を記録" })).toBeVisible();
  const first = lineGroup(page, 1);
  const domainsToggle = first.getByTestId("line-domains-toggle");
  // The prefilled Domain is named in the closed summary; the optional chips are not laid out until asked for.
  await expect(domainsToggle).toHaveText("領域: 家事");
  await expect(first.getByRole("checkbox", { name: "家事" })).toBeHidden();
  await expect(first.getByTestId("line-kind-toggle")).toHaveText("種類: そのまま使う物（食材・日用品）");
  // Required fields and "unknown quantity" are open, readable and at least 44px tall.
  await expect(first.getByLabel("品目", { exact: true })).toBeVisible();
  await expect(first.getByRole("checkbox", { name: "数量が分からない" })).toBeVisible();
  for (const field of [first.getByLabel("品名", { exact: true }), quantityField(first), first.getByLabel("単位", { exact: true }), first.getByLabel("金額（円）")]) {
    await expect(field).toBeVisible();
    expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  // One empty line was about 1100px tall at 390px before the optional choices were folded.
  expect((await first.boundingBox())!.height).toBeLessThan(760);
  await expectNoHorizontalOverflow(page);

  await page.getByLabel("購入の名前（店名など）").fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await first.getByLabel("品名", { exact: true }).fill(item);
  await press(page, first.getByRole("checkbox", { name: "数量が分からない" }), "Space");
  await expect(quantityField(first)).toBeDisabled();
  await first.getByLabel("金額（円）").fill("480");
  // Domains by keyboard: open, add one, close. Nothing typed is reset, and the summary names both.
  await press(page, domainsToggle, "Enter");
  await expect(first.getByRole("checkbox", { name: "家事" })).toBeChecked();
  await press(page, first.getByRole("checkbox", { name: "衣服" }), "Space");
  await press(page, domainsToggle, "Enter");
  await expect(first.getByRole("checkbox", { name: "衣服" })).toBeHidden();
  await expect(domainsToggle).toHaveText("領域: 家事・衣服");
  await expect(page.getByTestId("purchase-total-preview")).toHaveText("入力した金額の合計: 480円");
  const save = page.getByRole("button", { name: "購入を保存" });
  expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expectNoHorizontalOverflow(page);

  const kept = async () => {
    await expect(page.getByLabel("購入の名前（店名など）")).toHaveValue(title);
    await expect(first.getByLabel("品名", { exact: true })).toHaveValue(item);
    await expect(first.getByLabel("金額（円）")).toHaveValue("480");
    await expect(first.getByRole("checkbox", { name: "数量が分からない" })).toBeChecked();
    await expect(domainsToggle).toHaveText("領域: 家事・衣服");
  };
  await page.context().clearCookies();
  await save.click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await kept();
  await signIn(page);
  await expect(page.getByText("ログインの有効期限が切れたため、保存していません。")).toBeVisible();
  await kept();
  await save.click();
  await expect(page).toHaveURL(/\/records\/purchase\/[0-9a-f-]{36}\?/);
  const id = idFrom(page);
  await expect(page.getByTestId("purchase-line-row")).toContainText("数量不明");

  const stored = await facts(page, id);
  expect(stored.purchase).toMatchObject({ title, purchased_on: day, status: "active" });
  expect(active(stored.lines)).toEqual([expect.objectContaining({ name: item, quantity: null, amount: 480, domains: ["household", "wardrobe"] })]);
  // One owned receipt of explicitly unknown magnitude, never a zero.
  expect(active(stored.stock_movements)).toEqual([expect.objectContaining({ quantity: null })]);
  expect((await resources(page, day)).purchases.items.filter(entry => entry.title === title)).toHaveLength(1);
});

for (const existingReceipt of [true, false]) test(`a stock observation after ${existingReceipt ? "existing-receipt" : "new-receipt"} correction preview refuses saving and lets the person discard the draft to reach reconciliation`, async ({ page }) => {
  await useSession(page);
  const day = dayAt(existingReceipt ? 3 : 4), title = `残量確認の競合 ${existingReceipt ? "既存" : "新規"} ${tag}`, renamed = `入力を保持 ${tag}`, item = `洗剤の競合 ${tag}`;
  const created = await command(page, "purchase.create", { title, purchased_on: day, lines: [{ ...line(item, "本", 3, 600, ["household"]), stock_effect: existingReceipt ? "receive" : "none" }] });
  const id = created.purchase_id, original = await facts(page, id), productId = active(original.lines)[0].product_id;
  expect(active(original.stock_movements)).toHaveLength(existingReceipt ? 1 : 0);
  await page.goto(`/records/purchase/${id}?${view(day)}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("購入の名前（店名など）", { exact: true }).fill(renamed);
  if (!existingReceipt) await lineGroup(page, 1).getByRole("radio", { name: "在庫に入れる", exact: true }).check();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const comparison = page.getByRole("table", { name: "訂正前と訂正後", exact: true });
  await expect(comparison.getByRole("row", { name: /購入の名前/ })).toContainText(renamed);

  // A real later observation makes plain replacement unsafe after the person reviewed the correction.
  const impact = await api<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${productId}&value_kind=exact&quantity=3`);
  await command(page, "inventory.observation.record_current", { product_id: productId, value: { kind: "exact", quantity: 3 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const observed = await api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${productId}`);
  expect(observed.projection.current).toMatchObject({ status: "exact", quantity: "3" });
  expect(await facts(page, id)).toEqual(original);

  const response = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/lp2/commands");
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  const refused = await response;
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "inventory_reconciliation_required" });
  const notice = page.getByTestId("purchase-reconciliation-refused");
  await expect(notice).toBeVisible();
  expect(await facts(page, id)).toEqual(original);
  expect(await api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${productId}`)).toEqual(observed);

  const reload = notice.getByRole("button", { name: "入力を閉じて最新を読み込む", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await reload.click();
  await expect(comparison).toBeVisible();
  await expect(comparison.getByRole("row", { name: /購入の名前/ })).toContainText(renamed);
  await expect(reload).toBeVisible();
  expect(await facts(page, id)).toEqual(original);
  expect(await api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${productId}`)).toEqual(observed);

  page.once("dialog", dialog => dialog.accept());
  await reload.click();
  await expect(comparison).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole("button", { name: "照合して訂正・取消する", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(title);
  expect(await facts(page, id)).toEqual(original);
  expect(await api<InventoryDetailDto>(page, `/api/lp2/inventory?id=${productId}`)).toEqual(observed);
});

test("a paid total below the lines is a discount shared by the lines, kept by an untouched correction", async ({ page }) => {
  const day = dayAt(3), title = `値引きのある買い物 ${tag}`;
  await useSession(page);
  await page.goto(`/records/purchase/new?${view(day)}`);
  await page.getByLabel("購入の名前（店名など）").fill(title);
  await page.getByLabel("日付", { exact: true }).fill(day);
  const first = lineGroup(page, 1);
  await first.getByLabel("品名", { exact: true }).fill(`食材 ${tag}`);
  await quantityField(first).fill("1");
  await first.getByLabel("金額（円）").fill("1000");
  // The optional field stays folded until asked for; the running total explains what the difference does.
  const paid = page.getByLabel("支払った合計（円・任意）");
  await expect(paid).toBeHidden();
  await page.getByText("税・手数料・値引きがあるとき", { exact: true }).click();
  await paid.fill("950");
  await expect(page.getByTestId("purchase-total-preview")).toContainText("値引き 50円を明細の金額の比で配分");
  await page.getByRole("button", { name: "購入を保存" }).click();
  await expect(page).toHaveURL(/\/records\/purchase\/[0-9a-f-]{36}/);
  await expect(page.getByTestId("purchase-expense")).toHaveText("950円");
  await expect(page.getByTestId("purchase-line-total")).toContainText("1,000円");
  const id = /\/records\/purchase\/([0-9a-f-]{36})/.exec(page.url())![1];
  const facts = await api<{ transactions: { amount: number }[]; allocations: { amount: number; status: string }[] }>(page, `/api/lp2/purchases?id=${id}`);
  expect(facts.transactions.map(t => t.amount)).toEqual([950]);
  expect(facts.allocations.filter(a => a.status === "active").map(a => a.amount)).toEqual([950]);
  // A correction opens with the stored total, so saving it untouched keeps the discount.
  await page.getByRole("button", { name: "訂正する" }).click();
  await expect(page.getByLabel("支払った合計（円・任意）")).toHaveValue("950");
});

test("a refund of a taxed purchase returns the lines and the tax outside them", async ({ page }) => {
  const day = dayAt(4);
  await useSession(page);
  const { purchase_id: id } = await command(page, "purchase.create", { title: `税込みの買い物 ${tag}`, purchased_on: day, paid_total: 1080,
    lines: [{ name: `日用品 ${tag}`, unit: "個", product_kind: "material", quantity: 1, amount: 1000, domains: ["household"], stock_effect: "none" }] });
  await page.goto(`/records/purchase/${id}?${view(day)}`);
  await expect(page.getByTestId("purchase-expense")).toHaveText("1,080円");
  await page.getByRole("button", { name: "返金を記録", exact: true }).click();
  await page.getByLabel(/^日用品 .*（返金できる額 1,000円）$/).fill("1000");
  await page.getByLabel("明細に配分していない金額（税・手数料など。返金できる額 80円）").fill("80");
  await expect(page.getByTestId("refund-total")).toHaveText("返金の合計: 1,080円");
  await page.getByRole("button", { name: "返金内容を確認" }).click();
  await page.getByRole("button", { name: "返金を記録する" }).click();
  await expect(page.getByText("返金を記録しました。", { exact: false })).toBeVisible();
  const facts = await api<{ transactions: { kind: string; amount: number; status: string }[] }>(page, `/api/lp2/purchases?id=${id}`);
  expect(facts.transactions.filter(t => t.status === "active" && t.kind === "refund").map(t => t.amount)).toEqual([1080]);
});
