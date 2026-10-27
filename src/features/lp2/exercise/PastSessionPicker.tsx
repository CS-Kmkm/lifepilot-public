"use client";

import { useMemo, useState } from "react";
import { describeTime } from "../drafts";
import { formatPeriod } from "../model";
import { usePaged } from "../wardrobe/hooks";
import { newestFirst, pastSessionsUrl, pastWindow, pastWindowDays, type ExerciseEntry, type ExerciseEntryList } from "./exerciseApi";
import { focusLater } from "./parts";

const shape = (page: ExerciseEntryList) => ({ items: page.items, total: page.total, cursor: page.has_more ? page.next_cursor : null });
const idOf = (entry: ExerciseEntry) => entry.id;

/**
 * 2026-10-27 「記録Xと同じ」: one past session, chosen from windows read newest first, fills the title and items of the
 * session form. Nothing is read until the disclosure is opened, older windows load only when asked, and nothing is saved
 * here: the form's own save sends exercise.session.create as usual. onCopy answers whether the form took the copy.
 */
export function PastSessionPicker({ id, today, tz, disabled, onCopy }: { id: string; today: string; tz: string; disabled: boolean; onCopy(entry: ExerciseEntry): boolean }) {
  const [open, setOpen] = useState(false);
  const [windows, setWindows] = useState(1);
  const [chosen, setChosen] = useState<ExerciseEntry | null>(null);
  const [error, setError] = useState("");
  const copy = () => {
    if (!chosen) { setError("写す実績を選んでください。"); focusLater(`${id}-error`); return; }
    setError("");
    if (onCopy(chosen)) setOpen(false);
  };
  return (
    <details className="lp2-exercise-disclosure" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>過去の実績と同じ内容にする（任意）</summary>
      {open && (
        <fieldset className="lp2-fieldset lp2-stack" disabled={disabled} data-testid="past-sessions">
          <legend>写す実績</legend>
          <p className="lp2-hint">選んだ実績の内容と種目を、この入力欄に写します。時間・領域・メモは写しません。写した後も書き換えられ、「実績を保存」を押すまで記録されません。</p>
          {Array.from({ length: windows }, (_, index) => (
            <PastWindow key={index} id={id} period={pastWindow(today, index)} tz={tz} chosen={chosen} invalid={!!error} onChoose={entry => { setChosen(entry); setError(""); }} />
          ))}
          <div><button type="button" className="lp2-button lp2-quiet" onClick={() => setWindows(count => count + 1)}>さらに前の{pastWindowDays}日を読み込む</button></div>
          {error && <p id={`${id}-error`} tabIndex={-1} className="lp2-error" role="alert">{error}</p>}
          <div><button type="button" className="lp2-button" onClick={copy}>選んだ実績の内容を写す</button></div>
        </fieldset>
      )}
    </details>
  );
}

/** The active sessions of one window, newest day first; a window larger than one page continues only when asked. */
function PastWindow({ id, period, tz, chosen, invalid, onChoose }: {
  id: string; period: { from: string; to: string }; tz: string; chosen: ExerciseEntry | null; invalid: boolean; onChoose(entry: ExerciseEntry): void;
}) {
  const list = usePaged<ExerciseEntryList, ExerciseEntry>(pastSessionsUrl(period, tz), shape, idOf);
  const shown = useMemo(() => newestFirst(list.items), [list.items]);
  const label = formatPeriod(period.from, period.to);
  if (list.loading) return <p role="status" className="lp2-muted">{label}の実績を読み込んでいます…</p>;
  if (list.failure) return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{list.failure.kind === "unauthenticated" ? "ログインすると、過去の実績を読み込みます。" : list.failure.kind === "rejected" ? list.failure.message : `${label}の実績を読み込めませんでした。`}</p>
      <div><button type="button" className="lp2-button" onClick={list.reload}>もう一度読み込む</button></div>
    </div>
  );
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="past-window">
      <p className="lp2-hint">{label}の実績{list.total === null ? "" : `${list.total}件`}（日付の新しい順）</p>
      {shown.length === 0 ? <p className="lp2-empty">この期間の実績はありません。</p> : (
        <ul className="lp2-exercise-options">
          {shown.map(entry => (
            <li key={entry.id}>
              <label htmlFor={`${id}-${entry.id}`} className="lp2-exercise-option">
                <input id={`${id}-${entry.id}`} type="radio" name={id} checked={chosen?.id === entry.id} onChange={() => onChoose(entry)} aria-describedby={invalid ? `${id}-error` : undefined} />
                <span className="lp2-exercise-option-text">
                  <strong>{entry.title ?? "（内容なし）"}</strong>
                  <span className="lp2-hint">{describeTime(entry.time)}</span>
                  <span className="lp2-hint">種目{entry.items.length}件: {entry.items.slice(0, 3).map(item => item.name).join("、")}{entry.items.length > 3 ? " ほか" : ""}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {list.hasMore && <>
        <p className="lp2-hint">この期間は1回で読み込める件数を超えています。続きを読み込むと、間の日付の実績が加わることがあります。</p>
        <div><button type="button" className="lp2-button" disabled={list.busy} onClick={() => void list.more()}>{list.busy ? "読み込んでいます…" : "この期間の続きを読み込む"}</button></div>
      </>}
      {list.error && <p role="alert" className="lp2-error">{list.error}</p>}
    </div>
  );
}
