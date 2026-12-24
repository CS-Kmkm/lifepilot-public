import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, request, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { density } from "../burden";
import { evaluateContrast } from "../../../scripts/eval/contrast.mjs";
import { accessibility, controlSamples, layout, observePerformance, performance, screenshot, settled, textClipping, textSizes } from "./inspect";
import { DETAILS, MANY_SCENARIO, ROUTES, STATE_SCENARIO, datedPath, viewportsOf, type DataKind, type Route, type State, type Viewport } from "./manifest";

// #229 A04 capture suite: every route of the manifest in each of its states and viewports, on two servers the runner
// started: "empty" (a database nothing was written to) and "seeded" (the A03 scenarios, seeded through Commands).
// Each capture is one JSON attachment (`capture:<route>:<state>:<width>`), summarised by the runner into ui-report.json.
// Targets that are missed are findings, not failures: a test fails only when the screen cannot be shown at all.

const seededOrigin = process.env.LIFEPILOT_TEST_ORIGIN ?? "http://127.0.0.1:3000";
const emptyOrigin = process.env.LIFEPILOT_EVAL_EMPTY_ORIGIN;
const scenariosDir = process.env.LIFEPILOT_EVAL_SCENARIOS_DIR;
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const zone = "Asia/Tokyo";

type Fixture = { id: string; status: string; data_kind: DataKind; window: { from: string } | null; steps: { kind?: string; payload?: { title?: string; time?: { start?: string }; bed?: { start?: string } | null } }[]; checks: { titles?: string[] }[] };
const fixtures = new Map<string, Fixture>();
if (scenariosDir) for (const file of readdirSync(join(scenariosDir, "fixtures"))) { const fixture = JSON.parse(readFileSync(join(scenariosDir, "fixtures", file), "utf8")) as Fixture; fixtures.set(fixture.id, fixture); }

const addDays = (date: string, days: number) => { const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); };
/** First day of a scenario: its window, or (ATUS) the date of its first seeded activity or sleep (a sleep carries `bed`). */
function scenarioDay(id: string): string | null {
  const fixture = fixtures.get(id);
  if (!fixture || fixture.status !== "ready") return null;
  return fixture.window?.from && id !== "SC-ATUS-DAYS" ? fixture.window.from : (fixture.steps.map(step => step.payload?.time?.start ?? step.payload?.bed?.start).find(Boolean)?.slice(0, 10) ?? null);
}
const withRange = (route: Route, from: string, to: string) => datedPath(route, from, to, zone);

/** Signs in once per origin and keeps the session cookie as storage state (the login limiter admits 10 a minute). */
const sessions = new Map<string, Awaited<ReturnType<APIRequestContext["storageState"]>>>();
async function sessionFor(origin: string) {
  if (!sessions.has(origin)) {
    const api = await request.newContext({ baseURL: origin });
    // The limiter admits 10 logins a minute per owner: a 429 waits for the window, as apiLogin does (#198).
    let response = await api.post("/api/auth/login", { data: { password }, headers: { origin } });
    for (const deadline = Date.now() + 75_000; response.status() === 429 && Date.now() < deadline;) {
      await new Promise(resolve => setTimeout(resolve, 5_000));
      response = await api.post("/api/auth/login", { data: { password }, headers: { origin } });
    }
    expect(response.status(), `login on ${origin}`).toBe(200);
    sessions.set(origin, await api.storageState());
    await api.dispose();
  }
  return sessions.get(origin)!;
}
async function open(browser: Browser, origin: string, viewport: Viewport): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ baseURL: origin, viewport, storageState: await sessionFor(origin) });
  await observePerformance(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(`pageerror: ${error.message.slice(0, 200)}`));
  page.on("console", message => { if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 200)}`); });
  return { context, page, errors };
}

type Target = { origin: string; path: string; data_kind: DataKind | "mixed"; scenario: string | null; expected_titles: string[] };
/** Where a route in a state is captured, or null with the reason it is not evaluated. */
function target(route: Route, state: State): Target | { unevaluated: string } {
  if (state === "empty") return emptyOrigin ? { origin: emptyOrigin, path: route.path, data_kind: "synthetic", scenario: null, expected_titles: [] } : { unevaluated: "no empty server (LIFEPILOT_EVAL_EMPTY_ORIGIN)" };
  if (state === "many") {
    const many = MANY_SCENARIO[route.id], day = many ? scenarioDay(many.scenario) : null;
    if (!many || !day) return { unevaluated: `scenario ${many?.scenario ?? "-"} not seeded` };
    return { origin: seededOrigin, path: route.dated ? withRange(route, day, addDays(day, many.days - 1)) : route.path, data_kind: "synthetic", scenario: many.scenario, expected_titles: [] };
  }
  const scenario = STATE_SCENARIO[state]!, day = scenarioDay(scenario);
  if (!day) return { unevaluated: `scenario ${scenario} not seeded (ATUS needs pnpm eval:datasets)` };
  const fixture = fixtures.get(scenario)!;
  // UI-vs-API cross-check: on dated timelines of the normal state, the seeded activity titles must be on the screen.
  // Home's one day is 「今日やること」 since #230 B02 (no list of the day's records): it is checked against the today
  // Query instead (todayTitles), not against the seeded activity titles.
  const expected = state === "normal" && ["records", "calendar"].includes(route.id) ? (fixture.checks[0]?.titles ?? []) : [];
  // A route without a date range shows every seeded scenario (synthetic and ATUS semi-synthetic): its own series, "mixed".
  if (!route.dated) return { origin: seededOrigin, path: route.path, data_kind: "mixed", scenario: null, expected_titles: [] };
  return { origin: seededOrigin, path: withRange(route, day, day), data_kind: fixture.data_kind, scenario, expected_titles: expected };
}

async function report(name: string, value: object) { await test.info().attach(name, { body: JSON.stringify(value), contentType: "application/json" }); }

/** One capture: navigate, apply the state, wait, measure everything, screenshot. Throws only when the screen never shows. */
async function capture(browser: Browser, route: Route, state: State, viewport: Viewport) {
  const where = target(route, state);
  const name = `capture:${route.id}:${state}:${viewport.width}`;
  if ("unevaluated" in where) { await report(name, { kind: "capture", route: route.id, state, width: viewport.width, status: "unevaluated", reason: where.unevaluated }); return; }
  const { context, page, errors } = await open(browser, where.origin, viewport);
  try {
    let injected = 0;
    if (state === "error") await page.route(url => url.pathname.startsWith("/api/lp2/"), async (routed) => {
      if (routed.request().method() !== "GET") return routed.fallback();
      injected++;
      await routed.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "EVAL_INJECTED", message: "評価用の擬似エラー" } }) });
    });
    if (state === "loading") await page.route(url => url.pathname.startsWith("/api/lp2/"), async (routed) => { await new Promise(resolve => setTimeout(resolve, 5_000)); await routed.fallback(); });
    const response = await page.goto(where.path);
    expect(response?.status() ?? 0, `${where.path} document`).toBeLessThan(400);
    const observed: Record<string, unknown> = {};
    if (state === "loading") {
      await expect(page.locator("main")).toBeVisible();
      await page.waitForTimeout(1_000);
      observed.progress_shown = await page.locator("main").getByText(/(います|中)…/).count() > 0;
    } else if (state === "error") {
      await expect(page.locator("main")).toBeVisible();
      // document.querySelectorAll does not enter shadow roots, so Next's route announcer (role=alert, 1 px, in a shadow
      // root) is not taken for an error message; the wait also holds the screenshot until the message is shown.
      observed.error_shown = await page.waitForFunction(() => [...document.querySelectorAll("[role=alert]")].some(element => { const box = element.getBoundingClientRect(); return box.width > 1 && box.height > 1 && (element.textContent ?? "").trim() !== ""; }), undefined, { timeout: 15_000 }).then(() => true, () => false);
      observed.injected_responses = injected;
    } else await settled(page);
    if (state === "text-200" || state === "text-200-setting") {
      // Both enlargements are applied to the settled screen, so text_scale compares the same elements before and after.
      await textSizes(page, "before");
      if (state === "text-200") { await page.addStyleTag({ content: "html { font-size: 200% !important; }" }); observed.text_zoom = "approximation: root font-size 200% (browser text zoom cannot be emulated)"; }
      else {
        // The browser's text-size setting (chrome://settings/appearance "Font size"): Chromium's default font sizes,
        // standard 16 px and fixed 13 px, doubled. Page zoom stays 100%; text set in px does not follow this setting.
        const cdp = await page.context().newCDPSession(page);
        // The session stays attached until the context closes, so the setting holds for every measurement below.
        await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
        observed.text_zoom = "browser text-size setting: CDP Page.setFontSizes standard 32 px / fixed 26 px (Chromium defaults 16 / 13 doubled); page zoom 100%";
      }
      await page.waitForTimeout(300);
      observed.text_scale = await textSizes(page, "after");
      observed.text_clipping = await textClipping(page);
    }
    // Lab values first: layout() and density() scroll, which would add entries to LCP and layout shifts. Every data-volume
    // state is measured (#231 B11: empty, normal, many and semi-synthetic are separate buckets); loading, error and the text
    // enlargements change the screen on purpose and stay unmeasured.
    const perf = state === "normal" || state === "empty" || state === "many" || state === "semi-synthetic" ? await performance(page) : null;
    const shot = await screenshot(page, `${route.id}--${state}--${viewport.width}`);
    const value = {
      kind: "capture", route: route.id, path: where.path, state, width: viewport.width, height: viewport.height, data_kind: where.data_kind, scenario: where.scenario, status: "captured",
      layout: await layout(page), axe: state === "loading" ? null : await accessibility(page), density: await density(page).catch(error => ({ error: String(error).slice(0, 120) })),
      performance: perf,
      cross_check: where.expected_titles.length ? await crossCheck(page, where.expected_titles)
        : route.id === "home" && state === "normal" && where.data_kind !== "mixed" ? await crossCheck(page, await todayTitles(page, where.path), "GET /api/lp2/today (same session) vs. visible text in main") : null,
      // In the error state the injected 500 answers are logged by the browser; they are the test's own doing, not page errors.
      screenshot: shot, errors: (state === "error" ? errors.filter(error => !/status of 500/.test(error)) : errors).slice(0, 10), ...observed,
    };
    await report(name, value);
  } finally { await context.close(); }
}

async function crossCheck(page: Page, titles: string[], source = "seeded scenario fixture (Commands) vs. visible text in main") {
  const missing: string[] = [];
  for (const title of titles) if (!(await page.locator("main").getByText(title, { exact: true }).first().isVisible().catch(() => false))) missing.push(title);
  return { source, expected: titles.length, missing };
}
/** The row titles Home's 「今日やること」 must show for the shown day (#230 B02): plans, Tasks, habits, chores, the review line and bills. */
async function todayTitles(page: Page, path: string) {
  const url = new URL(path, seededOrigin), day = url.searchParams.get("from")!, tz = url.searchParams.get("tz") ?? zone;
  const response = await page.request.get(`/api/lp2/today?${new URLSearchParams({ date: day, tz })}`);
  expect(response.status(), "today Query").toBe(200);
  type Rows<T> = { items: T[] };
  const view = await response.json() as { schedules: Rows<{ title: string }>; tasks: Rows<{ title: string }>; habits: Rows<{ title: string }>; chores: Rows<{ name: string }>; bills: Rows<{ title: string }>; review: { count: number } | null };
  return [...view.schedules.items.map(row => row.title), ...view.tasks.items.map(row => row.title), ...view.habits.items.map(row => row.title),
    ...view.chores.items.map(row => row.name), ...(view.review && view.review.count > 0 ? [`確認待ち ${view.review.count}件`] : []), ...view.bills.items.map(row => row.title)];
}

test.describe.configure({ mode: "serial" });

for (const route of ROUTES) {
  const states: State[] = ["empty", "normal", ...(route.states ?? [])];
  test(`capture ${route.id}`, async ({ browser }) => {
    // A capture that fails is recorded with its reason and the route's other captures still run; the test fails at the end.
    const failed: string[] = [];
    for (const state of states) for (const viewport of viewportsOf(route, state)) {
      try { await capture(browser, route, state, viewport); }
      catch (error) {
        const reason = String((error as Error)?.message ?? error).split("\n")[0].slice(0, 300);
        failed.push(`${state}/${viewport.width}: ${reason}`);
        await report(`capture:${route.id}:${state}:${viewport.width}`, { kind: "capture", route: route.id, state, width: viewport.width, status: "failed", reason });
      }
    }
    expect(failed, "captures that could not be shown").toEqual([]);
  });
}

/** Record details: ids are read from the seeded server, so these exist only in the normal state. */
test("capture record details", async ({ browser }) => {
  const day = scenarioDay("SC-DAY-ALL-AREAS"), purchaseDay = scenarioDay("SC-MANY-ITEM-PURCHASE");
  test.skip(!day || !purchaseDay, "scenarios not seeded");
  const api = await request.newContext({ baseURL: seededOrigin, storageState: await sessionFor(seededOrigin) });
  const first = async (path: string) => { const response = await api.get(path); expect(response.status(), path).toBe(200); const body = await response.json(); return (body.items ?? body)[0]; };
  const ids: Record<(typeof DETAILS)[number], string | undefined> = {
    activity: (await first(`/api/lp2/timeline?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}&types=activity&limit=1`))?.id,
    purchase: (await first(`/api/lp2/search?type=purchase&from=${purchaseDay}&to=${purchaseDay}&undated=false&limit=1`))?.id,
    task: (await first(`/api/lp2/tasks?from=${day}&to=${day}&limit=1`))?.id,
    sleep: (await first(`/api/lp2/sleep?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}&limit=1`))?.sleep?.id,
  };
  await api.dispose();
  for (const kind of DETAILS) {
    const id = ids[kind];
    const route: Route = { id: `detail-${kind}`, path: `/records/${kind}/${id}`, title: kind };
    if (!id) { await report(`capture:${route.id}:normal:0`, { kind: "capture", route: route.id, state: "normal", width: 0, status: "unevaluated", reason: "no seeded record found" }); continue; }
    for (const viewport of viewportsOf(route, "normal")) {
      const { context, page, errors } = await open(browser, seededOrigin, viewport);
      try {
        const response = await page.goto(route.path);
        expect(response?.status() ?? 0).toBeLessThan(400);
        await settled(page);
        // Read the timings before axe runs: its own long tasks would otherwise count as the page's (#231 B11).
        const perf = await performance(page);
        await report(`capture:${route.id}:normal:${viewport.width}`, { kind: "capture", route: route.id, path: route.path, state: "normal", width: viewport.width, height: viewport.height, data_kind: "synthetic", scenario: kind === "purchase" ? "SC-MANY-ITEM-PURCHASE" : "SC-DAY-ALL-AREAS", status: "captured",
          layout: await layout(page), axe: await accessibility(page), density: await density(page).catch(error => ({ error: String(error).slice(0, 120) })), performance: perf, cross_check: null,
          screenshot: await screenshot(page, `${route.id}--normal--${viewport.width}`), errors: errors.slice(0, 10) });
      } finally { await context.close(); }
    }
  }
});

/**
 * Keyboard pass on the main routes at 1440 (normal state). From the top: whether the first Tab reaches a skip link and
 * Enter on it moves focus into main; then Tab up to 80 times from the top, recording for each focused element whether a
 * focus indicator is drawn (outline or box-shadow) and at which press focus first reaches main.
 */
test("keyboard pass on main routes", async ({ browser }) => {
  for (const route of ROUTES.filter(item => item.main)) {
    const where = target(route, "normal");
    if ("unevaluated" in where) { await report(`keyboard:${route.id}`, { kind: "keyboard", route: route.id, status: "unevaluated", reason: where.unevaluated }); continue; }
    const { context, page } = await open(browser, where.origin, { width: 1440, height: 900 });
    try {
      await page.goto(where.path);
      await settled(page);
      const focused = () => page.evaluate(() => {
        const element = document.activeElement as HTMLElement | null;
        return { text: (element?.innerText ?? "").trim().slice(0, 30), in_main: !!element?.closest("main") || element?.tagName === "MAIN" };
      });
      await page.keyboard.press("Tab");
      const skip = await focused();
      let skipWorks: boolean | null = null;
      if (/本文|メイン|skip/i.test(skip.text)) {
        await page.keyboard.press("Enter");
        await page.keyboard.press("Tab");
        skipWorks = (await focused()).in_main;
      }
      await page.goto(where.path);
      await settled(page);
      const steps: { selector: string; text: string; indicator: boolean; focus_visible?: boolean; in_main: boolean }[] = [];
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press("Tab");
        steps.push(await page.evaluate(() => {
          const element = document.activeElement as HTMLElement | null;
          if (!element || element === document.body) return { selector: "body", text: "", indicator: false, in_main: false };
          // The ring may be drawn on the control or on its wrapping label/chip (:has(input:focus-visible) in lp2.css). It
          // counts only when outline or box-shadow differs from the same nodes unfocused (a card's static shadow is not a ring).
          const nodes = [element, element.closest("label"), element.parentElement].filter((node): node is HTMLElement => !!node);
          const look = () => nodes.map(node => { const style = getComputedStyle(node); return `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}|${style.boxShadow}`; });
          const focusedLook = look();
          element.blur();
          const unfocusedLook = look();
          element.focus({ focusVisible: true } as FocusOptions);
          const indicator = focusedLook.some((value, index) => value !== unfocusedLook[index] && !/^none 0px [^|]*\|none$/.test(value));
          return { selector: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${element instanceof HTMLInputElement ? `[type=${element.type}]` : ""}`, text: (element.innerText ?? element.getAttribute("aria-label") ?? "").trim().slice(0, 30), indicator, focus_visible: element.matches(":focus-visible"), in_main: !!element.closest("main") };
        }));
      }
      // Chromium shows focus in date/time inputs by highlighting the focused segment inside the control, which computed
      // styles cannot see: such steps are counted apart (native_segment_focus), not as missing indicators.
      const native = (step: { selector: string }) => /\[type=(date|time|datetime-local|month|week)\]$/.test(step.selector);
      await report(`keyboard:${route.id}`, { kind: "keyboard", route: route.id, path: where.path, status: "captured", skip_link: skip.text || null, skip_link_moves_focus_into_main: skipWorks, tabs: steps.length,
        without_indicator: steps.filter(step => !step.indicator && step.selector !== "body" && !native(step)).length, native_segment_focus: steps.filter(step => !step.indicator && native(step)).length, reached_main_at: steps.findIndex(step => step.in_main) + 1 || null, steps });
    } finally { await context.close(); }
  }
});

/**
 * Non-text contrast (#240, WCAG 1.4.11, 3:1) on the main routes at 1440 (normal state): the boundary of each shown,
 * enabled control against the background around it, and its focus indicator against the background it is drawn on.
 * The browser collects computed colours (controlSamples); scripts/eval/contrast.mjs computes the ratios. Disabled
 * controls are left out; native checkbox/radio drawing, images/gradients and opacity are counted apart, not measured.
 */
test("non-text contrast on main routes", async ({ browser }) => {
  for (const route of ROUTES.filter(item => item.main)) {
    const where = target(route, "normal");
    if ("unevaluated" in where) { await report(`contrast:${route.id}`, { kind: "contrast", route: route.id, state: "normal", width: 1440, status: "unevaluated", reason: where.unevaluated }); continue; }
    const { context, page } = await open(browser, where.origin, { width: 1440, height: 900 });
    try {
      await page.goto(where.path);
      await settled(page);
      const samples = await controlSamples(page);
      const { totals, failures, observations } = evaluateContrast(samples);
      await report(`contrast:${route.id}`, { kind: "contrast", route: route.id, path: where.path, state: "normal", width: 1440, data_kind: where.data_kind, status: "captured", minimum: 3, totals, failures, observations,
        method: "computed colours composited onto the nearest opaque background; boundary = the stronger of a visible border (over the control's fill) and the fill, against the background around the control; focus = outline / new box-shadow of the control, its label or parent, against the background it is drawn on",
        limits: "no background images or gradients (unmeasurable), no opacity/filters/blend modes, native checkbox/radio/range/color/file drawing not measured (a choice label around one is), icons and SVG graphics not measured (icon-only controls without boundary are observations), offscreen controls (skip link) only for focus; an out-of-flow control is compared with what is painted just outside its box when a point is in view, else with its ancestors" });
    } finally { await context.close(); }
  }
});
