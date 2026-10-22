"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { LoadState, RefreshProblem } from "../detail";
import { Field, Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { domainLabels, domains, domainText, todayIn, type Domain } from "../model";
import { GuardedLink as Link } from "../Shell";
import { focusCreateForm, PageFooter } from "./parts";
import {
  listStatuses, procedureHref, proceduresHref, procedureStateLabels, procedureStates, procedureStatusLabels, proceduresUrl, readProcedureFilter,
  type ListStatus, type PlanningPage, type ProcedureFilter, type ProcedureListItem, type ProcedureState,
} from "./planningApi";
import { ProcedureCreate } from "./ProcedureCreate";
import { completedText, submittedText } from "./procedureDrafts";
import { usePages } from "./usePlanningPages";
import "./advanced.css";

/** /manage/procedures: Procedures by external state, Domain and use, page by page, and a quick create. */
export function ProceduresView() {
  const { params, state, now } = useView();
  const { filter, notices } = readProcedureFilter(key => params.get(key));
  const here = proceduresHref(filter);
  const url = proceduresUrl(filter);
  const list = useLoad<PlanningPage<ProcedureListItem>>(url);
  const [createKey, setCreateKey] = useState(0);
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-title">
        <p className="lp2-eyebrow">計画</p>
        <h1 className="lp2-display">手続き</h1>
        <p className="lp2-lede">申請や届け出の外部での状態と、アプリで確かめるステップを別々に記録します。外部で完了しても、ステップやタスクは自動では完了しません。</p>
        <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" onClick={() => focusCreateForm("procedure")}>手続きを作る</button></div>
      </header>
      <Notices notices={notices} />
      <div className="lp2-layout">
        <div className="lp2-layout-main">
          <ProcedureFilters key={here} filter={filter} />
          <section className="lp2-card lp2-stack" aria-labelledby="procedures-list-title">
            <h2 id="procedures-list-title">手続きの一覧</h2>
            <RefreshProblem problem={list.problem} noun="手続きの一覧" onReload={list.reload} />
            <LoadState outcome={list.current} noun="手続きの一覧" back={here} onReload={list.reload}>
              {first => <ProcedureRows key={list.dataKey ?? url} first={first} url={url} here={here} />}
            </LoadState>
          </section>
        </div>
        <div className="lp2-layout-aside">
          <ProcedureCreate key={createKey} returnTo={here} today={todayIn(state.tz, now)} timezone={state.tz} onCreated={list.reload} onAnother={() => setCreateKey(value => value + 1)} />
        </div>
      </div>
    </div>
  );
}

/** List conditions live in the URL, so reload and Back/Forward show the same list. */
function ProcedureFilters({ filter }: { filter: ProcedureFilter }) {
  const router = useRouter();
  const [draft, setDraft] = useState(filter);
  const apply = (event: FormEvent) => { event.preventDefault(); router.push(proceduresHref(draft)); };
  return (
    <form className="lp2-card lp2-stack" onSubmit={apply} aria-label="一覧の条件">
      <div className="lp2-ap-filters">
        <Field id="procedures-filter-state" label="外部での状態">
          <select id="procedures-filter-state" value={draft.state ?? ""} onChange={event => setDraft({ ...draft, state: (event.target.value || null) as ProcedureState | null })}>
            <option value="">すべて</option>
            {procedureStates.map(state => <option key={state} value={state}>{procedureStateLabels[state]}</option>)}
          </select>
        </Field>
        <Field id="procedures-filter-domain" label="領域">
          <select id="procedures-filter-domain" value={draft.domain ?? ""} onChange={event => setDraft({ ...draft, domain: (event.target.value || null) as Domain | null })}>
            <option value="">すべて</option>
            {domains.map(domain => <option key={domain} value={domain}>{domainLabels[domain]}</option>)}
          </select>
        </Field>
        <Field id="procedures-filter-status" label="記録">
          <select id="procedures-filter-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as ListStatus })}>
            {listStatuses.map(status => <option key={status} value={status}>{procedureStatusLabels[status]}</option>)}
          </select>
        </Field>
      </div>
      <div className="lp2-actions"><button type="submit" className="lp2-button">この条件で表示</button></div>
    </form>
  );
}

function ProcedureRows({ first, url, here }: { first: PlanningPage<ProcedureListItem>; url: string; here: string }) {
  const pages = usePages(first, url);
  return (
    <div className="lp2-stack" data-testid="procedures-list">
      {pages.items.length ? (
        <ul className="lp2-ap-rows">
          {pages.items.map(item => (
            <li key={item.id} className="lp2-ap-row" data-status={item.status} data-testid="procedure-row" data-procedure-id={item.id}>
              <p className="lp2-ap-row-title">
                <Link href={procedureHref(item.id, here)}>{item.title}</Link>
                {item.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
              </p>
              <p className="lp2-meta">
                <span className="lp2-badge">{procedureStateLabels[item.state]}</span>
                {" "}提出日: {submittedText(item)}・完了日: {completedText(item)}{item.reference ? `・受付番号など: ${item.reference}` : ""}・{domainText(item.domains)}
              </p>
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件の手続きはありません。</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="手続き" />
    </div>
  );
}
