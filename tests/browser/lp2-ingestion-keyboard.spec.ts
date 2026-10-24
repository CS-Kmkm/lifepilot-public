import { expect, test, type Locator, type Page } from "@playwright/test";
import type { IngestionItem } from "../../src/contracts/lp2-ingestion";

// #108 Records (PC/360px/keyboard): among several received candidates, only the exception is corrected, with the keyboard
// alone, in the review queue at /records/review. Setup uses the canonical HTTP Commands; every date is a far-future synthetic day.
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: Record<string, unknown>): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
/**
 * Tab, and only Tab, until target has the focus. Should the target lie behind the focus (the control that had it was disabled
 * or made inert and the browser resumed elsewhere), Shift+Tab walks back. A target reached by neither is a keyboard gap.
 */
async function tabTo(page: Page, target: Locator, limit = 300) {
  await expect(target).toBeVisible(); await expect(target).toBeEnabled();
  for (const key of ["Tab", "Shift+Tab"]) for (let step = 0; step < limit; step++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  throw new Error(`keyboard gap: ${target} is not reachable with Tab or Shift+Tab`);
}

for (const width of [1440, 360]) test(`the keyboard alone corrects only the ingestion exception and keeps what it did not correct unknown (${width}px)`, async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width, height: 900 });
  expect((await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } })).status()).toBe(200);
  const tag = crypto.randomUUID().slice(0, 8);
  const dayAt = (start: number, offset: number) => new Date(start + offset * 86400000).toISOString().slice(0, 10);
  let start = Date.UTC(2120, 0, 1) + Math.floor(Math.random() * 10000) * 86400000, free = false;
  for (let attempt = 0; attempt < 20; attempt++, start += 3 * 86400000) {
    const existing = await read<{ items: unknown[] }>(page, `/api/lp2/search?type=purchase&from=${dayAt(start, 0)}&to=${dayAt(start, 2)}&undated=false&limit=1`);
    if (!existing.items.length) { free = true; break; }
  }
  expect(free, "find three synthetic days without purchases, so no similar purchase needs acknowledging").toBe(true);
  // Every item this run receives is recorded at once, so the cleanup below covers a setup that fails part way.
  const received: string[] = [];
  try {
    const product = async (name: string, unit: string, domain: string) => (await command<{ product_id: string }>(page, "product.create", { name, unit, product_kind: "material", domains: [domain] })).product_id;
    const rice = await product(`米-${tag}`, "袋", "food"), soap = await product(`洗剤-${tag}`, "本", "household");
    const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `例外の訂正-${tag}`, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
    const known = (productId: string, name: string, unit: string, quantity: number, amount: number, domain: string) => ({ product_id: productId, name, unit, product_kind: "material", quantity, amount, domains: [domain], stock_effect: "none" });
    const receive = async (key: string, raw: string, title: string, day: string, lines: object[]) => {
      const result = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: `${tag}-${key}`, source_revision: "1", raw_text: raw, observed_on: day, candidate: { kind: "purchase", content: { title, purchased_on: day, lines } } });
      received.push(result.id); return result;
    };
    const usual = `いつもの米-${tag}`, misread = `読み違いのある買い物-${tag}`, usualTwo = `いつもの米2袋-${tag}`, stranger = `見慣れない品-${tag}`, day = dayAt(start, 1);
    // Clean: every line is a known Product with its quantity, amount and Domain.
    const first = await receive("a", `synthetic receipt ${tag}: 米 1袋 500円`, usual, dayAt(start, 0), [known(rice, `米-${tag}`, "袋", 1, 500, "food")]);
    // The exception: the soap's 398円 was read as 3980円, and the second line names a product never recorded, with no quantity
    // and no Domain. The person corrects the misread amount only.
    const exception = await receive("x", `synthetic receipt ${tag}: 洗剤 1本 398円 / 見慣れない品 120円`, misread, day,
      [known(soap, `洗剤-${tag}`, "本", 1, 3980, "household"), { name: stranger, unit: "個", product_kind: "material", quantity: null, amount: 120, domains: [], stock_effect: "none" }]);
    const last = await receive("b", `synthetic receipt ${tag}: 米 2袋 1000円`, usualTwo, dayAt(start, 2), [known(rice, `米-${tag}`, "袋", 2, 1000, "food")]);
    const item = (id: string) => read<IngestionItem>(page, `/api/lp2/ingestion?id=${id}`);
    const untouched = [await item(first.id), await item(last.id)];
    await page.goto("/records/review");
    const queue = page.getByRole("region", { name: "確認待ちの記録", exact: true });
    const article = (title: string) => queue.locator("article").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    // The queue lists newest first, so this run's three items are on its first page.
    for (const title of [usual, misread, usualTwo]) await expect(article(title)).toHaveCount(1);
    // Keyboard only from here: no click, focus(), fill(), check() or selectOption(). Any pointer input would be counted.
    await page.evaluate(() => {
      const record = window as unknown as { pointerInputs: number };
      record.pointerInputs = 0;
      for (const kind of ["pointerdown", "mousedown"]) document.addEventListener(kind, () => { record.pointerInputs++; }, true);
    });
    // The landmark: a freshly loaded document starts sequential navigation at its beginning, so the first Tab reaches the
    // shell's skip link (src/features/lp2/Shell.tsx 本文へ移動, as lp2-time.spec.ts checks). From there everything is Tab
    // (Shift+Tab only as the fallback in tabTo) to the named control, then Enter or typing.
    await tabTo(page, page.getByRole("link", { name: "本文へ移動", exact: true }));
    // Tab passes the newer clean item's 内容を確認 and opens only the exception.
    await tabTo(page, article(misread).getByRole("button", { name: "内容を確認", exact: true }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url => url.pathname === "/records/review" && url.searchParams.get("source") === exception.id);
    const panel = page.getByRole("region", { name: "取り込み内容の確認", exact: true });
    const amount = panel.getByLabel("品目 1 の金額（円）", { exact: true });
    await expect(amount).toHaveValue("3980");
    // The unknown line arrives as a new product with no quantity, and it stays so: it is not corrected.
    await expect(panel.getByLabel("品目 2 の商品対応", { exact: true })).toHaveValue("");
    await expect(panel.getByLabel("品目 2 の名前", { exact: true })).toHaveValue(stranger);
    await expect(panel.getByLabel("品目 2 の数量（不明なら空欄）", { exact: true })).toHaveValue("");
    await tabTo(page, amount);
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("398");
    await expect(amount).toHaveValue("398");
    await tabTo(page, panel.getByRole("button", { name: "反映する差分を確認", exact: true }));
    await page.keyboard.press("Enter");
    const diff = panel.getByRole("region", { name: "反映する差分", exact: true });
    await expect(diff).toContainText(`購入・明細・支出を一緒に追加（日付 ${day}）`);
    await expect(diff).toContainText(`洗剤-${tag}: 398円 / 1本`);
    await expect(diff).toContainText(`${stranger}: 120円 / 数量不明個`);
    await expect(diff).not.toContainText("3980円");
    await expect(diff.getByRole("checkbox")).toHaveCount(0);
    await tabTo(page, diff.getByRole("button", { name: "確認した内容で反映", exact: true }));
    await page.keyboard.press("Enter");
    await expect(panel.getByText("本人確認で反映", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { pointerInputs: number }).pointerInputs), "no pointer input reached the page").toBe(0);
    // Only the exception left the queue; the clean items still wait, exactly as received.
    await expect(article(misread)).toHaveCount(0);
    for (const title of [usual, usualTwo]) await expect(article(title)).toHaveCount(1);
    expect([await item(first.id), await item(last.id)]).toEqual(untouched);
    // The applied record is the correction; what was not corrected is neither guessed nor filled in.
    const applied = await item(exception.id);
    expect(applied).toMatchObject({ state: "applied", reason: "本人確認で反映" });
    const interpreted = applied.candidate?.kind === "purchase" ? applied.candidate.content.lines : [];
    expect(interpreted.map(line => line.amount)).toEqual([398, 120]);
    expect(interpreted[1]).toMatchObject({ name: stranger, quantity: null, domains: [] });
    expect(interpreted[1].product_id).toBeUndefined();
    const purchaseId = applied.effects.find(effect => effect.type === "purchase")!.id;
    type Facts = { purchase: { title: string; purchased_on: string | null; status: string }; lines: { id: string; status: string; product_id: string; name: string; quantity: number | null; amount: number; domains: string[] }[]; transactions: { id: string; kind: string; amount: number; status: string }[]; allocations: { transaction_id: string; purchase_line_id: string; amount: number; status: string }[] };
    const facts = await read<Facts>(page, `/api/lp2/purchases?id=${purchaseId}`);
    expect(facts.purchase).toMatchObject({ title: misread, purchased_on: day, status: "active" });
    const lines = facts.lines.filter(line => line.status === "active");
    expect(lines).toHaveLength(2);
    const soapLine = lines.find(line => line.product_id === soap)!;
    expect(soapLine).toMatchObject({ amount: 398, quantity: 1, domains: ["household"] });
    const unknown = lines.find(line => line.product_id !== soap)!;
    expect(unknown).toMatchObject({ name: stranger, amount: 120, quantity: null, domains: [] });
    expect([rice, soap]).not.toContain(unknown.product_id);
    const expenses = facts.transactions.filter(entry => entry.status === "active");
    expect(expenses).toEqual([expect.objectContaining({ kind: "expense", amount: 518 })]);
    // This purchase's own money, read by id (other runs may record money on the same day): the expense is split per line, so
    // the corrected 398円 goes to the household line and the unknown line's 120円 stays on a line with no Domain (unclassified).
    const allocations = facts.allocations.filter(entry => entry.status === "active");
    expect(allocations).toHaveLength(2);
    expect(allocations.every(entry => entry.transaction_id === expenses[0].id)).toBe(true);
    expect(allocations.find(entry => entry.purchase_line_id === soapLine.id)).toMatchObject({ amount: 398 });
    expect(allocations.find(entry => entry.purchase_line_id === unknown.id)).toMatchObject({ amount: 120 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  } finally {
    // Leave the shared queue as it was: whatever this run left waiting is withdrawn (its raw text and history stay).
    // Every item is tried before a failed withdrawal is reported.
    const failures: string[] = [];
    for (const id of received) {
      const response = await page.request.get(`/api/lp2/ingestion?id=${id}`);
      if (!response.ok()) { failures.push(`${id}: read ${response.status()}`); continue; }
      const current = await response.json() as IngestionItem;
      if (current.state !== "needs_review") continue;
      const rejected = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind: "ingestion.reject", payload: { operation_key: crypto.randomUUID(), source_item_id: id, expected_revisions: [current.ref] } } });
      if (rejected.status() !== 200) failures.push(`${id}: reject ${rejected.status()} ${await rejected.text()}`);
    }
    expect(failures, "withdraw every item this run left waiting in the shared queue").toEqual([]);
  }
});
