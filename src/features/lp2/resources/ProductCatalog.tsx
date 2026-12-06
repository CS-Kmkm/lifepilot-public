"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProductDto, ProductPage } from "@/contracts/lp2-products";
import { getJson } from "../api";
import { useLoad } from "../hooks";
import { useShell } from "../Shell";
import type { ProductChoice } from "./purchase";

const catalogUrl = "/api/lp2/products?status=active&limit=30";
interface Catalog { firstPage: ProductPage | null; items: ProductDto[]; cursor: string | null; total: number }
const merge = (before: readonly ProductDto[], after: readonly ProductDto[]) => {
  const byId = new Map(before.map(item => [item.id, item]));
  for (const item of after) {
    const previous = byId.get(item.id);
    if (!previous || previous.ref.revision <= item.ref.revision) byId.set(item.id, item);
  }
  return [...byId.values()];
};

/**
 * All Product kinds are reusable independently of stock. Every next page is explicitly requested.
 * Already read choices survive refresh/login so a selected Product beyond page one stays selected;
 * extra preserves a correction's own Products too. Neither a read nor a failure edits any line.
 * tz/now remain part of the public signature for existing callers; this catalog has no date filter.
 */
export function useProductCatalog(_tz: string, _now: Date, extra: readonly ProductChoice[], enabled = true) {
  const first = useLoad<ProductPage>(enabled ? catalogUrl : null);
  const { expire, authVersion, leaves, onLeave } = useShell();
  const [catalog, setCatalog] = useState<Catalog>({ firstPage: null, items: [], cursor: null, total: 0 });
  const [pending, setPending] = useState<{ session: number; leave: number; page: ProductPage | null } | null>(null);
  const [error, setError] = useState<{ page: ProductPage | null; message: string; restart: boolean } | null>(null);
  const page = first.current?.kind === "ok" ? first.current.data : null;
  // A fresh first page restarts its cursor, while retaining known choices used by the mounted draft.
  if (page && page !== catalog.firstPage) {
    setCatalog({ firstPage: page, items: merge(catalog.items, page.items), cursor: page.has_more ? page.next_cursor : null, total: page.total });
  }
  const alive = useRef(false);
  const request = useRef<object | null>(null);
  const ownership = useRef({ session: authVersion, page, enabled });
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; request.current = null; }; }, []);
  useLayoutEffect(() => {
    ownership.current = { session: authVersion, page, enabled };
    request.current = null;
  }, [authVersion, page, enabled]);
  useEffect(() => onLeave(() => { request.current = null; setPending(null); }), [onLeave]);
  const busy = pending !== null && pending.session === authVersion && pending.leave === leaves() && pending.page === page;
  const more = async () => {
    if (!enabled || !catalog.cursor || busy || request.current || first.outcome?.kind !== "ok") return;
    const token = {}, sentUnder = authVersion, since = leaves();
    request.current = token;
    setPending({ session: sentUnder, leave: since, page }); setError(null);
    const outcome = await getJson<ProductPage>(`${catalogUrl}&cursor=${encodeURIComponent(catalog.cursor)}`);
    const owner = ownership.current;
    if (!alive.current || request.current !== token || owner.session !== sentUnder || owner.page !== page || !owner.enabled || leaves() !== since) return;
    request.current = null; setPending(null);
    if (outcome.kind === "ok") {
      setCatalog(current => ({ ...current, items: merge(current.items, outcome.data.items), cursor: outcome.data.has_more ? outcome.data.next_cursor : null, total: outcome.data.total }));
      return;
    }
    if (outcome.kind === "unauthenticated") expire();
    setError({ page, restart: outcome.kind === "rejected", message: outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、続きを読み込めませんでした。ログイン後にもう一度お試しください。"
      : outcome.kind === "rejected" ? outcome.message : "品目の続きを読み込めませんでした。選択と入力はそのまま残っています。" });
  };
  const choices = useMemo(() => {
    const byId = new Map<string, ProductChoice>();
    for (const item of catalog.items) byId.set(item.id, { id: item.id, name: item.name, unit: item.unit, kind: item.product_kind });
    for (const item of extra) if (!byId.has(item.id)) byId.set(item.id, item);
    return [...byId.values()];
  }, [catalog.items, extra]);
  const problem = first.problem ?? (first.current && first.current.kind !== "ok" ? first.current : null);
  let note: ReactNode = null;
  if (enabled) note = (
    <div className="lp2-stack lp2-stack-tight" data-testid="product-catalog">
      {first.current === null ? <p role="status" className="lp2-hint">記録した品目を読み込んでいます…</p>
        : first.current.kind === "ok" && (choices.length === 0 && !catalog.cursor
          // An empty catalog is an empty state: one sentence with the next step (#230 B03, UX-05).
          ? <p className="lp2-empty" data-testid="catalog-note">記録した品目はまだないため、明細ごとに新しい品目として登録します。</p>
          : <p className="lp2-hint" data-testid="catalog-note">
            記録した品目は全{catalog.total}件です。{catalog.cursor ? `これまで読み込んだ${catalog.items.length}件から選べます。探している品目が見つからなければ、続きを読み込んでください。` : "品目の最後まで読み込みました。"}
          </p>)}
      {problem && <div role="alert" className="lp2-notice lp2-warn">
        <p>品目を読み込めませんでした。選択と入力はそのまま残っています。既存の品目を使う場合は、読み込み直してください。</p>
        <button type="button" className="lp2-button" onClick={first.reload}>品目を読み込み直す</button>
      </div>}
      {catalog.cursor && <div><button type="button" className="lp2-button" disabled={busy || first.outcome?.kind !== "ok"} onClick={() => void more()}>
        {busy ? "品目を読み込んでいます…" : "品目の続きを読み込む"}
      </button></div>}
      {error && error.page === page && <div role="alert" className="lp2-notice lp2-warn"><p>{error.message}</p><button type="button" className="lp2-button" disabled={busy || first.outcome?.kind !== "ok"} onClick={error.restart ? first.reload : () => void more()}>{error.restart ? "品目を読み込み直す" : "品目の続きを再試行"}</button></div>}
    </div>
  );
  return { choices, note };
}
