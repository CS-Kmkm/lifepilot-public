import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { CareDto, OutfitDto, OwnedItemDto, WardrobePage, WearDto } from "../../src/contracts/lp2-wardrobe";

// Real production API stories against LIFEPILOT_TEST_ORIGIN. Seeds are real Commands; only deliberately
// lost answers are intercepted. Data is unique per run (tag) on random far-future dates; the database is never assumed empty.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = `衣${Math.random().toString(36).slice(2, 8)}`;
const base = Date.UTC(2150, 0, 1) + Math.floor(Math.random() * 15000) * 86400000;
const dayAt = (offset: number) => new Date(base + offset * 86400000).toISOString().slice(0, 10);
const zone = "tz=Asia%2FTokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
interface Ref { type: string; id: string; revision: number }
interface ItemRead { item: OwnedItemDto; refs: Ref[] }
interface Facts { purchase: { id: string; status: string }; lines: { id: string; product_id: string; status: string; name: string }[]; transactions: { kind: string; amount: number; status: string }[]; stock_movements: unknown[]; refs: Ref[] }

let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
/** One password login for the whole file (the login route allows 10 per minute); later tests reuse its cookies. */
async function login(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status()).toBe(200);
  session = await page.context().cookies();
}
async function read<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function post(page: Page, kind: string, payload: object) {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  return { status: response.status(), body: await response.json() };
}
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const { status, body } = await post(page, kind, payload);
  expect(status, `${kind}: ${JSON.stringify(body)}`).toBe(200);
  return body;
}
const seedItem = async (page: Page, name: string, extra: object = {}) => (await command<{ owned_item_id: string }>(page, "owned_item.create", { name, ...extra })).owned_item_id;
const itemOf = (page: Page, id: string) => read<ItemRead>(page, `/api/lp2/owned-items?id=${id}`);
/** A full correction from the stored item, the way the contract requires: every field present, refs exact. */
async function correctItem(page: Page, id: string, patch: object) {
  const { item, refs } = await itemOf(page, id);
  await command(page, "owned_item.correct", {
    owned_item_id: id, name: item.name, note: item.note, item_kind: item.item_kind, possession: item.possession, disposed_on: item.disposed_on, acquired_on: item.acquired_on,
    location: item.location, purchase_line: refs.find(ref => ref.type === "purchase_line") ?? null, clothing: item.clothing, images: item.images, domains: item.domains, expected_revisions: refs, ...patch,
  });
}
const commandBodies = (page: Page) => {
  const bodies: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") bodies.push(request.postData() ?? ""); });
  return bodies;
};
const watchErrors = (page: Page) => { const errors: string[] = []; page.on("pageerror", error => errors.push(error.message)); return errors; };
async function noDuplicateIds(page: Page) {
  const duplicates = await page.evaluate(() => { const ids = [...document.querySelectorAll("[id]")].map(element => element.id); return ids.filter((id, index) => ids.indexOf(id) !== index); });
  expect(duplicates, "duplicate DOM ids").toEqual([]);
}
async function screenshots(page: Page, name: string) {
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${name}: horizontal overflow at ${width}px`).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}
const panel = (page: Page) => page.getByTestId("wardrobe-create");
async function openCreate(page: Page, label: string) {
  await page.getByTestId("wardrobe-actions").getByRole("button", { name: label, exact: true }).click();
  await expect(page.getByRole("heading", { level: 2, name: label, exact: true })).toBeFocused();
}
/** Searches a picker by name and returns its option list. */
async function search(scope: Locator, label: string, text: string) {
  await scope.getByLabel(label, { exact: true }).fill(text);
  await scope.getByRole("button", { name: "この条件で探す", exact: true }).click();
}
async function loadAll(scope: Locator, more: string) {
  for (let i = 0; i < 100; i++) {
    const button = scope.getByRole("button", { name: more, exact: true });
    if (!await button.count()) return;
    await button.click();
    await expect(scope.getByRole("button", { name: "読み込んでいます…", exact: true })).toHaveCount(0);
  }
}
async function detailSet(page: Page, suffix: string) {
  const name = `${tag} ${suffix}`, item = await seedItem(page, name), refs = (await itemOf(page, item)).refs, day = dayAt(90);
  const outfit = (await command<{ outfit_id: string }>(page, "outfit.create", { name, items: refs, expected_revisions: refs })).outfit_id;
  const wear = (await command<{ wear_id: string }>(page, "wear.create", { worn_on: day, timezone: "Asia/Tokyo", selection: { kind: "items", items: refs }, expected_revisions: refs })).wear_id;
  const care = (await command<{ care_id: string }>(page, "care.create", { owned_item: refs[0], kind: "repair", performed_on: day, timezone: "Asia/Tokyo", expected_revisions: refs })).care_id;
  return { item, outfit, wear, care, name, day };
}

test("an already owned garment is registered by name alone, with unknown acquisition and keyboard focus kept", async ({ page }) => {
  await login(page);
  const errors = watchErrors(page);
  await page.goto(`/domains/wardrobe?${zone}`);
  await expect(page.getByRole("heading", { level: 1, name: "衣服と持ち物" })).toBeVisible();
  await expect(page.getByTestId("total-items")).toHaveText(/^\d+点$/);
  await noDuplicateIds(page);
  const trigger = page.getByTestId("wardrobe-actions").getByRole("button", { name: "持ち物を登録", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "持ち物を登録" })).toBeFocused();
  const name = `${tag} 名前だけの服`;
  await panel(page).getByLabel("名前", { exact: true }).fill(name);
  await page.keyboard.press("Enter");
  const saved = page.getByTestId("create-saved");
  await expect(saved).toContainText(`「${name}」を登録しました`);
  await expect(saved).toBeFocused();
  await expect(panel(page).getByLabel("名前", { exact: true })).toHaveValue("");
  await noDuplicateIds(page);
  const list = await read<WardrobePage<OwnedItemDto>>(page, `/api/lp2/owned-items?status=all&q=${encodeURIComponent(name)}&limit=100`);
  expect(list.total_count).toBe(1);
  expect(list.items[0]).toMatchObject({ name, item_kind: "clothing", possession: "owned", acquired_on: null, disposed_on: null, purchase_line_id: null, purchase_proof: null, location: null, images: [], domains: ["wardrobe"],
    clothing: { category: null, colors: null, size: null, material: null, purpose: null, seasons: [] }, status: "active" });
  await screenshots(page, "wardrobe-create-item");
  await panel(page).getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(trigger).toBeFocused();
  await page.goto(`/records/owned-item/${list.items[0].id}?${zone}`);
  await expect(page.getByTestId("item-acquired")).toHaveText("不明");
  await expect(page.getByTestId("item-acquired-age")).toHaveText("取得日が分からないため出していません");
  await expect(page.getByTestId("item-proof")).toContainText("なし");
  await noDuplicateIds(page);
  await screenshots(page, "wardrobe-item-detail");
  expect(errors).toEqual([]);
});

test("one durable purchase line proves two objects; money is recorded once, no stock, and purchase correction waits for an explicit unlink", async ({ page }) => {
  test.setTimeout(180000);
  await login(page);
  const errors = watchErrors(page);
  const day = dayAt(10), title = `${tag} 家具店`, product = `${tag} 椅子`;
  const { purchase_id } = await command<{ purchase_id: string }>(page, "purchase.create", { title, purchased_on: day, lines: [{ name: product, unit: "脚", product_kind: "durable", quantity: 2, amount: 12000, domains: ["household"] }] });
  await page.goto(`/domains/wardrobe?${zone}`);
  await openCreate(page, "持ち物を登録");
  const names = [`${tag} 椅子その一`, `${tag} 椅子その二`];
  for (const [index, name] of names.entries()) {
    const form = panel(page);
    await form.getByLabel("名前", { exact: true }).fill(name);
    await form.getByLabel("耐久品", { exact: true }).check();
    const details = form.getByTestId("item-create-details");
    if (!await details.evaluate(element => (element as HTMLDetailsElement).open)) await details.locator("summary").first().click();
    const start = form.getByRole("button", { name: "購入の記録から選ぶ", exact: true });
    if (await start.count()) await start.click();
    await form.getByLabel("購入日の期間（開始日）", { exact: true }).fill(day);
    await form.getByLabel("購入日の期間（終了日）", { exact: true }).fill(day);
    await form.getByRole("button", { name: "この期間で探す", exact: true }).click();
    const row = form.getByTestId("proof-purchase").filter({ hasText: title });
    await row.getByRole("button", { name: /明細を見る$/ }).click();
    await row.getByTestId("proof-line").filter({ hasText: product }).getByRole("button", { name: /この明細を取得元にする$/ }).click();
    await expect(form.getByTestId("item-create-proof-chosen")).toContainText(title);
    await expect(form.getByTestId("proof-shared")).toContainText(index === 0 ? "記録はありません" : "記録は1点です");
    await form.getByRole("button", { name: "登録する", exact: true }).click();
    await expect(page.getByTestId("create-saved")).toContainText(`「${name}」を登録しました`);
  }
  const facts = await read<Facts>(page, `/api/lp2/purchases?id=${purchase_id}`);
  const line = facts.lines.find(item => item.status === "active")!;
  const linked = await read<WardrobePage<OwnedItemDto>>(page, `/api/lp2/owned-items?status=all&purchase_line_id=${line.id}&limit=100`);
  expect(linked.total_count).toBe(2);
  for (const item of linked.items) expect(item).toMatchObject({ item_kind: "durable", clothing: null, domains: [], purchase_proof: { purchase: { title, purchased_on: day } } });
  expect(facts.transactions.filter(item => item.status === "active")).toEqual([expect.objectContaining({ kind: "expense", amount: 12000 })]);
  expect(facts.stock_movements).toEqual([]);
  expect((await read<{ money: { dated: { totals: { total: number } } } }>(page, `/api/lp2/resources?from=${day}&to=${day}&${zone}&limit=100`)).money.dated.totals.total).toBe(12000);

  const correction = (amount: number, refs: Ref[]) => ({ purchase_id, title, purchased_on: day, lines: [{ product_id: line.product_id, name: product, unit: "脚", product_kind: "durable", quantity: 2, amount, domains: ["household"] }], expected_revisions: refs });
  const refused = await post(page, "purchase.correct", correction(13000, facts.refs));
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("acquisition_proof_conflict");

  // The first object is unlinked on its own page: the comparison names the proof, and nothing else changes.
  const first = linked.items.find(item => item.name === names[0])!, second = linked.items.find(item => item.name === names[1])!;
  await page.goto(`/records/owned-item/${first.id}?${zone}`);
  await expect(page.getByTestId("item-proof")).toContainText(title);
  await screenshots(page, "wardrobe-item-proof");
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByRole("button", { name: "取得元を外す", exact: true }).click();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const confirm = page.getByTestId("item-confirm");
  await expect(confirm.locator("tr.lp2-changed")).toHaveCount(1);
  await expect(confirm.locator("tr.lp2-changed")).toContainText("取得元");
  await confirm.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("item-message")).toBeFocused();
  await expect(page.getByTestId("item-proof")).toContainText("なし");
  await correctItem(page, second.id, { purchase_line: null });
  const corrected = await post(page, "purchase.correct", correction(13000, (await read<Facts>(page, `/api/lp2/purchases?id=${purchase_id}`)).refs));
  expect(corrected.status).toBe(200);
  // Nothing is relinked to the replacement line by itself.
  for (const id of [first.id, second.id]) expect((await itemOf(page, id)).item).toMatchObject({ purchase_line_id: null, purchase_proof: null, status: "active" });
  const after = await read<Facts>(page, `/api/lp2/purchases?id=${purchase_id}`);
  expect(after.stock_movements).toEqual([]);
  expect(after.transactions.filter(item => item.status === "active")).toEqual([expect.objectContaining({ kind: "expense", amount: 13000 })]);
  expect(errors).toEqual([]);
});

test("attributes, physical disposal and record cancellation stay separate; another kind clears clothing only after consent; untouched fields are preserved", async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const errors = watchErrors(page);
  const clothing = { category: "シャツ", colors: "白", size: "M", material: "綿", purpose: "仕事", seasons: ["summer", "spring"] };
  const shirt = await seedItem(page, `${tag} 白いシャツ`, { clothing, location: "寝室", acquired_on: dayAt(20) });
  await page.goto(`/records/owned-item/${shirt}?${zone}`);
  await expect(page.getByTestId("item-clothing")).toContainText("分類: シャツ");
  await expect(page.getByTestId("item-clothing")).toContainText("季節: 春・夏");
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("処分済み", { exact: true }).check();
  await page.getByLabel("処分日（任意）", { exact: true }).fill(dayAt(25));
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("item-confirm").locator("tr.lp2-changed")).toHaveCount(1);
  await expect(page.getByTestId("item-confirm")).toContainText("処分済み（処分日:");
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("item-possession")).toContainText("処分済み");
  await expect(page.getByTestId("item-status")).toHaveText("有効");
  expect((await itemOf(page, shirt)).item).toMatchObject({ status: "active", possession: "disposed", disposed_on: dayAt(25), acquired_on: dayAt(20), location: "寝室", clothing: { ...clothing, seasons: ["spring", "summer"] } });
  await page.getByRole("button", { name: "記録を取消す", exact: true }).click();
  await page.getByRole("button", { name: "記録を取消す", exact: true }).click();
  await expect(page.getByTestId("item-status")).toContainText("取消済み");
  await expect(page.getByTestId("item-possession")).toContainText("処分済み");
  expect((await itemOf(page, shirt)).item).toMatchObject({ status: "cancelled", possession: "disposed", disposed_on: dayAt(25) });

  const coat = await seedItem(page, `${tag} 種類を変える物`, { clothing });
  await page.goto(`/records/owned-item/${coat}?${zone}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("耐久品", { exact: true }).check();
  await expect(page.getByTestId("item-correct-clear-warning")).toBeVisible();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "確認の欄にチェック" })).toBeVisible();
  await page.getByLabel("衣服の属性を消すことを確認しました", { exact: true }).check();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("item-confirm")).toContainText("なし（衣服ではありません）");
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("item-kind")).toHaveText("耐久品");
  expect((await itemOf(page, coat)).item).toMatchObject({ item_kind: "durable", clothing: null, domains: ["wardrobe"] });

  const images = ["https://example.com/a.jpg", "http://example.com/b?x=1"];
  const lamp = await seedItem(page, `${tag} 机の灯り`, { item_kind: "durable", domains: ["work", "household"], images, location: "書斎", note: "一行目\n二行目", acquired_on: dayAt(1) });
  const before = (await itemOf(page, lamp)).item;
  await page.goto(`/records/owned-item/${lamp}?${zone}`);
  await expect(page.getByTestId("item-images").getByRole("link")).toHaveCount(2);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("名前", { exact: true }).fill(`${tag} 机の灯り（改名）`);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("item-confirm").locator("tr.lp2-changed")).toHaveCount(1);
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("item-message")).toBeVisible();
  const afterLamp = (await itemOf(page, lamp)).item;
  expect({ ...afterLamp, name: before.name, revision: before.revision }).toEqual(before);
  expect(afterLamp.domains).toEqual(["household", "work"]);
  expect(afterLamp.images).toEqual(images);
  // A registered image reference is removed by correcting the list: first one of two, then the last one.
  for (const [kept, links] of [[[images[1]], 1], [[], 0]] as const) {
    await page.getByRole("button", { name: "訂正する", exact: true }).click();
    await page.getByLabel(/画像のURL/).fill(kept.join("\n"));
    await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
    const changed = page.getByTestId("item-confirm").locator("tr.lp2-changed");
    await expect(changed).toHaveCount(1); await expect(changed).toContainText("画像のURL");
    await expect(changed).toContainText(kept.length ? kept[0] : "なし");
    await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
    await expect(page.getByTestId("item-message")).toBeVisible();
    await expect(page.getByTestId("item-images").getByRole("link")).toHaveCount(links);
    expect((await itemOf(page, lamp)).item.images).toEqual(kept);
  }
  expect(errors).toEqual([]);
});

test("an Outfit takes chosen garments, keeps a member disposed later as history and sends the exact refs union when items change", async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const errors = watchErrors(page);
  const [jacket, trousers, hat] = [`${tag} 組上着`, `${tag} 組ズボン`, `${tag} 組帽子`];
  const ids = { jacket: await seedItem(page, jacket), trousers: await seedItem(page, trousers), hat: await seedItem(page, hat) };
  const oldShoes = `${tag} 組古靴`;
  await seedItem(page, oldShoes, { possession: "disposed" });
  await page.goto(`/domains/wardrobe?${zone}&tab=outfits`);
  await openCreate(page, "組合せを作る");
  const form = page.getByTestId("outfit-create");
  await form.getByLabel("組合せの名前", { exact: true }).fill(`${tag} 通勤`);
  await search(form, "服を名前で探す", `${tag} 組`);
  const options = form.getByTestId("outfit-create-items-options");
  await expect(options.getByLabel(oldShoes, { exact: false })).toBeDisabled();
  await options.getByLabel(jacket, { exact: false }).check();
  await options.getByLabel(trousers, { exact: false }).check();
  await expect(form.getByTestId("outfit-create-items-chosen")).toContainText("2点を選んでいます");
  await form.getByRole("button", { name: "組合せを作る", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toContainText("着用はまだ記録していません");
  await page.getByTestId("create-saved").getByRole("link", { name: "登録した記録を開く" }).click();
  await expect(page).toHaveURL(/\/records\/outfit\/[0-9a-f-]{36}/);
  const outfitId = /\/outfit\/([0-9a-f-]{36})/.exec(page.url())![1];
  await expect(page.getByTestId("outfit-member")).toHaveCount(2);

  await correctItem(page, ids.trousers, { possession: "disposed", disposed_on: null });
  await page.reload();
  await expect(page.getByTestId("outfit-member").filter({ hasText: trousers })).toContainText("過去の実績としてだけ記録できます（処分済み）");
  await page.getByRole("button", { name: "服を選び直す", exact: true }).click();
  const add = page.getByTestId("outfit-add-picker");
  await search(add, "服を名前で探す", `${tag} 組`);
  await expect(add.getByTestId("outfit-add-options").getByLabel(jacket, { exact: false })).toBeDisabled();
  await add.getByTestId("outfit-add-options").getByLabel(hat, { exact: false }).check();
  await expect(page.getByTestId("outfit-total")).toContainText("保存後の服: 3点");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const confirm = page.getByTestId("outfit-items-confirm");
  await expect(confirm.getByRole("row", { name: new RegExp(trousers) })).toContainText("含む（そのまま残す）");
  await expect(confirm.getByRole("row", { name: new RegExp(hat) })).toContainText("加える");
  const bodies = commandBodies(page);
  await confirm.getByRole("button", { name: "この服で保存", exact: true }).click();
  await expect(page.getByTestId("outfit-message")).toBeFocused();
  const view = await read<{ outfit: OutfitDto; refs: Ref[] }>(page, `/api/lp2/outfits?id=${outfitId}`);
  expect(view.outfit.items.map(item => item.id).sort()).toEqual(Object.values(ids).sort());
  expect(view.outfit.items.find(item => item.id === ids.trousers)).toMatchObject({ possession: "disposed", available: false });
  const sent = JSON.parse(bodies.at(-1)!);
  expect(sent.kind).toBe("outfit.set_items");
  expect(sent.payload.items.map((ref: Ref) => ref.id).sort()).toEqual(Object.values(ids).sort());
  expect(sent.payload.expected_revisions.map((ref: Ref) => `${ref.type}:${ref.id}`).sort()).toEqual([`outfit:${outfitId}`, ...Object.values(ids).map(id => `owned_item:${id}`)].sort());
  expect(sent.payload.expected_revisions.find((ref: Ref) => ref.id === ids.trousers).revision).toBe(2);
  await noDuplicateIds(page);
  await screenshots(page, "wardrobe-outfit-detail");
  expect(errors).toEqual([]);
});

test("a Wear keeps its snapshot through a rename and a note correction; replacing needs explicit historical consent and records current versions", async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const errors = watchErrors(page);
  const [shirt, pants, lent] = [`${tag} 着シャツ`, `${tag} 着パンツ`, `${tag} 着貸した上着`];
  const ids = { shirt: await seedItem(page, shirt), pants: await seedItem(page, pants), lent: await seedItem(page, lent) };
  const day = dayAt(30);
  await page.goto(`/domains/wardrobe?${zone}&tab=wear`);
  await openCreate(page, "着用を記録");
  const form = page.getByTestId("wear-create");
  await expect(form.getByLabel("着用日", { exact: true })).not.toHaveValue("");
  await form.getByLabel("着用日", { exact: true }).fill(day);
  await search(form.getByTestId("wear-create-items-picker"), "服を名前で探す", `${tag} 着`);
  await form.getByTestId("wear-create-items-options").getByLabel(shirt, { exact: false }).check();
  await form.getByTestId("wear-create-items-options").getByLabel(pants, { exact: false }).check();
  await form.getByRole("button", { name: "着用を記録", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toContainText("服2点");
  await page.getByTestId("create-saved").getByRole("link", { name: "登録した記録を開く" }).click();
  await expect(page).toHaveURL(/\/records\/wear\/[0-9a-f-]{36}/);
  const wearId = /\/wear\/([0-9a-f-]{36})/.exec(page.url())![1];
  const created = (await read<{ wear: WearDto }>(page, `/api/lp2/wear?id=${wearId}`)).wear;
  expect(created).toMatchObject({ worn_on: day, timezone: "Asia/Tokyo", activity: null, outfit_id: null });

  await correctItem(page, ids.shirt, { name: `${shirt}改` });
  await page.reload();
  const shirtRow = page.getByTestId("wear-snapshot-row").filter({ hasText: shirt });
  await expect(shirtRow.locator("th")).toHaveText(shirt);
  await expect(shirtRow).toContainText(`今の名前: ${shirt}改`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("メモ（任意）", { exact: true }).fill("日付とメモだけを直す");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("wear-confirm")).toContainText("変えない（当時の名前と版のまま）");
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("wear-message")).toBeVisible();
  const kept = (await read<{ wear: WearDto }>(page, `/api/lp2/wear?id=${wearId}`)).wear;
  expect(kept.note).toBe("日付とメモだけを直す");
  expect(kept.items.map(item => [item.item_name, item.item_revision]).sort()).toEqual([[pants, 1], [shirt, 1]].sort());

  await correctItem(page, ids.lent, { possession: "lent" });
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("選び直す（今の服の名前と版で記録し直す）", { exact: true }).check();
  await page.getByRole("button", { name: /今の記録の服（今も選べるもの2点）から始める/ }).click();
  await search(page.getByTestId("wear-correct-items-picker"), "服を名前で探す", `${tag} 着`);
  await page.getByTestId("wear-correct-items-options").getByLabel(lent, { exact: false }).check();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "過去の実績として記録することを確認してください" })).toBeVisible();
  await page.getByLabel("過去の実績として記録することを確認しました", { exact: true }).check();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const confirm = page.getByTestId("wear-confirm");
  await expect(confirm).toContainText(`${shirt}改（版2`);
  await expect(confirm).toContainText(`${lent}（版2・貸出中`);
  await confirm.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("wear-message")).toBeVisible();
  const replaced = (await read<{ wear: WearDto }>(page, `/api/lp2/wear?id=${wearId}`)).wear;
  expect(replaced.items.map(item => [item.item_name, item.item_revision]).sort()).toEqual([[`${shirt}改`, 2], [pants, 1], [lent, 2]].sort());
  expect(replaced.note).toBe("日付とメモだけを直す");
  await noDuplicateIds(page);
  await screenshots(page, "wardrobe-wear-detail");
  expect(errors).toEqual([]);
});

test("Care of a durable item with an unknown date links an existing Task and Activity without changing them or recording money", async ({ page }) => {
  test.setTimeout(180000);
  await login(page);
  const errors = watchErrors(page);
  const day = dayAt(40), name = `${tag} 掃除機`;
  const itemId = await seedItem(page, name, { item_kind: "durable" });
  const { task_id } = await command<{ task_id: string }>(page, "task.create", { title: `${tag} 修理を頼む` });
  const { activity_id } = await command<{ activity_id: string }>(page, "activity.create", { title: `${tag} 修理に出す`, time: { kind: "duration", local_date: day, duration_minutes: 30 }, domains: [] });
  const taskBefore = await read<{ task: { revision: number; state: string } }>(page, `/api/lp2/tasks?id=${task_id}`);
  const activityBefore = await read<{ activity: { revision: number } }>(page, `/api/lp2/activities?id=${activity_id}`);
  await page.goto(`/domains/wardrobe?${zone}&tab=care`);
  await openCreate(page, "手入れを記録");
  const form = page.getByTestId("care-create");
  await search(form.getByTestId("care-create-item-picker"), "持ち物を名前で探す", name);
  await form.getByTestId("care-create-item-options").getByLabel(name, { exact: false }).check();
  await form.getByLabel("修理", { exact: true }).check();
  await form.getByLabel("日付が分からない", { exact: true }).check();
  const tasks = form.getByTestId("care-create-task-picker");
  await tasks.getByRole("button", { name: "タスクから選ぶ", exact: true }).click();
  await tasks.getByLabel("タスクの状態", { exact: true }).selectOption("todo");
  const taskOption = tasks.getByLabel(`${tag} 修理を頼む`, { exact: false });
  await expect(tasks.getByTestId("care-create-task-options")).toBeVisible();
  await loadAll(tasks, "タスクの続きを読み込む");
  await taskOption.check();
  const activities = form.getByTestId("care-create-activity-picker");
  await activities.getByRole("button", { name: /の活動から選ぶ$/ }).click();
  await activities.getByLabel("活動を探す期間（開始日）", { exact: true }).fill(day);
  await activities.getByLabel("活動を探す期間（終了日）", { exact: true }).fill(day);
  await activities.getByRole("button", { name: "この期間で探す", exact: true }).click();
  const activityOption = activities.getByLabel(`${tag} 修理に出す`, { exact: false });
  await expect(activities.getByTestId("care-create-activity-options")).toBeVisible();
  await loadAll(activities, "活動の続きを読み込む");
  await activityOption.check();
  await form.getByRole("button", { name: "手入れを記録", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toContainText("実施日不明");
  await page.getByTestId("create-saved").getByRole("link", { name: "登録した記録を開く" }).click();
  await expect(page).toHaveURL(/\/records\/care\/[0-9a-f-]{36}/);
  const careId = /\/care\/([0-9a-f-]{36})/.exec(page.url())![1];
  await expect(page.getByTestId("care-date")).toContainText("実施日不明");
  await expect(page.getByTestId("care-task")).toContainText(`${tag} 修理を頼む`);
  await expect(page.getByTestId("care-activity").getByRole("link")).toContainText(`${tag} 修理に出す`);
  const care = (await read<{ care: CareDto }>(page, `/api/lp2/care?id=${careId}`)).care;
  expect(care).toMatchObject({ kind: "repair", performed_on: null, timezone: "Asia/Tokyo", owned_item: { id: itemId, item_kind: "durable", available: false, care_eligible: true }, task: { id: task_id }, activity: { id: activity_id }, transaction: null });
  await noDuplicateIds(page);
  await screenshots(page, "wardrobe-care-detail");
  await page.getByRole("button", { name: "取消す", exact: true }).click();
  await expect(page.getByRole("heading", { name: "この手入れの記録を取消しますか？" })).toBeVisible();
  await page.getByRole("button", { name: "取消す", exact: true }).click();
  await expect(page.getByTestId("care-message")).toContainText("取消しました");
  const taskAfter = await read<{ task: { revision: number; state: string } }>(page, `/api/lp2/tasks?id=${task_id}`);
  const activityAfter = await read<{ activity: { revision: number; status: string } }>(page, `/api/lp2/activities?id=${activity_id}`);
  expect(taskAfter.task).toMatchObject({ revision: taskBefore.task.revision, state: "todo" });
  expect(activityAfter.activity).toMatchObject({ revision: activityBefore.activity.revision, status: "active" });
  expect((await read<{ money: { dated: { totals: { total: number } } } }>(page, `/api/lp2/resources?from=${day}&to=${day}&${zone}&limit=100`)).money.dated.totals.total).toBe(0);
  expect((await read<{ care: CareDto }>(page, `/api/lp2/care?id=${careId}`)).care.status).toBe("cancelled");
  // The central Planning screen is now present: follow the real evidence link and return.
  const taskLink = page.getByTestId("care-task").getByRole("link", { name: `${tag} 修理を頼む`, exact: true });
  const careReturn = `/records/care/${careId}?${zone}`;
  await expect(taskLink).toHaveAttribute("href", `/records/task/${task_id}?${new URLSearchParams({ tz: "Asia/Tokyo", return: careReturn })}`);
  await taskLink.click();
  await expect(page).toHaveURL(url => url.pathname === `/records/task/${task_id}` && url.searchParams.get("tz") === "Asia/Tokyo" && url.searchParams.get("return") === careReturn);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(`${tag} 修理を頼む`);
  await page.locator("main a.lp2-back").click();
  await expect(page).toHaveURL(url => url.pathname === `/records/care/${careId}` && url.searchParams.get("tz") === "Asia/Tokyo");
  await expect(page.getByTestId("care-task")).toContainText(`${tag} 修理を頼む`);
  expect(errors).toEqual([]);
});

test("a change made elsewhere during a correction is recompared: untouched fields take the latest values and the edited note is kept", async ({ page }) => {
  await login(page);
  const errors = watchErrors(page);
  const id = await seedItem(page, `${tag} 比べ直す服`, { note: "元のメモ", location: "棚" });
  await page.goto(`/records/owned-item/${id}?${zone}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await page.getByLabel("メモ（任意）", { exact: true }).fill("書き換えたメモ");
  await correctItem(page, id, { name: `${tag} 比べ直す服（外で変更）`, location: "箱" });
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("item-problem")).toContainText("ほかの操作で変更されました");
  await page.getByRole("button", { name: "最新の内容と比べ直す", exact: true }).click();
  await expect(page.getByLabel("名前", { exact: true })).toHaveValue(`${tag} 比べ直す服（外で変更）`);
  await expect(page.getByLabel("置き場所（任意）", { exact: true })).toHaveValue("箱");
  await expect(page.getByLabel("メモ（任意）", { exact: true })).toHaveValue("書き換えたメモ");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const changed = page.getByTestId("item-confirm").locator("tr.lp2-changed");
  await expect(changed).toHaveCount(1);
  await expect(changed).toContainText("メモ");
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("item-message")).toBeVisible();
  expect((await itemOf(page, id)).item).toMatchObject({ name: `${tag} 比べ直す服（外で変更）`, location: "箱", note: "書き換えたメモ", revision: 3 });
  expect(errors).toEqual([]);
});

test("a lost answer is resolved by resending the identical bytes, across an expired login, and stores one item", async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const errors = watchErrors(page);
  await page.goto(`/domains/wardrobe?${zone}`);
  await openCreate(page, "持ち物を登録");
  const name = `${tag} 応答が消えた服`;
  const field = panel(page).getByLabel("名前", { exact: true });
  await field.fill(name);
  const bodies = commandBodies(page);
  await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
  await panel(page).getByRole("button", { name: "登録する", exact: true }).click();
  const retry = page.getByRole("button", { name: "同じ操作で再試行", exact: true });
  await expect(retry).toBeVisible();
  await expect(field).toBeDisabled();
  await expect(field).toHaveValue(name);
  await page.context().clearCookies();
  await retry.click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toBeVisible();
  await page.getByLabel("パスワード", { exact: true }).fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました" })).toHaveCount(0);
  await expect(field).toHaveValue(name);
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(page.getByTestId("create-saved")).toContainText(`「${name}」を登録しました`);
  expect(bodies).toHaveLength(3);
  expect(new Set(bodies).size).toBe(1);
  expect((await read<WardrobePage<OwnedItemDto>>(page, `/api/lp2/owned-items?status=all&q=${encodeURIComponent(name)}&limit=100`)).total_count).toBe(1);
  expect(errors).toEqual([]);
});

test("more than thirty items page with full totals and cancelled history, while an open draft survives tab and condition changes", async ({ page }) => {
  test.setTimeout(240000);
  await login(page);
  const errors = watchErrors(page);
  const prefix = `${tag}-頁`;
  const ids: string[] = [];
  for (let i = 0; i < 33; i++) ids.push(await seedItem(page, `${prefix}${String(i).padStart(2, "0")}`));
  for (const id of ids.slice(0, 2)) await command(page, "owned_item.cancel", { owned_item_id: id, expected_revisions: (await itemOf(page, id)).refs });
  const dialogs: string[] = [];
  page.on("dialog", dialog => { dialogs.push(dialog.message()); void dialog.accept(); });
  const queries: URL[] = [];
  page.on("request", request => { const url = new URL(request.url()); if (url.pathname === "/api/lp2/owned-items" && !url.searchParams.has("id")) queries.push(url); });
  await page.goto(`/domains/wardrobe?${zone}&iq=${encodeURIComponent(prefix)}`);
  await openCreate(page, "持ち物を登録");
  await panel(page).getByLabel("名前", { exact: true }).fill("書きかけの名前");
  await expect(page.getByTestId("item-count")).toHaveText("全31点のうち30点を読み込みました。");
  await expect(page.getByTestId("item-row")).toHaveCount(30);
  await page.getByRole("button", { name: "持ち物の続きを読み込む", exact: true }).click();
  await expect(page.getByTestId("item-count")).toHaveText("全31点をすべて読み込みました。");
  await expect(page.getByTestId("item-row")).toHaveCount(31);
  await page.getByTestId("wardrobe-tabs").getByRole("link", { name: "組合せ", exact: true }).click();
  await expect(page).toHaveURL(/tab=outfits/);
  await expect(panel(page).getByLabel("名前", { exact: true })).toHaveValue("書きかけの名前");
  await page.getByTestId("wardrobe-tabs").getByRole("link", { name: "持ち物", exact: true }).click();
  const conditions = page.locator("details").filter({ has: page.getByText("条件を変える", { exact: true }) });
  const openConditions = async () => { if (!await conditions.evaluate(element => (element as HTMLDetailsElement).open)) await conditions.locator("summary").click(); };
  await openConditions();
  await page.getByLabel("記録の状態", { exact: true }).selectOption("all");
  await page.getByRole("button", { name: "この条件で表示", exact: true }).click();
  await expect(page.getByTestId("item-count")).toHaveText("全33点のうち30点を読み込みました。");
  await openConditions();
  await page.getByLabel("記録の状態", { exact: true }).selectOption("cancelled");
  await page.getByRole("button", { name: "この条件で表示", exact: true }).click();
  await expect(page.getByTestId("item-count")).toHaveText("全2点をすべて読み込みました。");
  await expect(page.getByTestId("item-row").filter({ hasText: "記録を取消済み" })).toHaveCount(2);
  await expect(panel(page).getByLabel("名前", { exact: true })).toHaveValue("書きかけの名前");
  expect(dialogs).toEqual([]);
  await noDuplicateIds(page);
  await screenshots(page, "wardrobe-paged-list");
  await panel(page).getByRole("button", { name: "閉じる", exact: true }).click();
  expect(dialogs).toHaveLength(1);
  await expect(panel(page)).toHaveCount(0);
  const allowed = new Set(["status", "q", "item_kind", "possession", "season", "purpose", "location", "purchase_line_id", "as_of", "limit", "cursor"]);
  for (const url of queries) expect([...url.searchParams.keys()].every(key => allowed.has(key)), url.search).toBe(true);
  expect(queries.some(url => url.searchParams.has("cursor"))).toBe(true);
  expect(errors).toEqual([]);
});

test("a selected garment changed elsewhere is compared without sending or replacing the displayed selection", async ({ page }) => {
  await login(page);
  const name = `${tag} 選択中の服`, changedName = `${name}改`;
  const id = await seedItem(page, name);
  await page.goto(`/domains/wardrobe?${zone}&tab=outfits`);
  await openCreate(page, "組合せを作る");
  const form = page.getByTestId("outfit-create"), picker = form.getByTestId("outfit-create-items-picker");
  await form.getByLabel("組合せの名前", { exact: true }).fill(`${tag} 比較する組合せ`);
  await search(picker, "服を名前で探す", name);
  await picker.getByLabel(name, { exact: false }).check();
  await correctItem(page, id, { name: changedName, possession: "stored" });
  const bodies = commandBodies(page);
  await form.getByRole("button", { name: "組合せを作る", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText(`選んだ時: ${name}（版1`);
  await expect(form.getByRole("alert")).toContainText(`現在: ${changedName}（版2・保管中）`);
  await expect(picker.getByTestId("chosen-item").getByRole("strong")).toHaveText(name);
  expect(bodies).toHaveLength(0);
  await picker.getByRole("button", { name: `${name}を選択から外す`, exact: true }).click();
  await picker.getByRole("button", { name: "候補を最新にする", exact: true }).click();
  await picker.getByLabel(changedName, { exact: false }).check();
  await form.getByRole("button", { name: "組合せを作る", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toContainText("組合せ");
  expect(bodies).toHaveLength(1);
  expect(JSON.parse(bodies[0]).payload.items).toEqual([{ type: "owned_item", id, revision: 2 }]);
});

test("a retained member changing during an Outfit correction requires deliberate recompare and preserves the edited note", async ({ page }) => {
  await login(page);
  const name = `${tag} 保持する服`, id = await seedItem(page, name);
  const item = await itemOf(page, id);
  const { outfit_id } = await command<{ outfit_id: string }>(page, "outfit.create", { name: `${tag} 保持を比較`, items: item.refs, expected_revisions: item.refs });
  await page.goto(`/records/outfit/${outfit_id}?${zone}`);
  await page.getByRole("button", { name: "名前とメモを訂正", exact: true }).click();
  await page.getByLabel("メモ（任意）", { exact: true }).fill("入力したメモを残す");
  await correctItem(page, id, { name: `${name}改`, possession: "disposed" });
  const bodies = commandBodies(page);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "ほかの操作で変更されました" })).toBeVisible();
  expect(bodies).toHaveLength(0);
  await page.getByRole("button", { name: "最新の内容と比べ直す", exact: true }).click();
  await expect(page.getByLabel("メモ（任意）", { exact: true })).toHaveValue("入力したメモを残す");
  await expect(page.getByTestId("outfit-member")).toContainText(`${name}改`);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("outfit-message")).toBeVisible();
  expect(JSON.parse(bodies[0]).payload.expected_revisions.find((ref: Ref) => ref.id === id).revision).toBe(2);
});

test("purchase and payment pickers traverse more than a hundred dated and undated records and reload payment evidence by id", async ({ page }) => {
  test.setTimeout(360000);
  await login(page);
  const day = dayAt(70), target = `${tag} 大量の購入100`;
  let targetId = "";
  for (let index = 0; index < 101; index++) {
    for (const purchased_on of [day, null]) {
      const result = await command<{ purchase_id: string }>(page, "purchase.create", { title: `${tag} 大量の購入${index}${purchased_on ? "" : "日付不明"}`, purchased_on,
        lines: [{ name: `${tag} 耐久品${index}`, unit: "個", product_kind: "durable", quantity: 1, amount: 10, domains: [] }] });
      if (index === 100 && purchased_on) targetId = result.purchase_id;
    }
  }
  const queries: URL[] = [];
  page.on("request", request => { const url = new URL(request.url()); if (["/api/lp2/purchase-history", "/api/lp2/transactions"].includes(url.pathname)) queries.push(url); });
  await page.goto(`/domains/wardrobe?${zone}`);
  await openCreate(page, "持ち物を登録");
  const form = page.getByTestId("item-create");
  await form.getByLabel("名前", { exact: true }).fill(`${tag} 大量履歴からの持ち物`);
  await form.getByTestId("item-create-details").locator("summary").first().click();
  const proof = form.getByTestId("item-create-proof-picker");
  await proof.getByRole("button", { name: "購入の記録から選ぶ", exact: true }).click();
  await proof.getByLabel("購入日の期間（開始日）", { exact: true }).fill(day);
  await proof.getByLabel("購入日の期間（終了日）", { exact: true }).fill(day);
  await proof.getByRole("button", { name: "この期間で探す", exact: true }).click();
  const dated = proof.getByTestId("item-create-proof-dated-page"), undated = proof.getByTestId("item-create-proof-undated-page");
  await expect(dated.getByTestId("proof-purchase")).toHaveCount(30);
  await loadAll(dated, "購入の続きを読み込む");
  await loadAll(undated, "購入の続きを読み込む");
  await expect(dated.getByTestId("proof-purchase")).toHaveCount(101);
  expect(await undated.getByTestId("proof-purchase").count()).toBeGreaterThanOrEqual(101);
  const row = dated.getByTestId("proof-purchase").filter({ hasText: target });
  await row.getByRole("button", { name: /明細を見る$/ }).click();
  await row.getByRole("button", { name: /この明細を取得元にする$/ }).click();
  await form.getByRole("button", { name: "登録する", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toBeVisible();
  const saved = await read<WardrobePage<OwnedItemDto>>(page, `/api/lp2/owned-items?q=${encodeURIComponent(`${tag} 大量履歴からの持ち物`)}`);
  expect(saved.items[0].purchase_proof?.purchase.id).toBe(targetId);
  await panel(page).getByRole("button", { name: "閉じる", exact: true }).click();
  await openCreate(page, "手入れを記録");
  const care = page.getByTestId("care-create");
  await search(care.getByTestId("care-create-item-picker"), "持ち物を名前で探す", saved.items[0].name);
  await care.getByTestId("care-create-item-options").getByLabel(saved.items[0].name, { exact: false }).check();
  const payment = care.getByTestId("care-create-transaction-picker");
  await payment.getByRole("button", { name: "購入の支払いから選ぶ", exact: true }).click();
  await payment.getByLabel("購入日の期間（開始日）", { exact: true }).fill(day);
  await payment.getByLabel("購入日の期間（終了日）", { exact: true }).fill(day);
  await payment.getByRole("button", { name: "この期間で探す", exact: true }).click();
  const datedPayments = payment.getByTestId("care-create-transaction-dated-page"), undatedPayments = payment.getByTestId("care-create-transaction-undated-page");
  await expect(datedPayments.getByRole("radio")).toHaveCount(30);
  await loadAll(datedPayments, "支払いの続きを読み込む");
  await loadAll(undatedPayments, "支払いの続きを読み込む");
  await expect(datedPayments.getByRole("radio")).toHaveCount(101);
  expect(await undatedPayments.getByRole("radio").count()).toBeGreaterThanOrEqual(101);
  await datedPayments.getByLabel(target, { exact: false }).check();
  await care.getByRole("button", { name: "手入れを記録", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toContainText("洗濯を記録しました");
  await page.getByTestId("create-saved").getByRole("link", { name: "登録した記録を開く" }).click();
  await expect(page).toHaveURL(/\/records\/care\/[0-9a-f-]{36}/);
  await page.reload();
  await expect(page.getByTestId("care-transaction")).toContainText(target);
  await expect(page.getByTestId("care-transaction").getByRole("link")).toHaveAttribute("href", new RegExp(targetId));
  for (const path of ["/api/lp2/purchase-history", "/api/lp2/transactions"]) {
    for (const isUndated of [true, false]) expect(queries.some(url => url.pathname === path && (url.searchParams.get("undated") === "true") === isUndated && url.searchParams.has("cursor"))).toBe(true);
  }
  await noDuplicateIds(page);
  await screenshots(page, "wardrobe-payment-evidence");
});

test("every detail back link restores the selected workspace tab and all family filter conditions", async ({ page }) => {
  await login(page);
  const ids = await detailSet(page, "一覧へ戻る服");
  for (const [tab, path, id, row] of [["items", "owned-item", ids.item, "item"], ["outfits", "outfit", ids.outfit, "outfit"], ["wear", "wear", ids.wear, "wear"], ["care", "care", ids.care, "care"]]) {
    const query = new URLSearchParams({ tz: "Asia/Tokyo", tab, iq: ids.name, istatus: "all", oq: ids.name, ostatus: "all", wstatus: "all", wfrom: ids.day, wto: ids.day,
      cstatus: "all", cfrom: ids.day, cto: ids.day, ckind: "repair", citem: ids.item });
    await page.goto(`/domains/wardrobe?${query}`);
    await page.getByTestId(`${row}-row`).locator(`a[href^="/records/${path}/${id}?"]`).click();
    await expect(page).toHaveURL(new RegExp(`/records/${path}/${id}`));
    await page.getByRole("link", { name: "← 戻る", exact: true }).click();
    await expect(page).toHaveURL(/\/domains\/wardrobe/);
    for (const [key, value] of query) expect(new URL(page.url()).searchParams.get(key) ?? (key === "tab" ? "items" : null), `${tab}: ${key}`).toBe(value);
  }
});

test("keyboard focus moves through correction, confirmation, back and cancellation on all four detail kinds", async ({ page }) => {
  await login(page);
  const ids = await detailSet(page, "キーボードの服");
  for (const [kind, path, id] of [["item", "owned-item", ids.item], ["outfit", "outfit", ids.outfit], ["wear", "wear", ids.wear], ["care", "care", ids.care]]) {
    await page.goto(`/records/${path}/${id}?${zone}`);
    const trigger = page.locator(`#lp2-${kind}-action-correct`);
    await trigger.focus(); await page.keyboard.press("Enter");
    await expect(page.locator(`#lp2-${kind}-correct`)).toBeFocused();
    await page.getByRole("button", { name: "訂正をやめる", exact: true }).focus(); await page.keyboard.press("Enter");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await page.getByLabel("メモ（任意）", { exact: true }).fill("キーボードで変更を確認する");
    await page.getByRole("button", { name: "変更内容を確認", exact: true }).focus(); await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 3, name: "訂正前と訂正後", exact: true })).toBeFocused();
    await page.getByRole("button", { name: "入力に戻る", exact: true }).focus(); await page.keyboard.press("Enter");
    await expect(page.locator(`#lp2-${kind}-correct`)).toBeFocused();
    page.once("dialog", dialog => { void dialog.accept(); });
    await page.getByRole("button", { name: "訂正をやめる", exact: true }).focus(); await page.keyboard.press("Enter");
    await expect(trigger).toBeFocused();
    const cancel = page.locator(`#lp2-${kind}-action-cancel`);
    await cancel.focus(); await page.keyboard.press("Enter");
    await expect(page.locator(`#lp2-${kind}-cancel`)).toBeFocused();
    await page.getByRole("button", { name: "やめる", exact: true }).focus(); await page.keyboard.press("Enter");
    await expect(cancel).toBeFocused();
  }
});

test("historical consent resets when Wear and Care selections change and ordinary Wear sends false", async ({ page }) => {
  await login(page);
  const prefix = `${tag} 同意`, names = [`${prefix}貸出`, `${prefix}処分`, `${prefix}手元`];
  const ids = [await seedItem(page, names[0], { possession: "lent" }), await seedItem(page, names[1], { possession: "disposed" }), await seedItem(page, names[2])];
  await page.goto(`/domains/wardrobe?${zone}&tab=wear`);
  await openCreate(page, "着用を記録");
  const wear = page.getByTestId("wear-create"), picker = wear.getByTestId("wear-create-items-picker");
  await search(picker, "服を名前で探す", prefix);
  await picker.getByLabel(names[0], { exact: false }).check();
  await wear.getByLabel("過去の実績として記録することを確認しました", { exact: true }).check();
  await picker.getByRole("button", { name: `${names[0]}を選択から外す`, exact: true }).click();
  await picker.getByLabel(names[1], { exact: false }).check();
  await expect(wear.getByLabel("過去の実績として記録することを確認しました", { exact: true })).not.toBeChecked();
  await wear.getByLabel("過去の実績として記録することを確認しました", { exact: true }).check();
  await picker.getByRole("button", { name: `${names[1]}を選択から外す`, exact: true }).click();
  await picker.getByLabel(names[2], { exact: false }).check();
  const bodies = commandBodies(page);
  await wear.getByRole("button", { name: "着用を記録", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toBeVisible();
  expect(JSON.parse(bodies.at(-1)!).payload.include_unavailable).toBe(false);
  await panel(page).getByRole("button", { name: "閉じる", exact: true }).click();
  await openCreate(page, "手入れを記録");
  const care = page.getByTestId("care-create"), carePicker = care.getByTestId("care-create-item-picker");
  await search(carePicker, "持ち物を名前で探す", prefix);
  await carePicker.getByLabel(names[0], { exact: false }).check();
  await care.getByLabel("過去の実績として記録することを確認しました", { exact: true }).check();
  await carePicker.getByLabel(names[1], { exact: false }).check();
  await expect(care.getByLabel("過去の実績として記録することを確認しました", { exact: true })).not.toBeChecked();
  await care.getByLabel("過去の実績として記録することを確認しました", { exact: true }).check();
  await care.getByRole("button", { name: "手入れを記録", exact: true }).click();
  await expect(page.getByTestId("create-saved")).toBeVisible();
  await page.getByTestId("create-saved").getByRole("link", { name: "登録した記録を開く" }).click();
  await expect(page.getByTestId("care-item")).toContainText("過去の実績としてだけ記録できます");
  await command(page, "owned_item.cancel", { owned_item_id: ids[1], expected_revisions: (await itemOf(page, ids[1])).refs });
  await page.reload();
  await expect(page.getByTestId("care-item")).toContainText("記録を取消済みのため、新しい手入れには選べません");
});

test("duplicate garment names keep distinct ordinal controls and comparison rows", async ({ page }) => {
  await login(page);
  const name = `${tag} 同じ靴下`, ids = [await seedItem(page, name), await seedItem(page, name)], refs = await Promise.all(ids.map(async id => (await itemOf(page, id)).refs[0]));
  const { outfit_id } = await command<{ outfit_id: string }>(page, "outfit.create", { name: `${tag} 靴下の組合せ`, items: refs, expected_revisions: refs });
  const warnings: string[] = [];
  page.on("console", message => { if (["error", "warning"].includes(message.type()) && /same key|unique.*key/i.test(message.text())) warnings.push(message.text()); });
  await page.goto(`/records/outfit/${outfit_id}?${zone}`);
  await page.getByRole("button", { name: "服を選び直す", exact: true }).click();
  const removed = page.getByRole("checkbox", { name: `1点目：${name}をこの組合せから外す`, exact: true });
  const removedId = (await removed.getAttribute("id"))!.replace("outfit-remove-", "");
  await removed.check();
  await expect(page.getByRole("checkbox", { name: `2点目：${name}をこの組合せから外す`, exact: true })).not.toBeChecked();
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByRole("heading", { level: 3, name: "選び直す前と後", exact: true })).toBeFocused();
  const confirm = page.getByTestId("outfit-items-confirm");
  await expect(confirm.getByRole("row", { name: new RegExp(`1点目：${name}`) })).toContainText("外す");
  await expect(confirm.getByRole("row", { name: new RegExp(`2点目：${name}`) })).toContainText("含む（そのまま残す）");
  await confirm.getByRole("button", { name: "この服で保存", exact: true }).click();
  await expect(page.getByTestId("outfit-message")).toBeVisible();
  expect((await read<{ outfit: OutfitDto }>(page, `/api/lp2/outfits?id=${outfit_id}`)).outfit.items.map(item => item.id)).toEqual(ids.filter(id => id !== removedId));
  expect(warnings).toEqual([]);
});

test("late retained evidence metadata updates correction and confirmation labels without adopting new refs or disabling edits", async ({ page }) => {
  await login(page);
  const day = dayAt(95), itemId = await seedItem(page, `${tag} 遅い証拠の服`), ir = (await itemOf(page, itemId)).refs[0];
  const { task_id } = await command<{ task_id: string }>(page, "task.create", { title: `${tag} 遅いタスク` });
  const { activity_id } = await command<{ activity_id: string }>(page, "activity.create", { title: `${tag} 遅い活動`, time: { kind: "duration", local_date: day, duration_minutes: 5 }, domains: [] });
  const { purchase_id, transaction_id } = await command<{ purchase_id: string; transaction_id: string }>(page, "purchase.create", { title: `${tag} 遅い支払い`, purchased_on: day, lines: [{ name: "修理", unit: "回", product_kind: "durable", quantity: 1, amount: 100, domains: [] }] });
  const task = (await read<{ task: Ref }>(page, `/api/lp2/tasks?id=${task_id}`)).task, activity = (await read<{ activity: Ref }>(page, `/api/lp2/activities?id=${activity_id}`)).activity;
  const payment = (await read<{ transaction: Ref }>(page, `/api/lp2/transactions?id=${transaction_id}`)).transaction;
  const refs = [ir, { type: "task", id: task_id, revision: task.revision }, { type: "activity", id: activity_id, revision: activity.revision }, { type: "transaction", id: transaction_id, revision: payment.revision }];
  const { care_id } = await command<{ care_id: string }>(page, "care.create", { owned_item: ir, kind: "repair", performed_on: day, timezone: "Asia/Tokyo", task: refs[1], activity: refs[2], transaction: refs[3], expected_revisions: refs });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/lp2/*?id=*", async route => {
    if ([task_id, activity_id, transaction_id].includes(new URL(route.request().url()).searchParams.get("id") ?? "")) await gate;
    await route.continue();
  });
  await page.goto(`/records/care/${care_id}?${zone}`);
  await page.getByRole("button", { name: "訂正する", exact: true }).click();
  await expect(page.getByLabel("メモ（任意）", { exact: true })).toBeEnabled();
  await page.getByLabel("メモ（任意）", { exact: true }).fill("証拠の読み込み中も入力する");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  const confirm = page.getByTestId("care-confirm");
  await expect(confirm).toBeVisible();
  release();
  for (const [label, title] of [["タスク", `${tag} 遅いタスク`], ["活動", `${tag} 遅い活動`], ["支払い", `${tag} 遅い支払い`]]) {
    const row = confirm.getByRole("row", { name: new RegExp(`^${label}`) });
    await expect(row.getByRole("cell").nth(0)).toContainText(title);
    await expect(row.getByRole("cell").nth(1)).toContainText(title);
  }
  await confirm.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page.getByTestId("care-correct-task-chosen")).toContainText(`${tag} 遅いタスク`);
  await expect(page.getByTestId("care-correct-activity-chosen")).toContainText(`${tag} 遅い活動`);
  await expect(page.getByTestId("care-correct-transaction-chosen")).toContainText(`${tag} 遅い支払い`);
  const bodies = commandBodies(page);
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await page.getByRole("button", { name: "この内容で訂正", exact: true }).click();
  await expect(page.getByTestId("care-message")).toBeVisible();
  const sent = JSON.parse(bodies[0]).payload;
  for (const ref of refs) expect(sent.expected_revisions).toContainEqual(ref);
  expect(sent.transaction).toEqual(refs[3]);
  expect((await read<{ transaction: { purchase_id: string } }>(page, `/api/lp2/transactions?id=${transaction_id}`)).transaction.purchase_id).toBe(purchase_id);
});
