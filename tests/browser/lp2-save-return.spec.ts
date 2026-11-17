import { expect, test, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import { apiLogin } from "./login";

// #211: the Activity, plan and purchase forms. 保存 goes back to the screen the form was opened from, which says it
// was saved (one notice in the shell, role=status) with a link to the record and lists the record; without a return
// screen the form stays, emptied. 保存して続けて記録 always stays. The time fields have no mode choice: the kind follows
// what is filled. Real Commands against a fresh synthetic LP2 database; far-future days with a run tag.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2120, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const view = (day: string) => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`;
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin(), password);
  session = await page.context().cookies();
}
async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
type Time = { kind: string; start?: string; end?: string; local_date?: string; duration_minutes?: number; timezone?: string };
const activity = async (page: Page, id: string) => (await api<{ activity: { title: string; time: Time; domains: string[] } }>(page, `/api/lp2/activities?id=${id}`)).activity;
const timelineTitled = async (page: Page, day: string, title: string) => (await api<{ items: { id: string; title: string | null }[] }>(page, `/api/lp2/timeline?${view(day)}&limit=100`)).items.filter(item => item.title === title);
const isCommand = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands";
const notice = (page: Page) => page.getByTestId("lp2-saved");
const savedLink = (page: Page, title: string) => notice(page).getByRole("link", { name: `「${title}」を開く`, exact: true });
/** The id the saved notice links to, after checking it links that record type. */
async function savedId(page: Page, title: string, type: "activity" | "schedule" | "purchase") {
  const link = savedLink(page, title);
  await expect(link).toHaveAttribute("href", new RegExp(`^/records/${type}/[0-9a-f-]{36}\\?`));
  return new URL((await link.getAttribute("href"))!, page.url()).pathname.split("/").at(-1)!;
}
async function press(page: Page, target: Locator, key: "Enter" | "Space") {
  await target.focus();
  await page.keyboard.press(key);
}
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}
const at = (day: string, time: string) => `${day}T${time}:00+09:00`;
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

for (const [offset, size] of [{ width: 1440, height: 900 }, { width: 360, height: 800 }].entries()) {
  const width = size.width;
  const day = (n: number) => dayAt(offset * 20 + n);
  test.describe(`at ${width}px`, () => {
    // Times are typed as 24-hour digits.
    test.use({ locale: "ja-JP" });
    test.beforeEach(async ({ page }) => { await page.setViewportSize(size); await useSession(page); });

    test(`保存 returns to the screen the form came from, which says it was saved and lists the record; the next move removes the notice (${width}px)`, async ({ page }) => {
      const d = day(1), title = `戻る ${tag} ${width}`;
      await page.goto(`/records?${view(d)}`);
      await expect(page.getByRole("heading", { name: "記録", level: 1, exact: true })).toBeVisible();
      await page.getByRole("main").getByRole("link", { name: "活動を記録", exact: true }).click();
      await expect(page).toHaveURL(/\/records\/new\?/);
      // The side panel is gone: no "この入力について".
      await expect(page.getByRole("complementary", { name: "この入力について" })).toHaveCount(0);
      await page.getByLabel("内容", { exact: true }).fill(title);
      await page.getByLabel("日付", { exact: true }).fill(d);
      // A start and a length: the end is computed and shown.
      await page.getByLabel("開始時刻（任意）", { exact: true }).fill("09:00");
      await page.getByLabel("長さ（分）", { exact: true }).fill("45");
      await expect(page.getByTestId("activity-time-derived")).toHaveText("終了は09:45になります（開始＋45分）。");
      await noOverflow(page);
      await page.getByRole("button", { name: "記録を保存", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/records\\?from=${d}&to=${d}&`));
      await expect(page.getByRole("status").filter({ hasText: "保存しました。" })).toBeVisible();
      const id = await savedId(page, title, "activity");
      // The screen read its list again on arrival: the record is listed.
      await expect(page.getByTestId("records-timeline").getByRole("link", { name: title, exact: true })).toBeVisible();
      await noOverflow(page);
      expect((await activity(page, id)).time).toEqual({ kind: "interval", start: at(d, "09:00"), end: at(d, "09:45"), timezone: zone, minutes: 45 });
      // The next move (to the record from the list) removes the notice.
      await page.getByTestId("records-timeline").getByRole("link", { name: title, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/records/activity/${id}\\?`));
      await expect(page.getByRole("heading", { name: new RegExp(title), level: 1 })).toBeVisible();
      await expect(notice(page)).toHaveCount(0);
    });

    test(`保存して続けて記録 stays on the emptied form; an end and a length, an end before the start, and an unknown time (${width}px)`, async ({ page }) => {
      const d = day(2), titles = [1, 2, 3].map(n => `続けて${n} ${tag} ${width}`);
      await page.goto(`/records/new?${view(d)}&return=${encodeURIComponent(`/records?${view(d)}`)}`);
      const form = page.url();
      const title = page.getByLabel("内容", { exact: true });
      const next = page.getByRole("button", { name: "保存して続けて記録", exact: true });
      // 1. An end and a length: the start is computed and shown.
      await title.fill(titles[0]);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByLabel("終了時刻（任意）", { exact: true }).fill("10:00");
      await page.getByLabel("長さ（分）", { exact: true }).fill("30");
      await expect(page.getByTestId("activity-time-derived")).toHaveText("開始は09:30になります（終了−30分）。");
      await page.getByRole("checkbox", { name: "運動", exact: true }).check();
      await next.click();
      const first = await savedId(page, titles[0], "activity");
      await expect(page).toHaveURL(form);
      await expect(title).toHaveValue("");
      await expect(title).toBeFocused();
      await expect(page.getByLabel("終了時刻（任意）", { exact: true })).toHaveValue("");
      await expect(page.getByRole("checkbox", { name: "運動", exact: true })).not.toBeChecked();
      // 2. An end before the start is on the next day, said under the fields; the end date is not asked for.
      await title.fill(titles[1]);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByLabel("開始時刻（任意）", { exact: true }).fill("23:00");
      await page.getByLabel("終了時刻（任意）", { exact: true }).fill("01:00");
      await expect(page.getByTestId("activity-time-derived")).toContainText("（翌日）として記録します");
      await expect(page.getByLabel("長さ（分）", { exact: true })).toHaveValue("120");
      await expect(page.getByLabel("終了日", { exact: true })).toBeHidden();
      await next.click();
      const second = await savedId(page, titles[1], "activity");
      await expect(page).toHaveURL(form);
      await expect(title).toHaveValue("");
      // 3. Nothing about the time: refused until 時間は分からない is checked; 保存 then goes back.
      await title.fill(titles[2]);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByRole("button", { name: "記録を保存", exact: true }).click();
      await expect(page.getByText("長さか時刻を入力するか、「時間は分からない」を選んでください。")).toBeVisible();
      await expect(page).toHaveURL(form);
      await page.getByRole("checkbox", { name: "時間は分からない", exact: true }).check();
      await expect(page.getByLabel("開始時刻（任意）", { exact: true })).toBeDisabled();
      await page.getByRole("button", { name: "記録を保存", exact: true }).click();
      const third = await savedId(page, titles[2], "activity");
      await expect(page).toHaveURL(new RegExp(`/records\\?`));
      for (const name of titles) await expect(page.getByTestId("records-timeline").getByRole("link", { name, exact: true })).toBeVisible();
      expect(await activity(page, first)).toMatchObject({ title: titles[0], domains: ["exercise"], time: { kind: "interval", start: at(d, "09:30"), end: at(d, "10:00"), timezone: zone } });
      expect(await activity(page, second)).toMatchObject({ title: titles[1], domains: [], time: { kind: "interval", start: at(d, "23:00"), end: at(nextDay(d), "01:00"), timezone: zone } });
      expect(await activity(page, third)).toMatchObject({ title: titles[2], time: { kind: "unknown", local_date: d } });
      for (const name of titles) expect(await timelineTitled(page, d, name)).toHaveLength(1);
    });

    test(`今から and 今まで take the time now in the form's zone (${width}px)`, async ({ page }) => {
      const d = day(3), titles = [`今から ${tag} ${width}`, `今まで ${tag} ${width}`];
      // The browser's clock reads 09:15 on the far-future day; the form's date defaults to it.
      await page.clock.setFixedTime(new Date(at(d, "09:15")));
      await page.goto(`/records/new?${view(d)}`);
      await page.getByLabel("内容", { exact: true }).fill(titles[0]);
      await page.getByRole("button", { name: "今から", exact: true }).click();
      await expect(page.getByLabel("開始時刻（任意）", { exact: true })).toHaveValue("09:15");
      await expect(page.getByLabel("日付", { exact: true })).toHaveValue(d);
      await page.getByLabel("長さ（分）", { exact: true }).fill("30");
      await expect(page.getByTestId("activity-time-derived")).toHaveText("終了は09:45になります（開始＋30分）。");
      await page.getByRole("button", { name: "記録を保存", exact: true }).click();
      const first = await savedId(page, titles[0], "activity");
      await page.getByLabel("内容", { exact: true }).fill(titles[1]);
      await page.getByLabel("開始時刻（任意）", { exact: true }).fill("08:00");
      await page.getByRole("button", { name: "今まで", exact: true }).click();
      await expect(page.getByLabel("終了時刻（任意）", { exact: true })).toHaveValue("09:15");
      await expect(page.getByLabel("長さ（分）", { exact: true })).toHaveValue("75");
      await page.getByRole("button", { name: "記録を保存", exact: true }).click();
      const second = await savedId(page, titles[1], "activity");
      expect((await activity(page, first)).time).toMatchObject({ kind: "interval", start: at(d, "09:15"), end: at(d, "09:45") });
      expect((await activity(page, second)).time).toMatchObject({ kind: "interval", start: at(d, "08:00"), end: at(d, "09:15") });
    });

    for (const kind of ["activity", "purchase"] as const) {
      test(`a double press of 同じ操作で再試行 sends one resend, and its success never empties the next record's input (${kind}, ${width}px)`, async ({ page }) => {
        const d = day(8 + (kind === "purchase" ? 1 : 0)), title = `再試行は一度 ${kind} ${tag} ${width}`, typed = `次の入力 ${kind} ${tag}`;
        const bodies: string[] = [];
        page.on("request", request => { if (isCommand(request)) bodies.push(request.postData() ?? ""); });
        // The first send commits and its answer is lost; every resend reaches the server and its answer is held until released.
        const held: (() => void)[] = [];
        let first = true;
        await page.route("**/api/lp2/commands", async route => {
          const response = await route.fetch();
          if (first) { first = false; return route.abort("connectionreset"); }
          await new Promise<void>(resolve => held.push(resolve));
          await route.fulfill({ response }).catch(() => undefined);
        });
        const titleField = page.getByLabel(kind === "purchase" ? "購入の名前（店名など）" : "内容", { exact: true });
        if (kind === "purchase") {
          await page.goto(`/records/purchase/new?${view(d)}`);
          await expect(page.getByTestId("catalog-note")).toBeVisible();
          await titleField.fill(title);
          await page.getByLabel("日付", { exact: true }).fill(d);
          const line = page.getByTestId("purchase-line").first();
          await line.getByLabel("品名", { exact: true }).fill(`品 ${title}`);
          await line.getByRole("textbox", { name: /^数量/ }).fill("1");
          await line.getByLabel("単位", { exact: true }).fill("個");
          await line.getByLabel("金額（円）", { exact: true }).fill("100");
        } else {
          await page.goto(`/records/new?${view(d)}`);
          await titleField.fill(title);
          await page.getByLabel("日付", { exact: true }).fill(d);
          await page.getByLabel("長さ（分）", { exact: true }).fill("10");
        }
        await page.getByRole("button", { name: "保存して続けて記録", exact: true }).click();
        const retry = page.getByRole("button", { name: "同じ操作で再試行" });
        await expect(retry).toBeVisible();
        // Two presses before the page renders the first: one resend of the same operation.
        await retry.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
        await expect.poll(() => held.length).toBeGreaterThan(0);
        held.shift()!();
        await savedId(page, title, kind);
        await expect(titleField).toHaveValue("");
        // The person starts the next record; any later answer for the settled operation changes nothing.
        await titleField.fill(typed);
        while (held.length) held.shift()!();
        await page.evaluate(() => fetch("/api/auth/status", { cache: "no-store" }).then(response => response.json()));
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(titleField).toHaveValue(typed);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toBe(bodies[0]);
      });
    }

    test(`a double press saves once, and 保存して続けて記録 after an unknown result keeps that operation's key (${width}px)`, async ({ page }) => {
      const d = day(4), once = `一度だけ ${tag} ${width}`, held = `結果不明 ${tag} ${width}`, after = `次の記録 ${tag} ${width}`;
      const bodies: string[] = [];
      page.on("request", request => { if (isCommand(request)) bodies.push(request.postData() ?? ""); });
      await page.goto(`/records/new?${view(d)}`);
      await page.getByLabel("内容", { exact: true }).fill(once);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByLabel("長さ（分）", { exact: true }).fill("10");
      // Two presses before the page can render the first: one Command.
      await page.getByRole("button", { name: "記録を保存", exact: true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
      await savedId(page, once, "activity");
      expect(bodies).toHaveLength(1);
      expect(await timelineTitled(page, d, once)).toHaveLength(1);

      // The Command commits; only its answer is lost. The form stays locked with that operation until it is settled.
      await page.route("**/api/lp2/commands", async route => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
      await page.getByLabel("内容", { exact: true }).fill(held);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByLabel("長さ（分）", { exact: true }).fill("20");
      await page.getByRole("button", { name: "保存して続けて記録", exact: true }).click();
      const retry = page.getByRole("button", { name: "同じ操作で再試行" });
      await expect(retry).toBeVisible();
      await expect(page.getByRole("button", { name: "保存して続けて記録", exact: true })).toBeDisabled();
      await expect(page.getByLabel("内容", { exact: true })).toBeDisabled();
      await expect(page.getByLabel("内容", { exact: true })).toHaveValue(held);
      await retry.click();
      await savedId(page, held, "activity");
      expect(bodies).toHaveLength(3);
      expect(bodies[2]).toBe(bodies[1]);
      // Settled: the emptied form starts the next record as a new operation.
      await expect(page.getByLabel("内容", { exact: true })).toHaveValue("");
      await page.getByLabel("内容", { exact: true }).fill(after);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByLabel("長さ（分）", { exact: true }).fill("20");
      await page.getByRole("button", { name: "保存して続けて記録", exact: true }).click();
      await savedId(page, after, "activity");
      expect(bodies).toHaveLength(4);
      const key = (body: string) => (JSON.parse(body) as { payload: { operation_key: string } }).payload.operation_key;
      expect(new Set(bodies.map(key)).size).toBe(3);
      for (const name of [held, after]) expect(await timelineTitled(page, d, name)).toHaveLength(1);
    });

    test(`keyboard only: 保存して続けて記録, 日をまたぐ, then 保存 back to the list and the notice's link (${width}px)`, async ({ page }) => {
      const d = day(5), titles = [`キー1 ${tag} ${width}`, `キー2 ${tag} ${width}`];
      // The browser's clock is on the far-future day, so the form's date defaults to it and is never typed.
      await page.clock.setFixedTime(new Date(at(d, "12:00")));
      await page.goto(`/records?${view(d)}`);
      await press(page, page.getByRole("main").getByRole("link", { name: "活動を記録", exact: true }), "Enter");
      await expect(page).toHaveURL(/\/records\/new\?/);
      const title = page.getByLabel("内容", { exact: true });
      await title.focus();
      await page.keyboard.type(titles[0]);
      await page.keyboard.press("Tab");
      await expect(page.getByLabel("日付", { exact: true })).toBeFocused();
      await expect(page.getByLabel("日付", { exact: true })).toHaveValue(d);
      // Through the date's own parts (year, month, day) to the length.
      const length = page.getByLabel("長さ（分）", { exact: true });
      for (let step = 0; step < 6 && !(await length.evaluate(element => element === document.activeElement)); step++) await page.keyboard.press("Tab");
      await expect(length).toBeFocused();
      await page.keyboard.type("20");
      // Tab on to 保存して続けて記録 and press it.
      const next = page.getByRole("button", { name: "保存して続けて記録", exact: true });
      for (let step = 0; step < 40 && !(await next.evaluate(element => element === document.activeElement)); step++) await page.keyboard.press("Tab");
      await expect(next).toBeFocused();
      await page.keyboard.press("Enter");
      await savedId(page, titles[0], "activity");
      await expect(title).toBeFocused();
      await expect(title).toHaveValue("");
      // The second record runs into the day after the next: 日をまたぐ opens the end date from the keyboard.
      await page.keyboard.type(titles[1]);
      await page.getByLabel("開始時刻（任意）", { exact: true }).focus();
      await page.keyboard.type("2200");
      await page.getByLabel("終了時刻（任意）", { exact: true }).focus();
      await page.keyboard.type("0600");
      await expect(page.getByLabel("終了時刻（任意）", { exact: true })).toHaveValue("06:00");
      await press(page, page.getByText("日をまたぐ", { exact: true }), "Enter");
      const endDate = page.getByLabel("終了日", { exact: true });
      await expect(endDate).toBeVisible();
      await expect(endDate).toHaveValue(nextDay(d));
      const later = nextDay(nextDay(d));
      await endDate.fill(later);
      await expect(page.getByLabel("長さ（分）", { exact: true })).toHaveValue(String(32 * 60));
      await noOverflow(page);
      await title.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/records\?/);
      const second = await savedId(page, titles[1], "activity");
      await press(page, savedLink(page, titles[1]), "Enter");
      await expect(page).toHaveURL(new RegExp(`/records/activity/${second}\\?`));
      await expect(notice(page)).toHaveCount(0);
      expect((await activity(page, second)).time).toMatchObject({ kind: "interval", start: at(d, "22:00"), end: at(later, "06:00") });
    });

    test(`a plan from the calendar goes back to it, saved and listed (${width}px)`, async ({ page }) => {
      const d = day(6), title = `予定 ${tag} ${width}`;
      await page.goto(`/manage/calendar?${view(d)}`);
      await page.getByRole("main").getByRole("link", { name: "予定を作る", exact: true }).click();
      await page.getByLabel("予定の内容", { exact: true }).fill(title);
      await page.getByLabel("日付", { exact: true }).fill(d);
      await page.getByLabel("開始時刻（任意）", { exact: true }).fill("10:00");
      await page.getByLabel("見積（分・任意）", { exact: true }).fill("30");
      await expect(page.getByTestId("plan-time-derived")).toHaveText("終了は10:30になります（開始＋30分）。");
      await page.getByRole("button", { name: "予定を保存", exact: true }).click();
      await expect(page).toHaveURL(/\/manage\/calendar\?/);
      const id = await savedId(page, title, "schedule");
      await expect(page.getByRole("main").getByRole("link", { name: title, exact: true }).first()).toBeVisible();
      const plan = await api<{ schedule: { time: Time } }>(page, `/api/lp2/schedules?id=${id}`);
      expect(plan.schedule.time).toMatchObject({ kind: "interval", start: at(d, "10:00"), end: at(d, "10:30") });
    });

    test(`purchases: 保存して続けて記録 stays, 購入を保存 goes back to the list with both listed (${width}px)`, async ({ page }) => {
      const d = day(7), titles = [`購入1 ${tag} ${width}`, `購入2 ${tag} ${width}`];
      await page.goto(`/records?${view(d)}`);
      await page.getByRole("main").getByRole("link", { name: "購入を記録", exact: true }).click();
      await expect(page).toHaveURL(/\/records\/purchase\/new\?/);
      const form = page.url();
      const fill = async (title: string, amount: string) => {
        await expect(page.getByTestId("catalog-note")).toBeVisible();
        await page.getByLabel("購入の名前（店名など）", { exact: true }).fill(title);
        await page.getByLabel("日付", { exact: true }).fill(d);
        const line = page.getByTestId("purchase-line").first();
        await line.getByLabel("品名", { exact: true }).fill(`品 ${title}`);
        await line.getByRole("textbox", { name: /^数量/ }).fill("1");
        await line.getByLabel("単位", { exact: true }).fill("個");
        await line.getByLabel("金額（円）", { exact: true }).fill(amount);
      };
      await fill(titles[0], "100");
      await page.getByRole("button", { name: "保存して続けて記録", exact: true }).click();
      await savedId(page, titles[0], "purchase");
      await expect(page).toHaveURL(form);
      await expect(page.getByLabel("購入の名前（店名など）", { exact: true })).toHaveValue("");
      await expect(page.getByLabel("購入の名前（店名など）", { exact: true })).toBeFocused();
      await fill(titles[1], "200");
      await noOverflow(page);
      await page.getByRole("button", { name: "購入を保存", exact: true }).click();
      await expect(page).toHaveURL(/\/records\?/);
      await savedId(page, titles[1], "purchase");
      for (const name of titles) await expect(page.getByTestId("records-purchases").getByRole("link", { name, exact: true })).toBeVisible();
      const read = await api<{ purchases: { items: { title: string }[] } }>(page, `/api/lp2/resources?${view(d)}&limit=100`);
      for (const name of titles) expect(read.purchases.items.filter(item => item.title === name)).toHaveLength(1);
    });
  });
}
