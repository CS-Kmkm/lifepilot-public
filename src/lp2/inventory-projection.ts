import type { InventoryBase, InventoryProjection, InventoryReason, MovementKind, MovementPlacement, ObservationLevel, ObservationValue, PositionKind } from "../contracts/lp2-inventory";
import { inventoryReasons } from "../contracts/lp2-inventory";
import { scaledToDecimal } from "./quantities";

// The one projection of current inventory. It reads only logical order (observation sequence,
// coverage cohort, explicit placement); dates are display evidence and never order anything.

export type ScaledObservationValue = { kind: "exact"; quantity: bigint } | { kind: "level"; level: ObservationLevel } | { kind: "unknown" };
export interface ProjectionObservation {
  id: string | null; sequence: number; active: boolean; covered_through_revision: number;
  value: ScaledObservationValue; observed_on: string | null;
}
/** An active movement instance; cancelled and superseded instances never reach the projection. */
export interface ProjectionMovement {
  kind: MovementKind; quantity: bigint | null; position_kind: PositionKind;
  /** Logical sequence of the anchor (cancelled anchors keep theirs); null unless after_observation. */
  anchor_sequence: number | null; coverage_revision: number;
}
type Frontier = { sequence: number; covered_through_revision: number };

export const signed = (kind: MovementKind, quantity: bigint) => kind === "receive" ? quantity : -quantity;
export const publicValue = (value: ScaledObservationValue): ObservationValue =>
  value.kind === "exact" ? { kind: "exact", quantity: scaledToDecimal(value.quantity) } : value.kind === "level" ? { kind: "level", level: value.level } : { kind: "unknown" };

/** The base: the last active observation by logical sequence. */
export function baseOf<T extends { sequence: number; active: boolean }>(observations: readonly T[]): T | null {
  let base: T | null = null;
  for (const observation of observations) if (observation.active && (!base || observation.sequence > base.sequence)) base = observation;
  return base;
}
/**
 * A movement whose coverage cohort is inside the base frontier is included in the observed amount
 * wherever it was placed. A later cohort placed before the first observation or after an earlier
 * anchor happened before the base and is historical; after the base's own or a later (cancelled)
 * anchor it is a post-base change; unresolved placement stays unresolved.
 */
export function placementOf(movement: ProjectionMovement, base: Frontier | null): MovementPlacement {
  if (!base) return "no_observation";
  if (movement.coverage_revision <= base.covered_through_revision) return "covered";
  if (movement.position_kind === "unresolved") return "unresolved";
  if (movement.position_kind === "before_first" || movement.anchor_sequence! < base.sequence) return "historical";
  return "post_base";
}

export function project(observations: readonly ProjectionObservation[], movements: readonly ProjectionMovement[]): InventoryProjection {
  const reasons = new Set<InventoryReason>();
  let recordedDelta = 0n, recordedUnknown = 0, postDelta = 0n, postCount = 0, postUnknown = 0, receives = 0, outflows = 0, unresolved = 0, covered = 0, historical = 0;
  const found = baseOf(observations);
  for (const movement of movements) {
    if (movement.quantity === null) recordedUnknown++; else recordedDelta += signed(movement.kind, movement.quantity);
    const placement = placementOf(movement, found);
    if (placement === "covered") covered++;
    else if (placement === "historical") historical++;
    else if (placement === "unresolved") unresolved++;
    else if (placement === "post_base") {
      postCount++;
      if (movement.kind === "receive") receives++; else outflows++;
      if (movement.quantity === null) postUnknown++; else postDelta += signed(movement.kind, movement.quantity);
    }
  }
  const base: InventoryBase | null = found && { observation_id: found.id, sequence: found.sequence, covered_through_revision: found.covered_through_revision, value: publicValue(found.value), observed_on: found.observed_on };
  let current: InventoryProjection["current"] = { status: "not_observed", quantity: null, level: null, computed_quantity: null };
  if (!found) reasons.add("no_observation");
  else {
    if (unresolved > 0) reasons.add("unresolved_placement");
    if (postUnknown > 0) reasons.add("post_base_unknown_quantity");
    const value = found.value;
    if (value.kind === "unknown") { reasons.add("unknown_observation"); current = { ...current, status: "unknown" }; }
    else if (value.kind === "level") {
      if (postCount > 0) reasons.add("post_base_change");
      // A set condition only: no order is inferred inside the interval and no quantity is manufactured.
      if (value.level === "none" && outflows > 0 && receives === 0) reasons.add("absence_conflict");
      current = { ...current, status: postCount > 0 || unresolved > 0 ? "stale_level" : "level", level: value.level };
    } else if (unresolved > 0 || postUnknown > 0) current = { ...current, status: "unknown" };
    else {
      const amount = value.quantity + postDelta;
      if (amount < 0n) { reasons.add("negative_result"); current = { ...current, status: "inconsistent", computed_quantity: scaledToDecimal(amount) }; }
      else current = { ...current, status: "exact", quantity: scaledToDecimal(amount) };
    }
  }
  return {
    base, current, reasons: inventoryReasons.filter(reason => reasons.has(reason)),
    post_base: { count: postCount, known_delta: scaledToDecimal(postDelta), unknown_quantity_count: postUnknown, receive_count: receives, outflow_count: outflows },
    unresolved_count: found ? unresolved : movements.filter(movement => movement.position_kind === "unresolved").length,
    covered_count: covered, historical_count: historical,
    recorded: { count: movements.length, known_delta: scaledToDecimal(recordedDelta), unknown_quantity_count: recordedUnknown },
    opening: found ? "observed" : "unknown",
  };
}
