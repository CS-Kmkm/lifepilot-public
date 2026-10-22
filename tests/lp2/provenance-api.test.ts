import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2IngestionService } from "@/lp2/ingestion";
import { Lp2FinanceService } from "@/lp2/finance";
import { readRecordProvenance } from "@/lp2/provenance";
import { createSession } from "@/platform/auth/session";
import type { IngestionCandidate } from "@/contracts/lp2-ingestion";
const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { GET } from "@/app/api/lp2/provenance/route";
const store = new EmbeddedLp2Store(), ingestion = new Lp2IngestionService(store), finance = new Lp2FinanceService(store);
const owner = "lifepilot-owner", origin = "http://localhost:3000", config = { password: "synthetic-local", secret: "synthetic-provenance-".repeat(4), localDevelopment: true };
const raw = "Synthetic raw text must never appear in navigation metadata";
const purchase: IngestionCandidate = { kind: "purchase", content: { title: "出所試験", purchased_on: "2026-10-20", lines: [{ name: "米", unit: "袋", product_kind: "material", quantity: 1, amount: 500, domains: ["food"], stock_effect: "none" }] } };
const receive = (connection_id: string, candidate: IngestionCandidate, external_id = key(), source_revision = "1") => ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id, external_id, source_revision, raw_text: raw, observed_on: "2026-10-20", candidate });
const apply = async (id: string, candidate?: IngestionCandidate) => { const p = await ingestion.preview(owner, { source_item_id: id, ...(candidate ? { candidate } : {}) }); return ingestion.apply(owner, { operation_key: key(), source_item_id: id, ...(candidate ? { candidate } : {}), expected_revisions: p.refs, preview_digest: p.digest, acknowledge_similar: true }); };
let connection: string, source: string, purchaseId: string, transactionId: string, paymentSource: string;
beforeAll(async () => {
  await store.initialize();
  connection = (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "合成レシート", method: "synthetic", authorized: true, auto_apply: false, external_send: false })).id;
  source = (await receive(connection, purchase)).id;
  const applied = await apply(source);
  purchaseId = applied.refs.find(r => r.type === "purchase")!.id;
  transactionId = applied.refs.find(r => r.type === "transaction")!.id;
  const account = await finance.saveAccount(owner, { operation_key: key(), expected_revisions: [], name: "合成財布", initial_amount: null, initial_on: null });
  const payment: IngestionCandidate = { kind: "payment", amount: 200, paid_on: "2026-10-20", transaction_id: transactionId, account_id: account.id };
  paymentSource = (await receive(connection, payment)).id;
  await apply(paymentSource, payment);
}, 120000);
beforeEach(() => { vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret); context.cookie = createSession(config); context.runtime = { store }; });
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });
it("requires auth and a single UUID selector, rejects forged owners, and returns navigation metadata only", async () => {
  context.cookie = undefined;
  expect((await GET(new Request(`${origin}/api/lp2/provenance?id=${purchaseId}`))).status).toBe(401);
  context.cookie = createSession(config);
  for (const query of ["", "id=bad", `id=${purchaseId}&id=${purchaseId}`, `id=${purchaseId}&owner_id=foreign`, `id=${purchaseId}&raw=true`]) expect((await GET(new Request(`${origin}/api/lp2/provenance?${query}`))).status).toBe(422);
  const response = await GET(new Request(`${origin}/api/lp2/provenance?id=${purchaseId}`)), body = await response.text();
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  expect(body).not.toContain(raw); expect(body).not.toContain("owner_id"); expect(body).not.toContain("合成レシート");
  expect(JSON.parse(body).sources.map((s: { id: string }) => s.id).sort()).toEqual([source, paymentSource].sort());
});
it("includes receipt and posting sources from one owner snapshot, and a foreign owner sees no record", async () => {
  const before = (await store.query(owner, "SELECT operation_key FROM lp2.operations WHERE owner_id=$1", [owner])).rows.length;
  for (const record of [purchaseId, transactionId]) expect((await readRecordProvenance(store, owner, record)).sources.map(s => s.id).sort()).toEqual([source, paymentSource].sort());
  await expect(readRecordProvenance(store, "foreign-provenance-owner", purchaseId)).rejects.toMatchObject({ code: "not_found", status: 404 });
  expect((await store.query(owner, "SELECT operation_key FROM lp2.operations WHERE owner_id=$1", [owner])).rows).toHaveLength(before);
  expect((await store.query(owner, "SELECT 1 FROM lp2.owner_scopes WHERE owner_id='foreign-provenance-owner'")).rows).toHaveLength(0);
});
it("keeps an original source and only the latest active reviewed source association", async () => {
  // The final ingestion schema owns these append-only decisions. This fixture changes only synthetic test data.
  const reviewed = (await receive(connection, purchase)).id;
  const revision = (await ingestion.get(owner, reviewed)).ref.revision;
  await store.transact(owner, async tx => {
    await tx.query("UPDATE lp2.records SET revision=$3 WHERE owner_id=$1 AND id=$2", [owner, reviewed, revision + 1]);
    await tx.query("UPDATE lp2.source_items SET state='reconciled' WHERE owner_id=$1 AND id=$2", [owner, reviewed]);
    await tx.query("INSERT INTO lp2.ingestion_link_decisions(owner_id,source_item_id,decision_revision,action) VALUES($1,$2,$3,'link')", [owner, reviewed, revision + 1]);
    await tx.query("INSERT INTO lp2.ingestion_links(owner_id,source_item_id,decision_revision,record_id,linked_revision) SELECT $1,$2,$3,id,revision FROM lp2.records WHERE owner_id=$1 AND id=$4", [owner, reviewed, revision + 1, purchaseId]);
  });
  expect((await readRecordProvenance(store, owner, purchaseId)).sources.map(s => s.id)).toContain(reviewed);
  await store.transact(owner, async tx => {
    await tx.query("UPDATE lp2.records SET revision=$3 WHERE owner_id=$1 AND id=$2", [owner, reviewed, revision + 2]);
    await tx.query("UPDATE lp2.source_items SET state='needs_review' WHERE owner_id=$1 AND id=$2", [owner, reviewed]);
    await tx.query("INSERT INTO lp2.ingestion_link_decisions(owner_id,source_item_id,decision_revision,action) VALUES($1,$2,$3,'unlink')", [owner, reviewed, revision + 2]);
  });
  const after = await readRecordProvenance(store, owner, purchaseId);
  expect(after.sources.map(s => s.id)).not.toContain(reviewed);
  expect(after.sources.map(s => s.id)).toContain(source);
  const item = await ingestion.get(owner, source);
  await ingestion.redact(owner, { operation_key: key(), source_item_id: source, expected_revisions: [item.ref] });
  expect((await readRecordProvenance(store, owner, purchaseId)).sources.find(s => s.id === source)).toMatchObject({ raw_available: false });
});
