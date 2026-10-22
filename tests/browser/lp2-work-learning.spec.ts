import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// LP2 Work / Learning / material / Context screens against a synthetic server (LIFEPILOT_TEST_ORIGIN)
// with a dedicated LP2 test database. Every story writes far-future dates (2176–2199) with a run tag
// and asserts what the canonical APIs read back; the database is never assumed empty. The login
// limiter admits 10 attempts a minute: every story shares one session kept in memory, and only the
// expiry story signs in once through the login UI. The network is mocked only for a lost answer,
// a held (late) answer and a missing stored result; every Command reaches the real backend.
const password = process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";
const tag = Math.random().toString(36).slice(2, 8);
const base = Date.UTC(2176, 0, 1) + Math.floor(Math.random() * 8_000) * 86_400_000;
const dayAt = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
/** The UI's date text (model.ts formatDate). */
const jp = (day: string) => { const d = new Date(`${day}T00:00:00Z`); return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${"日月火水木金土"[d.getUTCDay()]}）`; };
const zone = "Asia/Tokyo";
const tz = `tz=${encodeURIComponent(zone)}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const origin = () => new URL(test.info().project.use.baseURL!).origin;
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;
async function useSession(page: Page) {
  if (session) return page.context().addCookies(session);
  const response = await page.request.post("/api/auth/login", { data: { password }, headers: { origin: origin() } });
  expect(response.status(), "login for the shared session").toBe(200);
  session = await page.context().cookies();
}
async function signIn(page: Page) {
  const field = page.getByLabel("パスワード", { exact: true });
  await expect(field).toBeVisible({ timeout: 30_000 });
  await field.fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(field).toBeHidden({ timeout: 30_000 });
}

type Fields = Record<string, unknown>;
interface Ref { type: string; id: string; revision: number }
interface MemberRef extends Ref { added_link: boolean }
type Time = { kind: "interval"; start: string; end: string; timezone: string; minutes?: number } | { kind: "duration"; local_date: string; duration_minutes: number } | { kind: "unknown"; local_date: string };
interface ActivityBody { activity: { id: string; title: string | null; time: Time; domains: string[]; status: string; revision: number; activity_kind: string; source_item_id: string | null }; refs: Ref[] }
interface Related { id: string; title: string; status: string; revision: number }
interface WorkBody { work: { id: string; status: string; revision: number; activity_id: string; project_id: string | null; task_id: string | null; content: string; result_note: string | null }; activity: ActivityBody; project: Related | null; task: Related | null; refs: Ref[] }
interface Progress { value: number | null; unit_kind: string; total_quantity: number | null; material_revision: number; material_title: string; percentage: number | null }
interface LearningBody { learning: { id: string; status: string; activity_id: string; material_id: string | null; context_id: string | null; content: string }; activity: ActivityBody; progress: Progress | null; refs: Ref[] }
interface MaterialBody { material: { id: string; title: string; status: string; revision: number; total_quantity: number | null; unit_kind: string }; purchases: Related[]; refs: Ref[] }
interface ContextBody { context: { id: string; name: string; context_kind: string; domains: string[]; status: string; revision: number; note: string }; records: MemberRef[]; records_total_count: number; records_has_more: boolean; records_next_cursor: string | null; refs: Ref[] }
interface PageBody<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }

async function api<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return response.json();
}
async function send(page: Page, kind: string, payload: Fields) {
  return page.request.post("/api/lp2/commands", { data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } }, headers: { origin: origin() } });
}
async function command<T = Fields>(page: Page, kind: string, payload: Fields): Promise<T> {
  const response = await send(page, kind, payload);
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return response.json();
}
const work = (page: Page, id: string) => api<WorkBody>(page, `/api/lp2/work?id=${id}`);
const learning = (page: Page, id: string) => api<LearningBody>(page, `/api/lp2/learning?id=${id}`);
const material = (page: Page, id: string) => api<MaterialBody>(page, `/api/lp2/learning-materials?id=${id}`);
const contextOf = (page: Page, id: string) => api<ContextBody>(page, `/api/lp2/contexts?id=${id}`);
const activity = (page: Page, id: string) => api<ActivityBody>(page, `/api/lp2/activities?id=${id}`);
const minutes = (day: string, n: number): Time => ({ kind: "duration", local_date: day, duration_minutes: n });
const newContext = (page: Page, name: string, kind = "project") => command<{ context_id: string }>(page, "context.create", { name, context_kind: kind }).then(result => result.context_id);
const contextRef = async (page: Page, id: string): Promise<Ref> => (await contextOf(page, id)).refs[0];
const newWork = (page: Page, payload: Fields) => command<{ work_id: string; activity_id: string }>(page, "work.record", { project: null, task: null, result_note: null, ...payload });
const newLearning = (page: Page, payload: Fields) => command<{ learning_id: string; activity_id: string }>(page, "learning.record",
  { material: null, context: null, task: null, goal: null, understanding_note: null, progress_value: null, ...payload });
const newMaterial = (page: Page, payload: Fields) => command<{ material_id: string }>(page, "learning.material.create", { url: null, note: null, unit_label: null, purchases: [], ...payload });
const materialRef = async (page: Page, id: string): Promise<Ref> => { const read = await material(page, id); return { type: "learning_material", id, revision: read.material.revision }; };
/** Every member of a Context, following the continuation. */
async function allMembers(page: Page, id: string) {
  const items: MemberRef[] = [];
  let cursor: string | null = null;
  do {
    const read: PageBody<MemberRef> = await api(page, `/api/lp2/context-records?context_id=${id}&limit=100${cursor ? `&cursor=${cursor}` : ""}`);
    items.push(...read.items);
    cursor = read.has_more ? read.next_cursor : null;
  } while (cursor);
  return items;
}
async function timeRecords(page: Page, day: string) {
  return (await api<{ records: Ref[]; domain_minutes_additive: boolean }>(page, `/api/lp2/time-summary?from=${day}&to=${day}&${tz}`));
}
async function idFrom(page: Page) {
  await expect(page).toHaveURL(url => uuid.test(url.pathname));
  return uuid.exec(new URL(page.url()).pathname)![0];
}
async function expectNoHorizontalOverflow(page: Page, where: string) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth }));
  expect(size.scroll, `horizontal overflow on ${where}`).toBeLessThanOrEqual(size.width);
  await page.screenshot({ path: test.info().outputPath(`${where.replace(/[^a-zA-Z0-9]+/g, "-")}.png`), fullPage: true });
}
async function expectUniqueIds(page: Page, where: string) {
  const duplicates = await page.evaluate(() => {
    const root = document.querySelector("main") ?? document.body, seen = new Map<string, number>();
    for (const element of root.querySelectorAll("[id]")) seen.set(element.id, (seen.get(element.id) ?? 0) + 1);
    return [...seen].filter(([, count]) => count > 1).map(([id]) => id);
  });
  expect(duplicates, `duplicate ids on ${where}`).toEqual([]);
}
const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

test("daily Work without a Task or separate display-name input: the disclosed name comes from content and 45 minutes are counted once", async ({ page }) => {
  const day = dayAt(1), projectName = `案件 ${tag}`, content = `資料をまとめた ${tag}`;
  await useSession(page);
  const projectId = await newContext(page, projectName);
  await page.goto(`/domains/work?${tz}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("仕事");
  const create = region(page, "仕事を記録");
  await create.getByRole("button", { name: "仕事を記録する" }).click();
  await expect(create.getByText("内容を入力してください。", { exact: true })).toBeVisible();
  await expect(create.getByLabel("仕事の内容")).toBeFocused();
  await expect(create.getByLabel("活動のタイトル")).toBeHidden();
  await create.getByLabel("仕事の内容").fill(content);
  await create.getByText("成果メモ・プロジェクト・タスク（任意）").click();
  await create.getByText("プロジェクトを選ぶ", { exact: true }).click();
  await create.getByLabel("名前で探す（任意）").fill(projectName);
  await create.getByRole("button", { name: "表示", exact: true }).click();
  await create.getByRole("button", { name: `「${projectName}」を選ぶ` }).click();
  await expect(create.getByTestId("work-new-project-chosen")).toContainText(projectName);
  await expect(create.getByTestId("work-new-task-chosen")).toHaveText("選んでいません");
  await expect(create.getByLabel("活動のタイトル")).toBeHidden();
  await expect(create.getByTestId("activity-name-preview")).toContainText(`全体の表示名: ${content}`);
  await create.getByLabel("日付", { exact: true }).fill(day);
  await create.getByLabel("かかった時間（分）").fill("45");
  await create.getByRole("button", { name: "仕事を記録する" }).click();
  await expect(create.getByText("仕事を記録しました。活動も一緒に記録しました。")).toBeVisible();
  // The saved form stays locked: nothing is sent twice until the person asks for the next one.
  await expect(create.getByLabel("仕事の内容")).toBeDisabled();
  await create.getByRole("link", { name: "記録した仕事を開く" }).click();
  await expect(page).toHaveURL(/\/records\/work\//);
  const saved = await work(page, await idFrom(page));
  expect(saved.work).toMatchObject({ content, task_id: null, project_id: projectId, result_note: null, status: "active" });
  expect(saved.activity.activity).toMatchObject({ title: content, activity_kind: "generic", time: { kind: "duration", local_date: day, duration_minutes: 45 } });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(content);
  await expect(page.getByTestId("session-activity-title")).toHaveText(content);
  expect(saved.activity.activity.domains).toContain("work");
  await expect(page.getByTestId("session-task")).toHaveText("なし（タスクがなくても記録できます）");
  await expect(page.getByTestId("session-project")).toHaveText(projectName);
  await expect(page.getByTestId("session-activity-time")).toHaveText(`${jp(day)} 時間だけ 45分（時刻なし）`);
  const summary = await timeRecords(page, day);
  expect(summary.records.filter(ref => ref.id === saved.work.activity_id)).toHaveLength(1);
  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = region(page, "この仕事の記録を訂正");
  await correct.getByLabel("仕事の内容").fill(`${content}（内容の訂正）`);
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。表示は保存された内容です。")).toBeVisible();
  expect((await work(page, saved.work.id)).activity.activity.title).toBe(content);
  await page.goto(`/domains/work?${tz}`);
  const list = region(page, "仕事の記録");
  await list.getByText("条件を変える").click();
  await list.getByLabel("期間の始まり").fill(day);
  await list.getByLabel("期間の終わり").fill(day);
  await list.getByRole("button", { name: "この条件で表示" }).click();
  await expect(list.getByRole("link", { name: content, exact: true })).toBeVisible();
});

test("learning attached to the work's Activity keeps its title and time, adds the Domain, and the time is still counted once", async ({ page }) => {
  const day = dayAt(3);
  await useSession(page);
  const recorded = await newWork(page, { content: `同じ時間の仕事 ${tag}`, activity: { title: `勉強会 ${tag}`, time: minutes(day, 45), domains: [] } });
  const before = await activity(page, recorded.activity_id);
  await page.goto(`/records/work/${recorded.work_id}?${tz}`);
  await page.getByRole("link", { name: "同じ活動に学習も付ける" }).click();
  await expect(page).toHaveURL(/\/domains\/learning\?/);
  const create = region(page, "学習を記録");
  await expect(create.getByTestId("attach-offer")).toContainText(`勉強会 ${tag}`);
  await create.getByRole("button", { name: "この活動に付ける" }).click();
  await expect(create.getByTestId("learning-new-source-attach-chosen")).toContainText(`勉強会 ${tag}`);
  await create.getByLabel("学習の内容").fill(`発表を聞いた ${tag}`);
  await create.getByRole("button", { name: "学習を記録する" }).click();
  await expect(create.getByText("学習を記録しました。選んだ活動のタイトル・時間はそのままです。")).toBeVisible();
  await create.getByRole("link", { name: "記録した学習を開く" }).click();
  const saved = await learning(page, await idFrom(page));
  expect(saved.learning.activity_id).toBe(recorded.activity_id);
  const after = await activity(page, recorded.activity_id);
  expect(after.activity.title).toBe(before.activity.title);
  expect(after.activity.time).toEqual(before.activity.time);
  expect(after.activity.source_item_id).toBe(before.activity.source_item_id);
  expect([...after.activity.domains].sort()).toEqual(["learning", "work"]);
  const summary = await timeRecords(page, day);
  expect(summary.domain_minutes_additive).toBe(false);
  expect(summary.records.filter(ref => ref.id === recorded.activity_id)).toHaveLength(1);
  await expect(page.getByTestId("session-activity-domains")).toHaveText("仕事・学習");
});

test("materials: total 200 with progress 50 is 25%; a later material correction keeps the snapshot until refresh is chosen; unknown and zero totals give no percentage", async ({ page }) => {
  test.setTimeout(120_000);
  const day = dayAt(5), title = `問題集 ${tag}`;
  await useSession(page);
  await page.goto(`/domains/learning?${tz}`);
  const add = region(page, "教材を追加");
  await add.getByLabel("教材名", { exact: true }).fill(title);
  await expect(add.getByLabel("ページ", { exact: true })).toBeChecked();
  await add.getByLabel("総量は不明").uncheck();
  await add.getByLabel("総量（ページ）").fill("200");
  await add.getByRole("button", { name: "教材を追加" }).click();
  await expect(add.getByText(`教材「${title}」を追加しました。`)).toBeVisible();

  const create = region(page, "学習を記録");
  await create.getByLabel("学習の内容").fill(`第1章 ${tag}`);
  await expect(create.getByLabel(/^進捗の到達量/)).toBeDisabled();
  await create.getByText("教材を選ぶ", { exact: true }).click();
  await create.getByLabel("教材名で探す（任意）").fill(title);
  await create.getByRole("button", { name: "表示", exact: true }).click();
  await create.getByRole("button", { name: `「${title}」を選ぶ` }).click();
  await create.getByLabel("進捗の到達量（任意・ページ）").fill("250");
  await create.getByText("活動のタイトル・ほかの領域（任意）", { exact: true }).click();
  await create.getByLabel("活動のタイトル").fill(`問題演習 ${tag}`);
  await create.getByLabel("日付", { exact: true }).fill(day);
  await create.getByLabel("かかった時間（分）").fill("45");
  await create.getByRole("button", { name: "学習を記録する" }).click();
  await expect(create.getByText("進捗が総量（200ページ）を超えています。")).toBeVisible();
  await create.getByLabel("進捗の到達量（任意・ページ）").fill("50");
  await create.getByRole("button", { name: "学習を記録する" }).click();
  await create.getByRole("link", { name: "記録した学習を開く" }).click();
  const learningId = await idFrom(page);
  await expect(page.getByTestId("session-percentage")).toHaveText("25%");
  await expect(page.getByTestId("session-progress")).toHaveText("50ページ");
  await expect(page.getByTestId("session-total")).toHaveText("200ページ");
  const first = await learning(page, learningId);
  expect(first.progress).toMatchObject({ value: 50, total_quantity: 200, percentage: 25, material_revision: 1 });
  const materialId = first.learning.material_id!;

  // Correct the material itself: past progress keeps its recorded unit and total.
  await page.getByTestId("session-material").getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(/\/records\/learning-material\//);
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("総量（ページ）").fill("400");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByRole("table", { name: "訂正前と訂正後" }).getByRole("row", { name: /^総量/ })).toContainText("400ページ");
  await page.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。過去の学習の進捗は、記録した時点の単位・総量のままです。")).toBeVisible();
  await expect(page.getByTestId("material-total")).toHaveText("400ページ");
  // The learning that used it, narrowed by the material's own FK.
  const used = region(page, "この教材を使った学習");
  await used.getByText("条件を変える").click();
  await used.getByLabel("期間の始まり").fill(day);
  await used.getByLabel("期間の終わり").fill(day);
  await used.getByRole("button", { name: "この条件で表示" }).click();
  await expect(used.getByTestId("material-sessions-count")).toHaveText("条件に合う1件のうち1件を表示しています");
  await expect(used.getByRole("link", { name: `問題演習 ${tag}` })).toBeVisible();

  await page.goto(`/records/learning/${learningId}?${tz}`);
  await expect(page.getByTestId("session-percentage")).toHaveText("25%");
  await expect(page.getByTestId("session-snapshot")).toContainText("その後訂正されています");
  expect((await learning(page, learningId)).progress).toMatchObject({ total_quantity: 200, percentage: 25, material_revision: 1 });

  // The refresh is an explicit choice.
  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = region(page, "この学習の記録を訂正");
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(correct.getByText("教材の単位・総量を記録時点のまま残すか、今の内容で記録し直すかを選んでください。")).toBeVisible();
  await correct.getByLabel("今の教材の内容で記録し直す").check();
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(correct.getByRole("row", { name: /^教材の記録時点の内容/ })).toContainText(`今の教材「${title}」の内容`);
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。表示は保存された内容です。")).toBeVisible();
  await expect(page.getByTestId("session-percentage")).toHaveText("12.5%");
  expect((await learning(page, learningId)).progress).toMatchObject({ value: 50, total_quantity: 400, percentage: 12.5, material_revision: 2 });

  // Zero, unknown total and unknown unit are three different facts, none of them a percentage.
  const zero = await newMaterial(page, { title: `総量0 ${tag}`, unit_kind: "chapter", total_quantity: 0 });
  const open = await newMaterial(page, { title: `総量不明 ${tag}`, unit_kind: "session", total_quantity: null });
  const unknown = await newMaterial(page, { title: `単位不明 ${tag}`, unit_kind: "unknown", total_quantity: null });
  const cases: [string, number | null, string, string][] = [
    [zero.material_id, 0, "割合なし（総量0）", "0章"], [open.material_id, 10, "割合なし（総量不明）", "総量不明（単位: 回）"], [unknown.material_id, null, "割合なし（進捗の数値を記録していません）", "単位不明（総量は記録しません）"],
  ];
  for (const [id, value, percent, total] of cases) {
    const recorded = await newLearning(page, { content: `数値の確認 ${tag}`, material: await materialRef(page, id), progress_value: value, activity: { title: `確認 ${tag}`, time: minutes(day, 10), domains: [] } });
    expect((await learning(page, recorded.learning_id)).progress).toMatchObject({ value, percentage: null });
    await page.goto(`/records/learning/${recorded.learning_id}?${tz}`);
    await expect(page.getByTestId("session-percentage")).toHaveText(percent);
    await expect(page.getByTestId("session-total")).toHaveText(total);
  }

  // Retiring keeps every past session readable; the material is no longer offered.
  await page.goto(`/records/learning-material/${materialId}?${tz}`);
  await page.getByRole("button", { name: "使用終了にする" }).click();
  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await expect(page.getByTestId("material-retired")).toBeVisible();
  expect((await material(page, materialId)).material.status).toBe("cancelled");
  await page.goto(`/records/learning/${learningId}?${tz}`);
  await expect(page.getByTestId("session-material")).toContainText("使用終了");
  await expect(page.getByTestId("session-percentage")).toHaveText("12.5%");
});

test("progress is cleared when material or snapshot units change, including unknown units; the confirmation names both units", async ({ page }) => {
  test.setTimeout(120_000);
  await useSession(page);
  const title = `単位を変える教材 ${tag}`, day = dayAt(7);
  const pages = await newMaterial(page, { title, unit_kind: "page", total_quantity: 200 });
  await newMaterial(page, { title: `単位不明へ ${tag}`, unit_kind: "unknown", total_quantity: null });
  await newMaterial(page, { title: `章へ ${tag}`, unit_kind: "chapter", total_quantity: 200 });
  await page.goto(`/domains/learning?${tz}`);
  const create = region(page, "学習を記録");
  const choose = async (name: string, first = false) => {
    await create.getByText(first ? "教材を選ぶ" : "別の教材を選ぶ", { exact: true }).click();
    await create.getByLabel("教材名で探す（任意）").fill(name);
    await create.getByRole("button", { name: "表示", exact: true }).click();
    await create.getByRole("button", { name: `「${name}」を選ぶ` }).click();
  };
  await choose(title, true);
  await create.getByLabel(/^進捗の到達量/).fill("50");
  await choose(`単位不明へ ${tag}`);
  await expect(create.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await expect(create.getByLabel(/^進捗の到達量/)).toBeDisabled();
  await choose(`章へ ${tag}`);
  await expect(create.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await create.getByLabel(/^進捗の到達量/).fill("50");
  await choose(title);
  await expect(create.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await create.getByLabel(/^進捗の到達量/).fill("50");
  await create.getByLabel("学習の内容").fill(`単位の検証 ${tag}`);
  await create.getByText("活動のタイトル・ほかの領域（任意）", { exact: true }).click();
  await create.getByLabel("活動のタイトル").fill(`単位の活動 ${tag}`);
  await create.getByLabel("日付", { exact: true }).fill(day);
  await create.getByLabel("かかった時間（分）").fill("10");
  await create.getByRole("button", { name: "学習を記録する" }).click();
  await create.getByRole("link", { name: "記録した学習を開く" }).click();
  const id = await idFrom(page);
  expect((await learning(page, id)).progress).toMatchObject({ value: 50, unit_kind: "page" });
  const correctUnit = async (kind: string) => command(page, "learning.material.correct", { material_id: pages.material_id, title, url: null, note: null, unit_kind: kind, unit_label: null, total_quantity: kind === "unknown" ? null : 200, purchases: [], expected_revisions: (await material(page, pages.material_id)).refs });
  await correctUnit("chapter");
  await page.reload();
  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = region(page, "この学習の記録を訂正");
  await correct.getByLabel(/^記録時点のまま残す/).check();
  await expect(correct.getByLabel("進捗の到達量（任意・ページ）")).toHaveValue("50");
  await correct.getByLabel("学習の内容").fill(`単位の検証・記録時点を維持 ${tag}`);
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。表示は保存された内容です。")).toBeVisible();
  expect((await learning(page, id)).progress).toMatchObject({ value: 50, unit_kind: "page" });
  await page.getByRole("button", { name: "訂正する" }).click();
  await correct.getByLabel("今の教材の内容で記録し直す").check();
  await expect(correct.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await correct.getByLabel(/^進捗の到達量/).fill("50");
  await correct.getByLabel(/^記録時点のまま残す/).check();
  await expect(correct.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await correct.getByLabel(/^進捗の到達量/).fill("50");
  await correct.getByLabel("今の教材の内容で記録し直す").check();
  await expect(correct.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await correct.getByLabel(/^進捗の到達量/).fill("50");
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  const diff = correct.getByRole("row", { name: /^進捗の到達量/ });
  await expect(diff).toContainText("50ページ");
  await expect(diff).toContainText("50章");
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("session-progress")).toHaveText("50章");
  await correctUnit("unknown");
  await page.reload();
  await page.getByRole("button", { name: "訂正する" }).click();
  await correct.getByLabel("今の教材の内容で記録し直す").check();
  await expect(correct.getByLabel(/^進捗の到達量/)).toHaveValue("");
  await expect(correct.getByLabel(/^進捗の到達量/)).toBeDisabled();
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByTestId("session-progress")).toHaveText("数値は記録していません");
  expect((await learning(page, id)).progress).toMatchObject({ value: null, unit_kind: "unknown" });
});

test("cancelling: keep leaves the Activity counted with its Domains, cancel takes the Activity out; both records stay readable as history", async ({ page }) => {
  const day = dayAt(8);
  await useSession(page);
  const recorded = await newWork(page, { content: `取消す仕事 ${tag}`, activity: { title: `取消の確認 ${tag}`, time: minutes(day, 30), domains: [] } });
  const attached = await command<{ learning_id: string }>(page, "learning.attach", { material: null, context: null, task: null, goal: null, content: `同じ活動の学習 ${tag}`, understanding_note: null, progress_value: null,
    activity: (await activity(page, recorded.activity_id)).refs.find(ref => ref.id === recorded.activity_id) });
  await page.goto(`/records/work/${recorded.work_id}?${tz}`);
  await page.getByRole("button", { name: "取消する" }).click();
  const card = region(page, "この仕事の記録を取消しますか？");
  await expect(card.getByRole("button", { name: "取消する", exact: true })).toBeDisabled();
  await card.getByLabel("仕事の記録だけを取消し、活動と時間は残す").check();
  await expect(card.getByTestId("cancel-scope")).toContainText("有効なまま、時間の集計に残ります");
  await card.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(page.getByText("仕事の記録を取消しました。活動は有効なままで、時間の集計に残っています。")).toBeVisible();
  await expect(page.getByTestId("session-status-note")).toContainText("参照している活動は有効なままで、時間の集計に含まれています（領域: 仕事・学習）");
  await expect(page.getByRole("button", { name: "訂正する" })).toHaveCount(0);
  expect((await work(page, recorded.work_id)).work.status).toBe("cancelled");
  expect((await activity(page, recorded.activity_id)).activity.status).toBe("active");
  expect((await timeRecords(page, day)).records.some(ref => ref.id === recorded.activity_id)).toBe(true);

  await page.goto(`/records/learning/${attached.learning_id}?${tz}`);
  await page.getByRole("button", { name: "取消する" }).click();
  await region(page, "この学習の記録を取消しますか？").getByLabel("学習の記録と活動を一緒に取消す").check();
  await expect(page.getByTestId("cancel-scope")).toContainText("時間の集計から外します");
  await page.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(page.getByText("学習の記録と活動を取消しました。この活動の時間は集計に含まれません。")).toBeVisible();
  expect((await activity(page, recorded.activity_id)).activity.status).toBe("cancelled");
  expect((await timeRecords(page, day)).records.some(ref => ref.id === recorded.activity_id)).toBe(false);

  // History: the cancelled work stays listed and readable, with the Activity's own state.
  await page.goto(`/domains/work?${tz}`);
  const list = region(page, "仕事の記録");
  await list.getByText("条件を変える").click();
  await list.getByLabel("期間の始まり").fill(day);
  await list.getByLabel("期間の終わり").fill(day);
  await list.getByLabel("記録", { exact: true }).selectOption("cancelled");
  await list.getByRole("button", { name: "この条件で表示" }).click();
  const row = list.getByTestId("work-row").filter({ hasText: `取消の確認 ${tag}` });
  await expect(row).toContainText("取消済み");
  await expect(row).toContainText("活動も取消済み");
  await row.getByRole("link", { name: `取消の確認 ${tag}` }).click();
  await expect(page.getByTestId("session-status-note")).toContainText("どちらも取消済みです");
});

test("a cancellation rebased onto a cancelled Activity clears the unavailable choice and describes its unchanged excluded time honestly", async ({ page }) => {
  await useSession(page);
  const day = dayAt(10);
  const recorded = await newWork(page, { content: `取消の競合 ${tag}`, activity: { title: `取消の競合 ${tag}`, time: minutes(day, 20), domains: [] } });
  await page.goto(`/records/work/${recorded.work_id}?${tz}`);
  await page.getByRole("button", { name: "取消する" }).click();
  const card = region(page, "この仕事の記録を取消しますか？");
  await card.getByLabel("仕事の記録と活動を一緒に取消す").check();
  await command(page, "activity.cancel", { activity_id: recorded.activity_id, expected_revisions: (await activity(page, recorded.activity_id)).refs });
  await card.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(card.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await card.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect(card.getByTestId("moved-on")).toBeVisible();
  await card.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(card.getByLabel("仕事の記録と活動を一緒に取消す")).toBeDisabled();
  await expect(card.getByLabel("仕事の記録と活動を一緒に取消す")).not.toBeChecked();
  await expect(card.getByRole("button", { name: "取消する", exact: true })).toBeDisabled();
  await card.getByLabel("仕事の記録だけを取消し、活動は取消済みのまま残す").check();
  await expect(card.getByTestId("cancel-scope")).toContainText("取消済みのまま、時間の集計に含まれません");
  await card.getByRole("button", { name: "取消する", exact: true }).click();
  await expect(page.getByText("仕事の記録を取消しました。活動は取消済みのままで、時間の集計に含まれません。")).toBeVisible();
  expect((await work(page, recorded.work_id)).work.status).toBe("cancelled");
  expect((await timeRecords(page, day)).records.some(ref => ref.id === recorded.activity_id)).toBe(false);
});

test("a correction refused by a newer read is compared again: the person's edit stays, an untouched note adopts the latest, the newly chosen Project shows its renamed latest, and the time is untouched", async ({ page }) => {
  const day = dayAt(12), first = `旧案件 ${tag}`, second = `新案件 ${tag}`;
  await useSession(page);
  const firstId = await newContext(page, first), secondId = await newContext(page, second);
  const time: Time = { kind: "interval", start: `${day}T09:00:00+09:00`, end: `${day}T09:45:00+09:00`, timezone: zone };
  const recorded = await newWork(page, { content: `元の内容 ${tag}`, project: await contextRef(page, firstId), activity: { title: `時刻のある仕事 ${tag}`, time, domains: ["food", "household"] } });
  const before = await work(page, recorded.work_id);
  await page.goto(`/records/work/${recorded.work_id}?${tz}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  const card = region(page, "この仕事の記録を訂正");
  await card.getByLabel("仕事の内容").fill(`直した内容 ${tag}`);
  await card.getByLabel("活動のタイトル・時間・領域も訂正する").check();
  await card.getByLabel("運動", { exact: true }).check();
  await card.getByLabel("食事", { exact: true }).uncheck();
  await card.getByText("別のプロジェクトを選ぶ", { exact: true }).click();
  await card.getByLabel("名前で探す（任意）").fill(second);
  await card.getByRole("button", { name: "表示", exact: true }).click();
  await card.getByRole("button", { name: `「${second}」を選ぶ` }).click();
  await card.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(card.getByRole("row", { name: /^プロジェクト/ })).toContainText(second);

  // Meanwhile another operation writes a result note on the work and renames the chosen Project.
  await command(page, "work.correct", { work_id: recorded.work_id, project: before.refs.find(ref => ref.id === firstId), task: null, content: before.work.content, result_note: `別の操作のメモ ${tag}`,
    activity: { action: "keep" }, expected_revisions: before.refs });
  await command(page, "learning.attach", { material: null, context: null, task: null, goal: null, content: `別の操作の学習 ${tag}`, understanding_note: null, progress_value: null,
    activity: (await activity(page, recorded.activity_id)).refs.find(ref => ref.id === recorded.activity_id) });
  const renamed = `${second}（改名）`;
  await command(page, "context.correct", { context_id: secondId, name: renamed, context_kind: "project", note: "", domains: [], expected_revisions: [await contextRef(page, secondId)] });

  await card.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(card.getByText("ほかの操作でこの記録が変わっています。")).toBeVisible();
  await card.getByRole("button", { name: "最新の内容を読み込む" }).first().click();
  await expect(card.getByTestId("moved-on")).toContainText(`別の操作のメモ ${tag}`);
  await expect(card.getByRole("button", { name: "この内容で訂正" })).toBeDisabled();
  await card.getByRole("button", { name: "最新の内容と比べ直す" }).click();
  await expect(card.getByTestId("picked-changed")).toContainText(renamed);
  await expect(card.getByRole("button", { name: "この内容で訂正" })).toBeDisabled();
  await card.getByRole("button", { name: "選んだ記録と比べ直す" }).click();
  await expect(card.getByRole("row", { name: /^プロジェクト/ })).toContainText(renamed);
  await expect(card.getByRole("row", { name: /^成果メモ/ })).toContainText(`別の操作のメモ ${tag}`);
  await card.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。表示は保存された内容です。")).toBeVisible();
  const saved = await work(page, recorded.work_id);
  expect([...saved.activity.activity.domains].sort()).toEqual(["exercise", "household", "learning", "work"]);
  expect(saved.work).toMatchObject({ content: `直した内容 ${tag}`, result_note: `別の操作のメモ ${tag}`, project_id: secondId, task_id: null });
  const savedTime = saved.activity.activity.time, beforeTime = before.activity.activity.time;
  expect(savedTime.kind).toBe("interval");
  if (savedTime.kind === "interval" && beforeTime.kind === "interval") {
    expect(Date.parse(savedTime.start)).toBe(Date.parse(beforeTime.start));
    expect(Date.parse(savedTime.end)).toBe(Date.parse(beforeTime.end));
    expect(savedTime.timezone).toBe(beforeTime.timezone);
  }
  expect(saved.activity.activity.revision).toBe(before.activity.activity.revision + 2);
});

test("an unreadable committed answer freezes the new work and retries exactly the same operation, which is stored once", async ({ page }) => {
  const day = dayAt(15), content = `結果不明の仕事 ${tag}`;
  await useSession(page);
  await page.goto(`/domains/work?${tz}`);
  const create = region(page, "仕事を記録");
  await create.getByLabel("仕事の内容").fill(content);
  await create.getByText("活動のタイトル・ほかの領域（任意）", { exact: true }).click();
  await create.getByLabel("活動のタイトル").fill(`結果不明 ${tag}`);
  await create.getByLabel("日付", { exact: true }).fill(day);
  await create.getByLabel("かかった時間（分）").fill("45");
  let firstBody = "";
  await page.route("**/api/lp2/commands", async route => {
    firstBody = route.request().postData() ?? "";
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.fulfill({ status: 200, contentType: "application/json", body: "{" });
  }, { times: 1 });
  await create.getByRole("button", { name: "仕事を記録する" }).click();
  await expect(create.getByText("保存できたか確認できません。")).toBeVisible();
  await expect(create.getByLabel("仕事の内容")).toBeDisabled();
  await page.route(url => url.pathname === "/api/lp2/operations", route => route.fulfill({ status: 404, json: { code: "not_found" } }), { times: 1 });
  await create.getByRole("button", { name: "保存されたか確認する" }).click();
  await expect(create.getByText("この時点ではまだ保存は確認できません。")).toBeVisible();
  await expect(create.getByLabel("仕事の内容")).toBeDisabled();
  const retry = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands");
  await create.getByRole("button", { name: "同じ操作で再試行" }).click();
  expect((await retry).postData()).toBe(firstBody);
  await expect(create.getByText("仕事を記録しました。")).toBeVisible();
  const list = await api<PageBody<WorkBody>>(page, `/api/lp2/work?status=all&from=${day}&to=${day}&${tz}&limit=100`);
  expect(list.items.filter(item => item.work.content === content)).toHaveLength(1);
});

test("an expired session keeps the edited correction, which saves after one login; an answer arriving after an accepted leave changes nothing", async ({ page }) => {
  const day = dayAt(18);
  await useSession(page);
  const recorded = await newWork(page, { content: `期限切れの前 ${tag}`, activity: { title: `期限切れ ${tag}`, time: minutes(day, 45), domains: [] } });
  await page.goto(`/records/work/${recorded.work_id}?${tz}`);
  await page.getByRole("button", { name: "訂正する" }).click();
  const card = region(page, "この仕事の記録を訂正");
  await card.getByLabel("仕事の内容").fill(`期限切れの後 ${tag}`);
  await card.getByRole("button", { name: "変更内容を確認" }).click();
  await page.context().clearCookies();
  await card.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(card.getByText("ログインの有効期限が切れたため、保存していません。")).toBeVisible();
  await signIn(page);
  session = await page.context().cookies();
  await expect(card.getByRole("row", { name: /^内容/ })).toContainText(`期限切れの後 ${tag}`);
  await card.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。表示は保存された内容です。")).toBeVisible();
  expect((await work(page, recorded.work_id)).work.content).toBe(`期限切れの後 ${tag}`);

  // A held answer: the person leaves while it is in flight; the answer changes nothing on the new page.
  const content = `離れた後の応答 ${tag}`;
  await page.goto(`/domains/work?${tz}`);
  const create = region(page, "仕事を記録");
  await create.getByLabel("仕事の内容").fill(content);
  await create.getByText("活動のタイトル・ほかの領域（任意）", { exact: true }).click();
  await create.getByLabel("活動のタイトル").fill(`遅い応答 ${tag}`);
  await create.getByLabel("日付", { exact: true }).fill(day);
  await create.getByLabel("かかった時間（分）").fill("20");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/lp2/commands", async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }); }, { times: 1 });
  await create.getByRole("button", { name: "仕事を記録する" }).click();
  await expect(create.getByText("保存しています…")).toBeVisible();
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("link", { name: "プロジェクトを作る・見る" }).click();
  await expect(page).toHaveURL(/\/manage\/contexts/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("文脈・プロジェクト");
  release();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(/\/manage\/contexts/);
  await expect(page.getByText("仕事を記録しました。")).toHaveCount(0);
  const list = await api<PageBody<WorkBody>>(page, `/api/lp2/work?status=all&from=${day}&to=${day}&${tz}&limit=100`);
  expect(list.items.filter(item => item.work.content === content)).toHaveLength(1);
});

test("Work and Learning history honor the period carried from Time and validated direct URL status", async ({ page }) => {
  await useSession(page);
  const day = dayAt(22), carriedZone = "America/New_York";
  for (const family of ["work", "learning"] as const) {
    const title = `期間の引継ぎ ${family} ${tag}`;
    const values = { content: title, activity: { title, time: minutes(day, 15), domains: [] } };
    const created = family === "work" ? await newWork(page, values) : await newLearning(page, values);
    const id = "work_id" in created ? created.work_id : created.learning_id;
    const details = family === "work" ? await work(page, id) : await learning(page, id);
    await command(page, `${family}.cancel`, { [`${family}_id`]: id, activity_action: "keep", expected_revisions: details.refs });
    await page.goto(`/manage/time?${new URLSearchParams({ from: day, to: day, tz: carriedZone })}`);
    const menu = page.getByRole("navigation", { name: "メニュー", exact: true });
    const link = menu.getByRole("link", { name: family === "work" ? "仕事" : "学習", exact: true });
    const incoming = page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === `/api/lp2/${family}` && !url.searchParams.has("id"); });
    await link.click();
    const first = new URL((await incoming).url());
    expect(Object.fromEntries(first.searchParams)).toEqual({ status: "active", from: day, to: day, tz: carriedZone, limit: "20" });
    await expect(page.getByTestId(`${family}-conditions`)).toContainText(jp(day));
    await expect(page.getByTestId(`${family}-conditions`)).toContainText(carriedZone);
    await expect(page.getByTestId(`${family}-empty`).or(page.getByTestId(`${family}-count`))).toBeVisible();
    await expect(page.getByTestId(`${family}-row`).filter({ hasText: title })).toHaveCount(0);
    const next = page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === `/api/lp2/${family}` && url.searchParams.get("status") === "all"; });
    await page.goto(`/domains/${family}?${new URLSearchParams({ from: day, to: day, tz: carriedZone, status: "all" })}`);
    const second = new URL((await next).url());
    expect(Object.fromEntries(second.searchParams)).toEqual({ status: "all", from: day, to: day, tz: carriedZone, limit: "20" });
    await expect(page.getByTestId(`${family}-row`).filter({ hasText: title })).toHaveCount(1);
    // This is client navigation within the SAME workspace, not another full document load.
    await page.evaluate(() => { (window as unknown as { lp2SameDocument?: boolean }).lp2SameDocument = true; });
    const carried = page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === `/api/lp2/${family}` && url.searchParams.get("status") === "active"; });
    await page.getByRole("navigation", { name: "メニュー", exact: true }).getByRole("link", { name: family === "work" ? "仕事" : "学習", exact: true }).click();
    const reentered = new URL((await carried).url());
    expect(await page.evaluate(() => (window as unknown as { lp2SameDocument?: boolean }).lp2SameDocument)).toBe(true);
    expect(Object.fromEntries(reentered.searchParams)).toEqual({ status: "active", from: day, to: day, tz: carriedZone, limit: "20" });
    await expect(page.getByTestId(`${family}-empty`).or(page.getByTestId(`${family}-count`))).toBeVisible();
    await expect(page.getByTestId(`${family}-row`).filter({ hasText: title })).toHaveCount(0);
  }
});

test("an equivalent Work menu URL across month-end keeps its local history and unsaved content mounted", async ({ page }) => {
  await useSession(page);
  await page.clock.setFixedTime(new Date("2026-10-31T14:59:00Z"));
  const queries: string[] = [];
  page.on("request", request => { const url = new URL(request.url()); if (url.pathname === "/api/lp2/work" && !url.searchParams.has("id")) queries.push(url.search); });
  await page.goto(`/domains/work?${tz}`);
  await expect(page.getByTestId("work-empty").or(page.getByTestId("work-count"))).toBeVisible();
  const field = page.getByLabel("仕事の内容", { exact: true });
  const content = `翌月にも残す入力 ${tag}`;
  await field.fill(content);
  const before = [...queries];
  const dialogs: string[] = [];
  page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await page.clock.setFixedTime(new Date("2026-10-31T15:01:00Z"));
  await page.getByRole("navigation", { name: "メニュー", exact: true }).getByRole("link", { name: "仕事", exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === "/domains/work" && url.searchParams.get("from") === "2026-10-01" && url.searchParams.get("to") === "2026-10-31");
  await expect(field).toHaveValue(content);
  expect(queries).toEqual(before);
  expect(dialogs).toEqual([]);
  await page.getByRole("link", { name: "プロジェクトを作る・見る", exact: true }).click();
  await expect.poll(() => dialogs.length).toBe(1);
  await expect(page).toHaveURL(url => url.pathname === "/domains/work");
  await expect(field).toHaveValue(content);
});

test("the history sends only its own query, counts the whole match, continues past 20 and filters cancelled records", async ({ page }) => {
  test.setTimeout(120_000);
  const day = dayAt(21);
  await useSession(page);
  const ids: string[] = [];
  for (let n = 0; n < 32; n++) ids.push((await newWork(page, { content: `一覧 ${tag} ${n}`, activity: { title: `一覧の仕事 ${tag} ${String(n).padStart(2, "0")}`, time: minutes(day, 15), domains: [] } })).work_id);
  for (const id of ids.slice(0, 2)) await command(page, "work.cancel", { work_id: id, activity_action: "keep", expected_revisions: (await work(page, id)).refs });
  await page.goto(`/domains/work?${tz}`);
  const list = region(page, "仕事の記録");
  await list.getByText("条件を変える").click();
  await list.getByLabel("期間の始まり").fill(day);
  await list.getByLabel("期間の終わり").fill(day);
  await list.getByLabel("記録", { exact: true }).selectOption("all");
  const request = page.waitForRequest(item => { const url = new URL(item.url()); return url.pathname === "/api/lp2/work" && url.searchParams.get("from") === day; });
  await list.getByRole("button", { name: "この条件で表示" }).click();
  const url = new URL((await request).url());
  expect(Object.fromEntries(url.searchParams)).toEqual({ status: "all", from: day, to: day, tz: zone, limit: "20" });
  const total = (await api<PageBody<WorkBody>>(page, `${url.pathname}${url.search}`)).total_count;
  expect(total).toBeGreaterThanOrEqual(32);
  await expect(list.getByTestId("work-count")).toHaveText(`条件に合う${total}件のうち20件を表示しています`);
  for (let shown = 20; shown < total; shown += 20) {
    await list.getByRole("button", { name: "さらに表示" }).click();
    await expect(list.getByTestId("work-count")).toHaveText(`条件に合う${total}件のうち${Math.min(shown + 20, total)}件を表示しています`);
  }
  await expect(list.getByRole("button", { name: "さらに表示" })).toHaveCount(0);
  await expect(list.getByTestId("work-row").filter({ hasText: `一覧の仕事 ${tag}` })).toHaveCount(32);

  await list.getByLabel("記録", { exact: true }).selectOption("cancelled");
  await list.getByRole("button", { name: "この条件で表示" }).click();
  await expect(list.getByTestId("work-conditions")).toContainText("取消済みのみ");
  const cancelled = list.getByTestId("work-row").filter({ hasText: `一覧の仕事 ${tag}` });
  await expect(cancelled).toHaveCount(2);
  await expect(cancelled.first()).toContainText("活動は有効（時間に含む）");
});

test("Context members page as a deduplicated union; explicit links remain editable when session details fail, and removing both keeps canonical membership", async ({ page }) => {
  test.setTimeout(300_000);
  const day = dayAt(25), name = `大きな文脈 ${tag}`;
  await useSession(page);
  const id = await newContext(page, name, "topic");
  const links: Ref[] = [];
  for (let n = 0; n < 190; n++) {
    const created = await command<{ activity_id: string; refs: Ref[] }>(page, "activity.create", { title: `関連 ${tag} ${n}`, time: { kind: "unknown", local_date: day }, domains: [] });
    links.push(created.refs.find(ref => ref.id === created.activity_id)!);
  }
  const canonical: string[] = [];
  for (let n = 0; n < 15; n++) canonical.push((await newLearning(page, { content: `文脈の学習 ${tag} ${n}`, context: await contextRef(page, id), activity: { title: `文脈の学習 ${tag} ${n}`, time: minutes(day, 5), domains: [] } })).learning_id);
  const extra = await newLearning(page, { content: `追加だけの学習 ${tag}`, activity: { title: `追加だけの学習 ${tag}`, time: minutes(day, 5), domains: [] } });
  const bothRef = (await learning(page, canonical[0])).refs.find(ref => ref.id === canonical[0])!;
  const extraRef = (await learning(page, extra.learning_id)).refs.find(ref => ref.id === extra.learning_id)!;
  const explicit = [...links, bothRef, extraRef];
  await command(page, "context.set_records", { context_id: id, records: explicit, expected_revisions: [await contextRef(page, id), ...explicit] });
  const read = await contextOf(page, id);
  expect(read).toMatchObject({ records_total_count: 206, records_has_more: true });
  expect(read.records).toHaveLength(200);

  // The membership flag remains authoritative even when a member's own detail cannot be read.
  await page.route(url => url.pathname === "/api/lp2/learning" && url.searchParams.get("id") === extra.learning_id,
    route => route.fulfill({ status: 503, json: { code: "temporarily_unavailable" } }));

  await page.goto(`/records/context/${id}?${tz}`);
  await expect(page.getByTestId("context-total")).toHaveText("206件");
  const members = region(page, "含まれる記録");
  await expect(members.getByTestId("member-count")).toHaveText("含まれる206件のうち30件を表示しています");
  // 200 come with the detail read; the part beyond them is read from its continuation.
  for (let shown = 30; shown < 206; shown += 30) {
    await members.getByRole("button", { name: "さらに表示" }).click();
    await expect(members.getByTestId("member-count")).toHaveText(`含まれる206件のうち${Math.min(shown + 30, 206)}件を表示しています`);
  }
  await expect(members.getByRole("button", { name: "さらに表示" })).toHaveCount(0);
  await expect(members.getByTestId("member-row")).toHaveCount(206);
  await expect(members.locator("[data-testid=member-row][data-membership=canonical]")).toHaveCount(14, { timeout: 30_000 });
  await expect(members.locator("[data-testid=member-row][data-membership=generic]")).toHaveCount(190, { timeout: 30_000 });
  await expect(members.locator(`[data-member-id="${canonical[0]}"]`)).toHaveAttribute("data-membership", "both");
  await expect(members.locator(`[data-member-id="${extra.learning_id}"]`)).toHaveAttribute("data-membership", "added");
  await expect(members.locator(`[data-member-id="${extra.learning_id}"]`)).toContainText("内容を読み込めませんでした");

  await page.getByRole("button", { name: "関連を追加・外す" }).click();
  const editor = region(page, "この文脈で追加した関連を変える");
  await expect(editor.getByRole("heading", { name: "この文脈で追加した関連（192件）" })).toBeVisible({ timeout: 60_000 });
  await expect(editor.getByTestId("canonical-links-readonly")).toContainText("14件");
  const bothChoice = editor.getByTestId("links-choices").locator(`[data-member-id="${canonical[0]}"]`);
  while (await bothChoice.count() === 0) await editor.getByRole("button", { name: "さらに表示", exact: true }).click();
  await bothChoice.getByRole("button", { name: "外す", exact: true }).click();
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(editor.getByTestId("links-confirm")).toContainText("保存後、この文脈で追加した関連は191件です。");
  await editor.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("この文脈で追加した関連を保存しました。記録そのものは変わっていません。")).toBeVisible();
  const after = await allMembers(page, id);
  expect(after).toHaveLength(206);
  expect(after.find(ref => ref.id === canonical[0])).toMatchObject({ added_link: false });
  expect(after.find(ref => ref.id === extra.learning_id)).toMatchObject({ added_link: true });
  await expect(page.getByTestId("context-total")).toHaveText("206件");
  await expect(members.getByTestId("member-count")).toHaveText("含まれる206件のうち30件を表示しています");
  while (await members.locator(`[data-member-id="${canonical[0]}"]`).count() === 0) await members.getByRole("button", { name: "さらに表示", exact: true }).click();
  await expect(members.locator(`[data-member-id="${canonical[0]}"]`)).toHaveAttribute("data-membership", "canonical");
});

test("Contexts are created, corrected and retired by name; the link editor keeps every link beyond the shown part, also a cancelled one, and adds one by name", async ({ page }) => {
  test.setTimeout(180_000);
  const day = dayAt(30), name = `プロジェクト ${tag}`;
  await useSession(page);
  await page.goto(`/manage/contexts?${tz}&kind=project`);
  const create = region(page, "文脈を追加");
  await expect(create.getByLabel("種類")).toHaveValue("project");
  await create.getByLabel("名前").fill(name);
  await create.getByLabel("名前").press("Enter");
  await expect(create.getByText(`「${name}」を追加しました。`)).toBeVisible();
  await create.getByRole("link", { name: "追加した文脈を開く" }).click();
  await expect(page).toHaveURL(/\/records\/context\//);
  const id = await idFrom(page);

  await page.getByRole("button", { name: "訂正する" }).click();
  const correct = region(page, "この文脈を訂正");
  await correct.getByLabel("名前").fill(`${name}（訂正）`);
  await correct.getByText("領域・メモ（任意）").click();
  await correct.getByLabel("仕事", { exact: true }).check();
  await correct.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(correct.getByRole("row", { name: /^領域/ })).toContainText("仕事");
  await correct.getByRole("button", { name: "この内容で訂正" }).click();
  await expect(page.getByText("訂正しました。含まれる記録はそのままです。")).toBeVisible();
  expect((await contextOf(page, id)).context).toMatchObject({ name: `${name}（訂正）`, context_kind: "project", domains: ["work"] });

  const links: (Ref & { title: string })[] = [];
  for (let n = 0; n < 35; n++) {
    const title = `残す関連 ${tag} ${String(n).padStart(2, "0")}`;
    const created = await command<{ activity_id: string; refs: Ref[] }>(page, "activity.create", { title, time: { kind: "unknown", local_date: day }, domains: [] });
    links.push({ ...created.refs.find(ref => ref.id === created.activity_id)!, title });
  }
  await command(page, "context.set_records", { context_id: id, records: links.map(({ type, id: linkId, revision }) => ({ type, id: linkId, revision })), expected_revisions: [await contextRef(page, id), ...links.map(({ type, id: linkId, revision }) => ({ type, id: linkId, revision }))] });
  const cancelled = links[34];
  await command(page, "activity.cancel", { activity_id: cancelled.id, expected_revisions: (await activity(page, cancelled.id)).refs });
  const added = await command<{ activity_id: string }>(page, "activity.create", { title: `追加する関連 ${tag}`, time: { kind: "unknown", local_date: day }, domains: [] });

  await page.reload();
  await page.getByRole("button", { name: "関連を追加・外す" }).click();
  const editor = region(page, "この文脈で追加した関連を変える");
  await expect(editor.getByRole("heading", { name: "この文脈で追加した関連（35件）" })).toBeVisible({ timeout: 60_000 });
  const firstRow = editor.getByTestId("links-choices").locator("li").first();
  await expect(firstRow.locator("strong")).toHaveText(new RegExp(`残す関連 ${tag}`));
  const removedTitle = (await firstRow.locator("strong").textContent())!;
  const removed = links.find(link => link.title === removedTitle)!;
  await firstRow.getByRole("button", { name: "外す" }).click();
  await editor.getByText("活動を追加する").click();
  await editor.getByLabel("期間の始まり").fill(day);
  await editor.getByLabel("期間の終わり").fill(day);
  await editor.getByRole("button", { name: "この期間の活動を表示" }).click();
  await editor.getByRole("button", { name: `「追加する関連 ${tag}」を選ぶ` }).click();
  await editor.getByRole("button", { name: "変更内容を確認" }).click();
  const confirm = editor.getByTestId("links-confirm");
  await expect(confirm).toContainText(`追加する: 追加する関連 ${tag}`);
  await expect(confirm).toContainText(`外す: 活動 ${removedTitle}`);
  await expect(confirm).toContainText("保存後、この文脈で追加した関連は35件です。");
  await confirm.getByRole("button", { name: "この内容で保存" }).click();
  await expect(page.getByText("この文脈で追加した関連を保存しました。")).toBeVisible();
  const after = (await allMembers(page, id)).map(ref => ref.id).sort();
  const expected = [...links.filter(link => link.id !== removed.id).map(link => link.id), added.activity_id].sort();
  expect(after).toEqual(expected);
  if (removed.id !== cancelled.id) expect(after).toContain(cancelled.id);

  await page.getByRole("button", { name: "使用終了にする" }).click();
  await page.getByRole("button", { name: "使用終了にする", exact: true }).click();
  await expect(page.getByTestId("context-retired")).toBeVisible();
  expect((await contextOf(page, id)).context.status).toBe("cancelled");
  expect(await allMembers(page, id)).toHaveLength(35);
  await expect(page.getByRole("button", { name: "関連を追加・外す" })).toHaveCount(0);
});

test("integrated Goal and Procedure links return to their Learning or Context source with the same timezone", async ({ page }) => {
  await useSession(page);
  const linkZone = "America/New_York", linkTz = `tz=${encodeURIComponent(linkZone)}`;
  const goalTitle = `学習から確かめる目標 ${tag}`, procedureTitle = `文脈から確かめる手続き ${tag}`;
  const goal = await command<{ goal_id: string; refs: Ref[] }>(page, "goal.create", { title: goalTitle, goal_kind: "achievement" });
  const procedure = await command<{ procedure_id: string; refs: Ref[] }>(page, "procedure.create", { title: procedureTitle });
  const goalRef = goal.refs.find(ref => ref.id === goal.goal_id)!;
  const studied = await newLearning(page, { content: `目標に結び付いた学習 ${tag}`, goal: goalRef,
    activity: { title: `目標を持つ学習 ${tag}`, time: minutes(dayAt(35), 20), domains: [] } });
  const learningPath = `/records/learning/${studied.learning_id}`, learningReturn = `${learningPath}?${linkTz}`;
  // The incoming return is untrusted; outgoing related links must point back to this local record.
  await page.goto(`${learningReturn}&return=${encodeURIComponent("https://example.invalid/leave")}`);
  const relatedGoal = page.getByTestId("session-goal").getByRole("link", { name: goalTitle, exact: true });
  const goalFromLearning = `/records/goal/${goal.goal_id}?${new URLSearchParams({ tz: linkZone, return: learningReturn })}`;
  await expect(relatedGoal).toHaveAttribute("href", goalFromLearning);
  await relatedGoal.click();
  await expect(page).toHaveURL(url => url.pathname === `/records/goal/${goal.goal_id}` && url.searchParams.get("tz") === linkZone && url.searchParams.get("return") === learningReturn);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(goalTitle);
  const back = page.locator("main a.lp2-back");
  await expect(back).toHaveAttribute("href", learningReturn);
  await back.click();
  await expect(page).toHaveURL(url => url.pathname === learningPath && url.searchParams.get("tz") === linkZone && !url.searchParams.has("return"));
  await expect(page.getByTestId("session-goal")).toContainText(goalTitle);

  const contextId = await newContext(page, `目標と手続きの文脈 ${tag}`, "topic");
  const procedureRef = procedure.refs.find(ref => ref.id === procedure.procedure_id)!;
  await command(page, "context.set_records", { context_id: contextId, records: [goalRef, procedureRef],
    expected_revisions: [await contextRef(page, contextId), goalRef, procedureRef] });
  const contextPath = `/records/context/${contextId}`, contextReturn = `${contextPath}?${linkTz}`;
  await page.goto(contextReturn);
  await expect(page.getByTestId("context-total")).toHaveText("2件");
  for (const [type, id, title] of [["goal", goal.goal_id, goalTitle], ["procedure", procedure.procedure_id, procedureTitle]] as const) {
    const link = page.locator(`[data-testid="member-row"][data-member-id="${id}"]`).getByRole("link", { name: title, exact: true });
    await expect(link).toHaveAttribute("href", `/records/${type}/${id}?${new URLSearchParams({ tz: linkZone, return: contextReturn })}`);
    await link.click();
    await expect(page).toHaveURL(url => url.pathname === `/records/${type}/${id}` && url.searchParams.get("tz") === linkZone && url.searchParams.get("return") === contextReturn);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(title);
    await expect(back).toHaveAttribute("href", contextReturn);
    await back.click();
    await expect(page).toHaveURL(url => url.pathname === contextPath && url.searchParams.get("tz") === linkZone && !url.searchParams.has("return"));
    await expect(page.getByTestId("context-total")).toHaveText("2件");
  }
});

test("keyboard and narrow screens: focus moves into and back out of a correction, ids are unique, and nothing overflows at 1440/390/360", async ({ page }) => {
  test.setTimeout(180_000);
  const day = dayAt(40), long = "あ".repeat(80);
  await useSession(page);
  const contextId = await newContext(page, `とても長い名前の文脈がはみ出さないことを確かめる ${tag} ${long}`);
  const materialId = (await newMaterial(page, { title: `とても長い教材名 ${tag} ${long}`, unit_kind: "custom", unit_label: "レッスン", total_quantity: 12, url: `https://example.invalid/${"path/".repeat(30)}` })).material_id;
  const recorded = await newWork(page, { content: `長い内容 ${tag} ${long}${long}`, project: await contextRef(page, contextId), activity: { title: `とても長い仕事のタイトル ${tag} ${long}`, time: minutes(day, 45), domains: [] } });
  const studied = await newLearning(page, { content: `長い学習 ${tag} ${long}`, material: await materialRef(page, materialId), progress_value: 3, activity: { title: `とても長い学習のタイトル ${tag} ${long}`, time: minutes(day, 30), domains: [] } });
  const pages: [string, string][] = [
    [`/domains/work?${tz}`, "work"], [`/domains/learning?${tz}`, "learning"], [`/records/work/${recorded.work_id}?${tz}`, "work-detail"], [`/records/learning/${studied.learning_id}?${tz}`, "learning-detail"],
    [`/records/learning-material/${materialId}?${tz}`, "material"], [`/manage/contexts?${tz}`, "contexts"], [`/records/context/${contextId}?${tz}`, "context"],
  ];
  for (const [width, height] of [[1440, 900], [390, 844], [360, 740]] as const) {
    await page.setViewportSize({ width, height });
    for (const [path, name] of pages) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByText("読み込んでいます…")).toHaveCount(0, { timeout: 30_000 });
      await expectUniqueIds(page, `${name} ${width}`);
      await expectNoHorizontalOverflow(page, `${name} ${width}`);
    }
    await page.goto(`/records/learning/${studied.learning_id}?${tz}`);
    await page.getByRole("button", { name: "訂正する" }).click();
    await expectUniqueIds(page, `learning correction ${width}`);
    await expectNoHorizontalOverflow(page, `learning correction ${width}`);
  }

  // Keyboard: open the correction, focus lands on its heading; leaving it returns to the trigger.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/records/work/${recorded.work_id}?${tz}`);
  await expect(page.getByTestId("session-activity-time")).toContainText("45分");
  await page.getByRole("button", { name: "訂正する" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "この仕事の記録を訂正" })).toBeFocused();
  await page.getByRole("button", { name: "訂正をやめる" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "訂正する" })).toBeFocused();
  // A required content left empty is named in place and focused, without sending anything.
  const sent: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands") sent.push(request.postData() ?? ""); });
  await page.getByRole("button", { name: "訂正する" }).click();
  await page.getByLabel("仕事の内容").fill("   ");
  await page.getByRole("button", { name: "変更内容を確認" }).click();
  await expect(page.getByText("内容を入力してください。")).toBeVisible();
  await expect(page.getByLabel("仕事の内容")).toBeFocused();
  expect(sent).toHaveLength(0);
});

test("one Activity shared by Work and Learning is corrected from either screen: both show the corrected time and one revision step, counted once", async ({ page }) => {
  const day = dayAt(45);
  await useSession(page);
  const recorded = await newWork(page, { content: `共有の仕事 ${tag}`, activity: { title: `共有の活動 ${tag}`, time: minutes(day, 45), domains: [] } });
  const attached = await command<{ learning_id: string; activity_id: string }>(page, "learning.attach", { material: null, context: null, task: null, goal: null, content: `共有の学習 ${tag}`, understanding_note: null, progress_value: null,
    activity: (await activity(page, recorded.activity_id)).refs.find(ref => ref.id === recorded.activity_id) });
  expect(attached.activity_id).toBe(recorded.activity_id);
  const workPath = `/records/work/${recorded.work_id}`, learningPath = `/records/learning/${attached.learning_id}`;
  /** The time text a session screen shows for its Activity (drafts.ts describeTime for a duration). */
  const expectShown = async (path: string, text: string) => { await page.goto(`${path}?${tz}`); await expect(page.getByTestId("session-activity-time")).toHaveText(text); };
  const shownFor = (label: string) => `${jp(day)} 時間だけ ${label}（時刻なし）`;
  /** Corrects only the shared Activity's minutes from the session screen at path. */
  const correctMinutes = async (path: string, family: string, value: number) => {
    await page.goto(`${path}?${tz}`);
    await page.getByRole("button", { name: "訂正する" }).click();
    const card = region(page, `この${family}の記録を訂正`);
    await card.getByLabel("活動のタイトル・時間・領域も訂正する").check();
    await card.getByLabel("かかった時間（分）").fill(String(value));
    await card.getByRole("button", { name: "変更内容を確認" }).click();
    await card.getByRole("button", { name: "この内容で訂正" }).click();
    await expect(page.getByRole("status").filter({ hasText: "訂正しました。表示は保存された内容です。" })).toBeVisible();
  };
  // The day may hold other runs' records: compare this day's whole summary before and after each correction.
  const daySummary = () => api<{ records: Ref[]; totals: { recorded_count: number; duration_only_minutes: number } }>(page, `/api/lp2/time-summary?from=${day}&to=${day}&${tz}`);
  const ids = (body: { records: Ref[] }) => body.records.map(ref => ref.id).sort();
  const before = await daySummary(), start = (await activity(page, recorded.activity_id)).activity.revision;
  await expectShown(workPath, shownFor("45分"));
  await expectShown(learningPath, shownFor("45分"));

  await correctMinutes(workPath, "仕事", 60);
  let shared = await activity(page, recorded.activity_id);
  expect(shared.activity.time).toEqual(minutes(day, 60));
  expect(shared.activity.revision).toBe(start + 1);
  expect((await learning(page, attached.learning_id)).activity.activity).toMatchObject({ id: recorded.activity_id, time: minutes(day, 60), revision: start + 1 });
  await expectShown(workPath, shownFor("1時間"));
  await expectShown(learningPath, shownFor("1時間"));
  let after = await daySummary();
  expect(ids(after)).toEqual(ids(before));
  expect(after.totals).toMatchObject({ recorded_count: before.totals.recorded_count, duration_only_minutes: before.totals.duration_only_minutes + 15 });

  await correctMinutes(learningPath, "学習", 30);
  shared = await activity(page, recorded.activity_id);
  expect(shared.activity.time).toEqual(minutes(day, 30));
  expect(shared.activity.revision).toBe(start + 2);
  expect((await work(page, recorded.work_id)).activity.activity).toMatchObject({ id: recorded.activity_id, time: minutes(day, 30), revision: start + 2 });
  await expectShown(learningPath, shownFor("30分"));
  await expectShown(workPath, shownFor("30分"));
  after = await daySummary();
  expect(ids(after)).toEqual(ids(before));
  expect(after.totals).toMatchObject({ recorded_count: before.totals.recorded_count, duration_only_minutes: before.totals.duration_only_minutes - 15 });
  expect([...shared.activity.domains].sort()).toEqual(["learning", "work"]);
});
