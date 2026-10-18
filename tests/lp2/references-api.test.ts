import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2Service } from "@/lp2/service";
import { createSession } from "@/platform/auth/session";
import { exportLp2 } from "@/lp2/recovery";
const state = vi.hoisted(() => ({ cookie: undefined as string | undefined, store: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => state.cookie ? { value: state.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => ({ store: state.store }) }));
import { GET as purchases } from "@/app/api/lp2/purchase-history/route";
import { GET as transactions } from "@/app/api/lp2/transactions/route";
const store = new EmbeddedLp2Store(), service = new Lp2Service(store), owner = "lifepilot-owner", origin = "http://localhost:3000";
const config = { password: "synthetic-reference-only", secret: "synthetic-reference-session-".repeat(3), localDevelopment: true };
beforeAll(async () => { await store.initialize(); state.store = store; }, 120000);
beforeEach(() => { vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret); state.cookie = createSession(config); });
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });
const request = (path: string) => new Request(`${origin}/api/lp2/${path}`);
describe("canonical reference HTTP reads", () => {
  it("requires authentication and strictly decodes each list and detail query", async () => {
    state.cookie = undefined; expect((await purchases(request("purchase-history"))).status).toBe(401); expect((await transactions(request("transactions"))).status).toBe(401);
    state.cookie = createSession(config);
    for (const path of ["purchase-history?owner_id=other", "purchase-history?limit=1&limit=2", "purchase-history?undated=yes", "transactions?id=bad", `transactions?id=${randomUUID()}&limit=1`, "transactions?kind=unknown", "transactions?from=2026-02-30"]) {
      expect((await (path.startsWith("purchase-history") ? purchases : transactions)(request(path))).status, path).toBe(422);
    }
  });
  it("returns canonical typed details with no owner leak and no write or operation journal", async () => {
    const q = `証拠${randomUUID()}`, created = await service.createPurchase(owner, { operation_key: randomUUID(), title: q, purchased_on: null, lines: [{ name: "衣服", product_kind: "durable", unit: "点", quantity: 1, amount: 500, domains: ["wardrobe"] }] });
    const before = (await exportLp2(store, owner)).tables;
    const response = await purchases(request(`purchase-history?q=${q}&undated=true&limit=1`)); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    const page = await response.json(); expect(page).toMatchObject({ total_count: 1, has_more: false, items: [{ id: created.purchase_id, title: q, purchased_on: null }] });
    const payment = await transactions(request(`transactions?id=${created.transaction_id}`)), detail = await payment.json();
    expect(payment.status).toBe(200); expect(detail).toMatchObject({ transaction: { id: created.transaction_id, amount: 500, title: q, purchased_on: null }, purchase: { id: created.purchase_id } });
    expect(JSON.stringify(detail)).not.toContain("owner_id"); expect((await transactions(request(`transactions?id=${randomUUID()}`))).status).toBe(404);
    expect((await exportLp2(store, owner)).tables).toEqual(before);
  });
});
