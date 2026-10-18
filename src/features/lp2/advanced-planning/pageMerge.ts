/**
 * Appends a continuation page to the rows already shown. Pages are not one snapshot: a row changed
 * between reads may arrive again. Each record id is kept once, at the highest revision read; a
 * newer copy replaces the older entry at its own later position, an older or equal copy is
 * dropped. Pure: totals are never derived from the rows, they come from the Query's total_count.
 */
export function mergeRecords<T extends { id: string; revision: number }>(shown: readonly T[], next: readonly T[]): T[] {
  const newest = new Map<string, T>();
  for (const item of [...shown, ...next]) {
    const kept = newest.get(item.id);
    if (!kept || item.revision > kept.revision) newest.set(item.id, item);
  }
  const emitted = new Set<string>();
  return [...shown, ...next].filter(item => {
    if (newest.get(item.id) !== item || emitted.has(item.id)) return false;
    emitted.add(item.id);
    return true;
  });
}
