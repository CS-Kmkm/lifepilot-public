// The `challenge` split of the IE diary corpus (#229 A05), schema lifepilot.eval.diary-gold/v2 (with the optional
// doc-level `distractors` key). Own personas (C01-C03), own wording pool (shared with no other split) and own PRNG
// streams, so the A03 docs stay byte-identical. Each doc combines cases the other splits keep apart: several statuses in
// one doc, a relative date two days ahead, another person's activity or purchase (no gold event: an event predicted for
// it is an other-person error) and a negated purchase.
import { DIARY_SCHEMA, event, writer } from "../scenarios/diary.mjs";
import { addDays, minutesOf, stream, timeOf } from "../scenarios/util.mjs";

export const CHALLENGE_PHENOMENA = ["mixed-status", "other-person", "other-person-purchase", "purchase-negation"];
export const CHALLENGE_PERSONAS = ["C01", "C02", "C03"];

export const CHALLENGE_POOL = {
  date: d => { const [y, m, day] = d.split("-").map(Number); return `${y}.${m}.${day}`; },
  time: t => `${Math.floor(minutesOf(t) / 60)}時${String(minutesOf(t) % 60).padStart(2, "0")}分`,
  duration: n => `${n}分ほど`, amount: n => `税込${n}円`, quantity: (n, unit) => `${n}${unit}`,
  interval: "{start}開始、{end}終了で{title}。", purchase: "{item}を{quantity}購入、支払いは{amount}。",
  negated: "{title}は結局やらなかった。", negated_purchase: "{item}は買わずに帰った。",
  planned: "{relative}の{start}に{title}をするつもり。", relative: "明後日",
  other: "{person}が{title}をしていた。", other_purchase: "{person}が{item}を買ってきてくれた。",
  // Filler states no activity, purchase or action of another person (each would be an event without gold).
  filler: ["駅前が工事中だった。", "夜になって少し冷えた。", "空に薄い雲がかかっていた。", "風の音が一日中聞こえた。"],
};

const ACTIVITIES = [["ジョギング", "exercise"], ["掃除", "household"], ["洗濯", "household"], ["料理", "food"], ["読書", "learning"], ["会議", "work"], ["ヨガ", "exercise"]];
const ITEMS = [["牛乳", "本"], ["卵", "パック"], ["食パン", "袋"], ["りんご", "個"], ["米", "袋"]];
export const CHALLENGE_PEOPLE = ["夫", "妻", "母", "兄", "同僚"];

const pickTimes = rng => { const start = rng.int(14, 36) * 30, length = rng.int(2, 8) * 15; return [timeOf(start), timeOf(Math.min(start + length, 23 * 60 + 45))]; };

/** A sentence that mentions someone else; returns the distractor record (whole sentence span). */
function distractor(w, frame, values, type, anchor) {
  const start = w.doc.text.length;
  w.doc.frame(frame, values);
  return { kind: "other-person", type, anchor, span: { start, end: w.doc.text.length } };
}

function challengeDoc(phenomenon, rng, date) {
  const pool = CHALLENGE_POOL;
  const w = writer(pool, rng, date);
  const distractors = [];
  w.header();
  const [first, second, third] = rng.sample(ACTIVITIES, 3);
  switch (phenomenon) {
    case "mixed-status": {
      const s = w.doc.frame(pool.negated, { title: first[0] });
      w.events.push(event("e1", "activity", "negated", { title: first[0], domain: first[1], local_date: date }, w.dated({ title: s.title }), [s.title]));
      w.interval(second, ...pickTimes(rng));
      const start = timeOf(rng.int(8, 18) * 60);
      const p = w.doc.frame(pool.planned, { relative: pool.relative, start: pool.time(start), title: third[0] });
      w.events.push(event(`e${w.events.length + 1}`, "activity", "planned", { title: third[0], domain: third[1], local_date: addDays(date, 2), start }, { title: p.title, local_date: [p.relative], start: p.start }, [p.title]));
      break;
    }
    case "other-person":
      distractors.push(distractor(w, pool.other, { person: rng.pick(CHALLENGE_PEOPLE), title: first[0] }, "activity", first[0]));
      w.interval(second, ...pickTimes(rng));
      break;
    case "other-person-purchase": {
      const [mine, theirs] = rng.sample(ITEMS, 2);
      distractors.push(distractor(w, pool.other_purchase, { person: rng.pick(CHALLENGE_PEOPLE), item: theirs[0] }, "purchase_item", theirs[0]));
      w.purchase(mine, rng.int(1, 3), rng.int(10, 60) * 10);
      break;
    }
    case "purchase-negation": {
      const [skipped, bought] = rng.sample(ITEMS, 2);
      const s = w.doc.frame(pool.negated_purchase, { item: skipped[0] });
      w.events.push(event("e1", "purchase_item", "negated", { item: skipped[0], local_date: date }, w.dated({ item: s.item }), [s.item]));
      w.purchase(bought, rng.int(1, 3), rng.int(10, 60) * 10);
      break;
    }
    default: throw new Error(`unknown challenge phenomenon ${phenomenon}`);
  }
  w.filler();
  return { text: w.doc.text, events: w.events, distractors };
}

/** Challenge docs: one per persona and phenomenon, from per-persona streams `challenge/<id>`. */
export function challengeDocs(seed) {
  const docs = [];
  for (const persona of CHALLENGE_PERSONAS) {
    const rng = stream(seed, `challenge/${persona}`);
    let date = `${2201 + rng.int(0, 9)}-${String(rng.int(1, 12)).padStart(2, "0")}-${String(rng.int(1, 28)).padStart(2, "0")}`;
    for (const phenomenon of CHALLENGE_PHENOMENA) {
      const { text, events, distractors } = challengeDoc(phenomenon, rng, date);
      docs.push({ schema: DIARY_SCHEMA, doc_id: `chl-${persona}-${phenomenon}`, data_kind: "synthetic", split: "challenge", group: { kind: "persona", id: persona }, template_pool: "challenge", phenomena: [phenomenon], source: { kind: "generator" }, text, events, ...(distractors.length ? { distractors } : {}) });
      date = addDays(date, rng.int(1, 3));
    }
  }
  return docs;
}
