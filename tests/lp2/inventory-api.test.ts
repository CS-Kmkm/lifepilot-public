import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { InventoryDetailDto, InventoryImpact, InventoryItemDto, InventoryMovementDetail, InventoryMovementDto, InventoryObservationDetail, InventoryObservationDto, InventoryPage } from "@/contracts/lp2-inventory";
import { classify, commandOutcome } from "@/features/lp2/api";
import { Lp2InventoryService } from "@/lp2/inventory";
import { Lp2ProductService } from "@/lp2/products";
import { exportLp2 } from "@/lp2/recovery";
import { Lp2Service } from "@/lp2/service";
import { EmbeddedLp2Store } from "@/lp2/store";
import type { RecordRef } from "@/lp2/types";
import { createSession } from "@/platform/auth/session";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as getInventory } from "@/app/api/lp2/inventory/route";
import { GET as getMovements } from "@/app/api/lp2/inventory-movements/route";
import { GET as getObservations } from "@/app/api/lp2/inventory-observations/route";
import { GET as getImpact } from "@/app/api/lp2/inventory-impact/route";

const origin = "http://localhost:3000", owner = "lifepilot-owner";
const config = { password: "synthetic-local", secret: "synthetic-inventory-session-".repeat(3), localDevelopment: true };
const store = new EmbeddedLp2Store(), inventory = new Lp2InventoryService(store), products = new Lp2ProductService(store), purchases = new Lp2Service(store);
const key = () => randomUUID();
type Handler = (request: Request) => Promise<Response>;
const request = (body: unknown, from = origin) => new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body) });
async function command<T>(kind: string, payload: object): Promise<T> {
  const response = await POST(request({ kind, payload }));
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function refused(kind: string, payload: object, status: number, code: string) {
  const before = (await exportLp2(store, owner)).tables;
  const response = await POST(request({ kind, payload }));
  expect(response.status, `${kind}: ${await response.clone().text()}`).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body).toMatchObject({ code });
  // Every inventory refusal the Command gives settles the key: it is a domain refusal, never an unknown outcome.
  expect(commandOutcome(classify(response.status, body))).toMatchObject({ kind: code === "not_found" ? "not_found" : "rejected" });
  expect((await exportLp2(store, owner)).tables).toEqual(before);
}
async function query<T>(handler: Handler, path: string): Promise<T> {
  const response = await handler(new Request(`${origin}/api/lp2/${path}`));
  expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
async function status(handler: Handler, path: string) {
  const response = await handler(new Request(`${origin}/api/lp2/${path}`));
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.status;
}

beforeAll(async () => { await store.initialize(); }, 120000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password); vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
  context.runtime = { store, inventory, products, service: purchases };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("inventory authenticated routes through the actual embedded store", () => {
  it("requires a session and the same origin before any read or write", async () => {
    const before = (await exportLp2(store, owner)).tables;
    context.cookie = undefined;
    for (const [handler, path] of [[getInventory, "inventory"], [getMovements, `inventory-movements?product_id=${key()}`], [getObservations, `inventory-observations?product_id=${key()}`], [getImpact, `inventory-impact?action=movement.cancel&movement_id=${key()}`]] as const) expect(await status(handler, path)).toBe(401);
    expect((await POST(request({ kind: "product.create", payload: { operation_key: key(), name: "未認証", unit: "個", product_kind: "material" } }))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request({ kind: "product.create", payload: { operation_key: key(), name: "別オリジン", unit: "個", product_kind: "material" } }, "http://evil.example"))).status).toBe(403);
    await refused("product.create", { operation_key: key(), name: "所有者偽装", unit: "個", product_kind: "material", owner_id: "someone-else" }, 422, "invalid_input");
    expect((await exportLp2(store, owner)).tables).toEqual(before);
  });

  it("records a standalone Product, a previewed current observation, actual use and history through the public routes", async () => {
    const created = await command<{ product_id: string; refs: RecordRef[] }>("product.create", { operation_key: key(), name: "米 API", unit: "kg", product_kind: "material", domains: ["food"] });
    const detail = await query<InventoryDetailDto>(getInventory, `inventory?id=${created.product_id}`);
    expect(detail.refs).toEqual(created.refs.slice().sort((a, b) => a.id < b.id ? -1 : 1));
    expect(detail.projection.current.status).toBe("not_observed");
    const impact = await query<InventoryImpact>(getImpact, `inventory-impact?action=observation.record_current&product_id=${created.product_id}&value_kind=exact&quantity=10.5`);
    expect(impact).toMatchObject({ action: "observation.record_current", refs: detail.refs, after: { current: { status: "exact", quantity: "10.5" } } });
    const observed = await command<{ observation_id: string; impact: InventoryImpact }>("inventory.observation.record_current", { operation_key: key(), product_id: created.product_id, covers_all_recorded_actuals: true, value: { kind: "exact", quantity: 10.5 }, observed_on: "2026-10-19", expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    expect(observed.impact).toEqual(impact);
    const anchor = await query<InventoryObservationDetail>(getObservations, `inventory-observations?id=${observed.observation_id}`);
    expect(anchor.observation).toMatchObject({ sequence: 1, is_base: true, value: { kind: "exact", quantity: "10.5" }, observed_on: "2026-10-19", domains: ["food"] });
    const current = await query<InventoryDetailDto>(getInventory, `inventory?id=${created.product_id}`);
    const moved = await command<{ movement_ids: string[] }>("inventory.movement.record", { operation_key: key(), expected_revisions: [...current.refs, anchor.observation.ref], movements: [{ product_id: created.product_id, movement_kind: "use", quantity: 2.25, position: { kind: "after_observation", observation_id: observed.observation_id } }] });
    expect((await query<InventoryDetailDto>(getInventory, `inventory?id=${created.product_id}`)).projection.current).toMatchObject({ status: "exact", quantity: "8.25" });
    const listed = await query<InventoryPage<InventoryItemDto>>(getInventory, "inventory?domains=food,household&limit=1");
    expect(listed.items.map(item => item.product.id)).toContain(created.product_id);
    const history = await query<InventoryPage<InventoryMovementDto>>(getMovements, `inventory-movements?product_id=${created.product_id}&status=active&undated=true&limit=10`);
    expect(history.items).toEqual([expect.objectContaining({ id: moved.movement_ids[0], signed_quantity: "-2.25", placement: "post_base" })]);
    const single = await query<InventoryMovementDetail>(getMovements, `inventory-movements?id=${moved.movement_ids[0]}`);
    const cancel = await query<InventoryImpact>(getImpact, `inventory-impact?action=movement.cancel&movement_id=${moved.movement_ids[0]}`);
    expect(cancel.refs).toEqual(single.refs);
    await refused("inventory.movement.cancel", { operation_key: key(), movement_id: moved.movement_ids[0], expected_revisions: cancel.refs, impact_acknowledgement: "f".repeat(32) }, 409, "impact_changed");
    await command("inventory.movement.cancel", { operation_key: key(), movement_id: moved.movement_ids[0], expected_revisions: cancel.refs, impact_acknowledgement: cancel.acknowledgement });
    await refused("inventory.movement.cancel", { operation_key: key(), movement_id: moved.movement_ids[0], expected_revisions: cancel.refs, impact_acknowledgement: cancel.acknowledgement }, 409, "inventory_conflict");
    const observations = await query<InventoryPage<InventoryObservationDto>>(getObservations, `inventory-observations?product_id=${created.product_id}&status=all`);
    expect(observations).toMatchObject({ total_count: 1, has_more: false, next_cursor: null });
    const replacement = await query<InventoryImpact>(getImpact, `inventory-impact?action=observation.correct&observation_id=${observed.observation_id}&value_kind=level&level=low`);
    expect(replacement.after.current).toMatchObject({ status: "level", level: "low" });
  });

  it("refuses stale, durable, Purchase-observed and malformed requests as settled refusals without writes", async () => {
    const rice = await command<{ product_id: string; refs: RecordRef[] }>("product.create", { operation_key: key(), name: "米 拒否", unit: "個", product_kind: "material" });
    const desk = await command<{ product_id: string; refs: RecordRef[] }>("product.create", { operation_key: key(), name: "机 拒否", unit: "台", product_kind: "durable" });
    await refused("inventory.movement.record", { operation_key: key(), expected_revisions: rice.refs.map(ref => ({ ...ref, revision: ref.revision + 1 })), movements: [{ product_id: rice.product_id, movement_kind: "use", quantity: 1, position: { kind: "unresolved" } }] }, 409, "revision_conflict");
    await refused("inventory.movement.record", { operation_key: key(), expected_revisions: desk.refs, movements: [{ product_id: desk.product_id, movement_kind: "use", quantity: 1, position: { kind: "unresolved" } }] }, 409, "inventory_conflict");
    await refused("inventory.movement.record", { operation_key: key(), expected_revisions: rice.refs, movements: [{ product_id: rice.product_id, movement_kind: "use", quantity: 1 }] }, 422, "invalid_input");
    await refused("inventory.movement.record", { operation_key: key(), expected_revisions: rice.refs, movements: [{ product_id: randomUUID(), movement_kind: "use", quantity: 1, position: { kind: "unresolved" } }] }, 404, "not_found");
    const impact = await query<InventoryImpact>(getImpact, `inventory-impact?action=observation.record_current&product_id=${rice.product_id}&value_kind=unknown`);
    await command("inventory.observation.record_current", { operation_key: key(), product_id: rice.product_id, covers_all_recorded_actuals: true, value: { kind: "unknown" }, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    await refused("purchase.create", { operation_key: key(), title: "観測済みへの入庫", purchased_on: "2026-10-19", lines: [{ product_id: rice.product_id, name: "米 拒否", unit: "個", product_kind: "material", quantity: 1, amount: 100, domains: [] }] }, 409, "inventory_context_required");
    await refused("purchase.create", { operation_key: key(), title: "耐久品の入庫", purchased_on: "2026-10-19", lines: [{ name: "椅子", unit: "脚", product_kind: "durable", quantity: 1, amount: 100, domains: [], stock_effect: "receive" }] }, 422, "invalid_stock_effect");
    for (const path of [
      "inventory?owner=forged", "inventory?limit=0", "inventory?tracking=everything", "inventory?domains=", `inventory?id=${rice.product_id}&limit=1`, "inventory?q=a&q=b",
      `inventory-movements?product_id=${rice.product_id}&undated=maybe`, `inventory-movements?product_id=${rice.product_id}&cursor=***`, "inventory-movements",
      `inventory-observations?product_id=${rice.product_id}&kind=use`,
      `inventory-impact?action=observation.record_current&product_id=${rice.product_id}&value_kind=level&level=low&quantity=1`,
      `inventory-impact?action=movement.replace&movement_id=${key()}&movement_kind=use&position=before_first&anchor_id=${key()}`,
      `inventory-impact?action=observation.cancel&observation_id=${key()}&movement_id=${key()}`, `inventory-impact?id=${key()}`, "inventory-impact?action=delete",
    ]) {
      const handler = path.startsWith("inventory-impact") ? getImpact : path.startsWith("inventory-movements") ? getMovements : path.startsWith("inventory-observations") ? getObservations : getInventory;
      expect(await status(handler, path), path).toBe(422);
    }
    expect(await status(getInventory, `inventory?id=${desk.product_id}`)).toBe(404);
  });
});
