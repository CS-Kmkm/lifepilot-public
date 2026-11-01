import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2Service } from "../../src/lp2/service";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import type { IngestionCandidate } from "../../src/contracts/lp2-ingestion";
import { paypayColumns, paypayFile } from "../../src/features/lp2/ingestion/paypay";

/** #180: payments and refunds from a payment log, with the log's counterparty, description and method on the posting. */
describe("payment log candidates: refunds and the log's own words", () => {
  const store = new EmbeddedLp2Store(), ingestion = new Lp2IngestionService(store), finance = new Lp2FinanceService(store), purchases = new Lp2Service(store);
  beforeAll(() => store.initialize(), 120000); afterAll(() => store.close());
  const setup = async (amount = 1000, day = "2026-10-20") => {
    const owner = key();
    const c = (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "PayPay", method: "file", authorized: true, auto_apply: false, external_send: false })).id;
    const account = (await finance.saveAccount(owner, { operation_key: key(), expected_revisions: [], name: "PayPay残高", initial_amount: null, initial_on: null })).id;
    const bought = await purchases.createPurchase(owner, { operation_key: key(), title: "合成雑貨", purchased_on: day, lines: [{ name: "合成雑貨", unit: "個", product_kind: "material", quantity: 1, amount, domains: [], stock_effect: "none" }] });
    return { owner, c, account, expense: bought.transaction_id, purchase: bought.purchase_id };
  };
  const receive = (owner: string, c: string, candidate: IngestionCandidate, external: string = key()) =>
    ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: external, source_revision: null, raw_text: `row ${external}`, observed_on: "2026-10-21", candidate });
  const apply = async (owner: string, id: string, candidate?: IngestionCandidate) => {
    const p = await ingestion.preview(owner, { source_item_id: id, ...(candidate ? { candidate } : {}) });
    expect(p.conflict).toBe(false);
    return ingestion.apply(owner, { operation_key: key(), source_item_id: id, ...(candidate ? { candidate } : {}), expected_revisions: p.refs, preview_digest: p.digest });
  };
  const details = { counterparty: "合成カフェ", description: "支払い", method: "PayPay残高" };

  it("stores the counterparty, description and method on the posting, and leaves them unknown when the log has none", async () => {
    const { owner, c, account, expense } = await setup(450);
    const withDetails = await receive(owner, c, { kind: "payment", amount: 450, paid_on: "2026-10-20", transaction_id: expense, account_id: account, ...details });
    const preview = await ingestion.preview(owner, { source_item_id: withDetails.id });
    expect(preview.effects.join(" ")).toContain("取引先 合成カフェ・取引内容 支払い・取引方法 PayPay残高");
    await apply(owner, withDetails.id);
    const plain = await setup(300);
    const without = await receive(plain.owner, plain.c, { kind: "payment", amount: 300, paid_on: "2026-10-20", transaction_id: plain.expense, account_id: plain.account });
    await apply(plain.owner, without.id);
    expect((await exportLp2(store, owner)).tables.account_postings).toMatchObject([{ direction: "out", amount: 450, ...details }]);
    expect((await exportLp2(store, plain.owner)).tables.account_postings).toMatchObject([{ direction: "out", amount: 300, counterparty: null, description: null, method: null }]);
    // The finance view returns them with the posting, and a restore keeps them.
    const view = await finance.query(owner, { kind: "transactions", id: expense });
    expect((view.items[0].postings as { counterparty: string }[])[0]).toMatchObject(details);
    const bundle = await exportLp2(store, owner), target = key();
    await restoreLp2(store, target, bundle, owner);
    expect((await exportLp2(store, target)).tables.account_postings).toMatchObject([details]);
  });

  it("a refund needs its purchase and account chosen, then records one refund of the expense and one incoming posting", async () => {
    const { owner, c, account, expense, purchase } = await setup(1000);
    const item = await receive(owner, c, { kind: "refund", amount: 300, refunded_on: "2026-10-22", transaction_id: null, account_id: null, ...details, description: "返金" });
    expect((await ingestion.preview(owner, { source_item_id: item.id })).conflict).toBe(true);
    const chosen: IngestionCandidate = { kind: "refund", amount: 300, refunded_on: "2026-10-22", transaction_id: expense, account_id: account, ...details, description: "返金" };
    const preview = await ingestion.preview(owner, { source_item_id: item.id, candidate: chosen });
    expect(preview.effects[0]).toContain("300円の返金");
    const result = await apply(owner, item.id, chosen);
    const after = await exportLp2(store, owner);
    const refund = after.tables.transactions.find(t => t.kind === "refund")!;
    expect(after.tables.transactions.filter(t => t.kind === "expense")).toHaveLength(1);
    expect(refund).toMatchObject({ amount: 300, refund_of: expense, purchase_id: purchase });
    expect(after.tables.account_postings).toMatchObject([{ transaction_id: refund.id, account_id: account, direction: "in", amount: 300, paid_on: "2026-10-22", counterparty: "合成カフェ", description: "返金" }]);
    expect(result.refs.map(r => r.type).sort()).toEqual(["account_posting", "source_item", "transaction"]);
    // Spending of the purchase's day is the expense less the refund; nothing about stock changed.
    expect(after.tables.stock_movements).toHaveLength(0);
    const facts = await purchases.getPurchase(owner, purchase);
    expect(facts.transactions.filter(t => t.status === "active").map(t => [t.kind, Number(t.amount)])).toEqual(expect.arrayContaining([["expense", 1000], ["refund", 300]]));
    // The same row again is a replay, not a second refund.
    expect(await receive(owner, c, chosen, (await ingestion.get(owner, item.id)).external_id!)).toMatchObject({ duplicate: true });
  });

  it("refuses a refund larger than what is still unrefunded, as a conflict before applying", async () => {
    const { owner, c, account, expense } = await setup(500);
    const item = await receive(owner, c, { kind: "refund", amount: 600, refunded_on: "2026-10-22", transaction_id: expense, account_id: account });
    expect((await ingestion.preview(owner, { source_item_id: item.id })).conflict).toBe(true);
  });

  it("cancelling an applied refund cancels the refund and its posting and keeps the raw text", async () => {
    const { owner, c, account, expense } = await setup(1000);
    const item = await receive(owner, c, { kind: "refund", amount: 400, refunded_on: "2026-10-22", transaction_id: expense, account_id: account });
    await apply(owner, item.id);
    const before = (await exportLp2(store, owner)).tables.records.find(r => r.id === expense)!.revision;
    const cancel = await ingestion.cancelPreview(owner, item.id);
    await ingestion.cancel(owner, { operation_key: key(), source_item_id: item.id, expected_revisions: cancel.refs, preview_digest: cancel.digest });
    const after = await exportLp2(store, owner);
    const refund = after.tables.transactions.find(t => t.kind === "refund")!;
    expect(after.tables.records.find(r => r.id === refund.id)?.status).toBe("cancelled");
    expect(after.tables.records.find(r => r.id === after.tables.account_postings[0].id)?.status).toBe("cancelled");
    expect(after.tables.records.find(r => r.id === expense)!.revision).toBeGreaterThan(before);
    expect((await ingestion.get(owner, item.id))).toMatchObject({ state: "rejected", raw_text: expect.stringContaining("row") });
    // The whole amount can be refunded again after the cancellation.
    const again = await receive(owner, c, { kind: "refund", amount: 1000, refunded_on: "2026-10-23", transaction_id: expense, account_id: account });
    await apply(owner, again.id);
  });

  it("proposes the one unposted purchase of the same amount and day for a payment, and nothing otherwise", async () => {
    const { owner, c, account, expense } = await setup(600, "2026-10-20");
    const payment = await receive(owner, c, { kind: "payment", amount: 600, paid_on: "2026-10-20", transaction_id: null, account_id: account });
    expect((await ingestion.matches(owner, payment.id)).items).toEqual([{ id: expense, title: "合成雑貨", amount: 600 }]);
    const otherDay = await receive(owner, c, { kind: "payment", amount: 600, paid_on: "2026-10-21", transaction_id: null, account_id: account });
    expect((await ingestion.matches(owner, otherDay.id)).items).toEqual([]);
    const refund = await receive(owner, c, { kind: "refund", amount: 600, refunded_on: "2026-10-20", transaction_id: null, account_id: account });
    expect((await ingestion.matches(owner, refund.id)).items).toEqual([]);
    await apply(owner, payment.id, { kind: "payment", amount: 600, paid_on: "2026-10-20", transaction_id: expense, account_id: account });
    // Once a posting is recorded it is no longer proposed; two equal purchases are both returned, so neither is preselected.
    const again = await receive(owner, c, { kind: "payment", amount: 600, paid_on: "2026-10-20", transaction_id: null, account_id: account });
    expect((await ingestion.matches(owner, again.id)).items).toEqual([]);
    const twin = await setup(700, "2026-10-20");
    await purchases.createPurchase(twin.owner, { operation_key: key(), title: "合成雑貨2", purchased_on: "2026-10-20", lines: [{ name: "合成雑貨2", unit: "個", product_kind: "material", quantity: 1, amount: 700, domains: [], stock_effect: "none" }] });
    const ambiguous = await receive(twin.owner, twin.c, { kind: "payment", amount: 700, paid_on: "2026-10-20", transaction_id: null, account_id: twin.account });
    expect((await ingestion.matches(twin.owner, ambiguous.id)).items).toHaveLength(2);
  });

  it("applies a payment whose points row shares its 取引番号, received from the same file (as in a real export)", async () => {
    const { owner, c, account, expense } = await setup(500, "2026-10-03");
    const cells = (row: Record<string, string>) => paypayColumns.map(k => row[k] ?? "-").join(",");
    const text = `${paypayColumns.join(",")}\r\n${cells({ 取引日: "2026/10/03 11:28:05", "出金金額（円）": "500", 取引内容: "支払い", 取引先: "合成店", 取引方法: "PayPay残高", 取引番号: "N1" })}\r\n${cells({ 取引日: "2026/10/03 11:28:05", "入金金額（円）": "5", 取引内容: "ポイント、残高の獲得", 取引先: "合成ポイント", 取引方法: "PayPayポイント", 取引番号: "N1" })}\r\n`;
    const ids: string[] = [];
    for (const row of paypayFile(text, "p.csv", 500).rows)
      ids.push((await ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: row.external_id, source_revision: row.revision, raw_text: row.raw, observed_on: row.observed_on, candidate: row.candidate })).id);
    const points = await ingestion.get(owner, ids[1]);
    expect(points).toMatchObject({ candidate: null, reason: "原文を保存しました。記録の内容を入力してください。" });
    const payment = await ingestion.get(owner, ids[0]);
    await apply(owner, payment.id, { ...(payment.candidate as Extract<IngestionCandidate, { kind: "payment" }>), transaction_id: expense, account_id: account });
    expect((await exportLp2(store, owner)).tables.account_postings).toMatchObject([{ amount: 500, direction: "out", description: "支払い" }]);
  });

  it("keeps the canonical form of a payment candidate without the new fields, so earlier candidates replay as before", async () => {
    const { owner, c, account, expense } = await setup(200);
    const external = key(), candidate: IngestionCandidate = { kind: "payment", amount: 200, paid_on: "2026-10-20", transaction_id: expense, account_id: account };
    const first = await receive(owner, c, candidate, external);
    expect((await exportLp2(store, owner)).tables.ingestion_interpretations.find(v => v.source_item_id === first.id)?.candidate).toEqual(candidate);
    expect(await receive(owner, c, candidate, external)).toMatchObject({ id: first.id, duplicate: true });
  });
});
