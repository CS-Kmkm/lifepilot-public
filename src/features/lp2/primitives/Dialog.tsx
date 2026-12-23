"use client";

import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode, type RefObject, type SyntheticEvent } from "react";
import { cx, focusReturnTarget } from "./a11y";
import { Button } from "./Button";

export type DialogProps = {
  /** The source of truth: a close the screen does not take (open is still true after onClose) is undone, and the dialog
      shows again with its content kept (a repeated Esc that the browser no longer lets onCancel refuse, for example). */
  open: boolean;
  /** Called after the dialog closed by any route (close button, Esc, form method="dialog", light dismiss). returnValue is
      the submitting button's value, or "" when dismissed without choosing. */
  onClose(returnValue: string): void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** Actions row. A <form method="dialog"> with valued buttons closes the dialog natively and reports the value. */
  footer?: ReactNode;
  /** "closerequest" (default): Esc and the back gesture. "any": also a click on the backdrop. "none": only the screen's
      own buttons; still keep an unsaved-changes guard in onCancel, because browsers without closedby close on Esc. */
  closedBy?: "any" | "closerequest" | "none";
  /** Fired before an Esc/close-request close; call event.preventDefault() to keep the dialog open (say why on screen). */
  onCancel?(event: SyntheticEvent<HTMLDialogElement>): void;
  /** Focused when the dialog opens; give the safe choice (キャンセル) in a destructive confirmation. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  closeLabel?: string;
  hideCloseButton?: boolean;
  className?: string;
  /** data-testid of the <dialog>. */
  testId?: string;
};

type ClosableDialog = HTMLDialogElement & { requestClose?: () => void };

/** Sends focus back to the element that opened the dialog when the browser did not (see focusReturnTarget). */
function returnFocus(opener: RefObject<HTMLElement | null>, dialog: HTMLDialogElement) {
  const target = focusReturnTarget(opener.current, document.activeElement, document.body, node => node instanceof Node && dialog.contains(node));
  opener.current = null;
  target?.focus();
}

const outside = (event: PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
  const box = dialog.getBoundingClientRect();
  return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
};

/**
 * A native modal <dialog> opened with showModal(): the browser makes the page inert, keeps focus inside, handles Esc and
 * returns focus to the opener. No role="dialog", aria-modal or focus trap is added on top (modern-web-guidance: dialog).
 * Render it inside the .lp2 shell so its tokens and styles apply in the top layer.
 */
export function Dialog({ open, onClose, title, description, children, footer, closedBy = "closerequest", onCancel, initialFocusRef, closeLabel = "閉じる", hideCloseButton = false, className, testId }: DialogProps) {
  const ref = useRef<ClosableDialog>(null);
  // Counts native closes, so the open effect runs again after each one and restores a dialog the screen keeps open.
  const [closes, setCloses] = useState(0);
  const opener = useRef<HTMLElement | null>(null);
  const pressedOutside = useRef(false);
  const base = useId();
  const titleId = `${base}-title`;
  const descriptionId = description ? `${base}-description` : undefined;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
      initialFocusRef?.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, initialFocusRef, closes]);

  // A dialog the screen unmounts while open leaves the top layer with no native focus return (focus falls to <body>);
  // send it back to the opener. The isConnected check skips Strict Mode's simulated unmount, where the dialog stays open.
  useEffect(() => {
    const dialog = ref.current;
    return () => {
      if (dialog && !dialog.isConnected) returnFocus(opener, dialog);
    };
  }, []);

  const handleClose = () => {
    const dialog = ref.current;
    if (!dialog) return;
    const value = dialog.returnValue;
    // Esc sets no value and browsers differ on clearing the old one, so reset it for the next opening.
    dialog.returnValue = "";
    returnFocus(opener, dialog);
    onClose(value);
    setCloses(count => count + 1);
  };
  const requestClose = () => {
    const dialog = ref.current;
    if (!dialog) return;
    // requestClose() fires cancel first, so an unsaved-changes guard in onCancel also covers the close button.
    if (typeof dialog.requestClose === "function") {
      dialog.requestClose();
    } else {
      const cancelEvent = new Event("cancel", { cancelable: true });
      if (dialog.dispatchEvent(cancelEvent)) dialog.close();
    }
  };
  // closedby="any" is not in every browser yet (Safari): emulate the backdrop click there. A press and release both
  // outside the box are required, so a text selection that ends on the backdrop does not close it.
  const emulateLightDismiss = closedBy === "any" && typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype);

  return (
    <dialog
      ref={ref}
      className={cx("lp2-dialog", className)}
      data-testid={testId}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      {...{ closedby: closedBy }}
      onCancel={onCancel}
      onClose={handleClose}
      onPointerDown={emulateLightDismiss ? event => { pressedOutside.current = outside(event, event.currentTarget); } : undefined}
      onPointerUp={emulateLightDismiss ? event => { if (pressedOutside.current && outside(event, event.currentTarget)) requestClose(); pressedOutside.current = false; } : undefined}
    >
      <div className="lp2-dialog-head">
        <div>
          <h2 id={titleId}>{title}</h2>
          {description && <p id={descriptionId} className="lp2-dialog-description">{description}</p>}
        </div>
        {!hideCloseButton && <Button variant="quiet" size="sm" onClick={requestClose}>{closeLabel}</Button>}
      </div>
      {children && <div className="lp2-dialog-body">{children}</div>}
      {footer && <div className="lp2-dialog-foot">{footer}</div>}
    </dialog>
  );
}
