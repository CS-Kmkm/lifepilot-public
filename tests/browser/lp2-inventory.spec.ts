import { expect, test, type BrowserContext, type Page, type Request } from "@playwright/test";

// LP2 Stock specialist screens against a synthetic server (LIFEPILOT_TEST_ORIGIN) whose LP2 database is a
// dedicated synthetic test database. Setup and "other" changes go through the same authenticated Command and
// Query endpoints the UI uses; the only interceptions are intentional network failures after the server
// already received a Command. Every story names its Products with a run tag and searches by it, so the counts
// it asserts are its own. The stories share one API login; only the expiry story signs in through the UI.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface Detail { product: { id: string; name: string }; state: { tracking: string; revision: number }; refs: Ref[]; movement_count: number; observation_count: number; projection: { current: { status: string; quantity: string | null } } }
interface Movement { id: string; status: string; quantity: string | null; supersedes_id: string | null; superseded_by_id: string | null; receipt: { purchase_id: string } | null }
interface Listing<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }

const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
}
async function signIn(page: Page) {
  const field = page.getByLabel("パスワード", { exact: true });
  await expect(field).toBeVisible({ timeout: 30_000 });
  await field.fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(field).toBeHidden({ timeout: 30_000 });
}
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function command<T = Fields>(page: Page, kind: string, payload: Fields): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return response.json();
}
const product = (page: Page, name: string, patch: Fields = {}) =>
  command<{ product_id: string }>(page, "product.create", { name, unit: "個", product_kind: "material", domains: ["food"], tracking: "tracked", ...patch }).then(result => result.product_id);
const detailOf = (page: Page, id: string) => api<Detail>(page, `/api/lp2/inventory?id=${id}`);
const movementsOf = (page: Page, id: string) => api<Listing<Movement>>(page, `/api/lp2/inventory-movements?product_id=${id}&limit=100`);
/** Another actor records a movement through the public Command with the current refs. */
async function otherMovement(page: Page, id: string, kind: string, quantity: number) {
  const detail = await detailOf(page, id);
  await command(page, "inventory.movement.record", { expected_revisions: detail.refs.map(({ type, id, revision }) => ({ type, id, revision })), movements: [{ product_id: id, movement_kind: kind, quantity, position: { kind: "before_first" }, occurred_on: null }] });
}
const isCommand = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands";
function commandBodies(page: Page): string[] {
  const bodies: string[] = [];
  page.on("request", request => { if (isCommand(request)) bodies.push(request.postData()!); });
  return bodies;
}
async function loseNextAnswer(page: Page) {
  await page.route(url => url.pathname === "/api/lp2/commands", async route => { await route.fetch(); await route.abort("failed"); }, { times: 1 });
}
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}
async function expectUniqueIds(page: Page) {
  const duplicates = await page.evaluate(() => {
    const seen = new Map<string, number>();
    for (const element of document.querySelectorAll("[id]")) seen.set(element.id, (seen.get(element.id) ?? 0) + 1);
    return [...seen].filter(([, count]) => count > 1).map(([id]) => id);
  });
  expect(duplicates, `duplicate ids at ${page.url()}`).toEqual([]);
}
const movementRow = (page: Page, id: string) => page.locator(`[data-testid="movement-row"][data-movement-id="${id}"]`);
const current = (page: Page) => page.getByTestId("stock-current");
/** The announced result of a saved action takes focus (ActionMessage). */
async function expectResult(page: Page, text: RegExp | string, id = "stock-message") {
  const message = page.locator(`#${id}`);
  await expect(message).toBeFocused();
  await expect(message).toContainText(text);
}

/** ObservationRecordPanel: preview, explicit affirmation, save. */
async function confirmCurrent(page: Page, amount: string) {
  await page.getByRole("button", { name: "今の残量を確認", exact: true }).click();
  const panel = page.getByTestId("stock-observe");
  await expect(panel.getByRole("heading", { name: "今の残量を確認" })).toBeFocused();
  await panel.getByRole("radio", { name: "数で確認" }).check();
  await panel.getByLabel("残っている数量（個）").fill(amount);
  await panel.getByRole("button", { name: "在庫への影響を確認" }).click();
  await expect(panel.getByRole("heading", { name: "この確認で在庫がどう変わるか" })).toBeFocused();
  await expect(panel.getByTestId("impact")).toBeVisible();
  const save = panel.getByRole("button", { name: "この残量で記録" });
  await expect(save).toBeDisabled();
  await panel.getByRole("checkbox", { name: /^これまでに記録した入出庫は/ }).check();
  return { panel, save };
}

test("a standalone Product: confirm 10, use 3 after it, correct the use to 2 (7 → 8), with no money and both instances kept", async ({ page }) => {
  const name = `米 ${tag}`;
  await useSession(page);
  const bodies = commandBodies(page);
  await page.goto(`/manage/inventory?q=${encodeURIComponent(tag)}`);
  await expect(page.getByRole("heading", { name: "在庫", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "品目を登録" }).click();
  const create = page.getByTestId("stock-create");
  await expect(create.getByRole("heading", { name: "品目を登録" })).toBeFocused();
  await create.getByRole("button", { name: "この内容で登録" }).click();
  await expect(create.getByText("どんな物かを選んでください。")).toBeVisible();
  await create.getByLabel("品名", { exact: true }).fill(name);
  await create.getByLabel("単位", { exact: true }).fill("個");
  await create.getByRole("radio", { name: /^そのまま使う物/ }).check();
  await create.getByRole("radio", { name: /^在庫を管理する/ }).check();
  await create.getByRole("checkbox", { name: "食事" }).check();
  await create.getByRole("button", { name: "この内容で登録" }).click();
  await expectResult(page, `「${name}」を登録しました。`, "stock-created");
  await page.getByRole("link", { name: "登録した品目を開く" }).click();
  await expect(page).toHaveURL(new RegExp(`/manage/inventory/${uuid.source}\\?`));
  const id = uuid.exec(page.url())![0];
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await expect(current(page)).toHaveText("不明（残量の確認がありません）");
  await expect(page.getByTestId("movement-history").getByText("入出庫の記録はまだありません。")).toBeVisible();

  const first = await confirmCurrent(page, "10");
  await first.save.click();
  await expectResult(page, "今の残量を記録しました。");
  await expect(current(page)).toHaveText("10個");

  await page.getByRole("button", { name: "入出庫を記録", exact: true }).click();
  const record = page.getByTestId("stock-movement");
  await record.getByRole("radio", { name: /^使用/ }).check();
  await record.getByLabel("数量（個）").fill("3");
  await record.getByRole("radio", { name: /^ある残量確認の後/ }).check();
  const anchor = record.getByLabel("どの残量確認の後ですか");
  await expect(anchor.locator("option")).toHaveCount(2);
  await anchor.selectOption({ index: 1 });
  await record.getByRole("button", { name: "この内容で記録" }).click();
  await expectResult(page, "使用を記録しました。");
  await expect(current(page)).toHaveText("7個");

  const used = (await movementsOf(page, id)).items[0];
  const row = movementRow(page, used.id);
  await expect(row).toContainText("1回目の残量確認の後");
  await row.getByRole("button", { name: "訂正", exact: true }).click();
  const correct = page.getByTestId("stock-movement-correct");
  await expect(correct.getByRole("heading", { name: "入出庫を訂正" })).toBeFocused();
  await correct.getByLabel("数量（個）").fill("2");
  await correct.getByRole("button", { name: "在庫への影響を確認" }).click();
  const table = correct.getByRole("table", { name: "入出庫の訂正の影響" });
  await expect(table.getByRole("row", { name: /^今の在庫/ })).toContainText("7個");
  await expect(table.getByRole("row", { name: /^今の在庫/ })).toContainText("8個");
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expectResult(page, "入出庫を訂正しました。");
  await expect(current(page)).toHaveText("8個");

  const history = (await movementsOf(page, id)).items;
  const successor = history.find(item => item.supersedes_id === used.id)!;
  expect(history.find(item => item.id === used.id)).toMatchObject({ status: "cancelled", superseded_by_id: successor.id });
  expect(successor).toMatchObject({ status: "active", quantity: "2" });
  await expect(movementRow(page, used.id)).toContainText("訂正で置き換え済み");
  await movementRow(page, used.id).getByRole("button", { name: "訂正後の記録を見る" }).click();
  await expect(movementRow(page, successor.id)).toBeFocused();
  // No purchase, payment or receive was invented.
  expect(bodies.map(body => JSON.parse(body).kind)).toEqual(["product.create", "inventory.observation.record_current", "inventory.movement.record", "inventory.movement.replace"]);

  await expectUniqueIds(page);
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalOverflow(page);
  }
  await page.getByRole("link", { name: "← 戻る" }).click();
  await expect(page).toHaveURL(/\/manage\/inventory\?/);
  await expectNoHorizontalOverflow(page);
});

test("a changed basis between preview and save is refused with the input kept, then rechecked explicitly", async ({ page }) => {
  await useSession(page);
  const id = await product(page, `変化 ${tag}`);
  await page.goto(`/manage/inventory/${id}`);
  const { panel, save } = await confirmCurrent(page, "4");
  await otherMovement(page, id, "receive", 1);
  await save.click();
  await expect(panel.getByTestId("stale-refusal")).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(panel.getByLabel("入力した内容")).toContainText("4個");
  expect((await detailOf(page, id)).observation_count).toBe(0);
  await panel.getByRole("button", { name: "最新の状態で影響を確認し直す" }).click();
  await expect(panel.getByTestId("impact-recompared")).toBeVisible();
  await expect(save).toBeDisabled();
  await panel.getByRole("checkbox", { name: /^これまでに記録した入出庫は/ }).check();
  await save.click();
  await expectResult(page, "今の残量を記録しました。");
  await expect(current(page)).toHaveText("4個");
});

test("a lost answer locks the movement and the same-key resend stores it exactly once", async ({ page }) => {
  await useSession(page);
  const id = await product(page, `再送 ${tag}`);
  await page.goto(`/manage/inventory/${id}`);
  await page.getByRole("button", { name: "入出庫を記録", exact: true }).click();
  const record = page.getByTestId("stock-movement");
  await record.getByRole("radio", { name: /^使用/ }).check();
  await record.getByLabel("数量（個）").fill("2");
  await record.getByRole("radio", { name: /^最初の残量確認より前/ }).check();
  const bodies = commandBodies(page);
  await loseNextAnswer(page);
  await record.getByRole("button", { name: "この内容で記録" }).click();
  const retry = record.getByRole("button", { name: "同じ操作で再試行" });
  await expect(retry).toBeVisible();
  await expect(record.getByLabel("数量（個）")).toBeDisabled();
  await expect(page.getByRole("button", { name: "今の残量を確認", exact: true })).toBeDisabled();
  await retry.click();
  await expectResult(page, "使用を記録しました。");
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect((await detailOf(page, id)).movement_count).toBe(1);
  // Without a confirmation the use is recorded change, not a negative balance.
  await expect(current(page)).toHaveText("不明（残量の確認がありません）");
  await expect(page.getByTestId("stock-recorded")).toHaveText("−2個");
  await expect(page.getByTestId("stock-opening")).toContainText("分かりません");
});

test("cancelling a confirmation falls back to the earlier base; cancelling an actual movement restores that base", async ({ page }) => {
  test.setTimeout(120_000); // Also run in next dev, where initial route compilation is part of the story.
  await useSession(page);
  const id = await product(page, `取消 ${tag}`);
  const observe = async (quantity: number) => {
    const impact = await api<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${id}&value_kind=exact&quantity=${quantity}`);
    return command<{ observation_id: string }>(page, "inventory.observation.record_current", { product_id: id, value: { kind: "exact", quantity }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  };
  const first = await observe(10);
  const later = await observe(7);
  await page.goto(`/manage/inventory/${id}`);
  await expect(current(page)).toHaveText("7個");
  const observation = page.locator(`[data-testid="observation-row"][data-observation-id="${later.observation_id}"]`);
  await observation.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByTestId("impact")).toBeVisible();
  await page.getByRole("button", { name: "取消を確定する", exact: true }).click();
  await expect(current(page)).toHaveText("10個");
  await expect(observation).toHaveAttribute("data-status", "cancelled");
  const basis = await detailOf(page, id);
  const anchor = await api<{ observation: { ref: Ref } }>(page, `/api/lp2/inventory-observations?id=${first.observation_id}`);
  await command(page, "inventory.movement.record", { expected_revisions: [...basis.refs, anchor.observation.ref], movements: [{ product_id: id, movement_kind: "use", quantity: 2, position: { kind: "after_observation", observation_id: first.observation_id }, occurred_on: null }] });
  await page.reload();
  await expect(current(page)).toHaveText("8個");
  const movement = (await movementsOf(page, id)).items.find(item => item.status === "active")!;
  await movementRow(page, movement.id).getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByTestId("impact")).toBeVisible();
  await page.getByRole("button", { name: "取消を確定する", exact: true }).click();
  await expect(current(page)).toHaveText("10個");
  await expect(movementRow(page, movement.id)).toHaveAttribute("data-status", "cancelled");
});

test("an in-flight impact interrupted by another login becomes retryable and its old answer cannot confirm an observation", async ({ page }) => {
  await useSession(page);
  const id = await product(page, `影響の再確認 ${tag}`);
  let expireHistory!: () => void, releaseImpact!: () => void, releaseFresh!: () => void;
  const historyGate = new Promise<void>(resolve => { expireHistory = resolve; });
  const impactGate = new Promise<void>(resolve => { releaseImpact = resolve; });
  const freshGate = new Promise<void>(resolve => { releaseFresh = resolve; });
  let impactRequests = 0, firstAcknowledgement = "";
  const historyMatch = (url: URL) => url.pathname === "/api/lp2/inventory-movements" && url.searchParams.get("product_id") === id;
  const impactMatch = (url: URL) => url.pathname === "/api/lp2/inventory-impact" && url.searchParams.get("action") === "observation.record_current";
  // StrictMode may start two effect requests: hold every matching request, not just the abandoned first.
  await page.route(historyMatch, async route => {
    await historyGate;
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ code: "UNAUTHENTICATED", message: "ログインしてください。" }) });
  });
  await page.route(impactMatch, async route => {
    const number = ++impactRequests;
    const response = await route.fetch();
    if (number === 1) firstAcknowledgement = (await response.json()).acknowledgement;
    await (number === 1 ? impactGate : freshGate);
    await route.fulfill({ response });
  });
  await page.goto(`/manage/inventory/${id}`);
  await page.getByRole("button", { name: "今の残量を確認", exact: true }).click();
  const panel = page.getByTestId("stock-observe");
  await panel.getByRole("radio", { name: "数で確認", exact: true }).check();
  await panel.getByLabel("残っている数量（個）").fill("8");
  const sent = page.waitForRequest(request => new URL(request.url()).pathname === "/api/lp2/inventory-impact");
  await panel.getByRole("button", { name: "在庫への影響を確認", exact: true }).click();
  await sent;
  expireHistory();
  await expect(page.getByLabel("パスワード", { exact: true })).toBeVisible();
  await page.unroute(historyMatch);
  await signIn(page);
  const retry = page.getByRole("button", { name: "もう一度影響を確認する", exact: true });
  await expect(retry).toBeVisible();
  // Distinguish the obsolete preview from the retry's basis, using a real concurrent actual.
  await otherMovement(page, id, "receive", 2);
  const oldAnswered = page.waitForResponse(response => impactMatch(new URL(response.url())));
  releaseImpact();
  await (await oldAnswered).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(retry).toBeVisible();
  await expect(page.getByRole("button", { name: "この残量で記録", exact: true })).toHaveCount(0);
  const freshRequest = page.waitForRequest(request => impactMatch(new URL(request.url())));
  const freshResponse = page.waitForResponse(response => impactMatch(new URL(response.url())));
  await retry.click();
  await freshRequest;
  await expect(page.getByRole("button", { name: "この残量で記録", exact: true })).toHaveCount(0);
  releaseFresh();
  const fresh = await (await freshResponse).json() as { refs: Ref[]; acknowledgement: string };
  expect(impactRequests).toBe(2);
  expect(fresh.acknowledgement).not.toBe(firstAcknowledgement);
  await page.unroute(impactMatch);
  await expect(page.getByTestId("impact")).toBeVisible();
  const save = page.getByRole("button", { name: "この残量で記録", exact: true });
  await expect(save).toBeDisabled();
  await panel.getByRole("checkbox", { name: /^これまでに記録した入出庫は/ }).check();
  const saving = page.waitForRequest(isCommand);
  await save.click();
  const payload = JSON.parse((await saving).postData()!).payload;
  expect(payload.expected_revisions).toEqual(fresh.refs.map(({ type, id, revision }) => ({ type, id, revision })));
  expect(payload.impact_acknowledgement).toBe(fresh.acknowledgement);
  expect(payload.value).toEqual({ kind: "exact", quantity: 8 });
  await expect(current(page)).toHaveText("8個");
  session = await page.context().cookies();
});

test("a purchase-owned receipt offers its purchase, not generic correction or cancellation", async ({ page }) => {
  await useSession(page);
  const title = `購入 ${tag}`;
  const { purchase_id: purchaseId } = await command<{ purchase_id: string }>(page, "purchase.create", { title, purchased_on: null,
    lines: [{ name: `牛乳 ${tag}`, unit: "本", product_kind: "material", quantity: 2, amount: 400, domains: ["food"] }] });
  const facts = await api<{ lines: { product_id: string }[] }>(page, `/api/lp2/purchases?id=${purchaseId}`);
  const id = facts.lines[0].product_id;
  const receipt = (await movementsOf(page, id)).items.find(item => item.receipt)!;
  await page.goto(`/manage/inventory/${id}`);
  const row = movementRow(page, receipt.id);
  await expect(row.getByTestId("movement-owned")).toBeVisible();
  await expect(row.getByRole("button", { name: "訂正" })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "取消" })).toHaveCount(0);
  await row.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(new RegExp(`/records/purchase/${purchaseId}\\?`));
});

test("same-name and catalog-only Products stay distinct; conditions survive the detail round trip and leaving asks first", async ({ page }) => {
  await useSession(page);
  const twin = `同名 ${tag}`;
  await product(page, twin, { unit: "袋" });
  await product(page, twin, { unit: "kg", domains: [] });
  const catalog = await product(page, `登録のみ ${tag}`, { tracking: "catalog_only" });
  await page.goto(`/manage/inventory?q=${encodeURIComponent(tag)}`);
  const rows = page.getByTestId("inventory-list").getByTestId("inventory-item");
  await expect(page.getByTestId("inventory-list").locator(`[data-product-id="${catalog}"]`)).toHaveCount(0);
  await expect(page.getByTestId("inventory-same-name")).toHaveCount(2);
  await page.getByText("条件を変える", { exact: true }).click();
  await page.getByRole("radio", { name: "品目の登録のみ", exact: true }).check();
  await page.getByRole("button", { name: "この条件で表示" }).click();
  await expect(page).toHaveURL(/tracking=catalog_only/);
  await expect(rows).toHaveCount(1);
  await rows.getByRole("link", { name: `登録のみ ${tag}` }).click();
  await expect(page.getByTestId("stock-catalog-note")).toBeVisible();
  const back = page.getByRole("link", { name: "← 戻る" });
  await expect(back).toHaveAttribute("href", /tracking=catalog_only/);

  await page.getByRole("button", { name: "入出庫を記録", exact: true }).click();
  await page.getByTestId("stock-movement").getByLabel("数量（個）").fill("2");
  page.once("dialog", dialog => void dialog.dismiss());
  await back.click();
  await expect(page).toHaveURL(new RegExp(`/manage/inventory/${catalog}`));
  await expect(page.getByTestId("stock-movement").getByLabel("数量（個）")).toHaveValue("2");
  page.once("dialog", dialog => void dialog.accept());
  await back.click();
  await expect(page).toHaveURL(/\/manage\/inventory\?.*tracking=catalog_only/);
  await expect(rows).toHaveCount(1);
});

test("an expired session keeps the typed confirmation and continues after signing in again", async ({ page }) => {
  await useSession(page);
  const id = await product(page, `期限 ${tag}`);
  await page.goto(`/manage/inventory/${id}`);
  await page.getByRole("button", { name: "今の残量を確認", exact: true }).click();
  const panel = page.getByTestId("stock-observe");
  await panel.getByRole("radio", { name: "数で確認" }).check();
  await panel.getByLabel("残っている数量（個）").fill("3");
  await page.context().clearCookies();
  await panel.getByRole("button", { name: "在庫への影響を確認" }).click();
  await signIn(page);
  await expect(panel.getByText(/ログインの有効期限が切れたため、影響を確認できませんでした/)).toBeVisible();
  await panel.getByRole("button", { name: "もう一度影響を確認する" }).click();
  await expect(panel.getByTestId("impact")).toBeVisible();
  await panel.getByRole("checkbox", { name: /^これまでに記録した入出庫は/ }).check();
  await panel.getByRole("button", { name: "この残量で記録" }).click();
  await expectResult(page, "今の残量を記録しました。");
  await expect(current(page)).toHaveText("3個");
  session = await page.context().cookies();
});
