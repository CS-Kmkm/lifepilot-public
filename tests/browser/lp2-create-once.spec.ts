import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { apiLogin } from "./login";

// Completed creates remain terminal even while the move back to the screen the form was opened from is delayed
// (#211: a save with a return screen goes back there, which says it was saved and links the record). Real Commands/DB.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 9);
const base = Date.UTC(2150, 0, 1) + Math.floor(Math.random() * 10_000) * 86_400_000;
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function login(page: Page) {
  if (session) return page.context().addCookies(session);
  await apiLogin(page, origin(), password);
  session = await page.context().cookies();
}

for (const [index, kind] of ["purchase", "activity", "schedule"].entries()) {
  test(`${kind} cannot be created twice after success while the move back is pending`, async ({ page }) => {
    await login(page);
    const day = new Date(base + index * 86_400_000).toISOString().slice(0, 10);
    const params = new URLSearchParams({ from: day, to: day, tz: "Asia/Tokyo" }).toString();
    const back = `/records?${params}`;
    const title = `保存は一度 ${kind} ${tag}`;
    const target = kind === "purchase" ? "/records/purchase/" : kind === "schedule" ? "/records/schedule/" : "/records/activity/";
    let release!: () => void, held = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // The router's request for the return screen is held, so the saved form stays shown after success.
    await page.route(url => url.pathname === "/records", async route => {
      if (route.request().headers().rsc !== "1") return route.continue();
      held = true;
      await gate;
      await route.continue().catch(() => undefined);
    });
    const bodies: string[] = [];
    page.on("request", request => { if (new URL(request.url()).pathname === "/api/lp2/commands") bodies.push(request.postData()!); });
    const query = `${params}&return=${encodeURIComponent(back)}`;
    await page.goto(kind === "purchase" ? `/records/purchase/new?${query}` : `/records/new?${query}${kind === "schedule" ? "&mode=plan" : ""}`);
    if (kind === "purchase") {
      await page.getByLabel("購入の名前（店名など）", { exact: true }).fill(title);
      const line = page.getByTestId("purchase-line").first();
      await line.getByLabel("品名", { exact: true }).fill(`単品 ${tag}`);
      await line.getByRole("textbox", { name: /^数量/ }).fill("1");
      await line.getByLabel("単位", { exact: true }).fill("個");
      await line.getByLabel("金額（円）", { exact: true }).fill("100");
    } else {
      await page.getByLabel(kind === "schedule" ? "予定の内容" : "内容", { exact: true }).fill(title);
      if (kind === "activity") await page.getByLabel("長さ（分）", { exact: true }).fill("10");
    }
    await page.getByLabel("日付", { exact: true }).fill(day);
    const submit = page.getByRole("button", { name: kind === "purchase" ? "購入を保存" : kind === "schedule" ? "予定を保存" : "記録を保存", exact: true });
    const next = page.getByRole("button", { name: "保存して続けて記録", exact: true });
    // The save's own successful answer, so the double submit below comes after success, while the move back is held.
    const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/lp2/commands" && response.request().postDataJSON()?.kind === `${kind}.create`);
    await submit.click();
    const answer = await answered;
    expect(answer.status()).toBe(200);
    await answer.finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect.poll(() => held).toBe(true);
    expect(bodies).toHaveLength(1);
    await expect(submit).toBeDisabled();
    await expect(next).toBeDisabled();
    // The notice belongs to the screen the form returns to; it is not shown on the form meanwhile.
    await expect(page.getByTestId("lp2-saved")).toHaveCount(0);
    // Dispatch submit explicitly as well, proving the handler guard rather than only pointer UI.
    await submit.locator("xpath=ancestor::form").evaluate(form => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(bodies).toHaveLength(1);
    const response = await page.request.get(kind === "purchase" ? `/api/lp2/resources?${params}&limit=100` : `/api/lp2/timeline?${params}&limit=100`);
    expect(response.status()).toBe(200);
    const data = await response.json();
    const items = kind === "purchase" ? data.purchases.items : data.items;
    expect(items.filter((item: { title: string }) => item.title === title)).toHaveLength(1);
    release();
    await expect(page).toHaveURL(new RegExp(`/records\\?`));
    await expect(page.getByTestId("lp2-saved").getByRole("link")).toHaveAttribute("href", new RegExp(`^${target}[0-9a-f-]+\\?`));
    // The screen it returned to reads its list again and shows the saved record.
    await expect(page.getByRole("main").getByRole("link", { name: title, exact: true })).toBeVisible();
    expect(bodies).toHaveLength(1);
  });
}
