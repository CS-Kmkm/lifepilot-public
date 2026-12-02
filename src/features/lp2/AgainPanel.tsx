"use client";

import { useLayoutEffect, useState, type FormEvent, type RefObject } from "react";
import type { CommandResult } from "./api";
import { CommandStatus } from "./fields";
import { useCommand } from "./hooks";
import { detailHref, domainText, formatDate, formatMinutes, type ViewState } from "./model";
import { againCommand, againLinks, againParam, againTime, type AgainSource } from "./rerecord";
import { confirmDiscard, GuardedLink as Link, useShell, useUnsaved, type SavedNotice } from "./Shell";
import { sessionHref, workspaceHref } from "./work-learning/sessions";
import { splitZoned } from "./zoned";

const kindNames: Record<AgainSource["type"], string> = { activity: "活動", work: "仕事", learning: "学習" };

/** Where 「変えて記録」 opens the entry screen filled with the earlier record (?again=<id>). */
export function againEntryHref(source: { type: "activity" | "work" | "learning" | "purchase"; id: string }, tz: string, returnTo: string | null): string {
  if (source.type === "work" || source.type === "learning") return workspaceHref(source.type, tz, { [againParam]: source.id });
  const path = source.type === "purchase" ? "/records/purchase/new" : "/records/new";
  return `${path}?${new URLSearchParams({ tz, [againParam]: source.id, ...(returnTo ? { return: returnTo } : {}) })}`;
}

/** The earlier time as it will be saved today, in words. */
function timeText(source: AgainSource): string {
  const time = source.time;
  if (time.kind === "unknown") return "時間不明（前回も不明）";
  if (time.kind === "duration") return `前回 ${formatMinutes(time.duration_minutes)}`;
  const start = splitZoned(time.start), end = splitZoned(time.end);
  const days = Math.round((Date.parse(`${end.date}T00:00:00Z`) - Date.parse(`${start.date}T00:00:00Z`)) / 86_400_000);
  return `${start.time}〜${days > 0 ? `${days === 1 ? "翌日" : `${days}日後`} ` : ""}${end.time}（${time.timezone}、前回と同じ時刻）`;
}

/**
 * One earlier Activity, work or learning session saved again as a new record dated today (#212), with one 保存. Only
 * the minutes of a duration can be changed here; anything else is changed on the entry screen (「変えて記録」).
 * The earlier record is not changed. After the save the shell shows its notice with a link to the new record.
 */
export function RerecordPanel({ source: selected, today, state, here, idPrefix, onSaved, onCancel, canDismissRef }: {
  source: AgainSource; today: string; state: ViewState; here: string; idPrefix: string;
  /** Called once after the new record is saved and the shell's notice is set. */
  onSaved(): void;
  onCancel?: () => void;
  canDismissRef?: RefObject<(() => boolean) | null>;
}) {
  const { announceSaved } = useShell();
  const command = useCommand();
  const [source] = useState(selected);
  const initialMinutes = source.time.kind === "duration" ? String(source.time.duration_minutes) : "";
  const [minutes, setMinutes] = useState(initialMinutes);
  const [error, setError] = useState("");
  const done = command.phase.kind === "done";
  const locked = command.locked || done;
  const dirty = !done && minutes !== initialMinutes;
  useUnsaved(dirty);
  useLayoutEffect(() => {
    if (!canDismissRef) return;
    canDismissRef.current = () => !command.locked && confirmDiscard(dirty);
    return () => { canDismissRef.current = null; };
  }, [canDismissRef, command.locked, dirty]);
  const links = againLinks(source);
  const minutesId = `${idPrefix}-minutes`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const time = againTime(source.time, today, minutes);
    if (!time.ok) {
      setError(time.errors.minutes ?? time.errors.start ?? "時間を確認してください。");
      if (time.errors.minutes) requestAnimationFrame(() => document.getElementById(minutesId)?.focus());
      return;
    }
    setError("");
    const { kind, build } = againCommand(source, time.value);
    void command.send(kind, build, result => {
      const value = result as CommandResult & { work_id?: string; learning_id?: string };
      const notice: SavedNotice = { label: `「${source.title}」を開く`, href: savedHref(source, value, state, here) };
      announceSaved(notice, "here");
      onSaved();
    });
  };
  return (
    <form className="lp2-stack lp2-again" onSubmit={submit} noValidate data-testid="again-panel" aria-label={`「${source.title}」を同じ内容で記録`}>
      <dl className="lp2-facts lp2-again-facts">
        <div><dt>内容</dt><dd>{source.title}（{kindNames[source.type]}）</dd></div>
        <div><dt>日付</dt><dd>今日（{formatDate(today)}）</dd></div>
        <div><dt>時間</dt><dd>{timeText(source)}</dd></div>
        <div><dt>領域</dt><dd>{domainText(source.domains)}</dd></div>
        {links.map(link => <div key={link.label}><dt>{link.label}</dt><dd>{link.pick.title}</dd></div>)}
      </dl>
      {source.time.kind === "duration" && (
        <div className="lp2-field lp2-again-minutes">
          <label htmlFor={minutesId}>長さ（分）</label>
          <input id={minutesId} type="text" inputMode="numeric" autoComplete="off" value={minutes} disabled={locked} onChange={event => setMinutes(event.target.value)}
            aria-invalid={!!error} aria-describedby={error ? `${minutesId}-error` : undefined} />
        </div>
      )}
      {error && <p id={`${minutesId}-error`} role="alert" className="lp2-error">{error}</p>}
      {source.type !== "activity" && <p className="lp2-hint">結果・理解のメモと進捗は引き継ぎません。</p>}
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>保存</button>
        <Link href={againEntryHref(source, state.tz, here)} className="lp2-button lp2-quiet">変えて記録</Link>
        {onCancel && <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>やめる</button>}
      </div>
    </form>
  );
}

/** The new record's own page, opened from the shell's notice. */
function savedHref(source: AgainSource, result: CommandResult & { work_id?: string; learning_id?: string }, state: ViewState, here: string): string {
  if (source.type === "work" && result.work_id) return sessionHref("work", result.work_id, state.tz, here);
  if (source.type === "learning" && result.learning_id) return sessionHref("learning", result.learning_id, state.tz, here);
  return result.activity_id ? detailHref("activity", result.activity_id, state, here) : `/records?${new URLSearchParams({ tz: state.tz })}`;
}
