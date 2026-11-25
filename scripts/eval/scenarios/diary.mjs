// Diary texts and observable gold events for IE evaluation (#229 A03), schema lifepilot.eval.diary-gold/v2.
// Every gold attribute is a value rendered in the text, with its character span. Facts the generator knew but did not
// render are listed in `unobservable` and are never gold: nothing absent from the text is filled in.
// Wording pools are disjoint per split (dev / validation / test), so similar generations never cross splits.
// diary-gold/v2 (#240) = v1 plus the optional doc-level keys `distractors[]` (another person's activity or purchase:
// no gold event) and `relations[]` (`uses`: an activity used a purchased item); a v1 doc is a valid v2 doc. Docs of
// earlier phenomena carry neither key and differ from their v1 form only in `schema`: new phenomena are appended to
// PHENOMENA, so they draw from each persona's stream after the old ones.
import { addDays, minutesOf, stream, timeOf } from "./util.mjs";
import { atusDomains, atusTitle, boundaryStart } from "./catalog.mjs";

export const DIARY_SCHEMA = "lifepilot.eval.diary-gold/v2";
export const SPLITS = ["dev", "validation", "test"];
export const PHENOMENA = ["basic", "missing-time", "missing-date", "cross-midnight", "negation", "plan", "correction", "duplicate", "long", "many-items", "empty", "other-person", "linked"];

// One entry per split: index 0 dev, 1 validation, 2 test. A test asserts no frame is shared across splits.
const weekday = date => "日月火水木金土"[new Date(`${date}T00:00:00Z`).getUTCDay()];
const ymd = date => date.split("-").map(Number);
export const POOLS = [
  {
    date: d => { const [y, m, day] = ymd(d); return `${y}年${m}月${day}日`; },
    time: t => { const [h, m] = [Math.floor(minutesOf(t) / 60), minutesOf(t) % 60]; return m === 0 ? `${h}時` : m === 30 ? `${h}時半` : `${h}時${m}分`; },
    duration: n => `${n}分`, amount: n => `${n}円`, quantity: (n, unit) => `${n}${unit}`,
    interval: "{start}から{end}まで{title}をした。", duration_frame: "{title}を{duration}した。", bare: "{title}をした。",
    purchase: "{item}を{quantity}買って{amount}だった。", sleep: "{start}に寝て、{next}{end}に起きた。", next: "翌朝",
    negated: "今日は{title}をしなかった。", planned: "{relative}{start}から{title}の予定。", relative: "明日",
    correction: "{title}を{old}した、いや、{duration}だった。", again: "さっきの{title}は気持ちよかった。", shopping: "スーパーでまとめ買いをした。",
    other: "{person}が{title}をやっていた。", other_purchase: "{person}が{item}を買って帰ってきた。", people: ["父", "姉"],
    use: "その{item}で{title}をした。",
    filler: ["天気がよかった。", "少し眠い。", "夕方は風が強かった。", "部屋の窓から夕焼けが見えた。", "特に変わったことはない一日だった。", "ラジオで古い歌が流れていた。"],
  },
  {
    date: d => { const [y, m, day] = ymd(d); return `${y}/${m}/${day}`; },
    time: t => `${Math.floor(minutesOf(t) / 60)}:${String(minutesOf(t) % 60).padStart(2, "0")}`,
    duration: n => `${n}分間`, amount: n => `¥${n}`, quantity: (n, unit) => `${n}${unit}`,
    interval: "{title}を{start}〜{end}にやった。", duration_frame: "{title}、{duration}。", bare: "{title}もやった。",
    purchase: "{item}{quantity}、{amount}。", sleep: "就寝{start}、起床は{next}{end}。", next: "翌朝の",
    negated: "{title}はできなかった。", planned: "{relative}は{start}に{title}を入れている。", relative: "あした",
    correction: "{title}は{old}…と思ったけど実際は{duration}。", again: "{title}、またやりたい。", shopping: "まとめて買い出し。",
    other: "{person}、{title}してた。", other_purchase: "{person}、{item}を買ってた。", people: ["弟", "友人"],
    use: "買った{item}を使って{title}。",
    filler: ["曇りで肌寒い。", "頭が少し重かった。", "道に猫がいた。", "メールの返事を考えていた。", "静かな一日。", "窓を開けると涼しかった。"],
  },
  {
    date: d => { const [y, m, day] = ymd(d); return `${y}年${m}月${day}日（${weekday(d)}）`; },
    time: t => { const h = Math.floor(minutesOf(t) / 60); return `${h < 12 ? "午前" : "午後"}${h % 12}時${String(minutesOf(t) % 60).padStart(2, "0")}分`; },
    duration: n => n >= 60 ? `${Math.floor(n / 60)}時間${n % 60 ? `${n % 60}分` : ""}` : `${n}分`, amount: n => `${n}円（税込）`, quantity: (n, unit) => `${n}${unit}`,
    interval: "{start}〜{end}は{title}。", duration_frame: "{title}に{duration}かけた。", bare: "あと{title}。",
    purchase: "{item}（{quantity}）を{amount}で購入。", sleep: "{start}に布団に入り、{next}{end}に目が覚めた。", next: "次の日の",
    negated: "{title}はお休みにした。", planned: "{relative}、{start}〜{title}予定。", relative: "翌日",
    correction: "{title}{old}（訂正：{duration}）。", again: "{title}のことをもう一度書いておく。", shopping: "買い物の記録。",
    other: "{person}は{title}をやっていたらしい。", other_purchase: "{item}は{person}が買ってきた。", people: ["祖父", "後輩"],
    use: "{item}は{title}に使った。",
    filler: ["雨が降ったり止んだり。", "お茶がおいしかった。", "電車が少し遅れていた。", "夜は虫の声がした。", "とくに何もなし。", "空が高かった。"],
  },
];

const ACTIVITIES = [["ジョギング", "exercise"], ["散歩", "exercise"], ["筋トレ", "exercise"], ["掃除", "household"], ["洗濯", "household"], ["料理", "food"], ["読書", "learning"], ["英語の勉強", "learning"], ["会議", "work"], ["資料作成", "work"], ["衣替え", "wardrobe"], ["ヨガ", "exercise"]];
// Purchased item -> an activity that uses it (phenomenon `linked`).
const LINKS = [[["牛乳", "本"], ["料理", "food"]], [["卵", "パック"], ["料理", "food"]], [["にんじん", "本"], ["料理", "food"]], [["鶏肉", "パック"], ["料理", "food"]], [["洗剤", "本"], ["洗濯", "household"]]];
const ITEMS = [["牛乳", "本"], ["卵", "パック"], ["洗剤", "本"], ["食パン", "袋"], ["りんご", "個"], ["トイレットペーパー", "パック"], ["豆腐", "丁"], ["納豆", "パック"], ["バナナ", "房"], ["米", "袋"], ["歯ブラシ", "本"], ["ティッシュ", "箱"], ["にんじん", "本"], ["玉ねぎ", "個"], ["鶏肉", "パック"]];

/** Builds one text while recording the span of every rendered value. Offsets count UTF-16 units; the text is BMP-only, so they equal code points. */
class Doc {
  constructor() { this.text = ""; }
  /** Appends a frame; `values` maps a placeholder to its surface. Returns the span of each placeholder. */
  frame(frame, values) {
    const spans = {};
    for (const part of frame.split(/(\{\w+\})/)) {
      const match = part.match(/^\{(\w+)\}$/);
      if (!match) { this.text += part; continue; }
      const surface = values[match[1]];
      if (surface === undefined) throw new Error(`frame ${frame}: no value for ${match[1]}`);
      spans[match[1]] = { start: this.text.length, end: this.text.length + surface.length };
      this.text += surface;
    }
    return spans;
  }
}

/** Gold of one event: rendered attributes with their spans; facts not rendered go to `unobservable`. */
export function event(id, type, status, facts, rendered, mentions, extra = {}) {
  const attributes = {}, evidence = {};
  for (const [key, spans] of Object.entries(rendered)) { attributes[key] = facts[key]; evidence[key] = [spans].flat(); }
  const unobservable = Object.keys(facts).filter(key => !(key in rendered)).sort();
  return { event_id: id, type, status, attributes, evidence, mentions, unobservable, ...extra };
}

/** The renderer of one doc: date header, events and filler, all from the split's pool. */
export function writer(pool, rng, date) {
  const doc = new Doc();
  const events = [];
  let header = null;
  const id = () => `e${events.length + 1}`;
  const api = {
    doc, events,
    header() { header = doc.frame("{date}\n", { date: pool.date(date) }).date; return header; },
    filler(count = 1) { for (const sentence of rng.sample(pool.filler, count)) doc.text += sentence; },
    dated(rendered) { return header ? { ...rendered, local_date: header } : rendered; },
    interval([title, domain], start, end, status = "actual") {
      const s = doc.frame(pool.interval, { title, start: pool.time(start), end: pool.time(end) });
      const facts = { title, domain, local_date: date, start, end };
      events.push(event(id(), "activity", status, facts, api.dated({ title: s.title, start: s.start, end: s.end }), [s.title]));
    },
    duration([title, domain], minutes) {
      const s = doc.frame(pool.duration_frame, { title, duration: pool.duration(minutes) });
      events.push(event(id(), "activity", "actual", { title, domain, local_date: date, duration_minutes: minutes }, api.dated({ title: s.title, duration_minutes: s.duration }), [s.title]));
    },
    bare([title, domain], start, end) {
      const s = doc.frame(pool.bare, { title });
      events.push(event(id(), "activity", "actual", { title, domain, local_date: date, start, end }, api.dated({ title: s.title }), [s.title]));
    },
    /** A sentence about another person's activity or purchase: no gold event, a doc-level distractor (whole sentence span). */
    distractor(frame, values, type, anchor) {
      const start = doc.text.length;
      doc.frame(frame, values);
      return { kind: "other-person", type, anchor, span: { start, end: doc.text.length } };
    },
    purchase([item, unit], quantity, amount) {
      const s = doc.frame(pool.purchase, { item, quantity: pool.quantity(quantity, unit), amount: pool.amount(amount) });
      events.push(event(id(), "purchase_item", "actual", { item, quantity, unit, amount, local_date: date }, api.dated({ item: s.item, quantity: s.quantity, unit: s.quantity, amount: s.amount }), [s.item]));
    },
  };
  return api;
}

const pickTimes = (rng, from, to, minLength = 30, maxLength = 120) => {
  const start = rng.int(from * 2, to * 2) * 30, length = rng.int(minLength / 15, maxLength / 15) * 15;
  return [timeOf(start), timeOf(Math.min(start + length, 23 * 60 + 45))];
};

/** One synthetic doc of a phenomenon. */
function synthetic(phenomenon, pool, rng, date) {
  const w = writer(pool, rng, date);
  const act = () => rng.pick(ACTIVITIES);
  const distractors = [], relations = [];
  switch (phenomenon) {
    case "basic": w.header(); w.interval(act(), ...pickTimes(rng, 6, 11)); w.duration(act(), rng.int(2, 8) * 10); w.purchase(rng.pick(ITEMS), rng.int(1, 3), rng.int(10, 60) * 10); break;
    case "missing-time": w.header(); w.bare(act(), ...pickTimes(rng, 6, 11)); w.interval(act(), ...pickTimes(rng, 13, 18)); break;
    case "missing-date": w.interval(act(), ...pickTimes(rng, 6, 11)); w.duration(act(), rng.int(2, 8) * 10); break;
    case "cross-midnight": {
      w.header();
      const start = timeOf(rng.int(22 * 4, 23 * 4 + 3) * 15), end = timeOf(rng.int(5 * 4, 7 * 4 + 2) * 15);
      const s = w.doc.frame(pool.sleep, { start: pool.time(start), end: pool.time(end), next: pool.next });
      w.events.push(event("e1", "sleep", "actual", { local_date: date, start, end, end_local_date: addDays(date, 1) }, { local_date: w.dated({}).local_date, start: s.start, end: s.end, end_local_date: s.next }, [s.start]));
      w.filler();
      break;
    }
    case "negation": {
      w.header();
      const [title, domain] = act();
      const s = w.doc.frame(pool.negated, { title });
      w.events.push(event("e1", "activity", "negated", { title, domain, local_date: date }, w.dated({ title: s.title }), [s.title]));
      w.interval(rng.pick(ACTIVITIES.filter(([other]) => other !== title)), ...pickTimes(rng, 13, 18));
      break;
    }
    case "plan": {
      w.header();
      w.interval(act(), ...pickTimes(rng, 8, 11));
      const [title, domain] = act(), start = timeOf(rng.int(8, 18) * 60);
      const s = w.doc.frame(pool.planned, { relative: pool.relative, start: pool.time(start), title });
      w.events.push(event(`e${w.events.length + 1}`, "activity", "planned", { title, domain, local_date: addDays(date, 1), start }, { title: s.title, local_date: [s.relative], start: s.start }, [s.title]));
      break;
    }
    case "correction": {
      w.header();
      const [title, domain] = act(), minutes = rng.int(2, 8) * 10, old = minutes + rng.int(1, 3) * 10;
      const s = w.doc.frame(pool.correction, { title, old: pool.duration(old), duration: pool.duration(minutes) });
      w.events.push(event("e1", "activity", "actual", { title, domain, local_date: date, duration_minutes: minutes }, w.dated({ title: s.title, duration_minutes: s.duration }), [s.title],
        { corrections: [{ attribute: "duration_minutes", superseded_value: old, evidence: [s.old] }] }));
      break;
    }
    case "duplicate": {
      w.header();
      const chosen = act();
      w.interval(chosen, ...pickTimes(rng, 6, 11));
      w.filler();
      const s = w.doc.frame(pool.again, { title: chosen[0] });
      // The second mention refers to the same event: one gold event with two mentions, not two events.
      w.events[0].mentions.push(s.title);
      break;
    }
    case "long": {
      w.header();
      const used = rng.sample(ACTIVITIES, 8);
      used.forEach((chosen, index) => {
        if (index % 2 === 0) w.interval(chosen, ...pickTimes(rng, 6 + index * 2, 7 + index * 2, 15, 60)); else w.duration(chosen, rng.int(1, 6) * 15);
        w.filler(3);
      });
      for (const item of rng.sample(ITEMS, 4)) { w.purchase(item, rng.int(1, 3), rng.int(10, 60) * 10); w.filler(3); }
      break;
    }
    case "many-items": {
      w.header();
      w.doc.text += pool.shopping;
      for (const item of rng.sample(ITEMS, 12)) w.purchase(item, rng.int(1, 4), rng.int(5, 80) * 10);
      break;
    }
    case "empty": w.header(); w.filler(3); break;
    case "other-person": {
      // Gold is the narrator's own events only; the other person's activity and purchase go to `distractors`.
      w.header();
      const [mine, theirs] = rng.sample(ACTIVITIES, 2), [bought, brought] = rng.sample(ITEMS, 2), [first, second] = rng.sample(pool.people, 2);
      distractors.push(w.distractor(pool.other, { person: first, title: theirs[0] }, "activity", theirs[0]));
      w.interval(mine, ...pickTimes(rng, 8, 17));
      w.purchase(bought, rng.int(1, 3), rng.int(10, 60) * 10);
      distractors.push(w.distractor(pool.other_purchase, { person: second, item: brought[0] }, "purchase_item", brought[0]));
      w.filler();
      break;
    }
    case "linked": {
      // The narrator buys an item and then uses it: a `uses` relation from the activity (head) to the purchase (tail),
      // with the referring phrase (the sentence up to the item, e.g. 「その牛乳」) as its evidence.
      w.header();
      const [[item, unit], [title, domain]] = rng.pick(LINKS);
      w.purchase([item, unit], rng.int(1, 3), rng.int(10, 60) * 10);
      const purchase = w.events.at(-1);
      w.filler();
      const start = w.doc.text.length;
      const s = w.doc.frame(pool.use, { item, title });
      purchase.mentions.push(s.item);
      const head = `e${w.events.length + 1}`;
      w.events.push(event(head, "activity", "actual", { title, domain, local_date: date }, w.dated({ title: s.title }), [s.title]));
      relations.push({ relation_id: "r1", type: "uses", head, tail: purchase.event_id, evidence: [{ start, end: s.item.end }] });
      break;
    }
    default: throw new Error(`unknown phenomenon ${phenomenon}`);
  }
  return { text: w.doc.text, events: w.events, distractors, relations };
}

/** Synthetic personas: split by persona, each persona writing one doc per phenomenon from its split's pool. */
export const PERSONAS = Array.from({ length: 12 }, (_, i) => ({ id: `P${String(i + 1).padStart(2, "0")}`, split: i < 6 ? "dev" : i < 9 ? "validation" : "test" }));

export function syntheticDocs(seed) {
  const docs = [];
  for (const persona of PERSONAS) {
    const rng = stream(seed, `persona/${persona.id}`);
    const pool = POOLS[SPLITS.indexOf(persona.split)];
    let date = `${2101 + rng.int(0, 9)}-${String(rng.int(1, 12)).padStart(2, "0")}-${String(rng.int(1, 28)).padStart(2, "0")}`;
    for (const phenomenon of PHENOMENA) {
      const { text, events, distractors, relations } = synthetic(phenomenon, pool, rng, date);
      docs.push({ schema: DIARY_SCHEMA, doc_id: `syn-${persona.id}-${phenomenon}`, data_kind: "synthetic", split: persona.split, group: { kind: "persona", id: persona.id }, template_pool: persona.split, phenomena: [phenomenon], source: { kind: "generator" }, text, events,
        ...(distractors.length ? { distractors } : {}), ...(relations.length ? { relations } : {}) });
      date = addDays(date, rng.int(1, 3));
    }
  }
  return docs;
}

/**
 * Semi-synthetic docs from ATUS respondent-days (one doc per day, never joined): the diary date and the activity times
 * are ATUS facts (start, stop); the Japanese wording and titles are generated. Only activities that start inside the
 * calendar day (04:00-23:59, ATUS days run 04:00-04:00) are written, so the header date is their true date; the first
 * activity, whose 04:00 start is only the diary boundary, is not. The end is `stop` (the converted duration is cut at
 * 04:00); an end after midnight is written as a time only, so its date is unobservable. The split is the A02 TUCASEID split.
 */
export function atusDocs(seed, days) {
  return days.map(record => {
    const rng = stream(seed, `atus/${record.id}`);
    const pool = POOLS[SPLITS.indexOf(record.split)];
    const date = `${record.diary_date.slice(0, 4)}-${record.diary_date.slice(4, 6)}-${record.diary_date.slice(6, 8)}`;
    const w = writer(pool, rng, date);
    w.header();
    const candidates = record.activities.filter(item => atusTitle(item) !== null && item.duration_min > 0 && item.start >= "04:00" && !boundaryStart(item));
    const chosen = rng.sample(candidates, Math.min(6, candidates.length)).sort((a, b) => a.seq - b.seq);
    let crossing = 0;
    for (const item of chosen) {
      const start = item.start.slice(0, 5), end = item.stop.slice(0, 5);
      w.interval([atusTitle(item), atusDomains(item)[0] ?? null], start, end);
      const last = w.events.at(-1);
      last.source_activity = { seq: item.seq, code: item.code };
      if (end <= start) { crossing++; last.unobservable = [...last.unobservable, "end_local_date"].sort(); }
      // ATUS sleep is LifePilot's sleep record (#248): the text stays "…睡眠をした", the gold event is `sleep` with its
      // times and date; the word 睡眠 remains its mention, and `title`/`domain` are not attributes of a sleep event.
      if (item.area === "sleep") {
        last.type = "sleep";
        delete last.attributes.title;
        delete last.evidence.title;
        last.unobservable = last.unobservable.filter(key => ["local_date", "start", "end", "end_local_date"].includes(key));
      }
    }
    return { schema: DIARY_SCHEMA, doc_id: `atus-${record.id}`, data_kind: "semi-synthetic", split: record.split, group: { kind: "atus-respondent-day", id: record.id }, template_pool: record.split,
      phenomena: ["atus-day", ...(crossing ? ["cross-midnight"] : []), ...(chosen.length === 0 ? ["empty"] : [])],
      source: { dataset: "atus-2025", record_id: record.id, synthetic_fields: ["text", "titles"], atus_fields: ["diary_date", "start", "stop"] }, text: w.doc.text, events: w.events };
  });
}
