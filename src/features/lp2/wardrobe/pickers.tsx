"use client";

import { useState, type KeyboardEvent } from "react";
import type { PlanningPage, TaskListItem } from "@/contracts/lp2-planning";
import type { ReferencePage, ReferencePurchaseDto, ReferenceTransactionDto } from "@/contracts/lp2-references";
import type { TimelineView } from "../api";
import { Field } from "../fields";
import { useLoad } from "../hooks";
import { addDays, dayCount, formatDate, formatYen, isLocalDate } from "../model";
import { GuardedLink as Link } from "../Shell";
import { itemTimeLabel } from "../Timeline";
import { proofLineProblem } from "./flow";
import { usePaged } from "./hooks";
import {
  dateText, eligibility, emptyItemFilter, emptyOutfitFilter, itemKindLabels, itemKinds, itemListUrl, itemsOfLineUrl, maximumMembers, maximumPeriodDays, outfitListUrl, pickedOf,
  proofText, purchaseFactsUrl, purchaseHref, recordHref, referenceListUrl, taskListUrl, timelineUrl, transactionChoiceOf,
  type ActivityChoice, type ItemKind, type OutfitChoice, type OutfitDto, type OwnedItemDto, type PickedItem, type ProofChoice, type PurchaseFacts, type Purpose, type TaskChoice, type TransactionChoice, type WardrobePage,
} from "./model";
import { ItemFacts, PagedFooter, PagedState, taskStateLabel } from "./parts";

const wardrobePage = <T,>(page: WardrobePage<T>) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
const enter = (apply: () => void) => (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") { event.preventDefault(); apply(); } };

/**
 * Items found by name, every page on request. The chosen items are held by the caller, so a choice
 * on a page no longer shown, or one that is now cancelled or disposed, stays chosen and visible with
 * its state until the person removes it. Rows that cannot be newly chosen say why.
 */
export function ItemPicker({ id, purpose, multiple, selected, onChange, locked, label, members = [], kept = [] }: {
  id: string; purpose: Purpose; multiple: boolean; selected: readonly PickedItem[]; onChange(next: PickedItem[]): void; locked?: boolean; label: string;
  /** Items already in the record being changed; shown as such instead of as a new choice. */
  members?: readonly string[];
  /** Items the stored record already names: keeping them is not a new choice, whatever their state now. */
  kept?: readonly string[];
}) {
  const clothingOnly = purpose !== "care";
  const [typed, setTyped] = useState({ q: "", kind: "" as ItemKind | "" });
  const [query, setQuery] = useState(typed);
  const list = usePaged(itemListUrl({ ...emptyItemFilter, q: query.q, kind: clothingOnly ? "clothing" : query.kind }), wardrobePage<OwnedItemDto>, item => item.id);
  const apply = () => setQuery({ q: typed.q.trim().slice(0, 100), kind: typed.kind });
  const chosen = (itemId: string) => selected.some(item => item.id === itemId);
  const toggle = (item: OwnedItemDto, on: boolean) => {
    if (!multiple) { onChange(on ? [pickedOf(item)] : []); return; }
    onChange(on ? [...selected.filter(entry => entry.id !== item.id), pickedOf(item)] : selected.filter(entry => entry.id !== item.id));
  };
  const full = multiple && selected.length >= maximumMembers;
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`}>
      <legend>{label}</legend>
      <div className="lp2-wardrobe-chosen" aria-live="polite" data-testid={`${id}-chosen`}>
        {selected.length ? (
          <>
            <p className="lp2-hint">{multiple ? `${selected.length}点を選んでいます（最大${maximumMembers}点）。` : "選んでいる物:"}</p>
            <ul className="lp2-list">
              {selected.map(item => {
                const check = eligibility(item, purpose), keeping = kept.includes(item.id);
                return (
                  <li key={item.id} data-testid="chosen-item">
                    <span className="lp2-wardrobe-row">
                      <strong>{item.name}</strong> <ItemFacts item={item} />
                      {keeping ? <span className="lp2-hint">今の記録のまま残せます</span> : check.reason && <span className={check.selectable ? "lp2-hint" : "lp2-error"}>{check.reason}</span>}
                      <button type="button" className="lp2-button lp2-quiet lp2-wardrobe-small" onClick={() => onChange(selected.filter(entry => entry.id !== item.id))} aria-label={`${item.name}を選択から外す`}>外す</button>
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        ) : <p className="lp2-hint">まだ選んでいません。</p>}
      </div>
      <div className="lp2-row">
        <Field id={`${id}-q`} label={clothingOnly ? "服を名前で探す" : "持ち物を名前で探す"}>
          <input id={`${id}-q`} type="search" maxLength={100} autoComplete="off" value={typed.q} onChange={event => setTyped({ ...typed, q: event.target.value })} onKeyDown={enter(apply)} />
        </Field>
        {!clothingOnly && (
          <Field id={`${id}-kind`} label="種類">
            <select id={`${id}-kind`} value={typed.kind} onChange={event => setTyped({ ...typed, kind: event.target.value as ItemKind | "" })}>
              <option value="">すべて</option>
              {itemKinds.map(kind => <option key={kind} value={kind}>{itemKindLabels[kind]}</option>)}
            </select>
          </Field>
        )}
      </div>
      <div><button type="button" className="lp2-button" onClick={apply}>この条件で探す</button></div>
      <p className="lp2-hint">有効な{clothingOnly ? "衣服" : "持ち物"}{query.q ? `のうち「${query.q}」を名前に含むもの` : ""}{!clothingOnly && query.kind ? `（${itemKindLabels[query.kind]}）` : ""}を表示しています。</p>
      <PagedState list={list} noun="持ち物" />
      {list.items.length > 0 && (
        <ul className="lp2-wardrobe-pick" data-testid={`${id}-options`}>
          {list.items.map(item => {
            const picked = pickedOf(item), check = eligibility(picked, purpose), member = members.includes(item.id), on = chosen(item.id);
            const inputId = `${id}-pick-${item.id}`;
            return (
              <li key={item.id}>
                <label htmlFor={inputId} className="lp2-wardrobe-option">
                  <input id={inputId} type={multiple ? "checkbox" : "radio"} name={multiple ? undefined : `${id}-pick`} checked={on || member}
                    disabled={member || (!on && (!check.selectable || full))} onChange={event => toggle(item, event.target.checked)} />
                  <span className="lp2-wardrobe-row"><span>{item.name}</span> <ItemFacts item={picked} />
                    {member ? <span className="lp2-hint">すでに含まれています</span> : check.reason && <span className="lp2-hint">{check.reason}</span>}
                    {item.clothing?.category && <span className="lp2-hint">{item.clothing.category}</span>}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">条件に合う{clothingOnly ? "衣服" : "持ち物"}はありません。</p>}
      {full && <p className="lp2-hint">選べるのは{maximumMembers}点までです。</p>}
      <PagedFooter list={list} noun="持ち物" unit="点" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
    </fieldset>
  );
}

/** Active Outfits by name; the choice carries the set as read, and is read again in full before saving. */
export function OutfitPicker({ id, selected, onChange, locked }: { id: string; selected: OutfitChoice | null; onChange(next: OutfitChoice | null): void; locked?: boolean }) {
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const list = usePaged(outfitListUrl({ ...emptyOutfitFilter, q: query }), wardrobePage<OutfitDto>, outfit => outfit.id);
  const apply = () => setQuery(typed.trim().slice(0, 100));
  const choose = (outfit: OutfitDto) => onChange({ id: outfit.id, name: outfit.name, revision: outfit.revision, status: outfit.status, members: outfit.items.map(pickedOf) });
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`}>
      <legend>組合せを選ぶ</legend>
      {selected && <p data-testid={`${id}-chosen`}>選んでいる組合せ: <strong>{selected.name}</strong>（服{selected.members.length}点）</p>}
      {selected && <div><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)}>組合せの選択を外す</button></div>}
      <Field id={`${id}-q`} label="組合せを名前で探す">
        <input id={`${id}-q`} type="search" maxLength={100} autoComplete="off" value={typed} onChange={event => setTyped(event.target.value)} onKeyDown={enter(apply)} />
      </Field>
      <div><button type="button" className="lp2-button" onClick={apply}>この条件で探す</button></div>
      <PagedState list={list} noun="組合せ" />
      {list.items.length > 0 && (
        <ul className="lp2-wardrobe-pick" data-testid={`${id}-options`}>
          {list.items.map(outfit => {
            const blocked = outfit.items.filter(item => !item.available).length, inputId = `${id}-outfit-${outfit.id}`;
            return (
              <li key={outfit.id}>
                <label htmlFor={inputId} className="lp2-wardrobe-option">
                  <input id={inputId} type="radio" name={`${id}-outfit`} checked={selected?.id === outfit.id} onChange={() => choose(outfit)} />
                  <span className="lp2-wardrobe-row"><span>{outfit.name}</span> <span className="lp2-badge">服{outfit.items.length}点</span>
                    {blocked > 0 && <span className="lp2-badge lp2-badge-warn">通常の着用には選べない服{blocked}点</span>}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">条件に合う組合せはありません。</p>}
      <PagedFooter list={list} noun="組合せ" unit="件" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
    </fieldset>
  );
}

/** A period of at most 366 days, applied explicitly. */
function PeriodFields({ id, from, to, onApply, label }: { id: string; from: string; to: string; onApply(from: string, to: string): void; label: string }) {
  const [draft, setDraft] = useState({ from, to });
  const [error, setError] = useState("");
  const apply = () => {
    if (!isLocalDate(draft.from) || !isLocalDate(draft.to)) { setError("開始日と終了日を入力してください。"); return; }
    if (draft.from > draft.to) { setError("終了日は開始日以降にしてください。"); return; }
    if (dayCount(draft.from, draft.to) > maximumPeriodDays) { setError(`期間は${maximumPeriodDays}日以内にしてください。`); return; }
    setError(""); onApply(draft.from, draft.to);
  };
  return (
    <div className="lp2-stack lp2-stack-tight">
      <div className="lp2-row">
        <Field id={`${id}-from`} label={`${label}（開始日）`}><input id={`${id}-from`} type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></Field>
        <Field id={`${id}-to`} label={`${label}（終了日）`}><input id={`${id}-to`} type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></Field>
      </div>
      {error && <p role="alert" className="lp2-error">{error}</p>}
      <div><button type="button" className="lp2-button" onClick={apply}>この期間で探す</button></div>
    </div>
  );
}

/** One optional existing Activity as evidence, found on the timeline. Nothing is created and no time is inferred. */
export function ActivityPicker({ id, selected, onChange, locked, tz, around }: { id: string; selected: ActivityChoice | null; onChange(next: ActivityChoice | null): void; locked?: boolean; tz: string; around: string }) {
  const [period, setPeriod] = useState<{ from: string; to: string } | null>(null);
  const list = usePaged(period ? timelineUrl(period.from, period.to, tz) : null, (view: TimelineView) => ({
    items: view.items.filter(item => item.type === "activity"), total: null, cursor: view.has_more ? view.next_cursor : null,
  }), item => item.id);
  const start = isLocalDate(around) ? around : "";
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`}>
      <legend>関連する活動（任意）</legend>
      <p className="lp2-hint">記録済みの活動を証拠として結び付けるだけです。活動や時間は新しく作らず、時刻も推測しません。</p>
      <p data-testid={`${id}-chosen`}>関連付ける活動: <strong>{selected ? selected.title : "なし"}</strong>{selected && <span className="lp2-muted"> {selected.detail}</span>}
        {selected && selected.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み（今の関連として残せます）</span>}</p>
      {selected && <div><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)}>活動との関連をなくす</button></div>}
      {period === null ? (
        <div><button type="button" className="lp2-button" onClick={() => setPeriod({ from: start || around, to: start || around })} disabled={!start}>{start ? `${formatDate(start)}の活動から選ぶ` : "先に日付を入力してください"}</button></div>
      ) : (
        <>
          <PeriodFields id={`${id}-period`} from={period.from} to={period.to} label="活動を探す期間" onApply={(from, to) => setPeriod({ from, to })} />
          <PagedState list={list} noun="活動" />
          {list.items.length > 0 && (
            <ul className="lp2-wardrobe-pick" data-testid={`${id}-options`}>
              {list.items.map(item => {
                const inputId = `${id}-activity-${item.id}`, title = item.title ?? (item.activity_kind === "bed_interval" ? "就床区間" : "（内容なし）");
                const detail = `${formatDate(item.day)} ${itemTimeLabel(item, tz)}`;
                return (
                  <li key={item.id}>
                    <label htmlFor={inputId} className="lp2-wardrobe-option">
                      <input id={inputId} type="radio" name={`${id}-activity`} checked={selected?.id === item.id} onChange={() => onChange({ id: item.id, title, detail, status: item.status, revision: item.revision })} />
                      <span className="lp2-wardrobe-row"><span>{title}</span> <span className="lp2-hint">{detail}</span></span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {!list.loading && !list.failure && list.items.length === 0 && !list.hasMore && <p className="lp2-empty">この期間の有効な活動はありません。</p>}
          <PagedFooter list={list} noun="活動" unit="件" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
        </>
      )}
    </fieldset>
  );
}

/** One optional existing Task as evidence. The Task is never completed or changed. */
export function TaskPicker({ id, selected, onChange, locked }: { id: string; selected: TaskChoice | null; onChange(next: TaskChoice | null): void; locked?: boolean }) {
  const [state, setState] = useState("");
  const [open, setOpen] = useState(false);
  const list = usePaged(open ? taskListUrl(state) : null, (page: PlanningPage<TaskListItem>) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null }), task => task.id);
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`}>
      <legend>関連するタスク（任意）</legend>
      <p className="lp2-hint">記録済みのタスクを結び付けるだけです。タスクを完了にはしません。</p>
      <p data-testid={`${id}-chosen`}>関連付けるタスク: <strong>{selected ? selected.title : "なし"}</strong>{selected && <span className="lp2-muted"> {selected.detail}</span>}
        {selected && selected.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み（今の関連として残せます）</span>}</p>
      {selected && <div><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)}>タスクとの関連をなくす</button></div>}
      {!open ? <div><button type="button" className="lp2-button" onClick={() => setOpen(true)}>タスクから選ぶ</button></div> : (
        <>
          <Field id={`${id}-state`} label="タスクの状態">
            <select id={`${id}-state`} value={state} onChange={event => setState(event.target.value)}>
              <option value="">すべて</option><option value="todo">未完了</option><option value="completed">完了</option><option value="skipped">見送り</option>
            </select>
          </Field>
          <PagedState list={list} noun="タスク" />
          {list.items.length > 0 && (
            <ul className="lp2-wardrobe-pick" data-testid={`${id}-options`}>
              {list.items.map(task => {
                const inputId = `${id}-task-${task.id}`, detail = `${taskStateLabel(task.state)}${task.intended_on ? `・予定日 ${dateText(task.intended_on)}` : ""}`;
                return (
                  <li key={task.id}>
                    <label htmlFor={inputId} className="lp2-wardrobe-option">
                      <input id={inputId} type="radio" name={`${id}-task`} checked={selected?.id === task.id} onChange={() => onChange({ id: task.id, title: task.title, detail, status: task.status, revision: task.revision })} />
                      <span className="lp2-wardrobe-row"><span>{task.title}</span> <span className="lp2-hint">{detail}</span></span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">条件に合う有効なタスクはありません。</p>}
          <PagedFooter list={list} noun="タスク" unit="件" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
        </>
      )}
    </fieldset>
  );
}

function TransactionRows({ id, url, selected, onChange, heading }: { id: string; url: string; selected: TransactionChoice | null; onChange(next: TransactionChoice): void; heading: string }) {
  const list = usePaged(url, wardrobePage<ReferenceTransactionDto>, entry => entry.id);
  return (
    <section className="lp2-stack lp2-stack-tight" aria-labelledby={`${id}-heading`} data-testid={`${id}-page`}>
      <h4 id={`${id}-heading`}>{heading}</h4>
      <PagedState list={list} noun="支払い" />
      {list.items.length > 0 && <ul className="lp2-wardrobe-pick">
        {list.items.map(entry => {
          const inputId = `${id}-transaction-${entry.id}`, option = transactionChoiceOf(entry);
          return <li key={entry.id}><label htmlFor={inputId} className="lp2-wardrobe-option">
            <input id={inputId} type="radio" name={`${id}-transaction`} checked={selected?.id === entry.id} onChange={() => onChange(option)} />
            <span className="lp2-wardrobe-row"><span>{option.title}</span> <span className="lp2-hint">{option.detail}</span></span>
          </label></li>;
        })}
      </ul>}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">該当する支払いはありません。</p>}
      <PagedFooter list={list} noun="支払い" unit="件" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
    </section>
  );
}
/** One optional existing payment as evidence, from the purchase records. No payment is created. */
export function TransactionPicker({ id, selected, onChange, locked, around }: { id: string; selected: TransactionChoice | null; onChange(next: TransactionChoice | null): void; locked?: boolean; tz: string; around: string }) {
  const [period, setPeriod] = useState<{ from: string; to: string } | null>(null);
  const start = isLocalDate(around) ? `${around.slice(0, 8)}01` : "";
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`}>
      <legend>関連する支払い（任意）</legend>
      <p className="lp2-hint">購入として記録済みの支払いを結び付けるだけです。新しい支払いは記録しません。</p>
      <p data-testid={`${id}-chosen`}>関連付ける支払い: <strong>{selected ? selected.title : "なし"}</strong>{selected && <span className="lp2-muted"> {selected.detail}</span>}
        {selected && selected.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み（今の関連として残せます）</span>}</p>
      {selected && <div><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)}>支払いとの関連をなくす</button></div>}
      {period === null ? (
        <div><button type="button" className="lp2-button" onClick={() => setPeriod({ from: start, to: addDays(start, 30) > around ? around : addDays(start, 30) })} disabled={!start}>{start ? "購入の支払いから選ぶ" : "先に日付を入力するか、日付不明を外してください"}</button></div>
      ) : (
        <>
          <PeriodFields id={`${id}-period`} from={period.from} to={period.to} label="購入日の期間" onApply={(from, to) => setPeriod({ from, to })} />
          <p className="lp2-hint">期間は関連する購入の日付です。購入日不明の取引は別に探せます。</p>
          <TransactionRows id={`${id}-dated`} url={referenceListUrl("transactions", period, false)} selected={selected} onChange={onChange} heading="購入日がこの期間の支払い" />
          <TransactionRows id={`${id}-undated`} url={referenceListUrl("transactions", period, true)} selected={selected} onChange={onChange} heading="購入日が分からない取引" />
        </>
      )}
    </fieldset>
  );
}

function PurchaseLines({ id, purchaseId, selected, onChange }: { id: string; purchaseId: string; selected: ProofChoice | null; onChange(next: ProofChoice): void }) {
  const { current, reload } = useLoad<PurchaseFacts>(purchaseFactsUrl(purchaseId));
  if (current === null) return <p role="status" className="lp2-muted">明細を読み込んでいます…</p>;
  if (current.kind !== "ok") return <div role="alert" className="lp2-notice lp2-warn"><p>{current.kind === "rejected" ? current.message : "明細を読み込めませんでした。"}</p><div><button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button></div></div>;
  const facts = current.data, lines = facts.lines.filter(line => line.status === "active");
  return (
    <div className="lp2-stack lp2-stack-tight">
    <div><button type="button" className="lp2-button lp2-quiet" onClick={reload}>候補を最新にする</button></div>
    <ul className="lp2-list lp2-wardrobe-lines" data-testid={`${id}-lines`}>
      {lines.map((line, index) => {
        const reason = proofLineProblem(facts, line);
        return (
          <li key={line.id} data-testid="proof-line">
            <p><strong>{line.name}</strong> <span className="lp2-muted">{line.quantity === null ? "数量不明" : `${String(line.quantity)}${line.unit}`}・明細の金額 {formatYen(line.amount)}</span></p>
            {reason ? <p className="lp2-hint">{reason}</p> : selected?.lineId === line.id ? <p className="lp2-hint">この明細を選んでいます。</p> : (
              <div><button type="button" className="lp2-button" aria-label={`明細${index + 1}「${line.name}」：この明細を取得元にする`} onClick={() => onChange({ lineId: line.id, purchaseId: facts.purchase.id, purchaseTitle: facts.purchase.title, purchasedOn: facts.purchase.purchased_on,
                productName: line.name, lineStatus: line.status, purchaseStatus: facts.purchase.status, amount: line.amount, quantity: line.quantity, unit: line.unit,
                refs: facts.refs.filter(ref => [line.id, line.product_id, facts.purchase.id].includes(ref.id)) })}>この明細を取得元にする</button></div>
            )}
          </li>
        );
      })}
      {!lines.length && <li>有効な明細はありません。</li>}
    </ul>
    </div>
  );
}
function PurchaseList({ id, url, open, onOpen, selected, onChange, heading }: { id: string; url: string; open: string | null; onOpen(id: string | null): void; selected: ProofChoice | null; onChange(next: ProofChoice): void; heading: string }) {
  const list = usePaged<ReferencePage<ReferencePurchaseDto>, ReferencePurchaseDto>(url, wardrobePage<ReferencePurchaseDto>, purchase => purchase.id);
  return (
    <section className="lp2-stack lp2-stack-tight" aria-labelledby={`${id}-heading`} data-testid={`${id}-page`}>
      <h4 id={`${id}-heading`}>{heading}</h4>
      <PagedState list={list} noun="購入" />
      {list.items.length > 0 && <ul className="lp2-list">
        {list.items.map((purchase, index) => <li key={purchase.id} data-testid="proof-purchase">
          <span className="lp2-wardrobe-row"><strong>{purchase.title}</strong> <span className="lp2-hint">{dateText(purchase.purchased_on, "購入日不明")}</span>
            <button type="button" className="lp2-button lp2-quiet lp2-wardrobe-small" aria-label={`${heading}の${index + 1}件目「${purchase.title}」の${open === purchase.id ? "明細を閉じる" : "明細を見る"}`} aria-expanded={open === purchase.id} aria-controls={`${id}-${purchase.id}`} onClick={() => onOpen(open === purchase.id ? null : purchase.id)}>{open === purchase.id ? "明細を閉じる" : "明細を見る"}</button>
          </span>
          <div id={`${id}-${purchase.id}`} hidden={open !== purchase.id}>{open === purchase.id && <PurchaseLines id={`${id}-${purchase.id}`} purchaseId={purchase.id} selected={selected} onChange={onChange} />}</div>
        </li>)}
      </ul>}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">該当する購入はありません。</p>}
      <PagedFooter list={list} noun="購入" unit="件" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
    </section>
  );
}
/** The other items that already name this line: the same purchase may prove several objects, never split in money. */
function LineItems({ lineId, tz, self }: { lineId: string; tz: string; self?: string }) {
  const list = usePaged(itemsOfLineUrl(lineId), wardrobePage<OwnedItemDto>, item => item.id);
  if (list.loading || list.failure) return null;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="proof-shared">
      <p className="lp2-hint">{list.total ? `今この明細を取得元にしている所有物の記録は${list.total}点です（取消済みの記録を含みます）。` : "今この明細を取得元にしている所有物の記録はありません。"}</p>
      {list.items.length > 0 && <ul className="lp2-list">{list.items.map(item => <li key={item.id}><Link href={recordHref("owned_item", item.id, tz)}>{item.name}</Link>{item.id === self && "（この所有物）"} <ItemFacts item={pickedOf(item)} /></li>)}</ul>}
      <PagedFooter list={list} noun="所有物" unit="点" />
      <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
    </div>
  );
}

/**
 * The optional acquisition proof: purchases are traversed by period (and those without a date),
 * each purchase's own lines are read, and only an active durable line of an active purchase and
 * Product can be newly chosen. An existing proof that was later cancelled stays until removed.
 */
export function ProofPicker({ id, selected, stored, onChange, locked, tz, today, itemId }: {
  id: string; selected: ProofChoice | null; stored: ProofChoice | null; onChange(next: ProofChoice | null): void; locked?: boolean; tz: string; today: string; itemId?: string;
}) {
  const [period, setPeriod] = useState<{ from: string; to: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const unavailable = selected && (selected.lineStatus !== "active" || selected.purchaseStatus !== "active");
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`}>
      <legend>取得元の購入（任意）</legend>
      <p className="lp2-hint">記録済みの購入のうち、衣服・耐久品の明細を選べます。金額は購入の記録のままで、所有物ごとに分けません。購入や在庫は新しく作りません。</p>
      <div data-testid={`${id}-chosen`} className="lp2-stack lp2-stack-tight">
        <p>取得元: <strong>{proofText(selected)}</strong>{selected && selected.amount !== null && <span className="lp2-muted">（明細の金額 {formatYen(selected.amount)}・この所有物の値段ではありません）</span>}</p>
        {unavailable && <p className="lp2-notice lp2-warn">この取得元の購入または明細は取消済みです。履歴として残すか、外せます。取消済みの明細を新しく選ぶことはできません。</p>}
        {selected && selected.lineId !== stored?.lineId && stored && <p className="lp2-hint">保存すると、今の取得元（{proofText(stored)}）から付け替えます。</p>}
        {selected && (
          <div className="lp2-actions">
            <Link href={purchaseHref(selected.purchaseId, tz)}>購入の記録を開く</Link>
            <button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)}>取得元を外す</button>
            {stored && selected.lineId !== stored.lineId && <button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(stored)}>元の取得元に戻す</button>}
          </div>
        )}
        {!selected && stored && <div><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(stored)}>元の取得元に戻す</button></div>}
        {selected && <LineItems key={selected.lineId} lineId={selected.lineId} tz={tz} self={itemId} />}
      </div>
      {period === null ? (
        <div><button type="button" className="lp2-button" onClick={() => setPeriod({ from: addDays(today, -(maximumPeriodDays - 1)), to: today })}>購入の記録から選ぶ</button></div>
      ) : (
        <>
          <PeriodFields id={`${id}-period`} from={period.from} to={period.to} label="購入日の期間" onApply={(from, to) => { setOpen(null); setPeriod({ from, to }); }} />
          <PurchaseList id={`${id}-dated`} url={referenceListUrl("purchase-history", period, false)} open={open} onOpen={setOpen} selected={selected} onChange={onChange} heading="購入日がこの期間の購入" />
          <PurchaseList id={`${id}-undated`} url={referenceListUrl("purchase-history", period, true)} open={open} onOpen={setOpen} selected={selected} onChange={onChange} heading="購入日が分からない購入" />
        </>
      )}
    </fieldset>
  );
}
