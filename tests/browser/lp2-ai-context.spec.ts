import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { measure } from "./burden";

// #165 AI consultation screens against a synthetic server (LIFEPILOT_TEST_ORIGIN) whose LP2 database is a dedicated
// synthetic test database. Setup goes through the same authenticated Command endpoint the UI uses. Every story uses its
// own far-future days and run-tagged names; permissions are found by the ID the run created, because the database keeps
// other runs' permissions. A permission lasts until 23:59 of the real day in Asia/Tokyo, so do not run this across midnight.
// The stories share one API login (the limiter admits 10 a minute).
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
  await expect(conditions).toContainText("「すべての人のためにモデルを改善する」をオフ");
  await expect(conditions).toContainText("manifest）と候補だけです");
  // Only food_planning can be chosen; the other four uses are shown as not yet available.
  await expect(panel.getByRole("radio", { name: "献立・買い物の相談" })).toBeChecked();
  for (const label of ["短文の記録候補化", "次週の学習計画案", "支出の振り返り", "関連記録の探索補助"]) await expect(panel.getByRole("radio", { name: new RegExp(`${label}（まだ使えません）`) })).toBeDisabled();
  await expect(panel.getByRole("radio", { name: /合成の応答（LifePilotの外には何も送りません）/ })).toBeChecked();

  // The owner's PC can be chosen, but needs the data-setting confirmation and says it cannot send yet (the screens are #182 step 3).
  await panel.getByRole("radio", { name: /本人のPCのCodex/ }).check();
  await expect(panel.getByText("この宛先で許可しても、相談を送ることはできません。")).toBeVisible();
  await panel.getByRole("button", { name: "この条件で許可する" }).click();
  await expect(panel.getByRole("alert").filter({ hasText: "確認の欄にチェック" })).toBeVisible();
  await panel.getByRole("radio", { name: /合成の応答/ }).check();
  await expect(panel.getByRole("checkbox", { name: /モデルを改善する/ })).toHaveCount(0);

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
  await expect(answer).toContainText("この回答は今だけ表示し、LifePilotには残しません。");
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
