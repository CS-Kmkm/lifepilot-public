import { expect, test, type Page } from "@playwright/test";
import type { IngestionCancelPreview, IngestionItem, IngestionPreview } from "../../src/contracts/lp2-ingestion";
import type { InventoryImpact } from "../../src/contracts/lp2-inventory";

// Authenticated stories for the central fresh-schema browser run; setup uses canonical HTTP Commands only.
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function login(page: Page) {
  expect((await page.request.post("/api/auth/login", { data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" }, headers: { origin: origin() } })).status()).toBe(200);
}
async function command<T>(page: Page, kind: string, payload: Record<string, unknown>): Promise<T> {
  const r = await page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
  expect(r.status(), `${kind}: ${await r.text()}`).toBe(200); return r.json();
}
async function read<T>(page: Page, url: string): Promise<T> { const r = await page.request.get(url); expect(r.status()).toBe(200); return r.json(); }
async function preview(page: Page, id: string): Promise<IngestionPreview> {
  const r = await page.request.post("/api/lp2/ingestion", { data: { source_item_id: id }, headers: { origin: origin() } }); expect(r.status()).toBe(200); return r.json();
}
const connection = (page: Page) => command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `照合回帰-${crypto.randomUUID()}`, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
const item = (page: Page, id: string) => read<IngestionItem>(page, `/api/lp2/ingestion?id=${id}`);

test("pending version selection, review undo and query-only navigation keep the person's draft and canonical expense", async ({ page }) => {
  await login(page); const c = await connection(page), external = crypto.randomUUID();
  const receive = (revision: string, amount: number) => command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: c.id, external_id: external, source_revision: revision, raw_text: `${external}/${revision}`, observed_on: null, candidate: { kind: "purchase", content: { title: external, purchased_on: null, lines: [{ name: external, unit: "個", product_kind: "material", quantity: 1, amount, domains: ["food"], stock_effect: "none" }] } } });
  const first = await receive("z", 100), second = await receive("a", 120);
  await page.goto(`/records/review?source=${second.id}`);
  const panel = page.getByRole("region", { name: "取り込み内容の確認" }); await expect(panel).toBeVisible();
  // A query-only move to the same source (only the id's case differs) keeps the person's unsaved edit in the review.
  const amount = panel.getByLabel("品目 1 の金額（円）", { exact: true }); const original = await amount.inputValue();
  await amount.fill("999");
  await page.evaluate(id => history.pushState(null, "", `/records/review?source=${id.toUpperCase()}`), second.id);
  await expect(amount).toHaveValue("999");
  await amount.fill(original);
  await panel.getByRole("button", { name: "反映する差分を確認", exact: true }).click();
  const apply = panel.getByRole("button", { name: "確認した内容で反映", exact: true }); await expect(apply).toBeDisabled();
  await expect(panel.getByText("この候補を採用すると、この未反映の版を中止します。", { exact: true })).toBeVisible();
  await panel.getByRole("checkbox", { name: "比較したこの候補を採用し、他の未反映の版を中止します" }).check();
  await apply.click(); await expect(panel.getByText("本人確認で反映", { exact: false })).toBeVisible();
  expect((await item(page, first.id)).state).toBe("rejected");
  const source = await item(page, second.id), purchase = source.effects.find(e => e.type === "purchase")!.id;
  const factsBefore = await read(page, `/api/lp2/purchases?id=${purchase}`);
  const third = await receive("b", 130); await page.goto(`/records/review?source=${third.id}`);
  await panel.getByRole("button", { name: "反映する差分を確認", exact: true }).click();
  await panel.getByRole("button", { name: "確認した既存の記録と照合済みにする（記録は変更しません）", exact: true }).click();
  await expect(panel.getByRole("button", { name: "既存の記録との照合を解除する", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "既存の記録との照合を解除する", exact: true }).click();
  await panel.getByRole("button", { name: "事実を残して照合を解除", exact: true }).click();
  await expect(panel.getByText("既存の記録との照合を解除しました。", { exact: false })).toBeVisible();
  const undone = await item(page, third.id); expect(undone.links).toEqual([]); expect(undone.link_decisions.map(d => d.action)).toEqual(["link", "unlink"]);
  expect(await read(page, `/api/lp2/purchases?id=${purchase}`)).toEqual(factsBefore);
  await panel.getByRole("button", { name: "反映する差分を確認", exact: true }).click();
  await panel.getByRole("button", { name: "確認した既存の記録と照合済みにする（記録は変更しません）", exact: true }).click();
  await expect.poll(async () => (await item(page, third.id)).link_decisions.map(d => d.action)).toEqual(["link", "unlink", "link"]);
  for (const width of [390, 360]) { await page.setViewportSize({ width, height: 900 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true); }
});

test("source Food cancellation displays canonical stock impact and blocks a cooking with linked intake", async ({ page }) => {
  await login(page); const c = await connection(page), name = `スープ-${crypto.randomUUID()}`;
  const product = await command<{ product_id: string }>(page, "product.create", { name, unit: "個", product_kind: "prepared", domains: ["food"], tracking: "tracked" });
  const impact = await read<InventoryImpact>(page, `/api/lp2/inventory-impact?action=observation.record_current&product_id=${product.product_id}&value_kind=exact&quantity=8`);
  const observation = await command<{ observation_id: string }>(page, "inventory.observation.record_current", { product_id: product.product_id, value: { kind: "exact", quantity: 8 }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  const received = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: c.id, external_id: crypto.randomUUID(), source_revision: "1", raw_text: name, observed_on: null, candidate: { kind: "food", content: { kind: "intake", title: name, occurred_on: null, items: [{ kind: "stock", product_id: product.product_id, quantity: 1, position: { kind: "after_observation", observation_id: observation.observation_id } }] } } });
  const p = await preview(page, received.id); await command(page, "ingestion.apply", { source_item_id: received.id, expected_revisions: p.refs, preview_digest: p.digest });
  await page.goto(`/records/review?source=${received.id}`); const panel = page.getByRole("region", { name: "取り込み内容の確認" });
  await panel.getByRole("button", { name: "反映した事実の取消を確認", exact: true }).click();
  await expect(panel.getByRole("region", { name: "食事の取消と在庫への影響" })).toContainText("現在量 7 → 8");
  await panel.getByRole("button", { name: "原文を残して事実を取り消す", exact: true }).click();
  await expect.poll(async () => (await item(page, received.id)).state).toBe("rejected");
  const cooked = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: c.id, external_id: crypto.randomUUID(), source_revision: "1", raw_text: `${name}/cooking`, observed_on: null, candidate: { kind: "food", content: { kind: "cooking", title: name, occurred_on: null, outputs: [{ product_id: product.product_id, quantity: 2, position: { kind: "after_observation", observation_id: observation.observation_id } }] } } });
  const cp = await preview(page, cooked.id); await command(page, "ingestion.apply", { source_item_id: cooked.id, expected_revisions: cp.refs, preview_digest: cp.digest });
  const entry = (await item(page, cooked.id)).effects.find(e => e.type === "food_entry")!.id;
  const content = { kind: "intake", title: `${name}を食べる`, occurred_on: null, items: [{ kind: "stock", product_id: product.product_id, quantity: 1, position: { kind: "after_observation", observation_id: observation.observation_id }, cooking_id: entry }] };
  const fp = await page.request.post("/api/lp2/food-preview", { data: content, headers: { origin: origin() } }); expect(fp.status()).toBe(200);
  await command(page, "food.record", { ...content, expected_revisions: (await fp.json()).refs });
  await page.goto(`/records/review?source=${cooked.id}`); await panel.getByRole("button", { name: "反映した事実の取消を確認", exact: true }).click();
  await expect(panel.getByRole("button", { name: "原文を残して事実を取り消す", exact: true })).toBeDisabled();
  await expect(panel.getByRole("alert")).toContainText("先にその摂取を訂正・取消してください");
  expect((await read<IngestionCancelPreview>(page, `/api/lp2/ingestion-cancel-preview?id=${cooked.id}`)).food?.blocking?.records.length).toBeGreaterThan(0);
});
test("full erasure removes the raw text and candidate from the review, explains what is kept, and leaves the purchase", async ({ page }) => {
  await login(page); const c = await connection(page), raw = `消去する原文 ${crypto.randomUUID()}`, title = `消去テストの購入 ${crypto.randomUUID().slice(0, 8)}`;
  const received = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: c.id, external_id: crypto.randomUUID(), source_revision: "1", raw_text: raw, observed_on: null,
    candidate: { kind: "purchase", content: { title, purchased_on: null, lines: [{ name: title, unit: "個", product_kind: "material", quantity: 1, amount: 300, domains: [], stock_effect: "none" }] } } });
  const prepared = await preview(page, received.id);
  await command(page, "ingestion.apply", { source_item_id: received.id, expected_revisions: prepared.refs, preview_digest: prepared.digest, acknowledge_similar: true });
  await page.goto(`/records/review?source=${received.id}`);
  const panel = page.getByRole("region", { name: "取り込み内容の確認" }); await expect(panel).toBeVisible();
  const retention = panel.getByTestId("ingestion-retention");
  await retention.getByText("再取込を見分けるために残す情報", { exact: true }).click();
  await expect(retention).toContainText("原文そのものではありません");
  await expect(retention).toContainText("別の出来事として反映することもできます");
  await expect(retention).toContainText("完全消去より前に出力したバックアップから復元すると、消去した原文と候補が戻ります。");
  await retention.getByRole("button", { name: "原文と候補を完全消去", exact: true }).click();
  await retention.getByRole("button", { name: "完全消去する", exact: true }).click();
  await expect(panel.getByTestId("ingestion-erased")).toBeVisible();
  await expect(panel.getByRole("button", { name: "原文と候補を完全消去", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "候補を訂正・再処理", exact: true })).toHaveCount(0);
  const after = await item(page, received.id);
  expect(after).toMatchObject({ raw_text: "", candidate: null, state: "applied" });
  const purchase = after.effects.find(e => e.type === "purchase")!;
  expect(purchase.status).toBe("active");
  expect(JSON.stringify(await read(page, "/api/lp2/export"))).not.toContain(raw);
});
