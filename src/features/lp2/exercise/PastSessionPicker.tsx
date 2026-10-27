"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDate, formatPeriod } from "../model";
import { usePaged } from "../wardrobe/hooks";
import { listedDate, newestFirst, pastSessionsUrl, pastWindow, pastWindowDays, sessionTimeText, type ExerciseEntry, type ExerciseEntryList } from "./exerciseApi";
import { focusLater } from "./parts";

const shape = (page: ExerciseEntryList) => ({ items: page.items, total: page.total, cursor: page.has_more ? page.next_cursor : null });
const idOf = (entry: ExerciseEntry) => entry.id;

/**
 * 2026-10-27 「記録Xと同じ」: one past confirmed session, chosen from windows read newest first, fills the title and items
 * of the session form. Nothing is read until the disclosure is opened, older windows load only when asked, and nothing is
 * saved here: the form's own save sends exercise.session.create as usual. The copy takes the row as shown right now;
 * a choice no longer shown (closed, reloading) is never copied. onCopy answers whether the form took the copy.
 */
export function PastSessionPicker({ id, today, tz, disabled, onCopy }: { id: string; today: string; tz: string; disabled: boolean; onCopy(entry: ExerciseEntry): boolean }) {
  const [open, setOpen] = useState(false);
  const [windows, setWindows] = useState(1);
  const [chosen, setChosen] = useState<string | null>(null);
  const [shown, setShown] = useState<Record<number, readonly ExerciseEntry[]>>({});
  const [error, setError] = useState("");
  const report = useCallback((index: number, rows: readonly ExerciseEntry[]) => setShown(current => ({ ...current, [index]: rows })), []);
  const toggle = (next: boolean) => {
    setOpen(next);
    if (!next) { setChosen(null); setShown({}); setError(""); }
  };
  const copy = () => {
    const entry = chosen === null ? undefined : Object.values(shown).flat().find(row => row.id === chosen);
    if (!entry) {
      setChosen(null);
      setError(chosen === null ? "写す実績を選んでください。" : "選んだ実績が一覧にありません。読み込みが終わってから選び直してください。");
      focusLater(`${id}-error`);
      return;
    }
    setError("");
    if (onCopy(entry)) toggle(false);
  };
  return (
    <details className="lp2-exercise-disclosure" open={open} onToggle={event => toggle(event.currentTarget.open)}>
      <summary>過去の実績と同じ内容にする（任意）</summary>
      {open && (
        <fieldset className="lp2-fieldset lp2-stack" disabled={disabled} data-testid="past-sessions">
          <legend>写す実績</legend>
          <p className="lp2-hint">選んだ実績の内容と種目を、この入力欄に写します。時間・領域・メモは写しません。写した後も書き換えられ、「実績を保存」を押すまで記録されません。一覧には時間の記録が本人確認済みの実績だけを、{tz}で見た日付の新しい順に示します。</p>
          {Array.from({ length: windows }, (_, index) => (
            <PastWindow key={index} id={id} index={index} period={pastWindow(today, index)} tz={tz} chosen={chosen} invalid={!!error} onShown={report}
              onChoose={entry => { setChosen(entry); setError(""); }} />
          ))}
          <div><button type="button" className="lp2-button lp2-quiet" onClick={() => setWindows(count => count + 1)}>さらに前の{pastWindowDays}日を読み込む</button></div>
          {error && <p id={`${id}-error`} tabIndex={-1} className="lp2-error" role="alert">{error}</p>}
          <div><button type="button" className="lp2-button" onClick={copy}>選んだ実績の内容を写す</button></div>
        </fieldset>
      )}
    </details>
  );
}

/**
 * The confirmed sessions of one window. The Query pages by id, so every page is read before the window is shown;
 * only then is the newest day first. onShown reports the rows on screen (none while loading or after a failure).
 */
function PastWindow({ id, index, period, tz, chosen, invalid, onShown, onChoose }: {
  id: string; index: number; period: { from: string; to: string }; tz: string; chosen: string | null; invalid: boolean;
  onShown(index: number, rows: readonly ExerciseEntry[]): void; onChoose(entryId: string): void;
}) {
  const list = usePaged<ExerciseEntryList, ExerciseEntry>(pastSessionsUrl(period, tz), shape, idOf);
  const { hasMore, busy, error, more } = list;
  useEffect(() => { if (hasMore && !busy && !error) void more(); });
  const complete = !list.loading && !list.failure && !hasMore;
  const shown = useMemo(() => complete ? newestFirst(list.items, tz) : [], [complete, list.items, tz]);
  useEffect(() => { onShown(index, shown); }, [index, shown, onShown]);
  useEffect(() => () => onShown(index, []), [index, onShown]);
  const label = formatPeriod(period.from, period.to);
  if (list.failure) return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{list.failure.kind === "unauthenticated" ? "ログインすると、過去の実績を読み込みます。" : list.failure.kind === "rejected" ? list.failure.message : `${label}の実績を読み込めませんでした。`}</p>
      <div><button type="button" className="lp2-button" onClick={list.reload}>もう一度読み込む</button></div>
    </div>
  );
  if (error) return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{error}</p>
      <div className="lp2-actions">
        <button type="button" className="lp2-button" onClick={() => void more()}>続きをもう一度読み込む</button>
        <button type="button" className="lp2-button lp2-quiet" onClick={list.reload}>最初から読み込み直す</button>
      </div>
    </div>
  );
  if (!complete) return <p role="status" className="lp2-muted">{label}の実績を読み込んでいます…{list.items.length > 0 && list.total !== null ? `（${list.total}件のうち${list.items.length}件）` : ""}</p>;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="past-window">
      <p className="lp2-hint">{label}の実績{list.total === null ? "" : `${list.total}件`}（日付の新しい順）</p>
      {shown.length === 0 ? <p className="lp2-empty">この期間の実績はありません。</p> : (
        <ul className="lp2-exercise-options">
          {shown.map(entry => (
            <li key={entry.id}>
              <label htmlFor={`${id}-${entry.id}`} className="lp2-exercise-option">
                <input id={`${id}-${entry.id}`} type="radio" name={id} checked={chosen === entry.id} onChange={() => onChoose(entry.id)} aria-describedby={invalid ? `${id}-error` : undefined} />
                <span className="lp2-exercise-option-text">
                  <strong>{entry.title ?? "（内容なし）"}</strong>
                  <span className="lp2-hint">{formatDate(listedDate(entry.time, tz))}・{sessionTimeText(entry.time)}</span>
                  <span className="lp2-hint">種目{entry.items.length}件: {entry.items.slice(0, 3).map(item => item.name).join("、")}{entry.items.length > 3 ? " ほか" : ""}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
