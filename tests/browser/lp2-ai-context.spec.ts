import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { measure } from "./burden";

// #165 AI consultation screens against a synthetic server (LIFEPILOT_TEST_ORIGIN) whose LP2 database is a dedicated
// synthetic test database. Setup goes through the same authenticated Command endpoint the UI uses. Every story uses its
// own far-future days and run-tagged names; permissions are found by the ID the run created, because the database keeps
// other runs' permissions. A permission lasts until 23:59 of the real day in Asia/Tokyo, so do not run this across midnight.
// The stories share one API login (the limiter admits 10 a minute).
// #182: the external stories play the owner's PC worker through its routes with a token they issue, and send 4 external
// consultations: the cap admits 5 in 24 hours, so run them on a freshly created database. The first one expects the PC
// unseen, so do not run this file again within a minute on the same database.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2131, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const view = (day: string) => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`;

type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface Permission { id: string; purpose: string; destination: string; period: { from: string; to: string }; status: string; expired: boolean; ref: Ref }
interface Manifest { id: string; state: string; refs: Ref[] }

const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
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
const permissions = (page: Page) => api<Permission[]>(page, "/api/lp2/ai-context?kind=permissions");
const grant = (page: Page, from: string, to: string, destination = "synthetic") => command<{ permission_id: string; refs: Ref[] }>(page, "ai.permission.grant", { expected_revisions: [], purpose: "food_planning", destination, period: { from, to }, timezone: zone });
async function foodRecord(page: Page, content: Fields): Promise<string> {
  const preview = await page.request.post("/api/lp2/food-preview", { data: content, headers: { origin: origin() } });
  expect(preview.status(), await preview.text()).toBe(200);
  return (await command<{ entry_id: string }>(page, "food.record", { ...content, expected_revisions: (await preview.json()).refs })).entry_id;
}
/** A product with 100 g in stock, a plan of day+1 that needs 250 g of it, and an intake of day-1 with 20 g of protein. */
async function scenario(page: Page, day: number) {
  const name = `鶏もも肉 ${tag}-${day}`, title = `親子丼 ${tag}-${day}`;
  const { product_id: product } = await command<{ product_id: string }>(page, "product.create", { name, unit: "g", product_kind: "material", domains: ["food"] });
  const impact = await api<{ refs: Ref[]; acknowledgement: string }>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${product}&value_kind=exact&quantity=100`);
  await command(page, "inventory.observation.record_current", { product_id: product, value: { kind: "exact", quantity: 100 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const plan = await foodRecord(page, { kind: "plan", title, occurred_on: dayAt(day + 1), ingredients: [{ product_id: product, quantity: 250, position: { kind: "unresolved" } }] });
  const intake = await foodRecord(page, { kind: "intake", title: `昼食 ${tag}-${day}`, occurred_on: dayAt(day - 1), items: [{ kind: "external", description: `昼食 ${tag}`, quantity: 1, unit: "食" }],
    nutrition: { basis_quantity: 1, basis_unit: "食", source: "合成", certainty: "label", energy_kcal: 500, protein_g: 20, fat_g: null, carbohydrate_g: null } });
  return { name, title, product, plan, intake };
}
async function expectNoHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow at ${page.url()}`).toBeLessThanOrEqual(size.width);
}
async function fill(target: Locator, value: string) { await target.fill(value); }
/** Opens the consultation, chooses the permission and enters the shopping (day..day+6) and nutrition (day-7..day-1) periods. */
async function prepare(page: Page, permission: string, day: number) {
  const consult = page.getByRole("region", { name: "献立・買い物の相談" });
  await consult.getByRole("button", { name: "相談を始める" }).click();
  await consult.locator(`#consult-permission-${permission}`).check();
  await fill(consult.getByLabel("開始日").first(), dayAt(day));
  await fill(consult.getByLabel("終了日").first(), dayAt(day + 6));
  const nutrition = consult.getByRole("checkbox", { name: "摂取の記録の栄養の集計も使う" });
  if (!await nutrition.isChecked()) await nutrition.check();
  const group = consult.getByRole("group", { name: "栄養の期間（任意）" });
  await fill(group.getByLabel("開始日"), dayAt(day - 7));
  await fill(group.getByLabel("終了日"), dayAt(day - 1));
  return consult;
}

test("settings grant a food_planning permission under its conditions and revoke it after a confirmation", async ({ page }) => {
  await useSession(page);
  await page.goto(`/settings?tz=${encodeURIComponent(zone)}`);
  const panel = page.getByRole("region", { name: "AIの相談の許可" });
  const conditions = panel.getByTestId("ai-grant-conditions");
  await expect(conditions).toContainText("23:59（Asia/Tokyo）までです");
  await expect(conditions).toContainText("直近24時間で5回まで");
  await expect(conditions).toContainText("送られなかった相談も数えます");
  await expect(conditions).toContainText("「Improve the model for everyone」と、Codexの設定の「Include environments」を、どちらもオフ");
  await expect(conditions).toContainText("PCの常駐プログラムが止まっている間は回答が来ません");
  await expect(conditions).toContainText("同じ内容を最大2回送ることがあります");
  await expect(conditions).toContainText("manifest）と候補だけです");
  await expect(conditions).toContainText("回答は、表示した後に消し、表示しなくても相談の期限で消します");
  // The texts of the time before the PC worker are gone (#182).
  await expect(panel).not.toContainText("Sign in with ChatGPT");
  await expect(panel).not.toContainText("相談の本文とAIの回答は残しません");
  // Only food_planning can be chosen; the other four uses are shown as not yet available.
  await expect(panel.getByRole("radio", { name: "献立・買い物の相談" })).toBeChecked();
  for (const label of ["短文の記録候補化", "次週の学習計画案", "支出の振り返り", "関連記録の探索補助"]) await expect(panel.getByRole("radio", { name: new RegExp(`${label}（まだ使えません）`) })).toBeDisabled();
  await expect(panel.getByRole("radio", { name: /合成の応答（LifePilotの外には何も送りません）/ })).toBeChecked();

  // The owner's PC needs the confirmation of both data settings.
  await panel.getByRole("radio", { name: "本人のPCのCodex" }).check();
  await expect(panel.getByRole("radio", { name: "本人のPCのCodex" })).toHaveAccessibleDescription(/PCのCodexで回答を作ります/);
  await panel.getByRole("button", { name: "この条件で許可する" }).click();
  await expect(panel.getByRole("alert").filter({ hasText: "ChatGPTとCodexのデータの設定を確かめて、確認の欄にチェック" })).toBeVisible();
  await expect(panel.getByRole("checkbox", { name: /Improve the model for everyone.*Include environments/ })).toBeVisible();
  await panel.getByRole("radio", { name: /合成の応答/ }).check();
  await expect(panel.getByRole("checkbox", { name: /Improve the model for everyone/ })).toHaveCount(0);

  const before = new Set((await permissions(page)).map(p => p.id));
  const counts = await measure(page, "165-grant", ["ai.permission.grant"], async () => {
    await panel.getByRole("button", { name: "この条件で許可する" }).click();
    await expect(panel.getByText("許可しました。", { exact: false })).toBeVisible();
  });
  expect(counts).toMatchObject({ input_fields: 0, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  const added = (await permissions(page)).filter(p => !before.has(p.id));
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({ purpose: "food_planning", destination: "synthetic", status: "active", expired: false });
  const row = panel.locator(`[data-testid="ai-permission"][data-permission-id="${added[0].id}"]`);
  await expect(row).toContainText("有効");
  await expect(row).toContainText(`${added[0].period.from}〜${added[0].period.to}`);
  await expect(row).toContainText("23:59（Asia/Tokyo）");

  const revoke = await measure(page, "165-revoke", ["ai.permission.revoke"], async () => {
    await row.getByRole("button", { name: "この許可を取り消す" }).click();
    const confirm = row.getByRole("group", { name: "許可の取消の確認" });
    await expect(confirm).toContainText("すでに送った内容は取り戻せません");
    await expect(confirm).toContainText("まだ反映していない候補は反映できなくなります");
    await confirm.getByRole("button", { name: "取り消す", exact: true }).click();
    await expect(panel.getByText("許可を取り消しました。", { exact: false })).toBeVisible();
  });
  expect(revoke).toMatchObject({ confirmations: 1, page_transitions: 0 });
  await expect(panel.locator(`[data-testid="ai-permission"][data-permission-id="${added[0].id}"]`)).toContainText("取消済み");
  await expect(panel.locator(`[data-testid="ai-permission"][data-permission-id="${added[0].id}"]`).getByRole("button", { name: "この許可を取り消す" })).toHaveCount(0);
  expect((await permissions(page)).find(p => p.id === added[0].id)?.status).toBe("cancelled");
});

test("the food page builds a Context, shows what it uses, sends it and shows the answer once with its evidence", async ({ page }) => {
  const day = 20;
  await useSession(page);
  const s = await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7));
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  let consult!: Locator, context = "";
  const counts = await measure(page, "165-consult", ["ai.context.build", "ai.context.send"], async () => {
    consult = await prepare(page, permission, day);
    await consult.getByRole("button", { name: "使う記録を集める" }).click();
    const material = consult.getByTestId("consult-material");
    await expect(material.getByTestId("consult-shopping").getByRole("listitem").filter({ hasText: s.name })).toContainText("不足 150g");
    context = (await material.getAttribute("data-context-id"))!;
    await consult.getByRole("button", { name: "この内容で相談する" }).click();
    await expect(consult.getByTestId("consult-answer")).toBeVisible();
  });
  // The permission may already be the only usable one, so its choice is counted only when it was not preselected.
  expect(counts).toMatchObject({ input_fields: 4, confirmations: 2, page_transitions: 0 });
  expect(counts.choice_fields).toBeLessThanOrEqual(2);
  const manifest = await api<Manifest>(page, `/api/lp2/ai-context?context=${context}`);
  expect(manifest.state).toBe("sent");
  expect(manifest.refs.map(r => r.id)).toEqual(expect.arrayContaining([s.plan, s.product, s.intake]));
  // The material is not read again after the send.
  expect((await page.request.get(`/api/lp2/ai-context?material=${context}`)).status()).toBe(409);
  const answer = consult.getByTestId("consult-answer");
  await expect(answer).toContainText("合成の応答の回答は今だけ表示し、LifePilotには残しません。");
  const line = answer.getByTestId("consult-answer-lines").getByRole("listitem").filter({ hasText: `${s.name}: 150 g 不足` });
  await expect(line.getByRole("link", { name: `献立「${s.title}」` })).toHaveAttribute("href", new RegExp(`/domains/food\\?.*entry=${s.plan}`));
  await expect(line.getByRole("link", { name: `${s.name}の在庫` })).toHaveAttribute("href", `/manage/inventory/${s.product}`);
  await expect(answer.getByTestId("consult-answer-lines")).toContainText("たんぱく質が分かる1件の合計 20");
  // The synthetic responder makes no proposals.
  await expect(answer.getByTestId("consult-no-proposals")).toHaveText("確認待ちに加えた候補はありません。");
  await expect(answer.getByTestId("consult-refused")).toContainText("受け取らなかった候補 0件");
  // Opening a food record of the answer keeps the answer on this page.
  await line.getByRole("link", { name: `献立「${s.title}」` }).click();
  await expect(page).toHaveURL(new RegExp(`entry=${s.plan}`));
  await expect(page.getByRole("region", { name: "食事の詳細" })).toContainText(s.title);
  await expect(consult.getByTestId("consult-answer")).toContainText(`${s.name}: 150 g 不足`);
});

test("before the send the material shows what is withheld, and a changed record or a revoked permission stops the send", async ({ page }) => {
  const day = 40;
  await useSession(page);
  const s = await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7));
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = await prepare(page, permission, day);
  await consult.getByRole("button", { name: "使う記録を集める" }).click();
  const material = consult.getByTestId("consult-material");
  await expect(material.getByTestId("consult-withheld")).toContainText("メモ、購入金額、店名は送りません。");
  await expect(material.getByTestId("consult-nutrition")).toContainText("1件");
  await expect(material.getByTestId("consult-nutrition")).toContainText("20g");

  // A new plan in the shopping period changes the evidence: the send is refused and the Context is built again.
  await foodRecord(page, { kind: "plan", title: `追加の献立 ${tag}`, occurred_on: dayAt(day + 2), ingredients: [{ product_id: s.product, quantity: 50, position: { kind: "unresolved" } }] });
  await consult.getByRole("button", { name: "この内容で相談する" }).click();
  const conflict = consult.getByTestId("consult-problem");
  await expect(conflict).toHaveAttribute("data-code", "revision_conflict");
  await expect(conflict).toContainText("最新の記録から集め直してください");
  await conflict.getByRole("button", { name: "最新の記録から集め直す" }).click();
  await expect(material.getByTestId("consult-shopping").getByRole("listitem").filter({ hasText: s.name })).toContainText("不足 200g");

  // Revoking the permission before the send stops it.
  const current = (await permissions(page)).find(p => p.id === permission)!;
  await command(page, "ai.permission.revoke", { expected_revisions: [current.ref], permission_id: permission });
  await consult.getByRole("button", { name: "この内容で相談する" }).click();
  const stopped = consult.getByTestId("consult-problem");
  await expect(stopped).toHaveAttribute("data-code", "source_stopped");
  await expect(stopped).toContainText("取り消されています");
  await expect(stopped.getByRole("link", { name: "設定で許可を確かめる" })).toHaveAttribute("href", /^\/settings\?tz=Asia%2FTokyo#ai-permissions$/);
  await expect(consult.getByTestId("consult-answer")).toHaveCount(0);
  const context = await material.getAttribute("data-context-id");
  expect((await api<Manifest>(page, `/api/lp2/ai-context?context=${context}`)).state).toBe("revoked");
  // Choosing again offers only usable permissions: the revoked one is gone.
  await stopped.getByRole("button", { name: "許可と期間を選び直す" }).click();
  await expect(consult.locator(`#consult-permission-${permission}`)).toHaveCount(0);
});

test("at 360 pixels the permission panel and the consultation fit and work by keyboard", async ({ page }) => {
  const day = 60;
  await page.setViewportSize({ width: 360, height: 800 });
  await useSession(page);
  await scenario(page, day);
  await page.goto(`/settings?tz=${encodeURIComponent(zone)}`);
  const panel = page.getByRole("region", { name: "AIの相談の許可" });
  await expect(panel.getByTestId("ai-grant-conditions")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  const before = new Set((await permissions(page)).map(p => p.id));
  // By keyboard: the grant period and the button.
  await panel.getByLabel("期間の開始日").fill(dayAt(day - 7));
  await panel.getByLabel("期間の終了日").fill(dayAt(day + 7));
  await panel.getByRole("button", { name: "この条件で許可する" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByText("許可しました。", { exact: false })).toBeVisible();
  const added = (await permissions(page)).filter(p => !before.has(p.id));
  expect(added.map(p => p.period)).toEqual([{ from: dayAt(day - 7), to: dayAt(day + 7) }]);
  await expect(panel.locator(`[data-testid="ai-permission"][data-permission-id="${added[0].id}"]`)).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = page.getByRole("region", { name: "献立・買い物の相談" });
  await consult.getByRole("button", { name: "相談を始める" }).focus();
  await page.keyboard.press("Enter");
  await consult.locator(`#consult-permission-${added[0].id}`).focus();
  await page.keyboard.press("Space");
  await expect(consult.locator(`#consult-permission-${added[0].id}`)).toBeChecked();
  await consult.getByLabel("開始日").first().fill(dayAt(day));
  await consult.getByLabel("終了日").first().fill(dayAt(day + 6));
  await consult.getByRole("button", { name: "使う記録を集める" }).focus();
  await page.keyboard.press("Enter");
  await expect(consult.getByTestId("consult-shopping")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await consult.getByRole("button", { name: "この内容で相談する" }).focus();
  await page.keyboard.press("Enter");
  await expect(consult.getByTestId("consult-answer-lines")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("a send whose answer is lost settles by lookup and says the answer cannot be shown, without breaking the screen", async ({ page }) => {
  const day = 60;
  await useSession(page);
  await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7));
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = await prepare(page, permission, day);
  await consult.getByRole("button", { name: "使う記録を集める" }).click();
  await expect(consult.getByTestId("consult-material")).toBeVisible();
  // The server stores the send; the browser then loses its answer, so the outcome is unknown until it is looked up.
  await page.route(url => url.pathname === "/api/lp2/commands", async route => { await route.fetch(); await route.abort("failed"); }, { times: 1 });
  await consult.getByRole("button", { name: "この内容で相談する" }).click();
  await consult.getByRole("button", { name: "保存されたか確認する" }).click();
  const answer = consult.getByTestId("consult-answer");
  await expect(answer).toContainText("回答は最初の応答でだけ表示するため、ここでは表示できません。");
  await expect(answer.getByTestId("consult-no-proposals")).toBeVisible();
});

// #182: the owner's PC, played by the test through the worker routes.
interface Claim { claim_token: string; context_id: string; attempt: number; material: { refs: Ref[]; shopping: { lines: { product_id: string; refs: Ref[] }[] } } }
async function allowExternal(page: Page) {
  const current = await api<{ revision: number; config: Fields }>(page, "/api/lp2/settings");
  if (current.config.external_ai_health !== true) await command(page, "settings.save", { expected_revision: current.revision, config: { ...current.config, external_ai_health: true } });
}
/** A new worker token from the owner's same-origin request, as the settings panel issues it. */
async function workerToken(page: Page): Promise<string> {
  const { issued_at, revoked_at } = await api<{ issued_at: string | null; revoked_at: string | null }>(page, "/api/lp2/ai-worker-token");
  const response = await page.request.post("/api/lp2/ai-worker-token", { data: { expected: { issued_at, revoked_at } }, headers: { origin: origin() } });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).token;
}
async function worker<T>(page: Page, token: string, path: string, body: Fields = {}, status = 200): Promise<T> {
  const response = await page.request.post(`/api/lp2/ai-worker/${path}`, { data: body, headers: { authorization: `Bearer ${token}` } });
  expect(response.status(), `${path}: ${await response.text()}`).toBe(status);
  return status === 200 ? response.json() : (null as T);
}
/** Claims the given Context: the queue hands out the oldest one, and every story drains its own. */
async function claim(page: Page, token: string, context: string, attempt = 1): Promise<Claim> {
  const given = await worker<Claim>(page, token, "claim");
  expect(given).toMatchObject({ context_id: context, attempt });
  return given;
}
/** The answer the PC returns: one line quoting the product's own evidence, and one plan proposal inside the shopping period. */
function reply(given: Claim, s: { name: string; product: string }, proposalDay: string) {
  const line = given.material.shopping.lines.find(l => l.product_id === s.product)!;
  return { claim_token: given.claim_token, model_version: "gpt-6.1-sol", answer: [{ text: `${s.name}を150 g買い足してください`, refs: line.refs }, { text: "記録されていない食事があるかは分かりません。", refs: [] }],
    proposals: [{ kind: "plan", title: `PCの候補 ${tag}`, occurred_on: proposalDay, ingredients: [{ product_id: s.product, quantity: 50, position: { kind: "unresolved" } }] }] };
}
/** Builds and sends an external Context through the Commands, as the page would; returns its id. */
async function queueExternal(page: Page, permission: string, day: number): Promise<string> {
  const current = (await permissions(page)).find(p => p.id === permission)!;
  const built = await command<{ context_id: string; refs: Ref[] }>(page, "ai.context.build", { permission: current.ref, shopping: { from: dayAt(day), to: dayAt(day + 6) }, nutrition: { from: dayAt(day - 7), to: dayAt(day - 1) } });
  expect(await command<{ state: string }>(page, "ai.context.send", { context: built.refs[0] })).toMatchObject({ state: "queued", answer: null });
  return built.context_id;
}
const consultState = (consult: Locator) => consult.getByTestId("consult-state");

test("an external consultation waits for the PC, follows its state every few seconds, and deletes the answer once it was shown", async ({ page }) => {
  const day = 80;
  await useSession(page);
  await allowExternal(page);
  const token = await workerToken(page);
  const s = await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7), "codex_pc");
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = await prepare(page, permission, day);
  await consult.getByRole("button", { name: "使う記録を集める" }).click();
  const material = consult.getByTestId("consult-material");
  await expect(material).toContainText("本人のPCのCodex");
  const context = (await material.getAttribute("data-context-id"))!;
  await expect(consult.getByTestId("consult-send-external")).toContainText("PCの常駐プログラムが止まっている間は回答が来ません");
  await expect(consult.getByTestId("consult-send-external")).toContainText("同じ内容を最大2回送ることがあります");
  await consult.getByRole("button", { name: "この内容で相談する" }).click();

  // Queued, with the expiry shown, and no PC seen yet.
  const queue = consult.getByTestId("consult-queue");
  await expect(consultState(queue)).toContainText("待機中");
  await expect(queue.getByTestId("consult-worker-down")).toContainText("PCの常駐プログラムが動いていません");
  await expect(queue.getByTestId("consult-expiry")).toContainText("（Asia/Tokyo）");
  // The PC claims it: the page reads the state again by itself and shows the claim and the PC as running.
  const given = await claim(page, token, context);
  await expect(consultState(queue)).toContainText("処理中（1回目）");
  await expect(queue.getByTestId("consult-worker")).toContainText("PCの常駐プログラムは動いています");
  await expect(queue.getByTestId("consult-worker-down")).toHaveCount(0);
  const outcome = await worker<{ state: string; source_item_ids: string[] }>(page, token, "answer", reply(given, s, dayAt(day + 2)));
  expect(outcome).toMatchObject({ state: "answered", source_item_ids: [expect.any(String)] });
  await expect(consultState(queue)).toContainText("回答あり");
  // The state stops being read again once it ended.
  const reads: string[] = [];
  page.on("request", request => { if (request.url().includes(`context=${context}`)) reads.push(request.url()); });

  const answer = queue.getByTestId("consult-answer");
  await expect(answer).toContainText("表示した後にLifePilotから消します");
  await answer.getByRole("button", { name: "回答を表示" }).click();
  const line = answer.getByTestId("consult-answer-lines").getByRole("listitem").filter({ hasText: `${s.name}を150 g買い足してください` });
  // The refs are named from the material shown before the send.
  await expect(line.getByRole("link", { name: `${s.name}の在庫` })).toHaveAttribute("href", `/manage/inventory/${s.product}`);
  await expect(answer.getByTestId("consult-answer-acked")).toContainText("表示した回答はLifePilotから消しました");
  await expect(answer.getByTestId("consult-answer-stale")).toHaveCount(0);
  await expect(answer.getByTestId("consult-proposals").getByRole("link", { name: "候補1を確認待ちで確かめる" })).toHaveAttribute("href", `/records/review?source=${outcome.source_item_ids[0]}`);
  // Deleted on the server: the answer cannot be read again, and the page is not offered it again.
  expect((await page.request.get(`/api/lp2/ai-context?answer=${context}`)).status()).toBe(404);
  expect(await api<{ answer_available: boolean; state: string }>(page, `/api/lp2/ai-context?context=${context}`)).toMatchObject({ state: "answered", answer_available: false });
  await page.waitForTimeout(6_000);
  expect(reads.length, "reads after the end: only the one after the acknowledgement").toBeLessThanOrEqual(1);
  await page.reload();
  await expect(page.getByRole("region", { name: "献立・買い物の相談" }).locator(`[data-testid="consult-open"][data-context-id="${context}"]`)).toHaveCount(0);
});

test("a consultation left waiting is offered again; a lost acknowledgement leaves the answer showable until the expiry", async ({ page }) => {
  const day = 100;
  await useSession(page);
  await allowExternal(page);
  const token = await workerToken(page);
  const s = await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7), "codex_pc");
  const context = await queueExternal(page, permission, day);
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = page.getByRole("region", { name: "献立・買い物の相談" });
  const item = consult.locator(`[data-testid="consult-open"][data-context-id="${context}"]`);
  await expect(item).toContainText("待機中");
  await expect(item).toContainText(`買い足し ${dayAt(day)}〜${dayAt(day + 6)}`);
  await item.getByRole("button", { name: "状態を見る" }).click();
  await expect(consultState(consult.getByTestId("consult-queue"))).toContainText("待機中");
  await consult.getByRole("button", { name: "相談の一覧に戻る" }).click();

  const given = await claim(page, token, context);
  await expect(item).toContainText("処理中（1回目）");
  await worker(page, token, "answer", reply(given, s, dayAt(day + 2)));
  // The list reads itself again: the answer shows up without reloading the page.
  await expect(item).toContainText("回答あり");
  await item.getByRole("button", { name: "回答を見る" }).click();
  const queue = consult.getByTestId("consult-queue");
  // The acknowledgement is lost before it reaches the server: the answer stays and the page says until when.
  await page.route(url => url.pathname === "/api/lp2/commands", route => route.abort("failed"), { times: 1 });
  await queue.getByRole("button", { name: "回答を表示" }).click();
  // Opened again, the refs have no names from a material: they are numbered.
  await expect(queue.getByTestId("consult-answer-lines").getByRole("link", { name: "品目1" })).toHaveAttribute("href", `/manage/inventory/${s.product}`);
  await expect(queue.getByTestId("consult-answer-unacked")).toContainText("相談の期限");
  expect((await page.request.get(`/api/lp2/ai-context?answer=${context}`)).status()).toBe(200);
  // The unconfirmed acknowledgement asks before the page is left; the person leaves anyway.
  page.once("dialog", dialog => void dialog.accept());
  await page.reload();
  await item.getByRole("button", { name: "回答を見る" }).click();
  // This time the acknowledgement is refused as an expired session would be: nothing is deleted, and after logging in
  // the page sends the same acknowledgement again from its own button.
  const acks: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") acks.push(request.postData() ?? ""); });
  await page.route(url => url.pathname === "/api/lp2/commands", route => route.fulfill({ status: 401, json: { code: "unauthenticated", message: "ログインが必要です。" } }), { times: 1 });
  await queue.getByRole("button", { name: "回答を表示" }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await page.getByLabel("パスワード", { exact: true }).fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByLabel("パスワード", { exact: true })).toBeHidden();
  await expect(queue.getByTestId("consult-answer-unacked")).toContainText("回答を消していません");
  expect((await page.request.get(`/api/lp2/ai-context?answer=${context}`)).status()).toBe(200);
  await queue.getByTestId("consult-answer-ack-again").click();
  await expect(queue.getByTestId("consult-answer-acked")).toBeVisible();
  expect((await page.request.get(`/api/lp2/ai-context?answer=${context}`)).status()).toBe(404);
  expect(acks).toHaveLength(2);
  expect(acks[1]).toBe(acks[0]);
});

test("a resend after a failure, the failure after the last attempt, and a stop on changed evidence say what happened", async ({ page }) => {
  const day = 120;
  await useSession(page);
  await allowExternal(page);
  const token = await workerToken(page);
  const s = await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7), "codex_pc");
  const failing = await queueExternal(page, permission, day);
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = page.getByRole("region", { name: "献立・買い物の相談" });
  await consult.locator(`[data-testid="consult-open"][data-context-id="${failing}"]`).getByRole("button", { name: "状態を見る" }).click();
  const queue = consult.getByTestId("consult-queue");
  const first = await claim(page, token, failing);
  await expect(consultState(queue)).toContainText("処理中（1回目）");
  expect(await worker(page, token, "fail", { claim_token: first.claim_token, reason: "codex_error" })).toMatchObject({ state: "queued" });
  await expect(consultState(queue)).toContainText("待機中（送り直し）");
  const second = await claim(page, token, failing, 2);
  await expect(consultState(queue)).toContainText("処理中（2回目）");
  await worker(page, token, "fail", { claim_token: second.claim_token, reason: "tool_use" });
  await expect(consultState(queue)).toContainText("失敗");
  await expect(consultState(queue)).toContainText("ツールを使おうとした");
  await expect(queue.getByTestId("consult-answer")).toHaveCount(0);
  await consult.getByRole("button", { name: "相談の一覧に戻る" }).click();
  await expect(consult.locator(`[data-testid="consult-open"][data-context-id="${failing}"]`)).toHaveCount(0);

  // The evidence changes while the PC answers: gate 3 stops the Context and drops the answer and its proposals.
  const stopping = await queueExternal(page, permission, day);
  const given = await claim(page, token, stopping);
  await foodRecord(page, { kind: "plan", title: `追加の献立 ${tag}-${day}`, occurred_on: dayAt(day + 3), ingredients: [{ product_id: s.product, quantity: 50, position: { kind: "unresolved" } }] });
  expect(await worker(page, token, "answer", reply(given, s, dayAt(day + 2)))).toMatchObject({ state: "stopped", reason: "revision_conflict" });
  await page.reload();
  await expect(consult.locator(`[data-testid="consult-open"][data-context-id="${stopping}"]`)).toHaveCount(0);
  expect(await api<{ state: string; proposals: unknown[] }>(page, `/api/lp2/ai-context?context=${stopping}`)).toMatchObject({ state: "stopped", proposals: [] });
});

test("the PC worker token is shown once, issued again and revoked only after a confirmation, and the panel fits 360 pixels by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await useSession(page);
  await page.goto(`/settings?tz=${encodeURIComponent(zone)}`);
  const panel = page.getByRole("region", { name: "PCの常駐プログラムのトークン" });
  const status = panel.getByTestId("ai-worker-status");
  await expect(status).toBeVisible();
  // Issue (again, when a token exists: earlier stories issued one) by keyboard.
  const active = (await status.textContent())!.includes("有効なトークンがあります");
  await panel.getByRole("button", { name: active ? "トークンを発行し直す" : "トークンを発行する" }).focus();
  await page.keyboard.press("Enter");
  if (active) {
    const confirm = panel.getByRole("group", { name: "発行し直す確認" });
    await expect(confirm).toContainText("今のトークンはすぐに使えなくなります");
    await confirm.getByRole("button", { name: "発行し直す", exact: true }).focus();
    await page.keyboard.press("Enter");
  }
  const shown = panel.getByRole("textbox", { name: "発行したトークン" });
  await expect(shown).toHaveValue(/^lpw_[A-Za-z0-9_-]{43}$/);
  const first = await shown.inputValue();
  await expect(panel).toContainText("このトークンは今だけ表示します");
  await expect(status).toContainText("有効なトークンがあります");
  await expectNoHorizontalOverflow(page);
  // The token works for the worker routes only.
  await worker(page, first, "heartbeat", { claim_token: crypto.randomUUID() }, 409);
  // Closing hides it for good; the status does not carry it.
  await panel.getByRole("button", { name: "設定したので閉じる" }).click();
  await expect(shown).toHaveCount(0);
  expect(JSON.stringify(await api(page, "/api/lp2/ai-worker-token"))).not.toContain(first);

  // Issuing again stops the previous token at once.
  await panel.getByRole("button", { name: "トークンを発行し直す" }).click();
  await panel.getByRole("group", { name: "発行し直す確認" }).getByRole("button", { name: "発行し直す", exact: true }).click();
  await expect(shown).toHaveValue(/^lpw_/);
  const second = await shown.inputValue();
  expect(second).not.toBe(first);
  await worker(page, first, "heartbeat", { claim_token: crypto.randomUUID() }, 401);
  await panel.getByRole("button", { name: "設定したので閉じる" }).click();

  // A revoke needs its confirmation, then stops the token.
  await panel.getByRole("button", { name: "トークンを取り消す" }).click();
  const confirm = panel.getByRole("group", { name: "取消の確認" });
  await expect(confirm).toContainText("PCの常駐プログラムは相談を受け取れなくなります");
  await expectNoHorizontalOverflow(page);
  await confirm.getByRole("button", { name: "やめる" }).click();
  await expect(status).toContainText("有効なトークンがあります");
  await panel.getByRole("button", { name: "トークンを取り消す" }).click();
  await panel.getByRole("group", { name: "取消の確認" }).getByRole("button", { name: "取り消す", exact: true }).click();
  await expect(panel.getByText("取り消しました。", { exact: false })).toBeVisible();
  await expect(status).toContainText("トークンは取り消されています");
  await worker(page, second, "claim", {}, 401);
});

// #191: the expiry cannot be reached in a browser run (the server's clock is real and the expiry is 30 minutes away), so
// the server's own manifest is read and only its computed state is replaced, as the server computes it near and past the
// expiry (tests/lp2/ai-context-queue.test.ts covers that computation). Kept last: its Context stays queued, and the queue
// hands out the oldest one, so no later story may claim; it is the fifth external send of a run, the daily cap.
test("a consultation too close to its expiry says it will not be sent, and an expired one says whether it left and stops reading", async ({ page }) => {
  const day = 140;
  await useSession(page);
  await allowExternal(page);
  await scenario(page, day);
  const { permission_id: permission } = await grant(page, dayAt(day - 7), dayAt(day + 7), "codex_pc");
  const context = await queueExternal(page, permission, day);
  let shown: Fields = { state: "queued", attempts: 0, claim_closed: true, worker_alive: false };
  const reads: string[] = [];
  await page.route(url => url.pathname === "/api/lp2/ai-context" && url.searchParams.get("context") === context, async route => {
    reads.push(route.request().url());
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), ...shown } });
  });
  await page.route(url => url.pathname === "/api/lp2/ai-context" && url.searchParams.get("kind") === "consultations", async route => {
    const response = await route.fetch(), list = await response.json();
    await route.fulfill({ response, json: { ...list, worker_alive: false, items: list.items.map((item: Fields) => item.id === context ? { ...item, claim_closed: true } : item) } });
  });
  await page.goto(`/domains/food?${view(dayAt(day))}`);
  const consult = page.getByRole("region", { name: "献立・買い物の相談" });
  const item = consult.locator(`[data-testid="consult-open"][data-context-id="${context}"]`);
  // The PC being down does not matter for a Context no claim takes any more: no prompt to start it.
  await expect(item).toContainText("期限切れ間近");
  await expect(consult.getByTestId("consult-open-list").getByTestId("consult-worker-down")).toHaveCount(0);
  await item.getByRole("button", { name: "状態を見る" }).click();
  const queue = consult.getByTestId("consult-queue");
  await expect(consultState(queue)).toContainText("期限切れ間近");
  await expect(consultState(queue)).toContainText("外部には送らずに期限切れになります");
  await expect(queue.getByTestId("consult-worker-down")).toHaveCount(0);
  await expect(queue.getByTestId("consult-worker")).toHaveCount(0);

  // Past the expiry, never claimed: nothing left the app, and the state is no longer read again.
  shown = { state: "expired", attempts: 0, claim_closed: false, worker_alive: false };
  await expect(consultState(queue)).toContainText("期限切れ");
  await expect(consultState(queue)).toContainText("外部には送っていません");
  const settled = reads.length;
  await page.waitForTimeout(6_000);
  expect(reads.length - settled, "reads after the expiry").toBe(0);

  // Expired after a claim: the PC may have sent it.
  shown = { state: "expired", attempts: 1, claim_closed: false, worker_alive: false };
  await page.reload();
  await consult.locator(`[data-testid="consult-open"][data-context-id="${context}"]`).getByRole("button", { name: "状態を見る" }).click();
  await expect(consultState(queue)).toContainText("外部に送った可能性があります");
  await expect(queue.getByTestId("consult-worker-down")).toHaveCount(0);
});
