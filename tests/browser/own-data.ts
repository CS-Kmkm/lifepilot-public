import { expect, type Page } from "@playwright/test";

/**
 * #266 A4: a spec's own part of a server other specs (or its own earlier runs) already wrote to. Lists there hold any
 * number of other records, so a spec that reads "today", a first page or a whole queue takes one of these instead of
 * asking for a fresh database. The reads stay the server's: only the day the browser is on or the condition of a list
 * request changes, or, where the read has no such condition, other records are left out of its answer.
 */

/** Where unused days are drawn: before the real today, where a diary's events and records of "today" are ordinary past ones. */
const firstDay = Date.UTC(1985, 0, 1), days = 30 * 365;
const shift = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);

/** A past day with no Activity, plan or purchase on it or on the `before` days before it, cancelled ones included. */
export async function unusedDay(page: Page, before = 0): Promise<string> {
  const empty = async (path: string) => {
    const response = await page.request.get(path);
    expect(response.status(), path).toBe(200);
    return (await response.json() as { items: unknown[] }).items.length === 0;
  };
  for (let attempt = 0; attempt < 60; attempt++) {
    const to = shift("1970-01-01", firstDay / 86_400_000 + Math.floor(Math.random() * days)), from = shift(to, -before);
    if (await empty(`/api/lp2/timeline?from=${from}&to=${to}&tz=Asia%2FTokyo&status=all&limit=1`)
      && await empty(`/api/lp2/search?type=purchase&from=${from}&to=${to}&undated=false&limit=1`)) return to;
  }
  throw new Error("no unused synthetic day");
}

/** Puts the browser on an unused day at noon (JST), so "today" and the recent 30 days hold only this test's records. */
export async function onUnusedToday(page: Page): Promise<string> {
  const day = await unusedDay(page, 30);
  await page.clock.setFixedTime(new Date(`${day}T12:00:00+09:00`));
  return day;
}

/** 確認待ち lists this connection's items only, in the server's own review order. */
export async function onlyQueueOf(page: Page, connectionId: string) {
  await page.route(url => url.pathname === "/api/lp2/ingestion" && url.searchParams.get("order") === "review", route => {
    const url = new URL(route.request().url());
    url.searchParams.set("connection_id", connectionId);
    return route.continue({ url: url.href });
  });
}

/** 期限と確保した時間 lists only the items whose title has `word`: the read has no condition that leaves other records out. */
export async function onlyDeadlinesNamed(page: Page, word: string) {
  await page.route(url => url.pathname === "/api/lp2/deadlines", async route => {
    const response = await route.fetch(), body = await response.json() as { items: { title: string }[] };
    if (!response.ok()) return route.fulfill({ response });
    return route.fulfill({ response, json: { ...body, items: body.items.filter(item => item.title.includes(word)), has_more: false, next_cursor: null } });
  });
}

/** Product choices list only the products whose name has `word`; none yet is the empty catalog of a fresh database. */
export async function onlyProductsNamed(page: Page, word: string) {
  await page.route(url => url.pathname === "/api/lp2/products" && !url.searchParams.has("id") && !url.searchParams.has("q"), route => {
    const url = new URL(route.request().url());
    url.searchParams.set("q", word);
    return route.continue({ url: url.href });
  });
}
