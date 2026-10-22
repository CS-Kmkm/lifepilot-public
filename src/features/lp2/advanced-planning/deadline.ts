import { defaultTimezone, formatDate, isLocalDate } from "../model";
import { canonicalZone, isValidTimezone, resolveLocalTime, splitZoned } from "../zoned";
import type { PlanningDeadline } from "./planningApi";
import type { Errors } from "./values";

// Procedure deadlines: none, a date, an instant in an IANA zone, or known to exist but unknown.
// An instant is a wall time the person typed with the offset its zone really has then; a wall time
// skipped by a transition is refused and a repeated one is chosen explicitly. No time is invented:
// a date deadline never becomes midnight.
export type DeadlineKind = PlanningDeadline["kind"];
export const deadlineKinds: DeadlineKind[] = ["none", "date", "instant", "unknown"];
export const deadlineKindLabels: Record<DeadlineKind, string> = { none: "期限なし", date: "日付まで", instant: "日時まで", unknown: "期限はあるが不明" };
export type Occurrence = "" | "earlier" | "later";
export interface DeadlineDraft { kind: DeadlineKind; date: string; localDate: string; localTime: string; timezone: string; occurrence: Occurrence }

export const emptyDeadline = (timezone = defaultTimezone): DeadlineDraft => ({ kind: "none", date: "", localDate: "", localTime: "", timezone, occurrence: "" });
/** A stored deadline as a draft; a stored repeated wall time keeps the occurrence its own offset chose. */
export function draftFromDeadline(deadline: PlanningDeadline): DeadlineDraft {
  const draft = emptyDeadline();
  if (deadline.kind === "date") return { ...draft, kind: "date", date: deadline.due_on };
  if (deadline.kind !== "instant") return { ...draft, kind: deadline.kind };
  const { date, time } = splitZoned(deadline.due_at), resolved = resolveLocalTime(date, time, deadline.timezone);
  const occurrence: Occurrence = resolved.kind !== "ambiguous" ? "" : Date.parse(deadline.due_at) === Date.parse(resolved.earlier) ? "earlier" : Date.parse(deadline.due_at) === Date.parse(resolved.later) ? "later" : "";
  return { ...draft, kind: "instant", localDate: date, localTime: time, timezone: deadline.timezone, occurrence };
}
/** The deadline input the Commands accept, or the errors that keep it from being sent. */
export function buildDeadline(draft: DeadlineDraft, errors: Errors): PlanningDeadline | null {
  switch (draft.kind) {
    case "none": return { kind: "none" };
    case "unknown": return { kind: "unknown" };
    case "date":
      if (!isLocalDate(draft.date)) { errors.deadline = "期限の日付を入力してください。"; return null; }
      return { kind: "date", due_on: draft.date };
    case "instant": {
      if (!isValidTimezone(draft.timezone)) { errors.deadlineZone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。"; return null; }
      if (!isLocalDate(draft.localDate) || !draft.localTime) { errors.deadline = "期限の日付と時刻を入力してください。"; return null; }
      const resolved = resolveLocalTime(draft.localDate, draft.localTime, draft.timezone);
      if (resolved.kind === "invalid") { errors.deadline = "期限の日付と時刻を確認してください。"; return null; }
      if (resolved.kind === "nonexistent") { errors.deadline = "この時刻は、このタイムゾーンでは時刻の切替で存在しません。別の時刻を入力してください。"; return null; }
      if (resolved.kind === "exact") return { kind: "instant", due_at: resolved.value, timezone: draft.timezone };
      if (!draft.occurrence) { errors.deadline = "この時刻はこのタイムゾーンで2回あります。早い方か遅い方を選んでください。"; return null; }
      return { kind: "instant", due_at: draft.occurrence === "earlier" ? resolved.earlier : resolved.later, timezone: draft.timezone };
    }
  }
}
/** The repeated occurrences of the typed wall time, when it is repeated in the zone. */
export function deadlineAmbiguity(draft: DeadlineDraft): { earlier: string; later: string } | null {
  if (draft.kind !== "instant") return null;
  const resolved = resolveLocalTime(draft.localDate, draft.localTime, draft.timezone);
  return resolved.kind === "ambiguous" ? { earlier: resolved.earlier, later: resolved.later } : null;
}
export function describeDeadline(deadline: PlanningDeadline): string {
  switch (deadline.kind) {
    case "none": return "期限なし";
    case "unknown": return "期限はあるが日付は不明";
    case "date": return `${formatDate(deadline.due_on)}まで（時刻なし）`;
    case "instant": {
      const { date, time, offset } = splitZoned(deadline.due_at);
      return `${formatDate(date)} ${time}まで（${deadline.timezone}、UTC${offset === "Z" ? "+00:00" : offset}）`;
    }
  }
}
/** Same facts: the kind, the date, or the instant and its canonical zone. Display text is not compared. */
export function sameDeadline(a: PlanningDeadline, b: PlanningDeadline): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "date" && b.kind === "date") return a.due_on === b.due_on;
  if (a.kind === "instant" && b.kind === "instant") return Date.parse(a.due_at) === Date.parse(b.due_at) && canonicalZone(a.timezone) === canonicalZone(b.timezone);
  return true;
}
