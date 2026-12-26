import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { measure } from "../burden";
import { apiLogin } from "../login";
import { observePerformance } from "./inspect";

// #229 A04 flows: new baselines with their own ids (F-*), never the #210 scenes (S1-S6) or their counting. measure()
// from burden.ts counts as #210 does; the extras (typed characters, corrected prefilled fields, Command wait, failed
// Commands, INP proxy) are separate measures. Each flow makes its own fixture on a far-future day of the seeded server.
// Targets of the revision for a known plan or a re-record: 0-1 fields, 1 confirmation, 0 screen moves.

const zone = "Asia/Tokyo";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const widths = [{ width: 1440, height: 900 }, { width: 360, height: 800 }];
const TARGET = { max_fields: 1, confirmations: 1, page_transitions: 0 };

async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}

/** Input instrumentation besides measure(): characters inserted, prefilled fields that were changed, Command timing. */
async function extras(page: Page, action: () => Promise<void>) {
  await page.evaluate(() => {
    const scope = window as unknown as { __lp2Extras: { typed: number; corrected: Set<EventTarget>; pointers: Record<string, number> } };
    scope.__lp2Extras = { typed: 0, corrected: new Set(), pointers: {} };
    // Which pointer pressed the controls (mouse, or touch in the -TOUCH flows): evidence that taps were touch input.
    document.addEventListener("pointerdown", event => { const pointers = scope.__lp2Extras.pointers; pointers[event.pointerType] = (pointers[event.pointerType] ?? 0) + 1; }, true);
    const prefilled = new WeakMap<EventTarget, boolean>();
    document.addEventListener("focusin", event => { const target = event.target as HTMLInputElement; if (target && "value" in target && !prefilled.has(target)) prefilled.set(target, String(target.value ?? "") !== ""); }, true);
    document.addEventListener("input", event => {
      const input = event as InputEvent;
      if (typeof input.data === "string") scope.__lp2Extras.typed += [...input.data].length;
      if (input.target && prefilled.get(input.target)) scope.__lp2Extras.corrected.add(input.target);
    }, true);
    const perf = (window as unknown as { __lp2Perf?: { max_event_ms: number; events: number } }).__lp2Perf;
    if (perf) { perf.max_event_ms = 0; perf.events = 0; }
  });
  const commands: { kind: string; status: number; wait_ms: number }[] = [];
  const finished = async (request: import("@playwright/test").Request) => {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/lp2/commands") return;
    const response = await request.response();
    commands.push({ kind: request.postDataJSON()?.kind ?? "?", status: response?.status() ?? 0, wait_ms: Math.round(request.timing().responseEnd) });
  };
  page.on("requestfinished", finished);
  try { await action(); } finally { page.off("requestfinished", finished); }
  const inPage = await page.evaluate(() => {
    const scope = window as unknown as { __lp2Extras?: { typed: number; corrected: Set<EventTarget>; pointers: Record<string, number> }; __lp2Perf?: { max_event_ms: number; events: number } };
    return { typed: scope.__lp2Extras?.typed ?? null, corrected: scope.__lp2Extras?.corrected.size ?? null, pointers: scope.__lp2Extras?.pointers ?? null, inp: scope.__lp2Perf?.events ? Math.round(scope.__lp2Perf.max_event_ms) : null };
  }).catch(() => ({ typed: null, corrected: null, pointers: null, inp: null }));
  return {
    // A full page load in the flow resets the in-page counters; such values are reported as null, not as 0.
    typed_chars: inPage.typed, corrected_prefilled_fields: inPage.corrected, pointer_types: inPage.pointers,
    command_wait_ms: commands.reduce((sum, item) => sum + item.wait_ms, 0), failed_commands: commands.filter(item => item.status >= 400).length, commands,
    inp_proxy_ms: inPage.inp, inp_proxy_note: "longest Event Timing entry >= 16 ms during the flow; a lab proxy, not field INP",
  };
}

async function report(name: string, value: object) { await test.info().attach(name, { body: JSON.stringify(value), contentType: "application/json" }); }

const freeDay = (offset: number) => `2196-${String(1 + (offset % 12)).padStart(2, "0")}-${String(1 + Math.floor(Math.random() * 27)).padStart(2, "0")}`;

for (const [index, size] of widths.entries()) {
  test.describe(`flows at ${size.width}px`, () => {
    test.beforeEach(async ({ page, context }) => { await observePerformance(context); await page.setViewportSize(size); await apiLogin(page, origin()); });

    test(`F-PLAN-TO-ACTUAL a known plan recorded as planned, from Home (${size.width}px)`, async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8), day = freeDay(index), title = `F1-${tag}`;
      await command(page, "schedule.create", { title, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["household"] });
      await page.goto(`/home?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`);
      // #230 B02: the plan's row in Home's 「この日にやること」 records it as planned in place.
      const start = page.getByTestId("home-today").getByRole("listitem").filter({ hasText: title }).getByRole("button", { name: "予定どおり", exact: true });
      await expect(start).toBeVisible();
      let counts!: Awaited<ReturnType<typeof measure>>;
      const more = await extras(page, async () => {
        counts = await measure(page, `F-PLAN-TO-ACTUAL-${size.width}-counts.json`, ["activity.record_from_schedule"], async () => {
          await start.click();
          await expect(page.getByText("予定どおりの実績を記録しました。", { exact: false })).toBeVisible();
        });
      });
      await report(`flow:F-PLAN-TO-ACTUAL:${size.width}`, { kind: "flow", flow: "F-PLAN-TO-ACTUAL", width: size.width, data_kind: "synthetic", counts: { ...counts, activations: counts.activations.length, activation_texts: counts.activations }, extras: more,
        target: TARGET, target_met: { fields: counts.input_fields + counts.choice_fields <= TARGET.max_fields, confirmations: counts.confirmations === TARGET.confirmations, page_transitions: counts.page_transitions === TARGET.page_transitions } });
    });

    test(`F-NEW-ACTIVITY a duration-only activity from the record form (${size.width}px)`, async ({ page }) => {
      const title = `F2-${crypto.randomUUID().slice(0, 8)}`;
      await page.goto("/records/new");
      await expect(page.getByLabel("内容", { exact: true })).toBeVisible();
      let counts!: Awaited<ReturnType<typeof measure>>;
      const more = await extras(page, async () => {
        counts = await measure(page, `F-NEW-ACTIVITY-${size.width}-counts.json`, ["activity.create"], async () => {
          await page.getByLabel("内容", { exact: true }).fill(title);
          await page.getByLabel("長さ（分）", { exact: true }).fill("30");
          await page.getByRole("button", { name: "記録を保存", exact: true }).click();
          await expect(page.getByTestId("lp2-saved").getByRole("link", { name: `「${title}」を開く`, exact: true })).toBeVisible();
        });
      });
      await report(`flow:F-NEW-ACTIVITY:${size.width}`, { kind: "flow", flow: "F-NEW-ACTIVITY", width: size.width, data_kind: "synthetic", counts: { ...counts, activations: counts.activations.length, activation_texts: counts.activations }, extras: more, target: null, target_met: null });
    });
  });
}

/**
 * #231 B11-3: operation response by data volume. F-PLAN-TO-ACTUAL on the dense day of the seeded server (SC-DENSE-DAY,
 * 120 records in one day): the same flow as above, with its plan added to that day, reported as data_volume "many" so
 * scripts/eval/perf.mjs pools it apart from the empty-day flows ("normal"). Without the scenario it is reported as
 * unevaluated with the reason (counted by perf.mjs, never a pass), not skipped.
 */
function denseDay(): string | null {
  const dir = process.env.LIFEPILOT_EVAL_SCENARIOS_DIR;
  const file = dir ? join(dir, "fixtures", "SC-DENSE-DAY.json") : null;
  if (!file || !existsSync(file)) return null;
  const fixture = JSON.parse(readFileSync(file, "utf8")) as { status: string; window: { from: string } | null };
  return fixture.status === "ready" ? fixture.window?.from ?? null : null;
}

for (const size of widths) {
  test(`F-PLAN-TO-ACTUAL on the dense day (120 records, ${size.width}px)`, async ({ page, context }) => {
    const day = denseDay();
    if (!day) { await report(`flow:F-PLAN-TO-ACTUAL:${size.width}:many`, { kind: "flow", flow: "F-PLAN-TO-ACTUAL", width: size.width, data_kind: "synthetic", data_volume: "many", data_variant: "120-per-day", status: "unevaluated", reason: "SC-DENSE-DAY not seeded (LIFEPILOT_EVAL_SCENARIOS_DIR)" }); return; }
    await observePerformance(context); await page.setViewportSize(size); await apiLogin(page, origin());
    const title = `F1D-${crypto.randomUUID().slice(0, 8)}`;
    await command(page, "schedule.create", { title, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["household"] });
    await page.goto(`/home?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`);
    const start = page.getByTestId("home-today").getByRole("listitem").filter({ hasText: title }).getByRole("button", { name: "予定どおり", exact: true });
    await expect(start).toBeVisible();
    let counts!: Awaited<ReturnType<typeof measure>>;
    const more = await extras(page, async () => {
      counts = await measure(page, `F-PLAN-TO-ACTUAL-many-${size.width}-counts.json`, ["activity.record_from_schedule"], async () => {
        await start.click();
        await expect(page.getByText("予定どおりの実績を記録しました。", { exact: false })).toBeVisible();
      });
    });
    await report(`flow:F-PLAN-TO-ACTUAL:${size.width}:many`, { kind: "flow", flow: "F-PLAN-TO-ACTUAL", width: size.width, data_kind: "synthetic", data_volume: "many", data_variant: "120-per-day", counts: { ...counts, activations: counts.activations.length, activation_texts: counts.activations }, extras: more,
      target: TARGET, target_met: { fields: counts.input_fields + counts.choice_fields <= TARGET.max_fields, confirmations: counts.confirmations === TARGET.confirmations, page_transitions: counts.page_transitions === TARGET.page_transitions } });
  });
}

/**
 * Touch (#240): F-NEW-ACTIVITY and F-PLAN-TO-ACTUAL at 390 in a touch context (hasTouch, isMobile), every press a tap
 * (locator.tap: a touch press, then the click the browser derives from it) and every field tapped before it is typed
 * into. Separate flow ids (-TOUCH), separate baselines; never the #210 scenes. Whether the flow completes is recorded:
 * a flow that cannot be completed by touch is an issue in the report, not a failure of the suite.
 */
test.describe("touch flows at 390px", () => {
  const touch = { width: 390, height: 800 };
  test.use({ viewport: touch, hasTouch: true, isMobile: true });
  test.beforeEach(async ({ page, context }) => { await observePerformance(context); await apiLogin(page, origin()); });

  /** Runs a touch flow and reports it whether or not it completes. */
  async function touchFlow(page: Page, flow: string, kinds: string[], target: typeof TARGET | null, action: () => Promise<void>) {
    let counts: Awaited<ReturnType<typeof measure>> | null = null, failure: string | null = null;
    const more = await extras(page, async () => {
      try { counts = await measure(page, `${flow}-${touch.width}-counts.json`, kinds, action); }
      catch (error) { failure = String((error as Error)?.message ?? error).split("\n")[0].slice(0, 300); }
    });
    const done = counts as Awaited<ReturnType<typeof measure>> | null;
    await report(`flow:${flow}:${touch.width}`, { kind: "flow", flow, width: touch.width, input: "touch", data_kind: "synthetic", completed: failure === null, failure,
      counts: done ? { ...done, activations: done.activations.length, activation_texts: done.activations } : null, extras: more, target,
      target_met: done && target ? { fields: done.input_fields + done.choice_fields <= target.max_fields, confirmations: done.confirmations === target.confirmations, page_transitions: done.page_transitions === target.page_transitions } : null });
  }

  test("F-PLAN-TO-ACTUAL-TOUCH a known plan recorded as planned, by taps (390px)", async ({ page }) => {
    const tag = crypto.randomUUID().slice(0, 8), day = freeDay(2), title = `F1T-${tag}`;
    await command(page, "schedule.create", { title, time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["household"] });
    await page.goto(`/home?from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`);
    const start = page.getByTestId("home-today").getByRole("listitem").filter({ hasText: title }).getByRole("button", { name: "予定どおり", exact: true });
    await expect(start).toBeVisible();
    await touchFlow(page, "F-PLAN-TO-ACTUAL-TOUCH", ["activity.record_from_schedule"], TARGET, async () => {
      await start.tap();
      await expect(page.getByText("予定どおりの実績を記録しました。", { exact: false })).toBeVisible();
    });
  });

  test("F-NEW-ACTIVITY-TOUCH a duration-only activity from the record form, by taps (390px)", async ({ page }) => {
    const title = `F2T-${crypto.randomUUID().slice(0, 8)}`;
    await page.goto("/records/new");
    await expect(page.getByLabel("内容", { exact: true })).toBeVisible();
    await touchFlow(page, "F-NEW-ACTIVITY-TOUCH", ["activity.create"], null, async () => {
      const name = page.getByLabel("内容", { exact: true }), minutes = page.getByLabel("長さ（分）", { exact: true });
      await name.tap(); await name.fill(title);
      await minutes.tap(); await minutes.fill("30");
      await page.getByRole("button", { name: "記録を保存", exact: true }).tap();
      await expect(page.getByTestId("lp2-saved").getByRole("link", { name: `「${title}」を開く`, exact: true })).toBeVisible();
    });
  });
});

/**
 * Back / Reload / unsaved input, observed (not gated): after Back the previous screen shows again; after Reload the same
 * screen shows; reloading a form with typed text either asks first (beforeunload) or keeps or drops the text.
 */
test("navigation: back, reload and unsaved input", async ({ page }) => {
  await apiLogin(page, origin());
  await page.goto("/home");
  await expect(page.locator("main")).toBeVisible();
  await page.goto("/records");
  await expect(page.locator("main")).toBeVisible();
  await page.goBack();
  await expect(page.locator("main")).toBeVisible();
  const backUrl = new URL(page.url()).pathname;
  await page.reload();
  await expect(page.locator("main")).toBeVisible();
  const reloadUrl = new URL(page.url()).pathname;
  await page.goto("/records/new");
  const field = page.getByLabel("内容", { exact: true });
  await field.fill("未保存の入力");
  let dialog: string | null = null;
  page.once("dialog", async prompt => { dialog = prompt.type(); await prompt.accept(); });
  await page.reload();
  await expect(page.getByLabel("内容", { exact: true })).toBeVisible();
  const kept = await page.getByLabel("内容", { exact: true }).inputValue();
  await report("navigation:back-reload-unsaved", { kind: "navigation", back: { expected: "/home", actual: backUrl, ok: backUrl === "/home" }, reload: { expected: "/home", actual: reloadUrl, ok: reloadUrl === "/home" },
    unsaved_reload: { dialog, text_kept: kept === "未保存の入力", note: "observed behaviour; whether a warning is wanted is a design decision (A04 records it)" } });
});
