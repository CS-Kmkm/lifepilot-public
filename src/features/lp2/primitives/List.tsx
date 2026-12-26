import type { ComponentPropsWithoutRef, Key, ReactNode } from "react";
import { cx } from "./a11y";

export type ListVariant = "divided" | "plain";

export type ListProps<T> = Omit<ComponentPropsWithoutRef<"ul">, "children"> & {
  items: readonly T[];
  /** A stable key per item (its record id), never the index of a list that can change. */
  itemKey(item: T, index: number): Key;
  renderItem(item: T, index: number): ReactNode;
  /** Shown instead of an empty <ul> (say what is missing and where to add it). Nothing is rendered when omitted. */
  empty?: ReactNode;
  /** divided (default): rows separated by a rule (.lp2-list). plain: no layout of its own; the screen's class lays it out. */
  variant?: ListVariant;
  itemClassName?: string | ((item: T, index: number) => string | undefined);
};

/**
 * A list of records or choices (#231 B06): one <ul> with a <li> per item, so screen readers announce the count, and an
 * empty state in words instead of an empty list. Rows hold their own links and buttons; the list adds no roles or keys.
 */
export function List<T>({ items, itemKey, renderItem, empty, variant = "divided", itemClassName, className, ...props }: ListProps<T>) {
  if (!items.length) return <>{empty ?? null}</>;
  return (
    <ul {...props} className={cx(variant === "divided" && "lp2-list", className) || undefined}>
      {items.map((item, index) => (
        <li key={itemKey(item, index)} className={(typeof itemClassName === "function" ? itemClassName(item, index) : itemClassName) || undefined}>{renderItem(item, index)}</li>
      ))}
    </ul>
  );
}
