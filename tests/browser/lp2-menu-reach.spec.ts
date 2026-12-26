import { readdirSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// UX-01: every provided screen is reachable from the menu within two selections, and its URL is one view:
// direct URL, Reload and Back/Forward show the same target with the same carried filters. The destinations are
// every non-dynamic LP2 page in src/app, so a new screen without a menu entry fails here instead of going unnoticed.
const appRoot = join(process.cwd(), "src", "app", "(lp2)");
function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return entry.name.startsWith("[") ? [] : pages(join(dir, entry.name));
    return entry.name === "page.tsx" ? [`/${relative(appRoot, dir).split(sep).join("/")}`] : [];
  });
}
const destinations = pages(appRoot).sort();
const allAreas = ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"];
// A far-future period carried from Home, so the filters the menu carries are visible in every URL.
const start = "/home?from=2191-02-01&to=2191-02-07&tz=Asia%2FTokyo";

async function login(page: Page) {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  await apiLogin(page, origin);
  const save = async (config: object) => {
    const latest = await (await page.request.get("/api/lp2/settings")).json();
    const response = await page.request.post("/api/lp2/commands", { headers: { origin }, data: { kind: "settings.save", payload: { operation_key: crypto.randomUUID(), expected_revision: latest.revision, config } } });
    expect(response.status(), await response.text()).toBe(200);
  };
  return { before: (await (await page.request.get("/api/lp2/settings")).json()).config, save };
}

/** Moves focus with Tab only until target has it; a control outside the Tab order never gets there. */
async function tabTo(page: Page, target: Locator) {
  for (let presses = 0; presses < 250; presses++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate(element => element === document.activeElement)) return;
  }
  throw new Error("not reachable with Tab");
}

for (const [width, keyboard] of [[1440, false], [1440, true], [360, false], [360, true]] as const) {
  test(`every LP2 screen is reachable from the menu within two selections and keeps its URL (${width}px${keyboard ? ", keyboard" : ""})`, async ({ page }) => {
    test.setTimeout(600000);
    expect(destinations.length).toBeGreaterThanOrEqual(25);
    await page.setViewportSize({ width, height: 900 });
    const { before, save } = await login(page);
    const report: { destination: string; label: string; selections: number; url: string; heading: string; title: string; controls: number }[] = [];
    const narrow = width < 768;
    const menu = page.getByRole("navigation", { name: "メニュー", exact: true });
    const menuButton = page.getByRole("navigation", { name: "主な移動先" }).getByRole("button", { name: "メニュー", exact: true });
    const select = async (target: Locator) => { if (keyboard) { await tabTo(page, target); await page.keyboard.press("Enter"); } else await target.click(); };
    const entry = (destination: string) => menu.locator(`a[href^="${destination}?"], a[href="${destination}"]`).first();
    // #212: the two entry screens left the menu for 「＋」 (記録を追加): 「＋」 and the entry are two selections at every width.
    const viaAdd: Record<string, string> = { "/records/new": "活動", "/records/purchase/new": "購入" };
    const addButton = narrow ? page.getByRole("navigation", { name: "主な移動先" }).getByRole("button", { name: "記録を追加" }) : page.locator(".lp2-topbar").getByRole("button", { name: "記録を追加" });
    const addEntry = (label: string) => page.getByRole("dialog", { name: "記録を追加" }).getByRole("link", { name: label, exact: true });
    /** The menu marks destination as the current place; on a narrow screen the menu is opened and closed again. An entry screen has no menu item to mark. */
    const current = async (destination: string) => {
      if (viaAdd[destination]) { await expect(menu.locator("[aria-current=page]")).toHaveCount(0); return; }
      if (narrow) await menuButton.click();
      await expect(entry(destination), `${destination} is marked current`).toHaveAttribute("aria-current", "page");
      if (narrow) await page.keyboard.press("Escape");
    };
    /** What the page shows: its heading and the values its controls display for the URL's filters, read from the page itself. */
    const shown = async () => {
      await expect(page.locator("#lp2-main h1").first()).toBeVisible();
      return page.evaluate(() => {
        const filters = new Set(new URL(location.href).searchParams.keys());
        return {
          heading: document.querySelector("#lp2-main h1")?.textContent?.trim() ?? "",
          // The shared filter bar (ids filter-*) and any control named after a URL filter.
          controls: [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("#lp2-main input, #lp2-main select")]
            .filter(control => control.id.startsWith("filter-") || filters.has(control.name))
            .map(control => `${control.id || control.name}=${control instanceof HTMLInputElement && ["checkbox", "radio"].includes(control.type) ? control.checked : control.value}`),
        };
      });
    };
    try {
      // Hidden areas are the owner's choice; show all of them so every Domain screen is a menu destination.
      await save({ ...before, visible_domains: allAreas, pinned_domains: [] });
      for (const destination of destinations) {
        // Each move starts from Home with the chosen period: what the menu carries depends on the page it leaves.
        await page.goto(start);
        const previous = page.url();
        let selections = 0;
        if (viaAdd[destination]) { await select(addButton); selections++; }
        else if (narrow) { await select(menuButton); selections++; }
        const link = viaAdd[destination] ? addEntry(viaAdd[destination]) : entry(destination);
        await expect(link, `${destination} is in the menu or under 「＋」`).toBeVisible();
        const label = (await link.innerText()).trim();
        await select(link); selections++;
        // Home is also the start page: wait for the move itself, not just a matching path.
        const samePath = new URL(previous).pathname === destination;
        await expect(page).toHaveURL(url => new URL(url).pathname === destination && (!samePath || url.href !== previous));
        const arrived = page.url();
        await current(destination);
        const view = await shown();
        // Reload, Back/Forward and the same URL opened directly show the same view with the same filters.
        await page.reload(); expect(page.url()).toBe(arrived); await current(destination); expect(await shown()).toEqual(view);
        await page.goBack(); expect(page.url()).toBe(previous);
        await page.goForward(); expect(page.url()).toBe(arrived); await current(destination); expect(await shown()).toEqual(view);
        await page.goto(arrived); expect(page.url()).toBe(arrived); await current(destination); expect(await shown()).toEqual(view);
        report.push({ destination, label, selections, url: arrived.slice(new URL(arrived).origin.length), heading: view.heading, title: await page.title(), controls: view.controls.length });
      }
    } finally { await save(before); }
    // The counted record is kept in the run's output directory as well as attached to the report.
    const counted = test.info().outputPath("menu-reach.json");
    writeFileSync(counted, JSON.stringify({ width, keyboard, report }, null, 1));
    await test.info().attach("menu-reach.json", { path: counted, contentType: "application/json" });
    expect(report.map(r => r.destination)).toEqual(destinations);
    expect(Math.max(...report.map(r => r.selections))).toBeLessThanOrEqual(2);
    // Every screen has a browser tab title of its own, and a menu screen is titled and headed with its menu name (#214).
    // Only Home (its heading is the period) and the two entry screens (reached from 「＋」 since #212) keep names of their own.
    expect(report.filter(r => !r.title.endsWith(" — LifePilot")).map(r => r.destination)).toEqual([]);
    const ownTitles = ["/home", "/records/new", "/records/purchase/new"], ownHeadings = ownTitles;
    expect(report.filter(r => !ownTitles.includes(r.destination) && r.title !== `${r.label} — LifePilot`).map(r => `${r.destination}: ${r.label} / ${r.title}`)).toEqual([]);
    expect(report.filter(r => !ownHeadings.includes(r.destination) && r.heading !== r.label).map(r => `${r.destination}: ${r.label} / ${r.heading}`)).toEqual([]);
    // The screens with condition controls must show them, so an empty snapshot cannot stand in for a compared one.
    expect(report.filter(r => r.controls > 0).map(r => r.destination)).toEqual(["/domains/food", "/domains/household", "/domains/sleep", "/manage/calendar", "/manage/money", "/manage/time", "/records", "/review", "/search"]);
    // Every screen that carries a period keeps the one chosen at Home.
    const carried = report.filter(r => r.url.includes("from="));
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.filter(r => !(r.url.includes("from=2191-02-01") && r.url.includes("to=2191-02-07")))).toEqual([]);
  });
}

// #214: the menu groups whole-life screens by purpose, every entry has an icon of its own, and search is also in the top bar.
for (const width of [1440, 360] as const) {
  test(`menu groups, distinct icons and the top-bar search (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { before, save } = await login(page);
    try {
      await save({ ...before, domain_order: allAreas, visible_domains: allAreas, pinned_domains: [] });
      await page.goto(start);
      if (width < 960) await page.getByRole("navigation", { name: "主な移動先" }).getByRole("button", { name: "メニュー", exact: true }).click();
      const menu = page.getByRole("navigation", { name: "メニュー", exact: true });
      const group = (heading: string) => menu.locator(".lp2-nav-group").filter({ has: page.getByText(heading, { exact: true }) }).getByRole("link");
      await expect(menu.locator(".lp2-nav-heading")).toHaveText(["生活領域", "見る", "計画", "取り込みと設定"]);
      await expect(menu.locator(".lp2-nav-group").first().getByRole("link")).toHaveText(["ホーム", "記録", "確認待ち", "1日の締め"]);
      await expect(group("生活領域")).toHaveText(["食事", "睡眠・体調", "運動", "日用品", "家事", "衣服・所有物", "仕事", "学習"]);
      await expect(group("見る")).toHaveText(["予定", "時間", "お金", "在庫", "振り返り", "検索"]);
      await expect(group("計画")).toHaveText(["タスク・習慣", "目標", "手続き", "プロジェクト・文脈"]);
      await expect(group("取り込みと設定")).toHaveText(["取り込み", "取得元と許可", "品目の整理", "表示と許可"]);
      const icons = await menu.getByRole("link").evaluateAll(links => links.map(link => link.querySelector("svg path")?.getAttribute("d") ?? ""));
      // #212: 活動を記録 and 購入を記録 moved from the menu to 「＋」; #231 B10 added 1日の締め.
      expect(icons.length).toBe(26);
      expect(icons.filter(d => !d)).toEqual([]);
      expect(new Set(icons).size).toBe(icons.length);
      if (width < 960) await page.keyboard.press("Escape");
      const search = page.locator(".lp2-topbar").getByRole("link", { name: "検索", exact: true });
      await expect(search).toBeVisible();
      await search.click();
      await expect(page).toHaveURL(url => new URL(url).pathname === "/search");
      await expect(page.locator("#lp2-main h1").first()).toHaveText("検索");
      await expect(page).toHaveTitle("検索 — LifePilot");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally { await save(before); }
  });
}
