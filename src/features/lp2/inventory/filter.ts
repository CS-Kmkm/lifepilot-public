// List conditions of the Stock workspace (/manage/inventory), shared by the page and the safe internal
// return sanitizer and view identity in model.ts. No runtime model dependency.
export const trackingFilters = ["tracked", "catalog_only", "all"] as const;
export type TrackingFilter = typeof trackingFilters[number];
export const kindFilters = ["material", "prepared"] as const;
export type KindFilter = typeof kindFilters[number];
export const classifiedFilters = ["classified", "unclassified"] as const;
export type ClassifiedFilter = typeof classifiedFilters[number];
/** Domains stay in the shared view state (domains=); these are the inventory-only conditions. */
export interface InventoryFilter { q: string; kind: KindFilter | ""; tracking: TrackingFilter; classified: ClassifiedFilter | "" }
export const emptyInventoryFilter: InventoryFilter = { q: "", kind: "", tracking: "tracked", classified: "" };
const oneOf = <T extends string>(values: readonly T[], value: string | null): T | null => value !== null && (values as readonly string[]).includes(value) ? value as T : null;
/** The list Query trims and accepts 1..100 characters without NUL. */
const searchText = (value: string | null) => value !== null && value.trim().length > 0 && value.trim().length <= 100 && !value.includes("\0") ? value.trim() : null;

export function readInventoryFilter(get: (key: string) => string | null): { filter: InventoryFilter; notices: string[] } {
  const q = get("q"), kind = get("kind"), tracking = get("tracking"), classified = get("classified");
  const filter: InventoryFilter = {
    q: searchText(q) ?? "", kind: oneOf(kindFilters, kind) ?? "",
    tracking: oneOf(trackingFilters, tracking) ?? "tracked", classified: oneOf(classifiedFilters, classified) ?? "",
  };
  const invalid = (q !== null && !searchText(q)) || (kind !== null && !oneOf(kindFilters, kind)) || (tracking !== null && !oneOf(trackingFilters, tracking)) || (classified !== null && !oneOf(classifiedFilters, classified));
  return { filter, notices: invalid ? ["分からない一覧の条件は外しました。"] : [] };
}
/** Page URL keys of the conditions; the defaults stay implicit so one view has one URL. */
export const inventoryFilterQuery = (f: InventoryFilter): Record<string, string | undefined> => ({
  q: f.q || undefined, kind: f.kind || undefined, tracking: f.tracking === "tracked" ? undefined : f.tracking, classified: f.classified || undefined,
});
