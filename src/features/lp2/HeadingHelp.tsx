"use client";

import { useId, useState, type ReactNode, type Ref } from "react";

/**
 * A heading with a 「？」 button beside it that opens how its values are counted (#230 B03, UX-05). The definitions
 * stay one press away instead of always shown. An ARIA disclosure, not <details>, so the heading keeps its role
 * (modern-web-guidance `accessibility`): the button names the heading and states aria-expanded, and the panel is
 * labelled by the heading. The panel is `hidden` while closed, so it is neither shown nor read.
 * `topic` names what the panel explains in the button's name (default 数え方). `className` replaces the row's class and `after` is placed after the heading and its button (a panel's link).
 * `headingRef` makes the heading a programmatic focus target (tabIndex -1) for a panel whose pressed control goes away.
 */
export function HeadingHelp({ id, title, name, topic = "数え方", level = 2, testId, className, after, headingRef, children }: {
  id: string; title: ReactNode; name: string; topic?: string; level?: 2 | 3; testId?: string; className?: string; after?: ReactNode; headingRef?: Ref<HTMLHeadingElement>; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const Heading = level === 2 ? "h2" : "h3";
  const head = (
    <div className="lp2-headed">
      <Heading id={id} ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{title}</Heading>
      <button type="button" className="lp2-help-toggle" aria-expanded={open} aria-controls={panel} aria-label={`${name}の${topic}`} onClick={() => setOpen(value => !value)}>？</button>
    </div>
  );
  return (
    <>
      {className || after ? <div className={className}>{head}{after}</div> : head}
      <div id={panel} className="lp2-help" role="group" aria-labelledby={id} hidden={!open} data-testid={testId}>{children}</div>
    </>
  );
}
