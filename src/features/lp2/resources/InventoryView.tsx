"use client";

import { LoadState, RefreshProblem } from "../detail";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { hrefWith, viewQuery } from "../model";
import { GuardedLink as Link } from "../Shell";
import { InventoryRows, ResourceFilters } from "./ResourceParts";
import { resourceState, resourcesUrl, stockBasisNote, type ResourceView } from "./resourceApi";

/** /manage/inventory: current recorded stock by Product from all active records, independent of the period. */
export function InventoryView() {
  const { state: raw, notices, params, now } = useView();
  const state = resourceState(raw, params, now);
  const here = hrefWith("/manage/inventory", state);
  const { current, problem, reload } = useLoad<ResourceView>(resourcesUrl(state));
  return (
    <div className="lp2-stack">
      <header className="lp2-stack">
        <h1>記録した在庫</h1>
        <p className="lp2-muted">{stockBasisNote}</p>
      </header>
      <Notices notices={notices} />
      <div className="lp2-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/purchase/new", state, { return: here })}>購入を記録</Link>
        <Link className="lp2-button" href={hrefWith("/manage/money", state)}>支出</Link>
      </div>
      <ResourceFilters key={viewQuery(state)} path="/manage/inventory" state={state} now={now} showPeriod={false} />
      <RefreshProblem problem={problem} noun="在庫" onReload={reload} />
      <LoadState outcome={current} noun="在庫" back={here} onReload={reload}>
        {view => (
          <section className="lp2-card lp2-stack" aria-labelledby="inventory-items">
            <h2 id="inventory-items">品目ごとの記録上の数量</h2>
            <InventoryRows list={view.inventory} state={state} returnTo={here} testId="inventory-list" />
          </section>
        )}
      </LoadState>
    </div>
  );
}
