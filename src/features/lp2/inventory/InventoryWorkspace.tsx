"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { LoadState, RefreshProblem } from "../detail";
import { DomainPicker, Field, Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { domainText, hrefWith, type ViewState } from "../model";
import { GuardedLink as Link, useShell } from "../Shell";
import { productKindLabel, stockBasisNote, stockReasonTexts } from "../resources/resourceApi";
import { classifiedFilters, emptyInventoryFilter, kindFilters, readInventoryFilter, trackingFilters, type InventoryFilter } from "./filter";
import { currentStockText, inventoryHref, inventoryListHref, inventoryListUrl, recordedChangeText, type InventoryItemDto, type InventoryPage } from "./inventoryApi";
import { ActionMessage, focusLater, PageMore, usePages } from "./parts";
import { ProductCreatePanel } from "./ProductCreate";

const trackingNames: Record<InventoryFilter["tracking"], string> = { tracked: "在庫を管理中", catalog_only: "品目の登録のみ", all: "すべて" };
const kindNames: Record<InventoryFilter["kind"], string> = { "": "すべて", material: "そのまま使う物", prepared: "調理済みの料理・惣菜" };
const classifiedNames: Record<InventoryFilter["classified"], string> = { "": "すべて", classified: "領域あり", unclassified: "未分類" };
/** The shown conditions in one line; the Domain filter never changes a Product's all-Domain stock. */
const conditionsText = (filter: InventoryFilter, state: ViewState) => [
  `在庫の管理: ${trackingNames[filter.tracking]}`, filter.q ? `名前に「${filter.q}」` : null, filter.kind ? `種類: ${kindNames[filter.kind]}` : null,
  `領域: ${state.domains.length ? domainText(state.domains) : "すべて"}`, filter.classified ? `領域の有無: ${classifiedNames[filter.classified]}` : null,
].filter(Boolean).join("・");

/** /manage/inventory: every consumable Product the conditions match, with its own current stock and a complete continuation. */
export function InventoryWorkspace() {
  const { state: raw, notices, params } = useView();
  const state: ViewState = { ...raw, status: "active" };
  const read = useMemo(() => readInventoryFilter(key => params.get(key)), [params]);
  const filter = read.filter;
  const here = inventoryListHref(state, filter);
  const url = inventoryListUrl(filter, state.domains);
  const { current, problem, reload, dataKey } = useLoad<InventoryPage<InventoryItemDto>>(url);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ id: string | null; name: string; serial: number } | null>(null);
  const serial = useRef(0);
  const openCreate = () => { setCreated(null); setCreating(true); focusLater("stock-create-title"); };
  const closeCreate = () => { setCreating(false); focusLater("stock-open-create"); };
  return (
    <div className="lp2-stack">
      <header className="lp2-stack lp2-stack-tight">
        <h1>在庫</h1>
        <p className="lp2-muted">{stockBasisNote}</p>
      </header>
      <Notices notices={[...notices, ...read.notices]} />
      <div className="lp2-actions">
        <Link className="lp2-button" href="/manage/products">品目の整理・統合</Link>
        <button type="button" id="stock-open-create" className="lp2-button lp2-primary" aria-expanded={creating} onClick={() => creating ? focusLater("stock-create-title") : openCreate()}>品目を登録</button>
        <Link className="lp2-button" href={hrefWith("/records/purchase/new", state, { return: here })}>購入を記録</Link>
      </div>
      {created && (
        <ActionMessage key={created.serial} id="stock-created" text={`「${created.name}」を登録しました。`}>
          {created.id && <p><Link href={inventoryHref(created.id, state, here)}>登録した品目を開く</Link></p>}
        </ActionMessage>
      )}
      {creating && (
        <ProductCreatePanel onClose={closeCreate}
          onDone={(id, name) => { setCreating(false); setCreated({ id, name, serial: ++serial.current }); reload(); }} />
      )}
      <InventoryFilters key={here} state={state} filter={filter} here={here} onLeave={() => setCreating(false)} />
      <RefreshProblem problem={problem} noun="在庫" onReload={reload} />
      <LoadState outcome={current} noun="在庫" back={inventoryListHref(state, emptyInventoryFilter)} onReload={reload}>
        {page => <InventoryList key={dataKey ?? url} first={page} url={url} state={state} filter={filter} here={here} onReload={reload} />}
      </LoadState>
    </div>
  );
}

/**
 * The list conditions, held in the URL so reload, Back/Forward and a detail's return restore them. Applying
 * pushes a new URL after the shell accepted leaving; the list then reads again from its first page.
 */
function InventoryFilters({ state, filter, here, onLeave }: { state: ViewState; filter: InventoryFilter; here: string; onLeave(): void }) {
  const router = useRouter();
  const { confirmLeave } = useShell();
  const [draft, setDraft] = useState(filter);
  const [selected, setSelected] = useState(state.domains);
  const [error, setError] = useState("");
  const go = (next: InventoryFilter, domains: ViewState["domains"]) => {
    const href = inventoryListHref({ ...state, domains }, next);
    if (href === here || !confirmLeave()) return;
    onLeave();
    router.push(href);
  };
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const q = draft.q.trim();
    if (q.length > 100 || q.includes("\0")) { setError("名前は100文字以内で入力してください。"); return; }
    setError("");
    go({ ...draft, q }, selected);
  };
  const filtered = JSON.stringify(filter) !== JSON.stringify(emptyInventoryFilter) || state.domains.length > 0;
  return (
    <section className="lp2-card lp2-filters" aria-label="一覧の条件">
      <p data-testid="inventory-conditions">{conditionsText(filter, state)}</p>
      <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={apply} noValidate>
          <div className="lp2-stock-search">
            <Field id="inventory-q" label="名前で探す" error={error}>
              <input id="inventory-q" type="search" autoComplete="off" value={draft.q} maxLength={100} onChange={event => setDraft({ ...draft, q: event.target.value })}
                aria-invalid={!!error} aria-describedby={error ? "inventory-q-error" : undefined} />
            </Field>
            <Field id="inventory-kind" label="種類">
              <select id="inventory-kind" value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as InventoryFilter["kind"] })}>
                {(["", ...kindFilters] as const).map(kind => <option key={kind} value={kind}>{kindNames[kind]}</option>)}
              </select>
            </Field>
            <Field id="inventory-classified" label="領域の有無">
              <select id="inventory-classified" value={draft.classified} onChange={event => setDraft({ ...draft, classified: event.target.value as InventoryFilter["classified"] })}>
                {(["", ...classifiedFilters] as const).map(value => <option key={value} value={value}>{classifiedNames[value]}</option>)}
              </select>
            </Field>
          </div>
          <fieldset className="lp2-fieldset">
            <legend>在庫の管理</legend>
            <div className="lp2-segmented">
              {trackingFilters.map(tracking => (
                <label key={tracking} htmlFor={`inventory-tracking-${tracking}`}>
                  <input id={`inventory-tracking-${tracking}`} type="radio" name="inventory-tracking" checked={draft.tracking === tracking} onChange={() => setDraft({ ...draft, tracking })} />
                  <span>{trackingNames[tracking]}</span>
                </label>
              ))}
            </div>
            <p className="lp2-hint">「品目の登録のみ」は、名前と単位だけを登録して在庫をまだ管理していない品目です。</p>
          </fieldset>
          <DomainPicker id="inventory-domains" value={selected} onChange={setSelected} />
          <p className="lp2-hint">領域で絞り込んでも、各品目の在庫はすべての領域の記録から計算します。</p>
          <div className="lp2-actions">
            <button type="submit" className="lp2-button lp2-primary">この条件で表示</button>
            {filtered && <button type="button" className="lp2-button lp2-quiet" onClick={() => go(emptyInventoryFilter, [])}>条件をはずす</button>}
          </div>
        </form>
      </details>
    </section>
  );
}

function InventoryList({ first, url, state, filter, here, onReload }: { first: InventoryPage<InventoryItemDto>; url: string; state: ViewState; filter: InventoryFilter; here: string; onReload(): void }) {
  const pages = usePages(first, url, item => [item.product.id, item.state.revision]);
  const names = new Map<string, number>();
  for (const item of pages.items) names.set(item.product.name, (names.get(item.product.name) ?? 0) + 1);
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="inventory-items">
      <h2 id="inventory-items">品目</h2>
      {pages.items.length ? (
        <ul className="lp2-list lp2-stock-rows" data-testid="inventory-list">
          {pages.items.map(item => <InventoryRow key={item.product.id} item={item} same={(names.get(item.product.name) ?? 0) > 1} state={state} here={here} />)}
        </ul>
      ) : (
        <div className="lp2-empty" data-testid="inventory-empty">
          <p>{filter.tracking === "tracked" ? "この条件で在庫を管理している品目はありません。" : "この条件の品目はありません。"}</p>
          {filter.tracking === "tracked" && <p><Link href={inventoryListHref(state, { ...filter, tracking: "all" })}>品目の登録のみのものも含めて探す</Link></p>}
        </div>
      )}
      <PageMore pages={pages} total={first.total_count} noun="品目" id="inventory-pages" onReload={onReload} />
    </section>
  );
}

/** One Product by id; a same-name Product is told apart by unit, kind, Domains and the end of its number. */
function InventoryRow({ item, same, state, here }: { item: InventoryItemDto; same: boolean; state: ViewState; here: string }) {
  const { product, projection } = item;
  return (
    <li data-testid="inventory-item" data-product-id={product.id}>
      <div className="lp2-stock-row-title">
        <Link href={inventoryHref(product.id, state, here)}>{product.name}</Link>
        <span className="lp2-badge">{productKindLabel(product.product_kind)}</span>
        {item.state.tracking === "catalog_only" && <span className="lp2-badge lp2-stock-catalog">品目の登録のみ</span>}
      </div>
      {same && <p className="lp2-hint lp2-stock-same" data-testid="inventory-same-name">同じ名前の品目がほかにもあります。単位「{product.unit}」・{domainText(item.domains)}・番号の末尾 {product.id.slice(-4)} の品目です。</p>}
      <dl className="lp2-stock-figures">
        <div>
          <dt>今の在庫</dt>
          <dd><span data-testid="inventory-current">{currentStockText(projection, product.unit)}</span>
            {stockReasonTexts(projection).map(reason => <span key={reason} className="lp2-badge lp2-badge-warn">{reason}</span>)}</dd>
        </div>
        <div>
          <dt>記録上の増減（全期間）</dt>
          <dd><span data-testid="inventory-recorded">{recordedChangeText(projection, product.unit)}</span>
            {projection.recorded.unknown_quantity_count > 0 && <span className="lp2-badge lp2-badge-warn" data-testid="inventory-unknown">数量不明の記録 {projection.recorded.unknown_quantity_count}件（増減に含めていません）</span>}</dd>
        </div>
      </dl>
      <p className="lp2-muted">単位: {product.unit}・領域: {domainText(item.domains)}・残量確認 {item.active_observation_count}件</p>
    </li>
  );
}
