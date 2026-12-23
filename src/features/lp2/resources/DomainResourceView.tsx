"use client";

import { AfterLoad, LoadState, RefreshProblem } from "../detail";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { domainLabels, formatPeriod, hrefWith, viewQuery } from "../model";
import { GuardedLink as Link } from "../Shell";
import { InventoryRows, PurchaseRows, ResourceFilters } from "./ResourceParts";
import { formatYen, moneyBasisNote, resourceState, resourcesUrl, workspaceHref, workspaceTitles, type ResourceView, type WorkspaceDomain } from "./resourceApi";

const purpose: Record<WorkspaceDomain, { entry: string; lead: string; scope: string }> = {
  food: {
    entry: "食材の購入を記録",
    lead: "食事の領域に分類した購入、記録した食材、食費をまとめて見ます。",
    scope: "献立・栄養・食事の記録は、この画面ではまだ扱っていません。",
  },
  household: {
    entry: "日用品の購入を記録",
    lead: "家事の領域に分類した購入、記録した日用品、買い物の支出をまとめて見ます。",
    scope: "家事の頻度や手順の管理は、この画面ではまだ扱っていません。",
  },
};

/**
 * /domains/food and /domains/household: the shared purchase, stock and money facts seen through one
 * Domain, with an entry that starts new lines in that Domain. A partial workspace, not the full specialist area.
 */
export function DomainResourceView({ domain }: { domain: WorkspaceDomain }) {
  const { state: raw, notices, params, now } = useView();
  // The Domain comes from the route, never from the query: links from here carry it explicitly.
  const state = { ...resourceState(raw, params, now), domains: [domain], status: "active" as const };
  const here = workspaceHref(domain, state);
  const { current, problem, reload } = useLoad<ResourceView>(resourcesUrl(state));
  const label = domainLabels[domain];
  return (
    <div className="lp2-stack">
      <header className="lp2-stack">
        <p className="lp2-kicker">{label}の領域</p>
        <h1>{workspaceTitles[domain]}</h1>
        <p className="lp2-muted">{purpose[domain].lead}</p>
      </header>
      <Notices notices={notices} />
      <div className="lp2-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/purchase/new", state, { return: here })}>{purpose[domain].entry}</Link>
      </div>
      <ResourceFilters key={viewQuery(state)} path={`/domains/${domain}`} state={state} now={now} showDomains={false} />
      <RefreshProblem problem={problem} noun={workspaceTitles[domain]} onReload={reload} />
      <LoadState outcome={current} noun={workspaceTitles[domain]} back={here} onReload={reload}>
        {view => (
          <>
            <section className="lp2-card lp2-stack" aria-labelledby="workspace-spend">
              <h2 id="workspace-spend">{label}の支出（購入日が{formatPeriod(view.period.from, view.period.to)}）</h2>
              <dl className="lp2-numbers">
                <div><dt>{label}に分類した支出</dt><dd data-testid="workspace-spend">{formatYen(view.money.dated.totals.total)}</dd></div>
                <div><dt>購入日が分からない{label}の支出</dt><dd data-testid="workspace-undated-spend">{formatYen(view.money.undated.totals.total)}</dd></div>
                <div><dt>領域が決まっていない金額</dt><dd data-testid="workspace-unresolved">{formatYen(view.money.dated.totals.unresolved.total)}</dd></div>
              </dl>
              <p className="lp2-hint">複数の領域に分類した明細も、ここでは一度だけ数えます。領域が決まっていない金額は{label}の支出に含めていません。{moneyBasisNote}</p>
              <p><Link href={hrefWith("/manage/money", state)}>{label}の支出を詳しく見る</Link></p>
            </section>
            <section className="lp2-card lp2-stack" aria-labelledby="workspace-stock">
              <h2 id="workspace-stock">記録した{domain === "food" ? "食材など" : "日用品など"}</h2>
              <InventoryRows list={view.inventory} state={state} returnTo={here} testId="workspace-stock" />
              <p><Link href={hrefWith("/manage/inventory", state)}>在庫の一覧で見る</Link></p>
            </section>
            <section className="lp2-card lp2-stack" aria-labelledby="workspace-purchases">
              <h2 id="workspace-purchases">{label}の明細がある購入</h2>
              <PurchaseRows list={view.purchases} state={state} returnTo={here} testId="workspace-purchases" empty="この期間の購入の記録はありません。" />
              <h3>購入日が分からない購入</h3>
              <PurchaseRows list={view.undated_purchases} state={state} returnTo={here} testId="workspace-undated" empty="購入日が分からない購入はありません。" />
            </section>
          </>
        )}
      </LoadState>
      <AfterLoad settled={current !== null}><p className="lp2-hint">{purpose[domain].scope}</p></AfterLoad>
    </div>
  );
}
