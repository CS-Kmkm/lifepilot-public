import { describe, expect, it } from "vitest";
import { diaryExtractionVersion, type DiaryExtraction } from "../../src/contracts/lp2-diary-extraction";
import { ingestionCandidate } from "../../src/contracts/lp2-ingestion";
import { diaryEventFingerprint, diaryEventFingerprints, mapDiaryResolutionToCandidates } from "../../src/lp2/diary-ingestion-mapper";
import { resolveDiaryExtraction } from "../../src/lp2/diary-resolution";

type Output = DiaryExtraction["output"];
type Event = Output["events"][number];
const sourceId = "6b0f1c1e-3c55-4d43-9a43-58a3b2f4c0de";
const source = { id: sourceId, revision: "1", observed_at: "2026-12-03T21:00:00+09:00", timezone: "Asia/Tokyo" };
const inference = { model: "fixture", model_version: "1", prompt_version: "diary-extraction/v2" };

/** A span of `quote` in `text` in code points, searching from the first occurrence of `near` when given. */
function span(text: string, quote: string, near?: string) {
  const from = near ? text.indexOf(near) : 0, index = text.indexOf(quote, from);
  if (from < 0 || index < 0) throw new Error(`${quote} not in text`);
  const start = Array.from(text.slice(0, index)).length;
  return { start, end: start + Array.from(quote).length, quote };
}
function builder(text: string) {
  const at = (quote: string, near?: string) => span(text, quote, near);
  const attr = (name: string, value: string | number, quote: string, near?: string) => ({ name, certainty: "explicit" as const, value, evidence: [at(quote, near)] });
  const unknown = (name: string, quote: string, near?: string) => ({ name, certainty: "unknown" as const, value: null, evidence: [at(quote, near)] });
  const event = (id: string, type: string, quote: string, extra: Partial<Event> = {}): Event => ({
    id, classification: { type } as Event["classification"], factuality: "occurred", actor: "author", qualifiers: [], evidence: [at(quote)], attributes: [], relations: [], ...extra,
  });
  return { at, attr, unknown, event };
}
const resolve = (text: string, events: Event[]) => resolveDiaryExtraction({ schema: diaryExtractionVersion, source, inference, output: { events } }, text);

/** The mixed diary of #230 C05: four recordable facts, one stock change, and three events that must never be recorded. */
const mixedText ="今日は9時から10時半まで散歩した。昼にカレーを食べた。牛乳を2本買って290円だった。代金はPayPayで290円払った。牛乳2本を冷蔵庫に入れた。明日は映画に行く予定。ジムには行かなかった。妹がケーキを焼いた。";
function mixedEvents(text = mixedText, ids = ["walk", "lunch", "milk", "pay", "fridge", "movie", "gym", "cake"]): Event[] {
  const { at, attr, unknown, event } = builder(text), [walk, lunch, milk, pay, fridge, movie, gym, cake] = ids;
  return [
    event(walk, "activity", "9時から10時半まで散歩した", { attributes: [attr("title", "散歩", "散歩"), unknown("local_date", "今日"), attr("start", "09:00", "9時"), attr("end", "10:30", "10時半")] }),
    event(lunch, "meal", "昼にカレーを食べた", { attributes: [attr("title", "カレー", "カレー"), attr("item", "カレー", "カレー"), attr("meal_slot", "lunch", "昼"), unknown("local_date", "今日")] }),
    event(milk, "purchase", "牛乳を2本買って290円だった", { attributes: [attr("item", "牛乳", "牛乳"), attr("quantity", 2, "2本"), attr("unit", "本", "2本"), attr("amount", 290, "290円"), unknown("local_date", "今日")] }),
    event(pay, "payment", "代金はPayPayで290円払った", { attributes: [attr("amount", 290, "290円", "代金"), attr("method", "PayPay", "PayPay"), unknown("local_date", "今日")],
      relations: [{ type: "paid_for", target_id: milk, evidence: [at("代金")] }] }),
    event(fridge, "stock_change", "牛乳2本を冷蔵庫に入れた", { attributes: [attr("item", "牛乳", "牛乳", "牛乳2本を冷蔵庫")], relations: [{ type: "stock_from", target_id: milk, evidence: [at("牛乳2本", "牛乳2本を冷蔵庫")] }] }),
    event(movie, "activity", "明日は映画に行く予定", { factuality: "planned" }),
    event(gym, "activity", "ジムには行かなかった", { factuality: "not_occurred" }),
    event(cake, "activity", "妹がケーキを焼いた", { actor: "other" }),
  ];
}

describe("diary ingestion mapper (#230 C05)", () => {
  it("derives the event identity from source, type and evidence, never from the model's local IDs", () => {
    const first = mapDiaryResolutionToCandidates(resolve(mixedText, mixedEvents()));
    // The same events under other IDs, listed in another order with their evidence spans repeated: the same identities.
    const renamed = mixedEvents(mixedText, ["e8", "e7", "e6", "e5", "e4", "e3", "e2", "e1"]).map(e => ({ ...e, evidence: [...e.evidence, ...e.evidence] })).reverse();
    const second = mapDiaryResolutionToCandidates(resolve(mixedText, renamed));
    const byType = (m: ReturnType<typeof mapDiaryResolutionToCandidates>) => [...m.candidates, ...m.manual_only].map(i => `${i.classification}:${i.fingerprint}`).sort();
    expect(byType(second)).toEqual(byType(first));
    expect(second.excluded.map(e => e.fingerprint).sort()).toEqual(first.excluded.map(e => e.fingerprint).sort());
    for (const item of first.candidates) expect(item.fingerprint).toMatch(new RegExp(`^diary:${sourceId}:[0-9a-f]{24}$`));
    // Two events of one type on the same evidence are told apart only by their order.
    const { event } = builder(mixedText), twins = [event("a", "activity", "散歩した"), event("b", "activity", "散歩した")];
    const prints = diaryEventFingerprints(sourceId, twins);
    expect(prints.get("a")).toBe(diaryEventFingerprint(sourceId, "activity", twins[0].evidence, 0));
    expect(prints.get("b")).toBe(diaryEventFingerprint(sourceId, "activity", twins[0].evidence, 1));
    expect(prints.get("a")).not.toBe(prints.get("b"));
    expect(diaryEventFingerprint(sourceId, "meal", twins[0].evidence)).not.toBe(prints.get("a"));
  });

  it("maps the mixed diary: four candidates, the stock change manual-only, and the plan, the non-event and the sister's cake excluded", () => {
    const m = mapDiaryResolutionToCandidates(resolve(mixedText, mixedEvents()));
    expect(m.candidates.map(c => c.candidate!.kind)).toEqual(["activity", "food", "purchase", "payment"]);
    for (const c of m.candidates) expect(ingestionCandidate.safeParse(c.candidate).success).toBe(true);
    const [walk, lunch, milk, pay] = m.candidates;
    expect(walk.candidate).toEqual({ kind: "activity", content: { title: "散歩", activity_kind: "generic", domains: [], time: { kind: "interval", start: "2026-12-03T09:00:00+09:00", end: "2026-12-03T10:30:00+09:00", timezone: "Asia/Tokyo" } } });
    expect(walk.observed_on).toBe("2026-12-03");
    // A meal is always an intake with an external item: never a plan, never a stock movement.
    expect(lunch.candidate).toMatchObject({ kind: "food", content: { kind: "intake", title: "カレー", occurred_on: "2026-12-03", plan_id: null, ingredients: [], outputs: [], items: [{ kind: "external", description: "カレー", quantity: null, unit: null }] } });
    // A purchase never receives stock by itself and never names a Product.
    expect(milk.candidate).toEqual({ kind: "purchase", content: { title: "牛乳", purchased_on: "2026-12-03", lines: [{ name: "牛乳", unit: "本", product_kind: "material", quantity: 2, amount: 290, domains: [], stock_effect: "none" }] } });
    // A payment is never linked by the mapper: the owner chooses the expense and the account.
    expect(pay.candidate).toEqual({ kind: "payment", amount: 290, paid_on: "2026-12-03", transaction_id: null, account_id: null, method: "PayPay" });
    expect(pay.warnings.map(w => w.code)).toContain("paid_for_purchase");
    expect(pay.related_fingerprints).toEqual([milk.fingerprint]);
    expect(milk.warnings.map(w => w.code)).toContain("paid_by_payment");
    expect(milk.related_fingerprints).toContain(pay.fingerprint);
    // The stock change is never a purchase or payment candidate and never mutates inventory.
    expect(m.manual_only).toHaveLength(1);
    expect(m.manual_only[0]).toMatchObject({ classification: "stock_change", candidate: null, reason: "stock_change_requires_manual_inventory_action", related_fingerprints: [milk.fingerprint] });
    expect(m.excluded.map(e => [e.event_id, e.reasons])).toEqual([["movie", ["planned"]], ["gym", ["not_occurred"]], ["cake", ["non_author_actor"]]]);
    expect(walk.evidence_text).toBe("9時から10時半まで散歩した");
  });

  it("shows only a recordable payment on the purchase it paid for", () => {
    const body = "今日は牛乳を2本買って290円だった。代金はPayPayで払わなかった。";
    const { at, attr, unknown, event } = builder(body);
    const m = mapDiaryResolutionToCandidates(resolve(body, [
      event("milk", "purchase", "牛乳を2本買って290円だった", { attributes: [attr("item", "牛乳", "牛乳"), attr("quantity", 2, "2本"), attr("unit", "本", "2本"), attr("amount", 290, "290円"), unknown("local_date", "今日")] }),
      event("pay", "payment", "代金はPayPayで払わなかった", { factuality: "not_occurred", relations: [{ type: "paid_for", target_id: "milk", evidence: [at("代金")] }] }),
    ]));
    expect(m.excluded.map(e => [e.event_id, e.reasons])).toEqual([["pay", ["not_occurred"]]]);
    expect(m.candidates.map(c => c.event_id)).toEqual(["milk"]);
    const [milk] = m.candidates;
    expect(milk.warnings.map(w => w.code)).not.toContain("paid_by_payment");
    expect(milk.related_fingerprints).toEqual([]);
  });

  it("excludes every event C04 rules out and never turns one into a candidate", () => {
    const text = "散歩した。走った。泳いだ。読書した。料理した。掃除した。洗濯した。写真を撮った。";
    const { event } = builder(text);
    const events = [
      event("planned", "activity", "散歩した", { factuality: "planned" }),
      event("not", "activity", "走った", { factuality: "not_occurred" }),
      event("maybe", "activity", "泳いだ", { factuality: "uncertain" }),
      event("cond", "activity", "読書した", { qualifiers: ["conditional"] }),
      event("heard", "activity", "料理した", { qualifiers: ["reported"] }),
      event("old", "activity", "掃除した", { qualifiers: ["superseded"] }),
      event("new", "activity", "洗濯した", { qualifiers: ["corrected"], relations: [{ type: "corrects", target_id: "old", evidence: [span(text, "洗濯した")] }] }),
      event("other", "activity", "写真を撮った", { actor: "other" }),
      event("odd", "unsupported", "写真を撮った", { classification: { type: "unsupported", label: "撮影", reason: "対応外" } }),
    ];
    const m = mapDiaryResolutionToCandidates(resolve(text, events));
    expect(Object.fromEntries(m.excluded.map(e => [e.event_id, e.reasons]))).toEqual({
      planned: ["planned"], not: ["not_occurred"], maybe: ["uncertain"], cond: ["conditional"], heard: ["reported"], old: ["superseded"], other: ["non_author_actor"], odd: ["unsupported"],
    });
    // The corrected event alone may be recorded; with no title or date it stays manual and is linked to what it replaces.
    expect(m.candidates).toEqual([]);
    expect(m.manual_only.map(i => [i.event_id, i.missing_fields, i.related_fingerprints])).toEqual([["new", ["title", "local_date"], [m.excluded.find(e => e.event_id === "old")!.fingerprint]]]);
  });

  it("maps a night's sleep and a body weight, and keeps incomplete events manual without filling anything in", () => {
    const text = "昨夜は23時に寝て7時に起きた。今日の体重は62.5kg。今日は本を買った。今日は血糖値が105だった。歩いた。";
    const { attr, unknown, event } = builder(text);
    const m = mapDiaryResolutionToCandidates(resolve(text, [
      event("night", "sleep", "23時に寝て7時に起きた", { attributes: [unknown("local_date", "昨夜"), attr("start", "23:00", "23時"), attr("end", "07:00", "7時")] }),
      event("weight", "measurement", "体重は62.5kg", { attributes: [attr("metric", "体重", "体重"), attr("value", 62.5, "62.5kg"), attr("unit", "kg", "62.5kg"), unknown("local_date", "今日", "今日の体重")] }),
      event("book", "purchase", "本を買った", { attributes: [attr("item", "本", "本を"), unknown("local_date", "今日", "今日は本")] }),
      event("sugar", "measurement", "血糖値が105", { attributes: [attr("metric", "血糖値", "血糖値"), attr("value", 105, "105"), unknown("local_date", "今日", "今日は血糖値")] }),
      event("walk", "activity", "歩いた"),
    ]));
    expect(m.candidates.map(c => c.candidate)).toEqual([
      { kind: "sleep", content: { sleep_date: "2026-12-03", timezone: "Asia/Tokyo", sleep_minutes: 480, quality: null, note: null, bed: { kind: "interval", start: "2026-12-02T23:00:00+09:00", end: "2026-12-03T07:00:00+09:00", timezone: "Asia/Tokyo" } } },
      { kind: "measurement", content: { measured_on: "2026-12-03", measured_at: null, timezone: "Asia/Tokyo", metric: "body_weight", value: 62.5, unit: "kg", method: "manual", source_label: null, note: null } },
    ]);
    // No amount, no unit, no date and an unsupported metric are asked for, never assumed.
    expect(m.manual_only.map(i => [i.event_id, i.candidate, i.reason, i.missing_fields])).toEqual([
      ["book", null, "missing_required_fields", ["amount", "unit"]],
      ["sugar", null, "measurement_metric_unsupported", []],
      ["walk", null, "missing_required_fields", ["title", "local_date"]],
    ]);
  });

  it("keeps an activity with a value that needs confirmation as a candidate only when its required values are known", () => {
    const text = "今日は9時頃から散歩した。";
    const { attr, unknown, event } = builder(text);
    const m = mapDiaryResolutionToCandidates(resolve(text, [
      event("walk", "activity", "9時頃から散歩した", { attributes: [attr("title", "散歩", "散歩"), unknown("local_date", "今日"), attr("start", "09:00", "9時頃")] }),
    ]));
    // "頃" is approximate: the start is not used, so the walk is a date-only activity with a warning.
    expect(m.candidates[0].candidate).toEqual({ kind: "activity", content: { title: "散歩", activity_kind: "generic", domains: [], time: { kind: "unknown", local_date: "2026-12-03" } } });
    expect(m.candidates[0].warnings.map(w => w.code)).toContain("values_need_confirmation");
  });
});
