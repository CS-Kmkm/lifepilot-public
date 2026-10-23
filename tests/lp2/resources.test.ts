import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Lp2ResourceService } from "../../src/lp2/resources";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Domain, Lp2Store } from "../../src/lp2/types";
import { createSession } from "../../src/platform/auth/session";

const routeContext = vi.hoisted(() => ({ cookie: undefined as string | undefined, store: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => routeContext.cookie ? { value: routeContext.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => ({ store: routeContext.store }) }));
import { GET } from "../../src/app/api/lp2/resources/route";

const query = { from: "2026-10-01", to: "2026-10-31", tz: "Asia/Tokyo" };
const line = (name: string, amount: number, domains: Domain[], quantity: number | null = 1) => ({ name, amount, domains, quantity, unit: "個", product_kind: "material" as const });
const input = () => ({ operation_key: randomUUID(), title: "食材と日用品", purchased_on: "2026-10-15", lines: [line("食材", 800, ["food"]), line("洗剤", 200, ["household"])] });

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, writes: Lp2Service, reads: Lp2ResourceService;
    beforeAll(async () => { store = factory(); await store.initialize(); writes = new Lp2Service(store); reads = new Lp2ResourceService(store); }, 60000);
    afterAll(async () => { await store?.close(); });
    it("projects one mixed purchase into money and stock once, including replay and owner isolation", async () => {
      const owner = randomUUID(), payload = input();
      const first = await writes.createPurchase(owner, payload);
      expect(await writes.createPurchase(owner, payload)).toEqual(first);
      const view = await reads.overview(owner, query);
      expect(view.purchases.total).toBe(1); expect(view.purchases.items[0]).toMatchObject({ id: first.purchase_id, net_amount: 1000, line_count: 2 });
      expect(view.money.dated.totals).toMatchObject({ total: 1000, all_domains_total: 1000, unknown_account_amount: 1000, named: { total: 1000, by_domain: { food: 800, household: 200 } } });
      expect(view.inventory.total).toBe(2);
      // Without an observation the receipt is recorded change only: the current amount stays unknown, never 1.
      expect(view.inventory.items.every(item => item.stock.recorded.known_delta === "1" && item.stock.current.status === "not_observed" && item.stock.current.quantity === null && item.sources.items[0].purchase_id === first.purchase_id)).toBe(true);
      expect(view.scope.inventory).toBe("observation_and_recorded_change");
      const emptyOwner = randomUUID(), empty = await reads.overview(emptyOwner, query);
      expect(empty.purchases.total).toBe(0); expect(empty.inventory.total).toBe(0); expect(empty.money.dated.totals.total).toBe(0);
      expect((await store.query(emptyOwner, "SELECT owner_id FROM lp2.owner_scopes WHERE owner_id=$1", [emptyOwner])).rows).toHaveLength(0);
      expect(JSON.stringify(view)).not.toContain("owner_id");
    });
    it("replaces old lines on correction and removes money and receipts on cancellation while tracked Products stay listed", async () => {
      const owner = randomUUID(), payload = input(), created = await writes.createPurchase(owner, payload);
      const corrected = await writes.correctPurchase(owner, { ...payload, operation_key: randomUUID(), purchase_id: created.purchase_id, expected_revisions: created.refs, lines: [line("別の食材", 500, ["food"], 0.1)] });
      const view = await reads.overview(owner, query);
      expect(view.purchases.items[0]).toMatchObject({ line_count: 1, net_amount: 500, revision: 2 });
      // Tracking is never silently disabled: the replaced Products keep their state with no active change.
      expect(view.money.dated.totals.total).toBe(500); expect(view.inventory.total).toBe(3);
      const replacement = view.inventory.items.find(item => item.name === "別の食材")!;
      expect(replacement.stock.recorded).toEqual({ count: 1, known_delta: "0.1", unknown_quantity_count: 0 });
      expect(view.inventory.items.filter(item => item.name !== "別の食材").every(item => item.stock.recorded.count === 0 && item.stock.recorded.known_delta === "0" && item.sources.total === 0)).toBe(true);
      // The Food filter selects only Products with an active Food fact: cancelled lines alone add no eligibility.
      expect((await reads.overview(owner, { ...query, domains: ["food"] })).inventory.items.map(item => item.name)).toEqual(["別の食材"]);
      await writes.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: created.purchase_id, expected_revisions: corrected.refs });
      const cancelled = await reads.overview(owner, query);
      expect(cancelled.purchases.total).toBe(0); expect(cancelled.money.dated.totals.total).toBe(0); expect(cancelled.inventory.total).toBe(3);
      expect(cancelled.inventory.items.every(item => item.stock.recorded.count === 0 && item.stock.current.status === "not_observed")).toBe(true);
      expect((await reads.overview(owner, { ...query, domains: ["food"] })).inventory.total).toBe(0);
    });
    it("separates unknown dates and quantities from dated zero, with inventory independent of period", async () => {
      const owner = randomUUID();
      await writes.createPurchase(owner, { ...input(), purchased_on: null, lines: [line("数量不明", 250, [], null)] });
      await writes.createPurchase(owner, { ...input(), purchased_on: "2026-09-30", lines: [line("前月購入", 300, ["household"])] });
      const view = await reads.overview(owner, query);
      expect(view.purchases.total).toBe(0); expect(view.money.dated.totals.total).toBe(0);
      expect(view.undated_purchases.total).toBe(1); expect(view.money.undated.totals.total).toBe(250);
      expect(view.inventory.total).toBe(2); expect(view.inventory.items.find(item => item.name === "数量不明")!.stock).toMatchObject({ recorded: { count: 1, known_delta: "0", unknown_quantity_count: 1 }, current: { status: "not_observed", quantity: null } });
      expect(view.money.undated.totals.unresolved).toEqual({ total: 250, unclassified_assigned: 250, amount_unallocated: 0 });
    });
    it("counts matching multi-domain allocation once while keeping unclassified and unallocated separate", async () => {
      const owner = randomUUID(), created = await writes.createPurchase(owner, { ...input(), lines: [line("両領域", 300, ["food", "household"]), line("未分類", 100, []), line("仕事", 200, ["work"]), line("食事", 400, ["food"])] });
      await writes.refund(owner, { operation_key: randomUUID(), transaction_id: created.transaction_id, amount: 50, expected_revisions: created.refs });
      const view = await reads.overview(owner, { ...query, domains: ["food", "household"] });
      expect(view.money.dated.totals).toEqual({ all_domains_total: 950, total: 700, named: { total: 700, single_domain: 400, multi_domain_unallocated: 300, by_domain: { food: 400 } }, unresolved: { total: 50, unclassified_assigned: 100, amount_unallocated: -50 }, unknown_account_amount: 700 });
      expect(view.money.dated.transactions.items.find(item => item.kind === "refund")).toMatchObject({ amount: 50, selected_amount: 0, unresolved_amount: -50 });
      expect(view.purchases.items[0].net_amount).toBe(950);
      const unrelated = await reads.overview(owner, { ...query, domains: ["learning"] });
      expect(unrelated.purchases.total).toBe(0); expect(unrelated.inventory.total).toBe(0); expect(unrelated.money.dated.totals.total).toBe(0); expect(unrelated.money.dated.totals.unresolved.total).toBe(50);
    });
    it("shows a mixed purchase header as the union of its active lines' confirmed Domains only", async () => {
      const owner = randomUUID(), base = input();
      const created = await writes.createPurchase(owner, { ...base, lines: [line("食材", 800, ["food"]), line("衣類", 300, ["wardrobe"]), line("未分類", 100, [])] });
      expect((await reads.overview(owner, query)).purchases.items[0].domains).toEqual(["food", "wardrobe"]);
      // Correction cancels the wardrobe line; a candidate-only Domain on an active line must not reach the header either.
      await writes.correctPurchase(owner, { ...base, operation_key: randomUUID(), purchase_id: created.purchase_id, expected_revisions: created.refs, lines: [line("食材", 800, ["food"]), line("未分類", 100, [])] });
      const unclassified = (await writes.getPurchase(owner, created.purchase_id)).lines.find(l => l.status === "active" && l.name === "未分類")!;
      await store.transact(owner, tx => tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,'learning','rule_candidate',false)", [owner, unclassified.id]));
      expect((await reads.overview(owner, query)).purchases.items[0].domains).toEqual(["food"]);
    });
    it("uses all matches for exact totals while independently bounding lists and deduplicating product sources", async () => {
      const owner = randomUUID(), base = input();
      const first = await writes.createPurchase(owner, { ...base, lines: [line("共通品", 100, ["food"], 0.1)] });
      const product = (await writes.getPurchase(owner, first.purchase_id)).lines[0].product_id;
      for (let index = 0; index < 3; index++) await writes.createPurchase(owner, { ...input(), lines: [{ ...line("共通品", 100, ["food"], 0.1), product_id: product }] });
      const view = await reads.overview(owner, { ...query, limit: 2 });
      expect(view.purchases).toMatchObject({ total: 4, has_more: true }); expect(view.purchases.items).toHaveLength(2);
      expect(view.money.dated.totals.total).toBe(400); expect(view.money.dated.transactions).toMatchObject({ total: 4, has_more: true }); expect(view.money.dated.transactions.items).toHaveLength(2);
      expect(view.inventory.items[0].stock.recorded.known_delta).toBe("0.4"); expect(view.inventory.items[0].sources).toMatchObject({ total: 4, has_more: true }); expect(view.inventory.items[0].sources.items).toHaveLength(2);
      await writes.createPurchase(owner, { ...input(), lines: [line("共通品", 10, ["food"])] });
      expect((await reads.overview(owner, query)).inventory.total).toBe(2);
    });
    it("rejects aggregate money overflow instead of rounding", async () => {
      const owner = randomUUID();
      await writes.createPurchase(owner, { ...input(), lines: [line("最大", Number.MAX_SAFE_INTEGER, ["food"], null)] });
      const exact = await reads.overview(owner, query);
      expect(exact.money.dated.totals.total).toBe(Number.MAX_SAFE_INTEGER);
      expect(exact.purchases.items[0].net_amount).toBe(Number.MAX_SAFE_INTEGER);
      await writes.createPurchase(owner, { ...input(), lines: [line("追加", 1, ["food"], null)] });
      await expect(reads.overview(owner, query)).rejects.toMatchObject({ code: "summary_overflow", status: 422 });
    });
    it("validates the inclusive API period, domains and bounds before reading", async () => {
      for (const invalid of [{ ...query, from: "2026-02-30" }, { ...query, to: "2026-09-30" }, { ...query, to: "2027-10-02" }, { ...query, tz: "Not/AZone" }, { ...query, domains: [] }, { ...query, limit: 101 }, { ...query, limit: 0 }, { ...query, owner: "forged" }]) await expect(reads.overview(randomUUID(), invalid)).rejects.toMatchObject({ status: 422 });
    });
  });
}
suite("LP2 embedded resources", () => new EmbeddedLp2Store());
if (process.env.LIFEPILOT_LP2_TEST_DATABASE_URL) suite("LP2 PostgreSQL resources", () => new PgLp2Store(new Pool({ connectionString: process.env.LIFEPILOT_LP2_TEST_DATABASE_URL, options: "-c timezone=Asia/Tokyo" })));

describe("LP2 resources HTTP boundary", () => {
  let store: EmbeddedLp2Store;
  const config = { password: "synthetic-resource", secret: "synthetic-resource-session-".repeat(3), localDevelopment: true };
  const request = (params = "from=2026-10-01&to=2026-10-31&tz=UTC") => new Request(`http://localhost:3000/api/lp2/resources?${params}`);
  beforeAll(async () => { store = new EmbeddedLp2Store(); await store.initialize(); routeContext.store = store; vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret); });
  afterAll(async () => { vi.unstubAllEnvs(); await store?.close(); });
  it("requires auth then refuses unknown, duplicate, missing and malformed conditions", async () => {
    routeContext.cookie = undefined; expect((await GET(request())).status).toBe(401);
    routeContext.cookie = createSession(config);
    for (const extra of ["&owner=forged", "&from=2026-10-02", "&domains=", "&limit=1e2", "&limit=101", "&limit=-1", "&tz=UTC"]) expect((await GET(request(`from=2026-10-01&to=2026-10-31&tz=UTC${extra}`))).status).toBe(422);
    expect((await GET(request("from=2026-10-01&to=2026-10-31"))).status).toBe(422);
    const response = await GET(request()); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toContain("no-store");
    expect((await response.json()).inventory.total).toBe(0);
  });
});
