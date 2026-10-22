import type { TimelineItem } from "./api";

/**
 * Appends the next timeline page to the items already shown. The Query does not hold one snapshot
 * across pages: a record corrected to a later sort position after an earlier page was read appears
 * again on the next page. Each record (type and id) is kept once, at the revision read last: a newer
 * copy replaces the stale entry and takes its own position in the next page, which continues the
 * order of the earlier pages; an older or equal copy is dropped. A record moved before the cursor
 * keeps its earlier entry until the list is read again. Pure: nothing is counted or summed here.
 */
export function mergeTimelinePages(shown: readonly TimelineItem[], next: readonly TimelineItem[]): TimelineItem[] {
  const identity = (item: TimelineItem) => `${item.type}:${item.id}`;
  const newest = new Map<string, TimelineItem>();
  for (const item of [...shown, ...next]) {
    const kept = newest.get(identity(item));
    if (!kept || item.revision > kept.revision) newest.set(identity(item), item);
  }
  // The same object may be on both pages, so a record is emitted once by identity, not by reference.
  const emitted = new Set<string>();
  return [...shown, ...next].filter(item => {
    const key = identity(item);
    if (newest.get(key) !== item || emitted.has(key)) return false;
    emitted.add(key);
    return true;
  });
}
