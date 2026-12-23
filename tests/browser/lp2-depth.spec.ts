import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// #218 記録の深さ (#231 B08, ACC-15) against the real settings, Queries and Commands of the synthetic server. A depth
// changes what the menu, Home, 「＋」 and the entry forms offer; records, search, export, direct URLs and the canonical
// and cross-domain totals stay the same. The person's settings are restored at the end of every test.
const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const plus = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
type Config = Record<string, unknown> & { visible_domains: string[]; recording_depth?: Record<string, string> };

async function command<T = object>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
const settings = (page: Page) => read<{ revision: number; config: Config }>(page, "/api/lp2/settings");
async function save(page: Page, config: Config) { const latest = await settings(page); await command(page, "settings.save", { expected_revision: latest.revision, config }); }
/** A day long in the past with no other story's records, so Home's 「この日にやること」 holds only this test's chore. */
async function freeDay(page: Page): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const day = `${1981 + Math.floor(Math.random() * 19)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}-${String(1 + Math.floor(Math.random() * 28)).padStart(2, "0")}`;
    const timeline = await read<{ items: unknown[] }>(page, `/api/lp2/timeline?from=${day}&to=${plus(day, 7)}&tz=Asia%2FTokyo&status=all&limit=1`);
    if (!timeline.items.length) return day;
  }
  throw new Error("no unused synthetic day");
}
/** Home and search show health and work, so Home is the full one and the search finds every record. */
const shownEverywhere = { home_health: true, home_work: true, search_health: true, search_work: true };
const view = (day: string, extra = "") => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}${extra}`;
/** Everything a depth must not change: the day's canonical and per-domain time, money and stock, the search and the export. */
async function facts(page: Page, day: string, tag: string) {
  const exported = await (await page.request.get("/api/lp2/export")).text();
  return {
    time: await read(page, `/api/lp2/time-summary?${view(day)}`),
    wardrobeTime: await read(page, `/api/lp2/time-summary?${view(day, "&domains=wardrobe")}`),
    choresTime: await read(page, `/api/lp2/time-summary?${view(day, "&domains=household")}`),
    resources: await read(page, `/api/lp2/resources?${view(day, "&limit=50")}`),
    search: (await read<{ items: { id: string }[] }>(page, `/api/lp2/search?q=${encodeURIComponent(tag)}&limit=50`)).items.map(item => item.id).sort(),
    exported: ["衣服", "家事", "活動"].map(name => exported.includes(`${name}-${tag}`)),
  };
}
async function openMenu(page: Page, narrow: boolean) {
  if (narrow) await page.getByRole("navigation", { name: "主な移動先" }).getByRole("button", { name: "メニュー", exact: true }).click();
  return page.getByRole("navigation", { name: "メニュー", exact: true }).locator(".lp2-nav-group").filter({ has: page.getByText("生活領域", { exact: true }) });
}
async function openAdd(page: Page, narrow: boolean) {
  const button = narrow ? page.getByRole("navigation", { name: "主な移動先" }).getByRole("button", { name: "記録を追加" }) : page.locator(".lp2-topbar").getByRole("button", { name: "記録を追加" });
  await button.click();
  return page.getByRole("dialog", { name: "記録を追加" });
}
/** Picks a depth for one area on /settings, checks the preview row and saves. */
async function setDepth(page: Page, changes: [label: string, depth: string, preview: { menu: string; home: string | RegExp; add: string }][]) {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "表示と許可", exact: true, level: 1 })).toBeVisible();
  for (const [label, depth, preview] of changes) {
    // The select sits inside its label, whose text then also holds the chosen option: match the label's start.
    await page.getByLabel(`${label}の記録の深さ`).selectOption({ label: depth });
    const row = page.getByRole("table", { name: "保存したときの見え方" }).getByRole("row").filter({ has: page.getByRole("rowheader", { name: label, exact: true }) });
    await expect(row.getByRole("cell")).toHaveText([new RegExp(`^${depth}`), preview.menu, preview.home, preview.add, /.+/]);
  }
  await page.getByRole("button", { name: "設定を保存", exact: true }).click();
  await expect(page.getByText("設定を保存しました。", { exact: true })).toBeVisible();
}

for (const width of [1440, 390]) test(`ACC-15: 使わない takes an area off menu, Home and 「＋」, keeps its records, and comes back (${width}px)`, async ({ page }) => {
  const narrow = width < 768;
  await page.setViewportSize({ width, height: 1000 });
  await apiLogin(page, origin());
  const before = await settings(page);
  try {
    // Every area shown at 詳しく, as a configuration saved before #218 behaves.
    const order = ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"];
    await save(page, { ...before.config, ...shownEverywhere, visible_domains: order, pinned_domains: [], recording_depth: Object.fromEntries(order.map(area => [area, "detailed"])) });
    const day = await freeDay(page), tag = crypto.randomUUID().slice(0, 8);
    const item = await command<{ owned_item_id: string }>(page, "owned_item.create", { name: `衣服-${tag}` });
    await command(page, "activity.create", { title: `活動-${tag}`, domains: ["wardrobe"], time: { kind: "interval", start: `${day}T08:00:00+09:00`, end: `${day}T08:40:00+09:00`, timezone: zone } });
    await command(page, "household.chore.create", { name: `家事-${tag}`, routine: { title: `家事-${tag}`, domains: ["household"], rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [new Date(`${day}T00:00:00Z`).getUTCDay()] } } });
    const shown = await facts(page, day, tag);
    expect(shown.search.length).toBeGreaterThan(0);
    expect(shown.exported).toEqual([true, true, true]);

    // Home lists the chore while chores is used.
    const home = `/home?${view(day)}`;
    await page.goto(home);
    const today = page.getByTestId("home-today");
    await expect(today.getByRole("listitem").filter({ hasText: `家事-${tag}` })).toBeVisible();

    // 使わない for wardrobe and chores, and for 睡眠・体調, whose 「＋」 entry shows the effect on 「＋」 (wardrobe and chores
    // have no new-record entry there), with the preview saying so before saving.
    const off = { menu: "出さない", home: "出さない", add: "出さない" };
    await setDepth(page, [["衣服・所有物", "使わない", off], ["家事", "使わない", off], ["睡眠・体調", "使わない", { ...off, home: /.+/ }]]);
    const config = (await settings(page)).config;
    expect(config.visible_domains).not.toContain("wardrobe");
    expect(config.recording_depth).toMatchObject({ wardrobe: "detailed", chores: "detailed" });

    await page.goto(home);
    await expect(page.getByRole("heading", { name: "この日にやること", level: 2 })).toBeVisible();
    await expect(today.getByRole("listitem").filter({ hasText: `家事-${tag}` })).toHaveCount(0);
    await expect(today.getByRole("link", { name: "家事の続き", exact: true })).toHaveCount(0);
    const areas = await openMenu(page, narrow);
    await expect(areas.getByRole("link", { name: "衣服・所有物", exact: true })).toHaveCount(0);
    await expect(areas.getByRole("link", { name: "家事", exact: true })).toHaveCount(0);
    await expect(areas.getByRole("link", { name: "食事", exact: true })).toBeVisible();
    if (narrow) await page.keyboard.press("Escape");
    let add = await openAdd(page, narrow);
    await expect(add.getByRole("link", { name: "睡眠・体調", exact: true })).toHaveCount(0);
    await expect(add.getByRole("link", { name: "食事", exact: true })).toBeVisible();
    await expect(add.getByRole("link", { name: "活動", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // The records stay: search and export find them, direct URLs open, and every total is the same.
    expect(await facts(page, day, tag)).toEqual(shown);
    await page.goto(`/search?q=${encodeURIComponent(`衣服-${tag}`)}`);
    await expect(page.getByRole("link", { name: new RegExp(`衣服-${tag}`) }).first()).toBeVisible();
    await page.goto(`/records/owned-item/${item.owned_item_id}`);
    await expect(page.getByRole("heading", { name: `衣服-${tag}`, level: 1 })).toBeVisible();
    await page.goto("/domains/wardrobe");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.goto(`/domains/chores?${view(day)}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    // Back to 詳しく: menu, Home and 「＋」 return as they were.
    const used = { menu: "表示", home: "今日やることに表示", add: "表示" };
    await setDepth(page, [["衣服・所有物", "詳しく", { ...used, home: "領域の欄なし" }], ["家事", "詳しく", used], ["睡眠・体調", "詳しく", { ...used, home: /.+/ }]]);
    await page.goto(home);
    await expect(today.getByRole("listitem").filter({ hasText: `家事-${tag}` })).toBeVisible();
    const back = await openMenu(page, narrow);
    await expect(back.getByRole("link", { name: "衣服・所有物", exact: true })).toBeVisible();
    await expect(back.getByRole("link", { name: "家事", exact: true })).toBeVisible();
    if (narrow) await page.keyboard.press("Escape");
    add = await openAdd(page, narrow);
    await expect(add.getByRole("link", { name: "睡眠・体調", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    expect(await facts(page, day, tag)).toEqual(shown);
  } finally { await save(page, before.config); }
});

test("自動取得だけ and 差分だけ: 「＋」 and the entry forms, with the totals unchanged", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await apiLogin(page, origin());
  const before = await settings(page);
  try {
    const order = ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"];
    await save(page, { ...before.config, ...shownEverywhere, visible_domains: order, pinned_domains: [], recording_depth: Object.fromEntries(order.map(area => [area, "detailed"])) });
    const day = await freeDay(page), tag = crypto.randomUUID().slice(0, 8);
    await command(page, "owned_item.create", { name: `衣服-${tag}` });
    await command(page, "activity.create", { title: `活動-${tag}`, domains: ["wardrobe"], time: { kind: "interval", start: `${day}T08:00:00+09:00`, end: `${day}T08:40:00+09:00`, timezone: zone } });
    await command(page, "household.chore.create", { name: `家事-${tag}`, routine: { title: `家事-${tag}`, domains: ["household"], rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [new Date(`${day}T00:00:00Z`).getUTCDay()] } } });
    const shown = await facts(page, day, tag);

    // 詳しく: the food form shows its note at once.
    await page.goto("/domains/food");
    await page.getByRole("button", { name: "摂取を記録", exact: true }).click();
    await expect(page.getByLabel("メモ（任意）", { exact: true })).toBeVisible();
    await expect(page.locator("details[data-depth=food]")).toHaveCount(0);
    const detailedFields = await page.getByRole("region", { name: "食事を入力" }).locator("input:visible, select:visible, textarea:visible").count();

    // 差分だけ for food, 自動取得だけ for sleep (the recommended preset's depths for them).
    await setDepth(page, [["食事", "差分だけ", { menu: "表示", home: "領域の欄なし", add: "表示" }], ["睡眠・体調", "自動取得だけ", { menu: "表示", home: "領域の欄なし", add: "出さない" }]]);
    await expect(page.getByRole("table", { name: "保存したときの見え方" }).getByRole("row").filter({ has: page.getByRole("rowheader", { name: "食事", exact: true }) }))
      .toContainText("献立・栄養・メモ・残量確認との前後を「詳しく入力」に");
    await page.goto("/domains/food");
    await page.getByRole("button", { name: "摂取を記録", exact: true }).click();
    const form = page.getByRole("region", { name: "食事を入力" });
    await expect(form.getByLabel("食事・料理の名前", { exact: true })).toBeVisible();
    await expect(form.getByLabel("メモ（任意）", { exact: true })).toBeHidden();
    const diffFields = await form.locator("input:visible, select:visible, textarea:visible").count();
    expect(diffFields).toBeLessThan(detailedFields);
    // Folded, not gone: 「詳しく入力」 opens the note, which is saved with the record.
    await form.locator("details[data-depth=food] > summary").click();
    await expect(form.getByLabel("メモ（任意）", { exact: true })).toBeVisible();
    await form.getByRole("button", { name: "入力を閉じる" }).click();

    // 自動取得だけ: sleep leaves 「＋」 but its own screen keeps full manual entry.
    const add = await openAdd(page, false);
    await expect(add.getByRole("link", { name: "睡眠・体調", exact: true })).toHaveCount(0);
    await expect(add.getByRole("link", { name: "食事", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goto("/domains/sleep");
    await expect(page.getByLabel("メモ（任意）", { exact: true }).first()).toBeVisible();
    await expect(page.locator("details[data-depth=sleep]")).toHaveCount(0);

    // A save of the version 36 shape (no depths) keeps the depths it did not mention.
    const current = (await settings(page)).config;
    const { recording_depth: _depth, hidden_management: _hidden, ...legacy } = current;
    await save(page, legacy as Config);
    expect((await settings(page)).config.recording_depth).toEqual(current.recording_depth);

    expect(await facts(page, day, tag)).toEqual(shown);
  } finally { await save(page, before.config); }
});
