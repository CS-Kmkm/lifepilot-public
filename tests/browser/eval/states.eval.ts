import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiLogin } from "../login";
import { screenshot, settled } from "./inspect";

// #240 A: offline and conflict states of the main save flows, observed on the seeded server (synthetic data only).
// What the person sees is recorded (error shown, input kept, retry / reload offered, outcome after retry); a missing
// message or lost input becomes an issue in ui-report.json. The tests fail only when the harness cannot drive the flow
// (screen not shown, the save never sent, the API change refused).

const origin = () => new URL(test.info().project.use.baseURL!).origin;
const widths = [{ width: 390, height: 800 }, { width: 1440, height: 900 }];

async function report(name: string, value: object) { await test.info().attach(name, { body: JSON.stringify(value), contentType: "application/json" }); }

/** Shown [role=alert] texts in the document (Next's route announcer lives in a shadow root and is not reached). */
const alertTexts = (page: Page) => page.evaluate(() => [...document.querySelectorAll("[role=alert]")].filter(element => { const box = element.getBoundingClientRect(); return box.width > 1 && box.height > 1 && (element.textContent ?? "").trim() !== ""; })
  .map(element => ((element as HTMLElement).innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 200)));
const waitForAlert = (page: Page, pattern: RegExp | null = null, timeout = 15_000) => page.waitForFunction(source => [...document.querySelectorAll("[role=alert]")].some(element => {
  const box = element.getBoundingClientRect(), text = (element.textContent ?? "").trim();
  return box.width > 1 && box.height > 1 && text !== "" && (source === null || new RegExp(source).test(text));
}), pattern?.source ?? null, { timeout }).then(() => true, () => false);

/**
 * Waits for an alert that was not there before: more shown alerts than `before`, or a text not among them. A form that
 * already shows an alert (validation, an earlier notice) is not taken for the error of this action.
 */
const waitForNewAlert = (page: Page, before: string[], timeout = 15_000) => page.waitForFunction(previous => {
  const texts = [...document.querySelectorAll("[role=alert]")].filter(element => { const box = element.getBoundingClientRect(); return box.width > 1 && box.height > 1 && (element.textContent ?? "").trim() !== ""; })
    .map(element => ((element as HTMLElement).innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 200));
  return texts.length > previous.length || texts.some(text => !previous.includes(text));
}, before, { timeout }).then(() => true, () => false);

/** Command POSTs seen by the page: answered (status) or failed in the network (error text). */
function commandLog(page: Page) {
  const log: { status: number | null; failure: string | null }[] = [];
  const isCommand = (request: import("@playwright/test").Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands";
  page.on("requestfailed", request => { if (isCommand(request)) log.push({ status: null, failure: request.failure()?.errorText ?? "failed" }); });
  page.on("requestfinished", async request => { if (isCommand(request)) log.push({ status: (await request.response())?.status() ?? null, failure: null }); });
  return log;
}

type Form = { id: "record-new" | "purchase-new"; path: string; fill(page: Page, tag: string): Promise<{ field: Locator; value: string }>; save: string };
const FORMS: Form[] = [
  { id: "record-new", path: "/records/new", save: "記録を保存", async fill(page, tag) {
    const field = page.getByLabel("内容", { exact: true }), value = `通信断-${tag}`;
    await field.fill(value);
    await page.getByLabel("長さ（分）", { exact: true }).fill("30");
    return { field, value };
  } },
  { id: "purchase-new", path: "/records/purchase/new", save: "購入を保存", async fill(page, tag) {
    const field = page.getByLabel("購入の名前（店名など）", { exact: true }), value = `通信断の購入-${tag}`;
    await field.fill(value);
    const line = page.getByRole("group", { name: "明細1", exact: true });
    await line.getByLabel("品名", { exact: true }).fill(`評価用の品-${tag}`);
    await line.getByRole("textbox", { name: /^数量/ }).fill("1");
    await line.getByLabel("金額（円）", { exact: true }).fill("120");
    return { field, value };
  } },
];

/**
 * Offline: the form is filled online, the browser context goes offline (page.context().setOffline), the save button is
 * pressed, and the screen is observed: an alert with text within 15 s, the typed value still in the field, whether the
 * field is locked, and whether a retry is offered. Then the context goes back online and the offered retry is pressed:
 * whether the record is then saved (the saved notice) is recorded too.
 */
for (const size of widths) {
  test(`offline save on the main forms (${size.width}px)`, async ({ page, context }) => {
    await page.setViewportSize(size);
    await apiLogin(page, origin());
    for (const form of FORMS) {
      const tag = crypto.randomUUID().slice(0, 8);
      await page.goto(form.path);
      await settled(page);
      const { field, value } = await form.fill(page, tag);
      const log = commandLog(page);
      const alertsBefore = await alertTexts(page);
      await context.setOffline(true);
      let shot: Awaited<ReturnType<typeof screenshot>> | null = null, observed: Record<string, unknown> = {};
      try {
        await page.getByRole("button", { name: form.save, exact: true }).click();
        // Only an alert that appears after the press counts (P2: an alert already on the form is not this error).
        const errorShown = await waitForNewAlert(page, alertsBefore);
        expect(log.length, "the save was sent (and failed in the network)").toBeGreaterThan(0);
        const kept = await field.inputValue().catch(() => null);
        const retry = page.getByRole("button", { name: "同じ操作で再試行", exact: true });
        observed = { error_shown: errorShown, alerts_before: alertsBefore.length, alert_texts: (await alertTexts(page)).slice(0, 3), input_kept: kept === value, input_locked: await field.isDisabled().catch(() => null),
          retry_available: await retry.isVisible().catch(() => false), status_check_available: await page.getByRole("button", { name: "保存されたか確認する", exact: true }).isVisible().catch(() => false) };
        shot = await screenshot(page, `${form.id}--offline--${size.width}`);
      } finally { await context.setOffline(false); }
      let retried: boolean | null = null;
      if (observed.retry_available) {
        await page.getByRole("button", { name: "同じ操作で再試行", exact: true }).click();
        retried = await page.getByTestId("lp2-saved").first().waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
      }
      await report(`offline:${form.id}:${size.width}`, { kind: "offline", route: form.id, path: form.path, state: "offline", width: size.width, data_kind: "synthetic", status: "captured",
        method: "context.setOffline(true) after filling online; save pressed; a new alert (more alerts or a new text than before the press) awaited for 15 s; back online, the offered retry pressed",
        ...observed, retry_saved: retried, commands: log, screenshot: shot });
    }
  });
}

type Fixture = { id: string; status: string; steps: { id?: string; kind?: string; payload?: Record<string, unknown> }[]; checks: { path: string }[] };
/** The SC-CONFLICT fixture of the run, or the reason the conflict state cannot be evaluated. */
function conflictFixture(): { fixture: Fixture } | { reason: string } {
  const dir = process.env.LIFEPILOT_EVAL_SCENARIOS_DIR;
  if (!dir) return { reason: "no scenarios dir (LIFEPILOT_EVAL_SCENARIOS_DIR)" };
  const file = join(dir, "fixtures", "SC-CONFLICT.json");
  if (!existsSync(file)) return { reason: `SC-CONFLICT fixture missing in ${dir}` };
  const fixture = JSON.parse(readFileSync(file, "utf8")) as Fixture;
  return fixture.status === "ready" ? { fixture } : { reason: `SC-CONFLICT not ready (status ${fixture.status})` };
}

/**
 * Conflict: the seeded SC-CONFLICT task (A03) is opened, its correction is filled in and confirmed up to the last
 * button; then the same task is corrected through the Command API in the same session with its current revision; then
 * the last button is pressed (when the screen still allows it). Recorded: whether the screen noticed the change before
 * saving, the Command answer (409 expected), whether the conflict is explained, whether the person's input is kept,
 * whether a reload is offered, and what the screen shows after that reload. noticed_before_save is sampled right after
 * the API answer, without waiting: it says whether the screen already showed the change at that moment.
 * Order: this file runs after capture.eval.ts and flows.eval.ts (see playwright.eval.config.ts), because it changes the
 * seeded SC-CONFLICT task that the undated captures show.
 */
for (const size of widths) {
  test(`conflict on a task correction (${size.width}px)`, async ({ page }) => {
    const found = conflictFixture();
    if ("reason" in found) {
      // Not a silent skip: the report lists the state as unevaluated with its reason.
      await report(`conflict:task:${size.width}`, { kind: "conflict", route: "detail-task", state: "conflict", width: size.width, status: "unevaluated", reason: found.reason });
      return;
    }
    const fixture = found.fixture;
    await page.setViewportSize(size);
    await apiLogin(page, origin());
    const list = await page.request.get(fixture.checks[0].path);
    expect(list.status()).toBe(200);
    const body = await list.json();
    const task = (body.items ?? body)[0] as { id: string } | undefined;
    expect(task, "the seeded SC-CONFLICT task").toBeTruthy();
    const fields = fixture.steps.find(step => step.id === "correct")!.payload!;
    const tag = crypto.randomUUID().slice(0, 8), mine = `画面からの訂正-${tag}`, theirs = `別の操作での訂正-${tag}`;
    await page.goto(`/records/task/${task!.id}`);
    await settled(page);
    await page.getByRole("button", { name: "訂正する", exact: true }).click();
    const title = page.getByLabel("タスク名", { exact: true });
    await title.fill(mine);
    await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
    const confirm = page.getByRole("button", { name: "この内容で訂正", exact: true });
    await expect(confirm).toBeVisible();
    // The other change: the same session, the Command endpoint, the current revision.
    const current = await (await page.request.get(`/api/lp2/tasks?id=${task!.id}`)).json() as { refs: unknown[] };
    const other = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind: "task.correct", payload: { operation_key: crypto.randomUUID(),
      task_id: task!.id, title: theirs, note: fields.note, intended_on: fields.intended_on, estimated_minutes: fields.estimated_minutes, deadline: fields.deadline, domains: fields.domains, expected_revisions: current.refs } } });
    expect(other.status(), await other.text()).toBe(200);
    const noticedBefore = (await alertTexts(page)).some(text => /ほかの操作/.test(text));
    const enabled = await confirm.isEnabled();
    let answer: number | null = null;
    if (enabled) {
      const response = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/lp2/commands", { timeout: 15_000 });
      await confirm.click();
      answer = (await response).status();
    }
    const shown = await waitForAlert(page, /ほかの操作/);
    const texts = await alertTexts(page);
    const shot = await screenshot(page, `task-conflict--conflict--${size.width}`);
    // The typed value in the (hidden) form field, and the value shown in the confirmation's comparison, apart.
    const fieldKept = (await title.inputValue().catch(() => null)) === mine;
    const previewKept = await page.locator("main").getByText(mine, { exact: true }).first().isVisible().catch(() => false);
    const reload = page.getByRole("button", { name: /最新の内容を読み込む|最新の内容と比べ直す/ }).first();
    const reloadAvailable = await reload.isVisible().catch(() => false);
    let afterReload: Record<string, unknown> | null = null;
    if (reloadAvailable) {
      const label = (await reload.innerText()).trim();
      await reload.click();
      // The title sits in a heading with its state badge, so the main text is searched, not an exact text node.
      const latest = await expect.poll(async () => (await page.locator("main").innerText()).includes(theirs), { timeout: 15_000 }).toBe(true).then(() => true, () => false);
      const after = await alertTexts(page);
      afterReload = { pressed: label, shows_latest: latest, input_kept: (await title.inputValue().catch(() => null)) === mine, alert_texts: after.slice(0, 3),
        // The refusal's own message (asking to reload) still on screen after the reload was done.
        stale_alert_after_reload: after.some(text => /最新の内容を読み込み、確認してから/.test(text)) };
    }
    await report(`conflict:task:${size.width}`, { kind: "conflict", route: "detail-task", path: `/records/task/${task!.id}`, state: "conflict", width: size.width, data_kind: "synthetic", scenario: "SC-CONFLICT", status: "captured",
      method: "correction filled and confirmed in the UI; the same task corrected through POST /api/lp2/commands (task.correct, current refs) in the same session; noticed_before_save sampled right after that answer; then the UI's last button pressed",
      noticed_before_save: noticedBefore, save_enabled: enabled, command_status: answer, conflict_shown: shown, explained: texts.some(text => /ほかの操作/.test(text)), alert_texts: texts.slice(0, 3),
      input_kept: fieldKept || previewKept, field_value_kept: fieldKept, shown_in_preview: previewKept, reload_available: reloadAvailable, after_reload: afterReload, screenshot: shot });
    expect(answer).toBe(409);
    expect(texts[0]).toMatch(/^ほかの操作/);
    expect(afterReload).toMatchObject({ shows_latest: true, input_kept: true, stale_alert_after_reload: false });
    await expect(confirm).toBeDisabled();
    await page.getByRole("button", { name: "最新の内容と比べ直す" }).click();
    await expect(title).toHaveValue(mine);
    await expect(confirm).toBeEnabled();
    const response = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/lp2/commands");
    await confirm.click();
    expect((await response).status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(mine);
  });
}
