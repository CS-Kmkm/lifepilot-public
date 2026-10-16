import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Real timeline/Commands/auth on synthetic data; the late-response story delays an actual401.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 9);
const base = Date.UTC(2110, 0, 1) + Math.floor(Math.random() * 10_000) * 86_400_000;
const query = (n: number) => {
  const day = new Date(base + n * 86_400_000).toISOString().slice(0, 10);
  return new URLSearchParams({ from: day, to: day, tz: "Asia/Tokyo", domains: "learning" }).toString();
};
const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function login(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status()).toBe(200);
  session = await page.context().cookies();
}
async function signIn(page: Page) {
  await page.getByLabel("パスワード", { exact: true }).fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.getByLabel("パスワード", { exact: true })).toBeHidden();
}
async function command(page: Page, kind: string, payload: Record<string, unknown>) {
  const response = await page.request.post("/api/lp2/commands", {
    data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() },
  });
  expect(response.status(), kind).toBe(200);
  return response.json();
}
async function seed(page: Page, params: string) {
  const day = new URLSearchParams(params).get("from")!;
  for (let n = 0; n < 51; n++) await command(page, "activity.create", {
    title: `ページの記録 ${tag} ${day} ${n}`, domains: ["learning"], time: { kind: "unknown", local_date: day },
  });
  const response = await page.request.get(`/api/lp2/timeline?${params}&limit=50`);
  expect(response.status()).toBe(200);
  const first = await response.json();
  expect(first.items).toHaveLength(50);
  expect(first.has_more).toBe(true);
  return first.items[0] as { id: string; title: string; ref: { type: string; id: string; revision: number } };
}

for (const [index, path] of ["/records", "/manage/calendar"].entries()) {
  test(`${path} replaces stale paged rows and cursor after same-page re-login`, async ({ page }) => {
    test.setTimeout(120_000);
    await login(page);
    const params = query(index * 2), removed = await seed(page, params);
    await page.goto(`${path}?${params}`);
    await expect(page.getByRole("link", { name: removed.title, exact: true })).toBeVisible();
    await command(page, "activity.cancel", { activity_id: removed.id, expected_revisions: [removed.ref] });
    const logout = await page.request.post("/api/auth/logout", { data: {}, headers: { origin: origin() } });
    expect(logout.status()).toBe(200);
    await page.getByRole("button", { name: "さらに表示", exact: true }).click();
    await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました", exact: true })).toBeVisible();
    await signIn(page);
    await expect(page.getByRole("link", { name: removed.title, exact: true })).toHaveCount(0);
    // 51 minus the cancelled source leaves exactly one full page; an old cursor must not survive.
    await expect(page.getByRole("button", { name: "さらに表示", exact: true })).toHaveCount(0);
    const fresh = await page.request.get(`/api/lp2/timeline?${params}&limit=50`);
    expect(await fresh.json()).toMatchObject({ has_more: false, next_cursor: null });
  });

  test(`${path} ignores a delayed continuation401 after leaving and a later login`, async ({ page }) => {
    test.setTimeout(120_000);
    await login(page);
    const params = query(index * 2 + 1);
    await seed(page, params);
    await page.goto(`${path}?${params}`);
    await expect(page.getByRole("button", { name: "さらに表示", exact: true })).toBeVisible();
    expect((await page.request.post("/api/auth/logout", { data: {}, headers: { origin: origin() } })).status()).toBe(200);
    let release!: () => void, held = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(url => url.pathname === "/api/lp2/timeline" && url.searchParams.has("cursor"), async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(401);
      held = true;
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole("button", { name: "さらに表示", exact: true }).click();
    await expect.poll(() => held).toBe(true);
    // The guarded move ends ownership before the old read is answered. New Home reads get real401.
    await page.getByRole("navigation", { name: "メニュー", exact: true }).getByRole("link", { name: "ホーム", exact: true }).click();
    await expect(page).toHaveURL(/\/home\?/);
    await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました", exact: true })).toBeVisible();
    await signIn(page);
    await expect(page.getByTestId("home-glance-time")).not.toHaveText("読込中…");
    const finished = page.waitForEvent("requestfinished", request => {
      const url = new URL(request.url());
      return url.pathname === "/api/lp2/timeline" && url.searchParams.has("cursor");
    });
    release();
    await finished;
    // Let fetch.json and React commit after the completed old network response.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole("heading", { name: "ログインの有効期限が切れました", exact: true })).toHaveCount(0);
    await expect(page.locator(".lp2-page")).not.toHaveAttribute("inert");
    const status = await page.request.get("/api/auth/status");
    expect(status.status()).toBe(200);
    expect(await status.json()).toMatchObject({ authenticated: true });
  });
}
