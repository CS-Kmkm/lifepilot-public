"use client";
import { useMemo, useState } from "react";
import type { SearchPage, ReviewGoal, ReviewFamilies } from "@/contracts/lp2-review-search";
import type { TimeSummary, TimelineItem, TimelineView } from "../api";
import { LoadState, Exclusions } from "../detail";
import { Field } from "../fields";
import { yenText } from "../finance/model";
import { useCommand, useLoad, useView } from "../hooks";
import { coverageLines, detailHref, formatDate, hrefWith, planOccupancyLabel, planQuery, reservedThenBackground, todayIn, type ViewState } from "../model";
import { ProtectedOverlapMark } from "../ProtectedOverlap";
import { GuardedLink as Link } from "../Shell";
import { ActualNumbers, PlanNumbers } from "../TimeView";
import { TaskForm } from "../planning/forms";
import { emptyTaskDraft, taskCreatePayload, type TaskContent, type PlanningResult } from "../planning/planning";
import { PlanningStatus } from "../planning/parts";
import { SearchResults } from "./SearchView";
import { itemTimeLabel } from "../Timeline";
import "../planning/planning.css";
interface Review { period: { from: string; to: string; next: string; timezone: string; kind: string }; time: TimeSummary; counted: { items: { id: string; revision: number; title: string | null }[]; total: number }; learning: SearchPage; goals: { items: ReviewGoal[]; has_more: boolean }; families: ReviewFamilies; completeness: string }
export function ReviewView() {
  const { params, state, now } = useView();
  const anchor = params.get("anchor") ?? params.get("from") ?? todayIn(state.tz, now), period = params.get("period") ?? "week";
  const query = new URLSearchParams({ anchor, period, tz: state.tz }), here = `/review?${query}`;
  const load = useLoad<Review>(`/api/lp2/review?${query}`);
  return <div className="lp2-stack"><h1>振り返りと次の計画</h1><form action="/review" className="lp2-card lp2-row">
    <Field id="review-anchor" label="対象の日"><input id="review-anchor" type="date" name="anchor" defaultValue={anchor} required /></Field><Field id="review-period" label="期間"><select id="review-period" name="period" defaultValue={period}><option value="week">週（月曜から）</option><option value="month">月</option></select></Field><input type="hidden" name="tz" value={state.tz} /><button className="lp2-button">表示する</button>
  </form><LoadState outcome={load.outcome} noun="振り返り" back="/review" onReload={load.reload}>{review => <>
    <section className="lp2-card lp2-stack"><h2>{review.period.from} 〜 {review.period.to}</h2><p>{review.completeness}</p><ActualNumbers totals={review.time.totals} /><Exclusions noun="活動" excluded={review.time.excluded} testId="review-excluded" /><p className="lp2-hint">領域別の関与時間は重なるため加算しません。就床時間は睡眠量と別です。</p><Link href={hrefWith("/manage/time", { ...state, from: review.period.from, to: review.period.to })}>領域・欠測・取得範囲と時間の根拠を見る</Link><PlanNumbers totals={review.time.plan.totals} /><Exclusions noun="予定" excluded={review.time.plan.excluded} testId="review-plan-excluded" /><RecordedDays review={review} state={state} here={here} /></section>
    <section className="lp2-card lp2-stack"><h2>取得範囲と分からないこと</h2>{coverageLines(review.time.coverage).map((line, i) => <p key={i}>{line}</p>)}{review.families.coverage.filter(item => item.data_type !== "activity").map((item, i) => <p key={i}>{coverageTypeLabels[item.data_type] ?? "その他のデータ"}：{item.from_date}〜{item.to_date}（{coverageStateLabels[item.state] ?? "状態不明"}）{["failed", "partial", "stopped", "unconnected"].includes(item.state) ? "。この範囲の記録が少なくても、0件とは限りません。" : ""}</p>)}{review.families.coverage_total > review.families.coverage.length && <p className="lp2-hint" data-testid="review-coverage-partial">取得範囲 {review.families.coverage_total}件のうち {review.families.coverage.length}件を表示しています。<Link href={`/settings/connections?return=${encodeURIComponent(here)}`}>取得元と取得範囲をすべて見る</Link></p>}<p>未記録の日は実施しなかった日とは限りません。記録率の分母は不明です。</p></section>
    <FamiliesSection families={review.families} period={review.period} state={state} here={here} />
    <section className="lp2-stack"><h2>学んだ内容と教材</h2><SearchResults items={review.learning.items} here={here} />{review.learning.has_more && <Link href={`/search?${new URLSearchParams({ type: "learning_session", from: review.period.from, to: review.period.to, undated: "false", tz: state.tz })}`}>学習記録をすべて探す</Link>}</section>
    <section className="lp2-card lp2-stack"><h2>目標と記録した進捗</h2><p>現在の目標値と、期間末までに記録した最新の同じ単位の進捗を比較します。維持・保護の目標を単一の達成率にしません。</p>{!review.goals.items.length && <p>設定された目標はありません。</p>}<ul className="lp2-search-results">{review.goals.items.map(goal => <li key={goal.id}><Link href={`/records/goal/${goal.id}?return=${encodeURIComponent(here)}`}>{goal.title}</Link><p>目標：{goal.target_quantity ?? "不明"} {goal.measure_unit ?? "単位不明"} ／ 記録：{goal.value ?? "不明"} {goal.measure_unit ?? ""}{goal.recorded_on ? `（${goal.recorded_on}）` : ""}</p></li>)}</ul>{review.goals.has_more && <Link href="/manage/goals">すべての目標を見る</Link>}</section>
    <section className="lp2-card lp2-stack"><h2>次の計画へ</h2><p>振り返りから変えたいことを、{review.period.next} 以降のタスクにします。入力内容を確認して保存してください。</p><NextPlans key={`${query}`} next={review.period.next} kind={review.period.kind} state={state} here={here} /><NextTask key={`${query}`} next={review.period.next} tz={state.tz} here={here} /><Link className="lp2-button" href={hrefWith("/records/new", { ...state, from: review.period.next, to: review.period.next }, { mode: "plan", return: here })}>時間を確保する予定を作る</Link><Link href={`/manage/goals?tz=${encodeURIComponent(state.tz)}`}>目標・進捗を確認して調整する</Link></section>
  </>}</LoadState></div>;
}
const coverageTypeLabels: Record<string, string> = { purchase: "購入", transaction: "収入・支出", food: "食事", stock: "在庫", health: "健康", exercise: "運動" };
const coverageStateLabels: Record<string, string> = { unconnected: "未接続", success: "取得済み", partial: "一部だけ取得", failed: "取得に失敗", stopped: "停止中" };
/** Each specialist family's own facts of the period, counted once from its canonical table; undated facts stay apart. */
function FamiliesSection({ families, period, state, here }: { families: ReviewFamilies; period: Review["period"]; state: ViewState; here: string }) {
  const scoped = { ...state, from: period.from, to: period.to, domains: [], status: "active" as const };
  const food = families.food, money = families.money, consumption = families.household_consumption;
  return <section className="lp2-card lp2-stack" aria-labelledby="review-families"><h2 id="review-families">食事・日用品・お金</h2>
    <h3>食事</h3><p>調理 {food.counts.cooking}件 ／ 摂取 {food.counts.intake}件 ／ 献立 {food.counts.plan}件（うち調理・摂取として実施を記録 {food.plans_carried_out}件）</p>
    {food.undated_actuals > 0 && <p className="lp2-hint">日付不明の調理・摂取 {food.undated_actuals}件は、この期間に含めていません。</p>}
    <Link href={hrefWith("/domains/food", scoped, { return: here })}>この期間の食事を見る</Link>
    <h3>家事で使った消耗品</h3>{consumption.count ? <ul className="lp2-search-results">{consumption.products.map(item => <li key={item.product_id}><Link href={`/manage/inventory/${item.product_id}?return=${encodeURIComponent(here)}`}>{item.name}</Link>：{item.count}回{item.known_quantity !== "0" ? `・分かっている使用量 ${item.known_quantity}${item.unit}` : ""}{item.unknown_count ? `・量が不明な使用 ${item.unknown_count}回` : ""}</li>)}</ul> : <p>この期間に記録した家事の実消費はありません。</p>}
    {consumption.product_total > consumption.products.length && <p className="lp2-hint" data-testid="review-consumption-partial">使った品目 {consumption.product_total}件のうち {consumption.products.length}件を表示しています（実消費は全部で {consumption.count}回）。<Link href={`/search?${new URLSearchParams({ type: "household_consumption", from: period.from, to: period.to, undated: "false", status: "active", tz: state.tz, return: here })}`}>この期間の実消費をすべて探す</Link></p>}
    <h3>お金</h3><dl className="lp2-facts"><div><dt>収入</dt><dd>{yenText(money.income)}</dd></div><div><dt>支出（返金差引後）</dt><dd>{yenText(money.spending)}</dd></div></dl>
    <p className="lp2-hint">購入を含む確定した取引を出来事の日で一度ずつ数えます。振替は含めません。{money.undated_transactions ? `日付不明の取引 ${money.undated_transactions}件は含めていません。` : ""}</p>
    {money.open_bills.length > 0 && <><p>期間末までが期限の未照合の請求：</p><ul className="lp2-search-results">{money.open_bills.map(bill => <li key={bill.id}><Link href={`/manage/money?f-kind=bills&f-status=all&f-id=${bill.id}&return=${encodeURIComponent(here)}`}>{bill.title}</Link>：残額 {yenText(bill.outstanding_amount)} · 期限 {bill.due_on ?? "不明"}</li>)}</ul>{money.open_bill_total > money.open_bills.length && <p className="lp2-hint" data-testid="review-bills-partial">未照合の請求 {money.open_bill_total}件のうち {money.open_bills.length}件を表示しています。<Link href={`/manage/money?f-kind=bills&return=${encodeURIComponent(here)}`}>請求をすべて見る</Link></p>}</>}
    <Link href={hrefWith("/manage/money", scoped, { "f-kind": "transactions", return: here })}>収入・支出を確認する</Link>
  </section>;
}
/** The very Activities behind the numbers, each opening its detail, and the days on which none was counted (not "not done"). */
function RecordedDays({ review, state, here }: { review: Review; state: ViewState; here: string }) {
  const unrecorded = review.time.days.filter(day => day.recorded_count === 0).map(day => day.date);
  const scoped = { ...state, from: review.period.from, to: review.period.to };
  return <>
    {unrecorded.length > 0 && <p data-testid="review-unrecorded-days">数えた活動のない日：{unrecorded.map(formatDate).join("、")}。記録がないか、本人の確認がない記録だけの日で、実施しなかった日とは限りません。</p>}
    {review.counted.total > 0 && <div data-testid="review-counted"><h3>数えた活動（{review.counted.total}件）</h3>
      <ul className="lp2-search-results">{review.counted.items.map(item => <li key={item.id}><Link href={detailHref("activity", item.id, scoped, here)}>{item.title ?? "（内容なし）"}</Link></li>)}</ul>
      {review.counted.total > review.counted.items.length && <p className="lp2-hint">ほかに {review.counted.total - review.counted.items.length}件あります。<Link href={hrefWith("/records", { ...scoped, status: "active" }, { return: here })}>この期間の記録の一覧で残りを開く</Link>（予定や本人の確認がない記録も並びます）</p>}
    </div>}
  </>;
}
/** The last day of the period that starts at next: a week from Monday, or a calendar month. */
function nextPeriodEnd(next: string, kind: string) {
  const end = new Date(`${next}T00:00:00Z`);
  if (kind === "month") { end.setUTCMonth(end.getUTCMonth() + 1); end.setUTCDate(0); } else end.setUTCDate(end.getUTCDate() + 6);
  return end.toISOString().slice(0, 10);
}
const nextPlanCount = 20;
/** The next period's active plans: each opens its detail, where a change is compared with the current plan before it is saved. */
function NextPlans({ next, kind, state, here }: { next: string; kind: string; state: ViewState; here: string }) {
  const period = { ...state, from: next, to: nextPeriodEnd(next, kind), domains: [], status: "active" as const };
  // Plans only, one page per occupancy (#97): neither activities nor plans that occupy no time push a reserved plan off.
  const reserved = useLoad<TimelineView>(`/api/lp2/timeline?${planQuery(period, "reserved", nextPlanCount)}`);
  const background = useLoad<TimelineView>(`/api/lp2/timeline?${planQuery(period, "background", nextPlanCount)}`);
  const outcome = reservedThenBackground<TimelineItem>(reserved.outcome, background.outcome, nextPlanCount);
  return <div className="lp2-stack" data-testid="review-next-plans"><h3>次の期間の予定（{formatDate(period.from)}〜{formatDate(period.to)}）</h3>
    <LoadState outcome={outcome} noun="次の期間の予定" back={here} onReload={() => { reserved.reload(); background.reload(); }}>{view => {
      const plans = view.items;
      return <>
        {!plans.length && !view.has_more && <p>次の期間の予定はまだありません。</p>}
        {plans.length > 0 && <><ul className="lp2-search-results">{plans.map(item => <li key={item.id}><Link href={detailHref("schedule", item.id, period, here)}>{item.title ?? "（内容なし）"}</Link><p className="lp2-meta">{itemTimeLabel(item, state.tz)}{planOccupancyLabel(item.occupancy) ? `・${planOccupancyLabel(item.occupancy)}` : ""}<ProtectedOverlapMark item={item} /></p></li>)}</ul>
          <p className="lp2-hint">予定を開き、「予定を訂正」から時間や内容を変えます。保存する前に、変更前と変更後を並べて確かめます。記録済みの実績は変わりません。</p></>}
        {view.has_more && <Link href={hrefWith("/manage/calendar", period)}>次の期間の予定をすべて見る</Link>}
      </>;
    }}</LoadState>
  </div>;
}
function NextTask({ next, tz, here }: { next: string; tz: string; here: string }) {
  const command = useCommand(), [created, setCreated] = useState<string | null>(null);
  const initial = useMemo(() => ({ ...emptyTaskDraft(tz), intendedOn: next }), [tz, next]);
  const done = command.phase.kind === "done";
  return <TaskForm id="review-next-task" initial={initial} submitLabel="次のタスクを保存" locked={command.locked || done} saved={done} onSubmit={(content: TaskContent) => { void command.send("task.create", key => taskCreatePayload(key, content), result => setCreated((result as PlanningResult).task_id!)); }}>
    <PlanningStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={created && <Link href={`/records/task/${created}?tz=${encodeURIComponent(tz)}&return=${encodeURIComponent(here)}`}>保存した次のタスクを開く</Link>} />
  </TaskForm>;
}
