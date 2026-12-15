"use client";

import { useId, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { cx } from "./a11y";

export type CardTone = "default" | "quiet" | "attention";

export type CardProps = Omit<ComponentPropsWithoutRef<"section">, "title"> & {
  /** "section" (default) and "article" are named by the title; "div" is a plain surface. */
  as?: "section" | "article" | "div";
  title?: ReactNode;
  /** Heading level of the title; keep it one below the page heading. */
  headingLevel?: 2 | 3 | 4;
  /** Buttons or links beside the title. */
  actions?: ReactNode;
  footer?: ReactNode;
  tone?: CardTone;
};

/** A surface (.lp2-card) with optional header (title + actions) and footer slots. */
export function Card({ as = "section", title, headingLevel = 2, actions, footer, tone = "default", className, children, ...rest }: CardProps) {
  const base = useId();
  const titleId = title ? `${base}-title` : undefined;
  // The tag varies at run time; all three take the same attributes, so type it as one of them.
  const Tag = as as "section";
  const Heading = `h${headingLevel}` as "h2";
  return (
    <Tag
      {...rest}
      className={cx("lp2-card", tone === "quiet" && "lp2-panel-quiet", tone === "attention" && "lp2-panel-attention", className)}
      aria-labelledby={rest["aria-labelledby"] ?? (as === "div" ? undefined : titleId)}
    >
      {(title || actions) && (
        <div className="lp2-card-head">
          {title && <Heading id={titleId}>{title}</Heading>}
          {actions && <div className="lp2-actions">{actions}</div>}
        </div>
      )}
      {children}
      {footer && <div className="lp2-card-foot">{footer}</div>}
    </Tag>
  );
}
