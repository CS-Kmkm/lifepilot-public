const kinds = ["intake", "cooking", "recipe", "preset", "plan", "all"];
/** Conditions owned by the Food workspace; keep exactly the same keys on detail and return URLs. */
export function foodFilterQuery(get: (key: string) => string | null): Record<string, string | undefined> {
  const kind = get("food-kind"), status = get("food-status");
  return { "food-kind": kind && kinds.includes(kind) && kind !== "all" ? kind : undefined,
    "food-status": status && ["active", "cancelled"].includes(status) ? status : undefined,
    "food-all-dates": get("food-all-dates") === "true" ? "true" : undefined };
}
