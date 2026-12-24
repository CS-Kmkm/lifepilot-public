"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { ResourceInventory, ResourcePurchase, ResourceView } from "@/contracts/lp2-resources";
import type { Outcome, TimeSummary, TimelineItem, TimelineView } from "./api";
import { timelineUrl } from "./CalendarView";
import { AfterLoad, Exclusions, LoadState, UnconfirmedBadge } from "./detail";
import { Notices } from "./fields";
import { useLoad, useRoutineExtend, useView } from "./hooks";
import { Icon, type IconName } from "./Icon";
import { detailHref, occupiesNoTime, planOccupancyLabel, domainText, formatDate, formatMinutes, formatPeriod, formatQuantity, formatYen, hasUnresolved, hrefWith, planQuery, reservedThenBackground, resourceChecks, todayIn, unresolvedText, type ViewState } from "./model";
import { currentStockText, recordedChangeText, resourcesUrl } from "./resources/resourceApi";
import { ProtectedOverlapMark } from "./ProtectedOverlap";
import { GuardedLink as Link } from "./Shell";
import { useSavedSettings } from "./settings/useSavedSettings";
import { itemTimeLabel, TimelineDays } from "./Timeline";
import { ActualNumbers, actualDefinitions, summaryUrl } from "./TimeView";
import { HeadingHelp } from "./HeadingHelp";
import { TodayList } from "./TodayList";
import { DayCloseHomeLine } from "./day-close/DayCloseHomeLine";

const homeLimit = 100;
const resourceLimit = 6;
const nextPlanCount = 4;

/**
 * /home. One day (today by default, #213): 「今日やること」 from the today Query first, its rows finished in place, then
 * the time, spending and stock figures once, and 確かめたいこと only when something needs checking. A longer period: the
 * overview of plans and actuals, time, purchases and money and recorded stock from three canonical Queries (timeline,
 * time-summary, resources). They are separate reads, not one snapshot of a whole life: each panel says what it covers,
 * and unknown values stay apart from zero. Nothing here sums, scores or stores anything of its own.
 */
export function HomeView() {
  // The shell's read of the saved settings for this page decides the Home shown: a read of Home's own would start every
  // read below one round trip later (#231 B11).
  const settings = useSavedSettings();
  return <LoadState outcome={settings.outcome} noun="表示設定" back="/home" onReload={settings.reload}>{view => !view.config.home_health || !view.config.home_work ? <RestrictedHome /> : <HomeBody />}</LoadState>;
}
function HomeBody() {
  const { state, notices, now } = useView();
  const here = hrefWith("/home", state);
  // One day is read as a day of things to do (#213); a longer period keeps the overview.
  const day = state.from === state.to ? state.from : null;
  const today = day !== null && day === todayIn(state.tz, now);
  const timeline = useLoad<TimelineView>(day === null ? timelineUrl({ ...state, status: "active" }, homeLimit) : null);
  // New Routine occurrences refresh the timeline and the next plans, which load on their own.
  const [extended, setExtended] = useState(0);
  const timelineReload = timeline.reload;
  const onExtended = useCallback(() => { timelineReload(); setExtended(n => n + 1); }, [timelineReload]);
  useRoutineExtend(todayIn(state.tz, now), onExtended);
  const summary = useLoad<TimeSummary>(summaryUrl(state));
  // A row finished in 「今日やること」 also changes the day's estimated actuals (#216).
  const [changed, setChanged] = useState(0);
  const summaryReload = summary.reload;
  const onChanged = useCallback(() => { summaryReload(); setChanged(n => n + 1); }, [summaryReload]);
  const resources = useLoad<ResourceView>(resourcesUrl(state, resourceLimit));
  // One day: the parts below the day-close line and below 「今日やること」 are laid out once those have loaded (#231 B11).
  const [lineSettled, setLineSettled] = useState(false), [todaySettled, setTodaySettled] = useState(false);
  const filters = { ...state, status: "active" as const };
  const purchaseHref = (id: string) => hrefWith(`/records/purchase/${id}`, filters, { return: here });
  const glance = (
    <dl className="lp2-glance" aria-label="この期間の見通し">
      <Glance href={hrefWith("/manage/time", state)} icon="time" label="記録した時間（時刻あり）" testId="home-glance-time"
        value={valueOf(summary.outcome, data => formatMinutes(data.totals.interval_union_minutes))}
        note={noteOf(summary.outcome, data => `時間だけの記録 ${formatMinutes(data.totals.duration_only_minutes)}は別に数えます`)} />
      <Glance href={hrefWith("/manage/money", filters)} icon="money" label="支出（購入日がこの期間）" testId="home-glance-money"
        value={valueOf(resources.outcome, data => formatYen(data.money.dated.totals.total))}
        note={noteOf(resources.outcome, data => data.undated_purchases.total ? `購入日不明の${data.undated_purchases.total}件は含めていません` : "返金を差し引いた金額です")} />
      <Glance href={hrefWith("/manage/inventory", filters)} icon="inventory" label="記録した在庫" testId="home-glance-stock"
        value={valueOf(resources.outcome, data => `${data.inventory.total}品目`)}
        note="期間によらない、記録上の現在の数量です" />
    </dl>
  );
  const attention = <Attention summary={summary.outcome} resources={resources.outcome} state={state} filters={filters} day={day !== null} />;
  const head = (lede: boolean) => (
    <header className="lp2-page-head">
      <div className="lp2-page-title">
        <p className="lp2-eyebrow" data-testid="home-period">{formatPeriod(state.from, state.to)}・{state.tz}{state.domains.length ? `・${domainText(state.domains)}` : ""}</p>
        <h1 className="lp2-display">{today ? "今日" : day !== null ? "この日" : "この期間"}</h1>
        {lede && <p className="lp2-lede">予定と記録、時間、買い物とお金、記録した在庫を、同じ記録から見渡します。</p>}
      </div>
      <div className="lp2-actions lp2-head-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/new", state, { return: here })}><Icon name="plus" />活動を記録</Link>
        <Link className="lp2-button" href={hrefWith("/records/new", state, { mode: "plan", return: here })}>予定を作る</Link>
        <Link className="lp2-button" href={hrefWith("/records/purchase/new", filters, { return: here })}>購入を記録</Link>
      </div>
    </header>
  );
  if (day !== null) return (
    <div className="lp2-home">
      {head(false)}
      <Notices notices={notices} />
      <DayCloseHomeLine day={day} tz={state.tz} refresh={changed} onSettled={setLineSettled} />
      <AfterLoad settled={lineSettled}>
        <TodayList key={`${day}|${state.tz}`} day={day} today={today} state={state} here={here} title={today ? "今日やること" : "この日にやること"} onChanged={onChanged} refresh={extended} onSettled={setTodaySettled} />
        <AfterLoad settled={todaySettled}>
          <section className="lp2-hero lp2-hero-figures" aria-label="時間・支出・在庫">{glance}</section>
          {attention}
        </AfterLoad>
      </AfterLoad>
    </div>
  );
  return (
    <div className="lp2-home">
      {head(true)}
      <Notices notices={notices} />

      <section className="lp2-hero" aria-labelledby="lp2-next">
        <div className="lp2-hero-plans">
          <h2 id="lp2-next">予定から始める</h2>
          <NextPlans state={state} here={here} today={today} refresh={extended} />
        </div>
        {glance}
      </section>

      <div className="lp2-layout">
        <div className="lp2-layout-main">
          <section className="lp2-card lp2-stack" aria-labelledby="lp2-today-items">
            <PanelHead id="lp2-today-items" icon="calendar" title="予定と記録" link={{ href: hrefWith("/manage/calendar", state), label: "予定の一覧へ" }} />
            <LoadState outcome={timeline.outcome} noun="予定と記録" back={here} onReload={timeline.reload}>
              {view => view.items.length ? (
                <>
                  <TimelineDays items={view.items} state={state} returnTo={here} />
                  {view.has_more && <p><Link href={hrefWith("/manage/calendar", state)}>続きは「予定」で見る</Link></p>}
                </>
              ) : <p className="lp2-empty" data-testid="home-empty">{today ? "今日の予定と記録はまだありません。" : "この期間の予定と記録はありません。"}</p>}
            </LoadState>
          </section>
          <section className="lp2-card lp2-stack" aria-labelledby="lp2-today-time">
            <PanelHead id="lp2-today-time" icon="time" title="記録した時間" link={{ href: hrefWith("/manage/time", state), label: "時間の詳しい内訳を見る" }}
              help={<><ul className="lp2-list">{actualDefinitions.map(line => <li key={line}>{line}</li>)}</ul><p>3つの値は別々に数え、合計しません。</p></>} />
            <LoadState outcome={summary.outcome} noun="時間の集計" back={here} onReload={summary.reload}>
              {data => (
                <>
                  <ActualNumbers totals={data.totals} compact />
                  <Exclusions excluded={data.excluded} noun="記録" testId="home-excluded" />
                  {/* The acquisition range is always unknown, so this stays inline (UX-05). */}
                  <p className="lp2-hint">記録のない時間は「記録されていない」だけです。</p>
                </>
              )}
            </LoadState>
          </section>
        </div>

        <aside className="lp2-layout-aside" aria-label="お金・在庫・確認">
          {attention}
          <section className="lp2-panel" aria-labelledby="lp2-home-money">
            <PanelHead id="lp2-home-money" icon="money" title="お金" link={{ href: hrefWith("/manage/money", filters), label: "お金の画面へ" }} />
            <LoadState outcome={resources.outcome} noun="購入とお金" back={here} onReload={resources.reload}>
              {view => <Money view={view} filtered={state.domains.length > 0} purchaseHref={purchaseHref} />}
            </LoadState>
          </section>
          <section className="lp2-panel" aria-labelledby="lp2-home-stock">
            <PanelHead id="lp2-home-stock" icon="inventory" title="記録した在庫（全期間）" link={{ href: hrefWith("/manage/inventory", filters), label: "在庫の画面へ" }}
              help={<p>期間によらず、全期間の記録から示します。残量確認のない品目は記録上の増減だけで、今の残りは分かりません。</p>} />
            <LoadState outcome={resources.outcome} noun="在庫" back={here} onReload={resources.reload}>
              {view => <Stock items={view.inventory.items} total={view.inventory.total} purchaseHref={purchaseHref} />}
            </LoadState>
          </section>
        </aside>
      </div>

    </div>
  );
}

/** A figure of one Query: its value once read, else what is known about the read. Never a stand-in number. */
const valueOf = <T,>(outcome: Outcome<T> | null, pick: (data: T) => string) => outcome === null ? "読込中…" : outcome.kind === "ok" ? pick(outcome.data) : "表示できません";
const noteOf = <T,>(outcome: Outcome<T> | null, pick: (data: T) => string) => outcome?.kind === "ok" ? pick(outcome.data) : "";

function PanelHead({ id, icon, title, link, help }: { id: string; icon: IconName; title: string; link?: { href: string; label: string }; help?: ReactNode }) {
  const after = link && <Link href={link.href} className="lp2-panel-link">{link.label}<Icon name="arrow" size={16} /></Link>;
  if (help) return <HeadingHelp id={id} title={<><Icon name={icon} />{title}</>} name={title} className="lp2-panel-head" after={after}>{help}</HeadingHelp>;
  return (
    <div className="lp2-panel-head">
      <h2 id={id}><Icon name={icon} />{title}</h2>
      {link && <Link href={link.href} className="lp2-panel-link">{link.label}<Icon name="arrow" size={16} /></Link>}
    </div>
  );
}

function Glance({ href, icon, label, value, note, testId }: { href: string; icon: IconName; label: string; value: string; note: string; testId: string }) {
  return (
    <div className="lp2-glance-item">
      <dt><Icon name={icon} size={18} />{label}</dt>
      <dd><Link href={href} className="lp2-glance-value" data-testid={testId}>{value}</Link></dd>
      {note && <dd className="lp2-glance-note">{note}</dd>}
    </div>
  );
}

/**
 * The period's active plans, to inspect or record from: reserved plans in the timeline's order, then
 * background plans (#97) filling what is left. Each occupancy is its own plans-only page, so neither
 * activities nor background plans push a reserved plan off. Active is the plan's own status: the
 * timeline cannot tell whether an actual was already recorded, so they are not presented as things still to do.
 */
function NextPlans({ state, here, today, refresh }: { state: ViewState; here: string; today: boolean; refresh: number }) {
  const reserved = useLoad<TimelineView>(`/api/lp2/timeline?${planQuery(state, "reserved", nextPlanCount)}`);
  const background = useLoad<TimelineView>(`/api/lp2/timeline?${planQuery(state, "background", nextPlanCount)}`);
  const reloadReserved = reserved.reload, reloadBackground = background.reload;
  useEffect(() => { if (refresh > 0) { reloadReserved(); reloadBackground(); } }, [refresh, reloadReserved, reloadBackground]);
  const outcome = reservedThenBackground<TimelineItem>(reserved.outcome, background.outcome, nextPlanCount);
  const reload = () => { reserved.reload(); background.reload(); };
  return <LoadState outcome={outcome} noun="予定" back={here} onReload={reload}>{({ items: shown, has_more }) => {
    if (!shown.length) return <p className="lp2-hero-empty">{today ? "今日の予定はありません。" : "この期間の予定はありません。"}「予定を作る」から作れます。</p>;
    const multiDay = state.from !== state.to;
    return (
      <>
        <ol className="lp2-next">
          {shown.map(item => (
            <li key={item.id}>
              <span className="lp2-next-time">{multiDay ? `${formatDate(item.day)} ` : ""}{itemTimeLabel(item, state.tz)}</span>
              <span className="lp2-next-title"><Link href={detailHref("schedule", item.id, state, here)}>{item.title ?? "（内容なし）"}</Link> <UnconfirmedBadge record={item} />{occupiesNoTime(item.occupancy) && <> <span className="lp2-badge" data-testid="home-plan-background">{planOccupancyLabel(item.occupancy)}</span></>}<ProtectedOverlapMark item={item} /></span>
            </li>
          ))}
        </ol>
        {shown.some(item => !occupiesNoTime(item.occupancy)) && <p className="lp2-hero-hint" data-testid="home-plans-hint">予定を開いて、記録済みの実績の確認や追加ができます。</p>}
        {has_more && <p className="lp2-hero-hint"><Link href={hrefWith("/manage/calendar", { ...state, status: "active" })}>予定の一覧で続きを見る</Link></p>}
      </>
    );
  }}</LoadState>;
}

/**
 * Unknown or unclassified values the canonical reads report, each linked to where it can be checked. Never a score.
 * On one day (#230 B02) the panel is shown only when it has an item or a read failed; a longer period keeps the panel
 * with its loading line and the note that nothing was found.
 */
function Attention({ summary, resources, state, filters, day }: { summary: Outcome<TimeSummary> | null; resources: Outcome<ResourceView> | null; state: ViewState; filters: ViewState; day: boolean }) {
  const items: { key: string; text: ReactNode; href: string }[] = [];
  if (summary?.kind === "ok") {
    const { totals, excluded } = summary.data;
    if (totals.unknown_time_count > 0) items.push({ key: "time", text: `時間不明の記録 ${totals.unknown_time_count}件（分数には数えていません）`, href: hrefWith("/manage/time", state) });
    if (excluded.not_user_confirmed > 0) items.push({ key: "confirm", text: `本人の確認がない記録 ${excluded.not_user_confirmed}件（集計外）`, href: hrefWith("/manage/calendar", state) });
  }
  if (resources?.kind === "ok") {
    const targets = { money: hrefWith("/manage/money", filters), inventory: hrefWith("/manage/inventory", filters) };
    for (const check of resourceChecks(resources.data)) items.push({ key: check.key, text: check.text, href: targets[check.target] });
  }
  const failed = (summary !== null && summary.kind !== "ok") || (resources !== null && resources.kind !== "ok");
  const pending = summary === null || resources === null;
  if (day && !items.length && !failed) return null;
  return (
    <section className="lp2-panel lp2-panel-attention" aria-labelledby="lp2-home-attention">
      <PanelHead id="lp2-home-attention" icon="alert" title="確かめたいこと" />
      <div className="lp2-stack lp2-stack-tight">
        {items.length > 0 && (
          <ul className="lp2-attention" data-testid="home-attention">
            {items.map(item => <li key={item.key} data-testid={`home-attention-${item.key}`}><Link href={item.href}>{item.text}</Link></li>)}
          </ul>
        )}
        {!day && !items.length && !pending && !failed && (
          <p data-testid="home-attention-none">
            確かめた範囲（この期間の時間の記録、{state.domains.length ? "選んだ領域の購入の" : "購入の"}購入日、領域が決まっていない金額、記録した在庫の数量）に、不明な値は見つかりませんでした。記録していないことは、ここには表れません。
          </p>
        )}
        {!day && pending && <p role="status" className="lp2-loading">読み込んでいる項目があります…</p>}
        {failed && <p className="lp2-hint">読み込めなかった項目は、ここに含まれていません。</p>}
      </div>
    </section>
  );
}

function Money({ view, filtered, purchaseHref }: { view: ResourceView; filtered: boolean; purchaseHref(id: string): string }) {
  const totals = view.money.dated.totals, undated = view.money.undated.totals;
  const purchases = view.purchases;
  const shown = purchases.items.slice(0, 4);
  return (
    <div className="lp2-stack lp2-stack-tight">
      <p className="lp2-figure">
        <span className="lp2-figure-label">支出（購入日がこの期間・返金を差し引き）</span>
        <strong className="lp2-amount lp2-amount-large" data-testid="home-money-total">{formatYen(totals.total)}</strong>
      </p>
      {filtered && <p className="lp2-hint" data-testid="home-money-scope">選んだ領域の金額です（全領域では{formatYen(totals.all_domains_total)}）。複数の領域にまたがる配分は一度だけ数えます。</p>}
      {hasUnresolved(totals.unresolved) && (
        <p className="lp2-hint" data-testid="home-money-unresolved">
          {filtered ? `このほか、領域が決まっていない${unresolvedText(totals.unresolved)}があり、上の金額には含めていません。` : `うち${unresolvedText(totals.unresolved)}は領域が決まっていません。`}
        </p>
      )}
      {view.undated_purchases.total > 0 ? (
        <p className="lp2-hint" data-testid="home-money-undated">購入日が分からない{filtered ? "選んだ領域の" : ""}購入 {view.undated_purchases.total}件（{formatYen(undated.total)}）は、期間の金額に含めていません。</p>
      ) : undated.total !== 0 && (
        <p className="lp2-hint" data-testid="home-money-undated">購入日が分からない金額 {formatYen(undated.total)}は、期間の金額に含めていません。</p>
      )}
      {hasUnresolved(undated.unresolved) && (
        <p className="lp2-hint" data-testid="home-money-undated-unresolved">
          {filtered ? `購入日が分からない購入にも、領域が決まっていない${unresolvedText(undated.unresolved)}があり、どちらの金額にも含めていません。` : `購入日が分からない金額のうち${unresolvedText(undated.unresolved)}は領域が決まっていません。`}
        </p>
      )}
      <h3 className="lp2-subhead">この期間の購入</h3>
      {shown.length ? (
        <ul className="lp2-rows">
          {shown.map(purchase => <PurchaseRow key={purchase.id} purchase={purchase} href={purchaseHref(purchase.id)} />)}
        </ul>
      ) : <p className="lp2-empty">{filtered ? "この期間に、選んだ領域の購入はありません。" : "この期間の購入の記録はありません。"}</p>}
      {purchases.total > shown.length && <p className="lp2-hint">ほか{purchases.total - shown.length}件</p>}
    </div>
  );
}

function PurchaseRow({ purchase, href }: { purchase: ResourcePurchase; href: string }) {
  return (
    <li className="lp2-row-item">
      <span className="lp2-row-main">
        <Link href={href}>{purchase.title}</Link>
        <span className="lp2-meta">{purchase.purchased_on ? formatDate(purchase.purchased_on) : "購入日不明"}・{domainText(purchase.domains)}・{purchase.line_count}品目</span>
        {purchase.unknown_quantity_count > 0 && <span className="lp2-badge lp2-badge-warn">数量不明 {purchase.unknown_quantity_count}品目</span>}
      </span>
      <span className="lp2-amount">{formatYen(purchase.net_amount)}</span>
    </li>
  );
}

/**
 * Shared stock, all time: a number is shown as the current amount only when an observation makes it exact;
 * otherwise the recorded change is labelled as such, never as a remainder. Unknown is not zero.
 */
function Stock({ items, total, purchaseHref }: { items: ResourceInventory[]; total: number; purchaseHref(id: string): string }) {
  return (
    <div className="lp2-stack lp2-stack-tight">
      {items.some(item => item.stock.current.status !== "exact") && <p className="lp2-hint" data-testid="home-stock-unconfirmed">残量確認のない品目は記録上の増減だけで、今の残りは分かりません。</p>}
      {items.length ? (
        <ul className="lp2-rows">
          {items.map(item => {
            const source = item.sources.items[0];
            return (
              <li key={item.product_id} className="lp2-row-item">
                <span className="lp2-row-main">
                  <span className="lp2-row-title">{item.name}</span>
                  <span className="lp2-meta">{domainText(item.domains)}{source ? <>・<Link href={purchaseHref(source.purchase_id)} aria-label={`${item.name}の記録元の購入「${source.title}」`}>記録元の購入</Link></> : null}</span>
                  {item.stock.recorded.unknown_quantity_count > 0 && <span className="lp2-badge lp2-badge-warn">数量不明の記録 {item.stock.recorded.unknown_quantity_count}件</span>}
                </span>
                <span className="lp2-qty" data-testid={`home-stock-${item.product_id}`}>{item.stock.current.status === "exact" ? `今 ${formatQuantity(item.stock.current.quantity!)} ${item.unit}` : item.stock.current.status === "not_observed" ? `記録上 ${recordedChangeText(item.stock, item.unit)}` : currentStockText(item.stock, item.unit)}</span>
              </li>
            );
          })}
        </ul>
      ) : <p className="lp2-empty">記録した在庫はまだありません。</p>}
      {total > items.length && <p className="lp2-hint">ほか{total - items.length}品目</p>}
    </div>
  );
}

/**
 * Home while health or work information is hidden on it: no totals or counts that could include hidden records. One day
 * shows 「今日やること」 from the same Query, whose rows pass the same display rule (#213); a longer period lists the
 * timeline's allowed plans and actuals.
 */
function RestrictedHome() {
  const { state, now } = useView(), here = hrefWith("/home", state);
  const day = state.from === state.to ? state.from : null;
  const timeline = useLoad<TimelineView>(day === null ? timelineUrl({ ...state, status: "active" }, homeLimit) + "&surface=home" : null);
  const noop = useCallback(() => {}, []);
  return <div className="lp2-stack"><h1>ホーム</h1><p>表示設定で健康・仕事情報の一部を非表示にしています。混在する記録も非表示になります。</p><p>合算すると非表示の情報を含むため、ホームの時間・金銭・在庫の集計と確認件数は表示していません。未記録や0を意味しません。</p>
    {day !== null ? <TodayList key={`${day}|${state.tz}`} day={day} today={day === todayIn(state.tz, now)} state={state} here={here} title={day === todayIn(state.tz, now) ? "今日やること" : "この日にやること"} onChanged={noop} refresh={0} />
      : <section className="lp2-card"><h2>表示を許可した予定と記録</h2><LoadState outcome={timeline.outcome} noun="予定と記録" back={here} onReload={timeline.reload}>{view => <><TimelineDays items={view.items} state={state} returnTo={here}/>{!view.items.length && <p>この期間に表示できる予定と記録はありません。</p>}{view.has_more && <p>表示できる記録はほかにもあります。</p>}</>}</LoadState></section>}
    <nav className="lp2-actions" aria-label="専門画面で確認"><Link href={hrefWith("/manage/time",state)}>時間の専門画面</Link><Link href={hrefWith("/manage/money",state)}>金銭の専門画面</Link><Link href={hrefWith("/manage/inventory",state)}>在庫の専門画面</Link><Link href="/settings">表示設定を変える</Link></nav></div>;
}
