import { writeFileSync } from "node:fs";
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { activate, measure, type Counts } from "./burden";
import sampleFile from "./fixtures/acquisition-samples-v1.json";

/*
 * #109 評価手順（docs/refactoring/acquisition-routes-design-20261020.md「精度・訂正時間・操作負担の評価手順」）を、固定合成
 * サンプル acquisition-samples-v1 で現在の入口（手入力・短文・JSONファイル・決済CSV）について測る。合否の下限は未決なので、
 * この試験は測定が最後まで行えたことだけを確かめ、値は結果のJSON（出力先の acquisition-v1-*.json と添付）に記録する。
 *
 * 操作する人の方針（どのサンプルにも同じ規則を当てる）:
 * - 確認画面で候補と正解を比べ、確認画面で直せる差（購入の明細の名前・金額・数量、決済の購入の支出と口座、候補のない原文の
 *   品目と金額）だけを直して反映する。直せない差（購入の内容・日付・明細の数・単位・支払額、活動・食事、種類の違い、請求・
 *   返金）は候補の反映を中止し、その出来事の手入力の基準と同じ操作で入れ直す（代替）。入れ直す手段がなければ中止だけで終える。
 * - 正解が「記録なし」のもの: 再送は確認待ちに新しい項目がないことを確かめて終える。新しい版は既存の記録と照合済みにする。
 *   手入力と重なる観測は中止する。未知の取引内容は確認待ちに残す。
 * - 別の画面へ移るとき（代替で取込画面・家計の画面へ）はURLを開く（page.goto）。画面遷移に数え、メニューの操作は数えない。
 */

type Day = string;
type Purchase = { title: string; purchased_on: Day | null; paid_total?: number | null; lines: { name: string; unit: string; quantity: number | null; amount: number }[] };
type Activity = { title: string | null; activity_kind: string; time: { kind: string; start?: string; end?: string; timezone?: string; local_date?: string; duration_minutes?: number } };
type Food = { title: string; occurred_on: Day | null; items: { description?: string; quantity: number | null; unit?: string }[] };
type Answer =
  | { kind: "purchase"; content: Purchase } | { kind: "activity"; content: Activity } | { kind: "food"; content: Food }
  | { kind: "payment"; amount: number; paid_on: Day | null; target: string }
  | { kind: "none"; reason: string; uncovered?: Day; stays_waiting?: boolean }
  | { family: "refund"; target: string; amount: number }
  | { family: "bill"; title: string; amount: number; due_on: Day; match?: { target: string; amount: number } };
type Setup = { key: string; kind: "purchase" | "expense" | "activity"; title: string; purchased_on?: Day; occurred_on?: Day; amount?: number; time?: Activity["time"] };
type Event = { id: string; proposal: string; scene: string; setup?: Setup[]; answer: Answer[]; expected: Partial<Record<RecordKind, number>> };
type FinanceStep = { operation: "post" | "refund" | "bill" | "match"; target?: string; amount: string; paid_on?: Day; title?: string; due_on?: Day };
type Input = {
  kind?: "purchase" | "activity" | "food"; title?: string; date?: Day; amount?: string; quantity?: string; minutes?: string; text?: string;
  name?: string; rows?: { external_id: string; revision: string; candidate: Candidate }[]; lines?: string[]; steps?: FinanceStep[];
};
type Route = "manual" | "short_text" | "json_file" | "payment_csv" | "finance_manual";
type Sample = { id: string; event: string; route: Route; division: string; prior?: string; input: Input };
type Candidate = { kind: string; content?: Record<string, unknown>; amount?: number; paid_on?: Day | null };
const recordKinds = ["purchase", "transaction", "account_posting", "activity", "food", "bill"] as const;
type RecordKind = typeof recordKinds[number];
const recordType: Record<string, RecordKind> = { purchase: "purchase", transaction: "transaction", account_posting: "account_posting", activity: "activity", food_entry: "food", finance_bill: "bill" };
type Ref = { id: string; type: string; revision: number };

const set = sampleFile as unknown as { version: string; events: Event[]; samples: Sample[] };
const confirmationKinds = ["ingestion.apply", "ingestion.link", "ingestion.reject", "finance.transaction.post", "finance.bill.save", "finance.bill.match", "transaction.refund"];
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
const dayAt = (time: number) => new Date(time).toISOString().slice(0, 10);
const dayMs = 86400000;
/** Replaces {tag}, {D} and {D+n} in every string of a sample or event: the only per-run changes the procedure allows. */
function fill<T>(value: T, tag: string, base: number): T {
  return JSON.parse(JSON.stringify(value).replace(/\{tag\}/g, tag).replace(/\{D(?:\+(\d+))?\}/g, (_, n) => dayAt(base + Number(n ?? 0) * dayMs))) as T;
}
const normalizeText = (value: unknown) => typeof value === "string" ? value.normalize("NFKC").replace(/\s+/g, "").toLowerCase() : value;
const same = (a: unknown, b: unknown) => {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  return normalizeText(a) === normalizeText(b);
};
const sameInstant = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" ? Date.parse(a) === Date.parse(b) : (a ?? null) === (b ?? null);
/** An interval's timezone is compared as the exact zone name; its start and end as instants (the offset a reader prints may differ). */
const sameExactly = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/* ---------- accuracy: the candidate before review against the answer, field by field (procedure 「判定と指標」) ---------- */
type FieldResult = { field: string; answer: unknown; candidate: unknown; result: "match" | "mismatch" | "miss" | "guess" | "unknown_kept" | "extra" };
function compareField(field: string, answer: unknown, candidate: unknown, equal = same): FieldResult {
  const a = answer ?? null, c = candidate ?? null;
  if (a === null && c === null) return { field, answer: a, candidate: c, result: "unknown_kept" };
  if (a === null) return { field, answer: a, candidate: c, result: "guess" };
  if (c === null) return { field, answer: a, candidate: c, result: "miss" };
  return { field, answer: a, candidate: c, result: equal(a, c) ? "match" : "mismatch" };
}
function answerFields(answer: Answer): [string, unknown, ((a: unknown, b: unknown) => boolean)?][] {
  if (!("kind" in answer)) return [];
  if (answer.kind === "purchase") {
    const c = answer.content;
    // paid_total is compared only where the answer or the candidate has one: absent means "the lines' total", not "unknown".
    return [["purchased_on", c.purchased_on], ["title", c.title], ...(c.paid_total !== undefined ? [["paid_total", c.paid_total] as [string, unknown]] : []),
      ...c.lines.flatMap((l, i) => [[`lines[${i}].name`, l.name], [`lines[${i}].amount`, l.amount], [`lines[${i}].quantity`, l.quantity], [`lines[${i}].unit`, l.unit]] as [string, unknown][])];
  }
  if (answer.kind === "payment") return [["amount", answer.amount], ["paid_on", answer.paid_on]];
  if (answer.kind === "activity") {
    const c = answer.content, t = c.time;
    return [["title", c.title], ["activity_kind", c.activity_kind], ["time.kind", t.kind],
      ...(t.kind === "interval" ? [["time.start", t.start, sameInstant], ["time.end", t.end, sameInstant], ["time.timezone", t.timezone, sameExactly]] as [string, unknown, (a: unknown, b: unknown) => boolean][] : [["time.local_date", t.local_date], ...(t.kind === "duration" ? [["time.duration_minutes", t.duration_minutes] as [string, unknown]] : [])] as [string, unknown][])];
  }
  if (answer.kind === "food") {
    const c = answer.content;
    return [["title", c.title], ["occurred_on", c.occurred_on], ...c.items.flatMap((item, i) => [[`items[${i}].description`, item.description], [`items[${i}].quantity`, item.quantity], [`items[${i}].unit`, item.unit]] as [string, unknown][])];
  }
  return [];
}
function candidateValue(candidate: Candidate | null, field: string): unknown {
  if (!candidate) return null;
  const root: Record<string, unknown> = candidate.kind === "payment" ? candidate as Record<string, unknown> : candidate.content ?? {};
  let value: unknown = root;
  for (const part of field.split(/[.[\]]+/).filter(Boolean)) value = value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined;
  return value ?? null;
}
/** Fields the candidate carries beyond the answer (extra lines or items): counted against precision. */
function extraFields(answer: Answer, candidate: Candidate | null): FieldResult[] {
  if (!candidate || !("kind" in answer) || candidate.kind !== answer.kind) return [];
  const list = answer.kind === "purchase" ? ["lines", answer.content.lines.length, ["name", "amount", "quantity", "unit"]] as const : answer.kind === "food" ? ["items", answer.content.items.length, ["description", "quantity", "unit"]] as const : null;
  if (!list) return [];
  const rows = (candidate.content?.[list[0]] as Record<string, unknown>[] | undefined) ?? [];
  return rows.slice(list[1]).flatMap((row, i) => list[2].filter(key => row[key] !== null && row[key] !== undefined).map(key => ({ field: `${list[0]}[${list[1] + i}].${key}`, answer: null, candidate: row[key], result: "extra" as const })));
}
type Accuracy = { kind: string; represented: boolean; type_match: boolean | null; fields: FieldResult[]; amount_match: boolean | null; date_match: boolean | null };
const amountOf = (kind: string, value: Record<string, unknown> | null | undefined, payment?: number | null): number | null => {
  if (kind === "payment") return payment ?? null;
  if (kind !== "purchase" || !value) return null;
  const lines = value.lines as { amount: number }[] | undefined;
  return value.paid_total !== undefined && value.paid_total !== null ? Number(value.paid_total) : lines ? lines.reduce((n, l) => n + Number(l.amount), 0) : null;
};
function dateOf(kind: string, value: Record<string, unknown> | null | undefined, payment?: Day | null): unknown {
  if (kind === "payment") return payment ?? null;
  if (!value) return null;
  if (kind === "purchase") return value.purchased_on ?? null;
  if (kind === "food") return value.occurred_on ?? null;
  if (kind === "activity") { const t = value.time as Activity["time"]; return t.kind === "interval" ? `${Date.parse(t.start!)}/${Date.parse(t.end!)}/${t.timezone}` : t.local_date ?? null; }
  return null;
}
function accuracy(answer: Answer, candidate: Candidate | null): Accuracy | null {
  if ("kind" in answer && answer.kind === "none") return null;
  if (!("kind" in answer)) return { kind: answer.family, represented: false, type_match: null, fields: [], amount_match: null, date_match: null };
  const typeMatch = candidate?.kind === answer.kind;
  // A wrong kind (or no candidate at all) counts every answer field that has a value as a wrong value, in precision and
  // recall alike (procedure: 種類が違うサンプルでは、項目をすべて不一致に数える; recall is over 正解に値がある項目). An answer
  // field that is unknown counts in neither and not as a kept unknown: guesses and kept unknowns apply only to a matching kind.
  const fields = answerFields(answer).filter(([, value]) => typeMatch || (value ?? null) !== null).map(([field, value, equal]): FieldResult => typeMatch ? compareField(field, value, candidateValue(candidate, field), equal) : { field, answer: value, candidate: candidate ? candidateValue(candidate, field) : null, result: "mismatch" });
  if (typeMatch) for (const extra of extraFields(answer, candidate)) fields.push(extra);
  if (typeMatch && answer.kind === "purchase" && answer.content.paid_total === undefined && candidate?.content?.paid_total !== undefined && candidate.content.paid_total !== null) fields.push({ field: "paid_total", answer: null, candidate: candidate.content.paid_total, result: "guess" });
  const answerValue = answer.kind === "payment" ? null : answer.content as unknown as Record<string, unknown>;
  const candidateContent = typeMatch && candidate?.kind !== "payment" ? candidate?.content : null;
  const amount = answer.kind === "purchase" || answer.kind === "payment" ? typeMatch && amountOf(answer.kind, candidateContent, candidate?.amount) === amountOf(answer.kind, answerValue, answer.kind === "payment" ? answer.amount : null) : null;
  const answerDate = dateOf(answer.kind, answerValue, answer.kind === "payment" ? answer.paid_on : null), candidateDate = typeMatch ? dateOf(answer.kind, candidateContent, candidate?.paid_on) : undefined;
  const date = typeMatch ? (answerDate ?? null) === (candidateDate ?? null) : false;
  return { kind: answer.kind, represented: true, type_match: typeMatch, fields, amount_match: amount, date_match: date };
}

/* ---------- what the browser sent and was answered during one sample ---------- */
type Sent = { kind: string; payload: Record<string, unknown>; status: number; body: Record<string, unknown> | null };
function recorder(page: Page) {
  const sent: Sent[] = [];
  const pending: Promise<void>[] = [];
  const onResponse = (response: Response) => {
    const request = response.request();
    if (request.method() !== "POST" || new URL(response.url()).pathname !== "/api/lp2/commands") return;
    pending.push((async () => { let body: Record<string, unknown> | null = null; try { body = await response.json(); } catch { body = null; } const data = request.postDataJSON() as { kind: string; payload: Record<string, unknown> }; sent.push({ kind: data.kind, payload: data.payload, status: response.status(), body }); })());
  };
  page.on("response", onResponse);
  return { sent, async settle() { await Promise.all(pending); }, async stop() { page.off("response", onResponse); await Promise.all(pending); } };
}
async function sending(page: Page, kind: string, action: () => Promise<void>) {
  const answered = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/lp2/commands" && response.request().postDataJSON()?.kind === kind);
  answered.catch(() => undefined);
  await action();
  const response = await answered;
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200);
  return response.json() as Promise<Record<string, unknown>>;
}

/* ---------- the run: one test per condition ---------- */
const conditions = [[1440, false], [360, false], [1440, true]] as const;
for (const [width, keyboard] of conditions) test(`acquisition samples v1: burden, correction and accuracy on the current entry points (${width}px, ${keyboard ? "keyboard" : "pointer"})`, async ({ page }) => {
  test.setTimeout(3 * 3600_000);
  page.setDefaultTimeout(60_000);
  await page.setViewportSize({ width, height: 1000 });
  const login = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } }); expect(login.status()).toBe(200);
  const only = (process.env.LP2_ACQUISITION_SAMPLES ?? "").split(",").filter(Boolean);
  const samples = set.samples.filter(s => !only.length || only.includes(s.id));
  const events = new Map(set.events.map(e => [e.id, e]));
  const tag = crypto.randomUUID().slice(0, 8);
  // Every sample run gets its own unused 20-day block (no record of any kind in it), so no sample meets another's records.
  const blockDays = 20, latest = Date.UTC(2199, 11, 31);
  let base = 0;
  for (let attempt = 0; attempt < 20 && !base; attempt++) {
    const candidate = Date.UTC(2100, 0, 1) + Math.floor(Math.random() * 30000) * dayMs;
    if (candidate + samples.length * blockDays * dayMs > latest) continue;
    let free = true;
    for (let i = 0; i < samples.length && free; i++) {
      const from = dayAt(candidate + i * blockDays * dayMs), to = dayAt(candidate + ((i + 1) * blockDays - 1) * dayMs);
      free = !(await read<{ items: unknown[] }>(page, `/api/lp2/search?from=${from}&to=${to}&undated=false&limit=1`)).items.length;
    }
    if (free) base = candidate;
  }
  expect(base, "find unused far-future day blocks no later than 2199-12-31").toBeGreaterThan(0);
  const account = await command<{ id: string }>(page, "finance.account.save", { expected_revisions: [], name: `計測口座-${tag}`, initial_amount: null, initial_on: null });
  const dialogs: string[] = [];
  let current = "cross-document-check";
  page.on("dialog", dialog => { dialogs.push(`${current}: ${dialog.type()} ${dialog.message()}`); void dialog.accept(); });
  const results: Record<string, unknown>[] = [];
  const failures: string[] = [];

  // The helper counts across a full page load: a field typed on one document and a button pressed after page.goto are both kept.
  await page.goto("/capture");
  const crossing = await measure(page, "cross-document-check.json", [], async () => {
    // The date alone is not unsaved input on /capture, so leaving asks nothing.
    await page.getByLabel("日付（不明なら空欄）", { exact: true }).fill(dayAt(base));
    await page.goto("/records/review");
    await activate(page.locator("details").filter({ hasText: "取得した記録すべて" }).locator("summary"), keyboard);
  });
  expect(crossing).toMatchObject({ input_fields: 1, page_transitions: 1, activations: ["取得した記録すべて（反映済み・中止を含む）"] });

  for (const [index, sample] of samples.entries()) {
    const day = base + index * blockDays * dayMs;
    // {tag} is this sample run's own suffix, so setup records of different samples never share a name in a list.
    const sampleTag = `${tag}${index.toString(36)}`;
    const s = fill(sample, sampleTag, day), event = fill(events.get(s.event)!, sampleTag, day);
    current = s.id;
    try { results.push(await runSample(page, s, event, { tag: sampleTag, accountName: `計測口座-${tag}`, day, account: account.id, keyboard, samples: set.samples, events })); }
    catch (error) { failures.push(`${s.id}: ${String(error).slice(0, 400)}`); results.push({ sample: s.id, error: String(error).slice(0, 2000) }); }
  }
  const summary = { version: set.version, condition: { width, keyboard }, tag, base_day: dayAt(base), dialogs, failures, results, aggregates: aggregate(results) };
  const name = `acquisition-v1-${width}-${keyboard ? "keyboard" : "pointer"}.json`;
  writeFileSync(test.info().outputPath(name), JSON.stringify(summary, null, 2));
  await test.info().attach(name, { body: JSON.stringify(summary, null, 2), contentType: "application/json" });
  console.log(JSON.stringify({ condition: name, failures, aggregates: summary.aggregates }));
  expect(failures, "every sample was measured to its end").toEqual([]);
});

type Context = { tag: string; accountName: string; day: number; account: string; keyboard: boolean; samples: Sample[]; events: Map<string, Event> };
type Targets = Map<string, { purchase_id?: string; transaction_id: string; title: string } | { activity_id: string }>;
type Segment = { name: "route" | "review" | "alternative"; counts: Counts };

async function runSample(page: Page, sample: Sample, event: Event, context: Context) {
  const { tag } = context;
  const connectionName = `取込計測-${tag}-${sample.id}`;
  const connection = sample.route === "finance_manual" ? null : await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: connectionName, method: sample.route === "json_file" || sample.route === "payment_csv" ? "file" : "manual", authorized: true, auto_apply: false, external_send: false });
  const targets: Targets = new Map();
  for (const setup of event.setup ?? []) {
    if (setup.kind === "purchase") {
      const created = await command<{ purchase_id: string; transaction_id: string }>(page, "purchase.create", { title: setup.title, purchased_on: setup.purchased_on, lines: [{ name: setup.title, unit: "個", product_kind: "material", quantity: 1, amount: setup.amount, domains: [], stock_effect: "none" }] });
      targets.set(setup.key, { ...created, title: setup.title });
    } else if (setup.kind === "expense") {
      const created = await command<{ id: string }>(page, "finance.transaction.create", { expected_revisions: [], kind: "expense", title: setup.title, occurred_on: setup.occurred_on, amount: setup.amount, postings: [], allocations: [] });
      targets.set(setup.key, { transaction_id: created.id, title: setup.title });
    } else targets.set(setup.key, { activity_id: (await command<{ activity_id: string }>(page, "activity.create", { title: setup.title, activity_kind: "generic", time: setup.time, domains: [] })).activity_id });
  }
  const operator = new Operator(page, sample, event, context, connectionName, targets);
  const log = recorder(page);
  if (sample.prior) {
    const prior = fill(context.samples.find(s => s.id === sample.prior)!, tag, context.day);
    await new Operator(page, prior, fill(context.events.get(prior.event)!, tag, context.day), context, connectionName, targets, true).priorRun();
  }
  // What the prior run sent is setup: its records already exist when the measured run starts.
  await log.settle();
  const priorSent = log.sent.length;
  let segments: Segment[] = [];
  try { segments = await operator.run(); } finally { await log.stop(); }
  const sent = log.sent.slice(priorSent);
  const receives = sent.filter(x => x.kind === "ingestion.receive" && x.status === 200);
  // The route's own receives come first (one per file row); a later receive is the alternative manual entry.
  const routeReceives = operator.refused ? [] : receives.filter(x => x.payload.connection_id === connection?.id).slice(0, operator.rows);
  // Created records: answered refs at revision 1 that are not the sample's own setup records (a Command also returns the
  // unchanged refs it checked, such as the purchase a refund belongs to).
  const existing = new Set([...targets.values()].flatMap(t => Object.values(t) as string[]).concat(log.sent.slice(0, priorSent).flatMap(x => ((x.body?.refs as Ref[] | undefined) ?? []).map(r => r.id))));
  const created = new Map<RecordKind, string[]>(recordKinds.map(k => [k, []]));
  for (const x of sent) if (x.status === 200) for (const ref of (x.body?.refs as Ref[] | undefined) ?? []) { const kind = recordType[ref.type]; if (kind && ref.revision === 1 && !existing.has(ref.id) && !created.get(kind)!.includes(ref.id)) created.get(kind)!.push(ref.id); }
  const counts = Object.fromEntries(recordKinds.map(k => [k, created.get(k)!.length])) as Record<RecordKind, number>;
  const expected = Object.fromEntries(recordKinds.map(k => [k, event.expected[k] ?? 0])) as Record<RecordKind, number>;
  const content = await verify(page, event, created, targets, context, connection?.id ?? null, routeReceives);
  const countsMatch = recordKinds.every(k => counts[k] === expected[k]);
  const duplicates = recordKinds.reduce((n, k) => n + Math.max(0, counts[k] - expected[k]), 0);
  const invariants = [
    ...(routeReceives.some(x => (x.payload.candidate as Candidate | null)?.kind === "payment") && counts.transaction > 0 ? ["決済の候補から新しい支出ができた"] : []),
    ...(event.answer.some(a => "family" in a && a.family === "bill") && sent.some(x => x.kind === "ingestion.apply" && x.status === 200 && (x.body?.refs as Ref[] | undefined)?.some(r => r.type === "transaction")) ? ["請求の原文から支出ができた"] : []),
    ...(sample.prior && duplicates > 0 ? ["再送・再書出しで記録が増えた"] : []),
    ...(event.answer.some(a => "kind" in a && a.kind === "none" && a.uncovered) && (content.coverageClaimed || recordKinds.some(k => counts[k] > 0)) ? ["空応答の期間を記録した、または取得済みと示した"] : []),
  ];
  const ok = countsMatch && content.ok;
  const outcome = !ok || invariants.length ? "誤り" : operator.alternative ? "代替" : operator.corrected ? "訂正後に一致" : "一致";
  const sum = (list: Segment[]) => list.reduce((n, s) => ({ input_fields: n.input_fields + s.counts.input_fields, choice_fields: n.choice_fields + s.counts.choice_fields, confirmations: n.confirmations + s.counts.confirmations, page_transitions: n.page_transitions + s.counts.page_transitions, activations: [...n.activations, ...s.counts.activations], elapsed_ms: n.elapsed_ms + s.counts.elapsed_ms }), { input_fields: 0, choice_fields: 0, confirmations: 0, page_transitions: 0, activations: [] as string[], elapsed_ms: 0 });
  const burden = sum(segments), correction = segments.some(x => x.name === "review") ? sum(segments.filter(x => x.name === "review")) : null;
  const units = sample.route === "payment_csv" || sample.route === "json_file" ? Math.max(1, sample.input.rows?.length ?? (sample.input.lines?.length ?? 2) - 1) : sample.input.steps?.filter(x => x.operation === "post").length || 1;
  const candidates = routeReceives.map(x => x.payload.candidate as Candidate | null);
  const answers = event.answer;
  const accuracies = sample.route === "manual" || sample.route === "finance_manual" ? [] : answers.map((answer, i) => accuracy(answer, sample.route === "json_file" && sample.input.rows?.length === 0 ? null : candidates[i] ?? null)).filter(Boolean);
  // Saves are the receive Commands; confirmations are the decisions that settle facts (apply, link, reject, household saves).
  const saves = sent.filter(x => x.kind === "ingestion.receive").length;
  // A sample with a waiting item left over (unknown payment, abandoned candidate) is cancelled now, outside the measurement.
  if (connection) for (const item of (await read<{ items: { id: string; ref: Ref; connection_id: string }[] }>(page, `/api/lp2/ingestion?state=needs_review&limit=100`)).items.filter(i => i.connection_id === connection.id))
    await command(page, "ingestion.reject", { source_item_id: item.id, expected_revisions: [item.ref] });
  return {
    sample: sample.id, event: event.id, proposal: event.proposal, scene: event.scene, route: sample.route, division: sample.division,
    outcome, reached_review: correction !== null, alternative: operator.alternative, corrected: operator.corrected, operator_notes: operator.notes,
    records: { created: counts, expected, content: content.notes, duplicates, misjoins: content.misjoins, missed: content.missed }, invariants,
    burden: { ...burden, saves, units, continuation_clicks: burden.activations.filter(a => /続き/.test(a)).length, segments: segments.map(x => ({ name: x.name, ...x.counts })) },
    correction, accuracy: accuracies, candidates,
    commands: Object.entries(sent.reduce<Record<string, number>>((n, x) => ({ ...n, [x.kind]: (n[x.kind] ?? 0) + 1 }), {})).map(([kind, count]) => ({ kind, count })),
  };
}

/** Reads back what was created and compares it with the answer; also the coverage and waiting state the "none" answers name. */
async function verify(page: Page, event: Event, created: Map<RecordKind, string[]>, targets: Targets, context: Context, connection: string | null, receives: Sent[]) {
  const notes: string[] = []; let ok = true, misjoins = 0, missed = 0, coverageClaimed = false;
  const fail = (note: string) => { ok = false; notes.push(note); };
  const purchases = [...created.get("purchase")!], activities = [...created.get("activity")!], foods = [...created.get("food")!], postings = [...created.get("account_posting")!], bills = [...created.get("bill")!];
  const transactions = [...created.get("transaction")!];
  for (const answer of event.answer) {
    if ("kind" in answer && answer.kind === "purchase") {
      const id = purchases.shift(); if (!id) { fail("購入がない"); continue; }
      const facts = await read<{ purchase: { title: string; purchased_on: string | null }; lines: { name: string; unit: string; quantity: number | null; amount: number; status: string }[]; transactions: { kind: string; amount: number; status: string }[] }>(page, `/api/lp2/purchases?id=${id}`);
      const lines = facts.lines.filter(l => l.status === "active"), c = answer.content;
      const paid = facts.transactions.find(t => t.kind === "expense" && t.status === "active")?.amount;
      const want = c.paid_total ?? c.lines.reduce((n, l) => n + l.amount, 0);
      if (!same(facts.purchase.title, c.title)) fail(`購入の内容 ${facts.purchase.title}`);
      if ((facts.purchase.purchased_on ?? null) !== (c.purchased_on ?? null)) fail(`購入日 ${facts.purchase.purchased_on}`);
      if (Number(paid) !== want) fail(`支出 ${paid}`);
      if (lines.length !== c.lines.length) fail(`明細の数 ${lines.length}`);
      // The stored lines are compared as a set: a purchase keeps no line order (the candidate's order is compared for accuracy).
      const left = [...lines];
      for (const l of c.lines) { const at = left.findIndex(got => same(got.name, l.name) && same(got.unit, l.unit) && same(got.amount, l.amount) && same(got.quantity, l.quantity)); if (at < 0) fail(`明細 ${l.name} がない`); else left.splice(at, 1); }
      for (const got of left) fail(`余分な明細 ${got.name}/${got.unit}/${got.quantity}/${got.amount}`);
    } else if ("kind" in answer && answer.kind === "activity") {
      const id = activities.shift(); if (!id) { fail("活動がない"); continue; }
      const { activity } = await read<{ activity: Activity }>(page, `/api/lp2/activities?id=${id}`);
      for (const [field, value, equal] of answerFields(answer)) if (!(equal ?? same)(value, candidateValue({ kind: "activity", content: activity as unknown as Record<string, unknown> }, field))) fail(`活動の${field}`);
    } else if ("kind" in answer && answer.kind === "food") {
      const id = foods.shift(); if (!id) { fail("食事がない"); continue; }
      const entry = await read<Record<string, unknown>>(page, `/api/lp2/food?id=${id}`);
      for (const [field, value] of answerFields(answer)) if (!same(value, candidateValue({ kind: "food", content: entry }, field))) fail(`食事の${field}`);
    } else if ("kind" in answer && answer.kind === "payment") {
      const target = targets.get(answer.target) as { transaction_id: string };
      const view = await read<{ items: { postings: { id: string; account_id: string; direction: string; amount: number | string; paid_on: string | null; status: string }[] }[] }>(page, `/api/lp2/finance?kind=transactions&status=all&id=${target.transaction_id}`);
      const own = view.items[0].postings.filter(p => postings.includes(p.id));
      const match = own.find(p => Number(p.amount) === answer.amount && (p.paid_on ?? null) === (answer.paid_on ?? null) && p.account_id === context.account && p.direction === "out");
      if (!match) { fail(`出金 ${answer.amount}円 ${answer.paid_on} がない`); continue; }
      postings.splice(postings.indexOf(match.id), 1);
    } else if ("family" in answer && answer.family === "refund") {
      const target = targets.get(answer.target) as { transaction_id: string };
      const id = transactions.shift(); if (!id) { fail("返金がない"); continue; }
      const view = await read<{ items: { kind: string; amount: number | string; refund_of: string | null }[] }>(page, `/api/lp2/finance?kind=transactions&status=all&id=${id}`);
      const t = view.items[0];
      if (!(t.kind === "refund" && Number(t.amount) === answer.amount && t.refund_of === target.transaction_id)) fail(`返金 ${t.kind} ${t.amount}`);
    } else if ("family" in answer && answer.family === "bill") {
      const id = bills.shift(); if (!id) { fail("請求がない"); continue; }
      const view = await read<{ items: { title: string; amount: number | string; due_on: string | null; state: string; matches?: { transaction_id: string; amount: number | string; status: string }[] }[] }>(page, `/api/lp2/finance?kind=bills&status=all&id=${id}`);
      const bill = view.items[0];
      if (!(same(bill.title, answer.title) && Number(bill.amount) === answer.amount && bill.due_on === answer.due_on && bill.state === "open")) fail(`請求 ${bill.title}/${bill.amount}/${bill.due_on}`);
      const matches = (bill.matches ?? []).filter(m => m.status === "active");
      if (answer.match) {
        const target = targets.get(answer.match.target) as { transaction_id: string };
        if (!(matches.length === 1 && matches[0].transaction_id === target.transaction_id && Number(matches[0].amount) === answer.match.amount)) fail("請求と支払の照合");
      } else if (matches.length) fail("余分な照合");
    } else if ("kind" in answer && answer.kind === "none") {
      if (answer.uncovered && connection) {
        const coverage = (await read<{ items: { observed_from: string | null; observed_to: string | null; received_count: number }[] }>(page, `/api/lp2/ingestion?kind=coverage&connection_id=${connection}&limit=1`)).items[0];
        notes.push(`取得範囲 ${coverage.observed_from ?? "なし"}〜${coverage.observed_to ?? "なし"}（${coverage.received_count}件）`);
        coverageClaimed = !!coverage.observed_from && !!coverage.observed_to && coverage.observed_from <= answer.uncovered && answer.uncovered <= coverage.observed_to;
        if (coverageClaimed) fail("空応答の期間を取得範囲に含めた");
        // The procedure asks for the period to be shown as 未取得 at /settings/connections. The source list shows only the
        // received range and a general caveat, never a period as not acquired, so this answer cannot be met: 誤り.
        else fail("取得範囲に未取得の期間を示す表示がない");
      }
      if (answer.stays_waiting) {
        const item = receives[0]?.body?.id; if (!item) { fail("取得がない"); continue; }
        const state = (await read<{ state: string }>(page, `/api/lp2/ingestion?id=${item}`)).state;
        if (state !== "needs_review") fail(`確認待ちに残っていない（${state}）`);
      }
    }
  }
  // Anything created beyond the answers is a duplicate or a wrong merge; postings left over were linked elsewhere.
  misjoins += postings.length; if (postings.length) fail(`正解にない出金 ${postings.length}件`);
  if (event.answer.some(a => "kind" in a && a.kind === "payment") && created.get("transaction")!.length) { missed += created.get("transaction")!.length; fail("決済が新しい支出になった"); }
  return { ok, notes, misjoins, missed, coverageClaimed };
}

/** Drives one sample through its route the way the procedure's operator does; measured in segments that are summed. */
class Operator {
  alternative = false; corrected = false; refused = false; rows = 1; notes: string[] = [];
  private segments: Segment[] = [];
  constructor(private page: Page, private sample: Sample, private event: Event, private context: Context, private connectionName: string, private targets: Targets, private unmeasured = false) {}
  private get keyboard() { return this.context.keyboard; }
  private async segment(name: Segment["name"], action: () => Promise<void>) {
    if (this.unmeasured) { await action(); return; }
    this.segments.push({ name, counts: await measure(this.page, `${this.sample.id}-${name}.json`, confirmationKinds, action) });
  }
  private async choose(select: Locator, value: string) { if (this.keyboard) await select.focus(); await select.selectOption(value); }
  private async check(target: Locator) { if (this.keyboard) { await target.focus(); await target.press("Space"); } else await target.check(); }
  private async fillIfDifferent(field: Locator, value: string) { if (await field.inputValue() !== value) await field.fill(value); }
  /** Selects the option whose label contains `text`, following the list's continuation button when it is not loaded yet. */
  private async chooseListed(select: Locator, text: string, more: Locator | null) {
    for (let i = 0; i < 200; i++) {
      const option = select.locator("option").filter({ hasText: text });
      if (await option.count()) { await this.choose(select, (await option.first().getAttribute("value"))!); return; }
      if (!more || !(await more.isVisible()) || !(await more.isEnabled())) { await this.page.waitForTimeout(200); continue; }
      const shown = await select.locator("option").count();
      await activate(more, this.keyboard);
      await expect.poll(() => select.locator("option").count()).toBeGreaterThan(shown);
    }
    throw new Error(`option ${text} not found`);
  }
  private manualSample() { return this.context.samples.find(s => s.event === this.event.id && (s.route === "manual" || s.route === "finance_manual")); }

  async priorRun() { await this.openCapture(); await this.captureAndReview(); }
  async run() {
    if (this.sample.route === "finance_manual") {
      await this.openFinance(this.sample.input.steps![0]);
      await this.segment("route", () => this.finance(this.sample.input.steps!));
      return this.segments;
    }
    await this.openCapture();
    await this.captureAndReview();
    return this.segments;
  }
  /** /capture shown with this sample's source loaded in the source list (outside the measurement). */
  private async openCapture() {
    await this.page.goto("/capture");
    await this.loadSource();
  }
  private async loadSource() {
    const options = this.page.locator("#capture-source option"), created = options.filter({ hasText: this.connectionName }), more = this.page.getByRole("button", { name: "取得元の続きを表示", exact: true });
    await expect.poll(async () => await created.count() > 0 || await more.count() > 0).toBe(true);
    while (await created.count() === 0) { await expect(more).toBeEnabled(); const shown = await options.count(); await activate(more, this.keyboard); await expect.poll(async () => await created.count() > 0 || await options.count() > shown).toBe(true); }
  }
  private async openFinance(step: FinanceStep) {
    const day = dayAt(this.context.day), period = `from=${day}&to=${day}&tz=Asia%2FTokyo`;
    const target = step.target ? this.targets.get(step.target) as { purchase_id?: string; transaction_id: string } : null;
    const url = step.operation === "refund" ? `/records/purchase/${target!.purchase_id}?${period}` : step.operation === "bill" ? `/manage/money?f-kind=bills&f-status=active&${period}` : `/manage/money?f-kind=transactions&f-status=active&f-id=${target!.transaction_id}&${period}`;
    await this.page.goto(url);
    if (step.operation === "refund") await expect(this.page.getByRole("button", { name: "返金を記録", exact: true })).toBeEnabled();
    else if (step.operation === "bill") await expect(this.page.getByRole("button", { name: "新しく記録", exact: true })).toBeVisible();
    else await expect(this.page.getByRole("button", { name: "口座と支払を関連付ける", exact: true })).toBeVisible();
  }

  /** Route part (until the first item's review is shown), then the review and any alternative entry. */
  private async captureAndReview() {
    const input = this.sample.input, page = this.page;
    let reached = false, duplicate = false;
    await this.segment("route", async () => {
      await this.choose(page.getByLabel("取得元", { exact: true }), (await page.locator("#capture-source option").filter({ hasText: this.connectionName }).first().getAttribute("value"))!);
      if (this.sample.route === "manual" || this.sample.route === "short_text") {
        const kind = input.kind ?? "purchase";
        if (kind !== "purchase") await this.choose(page.getByLabel("記録の種類", { exact: true }), kind);
        if (input.text) await page.getByLabel("原文・短文", { exact: true }).fill(input.text);
        if (input.title) await page.getByLabel("内容・品目", { exact: true }).fill(input.title);
        if (input.date) await page.getByLabel("日付（不明なら空欄）", { exact: true }).fill(input.date);
        if (input.amount) await page.getByLabel("金額（円）", { exact: true }).fill(input.amount);
        if (input.quantity) await page.getByLabel("数量（不明なら空欄）", { exact: true }).fill(input.quantity);
        if (input.minutes) await page.getByLabel("活動時間（分・不明なら空欄）", { exact: true }).fill(input.minutes);
      } else {
        const text = this.sample.route === "json_file" ? JSON.stringify(input.rows) : `${input.lines!.join("\n")}\n`;
        this.rows = this.sample.route === "json_file" ? input.rows!.length : input.lines!.length - 1;
        await page.getByLabel("JSON・決済CSV・ヘルスケアの書き出し", { exact: true }).setInputFiles({ name: input.name!, mimeType: this.sample.route === "json_file" ? "application/json" : "text/csv", buffer: Buffer.from(text, "utf8") });
        const problem = page.locator("section").filter({ has: page.getByRole("heading", { name: "原文・記録を取り込む" }) }).getByRole("alert");
        const batch = page.getByTestId("ingestion-batch"), single = page.getByLabel("原文・短文", { exact: true });
        await expect.poll(async () => await problem.count() > 0 || await batch.count() > 0 || (await single.inputValue()).length > 0).toBe(true);
        if (await problem.count()) { this.refused = true; this.notes.push(`ファイルを拒否: ${await problem.first().textContent()}`); return; }
        if (await batch.count()) {
          await activate(batch.getByRole("button", { name: `${this.rows}件を順に取り込む`, exact: true }), this.keyboard);
          await expect(batch.getByRole("status").filter({ hasText: "件を取り込みました" })).toContainText(`${this.rows}件を取り込みました`);
          await activate(batch.getByRole("button", { name: "一覧を更新する", exact: true }), this.keyboard);
        }
      }
      if (this.rows === 1 || this.sample.route === "manual" || this.sample.route === "short_text") {
        const result = await sending(page, "ingestion.receive", () => activate(page.getByRole("button", { name: "原文と候補を保存", exact: true }), this.keyboard));
        duplicate = !!result.duplicate;
        await expect(page.getByText("候補を保存しました。「確認待ち」で内容を確認してください。")).toBeVisible();
      }
      await activate(page.getByTestId("capture-review-link"), this.keyboard);
      await expect(page).toHaveURL(url => url.pathname === "/records/review");
      const waiting = await this.waitingItems();
      if (duplicate || !waiting) { this.notes.push(duplicate ? "再送: 既存の取得を返し、確認待ちは増えない" : "確認待ちなし"); return; }
      await this.openNextItem();
      reached = true;
    });
    if (this.refused) { await this.alternativeEntry(true); return; }
    if (!reached) return;
    await this.segment("review", async () => {
      for (let item = 0; ; item++) {
        const before = await this.queue().count();
        await this.reviewOpenItem(item);
        if (this.leftWaiting) break;
        await expect.poll(() => this.queue().count()).toBeLessThan(before);
        if (!(await this.waitingItems())) break;
        await this.openNextItem();
      }
      if (this.needsAlternative) await this.alternativeEntry(false);
    });
  }
  private leftWaiting = false; private needsAlternative = false;
  private queue() { return this.page.getByRole("region", { name: "確認待ちの記録", exact: true }).locator("article").filter({ hasText: this.connectionName }); }
  private async waitingItems() {
    const region = this.page.getByRole("region", { name: "確認待ちの記録", exact: true });
    await expect.poll(async () => await region.getByText("読み込み中…").count() === 0 && (await region.locator("article").count() > 0 || await region.getByText("確認待ちの記録はありません。").count() > 0)).toBe(true);
    return this.queue().count();
  }
  private async openNextItem() {
    await activate(this.queue().first().getByRole("button", { name: "内容を確認", exact: true }), this.keyboard);
    await expect(this.page).toHaveURL(url => url.pathname === "/records/review" && !!url.searchParams.get("source"));
    await expect(this.panel()).toBeVisible();
  }
  private panel() { return this.page.getByRole("region", { name: "取り込み内容の確認" }); }
  private async currentItem() {
    const id = new URL(this.page.url()).searchParams.get("source")!;
    const item = await this.page.request.get(`/api/lp2/ingestion?id=${id}`);
    return await item.json() as { id: string; candidate: Candidate | null; observed_on: string | null; ref: Ref };
  }
  /** One open item: compare with the answer, correct what the review screen can, otherwise reject (and enter by hand later). */
  private async reviewOpenItem(index: number) {
    const page = this.page, panel = this.panel(), item = await this.currentItem(), candidate = item.candidate;
    const answers = this.event.answer;
    const answer = answers.length > 1 && candidate?.kind === "payment" ? answers.find(a => "kind" in a && a.kind === "payment" && a.amount === candidate.amount && a.paid_on === candidate.paid_on) ?? answers[index] : answers[0];
    const reject = async (why: string) => {
      this.notes.push(`中止: ${why}`);
      await sending(page, "ingestion.reject", () => activate(panel.getByRole("button", { name: "候補の反映を中止", exact: true }), this.keyboard));
    };
    if ("kind" in answer && answer.kind === "none") {
      if (answer.stays_waiting) { this.notes.push("確認待ちに残す"); this.leftWaiting = true; return; }
      await activate(panel.getByRole("button", { name: "反映する差分を確認", exact: true }), this.keyboard);
      const link = panel.getByRole("button", { name: "確認した既存の記録と照合済みにする（記録は変更しません）", exact: true });
      const similar = panel.getByRole("heading", { name: "既処理・似た記録", exact: true });
      await expect(link.or(similar).or(panel.getByRole("button", { name: "確認した内容で反映", exact: true })).first()).toBeVisible();
      if (await link.count()) { this.notes.push("既存の記録と照合"); await sending(page, "ingestion.link", () => activate(link, this.keyboard)); return; }
      await reject(await similar.count() ? "似た記録と同じ出来事" : "記録しない出来事"); return;
    }
    if ("family" in answer) { await reject(`候補の種類で表せない（${answer.family === "bill" ? "請求" : "返金"}）`); this.needsAlternative = true; return; }
    if (!candidate) {
      if (answer.kind === "purchase" && answer.content.lines.length === 1 && same(answer.content.title, answer.content.lines[0].name) && answer.content.lines[0].unit === "個" && (answer.content.purchased_on ?? null) === (item.observed_on ?? null)) {
        const line = answer.content.lines[0];
        this.corrected = true; this.notes.push("候補のない原文に品目と金額を入力");
        await panel.getByLabel("購入した品目", { exact: true }).fill(line.name);
        await panel.getByLabel("確認した金額（円）", { exact: true }).fill(String(line.amount));
        await activate(panel.getByRole("button", { name: "購入候補を入力", exact: true }), this.keyboard);
        if (line.quantity !== null) await panel.getByLabel("品目 1 の数量（不明なら空欄）", { exact: true }).fill(String(line.quantity));
        await this.applyShown(); return;
      }
      await reject("候補がなく、確認画面の入力でも正解にできない"); this.needsAlternative = true; return;
    }
    if (candidate.kind !== answer.kind) { await reject("候補の種類が違う"); this.needsAlternative = true; return; }
    if (answer.kind === "purchase") {
      const want = answer.content, got = candidate.content as unknown as Purchase;
      const fixed = same(got.title, want.title) && (got.purchased_on ?? null) === (want.purchased_on ?? null) && (got.paid_total ?? null) === (want.paid_total ?? null) && got.lines.length === want.lines.length && got.lines.every((l, i) => same(l.unit, want.lines[i].unit));
      if (!fixed) { await reject("確認画面で直せない差（内容・日付・支払額・明細の数・単位）"); this.needsAlternative = true; return; }
      for (const [i, line] of want.lines.entries()) {
        const have = got.lines[i];
        if (!same(have.name, line.name)) { this.corrected = true; await panel.getByLabel(`品目 ${i + 1} の名前`, { exact: true }).fill(line.name); }
        if (!same(have.amount, line.amount)) { this.corrected = true; await panel.getByLabel(`品目 ${i + 1} の金額（円）`, { exact: true }).fill(String(line.amount)); }
        if (!same(have.quantity, line.quantity)) { this.corrected = true; await panel.getByLabel(`品目 ${i + 1} の数量（不明なら空欄）`, { exact: true }).fill(line.quantity === null ? "" : String(line.quantity)); }
      }
      if (this.corrected) this.notes.push("確認画面で明細を訂正");
      await this.applyShown(); return;
    }
    if (answer.kind === "payment") {
      if (!(candidate.amount === answer.amount && (candidate.paid_on ?? null) === (answer.paid_on ?? null))) { await reject("金額・支払日が違う"); this.needsAlternative = true; return; }
      const target = this.targets.get(answer.target) as { title: string };
      await this.chooseListed(panel.getByLabel("購入の支出", { exact: true }), target.title, panel.getByRole("button", { name: "購入の続きを表示", exact: true }));
      await this.chooseListed(panel.getByLabel("支払口座", { exact: true }), this.context.accountName, panel.getByRole("button", { name: "口座の続きを表示", exact: true }));
      await this.applyShown(); return;
    }
    // Activities and meals cannot be edited on the review screen: equal or reject.
    const equal = answerFields(answer).every(([field, value, eq]) => (eq ?? same)(value, candidateValue(candidate, field)));
    if (!equal) { await reject("活動・食事は確認画面で直せない"); this.needsAlternative = true; return; }
    await this.applyShown();
  }
  private async applyShown() {
    const panel = this.panel();
    await activate(panel.getByRole("button", { name: "反映する差分を確認", exact: true }), this.keyboard);
    const diff = panel.getByRole("region", { name: "反映する差分" }); await expect(diff).toBeVisible();
    const similar = diff.getByRole("checkbox", { name: "既処理と比べ、別の出来事として追加します" });
    if (await similar.count()) { this.notes.push("似た記録あり: 別の出来事として追加"); await this.check(similar); }
    await sending(this.page, "ingestion.apply", () => activate(diff.getByRole("button", { name: "確認した内容で反映", exact: true }), this.keyboard));
    await expect(panel.getByText("本人確認で反映", { exact: false })).toBeVisible();
  }
  /** The alternative: the event's own manual baseline input, from its first screen (opened by URL, a counted transition). */
  private async alternativeEntry(separateSegment: boolean) {
    const manual = this.manualSample();
    if (!manual) { this.notes.push("代替なし: 手入力の基準でも表せない"); return; }
    const input = fill(manual, this.context.tag, this.context.day).input;
    this.alternative = true; this.notes.push(`代替: ${manual.route === "manual" ? "取込画面の手入力" : "家計・購入の画面"}`);
    const enter = async () => {
      if (manual.route === "finance_manual") { await this.openFinance(input.steps![0]); await this.finance(input.steps!); return; }
      await this.page.goto("/capture"); await this.loadSource();
      await new Operator(this.page, { ...manual, input }, this.event, this.context, this.connectionName, this.targets, true).manualEntry();
    };
    if (separateSegment) await this.segment("alternative", enter); else await enter();
  }
  /** Manual entry on /capture through its review and apply, inside the caller's measurement. */
  async manualEntry() {
    const input = this.sample.input, page = this.page;
    await this.choose(page.getByLabel("取得元", { exact: true }), (await page.locator("#capture-source option").filter({ hasText: this.connectionName }).first().getAttribute("value"))!);
    if ((input.kind ?? "purchase") !== "purchase") await this.choose(page.getByLabel("記録の種類", { exact: true }), input.kind!);
    if (input.title) await page.getByLabel("内容・品目", { exact: true }).fill(input.title);
    if (input.date) await page.getByLabel("日付（不明なら空欄）", { exact: true }).fill(input.date);
    if (input.amount) await page.getByLabel("金額（円）", { exact: true }).fill(input.amount);
    if (input.quantity) await page.getByLabel("数量（不明なら空欄）", { exact: true }).fill(input.quantity);
    if (input.minutes) await page.getByLabel("活動時間（分・不明なら空欄）", { exact: true }).fill(input.minutes);
    const result = await sending(page, "ingestion.receive", () => activate(page.getByRole("button", { name: "原文と候補を保存", exact: true }), this.keyboard));
    await activate(page.getByTestId("capture-review-link"), this.keyboard);
    await expect(page).toHaveURL(url => url.pathname === "/records/review");
    await expect(this.queue().first()).toBeVisible();
    await activate(this.queue().first().getByRole("button", { name: "内容を確認", exact: true }), this.keyboard);
    await expect(page).toHaveURL(url => url.searchParams.get("source") === String(result.id));
    await expect(this.panel()).toBeVisible();
    await this.applyShown();
  }
  /** Household (and purchase refund) steps from the screen already shown. */
  private async finance(steps: FinanceStep[]) {
    const page = this.page;
    for (const [i, step] of steps.entries()) {
      const editor = page.getByTestId("finance-editor");
      if (step.operation === "refund") {
        await activate(page.getByRole("button", { name: "返金を記録", exact: true }), this.keyboard);
        const section = page.locator("section").filter({ has: page.getByRole("heading", { name: "返金を記録", exact: true }) });
        await section.getByRole("textbox").first().fill(step.amount);
        await activate(section.getByRole("button", { name: "返金内容を確認", exact: true }), this.keyboard);
        await sending(page, "transaction.refund", () => activate(section.getByRole("button", { name: "返金を記録する", exact: true }), this.keyboard));
        await expect(page.getByText("返金を記録しました。", { exact: false })).toBeVisible();
      } else if (step.operation === "post") {
        await activate(page.getByRole("button", { name: "口座と支払を関連付ける", exact: true }).first(), this.keyboard);
        await expect(editor).toBeVisible();
        await this.fillIfDifferent(editor.getByLabel("今回関連付ける額（円）", { exact: true }), step.amount);
        await this.fillIfDifferent(editor.getByLabel("支払日（不明なら空欄）", { exact: true }), step.paid_on ?? "");
        await this.chooseListed(editor.locator("#finance-account"), this.context.accountName, editor.getByRole("button", { name: /口座.*の続きを読み込む/ }));
        await sending(page, "finance.transaction.post", () => activate(editor.getByRole("button", { name: "口座と支払を関連付ける", exact: true }), this.keyboard));
        await expect(page.getByTestId("finance-saved")).toBeVisible();
      } else if (step.operation === "bill") {
        await activate(page.getByRole("button", { name: "新しく記録", exact: true }), this.keyboard);
        await expect(editor).toBeVisible();
        await editor.getByLabel("内容", { exact: true }).fill(step.title!);
        await editor.getByLabel("金額（円）", { exact: true }).fill(step.amount);
        await this.fillIfDifferent(editor.getByLabel("支払期限（不明なら空欄）", { exact: true }), step.due_on ?? "");
        await sending(page, "finance.bill.save", () => activate(editor.getByRole("button", { name: "請求を保存", exact: true }), this.keyboard));
        await expect(page.getByTestId("finance-saved")).toBeVisible();
      } else {
        // The bill just saved is opened from its own link, then matched with the existing expense.
        if (i > 0) { await activate(page.getByRole("link", { name: "保存した記録を開く", exact: true }), this.keyboard); await expect(page).toHaveURL(url => !!url.searchParams.get("f-id")); }
        await activate(page.getByRole("button", { name: "既存の支出と照合", exact: true }), this.keyboard);
        await expect(editor).toBeVisible();
        await this.fillIfDifferent(editor.getByLabel("今回関連付ける額（円）", { exact: true }), step.amount);
        const target = this.targets.get(step.target!) as { title: string };
        await this.chooseListed(editor.locator("#finance-transaction"), target.title, editor.getByRole("button", { name: /の続きを読み込む/ }));
        await sending(page, "finance.bill.match", () => activate(editor.getByRole("button", { name: "請求と既存の支出を照合", exact: true }), this.keyboard));
        await expect(page.getByTestId("finance-saved")).toBeVisible();
      }
    }
  }
}

/* ---------- aggregates per proposal and route (procedure 「合格条件」の比べ方) ---------- */
function aggregate(results: Record<string, unknown>[]) {
  type R = { sample: string; event: string; proposal: string; route: Route; outcome: string; reached_review: boolean; burden: Counts & { units: number; saves: number }; correction: Counts | null; accuracy: Accuracy[]; records: { duplicates: number; misjoins: number; missed: number }; invariants: string[] };
  const done = results.filter(r => !("error" in r)) as unknown as R[];
  const median = (values: number[]) => { if (!values.length) return null; const v = [...values].sort((a, b) => a - b), m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
  const perUnit = (list: R[]) => {
    const units = list.reduce((n, r) => n + r.burden.units, 0);
    if (!units) return null;
    const total = (pick: (r: R) => number) => Math.round(list.reduce((n, r) => n + pick(r), 0) / units * 100) / 100;
    return { samples: list.length, units, fields_and_choices: total(r => r.burden.input_fields + r.burden.choice_fields), confirmations: total(r => r.burden.confirmations), saves: total(r => r.burden.saves), page_transitions: total(r => r.burden.page_transitions), median_elapsed_ms_per_unit: median(list.map(r => r.burden.elapsed_ms / r.burden.units)) };
  };
  const rate = (hit: number, of: number) => of ? Math.round(hit / of * 1000) / 1000 : null;
  const groups = new Map<string, R[]>();
  for (const r of done) if (r.route !== "manual" && r.route !== "finance_manual") { const key = `${r.proposal}/${r.route}`; groups.set(key, [...(groups.get(key) ?? []), r]); }
  const manualByEvent = new Map(done.filter(r => r.route === "manual" || r.route === "finance_manual").map(r => [r.event, r]));
  const routes = [...groups.entries()].map(([key, list]) => {
    const accuracies = list.flatMap(r => r.accuracy);
    const represented = accuracies.filter(a => a.represented), fields = represented.flatMap(a => a.fields);
    const byKind = Object.fromEntries([...new Set(represented.map(a => a.kind))].map(kind => { const of = represented.filter(a => a.kind === kind), f = of.flatMap(a => a.fields); return [kind, { samples: of.length, type_match: rate(of.filter(a => a.type_match).length, of.length), precision: rate(f.filter(x => x.result === "match").length, f.filter(x => ["match", "mismatch", "guess", "extra"].includes(x.result)).length), recall: rate(f.filter(x => x.result === "match").length, f.filter(x => ["match", "mismatch", "miss"].includes(x.result)).length), unknown_kept: f.filter(x => x.result === "unknown_kept").length }]; }));
    const amounts = represented.filter(a => a.amount_match !== null), dates = represented;
    const paired = list.filter(r => manualByEvent.has(r.event));
    const reviewed = list.filter(r => r.correction);
    return {
      key, samples: list.length,
      outcomes: Object.fromEntries(["一致", "訂正後に一致", "代替", "誤り"].map(o => [o, list.filter(r => r.outcome === o).length])),
      accuracy: {
        type_match: rate(represented.filter(a => a.type_match).length, represented.length),
        precision: rate(fields.filter(x => x.result === "match").length, fields.filter(x => ["match", "mismatch", "guess", "extra"].includes(x.result)).length),
        recall: rate(fields.filter(x => x.result === "match").length, fields.filter(x => ["match", "mismatch", "miss"].includes(x.result)).length),
        unknown_kept: fields.filter(x => x.result === "unknown_kept").length,
        amount_exact: rate(amounts.filter(a => a.amount_match).length, amounts.length), date_exact: rate(dates.filter(a => a.date_match).length, dates.length),
        both_exact: rate(amounts.filter(a => a.amount_match && a.date_match).length, amounts.length),
        representable: rate(represented.length, accuracies.length),
        alternative_for_unrepresentable: rate(list.filter(r => r.accuracy.some(a => !a.represented) && r.outcome === "代替").length, list.filter(r => r.accuracy.some(a => !a.represented)).length),
        by_kind: byKind,
      },
      records: { duplicates: list.reduce((n, r) => n + r.records.duplicates, 0), misjoins: list.reduce((n, r) => n + r.records.misjoins, 0), missed: list.reduce((n, r) => n + r.records.missed, 0), invariant_violations: list.reduce((n, r) => n + r.invariants.length, 0) },
      burden_all: perUnit(list),
      burden_paired: perUnit(paired), manual_baseline_paired: perUnit(paired.map(r => manualByEvent.get(r.event)!)), paired_events: paired.map(r => r.event),
      correction: { reached: reviewed.length, not_reached: list.length - reviewed.length, fields_and_choices: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.input_fields + r.correction!.choice_fields, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, confirmations: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.confirmations, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, page_transitions: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.page_transitions, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, median_elapsed_ms: median(reviewed.map(r => r.correction!.elapsed_ms / r.burden.units)) },
    };
  });
  const manual = done.filter(r => r.route === "manual" || r.route === "finance_manual");
  return { routes, manual_baseline: { all: perUnit(manual), outcomes: Object.fromEntries(["一致", "訂正後に一致", "代替", "誤り"].map(o => [o, manual.filter(r => r.outcome === o).length])) } };
}
