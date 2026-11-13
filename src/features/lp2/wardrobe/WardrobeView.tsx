"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import type { RecordRef } from "../api";
import { StatusBadge } from "../detail";
import { CommandStatus, Field, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { formatDate, isLocalDate, isUuid, todayIn } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { assertOutfitUnchanged, blockedReason, freshActivity, freshItems, freshLine, freshOutfit, freshTask, freshTransaction, type Read } from "./flow";
import { CareFields, ItemFields, OutfitFields, WearFields } from "./forms";
import { useFreshRead, usePaged, useReturnFocus } from "./hooks";
import { ItemPicker } from "./pickers";
import {
  buildItem, buildOutfit, careCreatePayload, careDateText, careKindLabels, careKinds, careListUrl, checkCare, checkWear, createKinds, emptyCareDraft, emptyCareFilter, emptyItemDraft,
  emptyItemFilter, emptyOutfitFilter, emptyWearDraft, emptyWearFilter, itemCreatePayload, itemKindLabels, itemKinds, itemListUrl, itemUrl, maximumMembers, outfitCreatePayload, outfitListUrl,
  outfitUrl, pickedOf, possessionLabels, possessions, proofOf, proofText, readWorkspace, resetWearConsent, resetCareConsent, recordHref, resultId, seasonLabels, seasons, statusLabels, statuses, tabLabels, tabs, unionRefs,
  wearCreatePayload, wearListUrl, wearSelection, workspaceHref,
  type CareDraft, type CareDto, type CareErrors, type CareFilter, type CareKind, type CreateKind, type ItemDraft, type ItemErrors, type ItemFilter, type ItemKind, type ItemRead,
  type OutfitChoice, type OutfitDraft, type OutfitDto, type OutfitFilter, type OutfitRead, type OwnedItemDto, type PickedItem, type Possession, type Season, type Status, type WardrobePage,
  type WearDraft, type WearDto, type WearErrors, type WearFilter, type Workspace,
} from "./model";
import { FocusedStatus, ItemFacts, PagedFooter, PagedState } from "./parts";
import "./wardrobe.css";

type PanelState = RefObject<{ dirty: boolean; locked: boolean }>;
const createLabels: Record<CreateKind, { button: string; title: string }> = {
  item: { button: "持ち物を登録", title: "持ち物を登録" }, wear: { button: "着用を記録", title: "着用を記録" },
  care: { button: "手入れを記録", title: "手入れを記録" }, outfit: { button: "組合せを作る", title: "組合せを作る" },
};
const pageShape = <T,>(page: WardrobePage<T>) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const byText = (a: string, b: string) => a.localeCompare(b, "ja");

/**
 * /domains/wardrobe: owned items, outfits, wear and care. Creating sits under the header and stays
 * mounted while tabs and list conditions change (they are URL state of the same view), so typed
 * input is never dropped by browsing the lists. Each list reads every page on request with its total.
 */
export function WardrobeView() {
  const { state, notices, params, now } = useView();
  const router = useRouter();
  const tz = state.tz;
  const { workspace, notices: listNotices } = useMemo(() => readWorkspace(key => params.get(key)), [params]);
  const [create, setCreate] = useState<CreateKind | null>(() => (createKinds as readonly string[]).includes(params.get("new") ?? "") ? params.get("new") as CreateKind : null);
  // A link from a detail page names the item or Outfit to start from; read once, on arrival.
  const [prefill] = useState(() => ({ item: isUuid(params.get("item") ?? "") ? params.get("item")!.toLowerCase() : null, outfit: isUuid(params.get("outfit") ?? "") ? params.get("outfit")!.toLowerCase() : null }));
  const panel = useRef({ dirty: false, locked: false });
  const focus = useReturnFocus();
  const heading = useRef<HTMLHeadingElement>(null);
  const [opened, setOpened] = useState(0);
  useEffect(() => { if (opened) heading.current?.focus(); }, [opened]);
  const [version, setVersion] = useState(0);
  const here = workspaceHref(tz, workspace);
  const go = (next: Workspace) => router.push(workspaceHref(tz, next), { scroll: false });
  const openCreate = (kind: CreateKind) => (event: MouseEvent<HTMLButtonElement>) => {
    if (create === kind) { heading.current?.focus(); return; }
    if (panel.current.locked) return;
    if (create && !confirmDiscard(panel.current.dirty)) return;
    focus.remember(event.currentTarget);
    panel.current = { dirty: false, locked: false };
    setCreate(kind); setOpened(value => value + 1);
  };
  const closeCreate = () => {
    if (panel.current.locked || !confirmDiscard(panel.current.dirty)) return;
    panel.current = { dirty: false, locked: false };
    setCreate(null); focus.restore();
  };
  const common = { tz, now, here, reportRef: panel, onSaved: () => setVersion(value => value + 1) };
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">衣服の領域</p>
          <h1 className="lp2-display">衣服・所有物</h1>
          <p className="lp2-lede">手元の服や道具を1点ずつ記録し、組合せ・着用・手入れを残します。名前だけで登録でき、日付や購入は分かる時だけで構いません。</p>
        </div>
        <div className="lp2-actions lp2-head-actions" data-testid="wardrobe-actions">
          {createKinds.map(kind => (
            <button key={kind} type="button" className={kind === "item" ? "lp2-button lp2-primary" : "lp2-button"} aria-expanded={create === kind} aria-controls={create ? "wardrobe-create" : undefined} onClick={openCreate(kind)}>
              {createLabels[kind].button}
            </button>
          ))}
        </div>
      </header>
      <Notices notices={[...notices, ...listNotices]} />
      {create && (
        <section id="wardrobe-create" className="lp2-card lp2-stack" aria-labelledby="wardrobe-create-title" data-testid="wardrobe-create">
          <div className="lp2-panel-head">
            <h2 id="wardrobe-create-title" ref={heading} tabIndex={-1}>{createLabels[create].title}</h2>
            <button type="button" className="lp2-button lp2-quiet" onClick={closeCreate}>閉じる</button>
          </div>
          {create === "item" && <ItemCreate key="item" {...common} />}
          {create === "outfit" && <OutfitCreate key="outfit" {...common} />}
          {create === "wear" && <WearCreate key="wear" {...common} prefill={prefill} />}
          {create === "care" && <CareCreate key="care" {...common} prefill={prefill} />}
        </section>
      )}
      <Totals tz={tz} version={version} />
      <nav aria-label="一覧の種類" className="lp2-tabs" data-testid="wardrobe-tabs">
        {tabs.map(tab => <Link key={tab} href={workspaceHref(tz, { ...workspace, tab })} aria-current={workspace.tab === tab ? "page" : undefined}>{tabLabels[tab]}</Link>)}
      </nav>
      {workspace.tab === "items" && <ItemsSection filter={workspace.items} tz={tz} here={here} version={version} onApply={items => go({ ...workspace, items })} />}
      {workspace.tab === "outfits" && <OutfitsSection filter={workspace.outfits} tz={tz} here={here} version={version} onApply={outfits => go({ ...workspace, outfits })} />}
      {workspace.tab === "wear" && <WearSection filter={workspace.wear} tz={tz} here={here} version={version} onApply={wear => go({ ...workspace, wear })} />}
      {workspace.tab === "care" && <CareSection filter={workspace.care} tz={tz} here={here} version={version} onApply={care => go({ ...workspace, care })} />}
      <p className="lp2-hint">購入の金額は購入とお金の画面の記録のままです。この画面では在庫や支出を新しく作りません。</p>
    </div>
  );
}

/** Whole counts of active records, each from its own list Query; a count that could not be read says so. */
function Totals({ tz, version }: { tz: string; version: number }) {
  const sources = [
    { tab: "items" as const, label: "有効な持ち物", unit: "点", load: useLoad<WardrobePage<unknown>>(itemListUrl(emptyItemFilter, 1)) },
    { tab: "outfits" as const, label: "有効な組合せ", unit: "件", load: useLoad<WardrobePage<unknown>>(outfitListUrl(emptyOutfitFilter, 1)) },
    { tab: "wear" as const, label: "有効な着用の記録", unit: "件", load: useLoad<WardrobePage<unknown>>(wearListUrl(emptyWearFilter, 1)) },
    { tab: "care" as const, label: "有効な手入れの記録", unit: "件", load: useLoad<WardrobePage<unknown>>(careListUrl(emptyCareFilter, 1)) },
  ];
  const reloads = sources.map(source => source.load.reload);
  const seen = useRef(version);
  useEffect(() => { if (seen.current !== version) { seen.current = version; for (const reload of reloads) reload(); } });
  return (
    <dl className="lp2-numbers lp2-wardrobe-totals" data-testid="wardrobe-totals">
      {sources.map(source => (
        <div key={source.tab}>
          <dt><Link href={workspaceHref(tz, { tab: source.tab })}>{source.label}</Link></dt>
          <dd data-testid={`total-${source.tab}`}>{source.load.current === null ? "…" : source.load.current.kind === "ok" ? `${source.load.current.data.total_count}${source.unit}` : "読み込めません"}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---------- Lists ----------
function useReloadOn(version: number, reload: () => void) {
  const seen = useRef(version);
  useEffect(() => { if (seen.current !== version) { seen.current = version; reload(); } }, [version, reload]);
}
function FilterBox({ summary, children, onSubmit, error }: { summary: string; children: ReactNode; onSubmit(event: FormEvent): void; error: string }) {
  return (
    <section className="lp2-card lp2-filters" aria-label="一覧の条件">
      <p data-testid="list-conditions">{summary}</p>
      <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={onSubmit} noValidate>
          {children}
          {error && <p role="alert" className="lp2-error">{error}</p>}
          <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
        </form>
      </details>
    </section>
  );
}
function StatusSelect({ id, value, onChange }: { id: string; value: Status; onChange(next: Status): void }) {
  return (
    <Field id={id} label="記録の状態">
      <select id={id} value={value} onChange={event => onChange(event.target.value as Status)}>{statuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}</select>
    </Field>
  );
}
const conditionText = (parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join("・");

function ItemsSection({ filter, tz, here, version, onApply }: { filter: ItemFilter; tz: string; here: string; version: number; onApply(next: ItemFilter): void }) {
  const list = usePaged(itemListUrl(filter), pageShape<OwnedItemDto>, item => item.id);
  useReloadOn(version, list.reload);
  const [draft, setDraft] = useState(filter);
  const [seen, setSeen] = useState(filter);
  if (!same(seen, filter)) { setSeen(filter); setDraft(filter); }
  const rows = [...list.items].sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id));
  const summary = conditionText([statusLabels[filter.status], filter.q && `名前に「${filter.q}」`, filter.kind && itemKindLabels[filter.kind], filter.possession && possessionLabels[filter.possession],
    filter.location && `置き場所「${filter.location}」`, filter.purpose && `用途「${filter.purpose}」`, filter.season && `季節: ${seasonLabels[filter.season]}`]);
  return (
    <>
      <FilterBox summary={`持ち物: ${summary}`} error="" onSubmit={event => { event.preventDefault(); onApply({ ...draft, q: draft.q.trim(), location: draft.location.trim(), purpose: draft.purpose.trim() }); }}>
        <div className="lp2-row">
          <Field id="items-q" label="名前に含む文字"><input id="items-q" type="search" maxLength={100} value={draft.q} onChange={event => setDraft({ ...draft, q: event.target.value })} /></Field>
          <Field id="items-kind" label="種類"><select id="items-kind" value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as ItemKind | "" })}><option value="">すべて</option>{itemKinds.map(kind => <option key={kind} value={kind}>{itemKindLabels[kind]}</option>)}</select></Field>
          <Field id="items-possession" label="物の状態"><select id="items-possession" value={draft.possession} onChange={event => setDraft({ ...draft, possession: event.target.value as Possession | "" })}><option value="">すべて</option>{possessions.map(value => <option key={value} value={value}>{possessionLabels[value]}</option>)}</select></Field>
          <Field id="items-location" label="置き場所（完全一致）"><input id="items-location" type="text" maxLength={100} value={draft.location} onChange={event => setDraft({ ...draft, location: event.target.value })} /></Field>
          <Field id="items-purpose" label="用途（衣服・完全一致）"><input id="items-purpose" type="text" maxLength={100} value={draft.purpose} onChange={event => setDraft({ ...draft, purpose: event.target.value })} /></Field>
          <Field id="items-season" label="季節（衣服）"><select id="items-season" value={draft.season} onChange={event => setDraft({ ...draft, season: event.target.value as Season | "" })}><option value="">すべて</option>{seasons.map(value => <option key={value} value={value}>{seasonLabels[value]}</option>)}</select></Field>
          <StatusSelect id="items-status" value={draft.status} onChange={status => setDraft({ ...draft, status })} />
        </div>
      </FilterBox>
      <section className="lp2-card lp2-stack" aria-labelledby="items-title">
        <h2 id="items-title">持ち物</h2>
        <PagedState list={list} noun="持ち物" />
        {rows.length > 0 && (
          <ul className="lp2-list" data-testid="item-list">
            {rows.map(item => {
              const proof = proofOf(item);
              const meta = conditionText([item.clothing?.category && `分類: ${item.clothing.category}`, item.clothing?.colors && `色: ${item.clothing.colors}`, item.location && `置き場所: ${item.location}`,
                `取得日: ${item.acquired_on ? formatDate(item.acquired_on) : "不明"}`, proof && `取得元: ${proofText(proof)}`]);
              return (
                <li key={item.id} data-testid="item-row" className={item.status === "active" ? undefined : "lp2-cancelled"}>
                  <span className="lp2-wardrobe-row"><Link href={recordHref("owned_item", item.id, tz, here)}>{item.name}</Link> <ItemFacts item={pickedOf(item)} /></span>
                  <p className="lp2-meta">{meta}</p>
                </li>
              );
            })}
          </ul>
        )}
        {!list.loading && !list.failure && rows.length === 0 && <p className="lp2-empty" data-testid="item-empty">この条件の持ち物はありません。「持ち物を登録」から、名前だけで登録できます。</p>}
        {rows.length > 1 && <p className="lp2-hint">読み込んだ持ち物を名前の順に並べています。{list.hasMore ? "続きを読み込むと、間に加わることがあります。" : ""}</p>}
        <PagedFooter list={list} noun="持ち物" unit="点" testId="item-count" />
      </section>
    </>
  );
}

function OutfitsSection({ filter, tz, here, version, onApply }: { filter: OutfitFilter; tz: string; here: string; version: number; onApply(next: OutfitFilter): void }) {
  const list = usePaged(outfitListUrl(filter), pageShape<OutfitDto>, outfit => outfit.id);
  useReloadOn(version, list.reload);
  const [draft, setDraft] = useState(filter);
  const [seen, setSeen] = useState(filter);
  if (!same(seen, filter)) { setSeen(filter); setDraft(filter); }
  const rows = [...list.items].sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id));
  return (
    <>
      <FilterBox summary={`組合せ: ${conditionText([statusLabels[filter.status], filter.q && `名前に「${filter.q}」`])}`} error="" onSubmit={event => { event.preventDefault(); onApply({ ...draft, q: draft.q.trim() }); }}>
        <div className="lp2-row">
          <Field id="outfits-q" label="名前に含む文字"><input id="outfits-q" type="search" maxLength={100} value={draft.q} onChange={event => setDraft({ ...draft, q: event.target.value })} /></Field>
          <StatusSelect id="outfits-status" value={draft.status} onChange={status => setDraft({ ...draft, status })} />
        </div>
      </FilterBox>
      <section className="lp2-card lp2-stack" aria-labelledby="outfits-title">
        <h2 id="outfits-title">組合せ</h2>
        <p className="lp2-hint">組合せは服のまとまりです。作るだけでは着用や時間を記録しません。</p>
        <PagedState list={list} noun="組合せ" />
        {rows.length > 0 && (
          <ul className="lp2-list" data-testid="outfit-list">
            {rows.map(outfit => {
              const blocked = outfit.items.filter(item => !item.available).length;
              return (
                <li key={outfit.id} data-testid="outfit-row" className={outfit.status === "active" ? undefined : "lp2-cancelled"}>
                  <span className="lp2-wardrobe-row"><Link href={recordHref("outfit", outfit.id, tz, here)}>{outfit.name}</Link> <span className="lp2-badge">服{outfit.items.length}点</span>
                    {blocked > 0 && <span className="lp2-badge lp2-badge-warn">通常の着用には選べない服{blocked}点</span>}{outfit.status !== "active" && <StatusBadge status={outfit.status} />}</span>
                  {outfit.items.length > 0 && <p className="lp2-meta">{outfit.items.slice(0, 5).map(item => item.name).join("・")}{outfit.items.length > 5 ? `ほか${outfit.items.length - 5}点` : ""}</p>}
                </li>
              );
            })}
          </ul>
        )}
        {!list.loading && !list.failure && rows.length === 0 && <p className="lp2-empty">この条件の組合せはありません。</p>}
        <PagedFooter list={list} noun="組合せ" unit="件" testId="outfit-count" />
      </section>
    </>
  );
}

function PeriodInputs({ prefix, from, to, onChange, disabled }: { prefix: string; from: string; to: string; onChange(next: { from: string; to: string }): void; disabled?: boolean }) {
  return (
    <>
      <Field id={`${prefix}-from`} label="開始日（任意）"><input id={`${prefix}-from`} type="date" value={from} disabled={disabled} onChange={event => onChange({ from: event.target.value, to })} /></Field>
      <Field id={`${prefix}-to`} label="終了日（任意）"><input id={`${prefix}-to`} type="date" value={to} disabled={disabled} onChange={event => onChange({ from, to: event.target.value })} /></Field>
    </>
  );
}
const periodError = (from: string, to: string) => (from && !isLocalDate(from)) || (to && !isLocalDate(to)) ? "日付を1980-01-01から2199-12-31の範囲で入力してください。" : from && to && from > to ? "終了日は開始日以降にしてください。" : "";
const periodText = (from: string, to: string) => from || to ? `${from ? formatDate(from) : "最初"}〜${to ? formatDate(to) : "最後"}` : "期間の指定なし";

function WearSection({ filter, tz, here, version, onApply }: { filter: WearFilter; tz: string; here: string; version: number; onApply(next: WearFilter): void }) {
  const list = usePaged(wearListUrl(filter), pageShape<WearDto>, wear => wear.id);
  useReloadOn(version, list.reload);
  const [draft, setDraft] = useState(filter);
  const [seen, setSeen] = useState(filter);
  const [error, setError] = useState("");
  if (!same(seen, filter)) { setSeen(filter); setDraft(filter); }
  const rows = [...list.items].sort((a, b) => byText(b.worn_on, a.worn_on) || byText(a.id, b.id));
  return (
    <>
      <FilterBox summary={`着用: ${conditionText([statusLabels[filter.status], periodText(filter.from, filter.to)])}`} error={error}
        onSubmit={event => { event.preventDefault(); const problem = periodError(draft.from, draft.to); setError(problem); if (!problem) onApply(draft); }}>
        <div className="lp2-row">
          <PeriodInputs prefix="wear-filter" from={draft.from} to={draft.to} onChange={period => setDraft({ ...draft, ...period })} />
          <StatusSelect id="wear-status" value={draft.status} onChange={status => setDraft({ ...draft, status })} />
        </div>
      </FilterBox>
      <section className="lp2-card lp2-stack" aria-labelledby="wear-title">
        <h2 id="wear-title">着用の記録</h2>
        <PagedState list={list} noun="着用の記録" />
        {rows.length > 0 && (
          <ul className="lp2-list" data-testid="wear-list">
            {rows.map(wear => (
              <li key={wear.id} data-testid="wear-row" className={wear.status === "active" ? undefined : "lp2-cancelled"}>
                <span className="lp2-wardrobe-row"><Link href={recordHref("wear", wear.id, tz, here)}>{formatDate(wear.worn_on)}の着用</Link> <span className="lp2-badge">服{wear.items.length}点</span>
                  {wear.outfit_id && <span className="lp2-badge">組合せから</span>}{wear.activity && <span className="lp2-badge">活動あり</span>}{wear.status !== "active" && <StatusBadge status={wear.status} />}</span>
                <p className="lp2-meta">{wear.items.slice(0, 5).map(item => item.item_name).join("・")}{wear.items.length > 5 ? `ほか${wear.items.length - 5}点` : ""}（記録した当時の名前）</p>
              </li>
            ))}
          </ul>
        )}
        {!list.loading && !list.failure && rows.length === 0 && <p className="lp2-empty">この条件の着用の記録はありません。</p>}
        {rows.length > 1 && <p className="lp2-hint">読み込んだ記録を着用日の新しい順に並べています。{list.hasMore ? "続きを読み込むと、間に加わることがあります。" : ""}</p>}
        <PagedFooter list={list} noun="着用の記録" unit="件" testId="wear-count" />
      </section>
    </>
  );
}

function ItemFilterName({ id }: { id: string }) {
  const { current } = useLoad<ItemRead>(itemUrl(id));
  return <>{current?.kind === "ok" ? `「${current.data.item.name}」` : "選んだ物"}</>;
}
function CareSection({ filter, tz, here, version, onApply }: { filter: CareFilter; tz: string; here: string; version: number; onApply(next: CareFilter): void }) {
  const list = usePaged(careListUrl(filter), pageShape<CareDto>, care => care.id);
  useReloadOn(version, list.reload);
  const [draft, setDraft] = useState(filter);
  const [seen, setSeen] = useState(filter);
  const [error, setError] = useState("");
  if (!same(seen, filter)) { setSeen(filter); setDraft(filter); }
  const rows = [...list.items].sort((a, b) => byText(b.performed_on ?? "", a.performed_on ?? "") || byText(a.id, b.id));
  return (
    <>
      <FilterBox summary={`手入れ: ${conditionText([statusLabels[filter.status], filter.undated ? "実施日不明のみ" : periodText(filter.from, filter.to), filter.kind && careKindLabels[filter.kind]])}`} error={error}
        onSubmit={event => { event.preventDefault(); const problem = draft.undated ? "" : periodError(draft.from, draft.to); setError(problem); if (!problem) onApply(draft.undated ? { ...draft, from: "", to: "" } : draft); }}>
        <div className="lp2-row">
          <PeriodInputs prefix="care-filter" from={draft.undated ? "" : draft.from} to={draft.undated ? "" : draft.to} disabled={draft.undated} onChange={period => setDraft({ ...draft, ...period })} />
          <Field id="care-kind" label="種類"><select id="care-kind" value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as CareKind | "" })}><option value="">すべて</option>{careKinds.map(kind => <option key={kind} value={kind}>{careKindLabels[kind]}</option>)}</select></Field>
          <StatusSelect id="care-status" value={draft.status} onChange={status => setDraft({ ...draft, status })} />
        </div>
        <label htmlFor="care-undated" className="lp2-wardrobe-check"><input id="care-undated" type="checkbox" checked={draft.undated} onChange={event => setDraft({ ...draft, undated: event.target.checked })} /><span>実施日が分からない記録だけを表示</span></label>
      </FilterBox>
      {filter.item && (
        <p className="lp2-notice" data-testid="care-item-filter">
          <span><ItemFilterName id={filter.item} />の手入れだけを表示しています。</span>
          <span><Link href={workspaceHref(tz, { tab: "care", care: { ...filter, item: "" } })}>すべての物の手入れを表示</Link></span>
        </p>
      )}
      <section className="lp2-card lp2-stack" aria-labelledby="care-title">
        <h2 id="care-title">手入れの記録</h2>
        <PagedState list={list} noun="手入れの記録" />
        {rows.length > 0 && (
          <ul className="lp2-list" data-testid="care-list">
            {rows.map(care => (
              <li key={care.id} data-testid="care-row" className={care.status === "active" ? undefined : "lp2-cancelled"}>
                <span className="lp2-wardrobe-row"><Link href={recordHref("care", care.id, tz, here)}>{careKindLabels[care.kind]}・{care.owned_item.name}</Link> <span className="lp2-badge">{itemKindLabels[care.owned_item.item_kind]}</span>
                  {care.task && <span className="lp2-badge">タスクあり</span>}{care.activity && <span className="lp2-badge">活動あり</span>}{care.transaction && <span className="lp2-badge">支払いあり</span>}{care.status !== "active" && <StatusBadge status={care.status} />}</span>
                <p className="lp2-meta">{careDateText(care.performed_on)}</p>
              </li>
            ))}
          </ul>
        )}
        {!list.loading && !list.failure && rows.length === 0 && <p className="lp2-empty">この条件の手入れの記録はありません。</p>}
        {rows.length > 1 && <p className="lp2-hint">読み込んだ記録を実施日の新しい順（実施日不明は最後）に並べています。{list.hasMore ? "続きを読み込むと、間に加わることがあります。" : ""}</p>}
        <PagedFooter list={list} noun="手入れの記録" unit="件" testId="care-count" />
      </section>
    </>
  );
}

// ---------- Creating ----------
interface CreateProps { tz: string; now: Date; here: string; reportRef: PanelState; onSaved(): void }
interface Saved { id: string | null; text: string; type: "owned_item" | "outfit" | "wear" | "care"; count: number }
/** The panel's own unsaved input and unresolved Command, for the workspace that switches or closes it. */
function useReport(reportRef: PanelState, dirty: boolean, locked: boolean) {
  useUnsaved(dirty);
  useEffect(() => { reportRef.current = { dirty, locked }; });
}
function SavedStatus({ saved, tz, here }: { saved: Saved | null; tz: string; here: string }) {
  if (!saved) return null;
  return (
    <FocusedStatus key={saved.count} text={saved.text} testId="create-saved">
      {saved.id && <p><Link href={recordHref(saved.type, saved.id, tz, here)}>登録した記録を開く</Link></p>}
    </FocusedStatus>
  );
}
/** A start item or Outfit named by the link that opened the panel, read once and only while nothing was chosen. */
function usePrefill<T>(url: string | null, apply: (data: T) => void) {
  const { current } = useLoad<T>(url);
  const done = useRef(false);
  useEffect(() => {
    if (done.current || current?.kind !== "ok") return;
    done.current = true; apply(current.data);
  });
  return current && current.kind !== "ok" && current.kind !== "unauthenticated" ? "リンクで指定された記録を読み込めませんでした。一覧から選んでください。" : "";
}

function ItemCreate({ tz, now, here, reportRef, onSaved }: CreateProps) {
  const command = useCommand();
  const reads = useFreshRead();
  const [draft, setDraft] = useState<ItemDraft>(emptyItemDraft);
  const [errors, setErrors] = useState<ItemErrors>({});
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const locked = command.locked || reads.busy;
  useReport(reportRef, !same(draft, emptyItemDraft()), locked);
  const set = <K extends keyof ItemDraft>(field: K, value: ItemDraft[K]) => setDraft(current => ({ ...current, [field]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildItem(draft, null);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); setProblem("");
    const content = built.value;
    let line: RecordRef | null = null;
    if (content.proof) {
      const proof = content.proof;
      const result = await reads.run(read => freshLine(read, proof));
      if (!result) return;
      if (!result.ok) { setProblem(result.message); return; }
      line = result.value;
    }
    const proofLine = line;
    void command.send("owned_item.create", key => itemCreatePayload(key, content, proofLine), result => {
      setSaved(current => ({ id: resultId(result, "owned_item_id"), type: "owned_item", text: `「${content.name}」を登録しました。続けて次の物を登録できます。`, count: (current?.count ?? 0) + 1 }));
      setDraft(emptyItemDraft()); command.reset(); onSaved();
    });
  };
  return (
    <form className="lp2-stack" noValidate onSubmit={submit} data-testid="item-create">
      <SavedStatus saved={saved} tz={tz} here={here} />
      <ItemFields id="item-create" draft={draft} set={set} errors={errors} locked={locked} stored={null} tz={tz} now={now} initiallyOpen={false} />
      <FocusedStatus text={problem} tone="warn" />
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
      <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary" disabled={locked}>{reads.busy ? "取得元を確認しています…" : "登録する"}</button></div>
    </form>
  );
}

function OutfitCreate({ tz, here, reportRef, onSaved }: CreateProps) {
  const command = useCommand();
  const reads = useFreshRead();
  const empty: OutfitDraft = { name: "", note: "" };
  const [draft, setDraft] = useState<OutfitDraft>(empty);
  const [items, setItems] = useState<PickedItem[]>([]);
  const [errors, setErrors] = useState<Partial<Record<"name" | "note", string>>>({});
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const locked = command.locked || reads.busy;
  useReport(reportRef, !same(draft, empty) || items.length > 0, locked);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildOutfit(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); setProblem("");
    if (items.length > maximumMembers) { setProblem(`組合せの服は${maximumMembers}点までです。`); return; }
    const result = await reads.run(read => freshItems(read, items));
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    const blocked = blockedReason(result.value.items, "outfit");
    if (blocked) { setProblem(blocked); return; }
    const content = built.value, refs = result.value.refs;
    void command.send("outfit.create", key => outfitCreatePayload(key, content, refs), done => {
      setSaved(current => ({ id: resultId(done, "outfit_id"), type: "outfit", text: `組合せ「${content.name}」を作りました（服${refs.length}点）。着用はまだ記録していません。`, count: (current?.count ?? 0) + 1 }));
      setDraft(empty); setItems([]); command.reset(); onSaved();
    });
  };
  return (
    <form className="lp2-stack" noValidate onSubmit={submit} data-testid="outfit-create">
      <SavedStatus saved={saved} tz={tz} here={here} />
      <p className="lp2-hint">組合せを作るだけでは、着用や時間は記録しません。服は後から選び直せます。</p>
      <OutfitFields id="outfit-create" draft={draft} set={(field, value) => setDraft(current => ({ ...current, [field]: value }))} errors={errors} locked={locked} />
      <ItemPicker id="outfit-create-items" purpose="outfit" multiple selected={items} onChange={setItems} locked={locked} label="組合せる服（任意・最大50点）" />
      <FocusedStatus text={problem} tone="warn" />
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
      <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary" disabled={locked}>{reads.busy ? "服の今の状態を確認しています…" : "組合せを作る"}</button></div>
    </form>
  );
}

/** Reads a new wear selection in full: the chosen items, or the Outfit with its complete current set. */
async function readWearSelection(read: Read, draft: WearDraft) {
  if (draft.mode === "outfit" && draft.outfit) {
    const outfit = await freshOutfit(read, draft.outfit.id);
    assertOutfitUnchanged(draft.outfit, outfit);
    if (outfit.outfit.status !== "active") throw new Error("選んだ組合せは取消済みです。選び直してください。");
    const choice: OutfitChoice = { id: outfit.outfit.id, name: outfit.outfit.name, revision: outfit.ref.revision, status: outfit.outfit.status, members: outfit.members };
    return { outfit: choice, outfitRef: outfit.ref as RecordRef | null, items: outfit.members, refs: outfit.memberRefs };
  }
  const items = await freshItems(read, draft.items);
  return { outfit: null, outfitRef: null, items: items.items, refs: items.refs };
}

function WearCreate({ tz, now, here, reportRef, onSaved, prefill }: CreateProps & { prefill: { item: string | null; outfit: string | null } }) {
  const command = useCommand();
  const reads = useFreshRead();
  const [pristine, setPristine] = useState<WearDraft>(() => emptyWearDraft(todayIn(tz, now), tz));
  const [draft, setDraft] = useState<WearDraft>(pristine);
  const [errors, setErrors] = useState<WearErrors>({});
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const locked = command.locked || reads.busy;
  useReport(reportRef, !same(draft, pristine), locked);
  const start = (next: (current: WearDraft) => WearDraft) => { setDraft(current => same(current, pristine) ? next(current) : current); setPristine(next); };
  const itemProblem = usePrefill<ItemRead>(prefill.item && !prefill.outfit ? itemUrl(prefill.item) : null, read => start(current => ({ ...current, mode: "items", items: [pickedOf(read.item)] })));
  const outfitProblem = usePrefill<OutfitRead>(prefill.outfit ? outfitUrl(prefill.outfit) : null, read => start(current => ({ ...current, mode: "outfit",
    outfit: { id: read.outfit.id, name: read.outfit.name, revision: read.outfit.revision, status: read.outfit.status, members: read.outfit.items.map(pickedOf) } })));
  const set = <K extends keyof WearDraft>(field: K, value: WearDraft[K]) => setDraft(current => resetWearConsent(current, { ...current, [field]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const found = checkWear(draft);
    setErrors(found); setProblem("");
    if (Object.keys(found).length) return;
    const typed = draft;
    const result = await reads.run(async read => {
      const selection = await readWearSelection(read, typed);
      const activity = typed.activity ? await freshActivity(read, typed.activity, false) : null;
      return { selection, activity };
    });
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    const { selection, activity } = result.value;
    const next: WearDraft = selection.outfit ? { ...typed, outfit: selection.outfit } : { ...typed, items: selection.items };
    const again = checkWear(next);
    setErrors(again);
    if (Object.keys(again).length) { setProblem("選んだ服の今の状態が変わっていました。候補を読み直して選び直してください。"); return; }
    const chosen = wearSelection(next, selection.outfitRef, selection.refs);
    const expected = unionRefs(selection.outfitRef ? [selection.outfitRef] : [], selection.refs, [activity]);
    void command.send("wear.create", key => wearCreatePayload(key, next, chosen, activity, expected), done => {
      setSaved(current => ({ id: resultId(done, "wear_id"), type: "wear", text: `${formatDate(next.worn_on)}の着用を記録しました（服${selection.items.length}点）。`, count: (current?.count ?? 0) + 1 }));
      const fresh = emptyWearDraft(next.worn_on, next.timezone);
      setDraft(fresh); setPristine(fresh); command.reset(); onSaved();
    });
  };
  return (
    <form className="lp2-stack" noValidate onSubmit={submit} data-testid="wear-create">
      <SavedStatus saved={saved} tz={tz} here={here} />
      {(itemProblem || outfitProblem) && <p role="status" className="lp2-notice">{itemProblem || outfitProblem}</p>}
      <p className="lp2-hint">着用した服と日付を記録します。活動や時間は作りません。</p>
      <WearFields id="wear-create" draft={draft} set={set} errors={errors} locked={locked} tz={tz} correcting={false} />
      <FocusedStatus text={problem} tone="warn" />
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
      <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary" disabled={locked}>{reads.busy ? "服の今の状態を確認しています…" : "着用を記録"}</button></div>
    </form>
  );
}

function CareCreate({ tz, now, here, reportRef, onSaved, prefill }: CreateProps & { prefill: { item: string | null; outfit: string | null } }) {
  const command = useCommand();
  const reads = useFreshRead();
  const [pristine, setPristine] = useState<CareDraft>(() => emptyCareDraft(todayIn(tz, now), tz));
  const [draft, setDraft] = useState<CareDraft>(pristine);
  const [errors, setErrors] = useState<CareErrors>({});
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const locked = command.locked || reads.busy;
  useReport(reportRef, !same(draft, pristine), locked);
  const prefillProblem = usePrefill<ItemRead>(prefill.item ? itemUrl(prefill.item) : null, read => {
    const next = (current: CareDraft) => ({ ...current, item: pickedOf(read.item) });
    setDraft(current => same(current, pristine) ? next(current) : current); setPristine(next);
  });
  const set = <K extends keyof CareDraft>(field: K, value: CareDraft[K]) => setDraft(current => resetCareConsent(current, { ...current, [field]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const found = checkCare(draft, null);
    setErrors(found); setProblem("");
    if (Object.keys(found).length) return;
    const typed = draft;
    const result = await reads.run(async read => {
      const item = await freshItems(read, [typed.item!]);
      const task = typed.task ? await freshTask(read, typed.task, false) : null;
      const activity = typed.activity ? await freshActivity(read, typed.activity, false) : null;
      const transaction = typed.transaction ? await freshTransaction(read, typed.transaction) : null;
      return { item: item.items[0], itemRef: item.refs[0], task, activity, transaction };
    });
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    const { item, itemRef, task, activity, transaction } = result.value;
    const next: CareDraft = { ...typed, item };
    const again = checkCare(next, null);
    setErrors(again);
    if (Object.keys(again).length) { setProblem("選んだ物の今の状態が変わっていました。候補を読み直して選び直してください。"); return; }
    const content: CareDraft = { ...next, include_unavailable: next.include_unavailable && (item.possession === "lent" || item.possession === "disposed") };
    const refs = { item: itemRef, task, activity, transaction };
    const expected = unionRefs([itemRef, task, activity, transaction]);
    void command.send("care.create", key => careCreatePayload(key, content, refs, expected), done => {
      setSaved(current => ({ id: resultId(done, "care_id"), type: "care", text: `「${item.name}」の${careKindLabels[content.kind]}を記録しました（${careDateText(content.date_unknown ? null : content.performed_on)}）。`, count: (current?.count ?? 0) + 1 }));
      const fresh = emptyCareDraft(content.date_unknown ? todayIn(tz, now) : content.performed_on, content.timezone);
      setDraft(fresh); setPristine(fresh); command.reset(); onSaved();
    });
  };
  return (
    <form className="lp2-stack" noValidate onSubmit={submit} data-testid="care-create">
      <SavedStatus saved={saved} tz={tz} here={here} />
      {prefillProblem && <p role="status" className="lp2-notice">{prefillProblem}</p>}
      <p className="lp2-hint">衣服・耐久品・その他のどの持ち物にも記録できます。実施日が分からなくても残せます。</p>
      <CareFields id="care-create" draft={draft} set={set} errors={errors} locked={locked} tz={tz} now={now} priorItem={null} />
      <FocusedStatus text={problem} tone="warn" />
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
      <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary" disabled={locked}>{reads.busy ? "関連する記録を確認しています…" : "手入れを記録"}</button></div>
    </form>
  );
}
