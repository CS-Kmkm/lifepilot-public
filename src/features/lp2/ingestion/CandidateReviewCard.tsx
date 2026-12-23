"use client";
import { useId, useState, type ReactNode } from "react";
import { Button, Card, StatusBadge, cx, notificationTones, type ButtonVariant, type StatusTone } from "../primitives";
import { certaintyLabels, formatReviewValue, isSettled, priorityLabels, reviewActions, reviewGuidance, type Certainty, type ReviewActionKey, type ReviewCandidate } from "./ReviewCandidateModel";

/**
 * #231 B09: one candidate, drawn by the same rules on /records/review and /capture. Status and review reason are a badge with
 * words (never color alone); the source quote is inline, or the whole stored text one disclosure away; every proposed value
 * says whether it is confirmed, estimated or unknown (unknown is 不明, never 0); actions follow the candidate's state.
 * Nothing is applied from here without an action the person takes.
 */
/**
 * disabled and loading keep the button focusable (aria-disabled, the Button primitive's loading contract), so pressing it
 * never drops focus on <body>; id lets the screen return focus to it.
 */
export type CandidateActionHandler = { onAction(): void; label?: string; disabled?: boolean; loading?: boolean; testId?: string; id?: string };
export type CandidateReviewCardProps = {
  candidate: ReviewCandidate;
  /** Test hooks are `${prefix}-candidate`, `-candidate-state`, `-candidate-check`, `-evidence`, `-reasons`, `-fields`, `-guidance`. */
  testIdPrefix?: string;
  /** A screen's own name for one of those hooks (e.g. a list it has always called something else). */
  testIds?: Partial<Record<"evidence" | "reasons" | "fields" | "guidance" | "diff" | "related", string>>;
  headingLevel?: 3 | 4;
  /** Extra data-* attributes for the article (a screen's own hooks). */
  attributes?: Record<`data-${string}`, string>;
  /** Present only when the candidate may join a batch. */
  selection?: { checked: boolean; disabled?: boolean; onChange(checked: boolean): void };
  /** The screen's handlers; only those the candidate's state allows are shown (see reviewActions). */
  actions?: Partial<Record<ReviewActionKey, CandidateActionHandler>>;
  /** Shows the guidance for a candidate to decide one by one; off where the open review already explains it. */
  guidance?: boolean;
  renderLink?(href: string, label: ReactNode): ReactNode;
  /** The screen's own review steps (correction form, diff, undo), below the shared summary. */
  children?: ReactNode;
  /** An id for the article, which can then take focus (tabIndex -1): the screen moves focus here after the card changed. */
  anchorId?: string;
};

const actionLabels: Readonly<Record<ReviewActionKey, string>> = { open: "内容を確認", confirm: "反映する", edit: "確認・修正", reject: "反映を中止", undo: "反映を取り消す", retry: "再処理" };
const actionVariants: Partial<Record<ReviewActionKey, ButtonVariant>> = { confirm: "primary" };
const certaintyTones: Readonly<Record<Certainty, StatusTone>> = { confirmed: "success", estimated: "info", unknown: "warning" };

/** The status badge's tone: what is settled, failed, or waiting and how urgently. */
export function reviewStatusTone(c: Pick<ReviewCandidate, "status" | "priority">): StatusTone {
  if (c.status === "applied" || c.status === "reconciled") return "success";
  if (c.status === "rejected") return "neutral";
  if (c.status === "failed" || c.priority === "conflict") return "danger";
  return c.priority === "clear" ? "info" : "warning";
}

/** The status badge and, for a candidate to decide one by one, its priority badge. */
export function CandidateBadges({ candidate: c, stateTestId }: { candidate: ReviewCandidate; stateTestId?: string }) {
  return <>
    <StatusBadge tone={reviewStatusTone(c)}><span data-testid={stateTestId}>{c.statusLabel}</span></StatusBadge>
    {!isSettled(c.status) && c.priority !== "clear" && <StatusBadge tone={c.priority === "conflict" ? "danger" : "warning"} announceTone>{priorityLabels[c.priority]}</StatusBadge>}
  </>;
}

/** The status and priority badges with where the candidate came from: the shared line, also used inside an open review. */
export function CandidateStatusLine({ candidate: c, stateTestId, children }: { candidate: ReviewCandidate; stateTestId?: string; children?: ReactNode }) {
  return <p className="lp2-headed" data-priority={c.priority}>
    <CandidateBadges candidate={c} stateTestId={stateTestId}/>
    <span>{c.provenance}{children}</span>
  </p>;
}

/**
 * The whole stored source text, one press away. A button rather than <details>, so a list inside a disclosure (the history
 * of every received item) keeps a single summary of its own.
 */
function RawEvidence({ text, testId }: { text: string; testId: string }) {
  const [open, setOpen] = useState(false), id = useId();
  return <div className="lp2-stack" data-testid={testId} data-open={open ? "true" : "false"}>
    <div><Button size="sm" variant="quiet" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(o => !o)}>{open ? "原文（根拠）を閉じる" : "原文（根拠）を表示"}</Button></div>
    {open && <pre id={id} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{text}</pre>}
  </div>;
}

/**
 * The fixed guidance for a candidate to decide by hand, styled as a notification but not a live region (#231 B05/B06): it is
 * part of the card, not news, so a list of conflicts never mounts several alerts at once.
 */
export function ReviewGuidance({ priority, testId }: { priority: Exclude<ReviewCandidate["priority"], "clear" | "settled">; testId?: string }) {
  const tone = notificationTones[priority === "conflict" ? "warning" : "info"];
  return <div className={cx("lp2-notice lp2-notification", tone.className)} data-tone={priority === "conflict" ? "warning" : "info"} data-testid={testId}>
    <span className="lp2-notification-mark" aria-hidden="true">{tone.mark}</span>
    <div className="lp2-notification-body"><div className="lp2-notification-message"><span className="lp2-visually-hidden">{tone.toneLabel}：</span><div>{reviewGuidance[priority]}</div></div></div>
  </div>;
}

/** Proposed values with their certainty, each said in words beside the value. */
export function CandidateFields({ candidate, testId }: { candidate: ReviewCandidate; testId?: string }) {
  if (!candidate.fields.length) return null;
  return <dl className="lp2-stack" data-testid={testId} style={{ margin: 0 }}>
    {candidate.fields.map(f => <div key={f.key} className="lp2-headed" data-field={f.key} data-certainty={f.certainty}>
      <dt>{f.label}</dt>
      <dd style={{ margin: 0 }}><span data-value={f.value === null ? "unknown" : String(f.value)}>{formatReviewValue(f)}</span> <StatusBadge tone={certaintyTones[f.certainty]}>{certaintyLabels[f.certainty]}</StatusBadge></dd>
    </div>)}
  </dl>;
}

const plainLink = (href: string, label: ReactNode) => <a href={href}>{label}</a>;

export function CandidateReviewCard({ candidate: c, testIdPrefix = "review", testIds = {}, headingLevel = 3, attributes, selection, actions = {}, guidance = true, renderLink = plainLink, children, anchorId }: CandidateReviewCardProps) {
  const id = (name: string) => testIds[name as keyof typeof testIds] ?? `${testIdPrefix}-${name}`;
  const settled = isSettled(c.status), guide = guidance && !settled && c.priority !== "clear" && c.priority !== "settled" ? c.priority : null;
  const shown = reviewActions(c).filter(key => actions[key]);
  return <Card as="article" title={c.title} headingLevel={headingLevel} tone={!settled && c.priority === "conflict" ? "attention" : "default"} className="lp2-stack"
    style={{ overflowWrap: "anywhere" }} {...(anchorId ? { id: anchorId, tabIndex: -1 } : {})} data-testid={id("candidate")} data-origin={c.origin} data-status={c.status} data-priority={c.priority} data-batchable={selection ? "true" : "false"} {...attributes}>
    {selection && <label className="lp2-headed"><input type="checkbox" data-testid={id("candidate-check")} checked={selection.checked} disabled={selection.disabled} onChange={e => selection.onChange(e.target.checked)}/> まとめて反映に選ぶ<span className="lp2-visually-hidden">：{c.title}</span></label>}
    <CandidateStatusLine candidate={c} stateTestId={id("candidate-state")}/>
    {c.reasons.length > 0 && <ul data-testid={id("reasons")}>{c.reasons.map((r, i) => <li key={`${r.code}-${i}`} data-code={r.code}>{r.text}</li>)}</ul>}
    {guide && <ReviewGuidance priority={guide} testId={id("guidance")}/>}
    {c.evidence.length > 0
      ? <blockquote data-testid={id("evidence")} style={{ margin: 0, overflowWrap: "anywhere" }}>{c.evidence.map(s => `「${s.quote}」`).join(" ")}</blockquote>
      : c.rawText && <RawEvidence text={c.rawText} testId={id("evidence")}/>}
    <CandidateFields candidate={c} testId={id("fields")}/>
    {c.diff && <div className="lp2-stack" data-testid={id("diff")}>{headingLevel === 3 ? <h4>反映される内容</h4> : <h5>反映される内容</h5>}<ul>{c.diff.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
    {c.related.length > 0 && <ul data-testid={id("related")}>{c.related.map(r => <li key={`${r.relation}-${r.id}`} data-relation={r.relation}>{r.href ? renderLink(r.href, r.label) : r.label}</li>)}</ul>}
    {children}
    {shown.length > 0 && <div className="lp2-actions">{shown.map(key => { const a = actions[key]!;
      return <Button key={key} id={a.id} variant={actionVariants[key]} data-testid={a.testId} data-action={key} aria-disabled={a.disabled || undefined} loading={a.loading} onClick={a.onAction}>{a.label ?? actionLabels[key]}</Button>; })}</div>}
  </Card>;
}
