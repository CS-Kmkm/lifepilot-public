import { describe, expect, it } from "vitest";
import * as contract from "../../src/contracts/lp2-ai-context";
import type { AiPermission } from "../../src/contracts/lp2-ai-context";
import * as ui from "../../src/features/lp2/ai/model";
import { isDomainRefusal } from "../../src/features/lp2/api";

// #165: the pure helpers of the AI consultation screens.
const zone = "Asia/Tokyo";
const permission = (patch: Partial<AiPermission> = {}): AiPermission => ({
  id: "p", purpose: "food_planning", destination: "synthetic", domains: ["food"], period: { from: "2093-05-25", to: "2093-06-07" }, timezone: zone,
  granted_at: "2093-05-31T11:00:00.000Z", expires_at: "2093-05-31T14:59:00.000Z", status: "active", expired: false, connection_id: "c", ref: { type: "ai_permission", id: "p", revision: 1 }, ...patch,
});
const state = { from: "2093-06-01", to: "2093-06-01", tz: zone, domains: [], status: "active" as const };

describe("AI consultation helpers", () => {
  it("mirror the contract's limits, uses and labels", () => {
    expect([ui.maximumPermissionDays, ui.externalDailyLimit, ui.contextLifetimeMinutes, ui.maximumAttempts, ui.minimumClaimMinutes]).toEqual([contract.maximumPermissionDays, contract.externalDailyLimit, contract.contextLifetimeMinutes, contract.maximumAttempts, contract.minimumClaimMinutes]);
    expect(ui.aiPurposes).toEqual([...contract.aiPurposes]);
    expect(Object.keys(ui.destinationLabels)).toEqual([...contract.aiDestinations]);
  });
  it("defaults a grant to 7 days around today and refuses what the server refuses", () => {
    expect(ui.defaultGrantPeriod("2093-05-31")).toEqual({ from: "2093-05-24", to: "2093-06-07" });
    expect(ui.grantPeriodProblem(ui.defaultGrantPeriod("2093-05-31"))).toBeNull();
    expect(ui.grantPeriodProblem({ from: "2093-05-01", to: "2093-05-31" })).toBeNull();
    expect(ui.grantPeriodProblem({ from: "2093-05-01", to: "2093-06-01" })).toMatch(/31日以内/);
    expect(ui.grantPeriodProblem({ from: "2093-06-02", to: "2093-06-01" })).toMatch(/順序/);
    expect(ui.grantPeriodProblem({ from: "", to: "2093-06-01" })).toMatch(/入力/);
  });
  it("offers only active, unexpired food_planning permissions", () => {
    const list = [permission({ id: "ok" }), permission({ id: "revoked", status: "cancelled" }), permission({ id: "late", expired: true }), permission({ id: "other", purpose: "learning_plan" })];
    expect(ui.usablePermissions(list).map(p => p.id)).toEqual(["ok"]);
  });
  it("defaults the consultation to the next 7 days and the 7 days before, inside the permission", () => {
    expect(ui.defaultConsultPeriods("2093-06-01", { from: "2093-05-25", to: "2093-06-07" })).toEqual({ shopping: { from: "2093-06-01", to: "2093-06-07" }, nutrition: { from: "2093-05-25", to: "2093-05-31" } });
    // A shorter permission cuts both periods; a permission starting today has no nutrition period.
    expect(ui.defaultConsultPeriods("2093-06-01", { from: "2093-05-29", to: "2093-06-03" })).toEqual({ shopping: { from: "2093-06-01", to: "2093-06-03" }, nutrition: { from: "2093-05-29", to: "2093-05-31" } });
    expect(ui.defaultConsultPeriods("2093-06-01", { from: "2093-06-01", to: "2093-06-30" }).nutrition).toBeNull();
    // A permission of other days starts the shopping period at its nearest edge.
    expect(ui.defaultConsultPeriods("2026-10-27", { from: "2131-03-01", to: "2131-03-10" }).shopping).toEqual({ from: "2131-03-01", to: "2131-03-07" });
  });
  it("checks a consultation period against the permission", () => {
    const p = { from: "2093-05-25", to: "2093-06-07" };
    expect(ui.consultPeriodProblem("買い足しの期間", { from: "2093-06-01", to: "2093-06-07" }, p)).toBeNull();
    expect(ui.consultPeriodProblem("買い足しの期間", { from: "2093-06-01", to: "2093-06-08" }, p)).toMatch(/許可した期間/);
    expect(ui.consultPeriodProblem("栄養の期間", { from: "2093-05-31", to: "2093-05-30" }, p)).toMatch(/順序/);
  });
  it("shows times in the permission's timezone and links refs that have a page", () => {
    expect(ui.localStamp("2093-05-31T14:59:00.000Z", zone)).toBe("2093-05-31 23:59（Asia/Tokyo）");
    expect(ui.refHref({ type: "food_entry", id: "e", revision: 2 }, state)).toMatch(/^\/domains\/food\?.*entry=e/);
    expect(ui.refHref({ type: "product", id: "x", revision: 1 }, state)).toBe("/manage/inventory/x");
    expect(ui.refHref({ type: "inventory_state", id: "s", revision: 1 }, state)).toBeNull();
  });
  it("explains each refusal with the step it allows, and treats the AI refusals as settled", () => {
    expect(ui.problemOf("ai_context_expired", "").recovery).toBe("rebuild");
    expect(ui.problemOf("revision_conflict", "").recovery).toBe("rebuild");
    expect(ui.problemOf("source_stopped", "取り消されています。").recovery).toBe("settings");
    expect(ui.problemOf("ai_daily_limit", "").text).toMatch(/5回/);
    for (const [status, code] of [[409, "ai_context_expired"], [409, "ai_daily_limit"], [409, "ai_permission_expired"], [409, "ai_conflict"], [409, "source_stopped"], [422, "ai_out_of_scope"], [422, "invalid_period"]] as const)
      expect(isDomainRefusal({ kind: "rejected", status, code, message: "" }), code).toBe(true);
  });
  it("says what each state of an external consultation means and waits only while queued or claimed (#182)", () => {
    const status = (state: contract.AiContextState, attempts = 0, failure_reason: contract.AiFailureReason | null = null, stop_reason: contract.AiStopReason | null = null) => ui.consultStatus({ state, attempts, failure_reason, stop_reason });
    expect(contract.aiContextStates.filter(s => status(s, 1).waiting)).toEqual(["queued", "claimed"]);
    expect(status("queued")).toMatchObject({ label: "待機中" });
    expect(status("queued", 1).label).toBe("待機中（送り直し）");
    // Too close to the expiry for a claim: it still waits for the expired state, but says it will not be sent (#191).
    const closed = (attempts: number) => ui.consultStatus({ state: "queued", attempts, failure_reason: null, stop_reason: null, claim_closed: true });
    expect(closed(0)).toMatchObject({ label: "期限切れ間近", waiting: true, text: expect.stringMatching(/外部には送らずに期限切れになります/) });
    expect(closed(1).text).toMatch(/外部に送った可能性があります/);
    expect(ui.consultStatus({ state: "claimed", attempts: 1, failure_reason: null, stop_reason: null, claim_closed: true }).label).toBe("処理中（1回目）");
    expect(status("claimed", 2).label).toBe("処理中（2回目）");
    expect(status("answered").label).toBe("回答あり");
    for (const reason of contract.aiFailureReasons) expect(status("failed", 2, reason)).toMatchObject({ label: "失敗", text: expect.stringMatching(/新しく相談してください。$/) });
    expect(status("failed", 2, "tool_use").text).toMatch(/ツール/);
    for (const reason of contract.aiStopReasons) expect(status("stopped", 1, null, reason).label).toBe("停止");
    expect(status("stopped", 1, null, "revision_conflict").text).toMatch(/更新された.*最新の記録から/);
    // Stopped by the setting: consulting again only helps after the setting allows it again.
    expect(status("stopped", 1, null, "source_stopped").text).toMatch(/設定で許可し直してから/);
    // Expired after a claim may have reached the destination; expired before any claim did not.
    expect(status("expired", 0).text).toMatch(/外部には送っていません/);
    expect(status("expired", 1).text).toMatch(/外部に送った可能性があります/);
  });
});
