"use client";
import { LoadState, useReportSettled } from "../detail";
import { useLoad } from "../hooks";
import { planOccupancyLabel, type ViewState, viewQuery } from "../model";
import { procedureStateLabels } from "../advanced-planning/planningApi";
import { taskStateLabels } from "../planning/planning";
import { GuardedLink as Link } from "../Shell";
import { yenText } from "../finance/model";
import "./review-search.css";
interface Deadline { type: string; id: string; title: string; state: string; kind: string; due_on: string | null; due_at: string | null; end_at: string | null; outstanding_amount: string | null; occupancy?: string | null; overdue?: boolean; href: string }
interface DeadlinesPage { items: Deadline[]; has_more: boolean; next_cursor: string | null; note: string }
const kindLabels: Record<string, string> = { task: "タスクの期限", procedure: "手続きの期限", schedule: "保護時間・予定", finance_bill: "請求の支払期限" };
const stateLabels: Record<string, string> = { ...taskStateLabels, ...procedureStateLabels, planned: "予定", unpaid: "未照合", partial: "一部照合済み" };
/** A work background or protected slot (#97) stays visible but is never called secured time. */
const occupancyOf = (item: Deadline) => item.type === "schedule" ? planOccupancyLabel(item.occupancy) : null;
const kindLabel = (item: Deadline) => occupancyOf(item) ?? kindLabels[item.type] ?? "期限";
// Instants are shown in the same view timezone the server used to select the period, not the browser's.
const instant = (value: string, timeZone: string) => new Date(value).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short", timeZone });
const when = (item: Deadline, timeZone: string) => item.kind === "unknown" ? "期限不明" : item.due_on ?? (item.due_at ? instant(item.due_at, timeZone) : "日時不明");
/** onSettled: whether the first read has answered, for what the page shows below (AfterLoad). */
export function Deadlines({ state, here, cursor, onSettled }: { state: ViewState; here: string; cursor?: string; onSettled?(settled: boolean): void }) {
  const query = new URLSearchParams({ from: state.from, to: state.to, tz: state.tz });
  if (cursor) query.set("cursor", cursor);
  const load = useLoad<DeadlinesPage>(`/api/lp2/deadlines?${query}`);
  useReportSettled(load.current !== null, onSettled);
  // A continuation the server refuses stays refused however often it is read again: the way on is the first page (#5).
  if (cursor && load.outcome?.kind === "rejected" && load.outcome.code === "invalid_cursor") return <section className="lp2-card lp2-stack" aria-labelledby="deadlines-heading"><h2 id="deadlines-heading">期限と確保した時間</h2>
    <div role="alert" className="lp2-notice lp2-warn"><p>このURLが示す一覧の続きは、もう使えません。期限の一覧を最初から表示してください。</p>
      <Link className="lp2-button" href={`/manage/calendar?${viewQuery(state)}`}>期限の一覧を最初から表示</Link></div></section>;
  return <section className="lp2-card lp2-stack" aria-labelledby="deadlines-heading"><h2 id="deadlines-heading">期限と確保した時間</h2><LoadState outcome={load.outcome} noun="期限" back={here} onReload={load.reload}>{page => <>
    <p className="lp2-hint">{page.note} 領域・状態の上部フィルタにかかわらず、有効な全領域の期限と予定を表示します。期限を過ぎた未照合の請求も表示します。</p>
    {!page.items.length && <p>この期間の期限・保護時間はありません。</p>}
    <ul className="lp2-search-results">{page.items.map(item => <li key={item.id} className={item.overdue ? "lp2-deadline-overdue" : undefined}>
      <Link href={`${item.href}${item.href.includes("?") ? "&" : "?"}return=${encodeURIComponent(here)}`}>{item.title}</Link>
      <p className="lp2-meta"><span data-testid={occupancyOf(item) ? "deadline-background" : undefined}>{kindLabel(item)}</span> · {when(item, state.tz)}{item.end_at ? ` 〜 ${instant(item.end_at, state.tz)}` : ""} · {stateLabels[item.state] ?? "状態不明"}</p>
      {item.outstanding_amount !== null && <p>未照合の残額 {yenText(item.outstanding_amount)}{item.overdue ? "（期限を過ぎています）" : ""}</p>}
    </li>)}</ul>
    {page.has_more && page.next_cursor && <Link className="lp2-button" href={`/manage/calendar?${viewQuery(state, { deadlines_cursor: page.next_cursor })}`}>次の期限・保護時間</Link>}
  </>}</LoadState></section>;
}
