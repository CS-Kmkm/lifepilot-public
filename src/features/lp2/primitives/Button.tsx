"use client";

import type { ComponentPropsWithRef } from "react";
import { cx } from "./a11y";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";
export type ButtonSize = "sm" | "md";

export type ButtonProps = Omit<ComponentPropsWithRef<"button">, "type"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Busy with the action: aria-busy, a spinner and (optionally) loadingLabel; clicks are ignored but focus stays. */
  loading?: boolean;
  /** Text shown instead of the children while loading (e.g. 「保存しています…」). */
  loadingLabel?: string;
  /** Defaults to "button"; a form's primary action passes "submit". */
  type?: "button" | "submit" | "reset";
};

/** The existing .lp2-button classes for a variant and size, so primitive and hand-written buttons look the same. */
export function buttonClassName({ variant = "secondary", size = "md", className }: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {}): string {
  return cx("lp2-button", variant === "primary" && "lp2-primary", variant === "quiet" && "lp2-quiet", variant === "danger" && "lp2-danger", size === "sm" && "lp2-button-sm", className);
}

/**
 * A native button. Loading keeps the button focusable (aria-disabled, not disabled) so focus is not lost mid-action, and
 * shows a spinner shape and text besides the state, never color alone.
 */
export function Button({ variant, size, loading = false, loadingLabel, type = "button", className, children, onClick, ...rest }: ButtonProps) {
  const unavailable = loading || rest["aria-disabled"] === true || rest["aria-disabled"] === "true";
  return (
    <button
      {...rest}
      type={type}
      className={buttonClassName({ variant, size, className })}
      aria-busy={loading || undefined}
      aria-disabled={unavailable || undefined}
      onClick={event => {
        // A loading or aria-disabled submit button must not post the form (again).
        if (unavailable) { event.preventDefault(); return; }
        onClick?.(event);
      }}
    >
      {loading && <span className="lp2-spinner" aria-hidden="true" />}
      {loading && loadingLabel ? loadingLabel : children}
      {loading && !loadingLabel && <span className="lp2-visually-hidden">（処理中）</span>}
    </button>
  );
}
