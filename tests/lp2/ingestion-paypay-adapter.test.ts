import { describe, expect, it } from "vitest";
import { fileCandidates, maximumFileRows, readImportFile } from "../../src/features/lp2/ingestion/adapters";
import { isPaypayCsv, paypayColumns, paypayFile } from "../../src/features/lp2/ingestion/paypay";
import { ingestionCandidate } from "../../src/contracts/lp2-ingestion";

// Synthetic rows only, in the official column order (https://paypay.ne.jp/help/c0447/, checked 2026-11-01).
const head = paypayColumns.join(",");
const row = (cells: Partial<Record<(typeof paypayColumns)[number], string>>) => paypayColumns.map(c => cells[c] ?? "-").join(",");
const csv = (...rows: string[]) => `﻿${head}\r\n${rows.join("\r\n")}\r\n`;
const pay = (n: string, amount: string, day = "2026/10/03 11:28", extra: Partial<Record<(typeof paypayColumns)[number], string>> = {}) =>
  row({ 取引日: day, "出金金額（円）": amount, 取引内容: "支払い", 取引先: "合成カフェ", 取引方法: "PayPay残高", 支払い区分: "-", 利用者: "本人", 取引番号: n, ...extra });

describe("official PayPay CSV adapter (#180)", () => {
  it("reads quoted thousands, a byte order mark and CRLF, keeping each row's own text and date", () => {
    const text = csv(pay("P1", '"1,280"'), pay("P2", "450", "2026/10/04 09:05"));
    expect(isPaypayCsv(text)).toBe(true);
    const file = paypayFile(text, "Transactions_20261001-20261031.csv", maximumFileRows);
    expect(file.rows.map(r => r.candidate)).toEqual([
      { kind: "payment", amount: 1280, paid_on: "2026-10-03", transaction_id: null, account_id: null, counterparty: "合成カフェ", description: "支払い", method: "PayPay残高" },
      { kind: "payment", amount: 450, paid_on: "2026-10-04", transaction_id: null, account_id: null, counterparty: "合成カフェ", description: "支払い", method: "PayPay残高" },
    ]);
    for (const r of file.rows) expect(ingestionCandidate.parse(r.candidate)).toEqual(r.candidate);
    expect(file.rows[0]).toMatchObject({ external_id: '["P1","出金"]', revision: null, observed_on: "2026-10-03", raw: `${head}\n${pay("P1", '"1,280"')}` });
    expect(file).toMatchObject({ observed: { from: "2026-10-03", to: "2026-10-04" }, named: { from: "2026-10-01", to: "2026-10-31" }, counts: { payment: 2, refund: 0, waiting: 0 }, methods: ["PayPay残高"] });
  });

  it("makes a refund only of 返金 with one incoming amount, and keeps every other row waiting with no candidate", () => {
    const rows = [
      row({ 取引日: "2026/10/05 10:00", "入金金額（円）": "300", 取引内容: "返金", 取引先: "合成雑貨店", 取引方法: "PayPay残高", 取引番号: "R1" }),
      row({ 取引日: "2026/10/05 11:00", "入金金額（円）": '"5,000"', 取引内容: "チャージ", 取引先: "合成銀行", 取引方法: "銀行口座", 取引番号: "C1" }),
      row({ 取引日: "2026/10/06 12:00", "出金金額（円）": "700", 取引内容: "合成の未知の取引", 取引先: "合成店", 取引方法: "PayPay残高", 取引番号: "U1" }),
      pay("F1", '"1,500"', "2026/10/07 13:00", { 海外出金金額: "10", 通貨: "USD", "変換レート（円）": "150.00", 利用国: "US", 取引先: "お店", 取引方法: "PayPayカード" }),
      row({ 取引日: "2026/10/08 14:00", "出金金額（円）": "100", "入金金額（円）": "100", 取引内容: "支払い", 取引番号: "B1" }),
      row({ 取引日: "2026/10/08 15:00", 取引内容: "支払い", 取引番号: "N1" }),
      pay("S1", "450", "2026/10/09 16:00", { 取引先: "お店", 取引方法: "PayPayカード" }),
    ];
    const file = paypayFile(csv(...rows), "paypay.csv", maximumFileRows);
    expect(file.rows.map(r => r.candidate?.kind ?? null)).toEqual(["refund", null, null, null, null, null, "payment"]);
    expect(file.rows[0].candidate).toEqual({ kind: "refund", amount: 300, refunded_on: "2026-10-05", transaction_id: null, account_id: null, counterparty: "合成雑貨店", description: "返金", method: "PayPay残高" });
    expect(file.rows.slice(1, 6).map(r => r.note)).toEqual([
      "取引内容「チャージ」は支払い・返金として扱わず、確認待ちにします。",
      "取引内容「合成の未知の取引」は支払い・返金として扱わず、確認待ちにします。",
      "海外での利用は、円の記録に変えずに確認待ちにします。",
      "出金と入金の両方があるため、確認待ちにします。",
      "金額がないため、確認待ちにします。",
    ]);
    // お店 is kept as the log wrote it; the waiting rows still carry their date and identity, but no 取引方法 to map.
    expect(file.rows[6].candidate).toMatchObject({ counterparty: "お店", method: "PayPayカード" });
    expect(file.rows[1]).toMatchObject({ external_id: '["C1","入金"]', observed_on: "2026-10-05", method: null });
    expect(file).toMatchObject({ named: null, counts: { payment: 1, refund: 1, waiting: 5 }, methods: ["PayPay残高", "PayPayカード"] });
  });

  it("tells apart rows that share a 取引番号 by direction, as a payment and the points it earned do in a real export", () => {
    const points = row({ 取引日: "2026/10/03 11:28:05", "入金金額（円）": "5", 取引内容: "ポイント、残高の獲得", 取引先: "合成ポイント", 取引方法: "PayPayポイント", 取引番号: "N1" });
    const file = paypayFile(csv(pay("N1", "500", "2026/10/03 11:28:05"), points), "p.csv", maximumFileRows);
    // Seconds in 取引日 are read; the date alone is kept.
    expect(file.rows.map(r => [r.external_id, r.candidate?.kind ?? null, r.observed_on, r.points])).toEqual([
      ['["N1","出金"]', "payment", "2026-10-03", false],
      ['["N1","入金"]', null, "2026-10-03", true],
    ]);
    // Granted points are counted apart from the rows that wait, so the panel can leave them out.
    expect(file.counts).toEqual({ payment: 1, refund: 0, waiting: 0, points: 1 });
    expect(file.rows[1].note).toBe("ポイントの獲得です。口座の記録には入りません。");
    // Only the exact label with one incoming amount: an outgoing row of that label, or a charge, still waits.
    const odd = paypayFile(csv(row({ 取引日: "2026/10/04 10:00", "出金金額（円）": "5", 取引内容: "ポイント、残高の獲得", 取引番号: "O1" }), row({ 取引日: "2026/10/04 11:00", "入金金額（円）": "100", 取引内容: "チャージ", 取引番号: "O2" })), "p.csv", maximumFileRows);
    expect(odd.rows.map(r => r.points)).toEqual([false, false]);
    expect(odd.counts).toMatchObject({ waiting: 2, points: 0 });
    // A re-export that changes 取引方法 or 取引内容 keeps the identity, so the row is compared as a changed version.
    expect(paypayFile(csv(pay("N1", "500", "2026/10/03 11:28:05", { 取引方法: "PayPayカード" })), "p.csv", maximumFileRows).rows[0].external_id).toBe('["N1","出金"]');
    // Two rows of one number and direction cannot be told apart: the whole file is refused.
    expect(() => paypayFile(csv(pay("N1", "500"), points, pay("N1", "300", "2026/10/03 11:28", { 取引方法: "PayPayポイント" })), "p.csv", maximumFileRows)).toThrow("4行目は2行目と取引番号・入出金の向きが同じです。見分けられないため、このファイルは取り込みません。");
    // A 取引番号 whose identity would pass the receive limit is refused before any row; a row with none is known by its text.
    expect(() => paypayFile(csv(pay("A", "1"), pay("9".repeat(495), "2")), "p.csv", maximumFileRows)).toThrow("3行目の取引番号が長すぎます。");
    expect(paypayFile(csv(pay("", "100")), "p.csv", maximumFileRows).rows[0].external_id).toBeNull();
  });

  it("keeps a quoted field with a comma, a quote or a line break as one cell of one row", () => {
    const tricky = pay("Q1", "500", "2026/10/10 10:00", { 取引先: '"合成, ""店"" 本店\n2階"' });
    const file = paypayFile(csv(tricky, pay("Q2", "600")), "p.csv", maximumFileRows);
    expect(file.rows).toHaveLength(2);
    expect(file.rows[0].candidate).toMatchObject({ counterparty: '合成, "店" 本店\n2階' });
    expect(file.rows[0].raw).toBe(`${head}\n${tricky}`);
  });

  it("refuses the whole file on any row it cannot read, never importing part of it", () => {
    const bad = [
      [pay("X", '"1,28"'), "2行目の出金金額を読み取れません。"],
      [pay("X", "-5"), "2行目の出金金額を読み取れません。"],
      [pay("X", "100", "2026/02/30 10:00"), "2行目の取引日を読み取れません（YYYY/MM/DD HH:mm）。"],
      [pay("X", "100", "2026-10-01 10:00"), "2行目の取引日を読み取れません（YYYY/MM/DD HH:mm）。"],
      [`${pay("X", "100")},extra`, "2行目の列の数が13ではありません。"],
      [pay("X", "100", "2026/10/01 10:00", { 取引先: '"open' }), "CSVの引用符が閉じていません。"],
      [pay("X", "100", "2026/10/01 10:00", { 取引先: 'a"b' }), "CSVの引用符の位置を確認してください。"],
    ] as const;
    for (const [line, message] of bad) expect(() => paypayFile(csv(pay("OK", "100"), line), "p.csv", maximumFileRows)).toThrow(message.replace("2行目", "3行目"));
    expect(() => paypayFile(`${head}\r\n`, "p.csv", maximumFileRows)).toThrow("取り込む取引がありません。");
    expect(() => paypayFile(csv(pay("A", "1"), pay("B", "2")), "p.csv", 1)).toThrow("一度に取り込めるのは1件までです（2件）。期間を分けて書き出してください。");
    expect(() => paypayFile(csv(pay("A", "1")).replace("取引番号", "番号"), "p.csv", maximumFileRows)).toThrow("PayPayの取引履歴CSVの見出しと一致しません。");
  });

  it("recognizes a quoted header and refuses a NUL anywhere before any row is received", () => {
    const quoted = `${paypayColumns.map(c => `"${c}"`).join(",")}\r\n${pay("Q", "100")}\r\n`;
    expect(isPaypayCsv(quoted)).toBe(true);
    expect(readImportFile(quoted, "p.csv").paypay?.counts.payment).toBe(1);
    // A NUL in a column the adapter does not read (利用者) would otherwise be refused only when its row is received.
    expect(() => paypayFile(csv(pay("A", "100"), pay("B", "200", "2026/10/03 11:28", { 利用者: `本${String.fromCharCode(0)}人` })), "p.csv", maximumFileRows)).toThrow("ファイルに読み取れない文字（NUL）があります。");
    expect(isPaypayCsv(`"取引日,${head}`)).toBe(false);
  });

  it("is chosen by its header in place of the LP2 payment CSV, and the LP2 format is read as before", () => {
    const official = csv(pay("P1", "600"));
    expect(readImportFile(official, "paypay.csv").paypay?.counts).toEqual({ payment: 1, refund: 0, waiting: 0, points: 0 });
    expect(fileCandidates(official, "paypay.csv")).toHaveLength(1);
    const lp2 = "external_id,revision,amount,paid_on\npay-1,1,600,2026-10-03\n";
    expect(readImportFile(lp2, "payments.csv")).toMatchObject({ paypay: null, rows: [{ external_id: "pay-1", candidate: { kind: "payment", amount: 600 } }] });
    expect(() => readImportFile("x".repeat(200001), "p.csv")).toThrow("ファイルは200KB以内にしてください。");
  });
});
