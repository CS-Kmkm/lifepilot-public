import type { IngestionCandidate } from "@/contracts/lp2-ingestion";

/*
 * #180: PayPay's official transaction history CSV (https://paypay.ne.jp/help/c0447/, checked 2026-11-01): 13 columns, one
 * row per transaction, amounts with thousands separators, 取引日 as "YYYY/MM/DD HH:mm" without a timezone. The help page
 * documents no 取引内容 value but 支払い and no link from a refund to the transaction it returns money for.
 *
 * Assumptions until a real export confirms them (acquisition-routes-design-20261020.md「PayPay CSVの完全性と照合」):
 * - 取引日 is Japan time; only its date is used, as written (a real export also prints seconds: HH:mm:ss).
 * - A refund's 取引内容 is 返金, with the amount in 入金金額（円）.
 * - 取引番号 with the direction of its amount (出金 or 入金) identifies a row across exports (one number can have a payment
 *   row and a points row); the file has no version of a row, so a row is replayed when its text is the same and is a
 *   changed version for review when it is not.
 * Only 支払い with one outgoing yen amount becomes a payment and only 返金 with one incoming yen amount a refund. Every
 * other row (charge, money received, points, an unknown 取引内容, use abroad, both or neither amount) is kept as raw text with
 * no candidate, waiting for the owner: it is never made an expense or income here.
 */
export const paypayColumns = ["取引日", "出金金額（円）", "入金金額（円）", "海外出金金額", "通貨", "変換レート（円）", "利用国", "取引内容", "取引先", "取引方法", "支払い区分", "利用者", "取引番号"] as const;
const header = (value: string) => value.normalize("NFKC").trim();
const expected = paypayColumns.map(header).join(",");

/**
 * 取引内容 of PayPay points or balance granted by a payment, as a real export prints it (2026-11-01). Points are not money
 * in an LP2 account, so these rows are left out of an import unless the owner asks for them.
 */
export const paypayPointLabels: readonly string[] = ["ポイント、残高の獲得"];
/** points: a row of granted points, received only when the owner includes them. */
export interface PaypayRow { external_id: string | null; revision: null; raw: string; observed_on: string; candidate: Extract<IngestionCandidate, { kind: "payment" | "refund" }> | null; note: string | null; method: string | null; points: boolean }
export interface PaypayFile {
  rows: PaypayRow[];
  /** The first and last 取引日 in the file: what was received, not proof that nothing else happened in between. */
  observed: { from: string; to: string };
  /** The period in a file name like Transactions_20261001-20261031.csv, when it has one. */
  named: { from: string; to: string } | null;
  /** waiting excludes the points rows, counted apart. */
  counts: { payment: number; refund: number; waiting: number; points: number };
  /** 取引方法 of the rows with a candidate, each mapped to one account before receiving. */
  methods: string[];
}

/**
 * Records of RFC 4180 CSV with the exact text each one spans; quoted fields may hold commas, quotes and line breaks.
 * limit stops after that many records, so the header can be read without reading (or refusing) the rest.
 */
function records(text: string, limit = Infinity) {
  const out: { fields: string[]; raw: string }[] = [];
  let i = 0;
  while (i < text.length && out.length < limit) {
    const start = i, fields: string[] = [];
    let field = "";
    for (;;) {
      if (text[i] === '"') {
        i++;
        for (;;) {
          if (i >= text.length) throw new Error("CSVの引用符が閉じていません。");
          if (text[i] === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } i++; break; }
          field += text[i++];
        }
        if (i < text.length && text[i] !== "," && text[i] !== "\r" && text[i] !== "\n") throw new Error("CSVの引用符の後に余分な文字があります。");
      } else while (i < text.length && text[i] !== "," && text[i] !== "\r" && text[i] !== "\n") { if (text[i] === '"') throw new Error("CSVの引用符の位置を確認してください。"); field += text[i++]; }
      fields.push(field); field = "";
      if (text[i] === ",") { i++; continue; }
      break;
    }
    const end = i;
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    if (fields.length === 1 && fields[0] === "" && end === start) continue;
    out.push({ fields, raw: text.slice(start, end) });
  }
  return out;
}
/** A yen amount as the CSV prints it ("1,000"); empty or "-" is no amount. */
function yen(value: string, row: number, column: string) {
  const v = value.trim();
  if (v === "" || v === "-") return null;
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(v)) throw new Error(`${row}行目の${column}を読み取れません。`);
  const amount = Number(v.replace(/,/g, ""));
  if (!Number.isSafeInteger(amount)) throw new Error(`${row}行目の${column}が大きすぎます。`);
  return amount;
}
function day(value: string, row: number) {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?: (\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  const [y, mo, d] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  if (!m || mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate() || Number(m[4] ?? 0) > 23 || Number(m[5] ?? 0) > 59 || Number(m[6] ?? 0) > 59)
    throw new Error(`${row}行目の取引日を読み取れません（YYYY/MM/DD HH:mm）。`);
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}
const named = (filename: string) => {
  const m = /(\d{4})(\d{2})(\d{2})-(\d{4})(\d{2})(\d{2})/.exec(filename);
  return m ? { from: `${m[1]}-${m[2]}-${m[3]}`, to: `${m[4]}-${m[5]}-${m[6]}` } : null;
};
const blank = (value: string) => value.trim() === "" || value.trim() === "-";
function detail(value: string, row: number, column: string) {
  const v = value.trim();
  if (v.length > 500 || v.includes("\0")) throw new Error(`${row}行目の${column}を読み取れません。`);
  return v === "" || v === "-" ? null : v;
}

/** True when the text starts with the official header (a UTF-8 byte order mark is ignored). */
export function isPaypayCsv(raw: string) {
  try { return records(raw.replace(/^\uFEFF/, ""), 1)[0]?.fields.map(header).join(",") === expected; } catch { return false; }
}

/** Every row of an official PayPay CSV, refusing the whole file on any row it cannot read (never a partial import). */
export function paypayFile(raw: string, filename: string, maximumRows: number): PaypayFile {
  const text = raw.replace(/^\uFEFF/, "");
  // A NUL anywhere would be refused only when its row is received, after earlier rows were stored: refuse it now.
  if (text.includes("\0")) throw new Error("ファイルに読み取れない文字（NUL）があります。");
  const [head, ...body] = records(text);
  if (!head || head.fields.map(header).join(",") !== expected) throw new Error("PayPayの取引履歴CSVの見出しと一致しません。");
  if (!body.length) throw new Error("取り込む取引がありません。");
  if (body.length > maximumRows) throw new Error(`一度に取り込めるのは${maximumRows}件までです（${body.length}件）。期間を分けて書き出してください。`);
  // 取引番号 is not one row's identity: a payment and the points it earned share one number (a real export, 2026-11-01),
  // one row out and one in. A row is known by its number and direction, so a re-export that changes 取引内容, 取引方法 or
  // 取引先 is still the same row, compared as a changed version. Two rows of one number and direction cannot be told
  // apart by anything stable, so such a file is refused rather than guessed at.
  const seen = new Map<string, number>();
  const rows = body.map(({ fields, raw: line }, index): PaypayRow => {
    const at = index + 2;
    if (fields.length !== paypayColumns.length) throw new Error(`${at}行目の列の数が${paypayColumns.length}ではありません。`);
    const [date, outText, inText, abroad, currency, rate, country, description, counterparty, method] = fields;
    const on = day(date, at), out = yen(outText, at, "出金金額"), incoming = yen(inText, at, "入金金額");
    const kind = description.trim(), foreign = ![abroad, currency, rate, country].every(blank);
    const details = { counterparty: detail(counterparty, at, "取引先"), description: detail(description, at, "取引内容"), method: detail(method, at, "取引方法") };
    const direction = out !== null && incoming === null ? "出金" : incoming !== null && out === null ? "入金" : out !== null ? "出金と入金" : "金額なし";
    // A JSON pair, so no 取引番号 can be read as another number and direction.
    const number = detail(fields[12], at, "取引番号"), external_id = number && JSON.stringify([number, direction]);
    if (external_id) {
      if (external_id.length > 500) throw new Error(`${at}行目の取引番号が長すぎます。`);
      const first = seen.get(external_id);
      if (first) throw new Error(`${at}行目は${first}行目と取引番号・入出金の向きが同じです。見分けられないため、このファイルは取り込みません。`);
      seen.set(external_id, at);
    }
    const base = { external_id, revision: null, raw: `${head.raw}\n${line}`, observed_on: on, method: details.method, points: false };
    if (!foreign && kind === "支払い" && out !== null && out > 0 && incoming === null)
      return { ...base, candidate: { kind: "payment", amount: out, paid_on: on, transaction_id: null, account_id: null, ...details }, note: null };
    if (!foreign && kind === "返金" && incoming !== null && incoming > 0 && out === null)
      return { ...base, candidate: { kind: "refund", amount: incoming, refunded_on: on, transaction_id: null, account_id: null, ...details }, note: null };
    // Only an exact points label with one incoming amount: anything else unfamiliar still waits for the owner.
    if (!foreign && paypayPointLabels.includes(kind) && incoming !== null && out === null)
      return { ...base, method: null, candidate: null, note: "ポイントの獲得です。口座の記録には入りません。", points: true };
    const note = foreign ? "海外での利用は、円の記録に変えずに確認待ちにします。"
      : out !== null && incoming !== null ? "出金と入金の両方があるため、確認待ちにします。"
      : out === null && incoming === null ? "金額がないため、確認待ちにします。"
      : `取引内容「${kind || "空欄"}」は支払い・返金として扱わず、確認待ちにします。`;
    return { ...base, method: null, candidate: null, note };
  });
  const days = rows.map(r => r.observed_on).sort();
  return {
    rows, observed: { from: days[0], to: days.at(-1)! }, named: named(filename),
    counts: { payment: rows.filter(r => r.candidate?.kind === "payment").length, refund: rows.filter(r => r.candidate?.kind === "refund").length, waiting: rows.filter(r => !r.candidate && !r.points).length, points: rows.filter(r => r.points).length },
    methods: [...new Set(rows.flatMap(r => r.candidate && r.method ? [r.method] : []))],
  };
}
