import { expect, test, type Page } from "@playwright/test";

// UX-04 (#108): starting a correction shows the source's raw text as its evidence (CorrectionEvidence.tsx).
// Real canonical Commands against the synthetic LP2 server; all records sit on a checked-unused far-future day.
type Ref = { type: string; id: string; revision: number };
const origin = () => new URL(test.info().project.use.baseURL!).origin;

async function command<T>(page: Page, kind: string, payload: Record<string, unknown>): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return (await response.json()) as T;
}
async function read<T>(page: Page, url: string): Promise<T> {
  const response = await page.request.get(url);
  expect(response.status(), url).toBe(200);
  return (await response.json()) as T;
}

for (const width of [1440, 360]) test(`correction shows the source text as its evidence, never erased or redacted text, and nothing for a manual record (${width}px)`, async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width, height: 1000 });
  expect((await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } })).status()).toBe(200);
  const tag = crypto.randomUUID().slice(0, 8);
  // A day with no record of any type or status. The start is at most 2160-01-01 + 9,999 days (2187) and 20 retries add
  // at most 40 days, so the day never passes 2199-12-31.
  let timestamp = Date.UTC(2160, 0, 1) + Math.floor(Math.random() * 10000) * 86_400_000, day = "", free = false;
  for (let attempt = 0; attempt < 20 && !free; attempt++, timestamp += 2 * 86_400_000) {
    day = new Date(timestamp).toISOString().slice(0, 10);
    free = !(await read<{ items: unknown[] }>(page, `/api/lp2/search?from=${day}&to=${day}&undated=false&status=all&limit=1`)).items.length;
  }
  expect(free, "find an unused synthetic day").toBe(true);

  const connection = await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: `訂正の根拠-${tag}`, method: "synthetic", authorized: true, auto_apply: false, external_send: false });
  const ingest = async (externalId: string, raw: string, candidate: Record<string, unknown>, type: string) => {
    const received = await command<{ id: string }>(page, "ingestion.receive", { expected_revisions: [], connection_id: connection.id, external_id: externalId, source_revision: "1", raw_text: raw, observed_on: day, candidate });
    const preparation = await page.request.post("/api/lp2/ingestion", { headers: { origin: origin() }, data: { source_item_id: received.id } });
    expect(preparation.status(), await preparation.text()).toBe(200);
    const prepared = await preparation.json() as { refs: Ref[]; digest: string };
    await command(page, "ingestion.apply", { source_item_id: received.id, expected_revisions: prepared.refs, preview_digest: prepared.digest, acknowledge_similar: true });
    const item = await read<{ effects: Ref[] }>(page, `/api/lp2/ingestion?id=${received.id}`);
    return { source: received.id, record: item.effects.find(effect => effect.type === type)!.id };
  };
  const evidence = page.getByRole("region", { name: "訂正の根拠", exact: true });
  // Opens the record, then starts its correction and waits until the evidence read has answered, so an absent section
  // means "no source" rather than "not loaded yet".
  const startCorrection = async (url: string, button: string, record: string) => {
    // The detail's own source panel reads the same provenance on load; take that answer first so the one awaited below
    // is the correction's own read.
    const panelRead = page.waitForResponse(response => response.url().includes(`/api/lp2/provenance?id=`));
    await page.goto(url);
    await panelRead;
    await expect(page.getByRole("button", { name: button, exact: true })).toBeEnabled();
    const answered = page.waitForResponse(response => response.url().includes(`/api/lp2/provenance?id=${record}`));
    await page.getByRole("button", { name: button, exact: true }).click();
    await answered;
    await expect(page.getByTestId("correction-evidence-loading")).toHaveCount(0);
  };

  // An ingested activity: its raw text is the evidence as soon as the correction starts, and not before. A long unbroken
  // token checks that the text wraps instead of widening the page.
  const walkRaw = `synthetic walk ${tag}: 35 min ${"0123456789".repeat(40)}`;
  const walk = await ingest(`${tag}-walk`, walkRaw, { kind: "activity", content: { title: `根拠の散歩-${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 35 }, domains: [] } }, "activity");
  await page.goto(`/records/activity/${walk.record}`);
  await expect(page.getByRole("complementary", { name: "記録の取り込み元", exact: true })).toBeVisible();
  await expect(page.getByText(walkRaw, { exact: false })).toHaveCount(0);
  await startCorrection(`/records/activity/${walk.record}`, "訂正する", walk.record);
  await expect(evidence.getByTestId("correction-evidence-raw")).toHaveText(walkRaw);
  await expect(evidence.getByRole("link", { name: "原文と反映履歴を確認", exact: true })).toHaveAttribute("href", new RegExp(`^/records/review\\?source=${walk.source}(&|$)`));
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, "evidence does not overflow horizontally").toBeLessThanOrEqual(size.width);

  // Once the source text is erased (DATA-05), the correction says so and shows no text at all.
  const source = await read<{ ref: Ref }>(page, `/api/lp2/ingestion?id=${walk.source}`);
  await command(page, "ingestion.erase", { source_item_id: walk.source, expected_revisions: [source.ref] });
  await startCorrection(`/records/activity/${walk.record}`, "訂正する", walk.record);
  await expect(evidence.getByText("原文は削除済みです（反映履歴は保持）。", { exact: true })).toBeVisible();
  await expect(evidence.getByTestId("correction-evidence-raw")).toHaveCount(0);
  await expect(page.getByText(walkRaw, { exact: false })).toHaveCount(0);

  // A manual record has no source, so its correction shows no evidence section.
  const manual = await command<{ activity_id: string }>(page, "activity.create", { title: `手入力の散歩-${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 20 }, domains: [] });
  await startCorrection(`/records/activity/${manual.activity_id}`, "訂正する", manual.activity_id);
  await expect(page.getByRole("heading", { name: "この活動を訂正", exact: true })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "記録の取り込み元", exact: true })).toHaveCount(0);
  await expect(evidence).toHaveCount(0);

  // An ingested meal: the food correction shows the same evidence.
  const mealRaw = `synthetic meal ${tag}: そば 1杯`;
  const meal = await ingest(`${tag}-meal`, mealRaw, { kind: "food", content: { kind: "intake", title: `根拠のそば-${tag}`, occurred_on: day, note: "", items: [{ kind: "external", description: `そば-${tag}`, quantity: null, unit: null }] } }, "food_entry");
  await startCorrection(`/domains/food?entry=${meal.record}`, "訂正", meal.record);
  await expect(evidence.getByTestId("correction-evidence-raw")).toHaveText(mealRaw);

  // Redacting the source text (not a full erasure) hides it from the correction as well.
  const mealSource = await read<{ ref: Ref }>(page, `/api/lp2/ingestion?id=${meal.source}`);
  await command(page, "ingestion.raw.redact", { source_item_id: meal.source, expected_revisions: [mealSource.ref] });
  await startCorrection(`/domains/food?entry=${meal.record}`, "訂正", meal.record);
  await expect(evidence.getByText("原文は削除済みです（反映履歴は保持）。", { exact: true })).toBeVisible();
  await expect(page.getByText(mealRaw, { exact: false })).toHaveCount(0);

  // A work record attached to an ingested activity can rewrite that activity, so its correction shows the activity's source.
  const deskRaw = `synthetic desk ${tag}: 50 min`;
  const desk = await ingest(`${tag}-desk`, deskRaw, { kind: "activity", content: { title: `根拠の作業-${tag}`, time: { kind: "duration", local_date: day, duration_minutes: 50 }, domains: [] } }, "activity");
  const deskRef = (await read<{ effects: Ref[] }>(page, `/api/lp2/ingestion?id=${desk.source}`)).effects.find(effect => effect.type === "activity")!;
  const work = await command<{ work_id: string }>(page, "work.attach", { project: null, task: null, content: `根拠の作業-${tag}`, result_note: null, activity: { type: "activity", id: deskRef.id, revision: deskRef.revision } });
  await startCorrection(`/records/work/${work.work_id}`, "訂正する", desk.record);
  await expect(evidence.getByTestId("correction-evidence-raw")).toHaveText(deskRaw);
});
