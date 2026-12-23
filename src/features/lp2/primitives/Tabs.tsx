"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cx, selectedTabIndex, tabTargetIndex } from "./a11y";

export type TabItem = { id: string; label: ReactNode; panel: ReactNode; disabled?: boolean };

export type TabsProps = {
  /** The tablist's accessible name (e.g. 「表示の切り替え」). */
  label: string;
  items: readonly TabItem[];
  /** Controlled selection; omit and use defaultSelectedId to let the component keep it. */
  selectedId?: string;
  defaultSelectedId?: string;
  onSelect?(id: string): void;
  /**
   * "automatic" (default): arrows select as they move. "manual": arrows only move focus and Enter/Space selects; use it
   * when showing a panel fetches data or changes the URL.
   */
  activation?: "automatic" | "manual";
  className?: string;
  /** Added to the tablist's .lp2-tablist (its placement on the screen; the tabs keep the shared look). */
  tablistClassName?: string;
  /**
   * true (default): the shown panel is a Tab stop, for panels that start with text. false: for panels that start with
   * their own control (a form), so Shift+Tab from it returns straight to the tabs.
   */
  panelFocusable?: boolean;
};

/**
 * Tabs inside one screen (role="tablist"/"tab"/"tabpanel") with a roving tabIndex: Tab enters the list on the selected tab,
 * ArrowLeft/ArrowRight/Home/End move between tabs. Not for moving between pages; those stay links with aria-current
 * (.lp2-tabs). focusgroup would do the roving for us, but it is Chromium-only, so it is done by hand here.
 */
export function Tabs({ label, items, selectedId, defaultSelectedId, onSelect, activation = "automatic", className, tablistClassName, panelFocusable = true }: TabsProps) {
  const base = useId();
  const [ownSelected, setOwnSelected] = useState(defaultSelectedId);
  const current = selectedTabIndex(items, selectedId ?? ownSelected);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabId = (item: TabItem) => `${base}-tab-${item.id}`;
  const panelId = (item: TabItem) => `${base}-panel-${item.id}`;

  const select = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    if (selectedId === undefined) setOwnSelected(item.id);
    onSelect?.(item.id);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target = tabTargetIndex(event.key, index, items.map(item => Boolean(item.disabled)));
    if (target === null) return;
    event.preventDefault();
    tabs.current[target]?.focus();
    if (activation === "automatic") select(target);
  };

  return (
    <div className={cx("lp2-stack", className)}>
      <div role="tablist" aria-label={label} aria-orientation="horizontal" className={cx("lp2-tablist", tablistClassName)}>
        {items.map((item, index) => (
          <button
            key={item.id}
            ref={element => { tabs.current[index] = element; }}
            type="button"
            role="tab"
            id={tabId(item)}
            aria-selected={index === current}
            aria-disabled={item.disabled || undefined}
            tabIndex={index === current ? 0 : -1}
            onClick={() => select(index)}
            onKeyDown={event => onKeyDown(event, index)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {items.map((item, index) => (
        // No aria-controls on the tabs (no screen reader uses it); each panel is named by its tab.
        <div key={item.id} role="tabpanel" id={panelId(item)} aria-labelledby={tabId(item)} className="lp2-tabpanel" hidden={index !== current} tabIndex={panelFocusable && index === current ? 0 : undefined}>
          {item.panel}
        </div>
      ))}
    </div>
  );
}
