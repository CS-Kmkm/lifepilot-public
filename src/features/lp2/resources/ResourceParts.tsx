"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { DomainPicker, Field } from "../fields";
import { addDays, dayCount, domainLabels, domains, domainText, formatPeriod, hasUnresolved, hrefWith, isLocalDate, maximumRangeDays, statusLabels, statuses, todayIn, type Domain, type Status, type ViewState } from "../model";
import { againEntryHref } from "../AgainPanel";
import { GuardedLink as Link, useShell } from "../Shell";
import { isValidTimezone } from "../zoned";
import { inventoryHref } from "../inventory/inventoryApi";
import { purchaseDateText } from "./purchase";
import { currentStockText, formatYen, levelLabels, productKindLabel, purchaseHref, recordedChangeText, stockBasisNote, stockReasonTexts, type ResourceInventory, type ResourceList, type ResourceMoneyTotals, type ResourcePurchase, type ResourceTransaction } from "./resourceApi";
import "./resources.css";

/** Count and cap of a bounded list, so a shortened list is never read as all there is. */
export function ListMeta({ list, noun, testId }: { list: ResourceList<unknown>; noun: string; testId?: string }) {
  return (
    <p className="lp2-hint" data-testid={testId}>
      {list.has_more ? `全${list.total}${noun}のうち、最初の${list.items.length}${noun}を表示しています。表示の上限に達したため、残りはここに出ていません。` : `${list.total}${noun}`}
    </p>
  );
}

/**
 * Period, zone, Domain and (for history) status conditions of a resource page. Period steps are
 * links; applying the form pushes a new URL after the shell accepted leaving, so reload and
 * Back/Forward restore exactly these conditions. Keyed by the URL by its parent. now is the shown
 * page's clock (useView), so "今月" names the same month as the page's own default period.
 */
export function ResourceFilters({ path, state, now, showDomains = true, showStatus = false, showPeriod = true, extra }: { path: string; state: ViewState; now: Date; showDomains?: boolean; showStatus?: boolean; showPeriod?: boolean; /** Validated page-specific conditions kept on every period link and apply. */ extra?: Record<string, string | undefined> }) {
  const router = useRouter();
  const { confirmLeave } = useShell();
  const [draft, setDraft] = useState(state);
  const [error, setError] = useState("");
  const apply = (event: FormEvent) => {
    event.preventDefault();
    if (!isLocalDate(draft.from) || !isLocalDate(draft.to)) { setError("開始日と終了日を入力してください。"); return; }
    if (draft.from > draft.to) { setError("終了日は開始日以降にしてください。"); return; }
    if (dayCount(draft.from, draft.to) > maximumRangeDays) { setError(`期間は${maximumRangeDays}日以内にしてください。`); return; }
    if (!isValidTimezone(draft.tz)) { setError("タイムゾーンをAsia/Tokyoのような地域名で入力してください。"); return; }
    setError("");
    if (confirmLeave()) router.push(hrefWith(path, draft, extra));
  };
  const length = dayCount(state.from, state.to);
  const shifted = (days: number) => hrefWith(path, { ...state, from: addDays(state.from, days), to: addDays(state.to, days) }, extra);
  const today = todayIn(state.tz, now);
  const step = length === 1 ? "日" : `${length}日`;
  return (
    <section className="lp2-card lp2-filters" aria-label="表示する条件">
      {showPeriod && (
        <div className="lp2-actions lp2-period-nav">
          <Link className="lp2-button" href={shifted(-length)}>← 前の{step}</Link>
          <Link className="lp2-button" href={hrefWith(path, { ...state, from: `${today.slice(0, 8)}01`, to: today }, extra)}>今月</Link>
          <Link className="lp2-button" href={shifted(length)}>次の{step} →</Link>
        </div>
      )}
      <p data-testid="view-conditions">
        {showPeriod ? formatPeriod(state.from, state.to) : "これまでの記録すべて"}・{state.tz}{showDomains ? `・領域: ${state.domains.length ? domainText(state.domains) : "すべて"}` : ""}{showStatus ? `・活動と予定: ${statusLabels[state.status]}` : ""}
      </p>
      <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={apply} noValidate>
          {showPeriod && (
            <div className="lp2-row">
              <Field id="filter-from" label="開始日"><input id="filter-from" type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></Field>
              <Field id="filter-to" label="終了日"><input id="filter-to" type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></Field>
            </div>
          )}
          <Field id="filter-tz" label="タイムゾーン" hint="今日・今月の区切りをこの地域の日付で決めます。購入日は記録した日付のまま扱います。">
            <input id="filter-tz" type="text" spellCheck={false} autoComplete="off" value={draft.tz} onChange={event => setDraft({ ...draft, tz: event.target.value.trim() })} aria-describedby="filter-tz-hint" />
          </Field>
          {showDomains && <DomainPicker id="filter-domains" value={draft.domains} onChange={next => setDraft({ ...draft, domains: next })} />}
          {showStatus && (
            <Field id="filter-status" label="活動と予定の状態">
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

/** Active purchases with their own net amount; each opens the source purchase with this view and return. */
export function PurchaseRows({ list, state, returnTo, empty, testId, again = false }: { list: ResourceList<ResourcePurchase>; state: ViewState; returnTo: string; empty: string; testId: string;
  /** Offer 同じ内容で記録 on each row (#212): a new purchase from this one's title and lines. */
  again?: boolean }) {
  return (
    <div className="lp2-stack" data-testid={testId}>
      {list.items.length ? (
        <ul className="lp2-list">
          {list.items.map(purchase => (
            <li key={purchase.id} data-testid="purchase-row" data-purchase-id={purchase.id}>
              <Link href={purchaseHref(purchase.id, state, returnTo)}>{purchase.title}</Link>
              <span className="lp2-muted"> {purchaseDateText(purchase.purchased_on)}・購入全体 <span data-testid="purchase-net">{formatYen(purchase.net_amount)}</span>・明細{purchase.line_count}件・{domainText(purchase.domains)}</span>
              {purchase.unknown_quantity_count > 0 && <span className="lp2-badge lp2-badge-warn">数量不明 {purchase.unknown_quantity_count}件</span>}
              {again && <> <Link href={againEntryHref({ type: "purchase", id: purchase.id }, state.tz, returnTo)} className="lp2-again-link" aria-label={`「${purchase.title}」と同じ内容で記録`}>同じ内容で記録</Link></>}
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">{empty}</p>}
      <ListMeta list={list} noun="件" />
    </div>
  );
}

function Amount({ label, value, testId, children }: { label: string; value: number; testId: string; children?: ReactNode }) {
  return <div><dt>{label}</dt><dd data-testid={testId}>{formatYen(value)}{children}</dd></div>;
}
interface Part { key: string; label: string; value: number; note?: string; caveat: boolean }
/**
 * Canonical totals of one money section, shown as read. With a Domain filter the named total covers
 * qualifying allocations once; amounts without a decided Domain stay a separate figure outside it.
 * Every nonzero amount that is unclassified, unallocated or counted once across Domains stays open
 * under the totals, even when the unresolved net is zero; zero parts, the single-Domain breakdown
 * and the account note sit in the named details. Each figure is rendered once, with its own test id.
 */
export function MoneyTotals({ totals, selected, testId }: { totals: ResourceMoneyTotals; selected: readonly Domain[]; testId: string }) {
  const filtered = selected.length > 0;
  const unresolved = hasUnresolved(totals.unresolved);
  const parts: Part[] = [
    ...domains.filter(domain => totals.named.by_domain[domain] !== undefined)
      .map(domain => ({ key: `domain-${domain}`, label: `${domainLabels[domain]}だけの明細`, value: totals.named.by_domain[domain]!, caveat: false })),
    { key: "multi", label: "複数の領域の明細", value: totals.named.multi_domain_unallocated, note: "（領域ごとに分けず、一度だけ数えます）", caveat: true },
    { key: "unclassified", label: "未分類の明細", value: totals.unresolved.unclassified_assigned, caveat: true },
    { key: "unallocated", label: "明細に配分していない金額", value: totals.unresolved.amount_unallocated, caveat: true },
    { key: "unknown-account", label: "支払い口座が未記録", value: totals.unknown_account_amount, note: "（口座の残高ではありません）", caveat: false },
  ];
  const open = parts.filter(part => part.caveat && part.value !== 0);
  const folded = parts.filter(part => !open.includes(part));
  const row = (part: Part) => <div key={part.key}><dt>{part.label}</dt><dd data-testid={`${testId}-${part.key}`}>{formatYen(part.value)}{part.note}</dd></div>;
  const unresolvedAmount = <Amount label="領域が決まっていない金額" value={totals.unresolved.total} testId={`${testId}-unresolved`} />;
  const scopeNote = filtered ? "領域が決まっていない金額は、選んだ領域の支出に含めていません。" : "支出には、領域が決まっていない金額も含みます。";
  return (
    <div className="lp2-stack lp2-stack-tight">
      <dl className="lp2-numbers">
        <Amount label={filtered ? `${domainText(selected)}の支出` : "支出（返金を差し引いた額）"} value={totals.total} testId={`${testId}-total`} />
        {filtered && <Amount label="全領域の支出" value={totals.all_domains_total} testId={`${testId}-all`} />}
        {(filtered || unresolved) && unresolvedAmount}
      </dl>
      {open.length > 0 && <dl className="lp2-facts lp2-money-parts">{open.map(row)}</dl>}
      {(filtered || unresolved) && <p className="lp2-hint">{scopeNote}</p>}
      <details className="lp2-disclosure">
        <summary>内訳（領域別・口座）</summary>
        {!(filtered || unresolved) && <dl className="lp2-numbers lp2-money-quiet">{unresolvedAmount}</dl>}
        <dl className="lp2-facts lp2-money-parts">{folded.map(row)}</dl>
        {!(filtered || unresolved) && <p className="lp2-hint">{scopeNote}</p>}
      </details>
    </div>
  );
}

/**
 * Expense and refund entries, each linking to its source purchase. amount is the entry itself; the
 * share of the selected Domains is shown under a filter, and the share without a Domain whenever it
 * is not zero. A missing account is the same for every entry and is summed in the section's details.
 */
export function TransactionRows({ list, state, returnTo, filtered, testId }: { list: ResourceList<ResourceTransaction>; state: ViewState; returnTo: string; filtered: boolean; testId: string }) {
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid={testId}>
      {list.items.length ? (
        <ul className="lp2-list">
          {list.items.map(entry => (
            <li key={entry.id} data-testid="transaction-row" data-purchase-id={entry.purchase_id}>
              <Link href={purchaseHref(entry.purchase_id, state, returnTo)}>{entry.title}</Link>
              <span className={entry.kind === "refund" ? "lp2-badge lp2-badge-warn" : "lp2-badge"}>{entry.kind === "refund" ? "返金" : "支出"}</span>
              <span className="lp2-muted"> {purchaseDateText(entry.purchased_on)}・{entry.kind === "refund" ? "返金額" : "支払額"} {formatYen(entry.amount)}
                {filtered && `・選んだ領域の分 ${formatYen(entry.selected_amount)}`}{entry.unresolved_amount !== 0 && `・領域未定 ${formatYen(entry.unresolved_amount)}`}</span>
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件の支出・返金の記録はありません。</p>}
      <ListMeta list={list} noun="件" />
    </div>
  );
}

/**
 * Shared stock by Product id; same-name Products stay separate rows. The current amount comes from the last
 * observation and later recorded changes; the recorded change is all-time and never a balance. Unknown
 * magnitudes are counted apart, never as zero.
 */
export function InventoryRows({ list, state, returnTo, testId, showSources = true }: { list: ResourceList<ResourceInventory>; state: ViewState; returnTo: string; testId: string; showSources?: boolean }) {
  return (
    <div className="lp2-stack" data-testid={testId}>
      {list.items.length ? (
        <ul className="lp2-list">
          {list.items.map(item => (
            <li key={item.product_id} data-testid="inventory-item" data-product-id={item.product_id}>
              <p><Link href={inventoryHref(item.product_id, state, returnTo)} data-testid="inventory-detail-link"><strong>{item.name}</strong></Link> <span className="lp2-badge">{productKindLabel(item.product_kind)}</span></p>
              <p>今の在庫: <span data-testid="inventory-current">{currentStockText(item.stock, item.unit)}</span>
                {stockReasonTexts(item.stock).map(reason => <span key={reason} className="lp2-badge lp2-badge-warn">{reason}</span>)}
              </p>
              {item.stock.base && <p className="lp2-muted" data-testid="inventory-base">最後の残量確認: {item.stock.base.value.kind === "exact" ? `${item.stock.base.value.quantity}${item.unit}` : item.stock.base.value.kind === "level" ? `「${levelLabels[item.stock.base.value.level]}」` : "不明"}・{item.stock.base.observed_on ? purchaseDateText(item.stock.base.observed_on) : "確認日不明"}</p>}
              <p>記録上の増減（全期間）: <span data-testid="inventory-recorded">{recordedChangeText(item.stock, item.unit)}</span>
                {item.stock.recorded.unknown_quantity_count > 0 && <span className="lp2-badge lp2-badge-warn" data-testid="inventory-unknown">数量不明の記録 {item.stock.recorded.unknown_quantity_count}件（増減に含めていません）</span>}
              </p>
              <p className="lp2-muted">領域: {domainText(item.domains)}</p>
              {showSources && item.sources.items.length > 0 && (
                <details>
                  <summary>購入元（{item.sources.total}件）</summary>
                  <ul className="lp2-list">
                    {item.sources.items.map(source => (
                      <li key={source.purchase_id}><Link href={purchaseHref(source.purchase_id, state, returnTo)}>{source.title}</Link> <span className="lp2-muted">{purchaseDateText(source.purchased_on)}</span></li>
                    ))}
                  </ul>
                  {item.sources.has_more && <ListMeta list={item.sources} noun="件" />}
                </details>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件で在庫を管理している品目はありません。</p>}
      <ListMeta list={list} noun="品目" />
      <p className="lp2-hint">{stockBasisNote}期間の指定には関係なく、これまでの記録すべてから数えています。</p>
    </div>
  );
}
