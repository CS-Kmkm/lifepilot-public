"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { InventoryDetailDto, InventoryMovementDetail, InventoryObservationDto, InventoryPage } from "@/contracts/lp2-inventory";
import { getJson, type Outcome } from "../api";
import { useShell } from "../Shell";
import { mapLimit } from "../wardrobe/hooks";
import type { LineDraft, ProductChoice } from "./purchase";
import {
  appendHistory, basisDrift, basisText, historyOf, inventoryDetailUrl, movementDetailUrl, observationsUrl, observationText, sameRef,
  type StockBasis, type StockBasisState, type StockEffect, type StockPosition,
} from "./purchaseStock";
import type { PurchaseFacts } from "./resourceApi";

/**
 * One Product's stock decision context within one form. basis is what every receipt of the Product is
 * decided and sent against; it is replaced only when the person adopts a newer read shown beside it.
 */
export interface ProductStock {
  basis: StockBasis | null;
  /** Why no basis could be read; the decision stays blocked rather than assuming no confirmations. */
  failure: string | null;
  /** A newer read shown for comparison until explicitly adopted. */
  latest: StockBasis | null;
  /** History pages disagreed with the basis while reading: compare before deciding. */
  drift: boolean;
  /** The last explicit comparison found the same state. */
  unchanged: boolean;
  /** A continuation or comparison problem, shown beside the kept basis. */
  problem: string | null;
}
type Busy = "more" | "compare";
type Read = { ok: true; basis: StockBasis } | { ok: false; outcome: Outcome<unknown> };

const failureText = (outcome: Outcome<unknown>) => outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、在庫の状態を読み込めませんでした。ログイン後に読み込み直してください。"
  : outcome.kind === "not_found" ? "この品目の在庫が見つかりません。品目を選び直してください。"
  : outcome.kind === "rejected" ? outcome.message : "在庫の状態を読み込めませんでした。";
/** The detail and the first page of all confirmations, cancelled ones included. */
async function readBasis(productId: string): Promise<Read> {
  const detail = await getJson<InventoryDetailDto>(inventoryDetailUrl(productId));
  if (detail.kind !== "ok") return { ok: false, outcome: detail };
  const page = await getJson<InventoryPage<InventoryObservationDto>>(observationsUrl(productId));
  if (page.kind !== "ok") return { ok: false, outcome: page };
  return { ok: true, basis: { detail: detail.data, history: historyOf(page.data) } };
}
const stateOf = (entry: ProductStock | undefined): StockBasisState => {
  if (!entry || (!entry.basis && !entry.failure)) return { kind: "loading" };
  if (!entry.basis) return { kind: "failed" };
  return { kind: "ready", ref: entry.basis.detail.state.ref, observations: entry.basis.detail.observation_count, settled: !entry.latest && !entry.drift && !basisDrift(entry.basis) };
};
const only = <T,>(record: Readonly<Record<string, T>>, ids: readonly string[]): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([id]) => ids.includes(id)));

/**
 * The stock basis of each existing Product the form receives into (needed, in line order). Each Product is
 * read once and shared by all its lines; a read never replaces a basis already held. Every answer belongs to
 * one Product request, login and accepted-leave count, so a late answer for a Product no longer chosen, a
 * superseded retry or another login changes nothing. A Product no longer received into drops its basis and
 * abandons its readings, so receiving into it again reads it afresh; another login abandons every reading.
 * A reading marks its Product busy with its own token and only ever clears that mark, never a newer one.
 */
export function usePurchaseStock(needed: readonly string[]) {
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [entries, setEntries] = useState<Readonly<Record<string, ProductStock>>>({});
  const [busy, setBusy] = useState<Readonly<Record<string, { kind: Busy; token: object }>>>({});
  const [generation, setGeneration] = useState(0);
  const neededKey = needed.join(",");
  const [shownKey, setShownKey] = useState(neededKey);
  if (shownKey !== neededKey) {
    setShownKey(neededKey);
    setEntries(current => only(current, needed));
    setBusy(current => only(current, needed));
  }
  const [shownSession, setShownSession] = useState(authVersion);
  if (shownSession !== authVersion) {
    setShownSession(authVersion);
    setBusy({});
  }
  const alive = useRef(false);
  const requests = useRef(new Map<string, object>());
  const owner = useRef({ session: authVersion, needed: [] as readonly string[] });
  useLayoutEffect(() => {
    // The Map itself is never replaced, only emptied.
    const pending = requests.current;
    alive.current = true;
    return () => { alive.current = false; pending.clear(); };
  }, []);
  useLayoutEffect(() => {
    const now = neededKey ? neededKey.split(",") : [];
    owner.current.needed = now;
    for (const productId of [...requests.current.keys()]) if (!now.includes(productId)) requests.current.delete(productId);
  }, [neededKey]);
  // Another login: reads begun before it are abandoned and the missing ones begin again; held bases stay.
  useLayoutEffect(() => { owner.current.session = authVersion; requests.current.clear(); }, [authVersion]);
  useEffect(() => onLeave(() => { requests.current.clear(); setBusy({}); setGeneration(value => value + 1); }), [onLeave]);

  /**
   * Starts one request for a Product, marked busy as kind if given; the returned check ends the request
   * (clearing only its own busy mark, whether or not its answer is used) and says whether the answer still belongs here.
   */
  const begin = useCallback((productId: string, kind?: Busy) => {
    const token = {}, sentUnder = owner.current.session, since = leaves();
    requests.current.set(productId, token);
    if (kind) setBusy(current => ({ ...current, [productId]: { kind, token } }));
    return () => {
      const owns = alive.current && requests.current.get(productId) === token && owner.current.session === sentUnder && leaves() === since;
      if (requests.current.get(productId) === token) requests.current.delete(productId);
      if (kind) setBusy(current => {
        if (current[productId]?.token !== token) return current;
        const next = { ...current };
        delete next[productId];
        return next;
      });
      return owns && owner.current.needed.includes(productId) ? sentUnder : null;
    };
  }, [leaves]);
  const signedOut = useCallback((outcome: Outcome<unknown>, sentUnder: number) => { if (outcome.kind === "unauthenticated" && owner.current.session === sentUnder) expire(); }, [expire]);

  useEffect(() => {
    for (const productId of neededKey ? neededKey.split(",") : []) {
      if (entries[productId] || requests.current.has(productId)) continue;
      const settle = begin(productId);
      void readBasis(productId).then(read => {
        const sentUnder = settle();
        if (sentUnder === null) return;
        if (!read.ok) signedOut(read.outcome, sentUnder);
        const entry: ProductStock = read.ok ? { basis: read.basis, failure: null, latest: null, drift: false, unchanged: false, problem: null }
          : { basis: null, failure: failureText(read.outcome), latest: null, drift: false, unchanged: false, problem: null };
        // The first answer for a Product is its basis; nothing later overwrites it.
        setEntries(current => current[productId] ? current : { ...current, [productId]: entry });
      });
    }
  }, [neededKey, entries, begin, signedOut, generation, authVersion]);

  const patch = (productId: string, change: (entry: ProductStock) => ProductStock) =>
    setEntries(current => current[productId] ? { ...current, [productId]: change(current[productId]) } : current);
  /** Reads a failed Product again from the start. */
  const retry = (productId: string) => {
    requests.current.delete(productId);
    setEntries(current => { const next = { ...current }; delete next[productId]; return next; });
  };
  /** The next page of older confirmations; a changed total marks the basis for comparison. */
  const more = async (productId: string) => {
    const cursor = entries[productId]?.basis?.history.cursor;
    if (!cursor || busy[productId] || requests.current.has(productId)) return;
    const settle = begin(productId, "more");
    const outcome = await getJson<InventoryPage<InventoryObservationDto>>(observationsUrl(productId, cursor));
    const sentUnder = settle();
    if (sentUnder === null) return;
    if (outcome.kind !== "ok") { signedOut(outcome, sentUnder); patch(productId, entry => ({ ...entry, problem: failureText(outcome) })); return; }
    patch(productId, entry => {
      if (!entry.basis) return entry;
      const next = appendHistory(entry.basis.history, outcome.data);
      return { ...entry, basis: { ...entry.basis, history: next.history }, drift: entry.drift || next.drift, problem: null };
    });
  };
  /** An explicit recheck: a newer state is shown beside the basis, never adopted by itself. */
  const compare = async (productId: string) => {
    if (!entries[productId]?.basis || busy[productId] || requests.current.has(productId)) return;
    const settle = begin(productId, "compare");
    const read = await readBasis(productId);
    const sentUnder = settle();
    if (sentUnder === null) return;
    if (!read.ok) { signedOut(read.outcome, sentUnder); patch(productId, entry => ({ ...entry, problem: failureText(read.outcome) })); return; }
    patch(productId, entry => {
      if (!entry.basis) return entry;
      const same = sameRef(entry.basis.detail.state.ref, read.basis.detail.state.ref) && !basisDrift(read.basis);
      return same ? { ...entry, latest: null, drift: false, unchanged: true, problem: null } : { ...entry, latest: read.basis, unchanged: false, problem: null };
    });
  };
  /** The person accepts the compared state as the new basis; typed lines and chosen positions stay. */
  const adopt = (productId: string) => patch(productId, entry => entry.latest ? { basis: entry.latest, failure: null, latest: null, drift: false, unchanged: false, problem: null } : entry);

  const bases = useMemo(() => new Map((neededKey ? neededKey.split(",") : []).map(id => [id, stateOf(entries[id])])), [neededKey, entries]);
  const busyKinds = useMemo<Readonly<Record<string, Busy>>>(() => Object.fromEntries(Object.entries(busy).map(([id, mark]) => [id, mark.kind] as const)), [busy]);
  return { bases, entries, busy: busyKinds, retry, more: (id: string) => void more(id), compare: (id: string) => void compare(id), adopt };
}
export type PurchaseStock = ReturnType<typeof usePurchaseStock>;

const positionValue = (position: StockPosition | null) => !position ? "" : position.kind === "after_observation" ? `after:${position.observation_id}` : position.kind;
const positionFrom = (value: string): StockPosition | null =>
  value === "before_first" || value === "unresolved" ? { kind: value } : value.startsWith("after:") ? { kind: "after_observation", observation_id: value.slice(6) } : null;
function positionHint(position: StockPosition | null, observed: boolean): string {
  if (!position) return observed ? "購入日からは決めません。買った時が残量確認の前か後かを選んでください。" : "残量確認がまだないため、記録上の増減に加えます。";
  if (position.kind === "before_first") return observed ? "最初の確認より前の記録として残し、確認した残量は変えません。" : "残量確認がまだないため、記録上の増減に加えます。";
  if (position.kind === "after_observation") return "選んだ確認と、その次の確認の間に買った物として扱います。最新の確認の後なら、今の在庫に足します。";
  return "前後を確かめるまで未確定として残し、今の在庫は「不明」になります。";
}

/**
 * The stock part of one line: receive or none, then for a receipt into an existing Product the basis it is
 * decided on and its explicit placement against every confirmation, cancelled ones included.
 */
export function LineStock({ id, line, product, durable, stock, shared, mode, refused, error, onChange }: {
  id: string; line: LineDraft; product: ProductChoice | null; durable: boolean; stock: PurchaseStock; shared: number; mode: "create" | "correct";
  /** The last save was refused for a reason a changed stock state can explain. */
  refused: boolean; error?: string; onChange(next: { stockEffect?: StockEffect; position?: StockPosition | null }): void;
}) {
  const receive = !durable && line.stockEffect === "receive";
  const entry = product && receive ? stock.entries[product.id] : undefined;
  const basis = entry?.basis ?? null;
  const observed = (basis?.detail.observation_count ?? 0) > 0;
  const busy = product ? stock.busy[product.id] : undefined;
  const hasSelect = !!(product && receive && basis && !(mode === "correct" && observed));
  const effectHint = durable ? "衣服・耐久品は消耗品の在庫に入れません。購入と所有物の取得元として残します。"
    : receive ? (line.quantityUnknown ? "数量が分からなくても、入庫を1件（数量不明）として記録します。" : "入力した数量を入庫として記録します。")
    : "数量があっても在庫は変えず、購入と支出だけを記録します。";
  const anchors = basis?.history.items ?? [];
  const chosenAnchor = line.position?.kind === "after_observation" ? line.position.observation_id : null;
  return (
    <fieldset className="lp2-fieldset lp2-purchase-stock" data-testid="line-stock">
      <legend>在庫</legend>
      {!durable && (
        <div className="lp2-segmented">
          {(["receive", "none"] as const).map(effect => (
            <label key={effect} htmlFor={`${id}-effect-${effect}`}>
              <input id={`${id}-effect-${effect}`} type="radio" name={`${id}-effect`} checked={line.stockEffect === effect} onChange={() => onChange({ stockEffect: effect })}
                aria-describedby={`${id}-effect-hint`} aria-invalid={!hasSelect && !!error && line.stockEffect === effect ? true : undefined} />
              <span>{effect === "receive" ? "在庫に入れる" : "在庫に入れない"}</span>
            </label>
          ))}
        </div>
      )}
      <p id={`${id}-effect-hint`} className="lp2-hint">{effectHint}</p>
      {product && receive && (
        !entry || (!basis && !entry.failure) ? <p role="status" className="lp2-hint">「{product.name}」の在庫の状態を読み込んでいます…</p>
        : !basis ? (
          <div role="alert" className="lp2-notice lp2-warn">
            <p>{entry.failure} 残量確認の有無が分からないため、前後関係はまだ選べません。入力はそのまま残っています。</p>
            <button type="button" className="lp2-button" onClick={() => stock.retry(product.id)}>在庫の状態を読み込み直す</button>
          </div>
        ) : (
          <div className="lp2-stack lp2-stack-tight">
            <p className="lp2-hint" data-testid="stock-basis">{basisText(basis.detail)}{shared > 1 ? `（この品目の明細${shared}行で共通）` : ""}</p>
            {mode === "correct" && observed ? (
              <p className="lp2-notice lp2-warn" data-testid="stock-correct-refusal">この品目には残量確認の記録があるため、明細と在庫の照合ができるまで、訂正では在庫に入れられません。「在庫に入れない」を選んでください。</p>
            ) : (
              <div className="lp2-field">
                <label htmlFor={`${id}-position`}>残量確認との前後</label>
                {/* Never observed: before the first confirmation is the shown default. Observed: nothing is chosen for the person. */}
                <select id={`${id}-position`} value={observed || line.position ? positionValue(line.position) : "before_first"} onChange={event => onChange({ position: positionFrom(event.target.value) })}
                  aria-invalid={!!error} aria-describedby={[`${id}-position-hint`, error && `${id}-stock-error`].filter(Boolean).join(" ")}>
                  {observed && <option value="">選んでください</option>}
                  <option value="before_first">{observed ? "最初の残量確認より前" : "最初の残量確認より前（確認はまだありません）"}</option>
                  {anchors.map(item => <option key={item.id} value={`after:${item.id}`}>{observationText(item, basis.detail.product.unit)}の後</option>)}
                  {chosenAnchor && !anchors.some(item => item.id === chosenAnchor) && <option value={`after:${chosenAnchor}`}>選んだ残量確認の後（一覧の続きにあります）</option>}
                  <option value="unresolved">前後が分からない（未確定）</option>
                </select>
                <p id={`${id}-position-hint`} className="lp2-hint">{positionHint(line.position, observed)}</p>
              </div>
            )}
            {basis.history.cursor && !(mode === "correct" && observed) && (
              <div><button type="button" className="lp2-button lp2-quiet" disabled={!!busy} onClick={() => stock.more(product.id)}>
                {busy === "more" ? "以前の確認を読み込んでいます…" : `以前の確認を読み込む（全${basis.history.total}件中${anchors.length}件を表示）`}
              </button></div>
            )}
            {entry.latest ? (
              <div role="alert" className="lp2-notice lp2-warn" data-testid="stock-compare">
                <p>読み込んだ時: {basisText(basis.detail)}</p>
                <p>最新: {basisText(entry.latest.detail)}</p>
                <p>入力と選んだ前後関係は残しています。最新の状態で確かめてから保存してください。</p>
                <button type="button" className="lp2-button" onClick={() => stock.adopt(product.id)}>最新の状態で確かめる</button>
              </div>
            ) : (entry.drift || basisDrift(basis)) ? (
              <p role="alert" className="lp2-notice lp2-warn">読み込みの途中で在庫の記録が変わりました。最新の在庫の状態と比べてください。</p>
            ) : refused ? (
              <p role="alert" className="lp2-notice lp2-warn">保存の時点で在庫の状態が変わっていた可能性があります。入力と前後関係は残しています。最新の在庫の状態と比べてください。</p>
            ) : entry.unchanged && <p role="status" className="lp2-hint">読み込んだ時から変わっていません。</p>}
            {entry.problem && <p role="alert" className="lp2-notice lp2-warn">{entry.problem}</p>}
            {!entry.latest && (
              <div><button type="button" className="lp2-button lp2-quiet" disabled={!!busy} onClick={() => stock.compare(product.id)}>
                {busy === "compare" ? "最新の状態を読み込んでいます…" : "最新の在庫の状態と比べる"}
              </button></div>
            )}
          </div>
        )
      )}
      {error && <p id={`${id}-stock-error`} role="alert" className="lp2-error">{error}</p>}
    </fieldset>
  );
}

/**
 * What a correction or cancellation of a stored purchase depends on in stock: whether any Product of its
 * active owned receipts has ever been observed (cancelled observations included), and each receipt's own
 * placement so an unedited line keeps it. Until every read succeeds the answer is not known, never "none".
 */
export function useReceiptStock(facts: PurchaseFacts, enabled: boolean) {
  const { expire, authVersion } = useShell();
  const [nonce, setNonce] = useState(0);
  const receipts = facts.stock_movements.filter(item => item.status === "active");
  const key = enabled ? receipts.map(item => `${item.id}:${item.product_id}:${item.purchase_line_id}`).join(",") : "";
  const request = `${key}#${nonce}#${authVersion}`;
  type Result = { observed: string[]; positions: ReadonlyMap<string, StockPosition> } | { failure: string };
  const [answer, setAnswer] = useState<{ request: string; result: Result } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const rows = key.split(",").map(item => item.split(":"));
    const products = [...new Set(rows.map(([, product]) => product))];
    // A few reads at a time: a purchase of many lines would otherwise start one read per Product and per receipt in one
    // task (a long task of 80 ms and more for 60 lines, #231 B11), and the browser runs only a few at once anyway.
    void Promise.all([
      mapLimit(products, 4, id => getJson<InventoryDetailDto>(inventoryDetailUrl(id))),
      mapLimit(rows, 4, ([id]) => getJson<InventoryMovementDetail>(movementDetailUrl(id))),
    ]).then(([details, movements]) => {
      if (!live) return;
      const failed = [...details, ...movements].find(outcome => outcome.kind !== "ok");
      if (failed) {
        if (failed.kind === "unauthenticated") expire();
        setAnswer({ request, result: { failure: failureText(failed) } });
        return;
      }
      const observed = details.flatMap(outcome => outcome.kind === "ok" && outcome.data.observation_count > 0 ? [outcome.data.product.name] : []);
      const positions = new Map<string, StockPosition>();
      movements.forEach((outcome, index) => {
        if (outcome.kind !== "ok") return;
        const position = outcome.data.movement.position;
        positions.set(rows[index][2], position.kind === "after_observation" ? { kind: "after_observation", observation_id: position.observation_id! } : { kind: position.kind });
      });
      setAnswer({ request, result: { observed, positions } });
    });
    return () => { live = false; };
  }, [key, request, expire]);
  const retry = useCallback(() => setNonce(value => value + 1), []);
  const empty = useMemo(() => new Map<string, StockPosition>(), []);
  if (!key) return { status: "ready" as const, observed: [] as string[], positions: empty, failure: "", retry };
  const result = answer?.request === request ? answer.result : null;
  if (!result) return { status: "loading" as const, observed: [] as string[], positions: empty, failure: "", retry };
  if ("failure" in result) return { status: "failed" as const, observed: [] as string[], positions: empty, failure: result.failure, retry };
  return { status: "ready" as const, observed: result.observed, positions: result.positions, failure: "", retry };
}
