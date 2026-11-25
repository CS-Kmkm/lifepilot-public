// Scenario catalog (#229 A03). Each SC-* entry is data: what it covers, which acceptance scenarios (ACC-xx,
// docs/refactoring/experience-spec.md) or #210 scenes (S1..S6, operation-baseline-20261113.md) it relates to, and a
// plan of canonical Commands plus the Query checks that must hold right after seeding. SC ids never reuse ACC/S names.
// Every scenario owns a disjoint far-future date window (its `year`), so its checks see only its own records.
import { ZONE, addDays, at, interval, minutesOf, stableUuid, timeOf } from "./util.mjs";

export const DOMAINS = ["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"];
/** Coverage the issue requires of the catalog (#229 A03, 2026-11-24 revision). The test checks each is covered. */
export const REQUIRED_COVERAGE = [
  ...DOMAINS.map(domain => `domain:${domain}`),
  "area:time", "area:money", "area:inventory", "area:tasks",
  "empty", "span:1-day", "span:1-week", "span:months", "dense-day", "many-item-purchase", "long-japanese",
  "cross-midnight", "plan-vs-actual", "gap-7-days", "link-stopped", "conflict", "hidden-area",
];

const q = value => encodeURIComponent(value);
const timeline = (from, to, extra = "") => `/api/lp2/timeline?from=${from}&to=${to}&tz=${q(ZONE)}&status=all&limit=100${extra}`;
const purchases = (from, to) => `/api/lp2/search?type=purchase&from=${from}&to=${to}&undated=false&limit=100`;
const ref = (name, path) => ({ $ref: `${name}.${path}` });

/** Collects the steps and checks of one scenario; operation keys are derived from (seed, scenario, step). */
function builder(seed, id) {
  const steps = [], checks = [];
  let counter = 0;
  const name = given => given ?? `s${++counter}`;
  return {
    steps, checks,
    command(kind, payload, save, extra = {}) {
      const step = name(save);
      steps.push({ id: step, type: "command", kind, payload: { operation_key: stableUuid(seed, id, step), ...payload }, ...extra });
      return step;
    },
    /** A command that must be refused with this status (e.g. a stale revision): it is sent, and acceptance fails the seed. */
    reject(kind, payload, status, save) { return this.command(kind, payload, save, { expect_status: status }); },
    read(path, save) { const step = name(save); steps.push({ id: step, type: "read", path }); return step; },
    post(path, body, save) { const step = name(save); steps.push({ id: step, type: "post", path, body }); return step; },
    check(check) { checks.push({ id: `c${checks.length + 1}`, ...check }); },
  };
}

const activity = (title, time, domains) => ({ title, time, domains });
const duration = (local_date, minutes) => ({ kind: "duration", local_date, duration_minutes: minutes });

export const SCENARIOS = [
  {
    id: "SC-EMPTY", title: "初回利用（記録なし）", data_kind: "synthetic", year: null,
    coverage: ["empty"], relates_to: { acc: [], baseline_scenes: [] }, requires: ["fresh-database"],
    note: "Checked before any other scenario is seeded: the database has no record and default settings.",
    plan(b) {
      b.check({ path: "/api/lp2/settings", equals: { id: null } });
      b.check({ path: "/api/lp2/tasks?limit=100", count: 0 });
      b.check({ path: "/api/lp2/inventory?limit=100", count: 0 });
      b.check({ path: "/api/lp2/search?limit=100", count: 0 });
    },
  },
  {
    id: "SC-DAY-ALL-AREAS", title: "1日に7領域と横断管理の記録がそろう", data_kind: "synthetic", year: 2105,
    coverage: [...DOMAINS.map(domain => `domain:${domain}`), "area:time", "area:money", "area:inventory", "area:tasks", "span:1-day"],
    relates_to: { acc: ["ACC-01"], baseline_scenes: [] }, requires: [],
    plan(b, { day }) {
      const d = day(0);
      const titles = [["朝のジョギング", "07:00", "07:30", "exercise"], ["資料作成", "09:00", "12:00", "work"], ["英語の勉強", "13:00", "14:00", "learning"], ["部屋の掃除", "15:00", "15:30", "household"], ["衣類の手入れ", "19:00", "19:20", "wardrobe"], ["夕食", "18:30", "19:00", "food"]];
      for (const [title, start, end, domain] of titles) b.command("activity.create", activity(title, interval(d, start, d, end), [domain]));
      b.command("sleep.create", { sleep_date: d, timezone: ZONE, sleep_minutes: 420, quality: null, note: "", bed: null });
      b.command("schedule.create", { title: "歯医者", time: interval(d, "17:00", d, "18:00"), domains: [] });
      b.command("task.create", { title: "書類を出す", note: "", intended_on: d, estimated_minutes: 30, deadline: { kind: "date", due_on: d }, domains: ["work"] });
      // ACC-01 shape: food 800 yen + detergent 200 yen in one purchase, each line its own new Product.
      b.command("purchase.create", { title: "スーパーの買い物", purchased_on: d, lines: [
        { name: "食材セット", unit: "個", product_kind: "material", quantity: 1, amount: 800, domains: ["food"] },
        { name: "洗剤", unit: "本", product_kind: "material", quantity: 1, amount: 200, domains: ["household"] },
      ] });
      const milk = b.command("product.create", { name: "牛乳", unit: "本", product_kind: "material", domains: ["food"] }, "milk");
      const impact = b.read(`/api/lp2/inventory-impact?action=observation.record_current&product_id={milk.product_id}&value_kind=exact&quantity=2`, "milk_impact");
      b.command("inventory.observation.record_current", { product_id: ref(milk, "product_id"), value: { kind: "exact", quantity: 2 }, observed_on: d, covers_all_recorded_actuals: true, expected_revisions: ref(impact, "refs"), impact_acknowledgement: ref(impact, "acknowledgement") });
      const rice = b.command("product.create", { name: "米", unit: "合", product_kind: "material", domains: ["food"] }, "rice");
      const meal = b.command("product.create", { name: "おにぎり", unit: "個", product_kind: "prepared", domains: ["food"] }, "meal");
      const position = { kind: "before_first" };
      const plan = { kind: "plan", title: "おにぎりの献立", occurred_on: d, ingredients: [{ product_id: ref(rice, "product_id"), quantity: 2, position }], outputs: [{ product_id: ref(meal, "product_id"), quantity: 3, position }] };
      const preview = b.post("/api/lp2/food-preview", plan, "food_preview");
      b.command("food.record", { ...plan, expected_revisions: ref(preview, "refs") });
      b.command("product.create", { name: "冬のコート", unit: "着", product_kind: "durable", domains: ["wardrobe"] });
      b.check({ path: timeline(d, d, "&types=activity"), count: titles.length, titles: titles.map(([title]) => title) });
      // A meal plan is a plan: the timeline lists it with the schedule.
      b.check({ path: timeline(d, d, "&types=schedule"), count: 2, titles: ["歯医者", "おにぎりの献立"] });
      b.check({ path: `/api/lp2/sleep?from=${d}&to=${d}&tz=${q(ZONE)}&limit=100`, count: 1 });
      b.check({ path: `/api/lp2/tasks?from=${d}&to=${d}&limit=100`, count: 1, titles: ["書類を出す"] });
      b.check({ path: purchases(d, d), count: 1, titles: ["スーパーの買い物"] });
      b.check({ path: `/api/lp2/food?kind=plan&from=${d}&to=${d}&limit=100`, count: 1, titles: ["おにぎりの献立"] });
    },
  },
  {
    id: "SC-WEEK-ROUTINE", title: "1週間の生活（睡眠・仕事・運動・食事）", data_kind: "synthetic", year: 2110,
    coverage: ["span:1-week", "domain:sleep", "domain:work", "domain:exercise", "domain:food"], relates_to: { acc: [], baseline_scenes: [] }, requires: [],
    plan(b, { day, rng }) {
      let activities = 0;
      for (let i = 0; i < 7; i++) {
        const d = day(i);
        b.command("sleep.create", { sleep_date: d, timezone: ZONE, sleep_minutes: rng.int(330, 480), quality: null, note: "", bed: null });
        if (i < 5) { b.command("activity.create", activity("仕事", interval(d, "09:00", d, timeOf(rng.int(17, 19) * 60)), ["work"])); activities++; }
        if (rng.next() < 0.5) { b.command("activity.create", activity("ジョギング", duration(d, rng.int(15, 45)), ["exercise"])); activities++; }
        b.command("activity.create", activity("夕食", interval(d, "19:00", d, "19:40"), ["food"])); activities++;
      }
      b.check({ path: timeline(day(0), day(6), "&types=activity"), count: activities });
      b.check({ path: `/api/lp2/sleep?from=${day(0)}&to=${day(6)}&tz=${q(ZONE)}&limit=100`, count: 7 });
    },
  },
  {
    id: "SC-MONTHS-LEARNING", title: "3か月の学習記録と週1回の買い物", data_kind: "synthetic", year: 2115,
    coverage: ["span:months", "domain:learning", "area:money"], relates_to: { acc: ["ACC-09a"], baseline_scenes: [] }, requires: [],
    plan(b, { day, rng }) {
      const days = 91;
      let recorded = 0, bought = 0;
      for (let i = 0; i < days; i++) {
        // Some days have no record: a missing day stays missing (no record is invented for it).
        if (rng.next() < 0.8) { b.command("activity.create", activity("学習", duration(day(i), rng.int(15, 90)), ["learning"])); recorded++; }
        if (i % 7 === 0) {
          const count = rng.int(1, 3);
          b.command("purchase.create", { title: `週の買い物${i / 7 + 1}`, purchased_on: day(i), lines: Array.from({ length: count }, (_, line) => ({ name: `参考書${i / 7 + 1}-${line + 1}`, unit: "冊", product_kind: "durable", quantity: 1, amount: rng.int(5, 30) * 100, domains: ["learning"] })) });
          bought++;
        }
      }
      b.check({ path: timeline(day(0), day(days - 1), "&types=activity"), count: recorded });
      b.check({ path: purchases(day(0), day(days - 1)), count: bought });
    },
  },
  {
    id: "SC-DENSE-DAY", title: "1日に120件の活動", data_kind: "synthetic", year: 2120,
    coverage: ["dense-day", "span:1-day", "domain:work"], relates_to: { acc: [], baseline_scenes: [] }, requires: [],
    plan(b, { day }) {
      const d = day(0), count = 120;
      for (let i = 0; i < count; i++) b.command("activity.create", activity(`作業${i + 1}`, interval(d, timeOf(8 * 60 + i * 5), d, timeOf(8 * 60 + i * 5 + 5)), ["work"]));
      b.check({ path: timeline(d, d, "&types=activity"), count, titles: ["作業1", "作業120"] });
    },
  },
  {
    id: "SC-MANY-ITEM-PURCHASE", title: "60品目の購入（値引きあり）", data_kind: "synthetic", year: 2125,
    coverage: ["many-item-purchase", "area:money", "area:inventory", "domain:food", "domain:household"], relates_to: { acc: [], baseline_scenes: ["S6"] }, requires: [],
    plan(b, { day, rng }) {
      const d = day(0);
      const lines = Array.from({ length: 60 }, (_, i) => ({ name: `品目${String(i + 1).padStart(2, "0")}`, unit: "個", product_kind: "material", quantity: rng.int(1, 4), amount: rng.int(1, 40) * 10, domains: [i % 3 === 0 ? "household" : "food"] }));
      const sum = lines.reduce((total, line) => total + line.amount, 0);
      const purchase = b.command("purchase.create", { title: "まとめ買い", purchased_on: d, lines, paid_total: sum - 150 }, "purchase");
      b.check({ path: purchases(d, d), count: 1, titles: ["まとめ買い"] });
      b.check({ path: `/api/lp2/purchases?id={${purchase}.purchase_id}`, equals: { "transactions.0.amount": sum - 150 }, length: { "lines": 60, "transactions": 1 } });
    },
  },
  {
    id: "SC-LONG-JAPANESE", title: "長い日本語の内容・メモ・品名", data_kind: "synthetic", year: 2130,
    coverage: ["long-japanese", "area:tasks", "domain:household"], relates_to: { acc: [], baseline_scenes: [] }, requires: [],
    plan(b, { day }) {
      const d = day(0);
      const sentence = "朝から台所と浴室の掃除をして、午後は押し入れの奥にしまっていた季節の衣類を出して洗濯した。";
      const longTitle = sentence.repeat(20).slice(0, 500);
      b.command("activity.create", activity(longTitle, duration(d, 120), ["household"]));
      b.command("task.create", { title: sentence.slice(0, 40), note: sentence.repeat(30), intended_on: d, estimated_minutes: 60, deadline: { kind: "none" }, domains: ["household"] });
      b.command("purchase.create", { title: "長い品名の買い物", purchased_on: d, lines: [{ name: `${"詰め替え用の台所用合成洗剤（無香料・大容量）".repeat(8)}`, unit: "本", product_kind: "material", quantity: 1, amount: 498, domains: ["household"] }] });
      b.check({ path: timeline(d, d, "&types=activity"), count: 1, titles: [longTitle] });
      b.check({ path: `/api/lp2/tasks?from=${d}&to=${d}&limit=100`, count: 1 });
    },
  },
  {
    id: "SC-CROSS-MIDNIGHT", title: "日を跨ぐ就床と夜勤", data_kind: "synthetic", year: 2135,
    coverage: ["cross-midnight", "domain:sleep", "domain:work"], relates_to: { acc: ["ACC-07"], baseline_scenes: [] }, requires: [],
    plan(b, { day }) {
      const d = day(0), next = day(1);
      // ACC-07 shape: bed D 23:00 - D+1 07:00, sleep amount 420 minutes on the waking day, quality left unknown.
      b.command("sleep.create", { sleep_date: next, timezone: ZONE, sleep_minutes: 420, quality: null, note: "", bed: interval(d, "23:00", next, "07:00") });
      b.command("activity.create", activity("夜勤", interval(addDays(d, 2), "22:00", addDays(d, 3), "06:00"), ["work"]));
      b.check({ path: `/api/lp2/sleep?from=${next}&to=${next}&tz=${q(ZONE)}&limit=100`, count: 1, find: { "sleep.sleep_date": next }, equals: { "sleep.sleep_minutes": 420, "sleep.quality": null, "bed.activity.time.start": at(d, "23:00"), "bed.activity.time.end": at(next, "07:00") } });
      b.check({ path: timeline(addDays(d, 2), addDays(d, 3), "&types=activity"), count: 1, titles: ["夜勤"] });
    },
  },
  {
    id: "SC-PLAN-VS-ACTUAL", title: "予定と実績の差（予定30分→運動20分、Taskなし作業45分）", data_kind: "synthetic", year: 2140,
    coverage: ["plan-vs-actual", "area:time", "domain:exercise", "domain:work"], relates_to: { acc: ["ACC-04"], baseline_scenes: ["S4"] }, requires: [],
    plan(b, { day }) {
      const d = day(0);
      b.command("schedule.create", { title: "運動", time: { kind: "date", local_date: d, estimated_minutes: 30 }, domains: ["exercise"], occupancy: "reserved" });
      b.command("activity.create", activity("運動", duration(d, 20), ["exercise"]));
      b.command("activity.create", activity("書類の整理", duration(d, 45), ["work"]));
      b.command("schedule.create", { title: "打合せ", time: interval(d, "10:00", d, "11:00"), domains: ["work"] });
      b.command("activity.create", activity("打合せ", interval(d, "10:15", d, "11:05"), ["work"]));
      b.check({ path: timeline(d, d, "&types=schedule"), count: 2, titles: ["運動", "打合せ"] });
      b.check({ path: timeline(d, d, "&types=activity"), count: 3, titles: ["運動", "書類の整理", "打合せ"] });
      b.check({ path: `/api/lp2/tasks?from=${d}&to=${d}&limit=100`, count: 0 });
    },
  },
  {
    id: "SC-GAP-7-DAYS", title: "7日間の記録中断と在庫の訂正", data_kind: "synthetic", year: 2145,
    coverage: ["gap-7-days", "area:inventory", "domain:household"], relates_to: { acc: ["ACC-05"], baseline_scenes: [] }, requires: [],
    plan(b, { day }) {
      for (let i = 0; i < 3; i++) b.command("activity.create", activity("洗濯", duration(day(i), 30), ["household"]));
      const product = b.command("product.create", { name: "洗濯用洗剤", unit: "本", product_kind: "material", domains: ["household"] }, "detergent");
      const first = b.read(`/api/lp2/inventory-impact?action=observation.record_current&product_id={detergent.product_id}&value_kind=exact&quantity=3`, "impact1");
      b.command("inventory.observation.record_current", { product_id: ref(product, "product_id"), value: { kind: "exact", quantity: 3 }, observed_on: day(0), covers_all_recorded_actuals: true, expected_revisions: ref(first, "refs"), impact_acknowledgement: ref(first, "acknowledgement") });
      // Days 3..9 have no record at all; on day 10 the person corrects the stock to "low" and resumes.
      const second = b.read(`/api/lp2/inventory-impact?action=observation.record_current&product_id={detergent.product_id}&value_kind=level&level=low`, "impact2");
      b.command("inventory.observation.record_current", { product_id: ref(product, "product_id"), value: { kind: "level", level: "low" }, observed_on: day(10), covers_all_recorded_actuals: true, expected_revisions: ref(second, "refs"), impact_acknowledgement: ref(second, "acknowledgement") });
      b.command("activity.create", activity("洗濯", duration(day(10), 30), ["household"]));
      b.check({ path: timeline(day(3), day(9)), count: 0 });
      b.check({ path: `/api/lp2/inventory?id={detergent.product_id}`, equals: { "projection.base.value.kind": "level", "projection.base.value.level": "low", "projection.base.observed_on": day(10) } });
      b.check({ path: timeline(day(0), day(10), "&types=activity"), count: 4 });
    },
  },
  {
    id: "SC-LINK-STOPPED", title: "取込の連携を停止（確認待ちが残る）", data_kind: "synthetic", year: 2150,
    coverage: ["link-stopped", "area:money"], relates_to: { acc: ["ACC-10"], baseline_scenes: [] }, requires: [],
    plan(b, { day }) {
      const d = day(0);
      const connection = b.command("ingestion.connection.save", { expected_revisions: [], name: "家計メモ", method: "manual", authorized: true, auto_apply: false, external_send: false }, "connection");
      b.command("ingestion.receive", { expected_revisions: [], connection_id: ref(connection, "id"), external_id: null, source_revision: null, raw_text: "パン 300円 1個", observed_on: d,
        candidate: { kind: "purchase", content: { title: "パン", purchased_on: d, lines: [{ name: "パン", unit: "個", product_kind: "material", quantity: 1, amount: 300, domains: ["food"], stock_effect: "none" }] } } }, "received");
      b.command("ingestion.connection.save", { id: ref(connection, "id"), expected_revisions: ref(connection, "refs"), name: "家計メモ", method: "manual", authorized: false, auto_apply: false, external_send: false }, "stopped");
      b.check({ path: "/api/lp2/ingestion?kind=connections&limit=100", find: { name: "家計メモ" }, equals: { authorized: false } });
      b.check({ path: "/api/lp2/ingestion?kind=items&state=needs_review&limit=100", count: 1 });
    },
  },
  {
    id: "SC-CONFLICT", title: "古いrevisionでの訂正を拒否", data_kind: "synthetic", year: 2155,
    coverage: ["conflict", "area:tasks"], relates_to: { acc: ["ACC-10"], baseline_scenes: [] }, requires: [],
    note: "Offline behaviour is a browser condition and belongs to the UI evaluation (A04); this seeds the conflict half.",
    plan(b, { day }) {
      const d = day(0);
      const fields = { note: "", intended_on: d, estimated_minutes: 20, deadline: { kind: "none" }, domains: [] };
      const task = b.command("task.create", { title: "請求書を確認", ...fields }, "task");
      const original = b.read(`/api/lp2/tasks?id={task.task_id}`, "original");
      b.command("task.correct", { task_id: ref(task, "task_id"), title: "請求書を確認して支払う", ...fields, expected_revisions: ref(original, "refs") }, "correct");
      b.reject("task.correct", { task_id: ref(task, "task_id"), title: "古い画面からの訂正", ...fields, expected_revisions: ref(original, "refs") }, 409, "stale");
      b.check({ path: `/api/lp2/tasks?from=${d}&to=${d}&limit=100`, count: 1, titles: ["請求書を確認して支払う"] });
    },
  },
  {
    id: "SC-HIDDEN-AREA", title: "衣服の領域を非表示にする（既存の記録は残る）", data_kind: "synthetic", year: 2160,
    coverage: ["hidden-area", "domain:wardrobe"], relates_to: { acc: ["ACC-15"], baseline_scenes: [] }, requires: ["global-settings"],
    note: "Settings are per owner: seeded after every other scenario, and every later check sees the hidden area.",
    plan(b, { day }) {
      const d = day(0);
      b.command("activity.create", activity("衣替え", duration(d, 60), ["wardrobe"]));
      const current = b.read("/api/lp2/settings", "settings");
      b.command("settings.save", { expected_revision: ref(current, "revision"), config: { domain_order: ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"], visible_domains: ["food", "sleep", "exercise", "household", "chores", "work", "learning"], pinned_domains: [], home_health: true, home_work: true, search_health: true, search_work: true, external_ai_health: false, external_ai_work: false } });
      b.check({ path: "/api/lp2/settings", excludes: { "config.visible_domains": "wardrobe" } });
      b.check({ path: timeline(d, d, "&types=activity"), count: 1, titles: ["衣替え"] });
    },
  },
  {
    id: "SC-ATUS-DAYS", title: "ATUS の人日を別々の日に置く（半合成）", data_kind: "semi-synthetic", year: 2170,
    coverage: ["span:1-day", "domain:sleep", "domain:food", "domain:household", "domain:work", "area:time"], relates_to: { acc: [], baseline_scenes: [] }, requires: ["atus"],
    note: "Each ATUS respondent-day is seeded in its own month; days are never joined into one life. Dates and titles are synthetic; the first activity of a diary day (start cut at 04:00) is not seeded.",
    plan(b, { day, atus }) {
      // Each respondent-day gets its own month (35 days apart: never in the same week or month view), so no view shows
      // several respondents as one person's week.
      atus.days.forEach((record, index) => {
        const d = day(index * 35);
        const seeded = record.activities.filter(item => atusTitle(item) !== null && item.duration_min > 0 && !boundaryStart(item));
        const spans = seeded.map(item => ({ item, ...atusInterval(d, item) }));
        // ATUS sleep is LifePilot's sleep record (#248, as in the IE gold): sleep.create with the bed interval (an untitled
        // bed_interval activity) on the waking date; every other activity is an activity record.
        for (const { item, start, end } of spans) {
          const time = interval(start.date, start.time, end.date, end.time);
          if (item.area === "sleep") b.command("sleep.create", { sleep_date: end.date, timezone: ZONE, sleep_minutes: minutesBetween(start, end), quality: null, note: "", bed: time });
          else b.command("activity.create", activity(atusTitle(item), time, atusDomains(item)));
        }
        const sleeps = spans.filter(span => span.item.area === "sleep");
        if (sleeps.length) b.check({ path: `/api/lp2/sleep?from=${sleeps[0].end.date}&to=${sleeps.at(-1).end.date}&tz=${q(ZONE)}&limit=100`, count: sleeps.length, source: record.id });
        // The timeline returns what overlaps [date 00:00, next day 00:00). Every activity is checked on its own date: one starting after midnight must be on the next day, not on d.
        for (const date of [...new Set(spans.map(span => span.start.date))]) {
          const own = spans.filter(span => span.start.date === date);
          // Bed intervals are untitled activities: they count, but have no title to look for.
          b.check({ path: timeline(date, date, "&types=activity"), count: spans.filter(span => span.start.date <= date && (span.end.date > date || span.end.date === date && span.end.time > "00:00")).length, titles: [...new Set(own.filter(span => span.item.area !== "sleep").map(span => atusTitle(span.item)))], source: record.id });
        }
      });
    },
  },
];

/** ATUS area (A02 coarse tier-1 mapping) -> Japanese title and LifePilot domains. Data codes (50xxxx, area null) are missing data: not seeded. */
const ATUS_AREA = {
  sleep: ["睡眠", ["sleep"]], personal_care: ["身支度", []], household: ["家事", ["household"]], care: ["家族の世話", []], work: ["仕事", ["work"]],
  learning: ["学習", ["learning"]], purchase: ["買い物", []], services: ["用事", []], food: ["食事", ["food"]], leisure: ["余暇", []], exercise: ["運動", ["exercise"]],
  religious: ["宗教活動", []], volunteer: ["ボランティア", []], phone: ["電話", []], travel: ["移動", []],
};
export const atusTitle = item => ATUS_AREA[item.area]?.[0] ?? null;
export const atusDomains = item => ATUS_AREA[item.area]?.[1] ?? [];
/**
 * ATUS diary days run from 04:00 to 04:00 the next morning, and the converted `duration_min` is cut at that boundary:
 * the first activity "starts" at 04:00 only because the diary starts then, and the last one's real end is `stop`.
 * So a start before 04:00 is on the next calendar day, the end is `stop` (on the following day when it is not after the
 * start), and the first activity of the day has no observed start (`boundaryStart`).
 */
export const boundaryStart = item => item.seq === 1 && item.start.slice(0, 5) === "04:00";
/** Minutes from one {date, time} point to a later one. */
const minutesBetween = (start, end) => Math.round((Date.parse(`${end.date}T${end.time}:00Z`) - Date.parse(`${start.date}T${start.time}:00Z`)) / 60_000);

export function atusInterval(date, item) {
  const startMinute = minutesOf(item.start) + (item.start < "04:00" ? 1440 : 0);
  let endMinute = minutesOf(item.stop) + Math.floor(startMinute / 1440) * 1440;
  while (endMinute <= startMinute) endMinute += 1440;
  const point = minute => ({ date: addDays(date, Math.floor(minute / 1440)), time: timeOf(minute % 1440) });
  return { start: point(startMinute), end: point(endMinute) };
}

/** The day of a scenario: its window starts on April 1st of its year. */
export function scenarioDay(scenario) { return offset => addDays(`${scenario.year}-04-01`, offset); }

/** Builds the plan of one scenario. `atus.days` is required only by scenarios that declare `requires: ["atus"]`. */
export function buildPlan(scenario, { seed, rng, atus }) {
  const b = builder(seed, scenario.id);
  scenario.plan(b, { day: scenario.year ? scenarioDay(scenario) : null, rng, atus, at });
  return { steps: b.steps, checks: b.checks };
}
