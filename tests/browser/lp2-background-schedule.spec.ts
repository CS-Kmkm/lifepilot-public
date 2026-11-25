import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";
import { measure } from "./burden";

// #97: a background work schedule (勤務の背景) created from the new-record screen reserves no time, and a
// protected slot (保護枠, 2026-10-27) marks the reserved plans that overlap it without blocking them.
// Synthetic far-future dates only, one login per test (the login limiter admits 10 a minute).
type Totals = { recorded_count: number; interval_union_minutes: number; duration_only_minutes: number; unknown_time_count: number };
type Summary = { totals: Totals; plan: { totals: Totals; excluded: { cancelled: number; not_user_confirmed: number; background: number }; records: { id: string }[] } };
const zone = "Asia/Tokyo";
const label = "勤務の背景（予定の時間に数えません）";
const protectedLabel = "保護枠（予定の時間に数えません）";
const origin = () => new URL(test.info().project.use.baseURL!).origin;
const view = (day: string) => `from=${day}&to=${day}&tz=${encodeURIComponent(zone)}`;
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), await response.text()).toBe(200); return response.json();
}
/** #211: the shell's notice after a save links the saved record; a form opened without a return screen stays. */
const savedLink = (page: Page) => page.getByTestId("lp2-saved").getByRole("link");
async function openSaved(page: Page, target: RegExp) {
  await expect(savedLink(page)).toHaveAttribute("href", target);
  await savedLink(page).click();
  await expect(page).toHaveURL(target);
}

test("a background work schedule shows its label, offers no actual and leaves the plan total unchanged", async ({ page }) => {
  test.setTimeout(120_000);
  await apiLogin(page, origin());
  const tag = crypto.randomUUID().slice(0, 8);
  // A far-future day with no plans or records yet, so every figure below is this test's own. The start
  // is at most 2180-01-01 + 2999 days and 20 retries add at most 38 days: always before 2189, never past 2199-12-31.
  let timestamp = Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000, day = "", free = false;
  for (let attempt = 0; attempt < 20 && !free; attempt++, timestamp += 2 * 86_400_000) {
    day = new Date(timestamp).toISOString().slice(0, 10);
    free = !(await read<{ items: unknown[] }>(page, `/api/lp2/timeline?${view(day)}&status=all&limit=1`)).items.length;
  }
  expect(free, "find an independent synthetic day").toBe(true);
  // One reserved meeting is the plan total that the background schedule must not change.
  await command(page, "schedule.create", { title: `会議 ${tag}`, time: { kind: "interval", start: `${day}T10:00:00+09:00`, end: `${day}T11:00:00+09:00`, timezone: zone }, domains: ["work"] });
  const before = await read<Summary>(page, `/api/lp2/time-summary?${view(day)}`);
  expect(before.plan.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 60 });

  await page.goto(`/records/new?mode=plan&${view(day)}`);
  await page.getByLabel("予定の内容").fill(`勤務 ${tag}`);
  await expect(page.getByLabel("見積（分・任意）")).toBeVisible();
  // The kind is one of three radios in one group.
  await expect(page.getByRole("group", { name: "予定の種類" }).getByRole("radio")).toHaveCount(3);
  await expect(page.getByLabel("予定（時間を確保する）")).toBeChecked();
  await page.getByLabel("勤務の背景", { exact: true }).check();
  // No estimate for a background plan.
  await expect(page.getByLabel("見積（分・任意）")).toHaveCount(0);
  // Nothing on the form offers recording an actual from it.
  await expect(page.getByRole("region", { name: "予定の入力" })).not.toContainText("予定どおり");
  // A background interval is not called a reservation; its start and end make the interval (#211: no mode choice).
  await expect(page.getByLabel("時間帯を予約")).toHaveCount(0);
  await page.getByLabel("日付", { exact: true }).fill(day);
  await page.getByLabel("開始時刻（任意）").fill("09:00");
  await page.getByLabel("終了時刻（任意）").fill("18:00");
  await page.getByLabel("仕事", { exact: true }).check();
  await page.getByRole("button", { name: "予定を保存" }).click();
  await openSaved(page, /\/records\/schedule\/[0-9a-f-]{36}/);
  const planId = new URL(page.url()).pathname.split("/").pop()!;

  // Detail: the label, no planned minutes and no way to record an actual from it.
  await expect(page.getByTestId("plan-background")).toContainText(label);
  await expect(page.getByTestId("plan-minutes")).toHaveText(label);
  await expect(page.getByRole("button", { name: "予定どおり記録" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "時間を変えて記録" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /実績を記録/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "予定を訂正" })).toBeVisible();
  const plan = await read<{ schedule: { occupancy: string; planned_minutes: number | null; time: { kind: string; minutes: number } } }>(page, `/api/lp2/schedules?id=${planId}`);
  expect(plan.schedule).toMatchObject({ occupancy: "background", planned_minutes: null, time: { kind: "interval", minutes: 540 } });

  // Calendar: its own list under the label, apart from reserved time.
  await page.goto(`/manage/calendar?${view(day)}`);
  const backgroundList = page.getByTestId(`plans-background-${day}`);
  await expect(backgroundList).toContainText(label);
  await expect(backgroundList).toContainText(`勤務 ${tag}`);
  await expect(page.getByTestId(`plans-interval-${day}`)).toContainText(`会議 ${tag}`);
  await expect(page.getByTestId(`plans-interval-${day}`)).not.toContainText(`勤務 ${tag}`);

  // Time: the plan total is the meeting alone, the background plan is only counted, and no actual exists.
  await page.goto(`/manage/time?${view(day)}`);
  await expect(page.getByTestId("plan-interval")).toHaveText("1時間");
  await expect(page.getByTestId("plan-excluded")).toContainText("背景・保護枠の予定1件");
  await expect(page.getByTestId("actual-interval")).toHaveText("0分");
  const after = await read<Summary>(page, `/api/lp2/time-summary?${view(day)}`);
  expect(after.plan.totals).toEqual(before.plan.totals);
  expect(after.plan.records).toEqual(before.plan.records);
  expect(after.plan.excluded.background).toBe(1);
  expect(after.totals).toEqual(before.totals);
});

test("more background plans than a page never push a reserved plan off Home's or Review's next plans", async ({ page }) => {
  test.setTimeout(180_000);
  await apiLogin(page, origin());
  const tag = crypto.randomUUID().slice(0, 8);
  // A far-future week after the review's anchor week, free of any record. The anchor starts at most at
  // 2180-01-01 + 2999 days and 20 retries add at most 140 days, plus one week: always before 2189.
  let timestamp = Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000, anchor = "", next = "", free = false;
  for (let attempt = 0; attempt < 20 && !free; attempt++, timestamp += 7 * 86_400_000) {
    anchor = new Date(timestamp).toISOString().slice(0, 10);
    next = (await read<{ period: { next: string } }>(page, `/api/lp2/review?anchor=${anchor}&period=week&tz=${encodeURIComponent(zone)}`)).period.next;
    const last = new Date(Date.parse(`${next}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
    free = !(await read<{ items: unknown[] }>(page, `/api/lp2/timeline?from=${next}&to=${last}&tz=${encodeURIComponent(zone)}&status=all&limit=1`)).items.length;
  }
  expect(free, "find an independent synthetic week").toBe(true);
  // 21 background shifts from 06:00, one more than Review's 20 slots, all before the reserved meeting at 20:00.
  const at = (time: string) => `${next}T${time}:00+09:00`;
  for (let index = 0; index < 21; index++) {
    await command(page, "schedule.create", { title: `勤務 ${tag} ${String(index).padStart(2, "0")}`, occupancy: "background", domains: ["work"], time: { kind: "interval", start: at(`06:${String(index).padStart(2, "0")}`), end: at("18:00"), timezone: zone } });
  }
  const meeting = `会議 ${tag}`;
  const created = await command<{ schedule_id: string }>(page, "schedule.create", { title: meeting, domains: ["work"], time: { kind: "interval", start: at("20:00"), end: at("21:00"), timezone: zone } });
  // One plans-only page in time order holds background plans alone: reordering it could not show the meeting.
  const mixed = await read<{ items: { occupancy: string }[]; has_more: boolean }>(page, `/api/lp2/timeline?${view(next)}&types=schedule&limit=20`);
  expect(mixed.items.every(item => item.occupancy === "background")).toBe(true);
  expect(mixed.has_more).toBe(true);

  // Home over a period (the week): the meeting first, background plans labelled in the remaining 3 of 4 slots, and a continuation.
  const week = new Date(Date.parse(`${next}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
  await page.goto(`/home?from=${next}&to=${week}&tz=${encodeURIComponent(zone)}`);
  const home = page.locator(".lp2-next li");
  await expect(home).toHaveCount(4);
  await expect(home.first()).toContainText(meeting);
  await expect(home.first().getByRole("link", { name: meeting, exact: true })).toHaveAttribute("href", new RegExp(`/records/schedule/${created.schedule_id}\?`));
  await expect(home.first().getByTestId("home-plan-background")).toHaveCount(0);
  await expect(page.getByTestId("home-plan-background")).toHaveCount(3);
  await expect(home.nth(1)).toContainText(`勤務 ${tag} 00`);
  await expect(page.getByTestId("home-plans-hint")).toBeVisible();
  await expect(page.locator(".lp2-hero-plans").getByRole("link", { name: "予定の一覧で続きを見る" })).toBeVisible();
  // Home on the day itself (#213): 「この日にやること」 lists the reserved meeting and no background plan.
  await page.goto(`/home?${view(next)}`);
  const today = page.getByTestId("home-today");
  await expect(today.getByRole("link", { name: meeting, exact: true })).toHaveAttribute("href", new RegExp(`/records/schedule/${created.schedule_id}\?`));
  await expect(today.getByTestId("today-schedule")).toHaveCount(1);
  await expect(today).not.toContainText(`勤務 ${tag}`);

  // Review: the next period's 20 slots start with the meeting, then 19 labelled background plans, and offer the rest.
  await page.goto(`/review?anchor=${anchor}&period=week&tz=${encodeURIComponent(zone)}`);
  const review = page.getByTestId("review-next-plans");
  const rows = review.locator("li");
  await expect(rows).toHaveCount(20);
  await expect(rows.first().getByRole("link", { name: meeting, exact: true })).toHaveAttribute("href", new RegExp(`/records/schedule/${created.schedule_id}\?`));
  await expect(rows.first()).not.toContainText(label);
  await expect(rows.nth(1)).toContainText(`勤務 ${tag} 00`);
  await expect(rows.nth(1)).toContainText(label);
  await expect(rows.last()).toContainText(`勤務 ${tag} 18`);
  await expect(review.getByRole("link", { name: "次の期間の予定をすべて見る" })).toBeVisible();
});

test("a protected slot marks an overlapping reserved plan in the form, the detail and the lists, and saving still works", async ({ page }) => {
  test.setTimeout(180_000);
  await apiLogin(page, origin());
  const tag = crypto.randomUUID().slice(0, 8);
  // Two free far-future days (the slot runs past midnight); the same bounds as the first test.
  let timestamp = Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000, day = "", next = "", free = false;
  for (let attempt = 0; attempt < 20 && !free; attempt++, timestamp += 3 * 86_400_000) {
    day = new Date(timestamp).toISOString().slice(0, 10);
    next = new Date(timestamp + 86_400_000).toISOString().slice(0, 10);
    free = !(await read<{ items: unknown[] }>(page, `/api/lp2/timeline?from=${day}&to=${next}&tz=${encodeURIComponent(zone)}&status=all&limit=1`)).items.length;
  }
  expect(free, "find two independent synthetic days").toBe(true);
  const rest = `休息を守る ${tag}`, meeting = `夜の会議 ${tag}`;

  // 1. The protected slot, from the new-record screen at phone width: the kind is a keyboard-operable radio group.
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/records/new?mode=plan&${view(day)}`);
  const slot = await measure(page, "97-protected-create", ["schedule.create"], async () => {
    await page.getByLabel("予定の内容").fill(rest);
    await page.getByLabel("予定（時間を確保する）").focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(page.getByLabel("保護枠", { exact: true })).toBeChecked();
    await expect(page.locator("#plan-occupancy-hint")).toContainText(protectedLabel);
    await expect(page.getByLabel("見積（分・任意）")).toHaveCount(0);
    // An end before the start is on the next day (#211): no end date to type.
    await page.getByLabel("日付", { exact: true }).fill(day);
    await page.getByLabel("開始時刻（任意）").fill("22:00");
    await page.getByLabel("終了時刻（任意）").fill("07:00");
    await expect(page.getByTestId("plan-time-derived")).toContainText("翌日");
    // A slot itself is never checked against slots.
    await expect(page.getByTestId("plan-protected-overlap")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.getByRole("button", { name: "予定を保存" }).click();
    // Opened without a return screen, the form stays and the shell links the saved plan.
    await expect(savedLink(page)).toHaveAttribute("href", /\/records\/schedule\/[0-9a-f-]{36}/);
  });
  // #211: title, date, start and end (the end date and the mode choice are gone); saving stays on the form.
  expect(slot).toMatchObject({ input_fields: 4, confirmations: 1, page_transitions: 0 });
  await openSaved(page, /\/records\/schedule\/[0-9a-f-]{36}/);
  const slotId = new URL(page.url()).pathname.split("/").pop()!;
  expect((await read<{ schedule: { time: { start: string; end: string } } }>(page, `/api/lp2/schedules?id=${slotId}`)).schedule.time).toMatchObject({ start: `${day}T22:00:00+09:00`, end: `${next}T07:00:00+09:00` });
  await expect(page.getByTestId("plan-background")).toContainText(protectedLabel);
  await expect(page.getByTestId("plan-minutes")).toHaveText(protectedLabel);
  await expect(page.getByRole("button", { name: "予定どおり記録" })).toHaveCount(0);
  expect((await read<{ schedule: { occupancy: string; planned_minutes: number | null } }>(page, `/api/lp2/schedules?id=${slotId}`)).schedule).toMatchObject({ occupancy: "protected", planned_minutes: null });

  // 2. A reserved plan on the slot: the notice appears before saving, and saving is still one press.
  await page.goto(`/records/new?mode=plan&${view(day)}`);
  const plan = await measure(page, "97-reserved-over-protected", ["schedule.create"], async () => {
    await page.getByLabel("予定の内容").fill(meeting);
    await page.getByLabel("日付", { exact: true }).fill(day);
    await page.getByLabel("開始時刻（任意）").fill("21:00");
    await page.getByLabel("終了時刻（任意）").fill("23:00");
    const notice = page.getByTestId("plan-protected-overlap");
    await expect(notice).toContainText("保護枠と重なります");
    await expect(notice).toContainText(rest);
    await expect(notice).toContainText("このまま保存できます");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.getByRole("button", { name: "予定を保存" }).click();
    await expect(savedLink(page)).toHaveAttribute("href", /\/records\/schedule\/[0-9a-f-]{36}/);
  });
  // The notice adds no field, choice, confirmation or transition to creating a timed plan (#211: title, date, start, end).
  expect(plan).toMatchObject({ input_fields: 4, choice_fields: 0, confirmations: 1, page_transitions: 0 });
  await openSaved(page, /\/records\/schedule\/[0-9a-f-]{36}/);
  const planId = new URL(page.url()).pathname.split("/").pop()!;

  // 3. Detail: the slot it overlaps, linked; the plan stays valid and can still be recorded from.
  await page.setViewportSize({ width: 1440, height: 1000 });
  const overlaps = page.getByTestId("plan-protected-overlaps");
  await expect(overlaps).toContainText("保護枠と重なります");
  await expect(overlaps.getByRole("link", { name: rest })).toHaveAttribute("href", new RegExp(`/records/schedule/${slotId}\\?`));
  await expect(page.getByRole("button", { name: "予定どおり記録" })).toBeVisible();
  const detail = await read<{ schedule: { occupancy: string; planned_minutes: number }; protected_overlaps: { ref: { id: string } }[] }>(page, `/api/lp2/schedules?id=${planId}`);
  expect(detail.schedule).toMatchObject({ occupancy: "reserved", planned_minutes: 120 });
  expect(detail.protected_overlaps.map(item => item.ref.id)).toEqual([slotId]);
  // Correcting: the notice shows in the form before the confirm step, and goes once the plan moves off the slot.
  await page.getByRole("button", { name: "予定を訂正" }).click();
  await expect(page.getByTestId("plan-correct-protected-overlap")).toContainText(rest);
  await page.getByLabel("終了時刻").fill("22:00");
  await expect(page.getByTestId("plan-correct-protected-overlap")).toHaveCount(0);
  await page.getByLabel("終了時刻").fill("22:30");
  await expect(page.getByTestId("plan-correct-protected-overlap")).toContainText(rest);
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByTestId("plan-confirm-protected-overlap")).toContainText(rest);
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("予定を訂正しました。")).toBeVisible();
  await expect(page.getByTestId("plan-protected-overlaps")).toContainText(rest);

  // 4. Calendar and records list: the overlapping reserved plan carries the mark; the slot has its own list.
  await page.goto(`/manage/calendar?${view(day)}`);
  const reservedList = page.getByTestId(`plans-interval-${day}`);
  await expect(reservedList.locator("li").filter({ hasText: meeting }).getByTestId("protected-overlap-mark")).toHaveText("保護枠と重なります");
  const slots = page.getByTestId(`plans-protected-${day}`);
  await expect(slots).toContainText(protectedLabel);
  await expect(slots).toContainText(rest);
  await expect(slots.getByTestId("protected-overlap-mark")).toHaveCount(0);
  await page.goto(`/records?${view(day)}`);
  const list = page.getByTestId("records-timeline");
  await expect(list.locator("li").filter({ hasText: meeting }).getByTestId("protected-overlap-mark")).toHaveText("保護枠と重なります");
  await expect(list.locator("li").filter({ hasText: rest }).getByTestId("record-background")).toHaveText(protectedLabel);
  // The plan total counts the meeting alone (now 90 minutes); the slot is counted apart, with the work backgrounds.
  const summary = await read<Summary>(page, `/api/lp2/time-summary?${view(day)}`);
  expect(summary.plan.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 90 });
  expect(summary.plan.excluded.background).toBe(1);
});
