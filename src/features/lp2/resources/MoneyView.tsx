"use client";

import { LoadState, RefreshProblem } from "../detail";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { formatPeriod, hrefWith, viewQuery } from "../model";
import { GuardedLink as Link } from "../Shell";
import { MoneyTotals, ResourceFilters, TransactionRows } from "./ResourceParts";
import { moneyBasisNote, resourceState, resourcesUrl, type ResourceView } from "./resourceApi";
import "./resources.css";

/**
 * /manage/money: purchase-date spending of the period and date-unknown spending, each with its own
 * totals and entries. The accounting basis is stated once, in the header's details.
 */
export function MoneyView() {
  const { state: raw, notices, params, now } = useView();
  const state = resourceState(raw, params, now);
  const here = hrefWith("/manage/money", state);
  const { current, problem, reload } = useLoad<ResourceView>(resourcesUrl(state));
  return (
    <div className="lp2-stack">
      <header className="lp2-stack lp2-stack-tight">
        <h1>支出</h1>
        <p className="lp2-muted">購入日で数えた支出です（返金を差し引いた額）。</p>
        <details className="lp2-disclosure">
          <summary>集計の基準</summary>
          <p className="lp2-hint">{moneyBasisNote}購入日が分からない購入は、期間の支出に含めず別に表示します。領域を選んだ合計は、複数の領域の明細を一度だけ数えます。</p>
        </details>
      </header>
      <Notices notices={notices} />
      <div className="lp2-actions">
        <Link className="lp2-button lp2-primary" href={hrefWith("/records/purchase/new", state, { return: here })}>購入を記録</Link>
        <Link className="lp2-button" href={hrefWith("/manage/inventory", state)}>記録した在庫</Link>
      </div>
      <ResourceFilters key={viewQuery(state)} path="/manage/money" state={state} now={now} />
      <RefreshProblem problem={problem} noun="支出" onReload={reload} />
      <LoadState outcome={current} noun="支出" back={here} onReload={reload}>
        {view => (
          <>
            <section className="lp2-card lp2-stack" aria-labelledby="money-dated">
              <h2 id="money-dated">購入日が{formatPeriod(view.period.from, view.period.to)}の支出</h2>
              <MoneyTotals totals={view.money.dated.totals} selected={view.scope.domains} testId="money-dated" />
              <h3>支出と返金</h3>
              <TransactionRows list={view.money.dated.transactions} state={state} returnTo={here} filtered={view.scope.domains.length > 0} testId="money-dated-entries" />
            </section>
            <section className="lp2-card lp2-stack" aria-labelledby="money-undated">
              <h2 id="money-undated">購入日が分からない支出</h2>
              <p className="lp2-muted">期間に関係なく全期間から数えます。上の期間の支出には含めていません。</p>
              <MoneyTotals totals={view.money.undated.totals} selected={view.scope.domains} testId="money-undated" />
              <h3>支出と返金</h3>
              <TransactionRows list={view.money.undated.transactions} state={state} returnTo={here} filtered={view.scope.domains.length > 0} testId="money-undated-entries" />
            </section>
          </>
        )}
      </LoadState>
    </div>
  );
}
