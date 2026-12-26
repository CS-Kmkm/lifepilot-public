// Shared, DOM-free helpers for the LP2 primitives (#231 B06). Kept pure so tests can check them without a browser.

/** Joins class names, dropping empty parts. */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/** An aria-describedby value from ids that may be missing; undefined when none is left. */
export function describedBy(...ids: Array<string | false | null | undefined>): string | undefined {
  const unique = [...new Set(ids.flatMap(id => (id ? id.split(/\s+/) : [])).filter(Boolean))];
  return unique.length ? unique.join(" ") : undefined;
}

/** The keys a tablist answers (WAI-ARIA tabs pattern, horizontal). */
export const tabKeys = ["ArrowLeft", "ArrowRight", "Home", "End"] as const;

/**
 * The tab a key moves focus to, from the focused tab `current`. Arrows wrap around; Home and End go to the first and
 * last tab; disabled tabs are skipped. null when the key is not a tab key or every tab is disabled.
 */
export function tabTargetIndex(key: string, current: number, disabled: readonly boolean[]): number | null {
  const count = disabled.length;
  if (count === 0) return null;
  const find = (start: number, step: 1 | -1) => {
    for (let n = 0; n < count; n += 1) {
      const index = (((start + step * n) % count) + count) % count;
      if (!disabled[index]) return index;
    }
    return null;
  };
  switch (key) {
    case "ArrowRight": return find(current + 1, 1);
    case "ArrowLeft": return find(current - 1, -1);
    case "Home": return find(0, 1);
    case "End": return find(count - 1, -1);
    default: return null;
  }
}

/** The selected tab's index: the requested one when it exists and is enabled, else the first enabled tab (-1 if none). */
export function selectedTabIndex(items: ReadonlyArray<{ id: string; disabled?: boolean }>, selectedId: string | undefined): number {
  const requested = items.findIndex(item => item.id === selectedId && !item.disabled);
  return requested >= 0 ? requested : items.findIndex(item => !item.disabled);
}

export type FocusReturnTarget = { readonly isConnected: boolean; focus(options?: FocusOptions): void };

/**
 * Where focus should go when a dialog closes. The browser already returns focus to the opener on a normal close; this
 * covers the cases it does not (the dialog was removed while open, or the opener lost focus to the page body) without
 * taking focus away from an element the screen focused on purpose.
 */
export function focusReturnTarget(opener: FocusReturnTarget | null | undefined, active: unknown, body: unknown, insideDialog: (node: unknown) => boolean): FocusReturnTarget | null {
  if (!opener || !opener.isConnected || active === opener) return null;
  return active == null || active === body || insideDialog(active) ? opener : null;
}
