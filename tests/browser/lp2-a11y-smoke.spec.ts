import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, request, test, type Browser } from "@playwright/test";
import { density } from "./burden";
import { accessibility, layout, observePerformance, performance, screenshot, settled } from "./eval/inspect";
import { ROUTES, datedPath, type Route } from "./eval/manifest";

// #231 A09 PR UI gate: axe and a visual comparison of the main screens on synthetic data, in the CI smoke run
// (playwright.ci.config.ts). It runs on its own server and database (LIFEPILOT_UI_GATE_ORIGIN, a fresh lifepilot_lp2_*
// database): the "empty" state first, then the A03 scenario SC-DAY-ALL-AREAS (seed 229, the far-future day 2105-04-01)
// is seeded through Commands and the "normal" state is captured. The browser clock is fixed to that day at noon (JST),
// so client-side "today" is the same in every run; the server's clock starts there too (scripts/ci/ui-gate-clock.mjs), so
// the day's plans can have elapsed. What the scenario lacks for a screen to differ from its empty state is added by
// seedScreens() below (#266 A1). 活動の記録 alone shows the same in both: a new entry's form lists no stored record.
// Each capture is a JSON attachment (`capture:<route>:<state>:<width>`, the shape of tests/browser/eval/capture.eval.ts);
// scripts/ci/ui-gate.mjs turns the run into ui-report.json and scripts/ci/eval-gate.mjs decides: serious/critical axe,
// axe rules outside tests/browser/eval/ui-baseline/axe-allowlist.json, screenshots that differ from the reviewed baseline
// (tests/browser/eval/ui-baseline/captures, made on the CI runner) or that have no baseline, and captures that failed.
// The test itself fails only when a screen cannot be shown.

const origin = process.env.LIFEPILOT_UI_GATE_ORIGIN ?? "http://127.0.0.1:3101";
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const runDir = process.env.LIFEPILOT_UI_GATE_DIR ?? ".ai/test-results/ui-gate";
const compareDir = process.env.LIFEPILOT_UI_GATE_BASELINE ?? "tests/browser/eval/ui-baseline/captures";
const zone = "Asia/Tokyo";
const SCENARIO = "SC-DAY-ALL-AREAS", SEED = 229;

/** The screens of the gate (ids of tests/browser/eval/manifest.ts) and the widths every one is captured at. */
export const GATE_ROUTES = ["home", "record-new", "purchase-new", "records", "review-queue", "calendar", "food", "day-close", "inventory", "settings"];
export const GATE_WIDTHS = [{ width: 360, height: 800 }, { width: 1440, height: 900 }];
export const GATE_STATES = ["empty", "normal"] as const;
/**
 * Regions left out of the visual comparison (masked in the screenshot; axe and the layout checks still see them), each
 * with its reason. None today: the calendar's deadline list, once masked because equal times swapped between runs, is
 * ordered by time then id since #231 (GET /api/lp2/deadlines).
 */
export const GATE_MASKS: Record<string, { selector: string; reason: string }[]> = {};
const routes = GATE_ROUTES.map(id => { const route = ROUTES.find(item => item.id === id); if (!route) throw new Error(`gate route ${id} is not in the manifest`); return route; });

type Fixture = { id: string; status: string; window: { from: string } | null };
type Scenarios = { generate: (options: { seed: number; only: string[] }) => { fixtures: Fixture[] } };
type Http = { login: (password: string) => Promise<void>; get: (path: string) => Promise<{ status: number; json: unknown; text: string }>; post: (path: string, body: object) => Promise<{ status: number; json: unknown; text: string }> };
type Seeder = {
  session: (origin: string) => Http;
  seedScenarios: (http: unknown, fixtures: Fixture[]) => Promise<{ ok: boolean; scenarios: { id: string; status: string; errors: string[] }[] }>;
};
// The scenario modules are plain ESM (no type declarations): imported by URL, typed here.
const load = async <T,>(file: string) => (await import(pathToFileURL(join(process.cwd(), file)).href)) as T;

let day = "";
let fixtures: Fixture[] = [];
let storage: Awaited<ReturnType<Awaited<ReturnType<typeof request.newContext>>["storageState"]>> | null = null;

async function attach(name: string, value: object) { await test.info().attach(name, { body: JSON.stringify(value), contentType: "application/json" }); }

/** One capture: fixed clock, navigate, wait, measure, axe, screenshot compared with the committed baseline. */
async function capture(browser: Browser, route: Route, state: (typeof GATE_STATES)[number], viewport: { width: number; height: number }) {
  const context = await browser.newContext({ baseURL: origin, viewport, storageState: storage!, timezoneId: zone, locale: "ja-JP", deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" });
  await context.clock.setFixedTime(new Date(`${day}T12:00:00+09:00`));
  await observePerformance(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(`pageerror: ${error.message.slice(0, 200)}`));
  page.on("console", message => { if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 200)}`); });
  try {
    const path = route.dated ? datedPath(route, day, day, zone) : route.path;
    const response = await page.goto(path);
    expect(response?.status() ?? 0, `${path} document`).toBeLessThan(400);
    await settled(page);
    const perf = await performance(page);
    const masks = GATE_MASKS[route.id] ?? [];
    const shot = await screenshot(page, `${route.id}--${state}--${viewport.width}`, { runDir, compareDir, mask: masks.map(mask => page.locator(mask.selector)) });
    await attach(`capture:${route.id}:${state}:${viewport.width}`, {
      kind: "capture", route: route.id, path, state, width: viewport.width, height: viewport.height, data_kind: "synthetic", scenario: state === "normal" ? SCENARIO : null, status: "captured",
      layout: await layout(page), axe: await accessibility(page), density: await density(page).catch(error => ({ error: String(error).slice(0, 120) })),
      performance: perf, cross_check: null, screenshot: { ...shot, masked: masks }, errors: errors.slice(0, 10),
    });
  } finally { await context.close(); }
}

async function captureAll(browser: Browser, state: (typeof GATE_STATES)[number]) {
  const failed: string[] = [];
  for (const route of routes) for (const viewport of GATE_WIDTHS) {
    try { await capture(browser, route, state, viewport); }
    catch (error) {
      const reason = String((error as Error)?.message ?? error).split("\n")[0].slice(0, 300);
      failed.push(`${route.id}/${viewport.width}: ${reason}`);
      // A capture that fails stays in the report as failed (unevaluated): the gate never counts it as a pass.
      await attach(`capture:${route.id}:${state}:${viewport.width}`, { kind: "capture", route: route.id, state, width: viewport.width, status: "failed", reason });
    }
  }
  expect(failed, "captures that could not be shown").toEqual([]);
}

/**
 * The gate's own data beside the scenario: an elapsed plan the evening before (an unclosed day), one waiting item of each
 * kind (clear, needing input, in conflict) and saved settings. Fixed titles, no value from the real clock on any screen.
 */
async function seedScreens(http: Http) {
  const get = async <T,>(path: string): Promise<T> => { const answer = await http.get(path); expect(answer.status, `${path}: ${answer.text.slice(0, 300)}`).toBe(200); return answer.json as T; };
  const command = async <T,>(kind: string, payload: object): Promise<T> => {
    const answer = await http.post("/api/lp2/commands", { kind, payload: { operation_key: crypto.randomUUID(), ...payload } });
    expect(answer.status, `${kind}: ${answer.text.slice(0, 300)}`).toBe(200); return answer.json as T;
  };
  const before = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  await command("schedule.create", { title: "夜のストレッチ", time: { kind: "interval", start: `${before}T21:00:00+09:00`, end: `${before}T21:20:00+09:00`, timezone: zone }, domains: ["exercise"] });
  const connection = await command<{ id: string }>("ingestion.connection.save", { expected_revisions: [], name: "家計メモ", method: "manual", authorized: true, auto_apply: false, external_send: false });
  const receive = (raw_text: string, candidate: object | null) => command("ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: null, source_revision: null, raw_text, observed_on: day, candidate });
  await receive("パン 300円 1個", { kind: "purchase", content: { title: "パン", purchased_on: day, lines: [{ name: "パン", unit: "個", product_kind: "material", quantity: 1, amount: 300, domains: ["food"], stock_effect: "none" }] } });
  await receive("駅前で何か買った", null);
  await receive("クリーニング 1200円を支払い", { kind: "payment", amount: 1200, paid_on: null, transaction_id: null, account_id: null });
  const settings = await get<{ revision: number; config: { recording_depth: Record<string, string> } }>("/api/lp2/settings");
  await command("settings.save", { expected_revision: settings.revision, config: { ...settings.config, recording_depth: { ...settings.config.recording_depth, wardrobe: "auto_only", learning: "diff_only" } } });
  // The states the captures are for: without them a "normal" image would show its empty screen again.
  const dayClose = await get<{ today: string; estimated: { rows: unknown[] }; unclosed: { days: { date: string; count: number }[] } }>(`/api/lp2/day-close?date=${day}&tz=${encodeURIComponent(zone)}`);
  expect(dayClose.today, "the gate server's clock (scripts/ci/ui-gate-clock.mjs)").toBe(day);
  expect(dayClose.estimated.rows.length, "estimated rows on the day").toBeGreaterThan(0);
  expect(dayClose.unclosed.days, "the unclosed day before").toEqual([{ date: before, count: 1 }]);
  expect((await get<{ total_count: number }>("/api/lp2/ingestion?state=needs_review&order=review&limit=30")).total_count, "waiting items").toBe(3);
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const { generate } = await load<Scenarios>("scripts/eval/scenarios/generate.mjs");
  fixtures = generate({ seed: SEED, only: [SCENARIO] }).fixtures;
  const fixture = fixtures.find(item => item.id === SCENARIO);
  if (fixture?.status !== "ready" || !fixture.window?.from) throw new Error(`${SCENARIO} is not ready`);
  day = fixture.window.from;
  // One login for the browser contexts (the limiter admits 10 a minute; a 429 waits the window out, as apiLogin does).
  const api = await request.newContext({ baseURL: origin });
  let response = await api.post("/api/auth/login", { data: { password }, headers: { origin } });
  for (const deadline = Date.now() + 75_000; response.status() === 429 && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 5_000));
    response = await api.post("/api/auth/login", { data: { password }, headers: { origin } });
  }
  expect(response.status(), `login on ${origin}`).toBe(200);
  storage = await api.storageState();
  // The empty captures and the visual baseline need a database nothing was written to.
  const before = await api.get(`/api/lp2/timeline?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}&status=all&limit=1`);
  expect(before.status(), "timeline read").toBe(200);
  const body = await before.json() as { items?: unknown[] };
  expect(body.items ?? [], `the UI gate needs a fresh database (LIFEPILOT_LP2_UI_DATABASE_URL); ${day} already has records`).toHaveLength(0);
  await api.dispose();
});

test("ui gate: empty state of the main screens", async ({ browser }) => {
  test.setTimeout(600_000);
  await captureAll(browser, "empty");
});

test("ui gate: seed the synthetic day", async () => {
  test.setTimeout(300_000);
  const { session, seedScenarios } = await load<Seeder>("scripts/eval/scenarios/seed.mjs");
  const http = session(origin);
  await http.login(password);
  const seeded = await seedScenarios(http, fixtures);
  await attach("seed:ui-gate", { kind: "seed", scenario: SCENARIO, seed: SEED, ok: seeded.ok, scenarios: seeded.scenarios.map(({ id, status, errors }) => ({ id, status, errors: errors.slice(0, 3) })) });
  expect(seeded.ok, JSON.stringify(seeded.scenarios.map(item => [item.id, item.status, item.errors[0]]))).toBe(true);
  await seedScreens(http);
});

test("ui gate: normal state of the main screens", async ({ browser }) => {
  test.setTimeout(600_000);
  await captureAll(browser, "normal");
});
