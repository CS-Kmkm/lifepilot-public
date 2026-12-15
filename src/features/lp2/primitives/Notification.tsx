"use client";

import type { ReactNode, RefObject } from "react";
import { cx } from "./a11y";
import { Button } from "./Button";

export type NotificationTone = "info" | "success" | "warning" | "error";

/** status (polite) for information and success; alert (assertive) only for warnings and errors that block safe progress. */
export function notificationRole(tone: NotificationTone): "status" | "alert" {
  return tone === "warning" || tone === "error" ? "alert" : "status";
}

export const notificationTones: Readonly<Record<NotificationTone, { mark: string; className?: string; toneLabel: string }>> = {
  info: { mark: "i", toneLabel: "お知らせ" },
  success: { mark: "✓", className: "lp2-success", toneLabel: "完了" },
  warning: { mark: "!", className: "lp2-warn", toneLabel: "注意" },
  error: { mark: "×", className: "lp2-notice-error", toneLabel: "エラー" },
};

export type NotificationProps = {
  tone?: NotificationTone;
  title?: ReactNode;
  children: ReactNode;
  /** A shortcut to an action that is also available elsewhere on the screen (再試行, 元に戻す). */
  action?: { label: string; onAction(): void };
  /** Shows a 閉じる button; the screen removes the notification. */
  onDismiss?(): void;
  dismissLabel?: string;
  /** Where focus goes after 閉じる (the control that caused the notification), so focus is not dropped on <body>. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
};

/**
 * An inline banner on the .lp2-notice styles. Only the message is the live region, so the buttons are not read out with
 * it. A live region is announced reliably only when it changes after it is on the page: keep a persistent container
 * (like the shell's saved region) and render the notification into it rather than mounting both at once.
 */
export function Notification({ tone = "info", title, children, action, onDismiss, dismissLabel = "閉じる", returnFocusRef, className }: NotificationProps) {
  const meta = notificationTones[tone];
  return (
    <div className={cx("lp2-notice lp2-notification", meta.className, className)} data-tone={tone}>
      <span className="lp2-notification-mark" aria-hidden="true">{meta.mark}</span>
      <div className="lp2-notification-body">
        <div role={notificationRole(tone)} className="lp2-notification-message">
          <span className="lp2-visually-hidden">{meta.toneLabel}：</span>
          {title && <p className="lp2-notification-title">{title}</p>}
          <div>{children}</div>
        </div>
        {action && (
          <div className="lp2-actions">
            <Button size="sm" variant={tone === "error" ? "danger" : "secondary"} onClick={action.onAction}>{action.label}</Button>
          </div>
        )}
      </div>
      {onDismiss && (
        <Button variant="quiet" size="sm" className="lp2-notification-dismiss" onClick={() => { onDismiss(); returnFocusRef?.current?.focus(); }}>
          {dismissLabel}
        </Button>
      )}
    </div>
  );
}
