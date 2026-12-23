import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DiaryExtraction } from "../../src/contracts/lp2-diary-extraction";
import { ingestionReviewRank, type IngestionCandidate, type IngestionItem, type IngestionPage } from "../../src/contracts/lp2-ingestion";
import type { DiaryExtractionModel } from "../../src/lp2/diary-extraction";
import { Lp2DiaryIngestionService } from "../../src/lp2/diary-ingestion";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { EmbeddedLp2Store } from "../../src/lp2/store";

// #231 B09: the review queue's priority comes from stored structure (versions, effects, chosen expense and account, diary
// provenance), never from reason text; order "review" pages it most urgent first across the whole queue; a batch takes only
// clear candidates.
type Event = DiaryExtraction["output"]["events"][number];
const purchase = (title: string, amount: number, day = "2187-05-01"): IngestionCandidate =>
  ({ kind: "purchase", content: { title, purchased_on: day, lines: [{ name: title, unit: "個", product_kind: "material", quantity: 1, amount, domains: [], stock_effect: "none" }] } });

describe("review flags, review order and clear-only batches (#231 B09)", () => {
  const store = new EmbeddedLp2Store(), ingestion = new Lp2IngestionService(store);
  beforeAll(() => store.initialize(), 120_000);
  afterAll(() => store.close());
  const connection = async (owner: string) => (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "合成", method: "synthetic", authorized: true, auto_apply: false, external_send: false })).id;
  const receive = async (owner: string, c: string, raw: string, candidate: IngestionCandidate | null, external: string | null = null, revision: string | null = null) =>
    (await ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: external, source_revision: revision, raw_text: raw, observed_on: "2187-05-01", candidate })).id;
  const get = (owner: string, id: string) => ingestion.get(owner, id);
  const list = (owner: string, query: Record<string, unknown>) => ingestion.list(owner, { kind: "items", state: "needs_review", order: "review", ...query }) as Promise<IngestionPage<IngestionItem>>;

  it("reads conflict, ambiguity and missing values from structure, and keeps them after a retry", async () => {
    const owner = key(), c = await connection(owner);
    const clear = await receive(owner, c, "明確な購入", purchase("明確", 501));
    const v1 = await receive(owner, c, "版1", purchase("旧", 502), "ext-1", "1");
    const v2 = await receive(owner, c, "版2", purchase("新", 503), "ext-1", "2");
    const manual = await receive(owner, c, "候補のない原文", null);
    const payment = await receive(owner, c, "支払 504円", { kind: "payment", amount: 504, paid_on: null, transaction_id: null, account_id: null });
    const dupA = await receive(owner, c, "同じ原文", purchase("同じ", 505)), dupB = await receive(owner, c, "同じ原文", purchase("同じ", 505));
    // The first version of a corrected item: the server preview refuses it, so it is a conflict, whatever its reason says.
    expect((await get(owner, v1)).reason).toBe("反映前に内容を確認してください。");
    expect((await get(owner, v1)).review).toEqual({ priority: "conflict", flags: ["superseded_version", "changed_version"] });
    expect((await ingestion.preview(owner, { source_item_id: v1 })).conflict).toBe(true);
    expect((await get(owner, v2)).review).toEqual({ priority: "ambiguous", flags: ["changed_version"] });
    expect((await get(owner, payment)).review).toEqual({ priority: "conflict", flags: ["missing_match"] });
    expect((await get(owner, manual)).review).toEqual({ priority: "needs_review", flags: ["no_candidate"] });
    for (const id of [dupA, dupB]) expect((await get(owner, id)).review).toEqual({ priority: "ambiguous", flags: ["duplicate_content"] });
    expect((await get(owner, clear)).review).toEqual({ priority: "clear", flags: [] });

    // A retry rewrites the reason text; the version flags stay, since they come from the stored versions.
    const before = await get(owner, v2);
    await ingestion.retry(owner, { operation_key: key(), source_item_id: v2, expected_revisions: [before.ref] });
    const after = await get(owner, v2);
    expect(after.reason).toBe("再処理の内容を確認してください");
    expect(after.review).toEqual({ priority: "ambiguous", flags: ["changed_version"] });

    // Applying the latest version makes the other one settled (rejected) and leaves no flags that matter.
    const preview = await ingestion.preview(owner, { source_item_id: v2 });
    await ingestion.apply(owner, { operation_key: key(), source_item_id: v2, expected_revisions: preview.refs, preview_digest: preview.digest, acknowledge_versions: true });
    expect((await get(owner, v2)).review.priority).toBe("settled");
    expect((await get(owner, v1)).review.priority).toBe("settled");
    // A new version after facts exist is a conflict with the applied one.
    const v3 = await receive(owner, c, "版3", purchase("新しい版", 506), "ext-1", "3");
    expect((await get(owner, v3)).review).toEqual({ priority: "conflict", flags: ["prior_version_facts", "changed_version"] });
  });

  it("pages the queue most urgent first across pages, without repeating or skipping, and keeps the history newest first", async () => {
    const owner = key(), c = await connection(owner);
    const expected: Record<string, keyof typeof ingestionReviewRank> = {};
    // Oldest first: the urgent items are received before the clear ones, so newest-first paging would show them last.
    expected[await receive(owner, c, "支払", { kind: "refund", amount: 700, refunded_on: null, transaction_id: null, account_id: null })] = "conflict";
    expected[await receive(owner, c, "版1", purchase("旧", 701), "ext-2", "1")] = "conflict";
    expected[await receive(owner, c, "版2", purchase("新", 702), "ext-2", "2")] = "ambiguous";
    expected[await receive(owner, c, "手入力", null)] = "needs_review";
    for (let i = 0; i < 5; i++) expected[await receive(owner, c, `明確 ${i}`, purchase(`明確 ${i}`, 710 + i))] = "clear";
    const seen: IngestionItem[] = [];
    let cursor: string | undefined;
    do {
      const page = await list(owner, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.total_count).toBe(9);
      seen.push(...page.items);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(seen.map(i => i.id).sort()).toEqual(Object.keys(expected).sort());
    const ranks = seen.map(i => ingestionReviewRank[i.review.priority]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    for (const item of seen) expect(item.review.priority, item.raw_text).toBe(expected[item.id]);
    // The first page holds the conflicts; the clear items, received last, come after everything to decide by hand.
    expect((await list(owner, { limit: 2 })).items.map(i => i.review.priority)).toEqual(["conflict", "conflict"]);
    const clearOrder = seen.filter(i => i.review.priority === "clear").map(i => i.raw_text);
    expect(clearOrder).toEqual(["明確 4", "明確 3", "明確 2", "明確 1", "明確 0"]);
    // The default order is still newest first, and a cursor of one order is refused by the other.
    const history = await ingestion.list(owner, { kind: "items", state: "needs_review", limit: 2 }) as IngestionPage<IngestionItem>;
    expect(history.items.map(i => i.raw_text)).toEqual(["明確 4", "明確 3"]);
    await expect(list(owner, { limit: 2, cursor: history.next_cursor! })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("flags diary values to check and refuses them in a batch, while a clear diary candidate is batched", async () => {
    const owner = key(), diary = new Lp2DiaryIngestionService(store, ingestion);
    const text = "2187-05-01\n牛乳を2本買って税抜290円だった。パンを1個買って150円だった。";
    const at = (quote: string) => { const index = text.indexOf(quote); return { start: Array.from(text.slice(0, index)).length, end: Array.from(text.slice(0, index)).length + Array.from(quote).length, quote }; };
    const date = { name: "local_date", certainty: "explicit" as const, value: "2187-05-01", evidence: [at("2187-05-01")] };
    const attr = (name: string, value: string | number, quote: string) => ({ name, certainty: "explicit" as const, value, evidence: [at(quote)] });
    const event = (id: string, quote: string, attributes: Event["attributes"]): Event => ({ id, classification: { type: "purchase" } as Event["classification"], factuality: "occurred", actor: "author", qualifiers: [], evidence: [at(quote)], attributes, relations: [] });
    const model: DiaryExtractionModel = { model: "fixture", model_version: "1", async complete() {
      return { raw: JSON.stringify({ events: [
        event("milk", "牛乳を2本買って税抜290円だった", [attr("item", "牛乳", "牛乳"), attr("quantity", 2, "2本"), attr("unit", "本", "2本"), attr("amount", 290, "税抜290円"), date]),
        event("bread", "パンを1個買って150円だった", [attr("item", "パン", "パン"), attr("quantity", 1, "1個"), attr("unit", "個", "1個"), attr("amount", 150, "150円"), date]),
      ] }) };
    } };
    await diary.savePermission(owner, { operation_key: key(), expected_revisions: [], enabled: true, allow_external_ai: false, destination: "local_only", expires_at: null });
    const source = await diary.saveSource(owner, { operation_key: key(), expected_revisions: [], raw_text: text, observed_at: "2187-05-01T21:00:00+09:00", timezone: "Asia/Tokyo" });
    const job = await diary.enqueueExtraction(owner, { operation_key: key(), expected_revisions: [(await diary.getSource(owner, source.source_id)).ref], source_id: source.source_id, destination: "local_only" });
    await diary.runExtractionJob(owner, job.id, model);
    const provenance = await diary.listProvenanceForSource(owner, source.source_id);
    const milk = provenance.find(p => p.warnings.some(w => w.code === "tax_excluded_amount"))!, bread = provenance.find(p => p !== milk)!;
    expect(milk).toBeDefined();
    expect((await get(owner, milk.source_item_id)).review).toEqual({ priority: "needs_review", flags: ["diary_confirmation"] });
    expect((await get(owner, bread.source_item_id)).review).toEqual({ priority: "clear", flags: [] });
    // The preview itself has no conflict: only the review flags keep the tax-excluded amount out of a batch.
    const [milkPreview, breadPreview] = await Promise.all([milk, bread].map(p => ingestion.preview(owner, { source_item_id: p.source_item_id })));
    expect([milkPreview.conflict, milkPreview.similar.length, milkPreview.version_selection_required]).toEqual([false, 0, false]);
    await expect(ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: [milkPreview, breadPreview].map(p => ({ source_item_id: p.item.id, preview_digest: p.digest })) }))
      .rejects.toMatchObject({ code: "source_batch_review" });
    expect((await get(owner, bread.source_item_id)).state).toBe("needs_review");
    await ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: [{ source_item_id: breadPreview.item.id, preview_digest: breadPreview.digest }] });
    expect((await get(owner, bread.source_item_id)).state).toBe("applied");
    // The flagged one is still applied on its own, after the person checked it.
    await ingestion.apply(owner, { operation_key: key(), source_item_id: milk.source_item_id, expected_revisions: milkPreview.refs, preview_digest: milkPreview.digest });
    expect((await get(owner, milk.source_item_id)).review.priority).toBe("settled");
  });
});
