import type { ReactNode } from "react";
import { cx } from "./a11y";

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

/** Each tone's mark (a distinct shape, so the tone is never color alone), class and spoken tone word. */
export const statusTones: Readonly<Record<StatusTone, { mark: string; className: string; toneLabel: string }>> = {
  neutral: { mark: "•", className: "lp2-badge-neutral", toneLabel: "状態" },
  info: { mark: "i", className: "lp2-badge-info", toneLabel: "お知らせ" },
  success: { mark: "✓", className: "lp2-badge-ok", toneLabel: "完了" },
  warning: { mark: "!", className: "lp2-badge-warn", toneLabel: "注意" },
  danger: { mark: "×", className: "lp2-badge-off", toneLabel: "問題あり" },
};

export type StatusBadgeProps = {
  tone?: StatusTone;
  /** The status in words (「保存済み」「確認待ち」). Required: the mark and color only support it. */
  children: ReactNode;
  /** Also read the tone word before the label (e.g. 「注意：」) when the label alone does not say it. */
  announceTone?: boolean;
  className?: string;
};

/** A small status label: mark + text, on the existing .lp2-badge colors. */
export function StatusBadge({ tone = "neutral", children, announceTone = false, className }: StatusBadgeProps) {
  const meta = statusTones[tone];
  return (
    <span className={cx("lp2-badge lp2-status-badge", meta.className, className)} data-tone={tone}>
      <span className="lp2-badge-mark" aria-hidden="true">{meta.mark}</span>
      {announceTone && <span className="lp2-visually-hidden">{meta.toneLabel}：</span>}
      <span>{children}</span>
    </span>
  );
}
