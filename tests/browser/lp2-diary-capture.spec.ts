import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";
import { unusedDay } from "./own-data";

// #230 C06: the diary on /capture. A diary is saved with no AI permission and survives a reload; with the diary's own
// local permission a mixed diary is extracted by the in-process local model, only recordable events become items (a stock
// change stays manual-only), one is excluded, the clear ones are batch-applied (a payment with no linked expense is a conflict decided on its own),
// an applied one links to its canonical record and is undone with the diary text and provenance kept; a failed run is
// retried. Real reads and Commands against a synthetic LP2 database. The diary permission is per owner, so tests run serially.
// Each diary is dated on an unused day (own-data.ts): records of the same day would be similar ones, held back from a batch.
test.describe.configure({ mode: "serial" });
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
// Letters only: digits next to the local model's unit words (g, L, 本…) would be read as quantities.
const letters = "abcdefhjkmnprstuvwxyz";
const tagOf = () => Array.from({ length: 6 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");
type Ref = { type: string; id: string; revision: number };
type Overview = { permission: { enabled: boolean; expires_at: string | null; ref: Ref } | null; selected_source?: { raw_text: string };
  provenance?: { source_item_id: string; event_classification: string; evidence_spans: { quote: string }[] }[] };

let session: Awaited<ReturnType<ReturnType<Page["context"]>["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin());
  session = await page.context().cookies();
}
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
async function overview(page: Page, sourceId?: string): Promise<Overview> {
  const response = await page.request.get(`/api/lp2/diary-ingestion${sourceId ? `?source_id=${sourceId}` : ""}`);
  expect(response.status()).toBe(200); return response.json();
}
async function revokeDiaryPermission(page: Page) {
  const { permission } = await overview(page);
  if (permission?.enabled) await command(page, "diary.permission.revoke", { expected_revisions: [permission.ref] });
}
async function grantDiaryPermission(page: Page) {
  const { permission } = await overview(page);
  await command(page, "diary.permission.save", { expected_revisions: permission ? [permission.ref] : [], enabled: true, destination: "local_only", allow_external_ai: false,
    expires_at: new Date(Date.now() + 86_400_000).toISOString() });
}
const plus = (page: Page) => page.getByRole("button", { name: "記録を追加" }).filter({ visible: true });
const sourceIdOf = (page: Page) => new URL(page.url()).searchParams.get("diary")!;
const card = (page: Page, classification: string) => page.getByTestId("diary-candidate").and(page.locator(`[data-classification="${classification}"]`));

test("「＋」 → メモ・日記 opens /capture and a diary saved with AI off survives a reload", async ({ page }) => {
  await useSession(page);
  await revokeDiaryPermission(page);
  await page.goto("/home");
  await plus(page).click();
  await page.getByRole("dialog", { name: "記録を追加" }).getByRole("link", { name: "メモ・日記", exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === "/capture");
  await expect(page.getByTestId("diary-permission-status")).toContainText("停止中");
  const text = `日記の保存テスト ${tagOf()}\n今日は静かに過ごした。`;
  await page.getByTestId("diary-raw-text").fill(text);
  await page.getByTestId("diary-save-button").click();
  await expect(page.getByText("日記を保存しました。")).toBeVisible();
  await expect(page).toHaveURL(url => url.searchParams.has("diary"));
  await page.reload();
  await expect(page.getByTestId("diary-raw-text")).toHaveValue(text);
  await expect(page.getByTestId("diary-source-select").locator("option:checked")).toContainText("版1");
  expect((await overview(page, sourceIdOf(page))).selected_source?.raw_text).toBe(text);
  // Extraction stays unavailable without the diary permission.
  await expect(page.getByTestId("diary-extract-button")).toBeDisabled();
});

test("a mixed diary is extracted locally, reviewed, batch-applied and undone with its text and provenance kept", async ({ page }) => {
  await useSession(page);
  await revokeDiaryPermission(page);
  const tag = tagOf(), amount = 1000 + Math.floor(Math.random() * 8000), item = `牛乳${tag}`;
  const diary = [await unusedDay(page), `散歩${tag}をした。`, `朝食にトースト${tag}を食べた。`, `スーパーで${item}を1本${amount}円で買った。`, `現金で${amount}円支払った。`,
    `${item}の在庫を1本増やした。`, "明日は映画に行く予定。", "ジムに行かなかった。", "友人がケーキを食べた。"].join("\n");
  await page.goto("/capture");
  await page.getByTestId("diary-raw-text").fill(diary);
  await page.getByTestId("diary-save-button").click();
  await expect(page).toHaveURL(url => url.searchParams.has("diary"));
  const sourceId = sourceIdOf(page);

  await page.getByTestId("diary-permit-local").click();
  await expect(page.getByTestId("diary-permission-status")).toContainText("有効");
  await expect(page.getByTestId("diary-permission-status")).toContainText("ローカル抽出");
  await page.getByTestId("diary-extract-button").click();
  await expect(page.getByTestId("diary-extract-done")).toContainText("記録しない 3件");

  // Planned, not occurred and another person's events are never items; the stock change is manual-only.
  const list = page.getByTestId("diary-candidate-list");
  await expect(page.getByTestId("diary-candidate")).toHaveCount(5);
  for (const word of ["映画", "ジム", "ケーキ"]) await expect(list).not.toContainText(word);
  await page.getByTestId("diary-excluded").locator("summary").click();
  for (const reason of ["予定", "しなかったこと", "本人以外の行動"]) await expect(page.getByTestId("diary-excluded")).toContainText(reason);
  const stock = card(page, "stock_change");
  await expect(stock.getByTestId("diary-manual-only")).toContainText("在庫の増減は日記からは記録しません");
  await expect(stock.getByTestId("diary-candidate-check")).toHaveCount(0);
  await expect(card(page, "activity").getByTestId("diary-evidence")).toContainText(`散歩${tag}をした`);

  // Exclude one item.
  await card(page, "meal").getByTestId("diary-exclude-item").click();
  await expect(card(page, "meal").getByTestId("diary-candidate-state")).toHaveText("除外・取消済み");

  // Batch-apply the rest: the payment has no linked expense or account yet, a conflict decided on its own (#231 B09), so it
  // cannot be chosen for a batch at all.
  await expect(card(page, "payment")).toHaveAttribute("data-priority", "conflict");
  await expect(card(page, "payment").getByTestId("diary-candidate-check")).toHaveCount(0);
  for (const kind of ["activity", "purchase"]) await card(page, kind).getByTestId("diary-candidate-check").check();
  await page.getByTestId("diary-batch-apply").click();
  await expect(card(page, "activity").getByTestId("diary-candidate-state")).toHaveText("反映済み");
  await expect(card(page, "purchase").getByTestId("diary-candidate-state")).toHaveText("反映済み");
  await expect(card(page, "payment").getByTestId("diary-candidate-state")).toHaveText("確認待ち");

  // The applied activity links to its canonical record, and is undone with the diary kept.
  const activity = card(page, "activity");
  await expect(activity.getByTestId("diary-canonical-link")).toHaveAttribute("href", /\/.+/);
  await activity.getByTestId("diary-undo-item").click();
  await activity.getByTestId("diary-undo-confirm").click();
  await expect(activity.getByTestId("diary-candidate-state")).not.toHaveText("反映済み");
  await expect(activity.getByTestId("diary-undo-item")).toHaveCount(0);
  await expect(page.getByTestId("diary-raw-text")).toHaveValue(diary);
  await expect(activity.getByTestId("diary-evidence")).toContainText(`散歩${tag}をした`);
  const kept = await overview(page, sourceId);
  expect(kept.selected_source?.raw_text).toBe(diary);
  expect(kept.provenance?.map(p => p.event_classification).sort()).toEqual(["activity", "meal", "payment", "purchase", "stock_change"]);
});

test("a failed extraction run shows an alert and a retry that completes it", async ({ page }) => {
  await useSession(page);
  await grantDiaryPermission(page);
  const tag = tagOf(), diary = `${await unusedDay(page)}\n読書${tag}をした。`;
  const saved = await command<{ source_id: string }>(page, "diary.source.save", { expected_revisions: [], raw_text: diary, observed_at: new Date().toISOString(), timezone: zone });
  let failNext = true;
  await page.route("**/api/lp2/diary-ingestion", async route => {
    if (route.request().method() === "POST" && failNext) { failNext = false; return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "internal", message: "synthetic failure" }) }); }
    return route.fallback();
  });
  await page.goto(`/capture?diary=${saved.source_id}`);
  await expect(page.getByTestId("diary-raw-text")).toHaveValue(diary);
  await page.getByTestId("diary-extract-button").click();
  const failure = page.getByTestId("diary-extract-error");
  await expect(failure).toHaveAttribute("role", "alert");
  await expect(failure.getByTestId("diary-retry-button")).toBeVisible();
  await page.unrouteAll();
  await failure.getByTestId("diary-retry-button").click();
  await expect(page.getByTestId("diary-extract-done")).toContainText("候補 1件");
  await expect(card(page, "activity").getByTestId("diary-evidence")).toContainText(`読書${tag}をした`);
});
