import { expect, test, type Page } from "@playwright/test";
import type { ProductLifecyclePreview } from "../../src/contracts/lp2-product-lifecycle";

for (const width of [1440, 390, 360]) test(`source roundtrip, guarded Product history and explicit merge rebase (${width}px)`, async ({ page }) => {
  test.setTimeout(240000);
  await page.setViewportSize({ width, height: 1000 });
  const origin = new URL(test.info().project.use.baseURL!).origin, headers = { origin }, tag = `nav-${width}-${crypto.randomUUID()}`;
  expect((await page.request.post("/api/auth/login", { headers, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } })).status()).toBe(200);
  const command = async (kind: string, payload: object) => {
    const response = await page.request.post("/api/lp2/commands", { headers, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  };
  const makeProduct = async (name: string) => (await command("product.create", { name, unit: "個", product_kind: "material", domains: [] })).product_id as string;
  const source = await makeProduct(`${tag}-source`), target = await makeProduct(`${tag}-target`);
  await page.goto("/home");
  const menu = async (label: string) => {
    if (width < 960) await page.getByRole("button", { name: "メニュー", exact: true }).click();
    await page.getByRole("navigation", { name: "メニュー", exact: true }).getByRole("link", { name: label, exact: true }).click();
  };
  await menu("取り込み"); await expect(page.getByRole("heading", { name: "取り込み", exact: true })).toBeVisible();
  await menu("確認待ち"); await expect(page.getByRole("heading", { name: "確認待ち", level: 1, exact: true })).toBeVisible();
  await menu("取得元と許可"); await expect(page.getByRole("heading", { name: "取得元と許可", level: 1, exact: true })).toBeVisible();
  await menu("品目の整理"); await expect(page.getByRole("heading", { name: "品目の整理", exact: true })).toBeVisible();
  await menu("表示と許可"); await expect(page.getByRole("heading", { name: "表示と許可の設定", exact: true })).toBeVisible();

  // Query-only history is a different editor, and dismissing the leave keeps its draft intact.
  await page.goto(`/manage/products?id=${target}`);
  await expect(page.getByLabel("品目名", { exact: true })).toHaveValue(`${tag}-target`);
  const sourceButton = page.getByRole("button", { name: `${tag}-source`, exact: true });
  for (let i = 0; i < 100 && !await sourceButton.count(); i++) {
    const more = page.getByRole("button", { name: "品目の続きを読み込む", exact: true });
    if (await more.count()) await more.click(); else await expect(sourceButton).toBeVisible();
  }
  await sourceButton.click();
  await expect(page).toHaveURL(new RegExp(`id=${source}`));
  await page.getByLabel("品目名", { exact: true }).fill(`${tag}-draft`);
  const dismissed = page.waitForEvent("dialog").then(dialog => dialog.dismiss());
  await page.evaluate(() => history.back()); await dismissed;
  await expect(page).toHaveURL(new RegExp(`id=${source}`));
  await expect(page.getByLabel("品目名", { exact: true })).toHaveValue(`${tag}-draft`);
  const accepted = page.waitForEvent("dialog").then(dialog => dialog.accept());
  await page.evaluate(() => history.back()); await accepted;
  await expect(page.getByLabel("品目名", { exact: true })).toHaveValue(`${tag}-target`);
  await page.goForward();
  await expect(page.getByLabel("品目名", { exact: true })).toHaveValue(`${tag}-source`);

  await page.getByLabel("品目の操作", { exact: true }).selectOption("merge");
  const select = page.getByLabel("残す品目（統合先）", { exact: true });
  for (let i = 0; i < 100 && !await select.locator(`option[value="${target}"]`).count(); i++) {
    const more = page.getByRole("button", { name: /統合先の続きを読み込む/ });
    if (await more.count()) await more.click(); else await expect(select.locator(`option[value="${target}"]`)).toBeAttached();
  }
  await select.selectOption(target);
  const content = { action: "correct", product_id: target, name: `${tag}-target-new`, unit: "個" };
  const response = await page.request.post("/api/lp2/product-lifecycle", { headers, data: content });
  expect(response.status(), await response.text()).toBe(200);
  const preview = await response.json() as ProductLifecyclePreview;
  await command("product.lifecycle", { content, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement });
  await page.getByRole("button", { name: "品目と在庫への影響を確認", exact: true }).click();
  await page.getByRole("button", { name: "入力を残して、最新の品目と比べる", exact: true }).click();
  await expect(page.getByTestId("product-lifecycle-difference")).toContainText(`${tag}-target-new`);
  await page.getByRole("button", { name: "入力を残し、最新の版を基準にする", exact: true }).click();
  await expect(select).toHaveValue(target);
  await page.getByRole("button", { name: "品目と在庫への影響を確認", exact: true }).click();
  await expect(page.getByRole("button", { name: "この影響を確認して保存", exact: true })).toBeVisible();
  const bodies: string[] = []; let lost = false;
  await page.route("**/api/lp2/commands", async route => {
    bodies.push(route.request().postData()!);
    if (!lost) { lost = true; const answer = await route.fetch(); expect(answer.status()).toBe(200); await answer.body(); await route.abort("failed"); }
    else await route.continue();
  });
  await page.getByRole("button", { name: "この影響を確認して保存", exact: true }).click();
  await expect(page.getByRole("button", { name: "同じ操作で再試行", exact: true })).toBeVisible();
  await expect(page.getByLabel("品目の操作", { exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "同じ操作で再試行", exact: true }).click();
  await expect(page.getByText("この品目は統合元です。", { exact: false })).toBeVisible();
  expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]);
  await page.unroute("**/api/lp2/commands");

  // A fact opens its own raw source, and the validated return keeps the fact's original search context.
  const connection = await command("ingestion.connection.save", { expected_revisions: [], name: tag, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
  const received = await command("ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: tag, source_revision: "1", raw_text: `${tag} synthetic source`, observed_on: "2191-01-15", candidate: { kind: "activity", content: { title: tag, domains: [], time: { kind: "duration", local_date: "2191-01-15", duration_minutes: 15 } } } });
  const preparation = await page.request.post("/api/lp2/ingestion", { headers, data: { source_item_id: received.id } });
  expect(preparation.status(), await preparation.text()).toBe(200);
  const prepared = await preparation.json();
  // Viewport stories deliberately seed distinct events on the same date; confirm that distinction in setup.
  const applied = await command("ingestion.apply", { source_item_id: received.id, expected_revisions: prepared.refs, preview_digest: prepared.digest, acknowledge_similar: true });
  const activityId = applied.refs.find((r: { type: string }) => r.type === "activity").id;
  const fact = `/records/activity/${activityId}?return=${encodeURIComponent(`/search?q=${tag}`)}`;
  await page.goto(fact);
  await page.getByRole("complementary", { name: "記録の取り込み元" }).getByRole("link", { name: /原文と反映履歴を確認/ }).click();
  await expect(page).toHaveURL(new RegExp(`/records/review\\?source=${received.id}`));
  await page.getByText("保存した原文・版", { exact: true }).click();
  await expect(page.getByText(`${tag} synthetic source`, { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "元の画面へ戻る", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/records/activity/${activityId}`));
  await expect(page.getByRole("link", { name: /一覧に戻る/ }).first()).toHaveAttribute("href", new RegExp(`/search\\?q=${tag}`));
  await assertFits(page);
});
async function assertFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}
