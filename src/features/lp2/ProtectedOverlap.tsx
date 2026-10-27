"use client";

import { useEffect, useState } from "react";
import type { ProtectedOverlap } from "./api";
import { describeTime } from "./drafts";
import { useLoad } from "./hooks";
import { protectedOverlapLabel } from "./model";
import { GuardedLink as Link } from "./Shell";

// #97: a reserved plan that overlaps a protected slot is shown with a notice. Saving it is still allowed.

/** The mark on a listed plan that overlaps a protected slot; text, not colour alone, carries the meaning. */
export function ProtectedOverlapMark({ item }: { item: { protected_overlap?: boolean | null } }) {
  return item.protected_overlap ? <> <span className="lp2-badge lp2-badge-warn" data-testid="protected-overlap-mark">{protectedOverlapLabel}</span></> : null;
}

/** The protected slots, each with its interval in its own zone; a link only where leaving loses nothing. */
export function ProtectedOverlapList({ overlaps, hrefOf, testId, saving }: { overlaps: ProtectedOverlap[]; hrefOf?: (id: string) => string; testId: string; saving?: string }) {
  return (
    <div className="lp2-notice lp2-warn" data-testid={testId}>
      <p><strong>{protectedOverlapLabel}</strong>{saving ? `。${saving}` : ""}</p>
      <ul className="lp2-list">
        {overlaps.map(slot => {
          const when = describeTime({ kind: "interval", start: slot.start, end: slot.end, timezone: slot.timezone });
          return <li key={slot.ref.id}>{hrefOf ? <Link href={hrefOf(slot.ref.id)}>{slot.title}</Link> : slot.title}<span className="lp2-muted">（{when}）</span></li>;
        })}
      </ul>
    </div>
  );
}

/** A value that settles after typing pauses, so each keystroke in a time field is not its own read. */
function useSettled<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/**
 * The notice in a plan form: the protected slots a proposed interval overlaps, read from the server while the
 * person types. url is null for a date, an incomplete interval or a plan that occupies no time. The live region
 * stays mounted so a screen reader hears the notice when it appears. A failed read shows nothing: the notice
 * is advice, never a condition for saving.
 */
export function ProtectedOverlapNotice({ url, testId }: { url: string | null; testId: string }) {
  const settled = useSettled(url, 300);
  const { current } = useLoad<{ protected_overlaps: ProtectedOverlap[] }>(url === null ? null : settled);
  const overlaps = url !== null && settled === url && current?.kind === "ok" ? current.data.protected_overlaps : [];
  return (
    <div aria-live="polite">
      {overlaps.length > 0 && <ProtectedOverlapList overlaps={overlaps} testId={testId} saving="このまま保存できます。" />}
    </div>
  );
}
