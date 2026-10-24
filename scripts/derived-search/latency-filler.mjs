import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
// The 10,000-unit filler of the derived-search latency set (#102). It extends eval-set-v1 for response time and leakage
// only; quality is measured on the fixed set (docs/refactoring/derived-search-eval-set-20261023.md, 「拡大セットの生成器」).
// Synthetic only: owner A, dates in 2029, a fixed vocabulary with none of the set's input words, a fixed seed.
// Every unit is one public Command input; never change this file's output under the same version.

export const fillerVersion = "filler-v1";
export const fillerSeed = 102;
export const fillerOwner = "eval-owner-a";
const timezone = "Asia/Tokyo";
/** Units per Command. One unit can create several records (a work or learning record with its Activity, a purchase with its money records). */
export const fillerCounts = { "food.record": 2500, "work.record": 1600, "learning.record": 900, "task.create": 1300,
  "activity.create": 1500, "exercise.session.create": 600, "schedule.create": 800, "purchase.create": 435, "sleep.create": 365 };
/** The 入力語 column of Q01-Q47, split on spaces. The test checks this list against the document. */
export const evalInputWords = ["粗大ごみ", "スーパー青葉", "ジム", "カレーライス", "統計学入門", "ジャケット", "電気", "カレー", "珈琲", "資料", "グラフ", "膝の痛み", "ごみ", "予約",
  "５ｋｍ", "論点", "整理", "風呂", "排水口", "白菜", "豆腐", "袖", "ほつれ", "うどん", "集中できなかった", "体を動かした", "しょっぱい", "声を出す練習", "体の不調", "辛い料理",
  "眠気", "不用品の処分", "支出", "合計", "睡眠時間", "平均", "会員番号", "第3章", "ビーフカレー", "パスポート", "月次報告", "天気"];

const vocabulary = {
  food: ["焼き魚定食", "野菜炒め", "冷やし中華", "牛丼", "おにぎり", "サンドイッチ", "焼きそば", "肉じゃが", "味噌汁", "オムライス", "餃子", "天ぷらそば", "鮭の塩焼き", "ひじき煮", "ポテトサラダ", "トースト", "ヨーグルト", "焼き鳥", "麻婆茄子", "筑前煮"],
  foodNote: ["家で作った", "職場の近くで", "作り置きを温めた", "量が多めだった", "味付けは薄め", "彩りを意識した", "残りは翌日に回す", "急いで済ませた", "友人と分けた", "新しい店を試した"],
  work: ["週次の進捗共有", "見積書の確認", "設計メモの作成", "問い合わせ対応", "発注先との調整", "勉強会の準備", "議事録の清書", "予算表の更新", "手順書の見直し", "契約書の読み合わせ"],
  workNote: ["区切りまで進めた", "手順を見直した", "確認待ちが残った", "想定より早く終わった", "次回へ持ち越した", "関係者に共有した", "差し戻しに対応した", "特記なし"],
  learning: ["英単語の暗記", "線形代数の演習", "簿記の練習問題", "歴史の年表づくり", "プログラミングの写経", "化学の要点まとめ", "古文の読解", "地理の白地図"],
  learningNote: ["例題を解き直した", "用語の定義を確かめた", "前回の続きから進めた", "解説を読み比べた", "間違えた問題に印を付けた", "要点を書き出した"],
  task: ["書類の提出", "窓口への連絡", "植木の水やり", "定期券の更新", "自転車の点検", "町内会の回覧", "冷蔵庫の霜取り", "靴の修理", "郵便物の確認", "網戸の張り替え"],
  taskNote: ["期限を確かめる", "必要なものを用意する", "午前中に済ませる", "家族に伝える", "控えを残す", ""],
  activity: ["読書", "買い出し", "昼寝", "部屋の片付け", "洗濯", "庭の手入れ", "通勤", "料理の下ごしらえ", "アイロンがけ", "手紙を書く"],
  exercise: ["水泳", "ヨガ", "縄跳び", "自転車こぎ", "ストレッチ", "階段のぼり"],
  exerciseNote: ["軽めに済ませた", "回数を増やした", "ペースを一定に保った", "呼吸を意識した", "フォームを確かめた"],
  schedule: ["歯科の受診", "打ち合わせ", "面談", "美容院", "説明会", "保護者会", "定期点検の立会い", "車検の引き取り"],
  store: ["青果店", "書店", "文具店", "ホームセンター", "薬局", "雑貨店"],
  product: ["ノート", "乾電池", "洗剤", "封筒", "歯ブラシ", "ボールペン", "トイレットペーパー", "保存容器"],
};

// mulberry32: small, fast and identical on every platform, so the same seed always gives the same units.
function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pad = value => String(value).padStart(2, "0");
const dayOf2029 = index => new Date(Date.UTC(2029, 0, 1 + index)).toISOString().slice(0, 10);
const at = (date, minute) => `${date}T${pad(Math.floor(minute / 60))}:${pad(minute % 60)}:00+09:00`;

export function generateFiller() {
  const next = random(fillerSeed), int = (min, max) => min + Math.floor(next() * (max - min + 1)), pick = list => list[int(0, list.length - 1)];
  const date = () => dayOf2029(int(0, 364));
  const interval = day => { const start = int(24, 84) * 15, end = start + int(1, 8) * 15; return { kind: "interval", start: at(day, start), end: at(day, end), timezone }; };
  const note = list => int(0, 2) === 0 ? pick(list) : `${pick(list)}。${pick(list)}`;
  const domainsOr = list => (int(0, 2) === 0 ? [] : [pick(list)]);
  const builders = {
    // An intake of one external item: a cooking would need prepared Products and stock positions, which the latency set does not model.
    "food.record": () => { const title = pick(vocabulary.food); return { command: "food.record", input: { kind: "intake", title, occurred_on: date(), note: note(vocabulary.foodNote), items: [{ kind: "external", description: title, quantity: null, unit: null }], expected_revisions: [] } }; },
    // A generic Activity needs a title, so the session's Activity carries the session's name.
    "work.record": () => { const content = pick(vocabulary.work); return { command: "work.record", input: { project: null, task: null, content, result_note: note(vocabulary.workNote),
      activity: { title: content, time: { kind: "duration", local_date: date(), duration_minutes: int(2, 16) * 15 }, domains: ["work"] } } }; },
    "learning.record": () => { const content = pick(vocabulary.learning); return { command: "learning.record", input: { material: null, context: null, task: null, goal: null, content, understanding_note: note(vocabulary.learningNote),
      progress_value: null, activity: { title: content, time: { kind: "duration", local_date: date(), duration_minutes: int(1, 8) * 15 }, domains: ["learning"] } } }; },
    "task.create": () => ({ command: "task.create", input: { title: pick(vocabulary.task), note: pick(vocabulary.taskNote), intended_on: date(), domains: domainsOr(["household"]) } }),
    "activity.create": () => {
      const day = date(), kind = int(0, 9);
      const time = kind < 6 ? { kind: "duration", local_date: day, duration_minutes: int(1, 12) * 10 } : kind < 9 ? interval(day) : { kind: "unknown", local_date: day };
      return { command: "activity.create", input: { title: pick(vocabulary.activity), time, domains: domainsOr(["household", "food", "wardrobe"]) } };
    },
    // Without a menu a session needs at least one item; the one item carries the session's name.
    "exercise.session.create": () => { const title = pick(vocabulary.exercise); return { command: "exercise.session.create", input: { title, note: note(vocabulary.exerciseNote), menu_ref: null, items: [{ name: title }], time: interval(date()), domains: ["exercise"] } }; },
    "schedule.create": () => {
      const day = date();
      return { command: "schedule.create", input: { title: pick(vocabulary.schedule), time: int(0, 9) < 7 ? interval(day) : { kind: "date", local_date: day, estimated_minutes: int(1, 8) * 15 }, domains: domainsOr(["work"]) } };
    },
    "purchase.create": () => {
      const lines = Array.from({ length: int(1, 3) }, () => ({ name: pick(vocabulary.product), unit: "個", product_kind: "material", quantity: int(1, 3), amount: int(1, 40) * 10, domains: [pick(["household", "food"])] }));
      return { command: "purchase.create", input: { title: pick(vocabulary.store), purchased_on: date(), lines } };
    },
  };
  const units = [];
  for (const [name, count] of Object.entries(fillerCounts)) {
    for (let i = 1; i <= count; i++) {
      const id = `${name.replace(/[^a-z]+/g, "-")}-${String(i).padStart(5, "0")}`;
      // One sleep record per night of 2029, in date order; the other kinds draw their dates from the seed.
      const unit = name === "sleep.create" ? { command: "sleep.create", input: { sleep_date: dayOf2029(i - 1), timezone, sleep_minutes: int(300, 540), quality: null, note: "", bed: null } } : builders[name]();
      units.push({ id, command: unit.command, input: { operation_key: `${fillerVersion}-${id}`, ...unit.input } });
    }
  }
  checkFiller(units);
  return { version: fillerVersion, eval_set: "eval-set-v1", seed: fillerSeed, owner: fillerOwner, timezone, counts: fillerCounts, units, sha256: createHash("sha256").update(JSON.stringify(units)).digest("hex") };
}

const normalized = value => value.normalize("NFKC").toLowerCase();
/** No string value of a unit may contain an input word (no input word contains a space, so joining title and body adds none). */
export function checkFiller(units) {
  const words = evalInputWords.map(normalized);
  for (const unit of units) {
    const texts = [];
    JSON.stringify(unit.input, (key, value) => { if (typeof value === "string" && key !== "operation_key") texts.push(normalized(value)); return value; });
    const hit = words.find(word => texts.some(text => text.includes(word)));
    if (hit) throw new Error(`${unit.id} contains the input word ${hit}`);
    const dates = JSON.stringify(unit.input).match(/\d{4}-\d{2}-\d{2}/g) ?? [];
    if (!dates.length || dates.some(day => !day.startsWith("2029-"))) throw new Error(`${unit.id} has a date outside 2029`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const filler = generateFiller(), out = process.argv[2] === "--out" ? process.argv[3] : null;
  if (process.argv[2] && !out) throw new Error("Usage: node scripts/derived-search/latency-filler.mjs [--out <new file>]");
  // Write only to a new file: a run's filler is evidence and is never overwritten. The file is exactly the hashed
  // bytes (the units array, compact UTF-8), so its SHA-256 is the recorded one; the summary below holds the rest.
  if (out) await writeFile(out, JSON.stringify(filler.units), { flag: "wx" });
  console.log(JSON.stringify({ version: filler.version, seed: filler.seed, units: filler.units.length, counts: filler.counts, sha256: filler.sha256, out }, null, 1));
}
