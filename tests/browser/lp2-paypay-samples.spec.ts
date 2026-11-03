import { writeFileSync } from "node:fs";
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { activate, measure, type Counts } from "./burden";
import sampleFile from "./fixtures/acquisition-samples-v2.json";
import { paypayColumns } from "../../src/features/lp2/ingestion/paypay";

/*
 * #180: the official PayPay CSV route measured with the fixed synthetic sample acquisition-samples-v2, by the procedure of
 * docs/refactoring/acquisition-routes-design-20261020.md「精度・訂正時間・操作負担の評価手順」. The thresholds were recorded
 * in that document (「PayPay公式CSVの合成サンプルv2」) before this was first run. The values go to paypay-v2-*.json; the
 * test then requires every sample measured to its end, every record as its answer says with no invariant violated, and
 * each recorded threshold (accuracy floors, burden at or below the manual baseline) met: the gate in the aggregates.
 *
 * The operator (the same rule for every row):
 * - On /capture, chooses the source and the file, then for each 取引方法 the account the answer names, and receives.
 * - In the panel's review, compares the row with the answer: chooses the purchase (when no purchase or another one is
 *   preselected) and the account (when it differs), shows the diff and applies. A changed version (P04) is linked to the
 *   existing posting. Rows with no candidate stay waiting, as their answers say. Choosing a purchase where none was
 *   proposed is the owner's own choice (as in v1); replacing a wrong proposal or account is a correction.
 * - Manual baseline: the household screen with the target shown (post), the purchase detail (refund), then the refund's
 *   transaction opened by URL (a counted transition) to post the money in.
 */

type Day = string;
type LogAnswer = { kind: "payment" | "refund"; row: string; amount: number; paid_on?: Day; refunded_on?: Day; target: string; account: string; counterparty: string; description: string; method: string };
type NoneAnswer = { kind: "none"; reason: string; row?: string; stays_waiting?: boolean; link_row?: string };
type Answer = LogAnswer | NoneAnswer;
type Setup = { key: string; title: string; purchased_on: Day; amount: number };
type Event = { id: string; scene: string; setup?: Setup[]; answer: Answer[] };
type Row = Record<string, string> & { row: string };
type FileSpec = { name: string; rows?: Row[]; from?: string; change?: Row };
type Step = { operation: "post" | "refund" | "post_refund"; target: string; amount: string; paid_on?: Day; account?: string };
type Sample = { id: string; route: "paypay_csv" | "finance_manual"; events: string[]; division: string; prior?: string; input: { file?: string; steps?: Step[] } };
type Candidate = { kind: string; amount?: number; paid_on?: Day | null; refunded_on?: Day | null; transaction_id?: string | null; account_id?: string | null; counterparty?: string | null; description?: string | null; method?: string | null };
type Item = { id: string; state: string; external_id: string | null; candidate: Candidate | null; ref: { id: string; type: string; revision: number }; effects: { id: string; type: string; status: string }[]; links: { id: string }[] };

const set = sampleFile as unknown as { version: string; accounts: Record<string, string>; events: Event[]; files: Record<string, FileSpec>; samples: Sample[] };
const confirmationKinds = ["ingestion.apply", "ingestion.link", "ingestion.reject", "finance.transaction.post", "transaction.refund"];
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
const dayAt = (time: number) => new Date(time).toISOString().slice(0, 10);
const dayMs = 86400000;
/** {tag}, {D}, {D+n} and {D+n:compact} (YYYYMMDD): the only per-run changes the procedure allows. */
function fill<T>(value: T, tag: string, base: number): T {
  return JSON.parse(JSON.stringify(value).replace(/\{tag\}/g, tag).replace(/\{D(?:\+(\d+))?(:compact)?\}/g, (_, n, compact) => { const d = dayAt(base + Number(n ?? 0) * dayMs); return compact ? d.replace(/-/g, "") : d; })) as T;
}
const cell = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
/** The file as PayPay writes it: BOM, CRLF, 取引日 as YYYY/MM/DD HH:mm, "-" in empty cells. */
function csvOf(spec: FileSpec, files: Record<string, FileSpec>) {
  const rows = spec.from ? files[spec.from].rows!.map(r => r.row === spec.change!.row ? { ...r, ...spec.change } : r) : spec.rows!;
  const line = (r: Row) => paypayColumns.map(c => cell(c === "取引日" ? r[c].replace(/-/g, "/") : r[c] ?? "-")).join(",");
  return { name: spec.name, rows, text: `﻿${paypayColumns.join(",")}\r\n${rows.map(line).join("\r\n")}\r\n` };
}
/** The 取引番号 of a PayPay row's identity, a JSON pair [number, direction]. */
const numberOf = (id: string | null) => id ? String((JSON.parse(id) as unknown[])[0]) : null;
const normalize = (v: unknown) => typeof v === "string" ? v.normalize("NFKC").replace(/\s+/g, "").toLowerCase() : v;
const same = (a: unknown, b: unknown) => (a ?? null) === null || (b ?? null) === null ? (a ?? null) === (b ?? null) : typeof a === "number" || typeof b === "number" ? Number(a) === Number(b) : normalize(a) === normalize(b);

/* ---------- accuracy of the candidate before review (procedure 「判定と指標」, fields fixed in the document for v2) ---------- */
type FieldResult = { field: string; answer: unknown; candidate: unknown; result: "match" | "mismatch" | "miss" | "guess" | "unknown_kept" };
type Accuracy = { row: string; kind: string; type_match: boolean; fields: FieldResult[]; amount_match: boolean | null; date_match: boolean | null; waiting_kept: boolean | null };
const dateField = (kind: string) => kind === "refund" ? "refunded_on" : "paid_on";
function accuracy(answer: Answer, candidate: Candidate | null, row: string): Accuracy {
  if (answer.kind === "none") return { row, kind: "none", type_match: candidate === null, fields: [], amount_match: null, date_match: null, waiting_kept: candidate === null };
  const typeMatch = candidate?.kind === answer.kind, dateKey = dateField(answer.kind);
  const pairs: [string, unknown][] = [["amount", answer.amount], [dateKey, answer.kind === "refund" ? answer.refunded_on : answer.paid_on], ["counterparty", answer.counterparty], ["description", answer.description], ["method", answer.method]];
  const fields = pairs.map(([field, value]): FieldResult => {
    const got = typeMatch ? (candidate as Record<string, unknown>)[field] ?? null : null;
    if (!typeMatch) return { field, answer: value, candidate: got, result: "mismatch" };
    if (value === null && got === null) return { field, answer: value, candidate: got, result: "unknown_kept" };
    if (value === null) return { field, answer: value, candidate: got, result: "guess" };
    if (got === null) return { field, answer: value, candidate: got, result: "miss" };
    return { field, answer: value, candidate: got, result: same(value, got) ? "match" : "mismatch" };
  });
  return { row, kind: answer.kind, type_match: typeMatch, fields, amount_match: typeMatch && candidate!.amount === answer.amount, date_match: typeMatch && (candidate as Record<string, unknown>)[dateKey] === (answer.kind === "refund" ? answer.refunded_on : answer.paid_on), waiting_kept: null };
}

type Sent = { kind: string; payload: Record<string, unknown>; status: number; body: Record<string, unknown> | null };
function recorder(page: Page) {
  const sent: Sent[] = [], pending: Promise<void>[] = [];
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

const conditions = [[1440, false], [360, false], [1440, true]] as const;
for (const [width, keyboard] of conditions) test(`acquisition samples v2: the official PayPay CSV (${width}px, ${keyboard ? "keyboard" : "pointer"})`, async ({ page }) => {
  test.setTimeout(3600_000);
  page.setDefaultTimeout(60_000);
  await page.setViewportSize({ width, height: 1000 });
  const login = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } }); expect(login.status()).toBe(200);
  const only = (process.env.LP2_ACQUISITION_SAMPLES ?? "").split(",").filter(Boolean);
  const samples = set.samples.filter(s => !only.length || only.includes(s.id));
  const tag = crypto.randomUUID().slice(0, 8);
  // Each sample run gets its own unused 20-day block, so no sample meets another's records or a proposal from them.
  const blockDays = 20;
  let base = 0;
  for (let attempt = 0; attempt < 20 && !base; attempt++) {
    const candidate = Date.UTC(2100, 0, 1) + Math.floor(Math.random() * 30000) * dayMs;
    if (candidate + samples.length * blockDays * dayMs > Date.UTC(2199, 11, 31)) continue;
    let free = true;
    for (let i = 0; i < samples.length && free; i++) free = !(await read<{ items: unknown[] }>(page, `/api/lp2/search?from=${dayAt(candidate + i * blockDays * dayMs)}&to=${dayAt(candidate + ((i + 1) * blockDays - 1) * dayMs)}&undated=false&limit=1`)).items.length;
    if (free) base = candidate;
  }
  expect(base, "find unused far-future day blocks").toBeGreaterThan(0);
  const accounts: Record<string, { id: string; name: string }> = {};
  for (const key of Object.keys(set.accounts)) { const name = `計測${set.accounts[key]}-${tag}`; accounts[key] = { id: (await command<{ id: string }>(page, "finance.account.save", { expected_revisions: [], name, initial_amount: null, initial_on: null })).id, name }; }
  const dialogs: string[] = [];
  let current = "";
  page.on("dialog", dialog => { dialogs.push(`${current}: ${dialog.type()} ${dialog.message()}`); void dialog.accept(); });
  const results: Record<string, unknown>[] = [], failures: string[] = [];
  for (const [index, sample] of samples.entries()) {
    const day = base + index * blockDays * dayMs, sampleTag = `${tag}${index.toString(36)}`;
    current = sample.id;
    try { results.push(await runSample(page, fill(sample, sampleTag, day), { tag: sampleTag, day, keyboard, accounts })); }
    catch (error) { failures.push(`${sample.id}: ${String(error).slice(0, 400)}`); results.push({ sample: sample.id, error: String(error).slice(0, 2000) }); }
  }
  const summary = { version: set.version, condition: { width, keyboard }, tag, base_day: dayAt(base), dialogs, failures, results, aggregates: aggregate(results) };
  const name = `paypay-v2-${width}-${keyboard ? "keyboard" : "pointer"}.json`;
  writeFileSync(test.info().outputPath(name), JSON.stringify(summary, null, 2));
  await test.info().attach(name, { body: JSON.stringify(summary, null, 2), contentType: "application/json" });
  console.log(JSON.stringify({ condition: name, failures, aggregates: summary.aggregates }));
  expect(failures, "every sample was measured to its end").toEqual([]);
  expect(summary.aggregates.gate, "records, invariants and every recorded threshold").toMatchObject({ pass: true });
});

type Context = { tag: string; day: number; keyboard: boolean; accounts: Record<string, { id: string; name: string }> };
type Targets = Map<string, { purchase_id: string; transaction_id: string; title: string }>;
type Segment = { name: "route" | "review"; counts: Counts };
const eventsOf = (sample: Sample, tag: string, day: number) => sample.events.map(id => fill(set.events.find(e => e.id === id)!, tag, day));

async function runSample(page: Page, sample: Sample, context: Context) {
  const { tag, day } = context;
  // A resend or re-export replays the earlier file's events, so it has their setup too.
  const prior = sample.prior ? fill(set.samples.find(s => s.id === sample.prior)!, tag, day) : null;
  const events = eventsOf(sample, tag, day), setupEvents = [...(prior ? eventsOf(prior, tag, day) : []), ...events];
  const targets: Targets = new Map();
  for (const setup of setupEvents.flatMap(e => e.setup ?? [])) {
    const created = await command<{ purchase_id: string; transaction_id: string }>(page, "purchase.create", { title: setup.title, purchased_on: setup.purchased_on, lines: [{ name: setup.title, unit: "個", product_kind: "material", quantity: 1, amount: setup.amount, domains: [], stock_effect: "none" }] });
    targets.set(setup.key, { ...created, title: setup.title });
  }
  const connectionName = `PayPay計測-${tag}`;
  const connection = sample.route === "paypay_csv" ? (await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: connectionName, method: "file", authorized: true, auto_apply: false, external_send: false })).id : null;
  const operator = new Operator(page, context, targets, connectionName);
  // The earlier file is setup: run by its own operator, so its notes and corrections never count for this sample.
  if (prior) await new Operator(page, context, targets, connectionName).file(prior, eventsOf(prior, tag, day), true);
  const log = recorder(page);
  let segments: Segment[] = [];
  try { segments = sample.route === "paypay_csv" ? await operator.file(sample, events, false) : await operator.manual(sample.input.steps!); } finally { await log.stop(); }
  const sent = log.sent;
  // A resend or re-export must leave exactly what the earlier file made: its answers are checked again, record by record.
  const verified = await verify(page, events, prior ? eventsOf(prior, tag, day) : events, targets, context, connection, sample);
  const sum = (list: Segment[]) => list.reduce((n, s) => ({ input_fields: n.input_fields + s.counts.input_fields, choice_fields: n.choice_fields + s.counts.choice_fields, confirmations: n.confirmations + s.counts.confirmations, page_transitions: n.page_transitions + s.counts.page_transitions, activations: [...n.activations, ...s.counts.activations], elapsed_ms: n.elapsed_ms + s.counts.elapsed_ms }), { input_fields: 0, choice_fields: 0, confirmations: 0, page_transitions: 0, activations: [] as string[], elapsed_ms: 0 });
  const burden = sum(segments), correction = segments.some(s => s.name === "review") ? sum(segments.filter(s => s.name === "review")) : null;
  const units = events.reduce((n, e) => n + e.answer.length, 0);
  // Accuracy: each answer's row against the candidate the adapter made for it (what was received, before any review).
  const receives = sent.filter(x => x.kind === "ingestion.receive" && x.status === 200);
  const byRow = new Map(receives.map(x => [String(numberOf(x.payload.external_id as string | null)).replace(`PP${tag}`, ""), x.payload.candidate as Candidate | null]));
  const accuracies = sample.route === "paypay_csv" && !sample.prior ? events.flatMap(e => e.answer.filter(a => a.row).map(a => accuracy(a, byRow.has(a.row!) ? byRow.get(a.row!)! : null, a.row!))) : [];
  // Selection proposals: payments the review opened with a purchase chosen, and whether it was the answer's.
  const outcome = !verified.ok || verified.invariants.length ? "誤り" : operator.corrected ? "訂正後に一致" : "一致";
  // Waiting rows of this sample are rejected now, outside the measurement, so the next sample starts clean.
  if (connection) for (const item of (await read<{ items: Item[] & { connection_id: string }[] }>(page, `/api/lp2/ingestion?state=needs_review&limit=100`)).items.filter(i => (i as unknown as { connection_id: string }).connection_id === connection))
    await command(page, "ingestion.reject", { source_item_id: item.id, expected_revisions: [item.ref] });
  return {
    sample: sample.id, events: sample.events, route: sample.route, division: sample.division, outcome, notes: operator.notes, proposals: operator.proposals,
    records: verified, burden: { ...burden, saves: sent.filter(x => x.kind === "ingestion.receive").length, units, segments: segments.map(s => ({ name: s.name, ...s.counts })) },
    correction, accuracy: accuracies,
    commands: Object.entries(sent.reduce<Record<string, number>>((n, x) => ({ ...n, [x.kind]: (n[x.kind] ?? 0) + 1 }), {})).map(([kind, count]) => ({ kind, count })),
  };
}

/** The records each answer names, read back, and nothing else created: no new expense, no extra posting or refund. */
async function verify(page: Page, events: Event[], recordEvents: Event[], targets: Targets, context: Context, connection: string | null, sample: Sample) {
  const notes: string[] = [], invariants: string[] = [];
  let ok = true;
  const fail = (note: string) => { ok = false; notes.push(note); };
  type Posting = { id: string; account_id: string; direction: string; amount: number | string; paid_on: string | null; status: string; counterparty: string | null; description: string | null; method: string | null };
  type Tx = { id: string; kind: string; amount: number | string; refund_of: string | null; status: string; postings: Posting[] };
  const view = async (id: string) => (await read<{ items: Tx[] }>(page, `/api/lp2/finance?kind=transactions&status=all&id=${id}`)).items[0];
  const purchaseFacts = async (id: string) => read<{ transactions: { id: string; kind: string; amount: number; status: string; refund_of: string | null }[] }>(page, `/api/lp2/purchases?id=${id}`);
  const answers = events.flatMap(e => e.answer), recorded = recordEvents.flatMap(e => e.answer);
  for (const [key, target] of targets) {
    const own = recorded.filter((a): a is LogAnswer => a.kind !== "none" && a.target === key);
    const facts = await purchaseFacts(target.purchase_id), active = facts.transactions.filter(t => t.status === "active");
    if (active.filter(t => t.kind === "expense").length !== 1) { fail(`${key}: 支出の数 ${active.filter(t => t.kind === "expense").length}`); invariants.push("決済の候補から新しい支出ができた"); }
    const expense = await view(target.transaction_id);
    const postings = expense.postings.filter(p => p.status === "active");
    const refunds = active.filter(t => t.kind === "refund");
    const payments = own.filter(a => a.kind === "payment"), refundAnswers = own.filter(a => a.kind === "refund");
    for (const a of payments) {
      const at = postings.findIndex(p => Number(p.amount) === a.amount && p.paid_on === a.paid_on && p.direction === "out" && p.account_id === context.accounts[a.account].id && (sample.route === "finance_manual" || (p.counterparty === a.counterparty && p.description === a.description && p.method === a.method)));
      if (at < 0) fail(`${key}: 出金 ${a.amount}円 ${a.paid_on} がない`); else postings.splice(at, 1);
    }
    if (postings.length) { fail(`${key}: 正解にない出金 ${postings.length}件`); invariants.push("誤統合・重複"); }
    for (const a of refundAnswers) {
      const at = refunds.findIndex(t => Number(t.amount) === a.amount && t.refund_of === target.transaction_id);
      if (at < 0) { fail(`${key}: 返金 ${a.amount}円がない`); continue; }
      const refund = await view(refunds[at].id), incoming = refund.postings.filter(p => p.status === "active");
      if (!(incoming.length === 1 && Number(incoming[0].amount) === a.amount && incoming[0].direction === "in" && incoming[0].paid_on === a.refunded_on && incoming[0].account_id === context.accounts[a.account].id && (sample.route === "finance_manual" || incoming[0].counterparty === a.counterparty)))
        fail(`${key}: 返金の入金 ${JSON.stringify(incoming.map(p => [p.amount, p.direction, p.paid_on]))}`);
      refunds.splice(at, 1);
    }
    if (refunds.length) { fail(`${key}: 正解にない返金 ${refunds.length}件`); invariants.push("誤統合・重複"); }
  }
  if (connection) {
    const items = (await read<{ items: Item[] }>(page, `/api/lp2/ingestion?limit=100`)).items.filter(i => (i as unknown as { connection_id: string }).connection_id === connection);
    for (const a of answers.filter((x): x is NoneAnswer => x.kind === "none")) {
      if (a.stays_waiting) {
        const item = items.find(i => numberOf(i.external_id) === `PP${context.tag}${a.row}`);
        if (!item) fail(`${a.row}: 取得がない`); else if (item.state !== "needs_review" || item.candidate !== null) fail(`${a.row}: 候補なしの確認待ちでない（${item.state}）`);
      }
      if (a.link_row) {
        const versions = items.filter(i => numberOf(i.external_id) === `PP${context.tag}${a.link_row}`);
        if (!versions.some(v => v.state === "reconciled")) fail(`${a.link_row}: 新しい版が照合済みでない（${versions.map(v => v.state).join("/")}）`);
      }
    }
    // Every created record is a posting or a refund; no item of this file created an expense or a purchase.
    const created = items.flatMap(i => i.effects.map(e => e.type));
    if (created.some(t => t === "purchase")) invariants.push("決済の候補から購入ができた");
    if (sample.prior && items.length > set.files[set.samples.find(s => s.id === sample.prior)!.input.file!].rows!.length + (sample.input.file === "main-r2" ? 1 : 0)) invariants.push("再送・再書出しで取得が増えた");
  }
  return { ok, notes, invariants };
}

class Operator {
  corrected = false; notes: string[] = []; proposals: { row: string; proposed: string | null; answer: string; matched: boolean }[] = [];
  constructor(private page: Page, private context: Context, private targets: Targets, private connectionName: string) {}
  private get keyboard() { return this.context.keyboard; }
  private async choose(select: Locator, value: string) { if (this.keyboard) await select.focus(); await select.selectOption(value); }
  private async fillIfDifferent(field: Locator, value: string) { if (await field.inputValue() !== value) await field.fill(value); }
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
  private async segment(name: Segment["name"], unmeasured: boolean, segments: Segment[], action: () => Promise<void>) {
    if (unmeasured) { await action(); return; }
    segments.push({ name, counts: await measure(this.page, `${name}-${Date.now()}.json`, confirmationKinds, action) });
  }

  /** /capture with this sample's source in the list (outside the measurement), then the file through its panel. */
  async file(sample: Sample, events: Event[], unmeasured: boolean) {
    const page = this.page, segments: Segment[] = [];
    await page.goto("/capture");
    const options = page.locator("#capture-source option"), created = options.filter({ hasText: this.connectionName }), more = page.getByRole("button", { name: "取得元の続きを表示", exact: true });
    await expect.poll(async () => await created.count() > 0 || await more.count() > 0).toBe(true);
    while (await created.count() === 0) { await expect(more).toBeEnabled(); const shown = await options.count(); await activate(more, this.keyboard); await expect.poll(async () => await created.count() > 0 || await options.count() > shown).toBe(true); }
    const file = csvOf(fill(set.files[sample.input.file!], this.context.tag, this.context.day), fill(set.files, this.context.tag, this.context.day));
    const answers = new Map(events.flatMap(e => e.answer.filter((a): a is LogAnswer => a.kind !== "none").map(a => [a.row, a] as const)));
    // A re-export answers by the earlier file's rows: the changed version is linked, every other row replays.
    const panel = page.getByTestId("paypay-import");
    let reviewing = false;
    await this.segment("route", unmeasured, segments, async () => {
      await this.choose(page.getByLabel("取得元", { exact: true }), (await created.first().getAttribute("value"))!);
      await page.getByLabel("JSON・決済CSV・ヘルスケアの書き出し", { exact: true }).setInputFiles({ name: file.name, mimeType: "text/csv", buffer: Buffer.from(file.text, "utf8") });
      await expect(panel).toBeVisible();
      for (const [i, method] of (await panel.locator("select").evaluateAll(list => list.map(s => (s as HTMLSelectElement).labels?.[0]?.textContent ?? ""))).entries()) {
        const key = Object.keys(set.accounts).find(k => method.includes(`「${set.accounts[k]}」`));
        if (key) await this.chooseListed(panel.locator(`#paypay-account-${i}`), this.context.accounts[key].name, panel.getByRole("button", { name: "口座の続きを表示", exact: true }));
      }
      await activate(panel.getByRole("button", { name: `${file.rows.length}件を取り込む`, exact: true }), this.keyboard);
      await expect(panel.getByTestId("paypay-progress")).toContainText(`${file.rows.length}件を取り込みました`);
      reviewing = await panel.getByRole("region", { name: "取り込み内容の確認" }).or(panel.getByTestId("paypay-review-done")).first().evaluate(e => e.getAttribute("aria-label") === "取り込み内容の確認");
    });
    if (!reviewing) { this.notes.push("確認する支払い・返金なし（再送）"); return segments; }
    await this.segment("review", unmeasured, segments, async () => {
      for (;;) {
        const review = panel.getByRole("region", { name: "取り込み内容の確認" }), done = panel.getByTestId("paypay-review-done");
        await expect(review.or(done).first()).toBeVisible();
        if (await done.isVisible()) break;
        await this.reviewOne(review, answers, unmeasured);
      }
    });
    await activate(panel.getByRole("button", { name: "一覧を更新する", exact: true }), this.keyboard);
    return segments;
  }
  private async reviewOne(review: Locator, answers: Map<string, LogAnswer>, unmeasured: boolean) {
    const page = this.page;
    // The row is known by its 取引番号 (PP<tag><row>), the first part of the source identifier ([number, direction]).
    const identity = /取得識別子 (\S+)/.exec((await review.getByText("取得識別子", { exact: false }).first().textContent()) ?? "")?.[1] ?? "";
    const number = (() => { try { return String(JSON.parse(identity)[0]); } catch { return identity; } })();
    const row = number.startsWith(`PP${this.context.tag}`) ? number.slice(`PP${this.context.tag}`.length) : number;
    const diff = review.getByRole("region", { name: "反映する差分" });
    if (await review.getByText("同じ識別子の訂正版です", { exact: false }).count()) {
      await activate(review.getByRole("button", { name: "反映する差分を確認", exact: true }), this.keyboard);
      await expect(diff).toBeVisible();
      this.notes.push(`${row}: 訂正版を既存の記録と照合`);
      await sending(page, "ingestion.link", () => activate(diff.getByRole("button", { name: "確認した既存の記録と照合済みにする（記録は変更しません）", exact: true }), this.keyboard));
      return;
    }
    const answer = answers.get(row);
    if (!answer) throw new Error(`no answer for row ${row} (${identity})`);
    const target = this.targets.get(answer.target)!, account = this.context.accounts[answer.account];
    const purchaseSelect = review.getByLabel(answer.kind === "refund" ? "返金された購入の支出" : "購入の支出", { exact: true });
    const accountSelect = review.getByLabel(answer.kind === "refund" ? "入金した口座" : "支払口座", { exact: true });
    // The proposal arrives after the item: wait for the purchase list, then read what the review opened with.
    await expect.poll(async () => await purchaseSelect.locator("option").count()).toBeGreaterThan(1);
    if (answer.kind === "payment") await expect(purchaseSelect).not.toHaveAttribute("data-proposal", "reading");
    await expect(accountSelect).not.toHaveAttribute("data-account", "reading");
    const proposed = await purchaseSelect.inputValue();
    if (answer.kind === "payment" && !unmeasured) this.proposals.push({ row: answer.row, proposed: proposed || null, answer: target.transaction_id, matched: proposed === target.transaction_id });
    if (proposed !== target.transaction_id) {
      if (proposed) { this.corrected = true; this.notes.push(`${answer.row}: 提案された購入を選び直した`); }
      await this.chooseListed(purchaseSelect, target.title, review.getByRole("button", { name: "購入の続きを表示", exact: true }));
    }
    if (await accountSelect.inputValue() !== account.id) { this.corrected = true; this.notes.push(`${answer.row}: 口座を選び直した`); await this.chooseListed(accountSelect, account.name, review.getByRole("button", { name: "口座の続きを表示", exact: true })); }
    await activate(review.getByRole("button", { name: "反映する差分を確認", exact: true }), this.keyboard);
    await expect(diff).toBeVisible();
    const similar = diff.getByRole("checkbox", { name: "既処理と比べ、別の出来事として追加します" });
    if (await similar.count()) { this.notes.push(`${answer.row}: 似た記録あり`); if (this.keyboard) { await similar.focus(); await similar.press("Space"); } else await similar.check(); }
    await sending(page, "ingestion.apply", () => activate(diff.getByRole("button", { name: "確認した内容で反映", exact: true }), this.keyboard));
  }

  /** The household and purchase screens, each opened with its target shown (the opening is outside the measurement). */
  async manual(steps: Step[]) {
    const page = this.page, segments: Segment[] = [], day = dayAt(this.context.day), period = `from=${day}&to=${day}&tz=Asia%2FTokyo`;
    const first = steps[0], target = this.targets.get(first.target)!;
    await page.goto(first.operation === "refund" ? `/records/purchase/${target.purchase_id}?${period}` : `/manage/money?f-kind=transactions&f-status=active&f-id=${target.transaction_id}&${period}`);
    if (first.operation === "refund") await expect(page.getByRole("button", { name: "返金を記録", exact: true })).toBeEnabled();
    else await expect(page.getByRole("button", { name: "口座と支払を関連付ける", exact: true })).toBeVisible();
    await this.segment("route", false, segments, async () => {
      let refund: string | null = null;
      for (const step of steps) {
        const editor = page.getByTestId("finance-editor");
        if (step.operation === "refund") {
          await activate(page.getByRole("button", { name: "返金を記録", exact: true }), this.keyboard);
          const section = page.locator("section").filter({ has: page.getByRole("heading", { name: "返金を記録", exact: true }) });
          await section.getByRole("textbox").first().fill(step.amount);
          await activate(section.getByRole("button", { name: "返金内容を確認", exact: true }), this.keyboard);
          refund = String((await sending(page, "transaction.refund", () => activate(section.getByRole("button", { name: "返金を記録する", exact: true }), this.keyboard))).transaction_id);
          await expect(page.getByText("返金を記録しました。", { exact: false })).toBeVisible();
          continue;
        }
        if (step.operation === "post_refund") {
          await page.goto(`/manage/money?f-kind=transactions&f-status=active&f-id=${refund}&${period}`);
          await expect(page.getByRole("button", { name: "口座と支払を関連付ける", exact: true }).first()).toBeVisible();
        }
        await activate(page.getByRole("button", { name: "口座と支払を関連付ける", exact: true }).first(), this.keyboard);
        await expect(editor).toBeVisible();
        await this.fillIfDifferent(editor.getByLabel("今回関連付ける額（円）", { exact: true }), step.amount);
        await this.fillIfDifferent(editor.getByLabel("支払日（不明なら空欄）", { exact: true }), step.paid_on ?? "");
        await this.chooseListed(editor.locator("#finance-account"), this.context.accounts[step.account!].name, editor.getByRole("button", { name: /口座.*の続きを読み込む/ }));
        await sending(page, "finance.transaction.post", () => activate(editor.getByRole("button", { name: "口座と支払を関連付ける", exact: true }), this.keyboard));
        await expect(page.getByTestId("finance-saved")).toBeVisible();
      }
    });
    return segments;
  }
}

/* ---------- aggregates (procedure 「合格条件」; burden per answer, the units of 1件あたり) ---------- */
function aggregate(results: Record<string, unknown>[]) {
  type R = { sample: string; events: string[]; route: string; outcome: string; burden: Counts & { units: number; saves: number }; correction: Counts | null; accuracy: Accuracy[]; records: { invariants: string[] }; proposals: { matched: boolean; proposed: string | null }[] };
  const done = results.filter(r => !("error" in r)) as unknown as R[];
  const median = (values: number[]) => { if (!values.length) return null; const v = [...values].sort((a, b) => a - b), m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
  const rate = (hit: number, of: number) => of ? Math.round(hit / of * 1000) / 1000 : null;
  const perUnit = (list: R[]) => {
    const units = list.reduce((n, r) => n + r.burden.units, 0);
    if (!units) return null;
    const total = (pick: (r: R) => number) => Math.round(list.reduce((n, r) => n + pick(r), 0) / units * 100) / 100;
    return { samples: list.length, units, fields_and_choices: total(r => r.burden.input_fields + r.burden.choice_fields), confirmations: total(r => r.burden.confirmations), saves: total(r => r.burden.saves), page_transitions: total(r => r.burden.page_transitions), median_elapsed_ms_per_unit: median(list.map(r => r.burden.elapsed_ms / r.burden.units)) };
  };
  const route = done.filter(r => r.route === "paypay_csv"), manual = done.filter(r => r.route === "finance_manual");
  const accuracies = route.flatMap(r => r.accuracy), represented = accuracies.filter(a => a.kind !== "none"), fields = represented.flatMap(a => a.fields);
  const byKind = Object.fromEntries(["payment", "refund"].map(kind => { const of = represented.filter(a => a.kind === kind), f = of.flatMap(a => a.fields); return [kind, { rows: of.length, type_match: rate(of.filter(a => a.type_match).length, of.length), precision: rate(f.filter(x => x.result === "match").length, f.filter(x => ["match", "mismatch", "guess"].includes(x.result)).length), recall: rate(f.filter(x => x.result === "match").length, f.filter(x => ["match", "mismatch", "miss"].includes(x.result)).length) }]; }));
  // Same events: the route's per-answer burden over the events that have a manual baseline, beside that baseline.
  const baselineEvents = new Set(manual.flatMap(r => r.events));
  const main = route.find(r => r.sample === "main-csv");
  const reviewed = route.filter(r => r.correction);
  const proposals = route.flatMap(r => r.proposals);
  const all = perUnit(route), baseline = perUnit(manual);
  const a = { type_match: rate(represented.filter(x => x.type_match).length, represented.length), precision: rate(fields.filter(x => x.result === "match").length, fields.filter(x => ["match", "mismatch", "guess"].includes(x.result)).length), recall: rate(fields.filter(x => x.result === "match").length, fields.filter(x => ["match", "mismatch", "miss"].includes(x.result)).length), amount: rate(represented.filter(x => x.amount_match).length, represented.length), date: rate(represented.filter(x => x.date_match).length, represented.length), both: rate(represented.filter(x => x.amount_match && x.date_match).length, represented.length), waiting: rate(accuracies.filter(x => x.waiting_kept).length, accuracies.filter(x => x.kind === "none").length) };
  // The thresholds recorded before the first run (design document, 「PayPay公式CSVの合成サンプルv2」).
  const checks = {
    measured: done.length === results.length, records: done.every(r => (r.records as unknown as { ok: boolean }).ok), invariants: done.every(r => !r.records.invariants.length),
    type_match: (a.type_match ?? 0) >= 0.9, precision: (a.precision ?? 0) >= 0.95, recall: (a.recall ?? 0) >= 0.7, amount_exact: a.amount === 1, date_exact: a.date === 1, both_exact: a.both === 1, waiting_kept: a.waiting === 1,
    fields_and_choices: !!all && !!baseline && all.fields_and_choices <= baseline.fields_and_choices, confirmations: !!all && !!baseline && all.confirmations <= baseline.confirmations, page_transitions: !!all && !!baseline && all.page_transitions <= baseline.page_transitions,
  };
  const gate = { ...checks, pass: Object.values(checks).every(Boolean) };
  return {
    gate,
    outcomes: Object.fromEntries(done.map(r => [r.sample, r.outcome])),
    accuracy: {
      type_match: rate(represented.filter(a => a.type_match).length, represented.length),
      precision: rate(fields.filter(x => x.result === "match").length, fields.filter(x => ["match", "mismatch", "guess"].includes(x.result)).length),
      recall: rate(fields.filter(x => x.result === "match").length, fields.filter(x => ["match", "mismatch", "miss"].includes(x.result)).length),
      unknown_kept: fields.filter(x => x.result === "unknown_kept").length,
      amount_exact: rate(represented.filter(a => a.amount_match).length, represented.length), date_exact: rate(represented.filter(a => a.date_match).length, represented.length),
      both_exact: rate(represented.filter(a => a.amount_match && a.date_match).length, represented.length),
      waiting_kept: rate(accuracies.filter(a => a.waiting_kept).length, accuracies.filter(a => a.kind === "none").length),
      by_kind: byKind,
      proposals: { shown: proposals.filter(p => p.proposed).length, matched: proposals.filter(p => p.proposed && p.matched).length, wrong: proposals.filter(p => p.proposed && !p.matched).length, none: proposals.filter(p => !p.proposed).length },
    },
    invariant_violations: done.reduce((n, r) => n + r.records.invariants.length, 0),
    burden_all: perUnit(route), manual_baseline: perUnit(manual),
    burden_main_file: main ? perUnit([main]) : null, baseline_events: [...baselineEvents],
    correction: { reached: reviewed.length, fields_and_choices: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.input_fields + r.correction!.choice_fields, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, confirmations: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.confirmations, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, page_transitions: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.page_transitions, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, median_elapsed_ms: median(reviewed.map(r => r.correction!.elapsed_ms / r.burden.units)) },
  };
}
