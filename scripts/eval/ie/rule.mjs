// A rule-based diary extractor (#229 A05): a reference baseline, not a product feature. It knows only the wording of
// the `dev` pool (written by reading dev docs), so its validation/test/challenge scores show how much a wording shift
// costs. Output: lifepilot.eval.ie-output/v2 (events with evidence spans, and `uses` relations). v2 (#248) knows the
// #240 dev wording (another person's actions are skipped; "その<item>で<activity>をした" links to the purchase) and
// returns ATUS sleep ("…睡眠をした") as a sleep event.
import { addDays } from "../scenarios/util.mjs";

export const RULE_VERSION = "2";
const TIME = String.raw`(\d{1,2})時(?:(半)|(\d{1,2})分)?`;
const toTime = (h, half, m) => `${String(Number(h)).padStart(2, "0")}:${half ? "30" : String(Number(m ?? 0)).padStart(2, "0")}`;

/** Sentence patterns of the dev pool; each returns events from a match with `indices` (the `d` flag). */
const PATTERNS = [
  { re: new RegExp(String.raw`^${TIME}に寝て、(翌朝)${TIME}に起きた$`, "d"), build: (m, ctx) => [{ type: "sleep", status: "actual", attributes: { start: toTime(m[1], m[2], m[3]), end: toTime(m[5], m[6], m[7]), ...(ctx.date ? { local_date: ctx.date, end_local_date: addDays(ctx.date, 1) } : {}) },
    evidence: { start: [ctx.time(m, 1)], end: [ctx.time(m, 5)], ...(ctx.date ? { local_date: [ctx.header], end_local_date: [ctx.span(m, 4)] } : {}) }, mentions: [ctx.time(m, 1)] }] },
  { re: new RegExp(String.raw`^今日は(.+?)をしなかった$`, "d"), build: (m, ctx) => [ctx.activity(m, 1, "negated", {})] },
  { re: new RegExp(String.raw`^(明日)${TIME}から(.+?)の予定$`, "d"), build: (m, ctx) => [ctx.activity(m, 5, "planned", { start: [toTime(m[2], m[3], m[4]), ctx.time(m, 2)] }, ctx.date ? { local_date: [addDays(ctx.date, 1), ctx.span(m, 1)] } : null)] },
  { re: new RegExp(String.raw`^${TIME}から${TIME}まで(.+?)をした$`, "d"), build: (m, ctx) => [ctx.activity(m, 7, "actual", { start: [toTime(m[1], m[2], m[3]), ctx.time(m, 1)], end: [toTime(m[4], m[5], m[6]), ctx.time(m, 4)] })] },
  { re: /^(.+?)を(\d+)分した、いや、(\d+)分だった$/d, build: (m, ctx) => [ctx.activity(m, 1, "actual", { duration_minutes: [Number(m[3]), ctx.minutes(m, 3)] })] },
  { re: /^(.+?)を(\d+)分した$/d, build: (m, ctx) => [ctx.activity(m, 1, "actual", { duration_minutes: [Number(m[2]), ctx.minutes(m, 2)] })] },
  { re: /^(.+?)を(\d+)(\D+?)買って(\d+)円だった$/d, build: (m, ctx) => [{ type: "purchase_item", status: "actual",
    attributes: { item: m[1], quantity: Number(m[2]), unit: m[3], amount: Number(m[4]), ...(ctx.date ? { local_date: ctx.date } : {}) },
    evidence: { item: [ctx.span(m, 1)], quantity: [ctx.join(m, 2, 3)], unit: [ctx.join(m, 2, 3)], amount: [ctx.join(m, 4, 4, 1)], ...(ctx.date ? { local_date: [ctx.header] } : {}) }, mentions: [ctx.span(m, 1)] }] },
  { re: /^さっきの(.+?)は/d, build: () => [] }, // a second mention of an earlier event: not a new event
  // Another person's activity or purchase (dev wording of #240): not the narrator's event.
  { re: /^(.+?)が(.+?)をやっていた$/d, build: () => [] },
  { re: /^(.+?)が(.+?)を買って帰ってきた$/d, build: () => [] },
  // "その牛乳で料理をした": an activity that uses the earlier purchase of that item (relation added in extract).
  { re: /^その(.+?)で(.+?)をした$/d, build: (m, ctx) => [{ ...ctx.activity(m, 2, "actual", {}), uses: m[1] }] },
  { re: /^(.+?)をした$/d, build: (m, ctx) => [ctx.activity(m, 1, "actual", {})] },
];

/** Extracts events from a dev-pool diary text. Unknown sentences are skipped (never guessed). */
export function extract(text) {
  const header = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日\n/);
  const date = header ? `${header[1]}-${header[2].padStart(2, "0")}-${header[3].padStart(2, "0")}` : null;
  const events = [];
  let offset = header ? header[0].length : 0;
  for (const sentence of text.slice(offset).split("。")) {
    const base = offset;
    offset += sentence.length + 1;
    if (!sentence) continue;
    const ctx = {
      date, header: header ? { start: 0, end: header[0].length - 1 } : null,
      span: (m, group) => ({ start: base + m.indices[group][0], end: base + m.indices[group][1] }),
      join: (m, from, to, extra = 0) => ({ start: base + m.indices[from][0], end: base + m.indices[to][1] + extra }),
      minutes: (m, group) => ({ start: base + m.indices[group][0], end: base + m.indices[group][1] + 1 }),
      /** The whole "H時(半|M分)" token whose hour is `group`. */
      time: (m, group) => { const start = m.indices[group][0]; return { start: base + start, end: base + start + sentence.slice(start).match(new RegExp(`^${TIME}`))[0].length }; },
      activity(m, titleGroup, status, values, dateValue = undefined) {
        const attributes = { title: m[titleGroup] }, evidence = { title: [ctx.span(m, titleGroup)] };
        for (const [key, [value, span]] of Object.entries(values)) { attributes[key] = value; evidence[key] = [span]; }
        const dated = dateValue === undefined ? (date ? { local_date: [date, ctx.header] } : null) : dateValue;
        if (dated) { attributes.local_date = dated.local_date[0]; evidence.local_date = [dated.local_date[1]]; }
        return { type: "activity", status, attributes, evidence, mentions: [ctx.span(m, titleGroup)] };
      },
    };
    for (const pattern of PATTERNS) {
      const m = sentence.match(pattern.re);
      if (!m) continue;
      for (const found of pattern.build(m, ctx)) {
        events.push(found);
      }
      break;
    }
  }
  // ATUS sleep is LifePilot's sleep record: an interval titled 睡眠 becomes a sleep event (times, date; no title).
  for (const event of events) {
    if (event.type !== "activity" || event.attributes.title !== "睡眠" || !event.attributes.start) continue;
    event.type = "sleep";
    delete event.attributes.title;
    delete event.evidence.title;
  }
  // `uses`: the activity refers back to the latest earlier purchase of the named item.
  const relations = [];
  events.forEach((event, index) => {
    if (!event.uses) return;
    const tail = events.slice(0, index).map((other, at) => ({ other, at })).filter(({ other }) => other.type === "purchase_item" && other.attributes.item === event.uses).at(-1);
    if (tail) relations.push({ type: "uses", head: index, tail: tail.at });
    delete event.uses;
  });
  return { events, relations };
}
