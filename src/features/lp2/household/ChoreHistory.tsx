"use client";

import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { StatusBadge } from "../detail";
import { Field } from "../fields";
import { formatDate, statuses, type Status } from "../model";
import { taskStateText } from "../planning/planning";
import { GuardedLink as Link } from "../Shell";
import { usePaged } from "../wardrobe/hooks";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import {
  activityHref, checkHistoryFilter, emptyHistoryFilter, historyStates, historyUrl, membershipLabels, memberships, productChoiceOf, productsText, taskHref,
  type HistoryFilter, type HistoryState, type HouseholdHistoryItem, type HouseholdMembership, type HouseholdPage,
} from "./model";
import { consumableNote } from "./parts";

const pageShape = (page: HouseholdPage<HouseholdHistoryItem>) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
const stateLabels: Record<HistoryState, string> = { todo: "未完了", completed: "完了", skipped: "見送り" };
const statusNames: Record<Status, string> = { active: "有効のみ", cancelled: "取消済みのみ", all: "取消済みも含める" };
const periodText = (f: HistoryFilter) => f.from || f.to ? `${f.from ? formatDate(f.from) : "最初"}〜${f.to ? formatDate(f.to) : "最後"}（日付のない回は含みません）` : "期間の指定なし（日付のない回も含みます）";
export const historyFilterText = (f: HistoryFilter) => [statusNames[f.status], f.state ? stateLabels[f.state] : "すべての実行状態", f.membership ? membershipLabels[f.membership] : "単発・追加と繰返しの回", periodText(f)].join("・");
/** A row can be chosen as an explicit occurrence only while it is an active todo Task of a Routine. */
export const pickable = (item: HouseholdHistoryItem) => item.status === "active" && item.state === "todo" && item.membership === "scheduled" && item.routine_id !== null;

/**
 * Every membership Task of the chore, of any status, newest first by its own date (completion,
 * skip, occurrence or intended day; undated last), with explicit filters and every page on request.
 * A pending occurrence can be chosen here to record it; nothing is completed implicitly.
 */
export function ChoreHistory({ choreId, tz, here, version, onPick, pickLabel, pickDisabled }: {
  choreId: string; tz: string; here: string; version: number; onPick(item: HouseholdHistoryItem, event: MouseEvent<HTMLButtonElement>): void; pickLabel: string; pickDisabled: boolean;
}) {
  const [filter, setFilter] = useState<HistoryFilter>(emptyHistoryFilter);
  const [draft, setDraft] = useState<HistoryFilter>(emptyHistoryFilter);
  const [error, setError] = useState("");
  const list = usePaged(historyUrl(choreId, filter), pageShape, item => item.id);
  const seen = useRef(version);
  const reload = list.reload;
  useEffect(() => { if (seen.current !== version) { seen.current = version; reload(); } }, [version, reload]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = checkHistoryFilter(draft);
    setError(problem);
    if (!problem) setFilter(draft);
  };
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="chore-history-title" data-testid="chore-history">
      <h2 id="chore-history-title">実施の履歴</h2>
      <p data-testid="history-conditions">{historyFilterText(filter)}</p>
      <details className="lp2-filters">
        <summary>履歴の条件を変える</summary>
        <form className="lp2-stack" onSubmit={submit} noValidate>
          <div className="lp2-row">
            <Field id="history-state" label="実行状態">
              <select id="history-state" value={draft.state} onChange={event => setDraft({ ...draft, state: event.target.value as HistoryState | "" })}>
                <option value="">すべて</option>
                {historyStates.map(state => <option key={state} value={state}>{stateLabels[state]}</option>)}
              </select>
            </Field>
            <Field id="history-membership" label="種類">
              <select id="history-membership" value={draft.membership} onChange={event => setDraft({ ...draft, membership: event.target.value as HouseholdMembership | "" })}>
                <option value="">すべて</option>
                {memberships.map(value => <option key={value} value={value}>{membershipLabels[value]}</option>)}
              </select>
            </Field>
            <Field id="history-status" label="タスクの状態">
              <select id="history-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Status })}>
                {statuses.map(status => <option key={status} value={status}>{statusNames[status]}</option>)}
              </select>
            </Field>
            <Field id="history-from" label="開始日（任意）"><input id="history-from" type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></Field>
            <Field id="history-to" label="終了日（任意）"><input id="history-to" type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></Field>
          </div>
          {error && <p role="alert" className="lp2-error">{error}</p>}
          <div className="lp2-actions">
            <button type="submit" className="lp2-button lp2-primary">この条件で表示</button>
            <button type="button" className="lp2-button lp2-quiet" onClick={() => { setDraft(emptyHistoryFilter); setFilter(emptyHistoryFilter); setError(""); }}>条件を戻す</button>
          </div>
        </form>
      </details>
      <PagedState list={list} noun="実施の履歴" />
      {list.items.length > 0 && (
        <ul className="lp2-list lp2-household-history" data-testid="history-list">
          {list.items.map(item => {
            const products = item.products.map(productChoiceOf);
            return (
              <li key={item.id} data-testid="history-row" className={item.status === "active" ? undefined : "lp2-cancelled"}>
                <span className="lp2-household-row">
                  <Link href={taskHref(item.id, tz, here)}>{item.title}</Link>
                  <span className="lp2-badge">{membershipLabels[item.membership]}</span>
                  <span className="lp2-badge" data-testid="history-state">{taskStateText(item)}</span>
                  {item.status !== "active" && <StatusBadge status={item.status} />}
                </span>
                <p className="lp2-meta">
                  <span data-testid="history-date">{item.history_on ? formatDate(item.history_on) : "日付なし"}</span>
                  {item.occurrence_on && item.occurrence_on !== item.history_on && <>・予定日 {formatDate(item.occurrence_on)}</>}
                </p>
                {item.activities.length > 0 && (
                  <p className="lp2-meta" data-testid="history-activities">時間の記録:{" "}
                    {item.activities.map((activity, index) => (
                      <span key={activity.id}>{index > 0 && "、"}<Link href={activityHref(activity.id, tz, here)}>活動{item.activities.length > 1 ? index + 1 : ""}を開く</Link>{activity.status !== "active" && "（取消済み）"}</span>
                    ))}
                  </p>
                )}
                {products.length > 0 && <p className="lp2-hint" data-testid="history-products">{consumableNote}: {productsText(products)}</p>}
                {pickable(item) && (
                  <div><button type="button" className="lp2-button lp2-household-small" onClick={event => onPick(item, event)} disabled={pickDisabled} aria-label={`${item.title}（${item.occurrence_on ? formatDate(item.occurrence_on) : "日付なし"}）：${pickLabel}`}>{pickLabel}</button></div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty" data-testid="history-empty">この条件の実施の履歴はありません。</p>}
      <PagedFooter list={list} noun="実施の履歴" unit="件" testId="history-count" />
    </section>
  );
}
