import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REQUIRED_COVERAGE, SCENARIOS, atusInterval } from "./scenarios/catalog.mjs";
import { DIARY_SCHEMA, PERSONAS, PHENOMENA, POOLS, SPLITS } from "./scenarios/diary.mjs";
import { generate, writeScenarioSet } from "./scenarios/generate.mjs";
import { evaluateCheck, resolve, seedOrder, seedScenarios } from "./scenarios/seed.mjs";
import { canonicalJson, sha256, stableUuid, stream } from "./scenarios/util.mjs";

// A look-alike ATUS respondent-day (lifepilot.eval.atus-day/v1), not real data: a data code (50xxxx) and a sleep past midnight.
const atusDay = (id, split) => ({ id, split, diary_date: "20250131", diary_day: 6, provenance: { dataset: "atus-2025" }, activities: [
  { seq: 1, code: "010101", area: "sleep", start: "04:00:00", stop: "06:30:00", duration_min: 150 },
  { seq: 2, code: "020201", area: "household", start: "06:30:00", stop: "07:00:00", duration_min: 30 },
  { seq: 3, code: "500106", area: null, start: "07:00:00", stop: "07:15:00", duration_min: 15 },
  { seq: 4, code: "050101", area: "work", start: "07:15:00", stop: "17:00:00", duration_min: 585 },
  { seq: 5, code: "110101", area: "food", start: "17:00:00", stop: "17:30:00", duration_min: 30 },
  { seq: 6, code: "010101", area: "sleep", start: "22:30:00", stop: "07:10:00", duration_min: 330 },
] });
const atus = { available: true, reason: null, sample_sha256: "x".repeat(64), days: [atusDay("1", "dev"), atusDay("2", "dev"), atusDay("3", "dev"), atusDay("4", "validation"), atusDay("5", "test")] };
const full = generate({ seed: 229, atus });

test("generation is deterministic per seed and writes byte-identical files", () => {
  assert.equal(canonicalJson(generate({ seed: 229, atus })), canonicalJson(full));
  assert.notEqual(canonicalJson(generate({ seed: 230, atus }).docs), canonicalJson(full.docs));
  const dirs = [mkdtempSync(join(tmpdir(), "sc-a-")), mkdtempSync(join(tmpdir(), "sc-b-"))];
  try {
    const [a, b] = dirs.map(dir => writeScenarioSet(dir, { seed: 229, ...generate({ seed: 229, atus }) }));
    assert.deepEqual(a.files, b.files);
    assert.equal(readFileSync(join(dirs[0], "ie/docs.jsonl"), "utf8"), readFileSync(join(dirs[1], "ie/docs.jsonl"), "utf8"));
    assert.ok(a.ie.synthetic.docs > 0 && a.ie["semi-synthetic"].docs === 5, "series counted apart");
  } finally { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
});

test("one stream per name: other streams do not shift when a name is added", () => {
  const a = stream(229, "scenario/SC-X"), b = stream(229, "scenario/SC-X");
  assert.deepEqual([a.next(), a.next()], [b.next(), b.next()]);
  assert.notEqual(stream(229, "scenario/SC-Y").next(), stream(229, "scenario/SC-X").next());
  assert.match(stableUuid("a", "b"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("the catalog covers every required item and keeps SC, ACC and S names apart", () => {
  const covered = new Set(SCENARIOS.flatMap(scenario => scenario.coverage));
  assert.deepEqual(REQUIRED_COVERAGE.filter(tag => !covered.has(tag)), []);
  const ids = SCENARIOS.map(scenario => scenario.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const scenario of SCENARIOS) {
    assert.match(scenario.id, /^SC-[A-Z0-9-]+$/);
    for (const acc of scenario.relates_to.acc) assert.match(acc, /^ACC-(0[1-9]|1[0-5])[ab]?$/);
    for (const scene of scenario.relates_to.baseline_scenes) assert.match(scene, /^S[1-6]$/);
    assert.ok(["synthetic", "semi-synthetic"].includes(scenario.data_kind));
  }
  assert.equal(SCENARIOS.find(scenario => scenario.requires.includes("atus")).data_kind, "semi-synthetic");
});

test("plans are well formed: own date windows, earlier references only, unique operation keys", () => {
  const keys = new Set();
  const years = new Map();
  for (const fixture of full.fixtures) {
    assert.equal(fixture.status, "ready", fixture.id);
    const scenario = SCENARIOS.find(item => item.id === fixture.id);
    const seen = new Set();
    for (const step of fixture.steps) {
      assert.ok(!seen.has(step.id), `${fixture.id}: duplicate step ${step.id}`);
      const text = JSON.stringify(step);
      for (const [, reference] of text.matchAll(/"\$ref":"(\w+)\./g)) assert.ok(seen.has(reference), `${fixture.id}/${step.id} refers to ${reference} before it ran`);
      for (const [, reference] of text.matchAll(/\{(\w+)\.\w+/g)) assert.ok(seen.has(reference), `${fixture.id}/${step.id} path refers to ${reference}`);
      seen.add(step.id);
      if (step.type === "command") { assert.ok(!keys.has(step.payload.operation_key), "operation keys are unique"); keys.add(step.payload.operation_key); }
      assert.ok(Buffer.byteLength(text) < 1024 * 1024, "body under the 1 MiB limit");
      for (const title of [step.payload?.title].filter(Boolean)) assert.ok([...title].length <= 500);
    }
    const dates = [...JSON.stringify(fixture).matchAll(/\b(\d{4})-\d{2}-\d{2}\b/g)].map(match => Number(match[1]));
    if (!scenario.year) { assert.deepEqual(dates, []); continue; }
    for (const year of dates) { assert.ok(year >= scenario.year && year < scenario.year + 5, `${fixture.id}: ${year} outside its window`); assert.ok(year <= 2199); }
    for (const [other, start] of years) assert.ok(Math.abs(start - scenario.year) >= 5, `${fixture.id} and ${other} windows overlap`);
    years.set(fixture.id, scenario.year);
  }
  assert.equal(full.fixtures.find(fixture => fixture.id === "SC-DENSE-DAY").steps.length, 120);
  assert.equal(full.fixtures.find(fixture => fixture.id === "SC-MANY-ITEM-PURCHASE").steps[0].payload.lines.length, 60);
});

test("#248: ATUS sleeps of every shape become valid sleep records (nap, night, after midnight)", () => {
  const shapes = (id, split) => ({ id, split, diary_date: "20250131", diary_day: 6, provenance: { dataset: "atus-2025" }, activities: [
    { seq: 1, code: "010101", area: "sleep", start: "04:00:00", stop: "06:00:00", duration_min: 120 },
    { seq: 2, code: "050101", area: "work", start: "06:00:00", stop: "12:00:00", duration_min: 360 },
    { seq: 3, code: "010101", area: "sleep", start: "12:30:00", stop: "13:10:00", duration_min: 40 },
    { seq: 4, code: "010101", area: "sleep", start: "23:00:00", stop: "02:00:00", duration_min: 180 },
    { seq: 5, code: "010101", area: "sleep", start: "02:30:00", stop: "03:45:00", duration_min: 75 },
  ] });
  const generated = generate({ seed: 229, atus: { available: true, reason: null, sample_sha256: "y".repeat(64), days: [shapes("a", "dev"), shapes("b", "dev"), shapes("c", "dev")] } });
  const fixture = generated.fixtures.find(item => item.id === "SC-ATUS-DAYS");
  const sleeps = fixture.steps.filter(step => step.kind === "sleep.create");
  assert.equal(sleeps.length, 9, "nap, night and after-midnight sleep per day (the first, boundary sleep is skipped)");
  for (const step of sleeps) {
    const minutes = (Date.parse(step.payload.bed.end) - Date.parse(step.payload.bed.start)) / 60_000;
    assert.equal(step.payload.sleep_minutes, minutes);
    assert.ok(minutes > 0 && minutes <= 1440);
    assert.equal(step.payload.sleep_date, step.payload.bed.end.slice(0, 10), "waking date, also after midnight");
  }
  const [nap, night, late] = sleeps.slice(0, 3).map(step => step.payload);
  assert.deepEqual([nap.sleep_minutes, night.sleep_minutes, late.sleep_minutes], [40, 180, 75]);
  assert.equal(nap.sleep_date, nap.bed.start.slice(0, 10), "a nap ends on its own day");
  assert.notEqual(late.bed.start.slice(0, 10), nap.bed.start.slice(0, 10), "an after-midnight sleep starts on the next day");
  const sleepChecks = fixture.checks.filter(check => check.path.startsWith("/api/lp2/sleep"));
  assert.deepEqual(sleepChecks.map(check => check.count), [3, 3, 3]);
});

test("ATUS days: data codes are not seeded, a sleep past midnight ends on the next day, missing data is reported", () => {
  const fixture = full.fixtures.find(item => item.id === "SC-ATUS-DAYS");
  assert.deepEqual(fixture.provenance.record_ids, ["1", "2", "3"], "UI fixtures take dev days only");
  assert.equal(fixture.steps.length, 3 * 4, "the 50xxxx data code and the first activity (start cut at 04:00) are skipped");
  // The end is `stop`, not start + duration_min (which the conversion cuts at the 04:00 diary boundary).
  assert.deepEqual(atusInterval("2170-04-01", { start: "22:30:00", stop: "07:10:00", duration_min: 330 }), { start: { date: "2170-04-01", time: "22:30" }, end: { date: "2170-04-02", time: "07:10" } });
  assert.deepEqual(atusInterval("2170-04-01", { start: "02:00:00", stop: "03:00:00", duration_min: 60 }), { start: { date: "2170-04-02", time: "02:00" }, end: { date: "2170-04-02", time: "03:00" } });
  const dates = fixture.steps.map(step => (step.payload.time ?? step.payload.bed).start.slice(0, 10));
  // #248: ATUS sleep is seeded as a sleep record (bed interval, waking date, minutes), every other activity as an activity.
  const sleeps = fixture.steps.filter(step => step.kind === "sleep.create");
  assert.equal(sleeps.length, 3, "one sleep past midnight per look-alike day");
  for (const step of sleeps) {
    assert.equal(step.payload.sleep_date, step.payload.bed.end.slice(0, 10), "the sleep date is the waking date");
    assert.equal(step.payload.sleep_minutes, 520, "22:30 to 07:10");
    assert.equal(step.payload.quality, null);
  }
  assert.ok(!fixture.steps.some(step => step.kind === "activity.create" && step.payload.title === "睡眠"));
  // The generated checks: the sleep view counts the day's sleeps; the timeline still counts the untitled bed interval but
  // does not look for 睡眠 by title.
  const sleepChecks = fixture.checks.filter(check => check.path.startsWith("/api/lp2/sleep"));
  assert.equal(sleepChecks.length, 3);
  for (const check of sleepChecks) { assert.equal(check.count, 1); assert.match(check.path, /from=(\d{4}-\d{2}-\d{2})&to=\1/); }
  const timelineChecks = fixture.checks.filter(check => check.path.startsWith("/api/lp2/timeline"));
  assert.ok(timelineChecks.every(check => !check.titles.includes("睡眠")));
  assert.ok(timelineChecks.some(check => check.count === 4), "the day's three activities plus the bed interval of the night sleep");
  assert.ok(new Set(dates.map(date => date.slice(0, 7))).size >= 3, "each respondent-day in its own month");
  const docs = full.docs.filter(doc => doc.data_kind === "semi-synthetic");
  assert.ok(docs.every(doc => doc.events.every(event => event.attributes.start !== "04:00")), "the 04:00 diary boundary is not written as a start");
  assert.ok(docs.flatMap(doc => doc.events).some(event => event.attributes.end === "07:10"), "the real stop is written");
  const missing = generate({ seed: 229 });
  assert.equal(missing.fixtures.find(item => item.id === "SC-ATUS-DAYS").status, "unavailable");
  assert.ok(missing.docs.every(doc => doc.data_kind === "synthetic"), "no semi-synthetic doc is invented without ATUS");
});

// Parses a rendered time surface of any pool back to HH:MM.
const parseTime = surface => {
  const match = surface.match(/^(午前|午後)?(\d{1,2})(?:時(半|(\d{1,2})分)?|:(\d{2}))$/);
  assert.ok(match, `time surface ${surface}`);
  const hour = Number(match[2]) + (match[1] === "午後" ? 12 : 0), minutes = match[3] === "半" ? 30 : Number(match[4] ?? match[5] ?? 0);
  return `${String(hour).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
};

test("gold events are observable: every attribute has a span whose text renders its value", () => {
  for (const doc of full.docs) {
    assert.ok(![...doc.text].some(char => char.codePointAt(0) > 0xffff), "BMP only: offsets equal code points");
    const slice = span => { assert.ok(span.start >= 0 && span.end > span.start && span.end <= doc.text.length, `${doc.doc_id}: span`); return doc.text.slice(span.start, span.end); };
    for (const event of doc.events) {
      assert.ok(["actual", "planned", "negated"].includes(event.status));
      assert.ok(event.mentions.length >= 1);
      for (const key of event.unobservable) assert.ok(!(key in event.attributes), `${doc.doc_id}/${event.event_id}: ${key} is both gold and unobservable`);
      for (const [key, value] of Object.entries(event.attributes)) {
        const spans = event.evidence[key];
        assert.ok(spans?.length, `${doc.doc_id}/${event.event_id}: ${key} has no evidence`);
        const surface = slice(spans[0]);
        if (key === "title" || key === "item") assert.equal(surface, value);
        if (key === "start" || key === "end") assert.equal(parseTime(surface), value);
        if (key === "amount") assert.equal(Number(surface.replace(/\D/g, "")), value);
        if (key === "quantity") assert.equal(Number(surface.match(/^\d+/)[0]), value);
        if (key === "unit") assert.ok(surface.endsWith(value));
        if (key === "duration_minutes") { const hours = surface.match(/(\d+)時間/), minutes = surface.match(/(\d+)分/); assert.equal((hours ? Number(hours[1]) * 60 : 0) + (minutes ? Number(minutes[1]) : 0), value); }
        if (key === "local_date") assert.ok(/\d/.test(surface) || ["明日", "あした", "翌日"].includes(surface), `${doc.doc_id}: date evidence ${surface}`);
      }
    }
  }
});

test("phenomena: empty, negation, plan, correction, duplicate, missing values, cross-midnight", () => {
  const docs = phenomenon => full.docs.filter(doc => doc.data_kind === "synthetic" && doc.phenomena.includes(phenomenon));
  for (const phenomenon of PHENOMENA) assert.equal(docs(phenomenon).length, PERSONAS.length, phenomenon);
  for (const doc of docs("empty")) assert.deepEqual(doc.events, []);
  for (const doc of docs("negation")) assert.equal(doc.events[0].status, "negated");
  for (const doc of docs("plan")) assert.equal(doc.events.at(-1).status, "planned");
  for (const doc of docs("correction")) {
    const [event] = doc.events, [correction] = event.corrections;
    assert.notEqual(correction.superseded_value, event.attributes.duration_minutes, "the later value wins");
    assert.ok(correction.evidence[0].end <= event.evidence.duration_minutes[0].start, "the superseded span comes first");
  }
  for (const doc of docs("duplicate")) {
    assert.equal(doc.events.length, 1, "two mentions are one event");
    const [first, second] = doc.events[0].mentions.map(span => doc.text.slice(span.start, span.end));
    assert.equal(first, second);
  }
  for (const doc of docs("missing-time")) assert.ok(doc.events[0].unobservable.includes("start") && !("start" in doc.events[0].attributes));
  for (const doc of docs("missing-date")) for (const event of doc.events) assert.ok(event.unobservable.includes("local_date"));
  for (const doc of docs("cross-midnight")) assert.ok(doc.events[0].attributes.end_local_date > doc.events[0].attributes.local_date);
  for (const doc of docs("many-items")) assert.equal(doc.events.length, 12);
  for (const doc of docs("long")) assert.ok(doc.text.length > 400 && doc.events.length === 12, `${doc.doc_id}: ${doc.text.length} chars`);
  const atusCrossing = full.docs.filter(doc => doc.data_kind === "semi-synthetic").flatMap(doc => doc.events).filter(event => event.attributes.end <= event.attributes.start);
  assert.ok(atusCrossing.length > 0, "the look-alike has a sleep past midnight");
  for (const event of atusCrossing) assert.ok(event.unobservable.includes("end_local_date"));
});

test("splits: by persona or ATUS respondent-day, wording pools disjoint per split", () => {
  const groups = new Map();
  for (const doc of full.docs) {
    const key = `${doc.group.kind}/${doc.group.id}`;
    assert.equal(groups.get(key) ?? doc.split, doc.split, `${key} is in one split only`);
    groups.set(key, doc.split);
    assert.equal(doc.template_pool, doc.split);
  }
  for (const persona of PERSONAS) assert.equal(groups.get(`persona/${persona.id}`), persona.split);
  for (const day of atus.days) assert.equal(groups.get(`atus-respondent-day/${day.id}`), day.split, "the A02 split is kept");
  assert.equal(SPLITS.length, POOLS.length);
  // Sentence frames, fillers and fixed words are disjoint; of the value formats, date and time differ per pool, while
  // durations under an hour and quantities may coincide (documented in scenarios.md).
  const frames = POOLS.map(pool => Object.values(pool).flat().filter(value => typeof value === "string"));
  for (let a = 0; a < frames.length; a++) for (let b = a + 1; b < frames.length; b++) assert.deepEqual(frames[a].filter(frame => frames[b].includes(frame)), [], `pools ${SPLITS[a]} and ${SPLITS[b]} share a frame`);
  for (const format of ["date", "time"]) for (const value of format === "date" ? ["2101-04-03", "2101-12-30"] : ["07:00", "07:30", "09:15", "23:45"]) {
    const rendered = POOLS.map(pool => pool[format](value));
    assert.equal(new Set(rendered).size, POOLS.length, `${format}(${value}) differs per pool: ${rendered.join(" / ")}`);
  }
});

test("#240 phenomena are appended: docs of the A03 phenomena are unchanged in content", () => {
  // sha256 of canonicalJson(docs) generated by main 029826b (before other-person and linked existed, schema diary-gold/v1).
  // The docs now carry schema diary-gold/v2 (#240); the hash is taken with v1 substituted, so every other byte is compared.
  const a03 = ["basic", "missing-time", "missing-date", "cross-midnight", "negation", "plan", "correction", "duplicate", "long", "many-items", "empty"];
  assert.deepEqual(PHENOMENA.slice(0, a03.length), a03, "new phenomena only at the end");
  assert.equal(DIARY_SCHEMA, "lifepilot.eval.diary-gold/v2");
  assert.ok(full.docs.every(doc => doc.schema === DIARY_SCHEMA));
  const hash = docs => sha256(canonicalJson(docs.filter(doc => doc.data_kind === "semi-synthetic" || a03.includes(doc.phenomena[0])).map(doc => ({ ...doc, schema: "lifepilot.eval.diary-gold/v1" }))));
  assert.equal(hash(generate({ seed: 229 }).docs), "4949622631a044367acad486133d3b6b004125588c2a16585ec3929f3c293349");
  assert.equal(hash(generate({ seed: 7 }).docs), "4d4f0a0537b3215cb042de5857b4e63ba29104943ca8513dadb57baee50ebe42");
  // The ATUS look-alike docs changed on purpose in #248 (sleep typed `sleep`); their synthetic part is the seed-229 hash
  // above, and the semi-synthetic texts are pinned in the next test.
  assert.equal(hash(full.docs.filter(doc => doc.data_kind === "synthetic")), "4949622631a044367acad486133d3b6b004125588c2a16585ec3929f3c293349");
  // The whole look-alike set at generator version 3 (#248), semi-synthetic gold included: any later change to the ATUS
  // gold events must update this on purpose.
  assert.equal(hash(full.docs), "ee6934b5a783bbf6f75358298e5859ab3bc185088e5dbafd78ad060299d66520", "full set at generator v3");
  for (const doc of full.docs.filter(doc => doc.data_kind === "semi-synthetic" || a03.includes(doc.phenomena[0]))) assert.ok(!("distractors" in doc) && !("relations" in doc), doc.doc_id);
});

test("#248: ATUS sleep is a sleep event; the semi-synthetic texts are unchanged", () => {
  const atusDocs = full.docs.filter(doc => doc.data_kind === "semi-synthetic");
  // sha256 of the texts generated before #248 (main 31b5847): only the gold changed.
  assert.equal(sha256(JSON.stringify(atusDocs.map(doc => doc.text))), "07440cba99b50ff10801c4f7475d078d055140b352158665b9b941dbf9b6ebf8");
  const sleep = atusDocs.flatMap(doc => doc.events.filter(event => event.source_activity?.code?.startsWith("0101")).map(event => ({ doc, event })));
  assert.equal(sleep.length, 5);
  for (const { doc, event } of sleep) {
    assert.equal(event.type, "sleep");
    assert.ok(!("title" in event.attributes) && !("title" in event.evidence));
    assert.deepEqual(Object.keys(event.attributes).sort(), ["end", "local_date", "start"]);
    assert.equal(doc.text.slice(event.mentions[0].start, event.mentions[0].end), "睡眠");
    assert.ok(event.unobservable.every(key => ["local_date", "start", "end", "end_local_date"].includes(key)));
  }
  assert.ok(!atusDocs.some(doc => doc.events.some(event => event.attributes.title === "睡眠")));
});

test("other-person: gold is the narrator's events only; the other person's activity and purchase are distractors", () => {
  const docs = full.docs.filter(doc => doc.phenomena[0] === "other-person");
  assert.equal(docs.length, PERSONAS.length);
  for (const doc of docs) {
    const pool = POOLS[SPLITS.indexOf(doc.split)];
    assert.deepEqual(doc.distractors.map(d => d.type), ["activity", "purchase_item"]);
    for (const d of doc.distractors) {
      assert.equal(d.kind, "other-person");
      assert.ok(d.span.start >= 0 && d.span.start < d.span.end && d.span.end <= doc.text.length, doc.doc_id);
      const sentence = doc.text.slice(d.span.start, d.span.end);
      assert.ok(sentence.includes(d.anchor) && pool.people.some(person => sentence.includes(person)), `${doc.doc_id}: ${sentence}`);
      assert.ok(!doc.events.some(e => (e.attributes.title ?? e.attributes.item) === d.anchor), "the other person's thing is not a gold event");
      for (const e of doc.events) for (const m of e.mentions) assert.ok(m.end <= d.span.start || m.start >= d.span.end, "no gold mention inside a distractor");
    }
    assert.deepEqual(doc.events.map(e => `${e.type}/${e.status}`), ["activity/actual", "purchase_item/actual"]);
  }
});

test("linked: a uses relation from the activity to the purchase it used, with the referring phrase as evidence", () => {
  const docs = full.docs.filter(doc => doc.phenomena[0] === "linked");
  assert.equal(docs.length, PERSONAS.length);
  for (const doc of docs) {
    assert.equal(doc.relations.length, 1);
    const [relation] = doc.relations;
    const head = doc.events.find(e => e.event_id === relation.head), tail = doc.events.find(e => e.event_id === relation.tail);
    assert.equal(relation.type, "uses");
    assert.equal(head.type, "activity");
    assert.equal(tail.type, "purchase_item");
    assert.deepEqual(Object.keys(head.attributes).sort(), ["local_date", "title"]);
    const [evidence] = relation.evidence;
    assert.ok(evidence.start >= 0 && evidence.start < evidence.end && evidence.end <= doc.text.length);
    const phrase = doc.text.slice(evidence.start, evidence.end);
    assert.ok(phrase.endsWith(tail.attributes.item), `${doc.doc_id}: ${phrase}`);
    assert.ok(evidence.start > tail.evidence.item[0].end && evidence.end <= head.evidence.title[0].start, "the reference follows the purchase and precedes the use");
    assert.equal(tail.mentions.length, 2, "the referring phrase is a second mention of the purchase");
  }
});

test("resolve: answers by reference and URL segments", () => {
  const saved = { a: { id: "x y", refs: [{ id: "r" }] } };
  assert.deepEqual(resolve({ id: { $ref: "a.id" }, list: [{ $ref: "a.refs" }], plain: 1 }, saved), { id: "x y", list: [[{ id: "r" }]], plain: 1 });
  assert.equal(resolve("/api?id={a.id}", saved), "/api?id=x%20y");
  assert.throws(() => resolve({ $ref: "b.id" }, saved), /step b has no answer/);
  assert.throws(() => resolve({ $ref: "a.nope" }, saved), /no such field/);
});

test("evaluateCheck reports every mismatch", () => {
  const items = [{ title: "a", authorized: false }, { name: "b" }];
  assert.deepEqual(evaluateCheck({ count: 2, titles: ["a", "b"] }, { body: { items }, items }), []);
  assert.match(evaluateCheck({ count: 3, titles: ["c"] }, { body: { items }, items }).join("|"), /count 2, expected 3.*\|title missing: c/);
  assert.deepEqual(evaluateCheck({ find: { title: "a" }, equals: { authorized: false } }, { body: { items }, items }), []);
  assert.deepEqual(evaluateCheck({ find: { title: "z" } }, { body: { items }, items }), ['no item matches {"title":"z"}']);
  assert.deepEqual(evaluateCheck({ excludes: { "config.visible": "w" }, length: { lines: 1 } }, { body: { config: { visible: ["f"] }, lines: [1] }, items: null }), []);
  assert.match(evaluateCheck({ excludes: { "config.visible": "w" } }, { body: { config: { visible: ["w"] } }, items: null })[0], /includes "w"/);
});

test("seedScenarios: order, expected refusals, a failed step stops only its scenario", async () => {
  const fixture = (id, requires, steps, checks = [{ id: "c1", path: "/api/list?single=1", count: 1 }]) => ({ id, data_kind: "synthetic", status: "ready", requires, steps, checks });
  const fixtures = [
    fixture("SC-SETTINGS", ["global-settings"], [{ id: "s1", type: "command", kind: "ok", payload: {} }]),
    fixture("SC-BROKEN", [], [{ id: "s1", type: "command", kind: "fail", payload: {} }, { id: "s2", type: "command", kind: "ok", payload: {} }]),
    fixture("SC-STALE", [], [{ id: "s1", type: "command", kind: "ok", payload: {} }, { id: "s2", type: "command", kind: "stale", payload: { ref: { $ref: "s1.id" } }, expect_status: 409 }], [{ id: "c1", path: "/api/list?paged=1", count: 1 }]),
    fixture("SC-EMPTY", ["fresh-database"], [], []),
    { id: "SC-ATUS", data_kind: "semi-synthetic", status: "unavailable", reason: "not converted", requires: ["atus"], steps: [], checks: [] },
  ];
  assert.deepEqual(seedOrder(fixtures).map(item => item.id), ["SC-EMPTY", "SC-BROKEN", "SC-STALE", "SC-ATUS", "SC-SETTINGS"]);
  const sent = [];
  const http = {
    async post(path, body) { sent.push(body.kind); return body.kind === "fail" ? { status: 422, text: "bad", json: null } : body.kind === "stale" ? { status: 409, text: "", json: null } : { status: 200, json: { id: "made" }, text: "" }; },
    async get(path) { return { status: 200, json: { items: [{ title: "t" }], next_cursor: path.includes("paged") && !path.includes("cursor") ? "n" : null }, text: "" }; },
  };
  const report = await seedScenarios(http, fixtures);
  assert.deepEqual(sent, ["fail", "ok", "stale", "ok"], "the broken scenario stops at its failed step");
  const by = Object.fromEntries(report.scenarios.map(result => [result.id, result]));
  assert.equal(by["SC-BROKEN"].status, "failed");
  assert.equal(by["SC-BROKEN"].checks[0].status, "not run");
  assert.equal(by["SC-STALE"].status, "failed", "two pages of one item each make 2, not the expected 1");
  assert.equal(by["SC-STALE"].checks[0].items, 2, "pages are followed");
  assert.equal(by["SC-ATUS"].status, "unavailable");
  assert.equal(report.ok, false);
  assert.deepEqual(report.totals, { scenarios: 5, passed: 2, failed: 2, unavailable: 1 });
  assert.deepEqual(report.series["semi-synthetic"], { scenarios: 1, passed: 0 });
});
