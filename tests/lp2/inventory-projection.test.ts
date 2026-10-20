import { describe, expect, it } from "vitest";
import { project, type ProjectionMovement, type ProjectionObservation } from "../../src/lp2/inventory-projection";
import { decimalToScaled, quantityToScaled, scaledToDecimal } from "../../src/lp2/quantities";
import { quantityToScaled as schemaQuantityToScaled } from "../../src/lp2/schema";

const exact = (sequence: number, covered: number, quantity: string, active = true): ProjectionObservation => ({ id: `o${sequence}`, sequence, active, covered_through_revision: covered, value: { kind: "exact", quantity: decimalToScaled(quantity) }, observed_on: null });
const level = (sequence: number, covered: number, value: "plenty" | "enough" | "low" | "none"): ProjectionObservation => ({ id: `o${sequence}`, sequence, active: true, covered_through_revision: covered, value: { kind: "level", level: value }, observed_on: null });
const movement = (kind: ProjectionMovement["kind"], quantity: string | null, cohort: number, anchor: number | null | "unresolved" = null): ProjectionMovement =>
  ({ kind, quantity: quantity === null ? null : decimalToScaled(quantity), coverage_revision: cohort, position_kind: anchor === "unresolved" ? "unresolved" : anchor === null ? "before_first" : "after_observation", anchor_sequence: typeof anchor === "number" ? anchor : null });

describe("inventory projection rules", () => {
  it("covers every movement of a cohort inside the frontier, whatever its placement", () => {
    const result = project([exact(1, 5, "10")], [movement("use", "3", 5, "unresolved"), movement("use", null, 4, 1), movement("receive", "2", 6, 1)]);
    expect(result).toMatchObject({ covered_count: 2, post_base: { count: 1, known_delta: "2" }, current: { status: "exact", quantity: "12" }, reasons: [] });
  });
  it("treats later cohorts before the base or after an earlier anchor as history, and a later cancelled anchor as post-base", () => {
    const observations = [exact(1, 2, "10", false), exact(2, 4, "6"), exact(3, 6, "1", false)];
    const result = project(observations, [movement("receive", "5", 7), movement("receive", "5", 7, 1), movement("use", "1", 7, 2), movement("use", "2", 7, 3)]);
    expect(result).toMatchObject({ base: { sequence: 2 }, historical_count: 2, post_base: { count: 2, known_delta: "-3" }, current: { status: "exact", quantity: "3" } });
  });
  it("never manufactures a quantity: inconsistent, unknown and level states stay non-numeric", () => {
    expect(project([exact(1, 1, "1")], [movement("use", "2", 2, 1)]).current).toEqual({ status: "inconsistent", quantity: null, level: null, computed_quantity: "-1" });
    expect(project([exact(1, 1, "1")], [movement("use", "2", 2, "unresolved")]).current).toMatchObject({ status: "unknown", quantity: null, computed_quantity: null });
    expect(project([level(1, 1, "none")], []).current).toEqual({ status: "level", quantity: null, level: "none", computed_quantity: null });
    expect(project([level(1, 1, "none")], [movement("discard", null, 2, 1), movement("return", "1", 2, 1)]).reasons).toEqual(["post_base_unknown_quantity", "post_base_change", "absence_conflict"]);
    expect(project([level(1, 1, "low")], [movement("receive", "1", 1, "unresolved")]).current.status).toBe("level");
    expect(project([level(1, 1, "low")], [movement("receive", "1", 2, "unresolved")])).toMatchObject({ current: { status: "stale_level", level: "low" }, reasons: ["unresolved_placement"] });
  });
  it("shows only a signed recorded change without an observation, and keeps unknown magnitudes apart in every count", () => {
    const result = project([exact(1, 3, "4", false)], [movement("use", "2", 1, "unresolved"), movement("receive", null, 2)]);
    expect(result).toMatchObject({ base: null, opening: "unknown", current: { status: "not_observed" }, reasons: ["no_observation"], recorded: { count: 2, known_delta: "-2", unknown_quantity_count: 1 }, unresolved_count: 1 });
  });
});

describe("exact decimal quantities", () => {
  it("keeps the existing public bound and schema export, and aggregates exactly beyond it", () => {
    expect(schemaQuantityToScaled).toBe(quantityToScaled);
    expect(quantityToScaled(999_999_999.999999)).toBe(999_999_999_999_999n);
    expect(quantityToScaled(1_000_000_000.000001)).toBeNull();
    expect(decimalToScaled("1000000000.000000")).toBe(1_000_000_000_000_000n);
    expect(scaledToDecimal(decimalToScaled("999999999.999999") * 3n + 1n)).toBe("2999999999.999998");
    expect(scaledToDecimal(-decimalToScaled("0.4"))).toBe("-0.4");
    expect(scaledToDecimal(0n)).toBe("0");
    expect(() => decimalToScaled("0.0000001")).toThrow();
    expect(() => decimalToScaled("1e5")).toThrow();
  });
});
