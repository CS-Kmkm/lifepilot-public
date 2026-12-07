"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshProblem, StatusBadge } from "../detail";
import { HeadingHelp } from "../HeadingHelp";
import { useLoad } from "../hooks";
import { domainText, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { ProofNote } from "./actions";
import { allMovements, allObservations, dateText, isFiltered, movementAmountText, movementKindLabels, movementKinds, movementsUrl, observationValueText, observationsUrl, placementLabels, positionText, purchaseHref,
  type DatedFilter, type HistoryStatus, type InventoryMovementDto, type InventoryObservationDto, type InventoryPage, type MovementFilter, type MovementKind, type ObservationFilter } from "./inventoryApi";
import type { ClassifiedFilter } from "./filter";
import { PageMore, usePages } from "./parts";

const statusOptions: [HistoryStatus, string][] = [["all", "すべて"], ["active", "有効のみ"], ["cancelled", "取消済みのみ"]];
const datedOptions: [DatedFilter, string][] = [["", "すべて"], ["dated", "日付あり"], ["undated", "日付不明"]];
const classifiedOptions: [ClassifiedFilter | "", string][] = [["", "すべて"], ["classified", "領域あり"], ["unclassified", "未分類"]];
const kindOptions: [MovementFilter["kind"], string][] = [["", "すべて"], ...movementKinds.map((kind): [MovementKind, string] => [kind, movementKindLabels[kind]])];
const positionOptions: [MovementFilter["position"], string][] = [["", "すべて"], ["before_first", "最初の確認より前"], ["after_observation", "ある確認の後"], ["unresolved", "前後は分からない"]];

/**
 * One history read under its own conditions. A change of the Product's inventory state (a saved action
 * here or anywhere else) reloads it; a late answer for earlier conditions is dropped by useLoad.
 */
function useHistory<T>(url: string, revision: number) {
  const load = useLoad<InventoryPage<T>>(url);
  const { reload } = load;
  const seen = useRef(revision);
  useEffect(() => { if (seen.current !== revision) { seen.current = revision; reload(); } }, [revision, reload]);
  return load;
}
function Loaded<T>({ load, noun, children }: { load: ReturnType<typeof useHistory<T>>; noun: string; children(first: InventoryPage<T>, key: string): ReactNode }) {
  const { current, problem, reload, dataKey } = load;
  if (current === null) return <p role="status" className="lp2-muted">{noun}を読み込んでいます…</p>;
  if (current.kind !== "ok") return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{current.kind === "unauthenticated" ? `ログインすると${noun}を読み込みます。` : current.kind === "rejected" || current.kind === "not_found" ? current.message : `${noun}を読み込めませんでした。`}</p>
      <div><button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button></div>
    </div>
  );
  return <><RefreshProblem problem={problem} noun={noun} onReload={reload} />{children(current.data, dataKey ?? "")}</>;
}

function Select<V extends string>({ id, label, value, options, onChange }: { id: string; label: string; value: V; options: [V, string][]; onChange(next: V): void }) {
  return (
    <div className="lp2-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={event => onChange(event.target.value as V)}>
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
    </div>
  );
}
function FilterBox({ id, filtered, onReset, children }: { id: string; filtered: boolean; onReset(): void; children: ReactNode }) {
  return (
    <details className="lp2-stock-disclosure" data-testid={`${id}-filters`}>
      <summary>{filtered ? "履歴の条件（絞り込み中）" : "履歴の条件"}</summary>
      <div className="lp2-stack lp2-stack-tight">
        <div className="lp2-stock-history-filters">{children}</div>
        {filtered && <div><button type="button" className="lp2-button lp2-quiet" onClick={onReset}>条件をはずす</button></div>}
        <p className="lp2-hint">条件を変えると、最初から読み込み直します。</p>
      </div>
    </details>
  );
}

/** Moves focus to another fact of this history when it is shown; otherwise says how to show it. */
function Jump({ target, label }: { target: string; label: string }) {
  const [missing, setMissing] = useState(false);
  const go = () => {
    const element = document.getElementById(target);
    setMissing(!element);
    element?.focus();
  };
  return (
    <span>
      <button type="button" className="lp2-stock-jump" onClick={go}>{label}</button>
      {missing && <span role="status" className="lp2-hint"> 今の一覧には表示されていません。条件を「すべて」にするか、続きを読み込んでください。</span>}
    </span>
  );
}

export interface MovementHistoryProps {
  productId: string; revision: number; unit: string; state: ViewState; returnTo: string;
  /** Actions open only from a fresh read with no other action holding input. */
  disabled: boolean; onCorrect(movement: InventoryMovementDto, opener: string): void; onCancel(movement: InventoryMovementDto, opener: string): void;
}
/** Every movement of the Product, cancelled, superseded and undated ones included, newest entry first. */
export function MovementHistory({ productId, revision, ...rest }: MovementHistoryProps) {
  const [filter, setFilter] = useState<MovementFilter>(allMovements);
  const url = movementsUrl(productId, filter);
  const load = useHistory<InventoryMovementDto>(url, revision);
  const set = (patch: Partial<MovementFilter>) => setFilter(current => ({ ...current, ...patch }));
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="stock-movements-title" data-testid="movement-history">
      <HeadingHelp id="stock-movements-title" title="入出庫の履歴" name="入出庫の履歴" topic="並べ方" testId="movement-history-help">
        <p>記録した順に新しいものから並べています。取消や訂正をした記録、日付が分からない記録も残ります。</p>
      </HeadingHelp>
      <FilterBox id="movement" filtered={isFiltered(filter)} onReset={() => setFilter(allMovements)}>
        <Select id="movement-filter-status" label="状態" value={filter.status} options={statusOptions} onChange={status => set({ status })} />
        <Select id="movement-filter-kind" label="種類" value={filter.kind} options={kindOptions} onChange={kind => set({ kind })} />
        <Select id="movement-filter-position" label="残量確認との前後" value={filter.position} options={positionOptions} onChange={position => set({ position })} />
        <Select id="movement-filter-dated" label="日付" value={filter.dated} options={datedOptions} onChange={dated => set({ dated })} />
        <Select id="movement-filter-classified" label="領域" value={filter.classified} options={classifiedOptions} onChange={classified => set({ classified })} />
      </FilterBox>
      <Loaded load={load} noun="入出庫の履歴">
        {(first, key) => <MovementPages key={key || url} first={first} url={url} filtered={isFiltered(filter)} onReload={load.reload} {...rest} />}
      </Loaded>
    </section>
  );
}
function MovementPages({ first, url, filtered, onReload, ...rest }: Omit<MovementHistoryProps, "productId" | "revision"> & { first: InventoryPage<InventoryMovementDto>; url: string; filtered: boolean; onReload(): void }) {
  const pages = usePages(first, url, item => [item.id, item.revision]);
  return (
    <div className="lp2-stack lp2-stack-tight">
      {pages.items.length ? (
        <ul className="lp2-list lp2-stock-history" data-testid="movement-list">
          {pages.items.map(movement => <MovementItem key={movement.id} movement={movement} {...rest} />)}
        </ul>
      ) : <p className="lp2-empty">{filtered ? "この条件の入出庫の記録はありません。" : "入出庫の記録はまだありません。"}</p>}
      <PageMore pages={pages} total={first.total_count} noun="件" id="movement-pages" onReload={onReload} />
    </div>
  );
}
function MovementItem({ movement, unit, state, returnTo, disabled, onCorrect, onCancel }: Omit<MovementHistoryProps, "productId" | "revision"> & { movement: InventoryMovementDto }) {
  const active = movement.status === "active", receipt = movement.receipt;
  const opener = (action: string) => `stock-movement-${movement.id}-${action}`;
  return (
    <li id={`stock-movement-${movement.id}`} tabIndex={-1} className="lp2-stock-target" data-testid="movement-row" data-movement-id={movement.id} data-status={movement.status}
      data-supersedes-id={movement.supersedes_id ?? undefined} data-superseded-by-id={movement.superseded_by_id ?? undefined}>
      <p className="lp2-stock-history-main">
        <span>{movementKindLabels[movement.movement_kind]}</span>
        <span data-testid="movement-amount">{movementAmountText(movement, unit)}</span>
        {movement.superseded_by_id ? <span className="lp2-badge lp2-badge-off">訂正で置き換え済み</span> : <StatusBadge status={movement.status} />}
        {receipt && <span className="lp2-badge">購入から</span>}
      </p>
      <p className="lp2-muted">{dateText(movement.occurred_on)}・{positionText(movement.position)}・領域: {domainText(movement.domains)}</p>
      {active && movement.placement && <p className="lp2-hint" data-testid="movement-placement">{placementLabels[movement.placement]}</p>}
      {receipt && (
        <p className="lp2-hint" data-testid="movement-receipt">
          購入の記録: <Link href={purchaseHref(receipt.purchase_id, state, returnTo)}>{receipt.title}</Link>（{dateText(receipt.purchased_on, "購入日不明")}）
          {receipt.status !== "active" && <span className="lp2-badge lp2-badge-off">購入の明細は取消・訂正済み</span>}
        </p>
      )}
      <ProofNote movement={movement} state={state} returnTo={returnTo} />
      {(movement.supersedes_id || movement.superseded_by_id) && (
        <div className="lp2-stock-links">
          {movement.supersedes_id && <Jump target={`stock-movement-${movement.supersedes_id}`} label="訂正前の記録を見る" />}
          {movement.superseded_by_id && <Jump target={`stock-movement-${movement.superseded_by_id}`} label="訂正後の記録を見る" />}
        </div>
      )}
      {active && receipt && <p className="lp2-hint" data-testid="movement-owned">この入庫は購入の明細と結びついています。数量の訂正や取消は、購入の画面から行ってください。</p>}
      {active && !receipt && (
        <div className="lp2-stock-row-actions">
          <button type="button" id={opener("correct")} className="lp2-button" disabled={disabled} onClick={() => onCorrect(movement, opener("correct"))}>訂正</button>
          <button type="button" id={opener("cancel")} className="lp2-button lp2-quiet lp2-danger" disabled={disabled} onClick={() => onCancel(movement, opener("cancel"))}>取消</button>
        </div>
      )}
    </li>
  );
}

export interface ObservationHistoryProps {
  productId: string; revision: number; unit: string;
  disabled: boolean; onCorrect(observation: InventoryObservationDto, opener: string): void; onCancel(observation: InventoryObservationDto, opener: string): void;
}
/** Every confirmation of the Product, cancelled ones included (they stay as boundaries of the history). */
export function ObservationHistory({ productId, revision, ...rest }: ObservationHistoryProps) {
  const [filter, setFilter] = useState<ObservationFilter>(allObservations);
  const url = observationsUrl(productId, filter);
  const load = useHistory<InventoryObservationDto>(url, revision);
  const set = (patch: Partial<ObservationFilter>) => setFilter(current => ({ ...current, ...patch }));
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="stock-observations-title" data-testid="observation-history">
      <HeadingHelp id="stock-observations-title" title="残量確認の履歴" name="残量確認の履歴" topic="並べ方" testId="observation-history-help">
        <p>確認した順に新しいものから並べています。取消した確認も、入出庫の前後を表す区切りとして残ります。</p>
      </HeadingHelp>
      <FilterBox id="observation" filtered={isFiltered(filter)} onReset={() => setFilter(allObservations)}>
        <Select id="observation-filter-status" label="状態" value={filter.status} options={statusOptions} onChange={status => set({ status })} />
        <Select id="observation-filter-dated" label="確認した日" value={filter.dated} options={datedOptions} onChange={dated => set({ dated })} />
        <Select id="observation-filter-classified" label="領域" value={filter.classified} options={classifiedOptions} onChange={classified => set({ classified })} />
      </FilterBox>
      <Loaded load={load} noun="残量確認の履歴">
        {(first, key) => <ObservationPages key={key || url} first={first} url={url} filtered={isFiltered(filter)} onReload={load.reload} {...rest} />}
      </Loaded>
    </section>
  );
}
function ObservationPages({ first, url, filtered, onReload, ...rest }: Omit<ObservationHistoryProps, "productId" | "revision"> & { first: InventoryPage<InventoryObservationDto>; url: string; filtered: boolean; onReload(): void }) {
  const pages = usePages(first, url, item => [item.id, item.revision]);
  return (
    <div className="lp2-stack lp2-stack-tight">
      {pages.items.length ? (
        <ul className="lp2-list lp2-stock-history" data-testid="observation-list">
          {pages.items.map(observation => <ObservationItem key={observation.id} observation={observation} {...rest} />)}
        </ul>
      ) : <p className="lp2-empty">{filtered ? "この条件の残量確認はありません。" : "残量の確認はまだありません。"}</p>}
      <PageMore pages={pages} total={first.total_count} noun="件" id="observation-pages" onReload={onReload} />
    </div>
  );
}
function ObservationItem({ observation, unit, disabled, onCorrect, onCancel }: Omit<ObservationHistoryProps, "productId" | "revision"> & { observation: InventoryObservationDto }) {
  const active = observation.status === "active";
  const opener = (action: string) => `stock-observation-${observation.id}-${action}`;
  return (
    <li id={`stock-observation-${observation.id}`} tabIndex={-1} className="lp2-stock-target" data-testid="observation-row" data-observation-id={observation.id} data-status={observation.status}>
      <p className="lp2-stock-history-main">
        <span>{observation.sequence}回目の確認</span>
        <span data-testid="observation-value">{observationValueText(observation.value, unit)}</span>
        <StatusBadge status={observation.status} />
        {observation.is_base && <span className="lp2-badge lp2-badge-ok" data-testid="observation-base">今の計算の基準</span>}
      </p>
      <p className="lp2-muted">{dateText(observation.observed_on, "確認日なし")}・領域: {domainText(observation.domains)}</p>
      {!active && <p className="lp2-hint">取消済みの確認です。この確認の後として記録した入出庫は、その区切りのまま残ります。</p>}
      {active && (
        <div className="lp2-stock-row-actions">
          <button type="button" id={opener("correct")} className="lp2-button" disabled={disabled} onClick={() => onCorrect(observation, opener("correct"))}>訂正</button>
          <button type="button" id={opener("cancel")} className="lp2-button lp2-quiet lp2-danger" disabled={disabled} onClick={() => onCancel(observation, opener("cancel"))}>取消</button>
        </div>
      )}
    </li>
  );
}
