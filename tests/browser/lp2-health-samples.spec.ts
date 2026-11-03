import { writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { activate, measure, type Counts } from "./burden";
import sampleFile from "./fixtures/acquisition-samples-v3.json";
import { parseAppleDate } from "../../src/features/lp2/ingestion/apple-health";

/*
 * #200: the Apple Health export route measured with the fixed synthetic sample acquisition-samples-v3, by the procedure of
 * docs/refactoring/acquisition-routes-design-20261020.md「精度・訂正時間・操作負担の評価手順」. The scenes, the fields and the
 * thresholds were fixed in that document (「Apple Healthの書き出しの合成サンプルv3（#200）」) before this was first run. The
 * values go to health-v3-*.json; the test requires every sample measured to its end, every record as its answer says with
 * no invariant violated, and each recorded threshold met: the gate in the aggregates.
 *
 * The operator: on /capture, chooses the source and the file, reads the default types, period and timezone, chooses the
 * answer's step source when asked, receives, applies the listed candidates together, then reviews each remaining one (a
 * similar record: added as a separate event). Rows with no candidate stay waiting. A resend or re-export goes to the same
 * source as the first file, with the panel's default period.
 * Manual baseline: the sleep and measurement forms of /domains/sleep, shown for the event's day before measuring.
 */

type Day = string;
type ActivityAnswer = { kind: "activity"; external_id: string[]; title: string; start: string; end: string; timezone: string; similar?: boolean };
type SleepAnswer = { kind: "sleep"; external_id: string[]; sleep_date: Day; sleep_minutes: number | null; bed: { start: string; end: string } | null };
type MeasurementAnswer = { kind: "measurement"; external_id: string[]; metric: string; value: number; unit: string; measured_on: Day; measured_at: string | null };
type NoneAnswer = { kind: "none"; reason: string; stays_waiting?: string[]; coverage?: string; replaces?: { metric: string; measured_on: Day; from: number; to: number } };
type Answer = ActivityAnswer | SleepAnswer | MeasurementAnswer | NoneAnswer;
type Event = { id: string; scene: string; setup?: { title: string; start: string; end: string }[]; answer: Answer[] };
type Element = { el: "Record" | "Workout"; type: string; source: string; start: string; end: string; value?: string; unit?: string; zone?: string };
type FileSpec = { name: string; export_date: string; samples?: Element[]; from?: string; add?: Element[] };
type Step = { kind: "sleep"; sleep_date?: Day; hours: string; minutes: string; bed?: { start_date: Day; start_time: string; end_date: Day; end_time: string } } | { kind: "measurement"; metric: string; unit: string; measured_on: Day; time?: string; value: string };
type Sample = { id: string; route: "health_export" | "health_manual"; events: string[]; division: string; prior?: string; input: { file?: string; steps?: Step[] } };
type Candidate = { kind: string; content?: Record<string, unknown> } | null;
type Item = { id: string; state: string; reason: string; connection_id: string; external_id: string | null; candidate: Candidate; ref: { id: string; type: string; revision: number }; effects: { id: string; type: string; status: string }[] };

const set = sampleFile as unknown as { version: string; timezone: string; step_source: string; events: Event[]; files: Record<string, FileSpec>; samples: Sample[] };
const confirmationKinds = ["ingestion.apply", "ingestion.apply_batch", "ingestion.link", "ingestion.reject", "sleep.create", "health.measurement.create"];
const origin = () => new URL(test.info().project.use.baseURL!).origin;
async function command<T>(page: Page, kind: string, payload: object): Promise<T> {
  const response = await page.request.post("/api/lp2/commands", { headers: { origin: origin() }, data: { kind, payload: { operation_key: crypto.randomUUID(), ...payload } } });
  expect(response.status(), `${kind}: ${await response.text()}`).toBe(200); return response.json();
}
async function read<T>(page: Page, path: string): Promise<T> { const response = await page.request.get(path); expect(response.status(), path).toBe(200); return response.json(); }
const dayAt = (time: number) => new Date(time).toISOString().slice(0, 10);
const dayMs = 86400000;
/** {tag} and {D+n}: the only per-run changes the procedure allows. */
function fill<T>(value: T, tag: string, base: number): T {
  return JSON.parse(JSON.stringify(value).replace(/\{tag\}/g, tag).replace(/\{D(?:\+(\d+))?\}/g, (_, n) => dayAt(base + Number(n ?? 0) * dayMs))) as T;
}
/**
 * An answer's identity as the adapter writes it: instants as UTC ISO strings (it stopped using the text the export wrote them
 * in after the PR #203 audit). The fixture keeps the dates as the export writes them; only this key is converted.
 */
const identity = (parts: string[]) => JSON.stringify(parts.map(p => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}$/.test(p) ? new Date(parseAppleDate(p).ms).toISOString() : p));
const attr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
/** The export as the adapter assumes it: a zip holding apple_health_export/export.xml. */
function exportOf(spec: FileSpec, files: Record<string, FileSpec>) {
  const samples = spec.from ? [...files[spec.from].samples!, ...spec.add ?? []] : spec.samples!;
  const element = (s: Element) => s.el === "Workout"
    ? `<Workout workoutActivityType="${s.type}" duration="30" durationUnit="min" sourceName="${attr(s.source)}" sourceVersion="1" creationDate="${s.end}" startDate="${s.start}" endDate="${s.end}">${s.zone ? `<MetadataEntry key="HKTimeZone" value="${s.zone}"/>` : ""}</Workout>`
    : `<Record type="${s.type}" sourceName="${attr(s.source)}" sourceVersion="1"${s.unit ? ` unit="${s.unit}"` : ""} creationDate="${s.end}" startDate="${s.start}" endDate="${s.end}" value="${s.value}"/>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n<!ELEMENT HealthData (ExportDate,Me,(Record|Workout)*)>\n]>\n<HealthData locale="ja_JP">\n <ExportDate value="${spec.export_date}"/>\n <Me HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexNotSet"/>\n ${samples.map(element).join("\n ")}\n</HealthData>\n`;
  const data = Buffer.from(xml, "utf8"), packed = deflateRawSync(data), name = Buffer.from("apple_health_export/export.xml");
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
  const directory = Buffer.concat([central, name]), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(local.length + name.length + packed.length, 16);
  return { name: spec.name, buffer: Buffer.concat([local, name, packed, directory, end]) };
}

/* ---------- accuracy of the candidate before review (fields fixed in the document for v3) ---------- */
type FieldResult = { field: string; answer: unknown; candidate: unknown; result: "match" | "mismatch" | "miss" | "guess" | "unknown_kept" };
type Accuracy = { event: string; kind: string; type_match: boolean; fields: FieldResult[]; date_match: boolean | null; value_match: boolean | null; waiting_kept: boolean | null };
/** A date-time is compared as the instant it names; any other value (a date, a zone name) as written. */
const instant = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? Date.parse(v) : v;
function pairsOf(answer: Exclude<Answer, NoneAnswer>, candidate: Candidate): [string, unknown, unknown][] {
  const c = (candidate?.content ?? {}) as Record<string, unknown>;
  if (answer.kind === "sleep") { const bed = c.bed as { start: string; end: string } | null | undefined; return [["sleep_date", answer.sleep_date, c.sleep_date], ["sleep_minutes", answer.sleep_minutes, c.sleep_minutes], ["bed_start", answer.bed?.start ?? null, bed?.start ?? null], ["bed_end", answer.bed?.end ?? null, bed?.end ?? null]]; }
  if (answer.kind === "measurement") return [["metric", answer.metric, c.metric], ["value", answer.value, c.value], ["unit", answer.unit, c.unit], ["measured_on", answer.measured_on, c.measured_on], ["measured_at", answer.measured_at, c.measured_at]];
  const time = (c.time ?? {}) as Record<string, unknown>;
  return [["title", answer.title, c.title], ["start", answer.start, time.start], ["end", answer.end, time.end], ["timezone", answer.timezone, time.timezone]];
}
function accuracy(event: string, answer: Answer, candidate: Candidate): Accuracy {
  if (answer.kind === "none") return { event, kind: "none", type_match: candidate === null, fields: [], date_match: null, value_match: null, waiting_kept: candidate === null };
  const typeMatch = candidate?.kind === answer.kind;
  const fields = pairsOf(answer, candidate).map(([field, value, got]): FieldResult => {
    const g = typeMatch ? got ?? null : null;
    if (!typeMatch) return { field, answer: value, candidate: g, result: value === null ? "unknown_kept" : "mismatch" };
    if (value === null && g === null) return { field, answer: value, candidate: g, result: "unknown_kept" };
    if (value === null) return { field, answer: value, candidate: g, result: "guess" };
    if (g === null) return { field, answer: value, candidate: g, result: "miss" };
    return { field, answer: value, candidate: g, result: instant(value) === instant(g) ? "match" : "mismatch" };
  });
  const by = (name: string) => fields.find(f => f.field === name)?.result === "match";
  const dateMatch = answer.kind === "sleep" ? by("sleep_date") : answer.kind === "measurement" ? by("measured_on") : by("start") && by("end");
  const valueMatch = answer.kind === "sleep" ? fields.find(f => f.field === "sleep_minutes")!.result !== "mismatch" && fields.find(f => f.field === "sleep_minutes")!.result !== "miss" : answer.kind === "measurement" ? by("value") : null;
  return { event, kind: answer.kind, type_match: typeMatch, fields, date_match: typeMatch && dateMatch, value_match: valueMatch, waiting_kept: null };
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
  return { sent, async stop() { page.off("response", onResponse); await Promise.all(pending); } };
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
for (const [width, keyboard] of conditions) test(`acquisition samples v3: the Apple Health export (${width}px, ${keyboard ? "keyboard" : "pointer"})`, async ({ page }) => {
  test.setTimeout(3600_000);
  page.setDefaultTimeout(60_000);
  await page.setViewportSize({ width, height: 1000 });
  const login = await page.request.post("/api/auth/login", { headers: { origin: origin() }, data: { password: process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local" } }); expect(login.status()).toBe(200);
  const only = (process.env.LP2_ACQUISITION_SAMPLES ?? "").split(",").filter(Boolean);
  const samples = set.samples.filter(s => !only.length || only.includes(s.id));
  const tag = crypto.randomUUID().slice(0, 8);
  // Each sample gets its own unused 20-day block; a resend or re-export reuses its first file's block and source.
  const blockDays = 20, blocks = samples.filter(s => !s.prior).length;
  let base = 0;
  for (let attempt = 0; attempt < 20 && !base; attempt++) {
    const candidate = Date.UTC(2100, 0, 1) + Math.floor(Math.random() * 30000) * dayMs;
    if (candidate + blocks * blockDays * dayMs > Date.UTC(2199, 11, 31)) continue;
    let free = true;
    for (let i = 0; i < blocks && free; i++) free = !(await read<{ items: unknown[] }>(page, `/api/lp2/search?from=${dayAt(candidate + i * blockDays * dayMs)}&to=${dayAt(candidate + ((i + 1) * blockDays - 1) * dayMs)}&undated=false&limit=1`)).items.length;
    if (free) base = candidate;
  }
  expect(base, "find unused far-future day blocks").toBeGreaterThan(0);
  const dialogs: string[] = [];
  let current = "";
  page.on("dialog", dialog => { dialogs.push(`${current}: ${dialog.type()} ${dialog.message()}`); void dialog.accept(); });
  const results: Record<string, unknown>[] = [], failures: string[] = [], firsts = new Map<string, { day: number; tag: string; connection: string; name: string }>();
  let block = 0;
  for (const sample of samples) {
    const first = sample.prior ? firsts.get(sample.prior) : undefined;
    if (sample.prior && !first) { failures.push(`${sample.id}: its first file ${sample.prior} was not run`); continue; }
    const day = first?.day ?? base + block++ * blockDays * dayMs, sampleTag = first?.tag ?? `${tag}${block.toString(36)}`;
    current = sample.id;
    try { results.push(await runSample(page, fill(sample, sampleTag, day), { tag: sampleTag, day, keyboard, first, firsts })); }
    catch (error) { failures.push(`${sample.id}: ${String(error).slice(0, 400)}`); results.push({ sample: sample.id, error: String(error).slice(0, 2000) }); }
  }
  const summary = { version: set.version, condition: { width, keyboard }, tag, base_day: dayAt(base), dialogs, failures, results, aggregates: aggregate(results) };
  const name = `health-v3-${width}-${keyboard ? "keyboard" : "pointer"}.json`;
  writeFileSync(test.info().outputPath(name), JSON.stringify(summary, null, 2));
  await test.info().attach(name, { body: JSON.stringify(summary, null, 2), contentType: "application/json" });
  console.log(JSON.stringify({ condition: name, failures, aggregates: summary.aggregates }));
  expect(failures, "every sample was measured to its end").toEqual([]);
  expect(dialogs, "no leave dialog").toEqual([]);
  expect(summary.aggregates.gate, "records, invariants and every recorded threshold").toMatchObject({ pass: true });
});

type Context = { tag: string; day: number; keyboard: boolean; first?: { connection: string; name: string }; firsts: Map<string, { day: number; tag: string; connection: string; name: string }> };
type Segment = { name: "route" | "review"; counts: Counts };
const eventsOf = (sample: Sample, tag: string, day: number) => sample.events.map(id => fill(set.events.find(e => e.id === id)!, tag, day));
const periodOf = (day: number) => `from=${dayAt(day)}&to=${dayAt(day + 19 * dayMs)}&tz=Asia%2FTokyo`;

async function runSample(page: Page, sample: Sample, context: Context) {
  const { tag, day } = context;
  const events = eventsOf(sample, tag, day);
  const setups: string[] = [];
  for (const setup of events.flatMap(e => e.setup ?? []))
    setups.push((await command<{ activity_id: string }>(page, "activity.create", { title: setup.title, activity_kind: "generic", time: { kind: "interval", start: setup.start, end: setup.end, timezone: set.timezone }, domains: [] })).activity_id);
  const connectionName = context.first?.name ?? `ヘルスケア計測-${tag}`;
  let connection = context.first?.connection ?? null;
  if (sample.route === "health_export" && !connection) connection = (await command<{ id: string }>(page, "ingestion.connection.save", { expected_revisions: [], name: connectionName, method: "file", authorized: true, auto_apply: false, external_send: false })).id;
  if (sample.route === "health_export" && !sample.prior) context.firsts.set(sample.id, { day, tag, connection: connection!, name: connectionName });
  const before = connection ? await items(page, connection) : [];
  const operator = new Operator(page, context, connectionName);
  const log = recorder(page);
  let segments: Segment[] = [];
  try { segments = sample.route === "health_export" ? await operator.file(sample, events) : await operator.manual(sample.input.steps!); } finally { await log.stop(); }
  const sent = log.sent;
  const verified = await verify(page, sample, events, context, connection, before, setups);
  const sum = (list: Segment[]) => list.reduce((n, s) => ({ input_fields: n.input_fields + s.counts.input_fields, choice_fields: n.choice_fields + s.counts.choice_fields, confirmations: n.confirmations + s.counts.confirmations, page_transitions: n.page_transitions + s.counts.page_transitions, activations: [...n.activations, ...s.counts.activations], elapsed_ms: n.elapsed_ms + s.counts.elapsed_ms }), { input_fields: 0, choice_fields: 0, confirmations: 0, page_transitions: 0, activations: [] as string[], elapsed_ms: 0 });
  const burden = sum(segments), correction = segments.some(s => s.name === "review") ? sum(segments.filter(s => s.name === "review")) : null;
  const units = events.reduce((n, e) => n + e.answer.length, 0);
  // Accuracy: each answer against the candidate received for its identity, before any review (first files only).
  const received = new Map(sent.filter(x => x.kind === "ingestion.receive" && x.status === 200).map(x => [String(x.payload.external_id), x.payload.candidate as Candidate]));
  const accuracies = sample.route === "health_export" && !sample.prior ? events.flatMap(e => e.answer.map(a => {
    const id = a.kind === "none" ? a.stays_waiting ? identity(a.stays_waiting) : null : identity(a.external_id);
    return id === null ? null : accuracy(e.id, a, received.has(id) ? received.get(id)! : null);
  }).filter((a): a is Accuracy => a !== null)) : [];
  const outcome = !verified.ok || verified.invariants.length ? "誤り" : "一致";
  return {
    sample: sample.id, events: sample.events, route: sample.route, division: sample.division, outcome, notes: operator.notes,
    records: verified, burden: { ...burden, saves: sent.filter(x => x.kind === "ingestion.receive").length, units, segments: segments.map(s => ({ name: s.name, ...s.counts })) },
    correction, accuracy: accuracies,
    commands: Object.entries(sent.reduce<Record<string, number>>((n, x) => ({ ...n, [x.kind]: (n[x.kind] ?? 0) + 1 }), {})).map(([kind, count]) => ({ kind, count })),
  };
}
async function items(page: Page, connection: string): Promise<Item[]> {
  const all: Item[] = [];
  let cursor: string | null = null;
  do { const page_: { items: Item[]; next_cursor: string | null } = await read<{ items: Item[]; next_cursor: string | null }>(page, `/api/lp2/ingestion?connection_id=${connection}&limit=100${cursor ? `&cursor=${cursor}` : ""}`); all.push(...page_.items); cursor = page_.next_cursor; } while (cursor);
  return all;
}

/** The records of the sample's day block, read back against the answers: nothing more, nothing merged, nothing as zero. */
async function verify(page: Page, sample: Sample, events: Event[], context: Context, connection: string | null, before: Item[], setups: string[]) {
  const notes: string[] = [], invariants: string[] = [];
  let ok = true;
  const fail = (note: string) => { ok = false; notes.push(note); };
  type SleepRow = { sleep: { id: string; sleep_date: string; sleep_minutes: number | null; bed_activity_id: string | null }; bed: { activity: { time: { start: string; end: string } } } | null };
  type MeasurementRow = { measurement: { id: string; metric: string; value: number; unit: string; measured_on: string; measured_at: string | null; source_label: string | null } };
  const period = periodOf(context.day);
  const sleeps = (await read<{ items: SleepRow[] }>(page, `/api/lp2/sleep?${period}&status=active&limit=100`)).items;
  const measurements = (await read<{ items: MeasurementRow[] }>(page, `/api/lp2/measurements?${period}&status=active&limit=100`)).items;
  // The records this sample's whole history should leave: a resend or re-export is checked against the first file's answers.
  const firstEvents = sample.prior ? eventsOf(set.samples.find(s => s.id === sample.prior)!, context.tag, context.day) : events;
  const expected = firstEvents.flatMap(e => e.answer).filter((a): a is Exclude<Answer, NoneAnswer> => a.kind !== "none").map(a => ({ ...a }));
  for (const replace of events.flatMap(e => e.answer).flatMap(a => a.kind === "none" && a.replaces ? [a.replaces] : []))
    for (const a of expected) if (a.kind === "measurement" && a.metric === replace.metric && a.measured_on === replace.measured_on && a.value === replace.from) a.value = replace.to;
  for (const a of expected.filter((x): x is SleepAnswer => x.kind === "sleep")) {
    const at = sleeps.findIndex(s => s.sleep.sleep_date === a.sleep_date && s.sleep.sleep_minutes === a.sleep_minutes && (a.bed === null ? s.sleep.bed_activity_id === null : !!s.bed && Date.parse(s.bed.activity.time.start) === Date.parse(a.bed.start) && Date.parse(s.bed.activity.time.end) === Date.parse(a.bed.end)));
    if (at < 0) fail(`睡眠 ${a.sleep_date} ${a.sleep_minutes}分 がない`); else sleeps.splice(at, 1);
  }
  if (sleeps.length) { fail(`正解にない睡眠 ${sleeps.length}件`); invariants.push("重複・誤統合"); }
  for (const a of expected.filter((x): x is MeasurementAnswer => x.kind === "measurement")) {
    const at = measurements.findIndex(m => m.measurement.metric === a.metric && Number(m.measurement.value) === a.value && m.measurement.unit === a.unit && m.measurement.measured_on === a.measured_on && (a.measured_at === null ? m.measurement.measured_at === null : m.measurement.measured_at !== null && Date.parse(m.measurement.measured_at) === Date.parse(a.measured_at)));
    if (at < 0) fail(`計測 ${a.metric} ${a.value} ${a.measured_on} がない`); else measurements.splice(at, 1);
  }
  if (measurements.length) { fail(`正解にない計測 ${measurements.map(m => `${m.measurement.metric}=${m.measurement.value}`).join(",")}`); invariants.push(measurements.some(m => Number(m.measurement.value) === 0) ? "空応答を0として記録した" : "重複・誤統合"); }
  if (connection) {
    const now = await items(page, connection), mine = now.filter(i => !before.some(b => b.id === i.id));
    // Activities: each workout answer is one active activity this source created, apart from the hand-entered one it overlaps.
    const activities: { id: string; title: string | null; time: { start: string; end: string; timezone: string } }[] = [];
    for (const effect of now.flatMap(i => i.effects).filter(e => e.type === "activity" && e.status === "active")) {
      const { activity } = await read<{ activity: { id: string; title: string | null; activity_kind: string; status: string; time: { start: string; end: string; timezone: string } } }>(page, `/api/lp2/activities?id=${effect.id}`);
      if (activity.activity_kind === "generic" && activity.status === "active") activities.push(activity);
    }
    for (const a of expected.filter((x): x is ActivityAnswer => x.kind === "activity")) {
      const at = activities.findIndex(x => x.title === a.title && Date.parse(x.time.start) === Date.parse(a.start) && Date.parse(x.time.end) === Date.parse(a.end) && x.time.timezone === a.timezone);
      if (at < 0) fail(`活動 ${a.title} がない`); else activities.splice(at, 1);
    }
    if (activities.length) { fail(`正解にない活動 ${activities.length}件`); invariants.push("重複・誤統合"); }
    for (const id of setups) { const { activity } = await read<{ activity: { status: string } }>(page, `/api/lp2/activities?id=${id}`); if (activity.status !== "active") { fail("手入力の活動が変わった"); invariants.push("時間の重なりだけで活動を一つにした"); } }
    for (const a of events.flatMap(e => e.answer).filter((x): x is NoneAnswer => x.kind === "none")) {
      if (a.stays_waiting) { const item = now.find(i => i.external_id === identity(a.stays_waiting!)); if (!item) fail("確認待ちに残す行の取得がない"); else if (item.state !== "needs_review" || item.candidate !== null) fail(`確認待ちに残す行が ${item.state}`); }
      if (a.coverage) { const periods = (await read<{ items: { data_type: string; sample_count: number | null }[] }>(page, `/api/lp2/ingestion?kind=periods&connection_id=${connection}`)).items; if (periods.find(p => p.data_type === a.coverage)?.sample_count !== 0) fail(`${a.coverage}の取得範囲が0件で残っていない`); }
      if (a.replaces) { const updated = mine.filter(i => i.state === "applied" && i.reason === "書き出し直しの新しい値で自動更新"); if (updated.length !== 1) fail(`自動の更新 ${updated.length}件`); }
    }
    if (sample.id === "W05-resend" && mine.length) invariants.push("再送で取得が増えた");
    if (sample.id === "W06-reexport" && mine.length !== 1) invariants.push(`新しい版で取得が${mine.length}件増えた`);
  }
  return { ok, notes, invariants };
}

class Operator {
  notes: string[] = [];
  constructor(private page: Page, private context: Context, private connectionName: string) {}
  private get keyboard() { return this.context.keyboard; }
  /** A radio or checkbox is chosen with Space from the keyboard (Enter does not toggle it). */
  private async toggle(target: Locator) { if (this.keyboard) { await target.focus(); await target.press("Space"); } else await target.click(); }
  private async choose(select: Locator, value: string) { if (this.keyboard) await select.focus(); await select.selectOption(value); }
  private async segment(name: Segment["name"], segments: Segment[], action: () => Promise<void>) { segments.push({ name, counts: await measure(this.page, `${name}-${Date.now()}.json`, confirmationKinds, action) }); }

  /** /capture with this sample's source in the list (outside the measurement), then the export through its panel. */
  async file(sample: Sample, events: Event[]) {
    const page = this.page, segments: Segment[] = [];
    await page.goto("/capture?tz=Asia%2FTokyo");
    const options = page.locator("#capture-source option"), created = options.filter({ hasText: this.connectionName }), more = page.getByRole("button", { name: "取得元の続きを表示", exact: true });
    await expect.poll(async () => await created.count() > 0 || await more.count() > 0).toBe(true);
    while (await created.count() === 0) { await expect(more).toBeEnabled(); const shown = await options.count(); await activate(more, this.keyboard); await expect.poll(async () => await created.count() > 0 || await options.count() > shown).toBe(true); }
    const file = exportOf(fill(set.files[sample.input.file!], this.context.tag, this.context.day), fill(set.files, this.context.tag, this.context.day));
    const panel = page.getByTestId("health-import"), similarIds = new Set(events.flatMap(e => e.answer).filter((a): a is ActivityAnswer => a.kind === "activity" && !!a.similar).map(a => identity(a.external_id)));
    let reviewing = false;
    await this.segment("route", segments, async () => {
      await this.choose(page.getByLabel("取得元", { exact: true }), (await created.first().getAttribute("value"))!);
      await page.getByLabel("JSON・決済CSV・ヘルスケアの書き出し", { exact: true }).setInputFiles({ name: file.name, mimeType: "application/zip", buffer: file.buffer });
      await expect(panel).toBeVisible();
      await activate(panel.getByRole("button", { name: "この範囲を読み込む", exact: true }), this.keyboard);
      await expect(panel.getByTestId("health-counts")).toBeVisible();
      const source = panel.getByLabel("歩数に使う作成元", { exact: true });
      if (await source.count() && await source.inputValue() !== set.step_source) await this.choose(source, set.step_source);
      await activate(panel.getByRole("button", { name: /件を取り込む$/ }), this.keyboard);
      await expect(panel.getByTestId("health-progress")).toContainText("件を取り込みました");
      const batch = panel.getByTestId("health-batch");
      await expect(batch).toBeVisible();
      const apply = batch.getByRole("button", { name: /件をまとめて反映$/ });
      await expect(apply.or(batch.getByTestId("health-review-done")).or(batch.getByRole("region", { name: "取り込み内容の確認" })).first()).toBeVisible();
      if (await apply.count()) { await sending(page, "ingestion.apply_batch", () => activate(apply, this.keyboard)); this.notes.push("まとめて反映"); }
      reviewing = await batch.getByRole("region", { name: "取り込み内容の確認" }).or(batch.getByTestId("health-review-done")).first().evaluate(e => e.getAttribute("aria-label") === "取り込み内容の確認");
    });
    if (reviewing) await this.segment("review", segments, async () => {
      const batch = panel.getByTestId("health-batch");
      for (;;) {
        const review = batch.getByRole("region", { name: "取り込み内容の確認" }), done = batch.getByTestId("health-review-done");
        await expect(review.or(done).first()).toBeVisible();
        if (await done.isVisible()) break;
        const identity = /取得識別子 (.+?) · 取得版/.exec((await review.getByText("取得識別子", { exact: false }).first().textContent()) ?? "")?.[1] ?? "";
        if (!similarIds.has(identity)) throw new Error(`unexpected one-by-one review: ${identity}`);
        await activate(review.getByRole("button", { name: "反映する差分を確認", exact: true }), this.keyboard);
        const diff = review.getByRole("region", { name: "反映する差分" });
        await expect(diff).toBeVisible();
        const similar = diff.getByRole("checkbox", { name: "既処理と比べ、別の出来事として追加します" });
        if (await similar.count()) { this.notes.push(`${identity}: 似た記録あり、別の出来事として反映`); if (this.keyboard) { await similar.focus(); await similar.press("Space"); } else await similar.check(); }
        await sending(page, "ingestion.apply", () => activate(diff.getByRole("button", { name: "確認した内容で反映", exact: true }), this.keyboard));
      }
    });
    await activate(panel.getByRole("button", { name: "一覧を更新する", exact: true }), this.keyboard);
    return segments;
  }

  /** /domains/sleep shown for the event's day (outside the measurement), then one entry. */
  async manual(steps: Step[]) {
    const page = this.page, segments: Segment[] = [];
    await page.goto(`/domains/sleep?${periodOf(this.context.day)}`);
    const entry = page.getByRole("region", { name: "記録する" });
    await expect(entry).toBeVisible();
    for (const step of steps) {
      if (step.kind === "measurement") { await this.toggle(entry.getByRole("radio", { name: "体調・計測" })); await expect(entry.getByRole("button", { name: "計測を保存", exact: true })).toBeVisible(); }
      await this.segment("route", segments, async () => {
        if (step.kind === "sleep") {
          await entry.getByLabel("眠った時間（時間）", { exact: true }).fill(step.hours);
          await entry.getByLabel("眠った時間（分）", { exact: true }).fill(step.minutes);
          if (step.bed) {
            await this.toggle(entry.getByLabel("布団にいた時間帯も記録する", { exact: true }));
            await entry.getByLabel("布団に入った日", { exact: true }).fill(step.bed.start_date);
            await entry.getByLabel("布団に入った時刻", { exact: true }).fill(step.bed.start_time);
            await entry.getByLabel("布団を出た日", { exact: true }).fill(step.bed.end_date);
            await entry.getByLabel("布団を出た時刻", { exact: true }).fill(step.bed.end_time);
          } else await entry.getByLabel("睡眠の日付（起きた日）", { exact: true }).fill(step.sleep_date!);
          await sending(page, "sleep.create", () => activate(entry.getByRole("button", { name: "睡眠を保存", exact: true }), this.keyboard));
          await expect(entry.getByText("睡眠を記録しました。")).toBeVisible();
          return;
        }
        const metric = entry.getByRole("radio", { name: step.metric, exact: true });
        if (!(await metric.isChecked())) await this.toggle(metric);
        await entry.getByLabel("測った日", { exact: true }).fill(step.measured_on);
        if (step.time) await entry.getByLabel("測った時刻（任意）", { exact: true }).fill(step.time);
        await entry.getByLabel(`${step.metric}（${step.unit}）`, { exact: true }).fill(step.value);
        await sending(page, "health.measurement.create", () => activate(entry.getByRole("button", { name: "計測を保存", exact: true }), this.keyboard));
        await expect(entry.getByText("計測を記録しました。")).toBeVisible();
      });
    }
    return segments;
  }
}

/* ---------- aggregates (procedure 「合格条件」; burden per answer, the units of 1件あたり) ---------- */
function aggregate(results: Record<string, unknown>[]) {
  type R = { sample: string; events: string[]; route: string; outcome: string; burden: Counts & { units: number; saves: number }; correction: Counts | null; accuracy: Accuracy[]; records: { ok: boolean; invariants: string[] } };
  const done = results.filter(r => !("error" in r)) as unknown as R[];
  const median = (values: number[]) => { if (!values.length) return null; const v = [...values].sort((a, b) => a - b), m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
  const rate = (hit: number, of: number) => of ? Math.round(hit / of * 1000) / 1000 : null;
  const perUnit = (list: R[]) => {
    const units = list.reduce((n, r) => n + r.burden.units, 0);
    if (!units) return null;
    const total = (pick: (r: R) => number) => Math.round(list.reduce((n, r) => n + pick(r), 0) / units * 100) / 100;
    return { samples: list.length, units, fields_and_choices: total(r => r.burden.input_fields + r.burden.choice_fields), confirmations: total(r => r.burden.confirmations), saves: total(r => r.burden.saves), page_transitions: total(r => r.burden.page_transitions), median_elapsed_ms_per_unit: median(list.map(r => r.burden.elapsed_ms / r.burden.units)) };
  };
  const route = done.filter(r => r.route === "health_export"), manual = done.filter(r => r.route === "health_manual");
  const accuracies = route.flatMap(r => r.accuracy), represented = accuracies.filter(a => a.kind !== "none"), fields = represented.flatMap(a => a.fields);
  const precision = (f: FieldResult[]) => rate(f.filter(x => x.result === "match").length, f.filter(x => ["match", "mismatch", "guess"].includes(x.result)).length);
  const recall = (f: FieldResult[]) => rate(f.filter(x => x.result === "match").length, f.filter(x => ["match", "mismatch", "miss"].includes(x.result)).length);
  const byKind = Object.fromEntries(["sleep", "measurement", "activity"].map(kind => { const of = represented.filter(a => a.kind === kind), f = of.flatMap(a => a.fields); return [kind, { rows: of.length, type_match: rate(of.filter(a => a.type_match).length, of.length), precision: precision(f), recall: recall(f) }]; }));
  const valued = represented.filter(a => a.value_match !== null);
  const a = { type_match: rate(represented.filter(x => x.type_match).length, represented.length), precision: precision(fields), recall: recall(fields), date: rate(represented.filter(x => x.date_match).length, represented.length), value: rate(valued.filter(x => x.value_match).length, valued.length), waiting: rate(accuracies.filter(x => x.waiting_kept).length, accuracies.filter(x => x.kind === "none").length) };
  const all = perUnit(route), baseline = perUnit(manual), baselineEvents = new Set(manual.flatMap(r => r.events));
  const sameEvents = (() => { const main = route.find(r => r.sample === "main-export"); return main ? { units: main.burden.units, events_with_baseline: main.events.filter(e => baselineEvents.has(e)) } : null; })();
  const reviewed = route.filter(r => r.correction);
  // The thresholds recorded before the first run (design document, 「Apple Healthの書き出しの合成サンプルv3（#200）」).
  const checks = {
    measured: done.length === results.length && results.length > 0, records: done.every(r => r.records.ok), invariants: done.every(r => !r.records.invariants.length),
    type_match: (a.type_match ?? 0) >= 0.9, precision: (a.precision ?? 0) >= 0.95, recall: (a.recall ?? 0) >= 0.7, date_exact: a.date === 1, value_exact: a.value === 1, waiting_kept: a.waiting === 1,
    fields_and_choices: !!all && !!baseline && all.fields_and_choices <= baseline.fields_and_choices, confirmations: !!all && !!baseline && all.confirmations <= baseline.confirmations, page_transitions: !!all && !!baseline && all.page_transitions <= baseline.page_transitions,
  };
  return {
    gate: { ...checks, pass: Object.values(checks).every(Boolean) },
    outcomes: Object.fromEntries(done.map(r => [r.sample, r.outcome])),
    accuracy: { ...a, unknown_kept: fields.filter(x => x.result === "unknown_kept").length, by_kind: byKind },
    invariant_violations: done.reduce((n, r) => n + r.records.invariants.length, 0),
    burden_all: all, manual_baseline: baseline, burden_main_file: perUnit(route.filter(r => r.sample === "main-export")), same_events: sameEvents,
    correction: { reached: reviewed.length, fields_and_choices: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.input_fields + r.correction!.choice_fields, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, confirmations: reviewed.length ? Math.round(reviewed.reduce((n, r) => n + r.correction!.confirmations, 0) / reviewed.reduce((n, r) => n + r.burden.units, 0) * 100) / 100 : null, median_elapsed_ms: median(reviewed.map(r => r.correction!.elapsed_ms / r.burden.units)) },
  };
}
