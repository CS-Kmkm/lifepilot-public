"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { DomainPicker, Field } from "./fields";
import { addDays, dayCount, domainText, formatPeriod, hrefWith, isLocalDate, maximumRangeDays, statusLabels, statuses, todayIn, type Status, type ViewState } from "./model";
import { isValidTimezone } from "./zoned";

/**
 * Period, zone, Domain and status conditions. Applying pushes a new URL, so Back/Forward
 * and reload restore exactly these conditions. Keyed by the URL by its parent.
 */
export function FilterBar({ path, state, showStatus = false }: { path: string; state: ViewState; showStatus?: boolean }) {
  const router = useRouter();
  const [draft, setDraft] = useState(state);
  const [error, setError] = useState("");
  const apply = (event: FormEvent) => {
    event.preventDefault();
    if (!isLocalDate(draft.from) || !isLocalDate(draft.to)) { setError("開始日と終了日を入力してください。"); return; }
    if (draft.from > draft.to) { setError("終了日は開始日以降にしてください。"); return; }
    if (dayCount(draft.from, draft.to) > maximumRangeDays) { setError(`期間は${maximumRangeDays}日以内にしてください。`); return; }
    if (!isValidTimezone(draft.tz)) { setError("タイムゾーンをAsia/Tokyoのような地域名で入力してください。"); return; }
    setError("");
    router.push(hrefWith(path, draft));
  };
  const length = dayCount(state.from, state.to);
  const shifted = (days: number) => hrefWith(path, { ...state, from: addDays(state.from, days), to: addDays(state.to, days) });
  const today = todayIn(state.tz);
  return (
    <section className="lp2-card lp2-filters" aria-label="表示する条件">
      <div className="lp2-actions lp2-period-nav">
        <Link className="lp2-button" href={shifted(-length)}>← 前の{length === 1 ? "日" : `${length}日`}</Link>
        <Link className="lp2-button" href={hrefWith(path, { ...state, from: today, to: today })}>今日</Link>
        <Link className="lp2-button" href={shifted(length)}>次の{length === 1 ? "日" : `${length}日`} →</Link>
      </div>
      <p data-testid="view-conditions">
        {formatPeriod(state.from, state.to)}・{state.tz}・領域: {state.domains.length ? domainText(state.domains) : "すべて"}{showStatus ? `・${statusLabels[state.status]}` : ""}
      </p>
      <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={apply} noValidate>
          <div className="lp2-row">
            <Field id="filter-from" label="開始日"><input id="filter-from" type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></Field>
            <Field id="filter-to" label="終了日"><input id="filter-to" type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></Field>
          </div>
          <Field id="filter-tz" label="タイムゾーン" hint="日付の区切りをこの地域の時刻で決めます。">
            <input id="filter-tz" type="text" spellCheck={false} autoComplete="off" value={draft.tz} onChange={event => setDraft({ ...draft, tz: event.target.value.trim() })} aria-describedby="filter-tz-hint" />
          </Field>
          <DomainPicker id="filter-domains" value={draft.domains} onChange={domains => setDraft({ ...draft, domains })} />
          {showStatus && (
            <Field id="filter-status" label="状態">
              <select id="filter-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Status })}>
                {statuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}
              </select>
            </Field>
          )}
          {error && <p role="alert" className="lp2-error">{error}</p>}
          <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
        </form>
      </details>
    </section>
  );
}
