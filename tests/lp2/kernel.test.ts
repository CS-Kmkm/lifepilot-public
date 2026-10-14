import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { randomUUID } from "node:crypto";
import { parse, requestHash, requestLabels } from "../../src/lp2/kernel";
import { cancelPurchaseInputSchema, correctPurchaseInputSchema, purchaseInputSchema, refundInputSchema } from "../../src/lp2/service";
import { activityInputSchema, cancelActivityInputSchema, correctActivityInputSchema, Lp2ActivityService } from "../../src/lp2/activity";
import { EmbeddedLp2Store } from "../../src/lp2/store";

// Request hashes are persisted with every operation and exported. Changing a label,
// canonical() or a normalizing transform would turn every restored retry into 409,
// so each kind is pinned to a literal (the purchase values match build 6cf489d).
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const line = { name: "Rice", unit: "bag", product_kind: "material", quantity: 0.5, amount: 800, domains: ["food"] };
const refs = [{ type: "purchase", id: id(2), revision: 1 }, { type: "transaction", id: id(1), revision: 1 }];
const interval = { kind: "interval", start: "2026-10-14T20:00:00+09:00", end: "2026-10-14T20:30:00+09:00", timezone: "Asia/Tokyo" };
const cases = {
  "purchase.create": [purchaseInputSchema, { operation_key: "pinned", title: "Market", purchased_on: "2026-10-14", lines: [line] }],
  "purchase.correct": [correctPurchaseInputSchema, { operation_key: "pinned", title: "Market", purchased_on: null, lines: [line], purchase_id: id(2), expected_revisions: refs }],
  "purchase.cancel": [cancelPurchaseInputSchema, { operation_key: "pinned", purchase_id: id(2), expected_revisions: refs }],
  "transaction.refund": [refundInputSchema, { operation_key: "pinned", transaction_id: id(1), amount: 200, expected_revisions: refs, allocations: [{ allocation_id: id(3), amount: 200 }] }],
  "activity.create": [activityInputSchema, { operation_key: "pinned", title: "Walk", time: interval, domains: ["learning", "exercise"] }],
  "activity.correct": [correctActivityInputSchema, { operation_key: "pinned", title: "Walk", activity_kind: "generic", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, domains: ["exercise"], activity_id: id(4), expected_revisions: [{ type: "activity", id: id(4), revision: 1 }] }],
  "activity.cancel": [cancelActivityInputSchema, { operation_key: "pinned", activity_id: id(4), expected_revisions: [{ type: "activity", id: id(4), revision: 1 }] }],
} as const;
const pinned: Record<keyof typeof cases, string> = {
  "purchase.create": "6d3778c11aa5bd8140f23666ac823f0e14947a0885f43475c411c39c9949d429",
  "purchase.correct": "6a02bf859ea7e793d27ed67ff16ef2d83265e2892059a4bfa85abdbce650d1ab",
  "purchase.cancel": "d0f830d0a2d29bf0f398068c88edf402b7f31f1f9f239c31028d607976aba1c7",
  "transaction.refund": "e89501b7fd8dbced30956913725310d4633505b43c888d94983f33f6e57dab57",
  "activity.create": "030167a6c3ac597a22cc84dec859d0b2f340b9ed3ec47fb99eecde4df2691428",
  "activity.correct": "b814071f13a61fa21b7958081a3294346f0bb00a83fa9ee4576c05b881ecc0e0",
  "activity.cancel": "b63783725981b8ee81ffb1ca1dff574892afba70d148bff7d2399703407e0a0a",
};
// Activity hashes run on the normalized input (canonical zone, instants in UTC minutes), as the service does.
const normalized = (kind: keyof typeof cases, value: unknown) => kind.startsWith("activity.") && kind !== "activity.cancel"
  ? (() => { const v = value as { time: { kind: string; start: string; end: string; timezone: string } }; return v.time.kind === "interval" ? { ...v, time: { kind: "interval", start: Date.parse(v.time.start) / 60000, end: Date.parse(v.time.end) / 60000, timezone: "Asia/Tokyo" } } : v; })()
  : value;

describe("LP2 persisted request hashes", () => {
  it("pins the hash of every command kind", () => {
    const computed = Object.fromEntries(Object.entries(cases).map(([kind, [schema, payload]]) => [kind, requestHash(requestLabels[kind as keyof typeof cases], normalized(kind as keyof typeof cases, parse(schema as z.ZodType, payload)))]));
    expect(computed).toEqual(pinned);
  });
  it("stores exactly the pinned hash for a created Activity, including notation variants", async () => {
    const store = new EmbeddedLp2Store(); await store.initialize();
    try {
      const owner = randomUUID(), payload = { ...cases["activity.create"][1], time: { ...interval, start: "2026-10-14T20:00+09:00", timezone: "asia/tokyo" }, domains: ["exercise", "learning", "exercise"] };
      await new Lp2ActivityService(store).createActivity(owner, payload);
      expect((await store.query<{ request_hash: string }>(owner, "SELECT request_hash FROM lp2.operations WHERE owner_id=$1", [owner])).rows[0].request_hash).toBe(pinned["activity.create"]);
    } finally { await store.close(); }
  });
});
