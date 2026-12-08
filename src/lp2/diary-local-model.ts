import type { DiaryExtractionAnswer, DiaryExtractionModel, DiaryExtractionRequest } from "./diary-extraction";

/**
 * #230 C06: a deterministic, rule-based diary extractor that runs in this process with no network call. It reads the
 * chunk text (`request.input`) sentence by sentence and answers in the C01 output shape, so local-only extraction and
 * the E2E tests work without an external model. Every value is a verbatim part of its sentence (or a header date), with
 * exact code point spans; relative dates (昨日・今日・明日) are left unknown with their evidence for C03 to resolve. A
 * sentence it does not recognize yields nothing, never a guess.
 */
export const localDiaryModelName = "local-rule";
export const localDiaryModelVersion = "local-rule/v1";

type Span = { start: number; end: number; quote: string };
type Attribute = { name: string; certainty: "explicit" | "unknown"; value: string | number | null; evidence: Span[] };
type Relation = { type: "paid_for" | "stock_from"; target_id: string; evidence: Span[] };
type Event = {
  id: string; classification: { type: "activity" | "meal" | "purchase" | "payment" | "stock_change" };
  factuality: "occurred" | "planned" | "not_occurred"; actor: "author" | "other"; qualifiers: never[];
  evidence: Span[]; attributes: Attribute[]; relations: Relation[];
};
/** One sentence: its text and its start in code points within the chunk. */
type Sentence = { text: string; start: number };

const codePoints = (text: string) => Array.from(text).length;
const headerDate = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*$/u;
const relativeDate = /一昨日|おととい|昨日|きのう|昨夜|今日|きょう|今朝|明日|あした/u;
const countUnits = "パック|ボトル|本|個|枚|袋|箱|缶|瓶|杯|皿|玉|冊|kg|g|ml|L";
const quantityPattern = new RegExp(`(\\d+(?:\\.\\d+)?)(${countUnits})`, "u");
const yenPattern = /(\d[\d,]*)円/u;
const negated = /しなかった|行かなかった|買わなかった|食べなかった|飲まなかった|できなかった|やめた|中止|見送った/u;
const planned = /予定|つもり/u;
const otherSubject = /(?:友人|友達|妻|夫|母|父|兄|姉|弟|妹|子ども|子供|娘|息子|同僚|家族|彼女|彼)(?:が|は)/u;
const mealSlots: [RegExp, string][] = [[/朝食|朝ご飯|朝ごはん/u, "breakfast"], [/昼食|昼ご飯|昼ごはん|ランチ/u, "lunch"], [/夕食|夕飯|晩ご飯|晩ごはん|夕ご飯/u, "dinner"], [/間食|おやつ/u, "snack"]];

/** A valid calendar date of a header line, or null. */
function calendarDate(year: string, month: string, day: string): string | null {
  const [y, m, d] = [Number(year), Number(month), Number(day)];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/** Lines, then sentences ending at 。！？!?, each trimmed, with code point starts within the chunk. */
function sentences(text: string): { header: { date: string; span: Span } | null; sentence: Sentence | null }[] {
  const result: { header: { date: string; span: Span } | null; sentence: Sentence | null }[] = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const header = line.match(headerDate);
    if (header) {
      const date = calendarDate(header[1], header[2], header[3]);
      const quote = line.trim();
      const lead = codePoints(line.slice(0, line.indexOf(quote)));
      if (date) result.push({ header: { date, span: { start: lineStart + lead, end: lineStart + lead + codePoints(quote), quote } }, sentence: null });
    } else {
      let offset = 0;
      for (const part of line.split(/(?<=[。．！？!?])/u)) {
        const body = part.replace(/[。．！？!?\s]+$/u, "");
        const quote = body.trim();
        if (quote) result.push({ header: null, sentence: { text: quote, start: lineStart + offset + codePoints(body.slice(0, body.indexOf(quote))) } });
        offset += codePoints(part);
      }
    }
    lineStart += codePoints(line) + 1;
  }
  return result;
}

/** The span of `quote` inside the sentence, searched from UTF-16 index `from`. */
function spanIn(sentence: Sentence, quote: string, from = 0): Span | null {
  if (!quote) return null;
  const at = sentence.text.indexOf(quote, from);
  if (at < 0) return null;
  const start = sentence.start + codePoints(sentence.text.slice(0, at));
  return { start, end: start + codePoints(quote), quote };
}
const explicit = (name: string, value: string | number, span: Span | null): Attribute[] => span ? [{ name, certainty: "explicit", value, evidence: [span] }] : [];
const text = (value: string | undefined) => value?.trim().replace(/^[、,\s]+|[、,\s]+$/gu, "") || null;
const yen = (raw: string) => { const value = Number(raw.replace(/,/g, "")); return Number.isSafeInteger(value) && value > 0 ? value : null; };

const lead = new RegExp(`^(?:(?:${relativeDate.source})(?:の(?:朝|昼|夜))?[はに、]?\\s*)?(${otherSubject.source})?`, "u");
/** The sentence after a leading date word and another person's subject, where it starts, and whether that subject was there. */
function stem(sentence: string): { body: string; from: number; other: boolean } {
  const match = sentence.match(lead)!;
  return { body: sentence.slice(match[0].length), from: match[0].length, other: match[1] !== undefined };
}

type Draft = Omit<Event, "id" | "factuality" | "actor" | "qualifiers" | "evidence" | "relations"> & { key?: { item?: string; amount?: number } };

function purchase(s: Sentence, body: string, from: number): Draft | null {
  if (!/買った|買う|買わなかった|購入/u.test(body)) return null;
  const store = body.match(/^([^、,を\d]+?)で(?!買)/u), rest = store ? body.slice(store[0].length) : body, restFrom = from + (store ? store[0].length : 0);
  const item = text(rest.match(/^(.+?)を/u)?.[1]);
  const quantity = rest.match(quantityPattern), amount = rest.match(yenPattern), value = amount ? yen(amount[1]) : null;
  const attributes: Attribute[] = [
    ...(item ? explicit("item", item, spanIn(s, item, restFrom)) : []),
    ...(quantity ? [...explicit("quantity", Number(quantity[1]), spanIn(s, quantity[0], restFrom)), ...explicit("unit", quantity[2], spanIn(s, quantity[0], restFrom))] : []),
    ...(amount && value ? explicit("amount", value, spanIn(s, amount[0], restFrom)) : []),
    ...(store && text(store[1]) ? explicit("store", text(store[1])!, spanIn(s, text(store[1])!, from)) : []),
  ];
  return { classification: { type: "purchase" }, attributes, key: { item: item ?? undefined, amount: value ?? undefined } };
}

function payment(s: Sentence, body: string, from: number): Draft | null {
  if (!/支払|払った|払わなかった|決済/u.test(body)) return null;
  const amount = body.match(yenPattern), value = amount ? yen(amount[1]) : null;
  const method = text(body.match(/^(.+?)で(?=\d|[^、,]*?円)/u)?.[1]);
  return { classification: { type: "payment" }, attributes: [
    ...(amount && value ? explicit("amount", value, spanIn(s, amount[0], from)) : []),
    ...(method ? explicit("method", method, spanIn(s, method, from)) : []),
  ], key: { amount: value ?? undefined } };
}

function stockChange(s: Sentence, body: string, from: number): Draft | null {
  const match = body.match(new RegExp(`^(.+?)の在庫を(\\d+(?:\\.\\d+)?)(${countUnits})`, "u"));
  if (!match) return null;
  const item = text(match[1]), amount = `${match[2]}${match[3]}`;
  return { classification: { type: "stock_change" }, attributes: [
    ...(item ? explicit("item", item, spanIn(s, item, from)) : []),
    ...explicit("quantity", Number(match[2]), spanIn(s, amount, from)), ...explicit("unit", match[3], spanIn(s, amount, from)),
  ], key: { item: item ?? undefined } };
}

function meal(s: Sentence, body: string, from: number): Draft | null {
  const match = body.match(/^(?:(.+?)に)?(.+?)を(?:食べ|飲ん)/u);
  if (!match) return null;
  const slot = match[1] ? mealSlots.find(([pattern]) => pattern.test(match[1])) : undefined;
  const slotWord = slot && match[1].match(slot[0])?.[0];
  const item = text(match[2]);
  return { classification: { type: "meal" }, attributes: [
    ...(slot && slotWord ? explicit("meal_slot", slot[1], spanIn(s, slotWord, from)) : []),
    ...(item ? explicit("item", item, spanIn(s, item, from + (match[1] ? match[1].length + 1 : 0))) : []),
  ] };
}

const clock = /(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分|(半))?)/u;
const hhmm = (m: RegExpMatchArray) => { const h = Number(m[1]), min = m[2] ?? m[3] ?? (m[4] ? "30" : "00"); return h <= 23 && Number(min) <= 59 ? `${String(h).padStart(2, "0")}:${min.padStart(2, "0")}` : null; };
function activity(s: Sentence, body: string, from: number): Draft | null {
  const interval = body.match(new RegExp(`^(${clock.source})から(${clock.source})まで(.+?)(?:を)?(?:した|する|しなかった|しない|やった)`, "u"));
  if (interval) {
    const startMatch = interval[1].match(clock)!, endMatch = interval[6].match(clock)!, start = hhmm(startMatch), end = hhmm(endMatch), title = text(interval[11]);
    const endFrom = from + interval[1].length + 2;
    return { classification: { type: "activity" }, attributes: [
      ...(title ? explicit("title", title, spanIn(s, title, endFrom + interval[6].length)) : []),
      ...(start ? explicit("start", start, spanIn(s, interval[1], from)) : []),
      ...(end ? explicit("end", end, spanIn(s, interval[6], endFrom)) : []),
    ] };
  }
  const duration = body.match(/^(\d+)(時間半|時間|分)(?:間)?(.+?)(?:を)?(?:した|する|しなかった|しない|やった)/u);
  if (duration) {
    const minutes = duration[2] === "分" ? Number(duration[1]) : Number(duration[1]) * 60 + (duration[2] === "時間半" ? 30 : 0), title = text(duration[3]);
    return { classification: { type: "activity" }, attributes: [
      ...(title ? explicit("title", title, spanIn(s, title, from + duration[1].length + duration[2].length)) : []),
      ...(minutes > 0 ? explicit("duration_minutes", minutes, spanIn(s, `${duration[1]}${duration[2]}`, from)) : []),
    ] };
  }
  const plain = body.match(/^(.+?)(?:を|に)?(?:した|する|しなかった|しない|行った|行く|行かなかった|やった)/u);
  if (!plain) return null;
  const title = text(plain[1].replace(/(?:を|に|へ)$/u, ""));
  return title ? { classification: { type: "activity" }, attributes: explicit("title", title, spanIn(s, title, from)) } : null;
}

/** The events of one chunk: at most one per sentence, with paid_for and stock_from to an earlier purchase of this chunk. */
export function extractLocalDiaryEvents(chunk: string): { events: Event[] } {
  const events: (Event & { key?: Draft["key"] })[] = [];
  let header: { date: string; span: Span } | null = null;
  for (const part of sentences(chunk)) {
    if (part.header) { header = part.header; continue; }
    const s = part.sentence!;
    const { body, from, other } = stem(s.text);
    const draft = stockChange(s, body, from) ?? payment(s, body, from) ?? purchase(s, body, from) ?? meal(s, body, from) ?? activity(s, body, from);
    if (!draft) continue;
    // A relative word stays unknown for C03; otherwise the date of the nearest header above, as written there.
    const relative = s.text.match(relativeDate);
    const date: Attribute[] = relative ? [{ name: "local_date", certainty: "unknown", value: null, evidence: [spanIn(s, relative[0])!] }]
      : header ? [{ name: "local_date", certainty: "explicit", value: header.date, evidence: [header.span] }] : [];
    const attributes = [...draft.attributes, ...date];
    const id = `e${events.length + 1}`;
    const relations: Relation[] = [];
    if (draft.classification.type === "payment" && draft.key?.amount) {
      const target = events.find(e => e.classification.type === "purchase" && e.key?.amount === draft.key!.amount);
      const evidence = draft.attributes.find(a => a.name === "amount")?.evidence;
      if (target && evidence) relations.push({ type: "paid_for", target_id: target.id, evidence });
    }
    if (draft.classification.type === "stock_change" && draft.key?.item) {
      const target = events.find(e => e.classification.type === "purchase" && e.key?.item === draft.key!.item);
      const evidence = draft.attributes.find(a => a.name === "item")?.evidence;
      if (target && evidence) relations.push({ type: "stock_from", target_id: target.id, evidence });
    }
    events.push({
      id, classification: draft.classification, qualifiers: [],
      factuality: negated.test(s.text) ? "not_occurred" : planned.test(s.text) || /明日|あした/u.test(relative?.[0] ?? "") ? "planned" : "occurred",
      actor: other ? "other" : "author",
      evidence: [{ start: s.start, end: s.start + codePoints(s.text), quote: s.text }], attributes, relations, key: draft.key,
    });
  }
  return { events: events.map(({ key: _key, ...event }) => { void _key; return event; }) };
}

/** The local model: one deterministic answer per chunk, no network, no secrets. */
export function createLocalDiaryExtractionModel(): DiaryExtractionModel {
  return {
    model: localDiaryModelName,
    model_version: localDiaryModelVersion,
    async complete(request: DiaryExtractionRequest, { signal }: { signal?: AbortSignal }): Promise<DiaryExtractionAnswer> {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { kind: "cancelled" });
      return { raw: JSON.stringify(extractLocalDiaryEvents(request.input)), tokens: null };
    },
  };
}
