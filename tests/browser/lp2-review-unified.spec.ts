import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";
import type { IngestionItem, IngestionPage } from "../../src/contracts/lp2-ingestion";

// #231 B09: one candidate review on /records/review and /capture. Both list what must be decided by hand (conflict,
// ambiguous, needs review) above the clear candidates, mark status and certainty in words (unknown is 不明, never 0), keep the
// source evidence one step away, batch-apply only clear candidates the person selected (a similar record found by the preview
// is held back and moved up), and offer reject, undo and retry per item. Priority comes from the server's stored review
// flags, never from reason text, and pressed controls keep focus. Nothing is applied automatically. Real reads and
// Commands against a synthetic LP2 database; the diary permission is per owner, so tests run serially.
test.describe.configure({ mode: "serial" });
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
type Ref = { type: string; id: string; revision: number };
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
const rank: Record<string, number> = { conflict: 0, ambiguous: 1, needs_review: 2, clear: 3, settled: 4 };
/** The cards' priorities in screen order never go back up: everything to decide by hand is above the clear ones. */
async function expectReviewOrder(cards: Locator) {
  const order = await cards.evaluateAll(list => list.map(element => element.getAttribute("data-priority") ?? ""));
  const ranks = order.map(p => rank[p] ?? -1);
  expect(ranks.every(r => r >= 0), `known priorities: ${order.join(",")}`).toBe(true);
  expect(ranks, `review order: ${order.join(",")}`).toEqual([...ranks].sort((a, b) => a - b));
  return order;
}
/** Every unknown value reads 不明; none is shown as 0. */
async function expectUnknownNotZero(scope: Locator) {
  const unknown = scope.locator('[data-certainty="unknown"] [data-value]');
  for (const text of await unknown.allTextContents()) expect(text).toBe("不明");
  for (const value of await unknown.evaluateAll(list => list.map(element => element.getAttribute("data-value")))) expect(value).toBe("unknown");
}

test("/records/review puts candidates to decide first, batch-applies only clear ones and leaves conflicts, reject, undo and retry to each item", async ({ page }) => {
  test.setTimeout(120000);
  await apiLogin(page, origin());
  const tag = crypto.randomUUID().slice(0, 8), connectionName = `統一確認-${tag}`;
  // A far-future synthetic day and odd amounts, so no earlier record is a similar one.
  const day = new Date(Date.UTC(2200, 0, 1) + Math.floor(Math.random() * 36500) * 86400000).toISOString().slice(0, 10), base = 1000 + Math.floor(Math.random() * 8000);
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: connectionName, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
  const received: string[] = [];
  const receive = async (payload: Record<string, unknown>) => {
    const result = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: null, source_revision: null, observed_on: day, ...payload });
    received.push(result.id); return result;
  };
  const purchaseOf = (title: string, amount: number) => ({ kind: "purchase", content: { title, purchased_on: day, lines: [{ name: title, unit: "個", product_kind: "material", quantity: 1, amount, domains: [], stock_effect: "none" }] } });
  const item = (id: string) => read<IngestionItem>(page, `/api/lp2/ingestion?id=${id}`);
  let existingId: string | null = null;
  try {
    const clear = `明確な購入-${tag}`, versioned = `訂正版の購入-${tag}`, similar = `似た購入-${tag}`;
    // An earlier purchase on the same day and amount, applied first: the next one is a similar record only its preview finds.
    const existing = await receive({ raw_text: `既存の購入 ${tag}`, candidate: purchaseOf(`既存の購入-${tag}`, base + 5) });
    existingId = existing.id;
    const existingPreview = await (await page.request.post("/api/lp2/ingestion", { headers: { origin: origin() }, data: { source_item_id: existing.id } })).json() as { refs: Ref[]; digest: string };
    await command(page, "ingestion.apply", { source_item_id: existing.id, expected_revisions: existingPreview.refs, preview_digest: existingPreview.digest });
    const clearItem = await receive({ raw_text: `合成レシート ${tag}: ${clear} ${base}円`, candidate: purchaseOf(clear, base) });
    const firstVersion = await receive({ raw_text: `${versioned} 版1`, external_id: `${tag}-v`, source_revision: "1", candidate: purchaseOf(`${versioned}（旧）`, base + 1) });
    const versionItem = await receive({ raw_text: `${versioned} 版2`, external_id: `${tag}-v`, source_revision: "2", candidate: purchaseOf(versioned, base + 2) });
    const manualItem = await receive({ raw_text: `候補のない原文 ${tag}`, candidate: null });
    await receive({ raw_text: `支払 ${tag} ${base + 3}円`, candidate: { kind: "payment", amount: base + 3, paid_on: null, transaction_id: null, account_id: null } });
    await receive({ raw_text: `合成レシート ${tag}: ${similar}`, candidate: purchaseOf(similar, base + 5) });

    await page.goto("/records/review");
    const queue = page.getByRole("region", { name: "確認待ちの記録", exact: true });
    const cards = queue.getByTestId("review-candidate").filter({ hasText: connectionName });
    const card = (title: string) => cards.filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    const manual = cards.filter({ hasText: "記録の内容を入力してください" }), payment = card("支払・原文").filter({ hasText: "反映前に内容を確認してください" });
    await expect(cards).toHaveCount(6);

    // #231 B09: priority comes from stored structure, ordered by the server across the whole queue. The first version of the
    // corrected item reads 反映前に内容を確認してください, yet a later version is waiting: a conflict. So is the payment with no
    // expense or account chosen. The latest version is to compare; the item with no candidate needs input.
    await expect(card(`${versioned}（旧）`)).toHaveAttribute("data-priority", "conflict");
    await expect(card(`${versioned}（旧）`)).toContainText("同じ識別子の新しい版が届いています");
    await expect(payment).toHaveAttribute("data-priority", "conflict");
    await expect(card(versioned)).toHaveAttribute("data-priority", "ambiguous");
    await expect(card(versioned)).toContainText("要比較");
    await expect(manual).toHaveAttribute("data-priority", "needs_review");
    await expect(card(clear)).toHaveAttribute("data-priority", "clear");
    await expect(card(similar)).toHaveAttribute("data-priority", "clear");
    await expect(card(clear).getByTestId("review-candidate-state")).toHaveText("確認待ち");
    await expectReviewOrder(queue.getByTestId("review-candidate"));
    const titles = await cards.locator("h3").allTextContents();
    expect(titles.indexOf(versioned)).toBeLessThan(titles.indexOf(clear));
    expect(titles.indexOf(`${versioned}（旧）`)).toBeLessThan(titles.indexOf(versioned));
    // Fixed guidance is not a live region (a list of conflicts never mounts several alerts).
    await expect(queue.getByTestId("review-guidance").first()).toBeVisible();
    await expect(queue.getByTestId("review-candidate").locator('[role="alert"]')).toHaveCount(0);
    // Proposed values are estimated, a missing one is unknown (不明), never 0; the raw text is one press away.
    await expect(card(clear).locator('[data-field="line-0-amount"]')).toHaveAttribute("data-certainty", "estimated");
    await expect(payment.locator('[data-field="date"]')).toHaveAttribute("data-certainty", "unknown");
    await expect(payment.locator('[data-field="date"] [data-value]')).toHaveText("不明");
    await expectUnknownNotZero(queue);
    await card(clear).getByRole("button", { name: "原文（根拠）を表示", exact: true }).click();
    await expect(card(clear).getByTestId("review-evidence")).toContainText(`合成レシート ${tag}`);

    // Only clear candidates can be chosen; nothing is chosen for the person.
    for (const c of [card(`${versioned}（旧）`), card(versioned), manual, payment]) await expect(c.getByTestId("review-candidate-check")).toHaveCount(0);
    for (const c of [card(clear), card(similar)]) await expect(c.getByTestId("review-candidate-check")).not.toBeChecked();
    await expect(page.getByTestId("review-batch-apply")).toBeDisabled();
    await expect(page.getByTestId("review-batch-counts")).toContainText("1件ずつ確認");
    // Pressing select-all keeps focus on it (it becomes unavailable, not removed or natively disabled).
    const selectAll = page.getByTestId("review-batch-select-all"), apply = page.getByTestId("review-batch-apply");
    await selectAll.click();
    await expect(selectAll).toBeFocused();
    await expect(selectAll).toHaveAttribute("aria-disabled", "true");
    for (const c of [card(clear), card(similar)]) await expect(c.getByTestId("review-candidate-check")).toBeChecked();
    // Select-all takes every clear candidate of the queue: on a shared synthetic server other stories may have left some.
    const chosen = await queue.getByTestId("review-candidate-check").evaluateAll(boxes => boxes.filter(box => (box as HTMLInputElement).checked).length);
    expect(chosen).toBeGreaterThanOrEqual(2);
    await expect(apply).toHaveText(`選んだ候補をまとめて反映（${chosen}件）`);
    await apply.click();
    // The similar purchase's preview finds the applied one: it is held back, moved up and decided by hand. Focus stays on apply.
    await expect(page.getByTestId("review-batch-blocked")).toContainText(similar);
    await expect(card(clear)).toHaveCount(0);
    await expect.poll(async () => (await item(clearItem.id)).state).toBe("applied");
    await expect(apply).toBeFocused();
    await expect(card(similar)).toHaveAttribute("data-priority", "ambiguous");
    await expect(card(similar).getByTestId("review-candidate-check")).toHaveCount(0);
    await expect(card(similar).getByTestId("review-guidance")).toContainText("1件ずつ");
    await expectReviewOrder(queue.getByTestId("review-candidate"));

    // B09-5: from starting the correction (内容を確認), the evidence and the impact diff are each reached in at most two selections.
    await payment.getByRole("button", { name: "内容を確認", exact: true }).click();
    const panel = page.getByRole("region", { name: "取り込み内容の確認", exact: true });
    await expect(panel.getByRole("heading", { name: "取り込み内容の確認", exact: true })).toBeFocused();
    let selections = 0;
    await panel.locator("summary", { hasText: "保存した原文・版" }).click(); selections++;
    await expect(panel.getByText(`支払 ${tag} ${base + 3}円`, { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "反映する差分を確認", exact: true }).click(); selections++;
    const diff = panel.getByRole("region", { name: "反映する差分", exact: true });
    await expect(diff).toBeVisible();
    await expect(diff).toBeFocused();
    expect(selections).toBeLessThanOrEqual(2);
    // The conflict on its own: the open review shows the same priority and keeps 反映 unavailable.
    await expect(panel.getByTestId("review-detail-state")).toHaveAttribute("data-priority", "conflict");
    await expect(panel.getByTestId("review-detail-guidance")).toBeVisible();
    await expect(panel.getByRole("button", { name: "確認した内容で反映", exact: true })).toBeDisabled();
    await panel.getByRole("button", { name: "入力に戻る", exact: true }).click();
    await expect(panel.getByRole("button", { name: "反映する差分を確認", exact: true })).toBeFocused();
    await panel.getByRole("button", { name: "閉じる", exact: true }).click();
    // Closing returns focus to the button that opened the review.
    await expect(payment.getByRole("button", { name: "内容を確認", exact: true })).toBeFocused();

    // Reject: the item without a candidate is withdrawn and leaves the queue; the redrawn review keeps focus.
    await manual.getByRole("button", { name: "内容を確認", exact: true }).click();
    await expect(panel.getByTestId("review-detail-state")).toContainText("確認待ち");
    await panel.getByRole("button", { name: "候補の反映を中止", exact: true }).click();
    await expect(panel.getByTestId("review-detail-state")).toContainText("中止・取消済み");
    await expect(panel.getByRole("heading", { name: "取り込み内容の確認", exact: true })).toBeFocused();
    await expect(manual).toHaveCount(0);
    expect((await item(manualItem.id)).state).toBe("rejected");

    // Retry: the changed version is processed again and is not applied by it. Its reason text changes, its priority does not.
    const before = (await item(versionItem.id)).ref.revision;
    await page.goto(`/records/review?source=${versionItem.id}`);
    await expect(panel.getByTestId("review-detail-state")).toHaveAttribute("data-priority", "ambiguous");
    await panel.getByRole("button", { name: "候補を訂正・再処理", exact: true }).click();
    await expect.poll(async () => (await item(versionItem.id)).ref.revision).toBeGreaterThan(before);
    const retried = await item(versionItem.id);
    expect(retried.state).not.toBe("applied");
    expect(retried.review.priority).toBe("ambiguous");
    await expect(panel.getByTestId("review-detail-state")).toHaveAttribute("data-priority", "ambiguous");
    await expect(card(versioned)).toHaveAttribute("data-priority", "ambiguous");
    expect((await item(firstVersion.id)).review.priority).toBe("conflict");

    // Undo: the batch-applied purchase is cancelled with its raw text kept.
    await page.goto(`/records/review?source=${clearItem.id}`);
    await expect(panel.getByTestId("review-detail-state")).toContainText("反映済み");
    await panel.getByRole("button", { name: "反映した事実の取消を確認", exact: true }).click();
    await panel.getByRole("button", { name: "原文を残して事実を取り消す", exact: true }).click();
    await expect.poll(async () => (await item(clearItem.id)).state).not.toBe("applied");
    await expect(panel.getByTestId("review-detail-state")).not.toContainText("反映済み");
    expect((await item(clearItem.id)).raw_text).toBe(`合成レシート ${tag}: ${clear} ${base}円`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  } finally {
    // Leave the shared queue as it was: whatever this run left waiting is withdrawn (its raw text and history stay).
    const failures: string[] = [];
    for (const id of received) {
      const response = await page.request.get(`/api/lp2/ingestion?id=${id}`);
      if (!response.ok()) { failures.push(`${id}: read ${response.status()}`); continue; }
      const current = await response.json() as IngestionItem;
      if (current.state !== "needs_review") continue;
      const rejected = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind: "ingestion.reject", payload: { operation_key: crypto.randomUUID(), source_item_id: id, expected_revisions: [current.ref] } } });
      if (rejected.status() !== 200) failures.push(`${id}: reject ${rejected.status()} ${await rejected.text()}`);
    }
    // The purchase applied first as an existing record is cancelled again, its raw text kept.
    if (existingId) {
      const cancel = await page.request.get(`/api/lp2/ingestion-cancel-preview?id=${existingId}`);
      if (cancel.ok()) {
        const preview = await cancel.json() as { refs: Ref[]; digest: string };
        const cancelled = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind: "ingestion.cancel", payload: { operation_key: crypto.randomUUID(), source_item_id: existingId, expected_revisions: preview.refs, preview_digest: preview.digest } } });
        if (cancelled.status() !== 200) failures.push(`${existingId}: cancel ${cancelled.status()} ${await cancelled.text()}`);
      } else failures.push(`${existingId}: cancel preview ${cancel.status()}`);
    }
    expect(failures, "withdraw every item this run left waiting in the shared queue").toEqual([]);
  }
});

// #231 B09 review: the queue's order is computed per read, so a next page whose total differs reads the first page again.
// The person is told, 続きを表示 shows busy until that page answers, and it happens once: a queue that keeps changing is
// then appended (id de-dup) so it can still be read past its first page. The totals and cursors are rewritten in the
// browser; the items are the server's.
test("/records/review says when the queue changed under 続きを表示, reads it again from the start once, then appends", async ({ page }) => {
  await apiLogin(page, origin());
  const tag = crypto.randomUUID().slice(0, 8);
  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `再読込-${tag}`, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
  const waiting = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: null, source_revision: null, observed_on: null, raw_text: `候補のない原文 ${tag}`, candidate: null });
  let firstReads = 0, shownFirst: IngestionItem | null = null, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const isQueue = (url: URL) => url.pathname === "/api/lp2/ingestion" && url.searchParams.get("order") === "review";
  await page.route(isQueue, async route => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    if (cursor === null) {
      const read = ++firstReads;
      if (read > 1) await held;
      const response = await route.fetch(), body = await response.json() as IngestionPage<IngestionItem>;
      shownFirst ??= body.items[0];
      return route.fulfill({ response, json: { ...body, total_count: 100 + read, has_more: true, next_cursor: read === 1 ? "changed" : "changed-again" } });
    }
    // "changed": the queue grew, so the first page is read again. "changed-again": it grew again; this page is appended
    // with the item already shown left out.
    if (cursor === "changed") return route.fulfill({ json: { items: [], total_count: 150, has_more: true, next_cursor: "never" } });
    return route.fulfill({ json: { items: [shownFirst!, { ...shownFirst!, id: crypto.randomUUID() }], total_count: 160, has_more: false, next_cursor: null } });
  });
  try {
    await page.goto("/records/review");
    const queue = page.getByRole("region", { name: "確認待ちの記録", exact: true });
    const cards = queue.getByTestId("review-candidate"), more = queue.getByRole("button", { name: /^続きを表示/ });
    const notice = queue.getByTestId("review-list-notice");
    await expect(cards.first()).toBeVisible();
    const before = await cards.count();
    await expect(notice).toHaveText("");
    await more.click();
    await expect.poll(() => firstReads).toBe(2);
    await expect(more).toHaveAttribute("aria-busy", "true");
    await expect(more).toBeFocused();
    release();
    await expect(notice).toHaveText("一覧が変わったため、最初から読み込み直しました。");
    await expect(notice).toHaveRole("status");
    await expect(more).not.toHaveAttribute("aria-busy");
    await expect(cards).toHaveCount(before);
    await more.click();
    await expect(cards).toHaveCount(before + 1);
    await expect(more).toHaveCount(0);
    // The notice belonged to the restart: it clears once a next page was appended after it.
    await expect(notice).toHaveText("");
    expect(firstReads).toBe(2);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    const current = await read<IngestionItem>(page, `/api/lp2/ingestion?id=${waiting.id}`);
    if (current.state === "needs_review") await command(page, "ingestion.reject", { source_item_id: waiting.id, expected_revisions: [current.ref] });
  }
});

// Letters only: digits next to the local model's unit words (g, L, 本…) would be read as quantities.
const letters = "abcdefhjkmnprstuvwxyz";
const tagOf = () => Array.from({ length: 6 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

test("/capture reviews diary candidates by the same rules: decide-first order, clear-only batch, conflict on its own, exclude, reprocess and undo", async ({ page }) => {
  test.setTimeout(120000);
  await apiLogin(page, origin());
  const { permission } = await read<{ permission: { ref: Ref } | null }>(page, "/api/lp2/diary-ingestion");
  await command(page, "diary.permission.save", { expected_revisions: permission ? [permission.ref] : [], enabled: true, destination: "local_only", allow_external_ai: false, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  const tag = tagOf(), amount = 1000 + Math.floor(Math.random() * 8000), product = `牛乳${tag}`;
  const diary = [today(), `散歩${tag}をした。`, `朝食にトースト${tag}を食べた。`, `スーパーで${product}を1本${amount}円で買った。`, `現金で${amount}円支払った。`, `${product}の在庫を1本増やした。`].join("\n");
  const saved = await command<{ source_id: string }>(page, "diary.source.save", { expected_revisions: [], raw_text: diary, observed_at: new Date().toISOString(), timezone: zone });
  await page.goto(`/capture?diary=${saved.source_id}`);
  await expect(page.getByTestId("diary-raw-text")).toHaveValue(diary);
  await page.getByTestId("diary-extract-button").click();
  await expect(page.getByTestId("diary-extract-done")).toBeVisible();

  const cards = page.getByTestId("diary-candidate");
  const card = (classification: string) => cards.and(page.locator(`[data-classification="${classification}"]`));
  await expect(cards).toHaveCount(5);
  // The manual-only stock change is to decide by hand: above every clear candidate, never in a batch.
  await expect(card("stock_change")).toHaveAttribute("data-priority", "needs_review");
  await expect(card("stock_change").getByTestId("diary-candidate-check")).toHaveCount(0);
  await expectReviewOrder(cards);
  await expect(page.getByTestId("diary-batch-counts")).not.toHaveAttribute("data-individual", "0");
  // The diary quote is inline (no interaction), each card says its state in words, and unknown values read 不明.
  await expect(card("activity").getByTestId("diary-evidence")).toContainText(`散歩${tag}をした`);
  await expect(card("activity").getByTestId("diary-candidate-state")).toHaveText("確認待ち");
  await expectUnknownNotZero(page.getByTestId("diary-candidate-list"));
  // The diff is one step from starting a correction (確認・修正): the review takes focus, and closing it gives focus back.
  await card("meal").getByTestId("diary-preview-item").click();
  await expect(card("meal").getByTestId("diary-review")).toBeFocused();
  await expect(card("meal").getByTestId("diary-review").getByRole("region", { name: "反映する差分" })).toBeVisible();
  await card("meal").getByTestId("diary-review").getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(card("meal").getByTestId("diary-preview-item")).toBeFocused();

  // Exclude one item: the redrawn card takes focus.
  await card("meal").getByTestId("diary-exclude-item").click();
  await expect(card("meal").getByTestId("diary-candidate-state")).toHaveText("除外・取消済み");
  await expect(card("meal")).toHaveAttribute("data-priority", "settled");
  await expect(card("meal")).toBeFocused();
  // B09-4: an excluded item that applied nothing is processed again (back to waiting), then excluded again.
  await expect(card("meal").getByTestId("diary-retry-item")).toHaveText("確認待ちに戻す（再処理）");
  await card("meal").getByTestId("diary-retry-item").click();
  await expect(card("meal").getByTestId("diary-candidate-state")).toHaveText("確認待ち");
  await expect(card("meal")).toHaveAttribute("data-priority", "clear");
  await expect(card("meal")).toBeFocused();
  await card("meal").getByTestId("diary-exclude-item").click();
  await expect(card("meal").getByTestId("diary-candidate-state")).toHaveText("除外・取消済み");

  // The payment has no expense or account chosen: a conflict from the start, decided on its own, never in a batch.
  await expect(card("payment")).toHaveAttribute("data-priority", "conflict");
  await expect(card("payment").getByTestId("diary-candidate-check")).toHaveCount(0);
  await expect(card("payment").getByTestId("diary-guidance")).toContainText("1件ずつ");
  await expect(page.getByTestId("diary-candidate-list").locator('[role="alert"]')).toHaveCount(0);

  // Batch: nothing is pre-selected; select-all takes only the clear candidates and keeps focus.
  await expect(page.getByTestId("diary-batch-apply")).toBeDisabled();
  for (const kind of ["activity", "purchase"]) await expect(card(kind).getByTestId("diary-candidate-check")).not.toBeChecked();
  await page.getByTestId("diary-batch-select-all").click();
  await expect(page.getByTestId("diary-batch-select-all")).toBeFocused();
  for (const kind of ["activity", "purchase"]) await expect(card(kind).getByTestId("diary-candidate-check")).toBeChecked();
  await expect(page.getByTestId("diary-batch-apply")).toHaveText("選んだ候補をまとめて反映（2件）");
  await page.getByTestId("diary-batch-apply").click();
  await expect(card("activity").getByTestId("diary-candidate-state")).toHaveText("反映済み");
  await expect(card("purchase").getByTestId("diary-candidate-state")).toHaveText("反映済み");
  await expect(page.getByTestId("diary-batch-apply")).toBeFocused();
  await expect(card("payment").getByTestId("diary-candidate-state")).toHaveText("確認待ち");
  await expectReviewOrder(cards);

  // Undo: the applied activity is cancelled with the diary text and its evidence kept.
  const activity = card("activity");
  await activity.getByTestId("diary-undo-item").click();
  await activity.getByTestId("diary-undo-confirm").click();
  await expect(activity.getByTestId("diary-candidate-state")).not.toHaveText("反映済み");
  await expect(activity.getByTestId("diary-evidence")).toContainText(`散歩${tag}をした`);
  await expect(page.getByTestId("diary-raw-text")).toHaveValue(diary);

  // Leave the payment and the stock change as they were found: excluded, with the diary kept.
  for (const kind of ["payment", "stock_change"]) {
    await card(kind).getByTestId("diary-exclude-item").click();
    await expect(card(kind).getByTestId("diary-candidate-state")).toHaveText("除外・取消済み");
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
