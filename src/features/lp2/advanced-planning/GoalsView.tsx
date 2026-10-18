"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { LoadState, RefreshProblem } from "../detail";
import { Field, Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { domainLabels, domains, domainText, type Domain } from "../model";
import { GuardedLink as Link } from "../Shell";
import { GoalCreate } from "./GoalCreate";
import { goalTargetText } from "./goalDrafts";
import { focusCreateForm, PageFooter } from "./parts";
import { goalHref, goalKinds, goalKindShort, goalsHref, goalStateLabels, goalStates, goalStatusLabels, goalsUrl, listStatuses, readGoalFilter, type GoalDto, type GoalFilter, type GoalKind, type GoalState, type ListStatus, type PlanningPage } from "./planningApi";
import { usePages } from "./usePlanningPages";
import { dateText } from "./values";
import "./advanced.css";

/** /manage/goals: Goals by state, kind, Domain and use, page by page, and a quick create. */
export function GoalsView() {
  const { params } = useView();
  const { filter, notices } = readGoalFilter(key => params.get(key));
  const here = goalsHref(filter);
  const url = goalsUrl(filter);
  const list = useLoad<PlanningPage<GoalDto>>(url);
  const [createKey, setCreateKey] = useState(0);
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-title">
        <p className="lp2-eyebrow">計画</p>
        <h1 className="lp2-display">目標</h1>
        <p className="lp2-lede">達成・維持・保護したいことを残し、進捗・節目・関連するタスクを別々に記録します。タスクを完了しても、節目に到達しても、目標の状態は自動では変わりません。</p>
        <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" onClick={() => focusCreateForm("goal")}>目標を作る</button></div>
      </header>
      <Notices notices={notices} />
      <div className="lp2-layout">
        <div className="lp2-layout-main">
          <GoalFilters key={here} filter={filter} />
          <section className="lp2-card lp2-stack" aria-labelledby="goals-list-title">
            <h2 id="goals-list-title">目標の一覧</h2>
            <RefreshProblem problem={list.problem} noun="目標の一覧" onReload={list.reload} />
            <LoadState outcome={list.current} noun="目標の一覧" back={here} onReload={list.reload}>
              {first => <GoalRows key={list.dataKey ?? url} first={first} url={url} here={here} />}
            </LoadState>
          </section>
        </div>
        <div className="lp2-layout-aside">
          <GoalCreate key={createKey} returnTo={here} onCreated={list.reload} onAnother={() => setCreateKey(value => value + 1)} />
        </div>
      </div>
    </div>
  );
}

/** List conditions live in the URL, so reload and Back/Forward show the same list. Other URLs of this page keep the create form. */
function GoalFilters({ filter }: { filter: GoalFilter }) {
  const router = useRouter();
  const [draft, setDraft] = useState(filter);
  const apply = (event: FormEvent) => { event.preventDefault(); router.push(goalsHref(draft)); };
  return (
    <form className="lp2-card lp2-stack" onSubmit={apply} aria-label="一覧の条件">
      <div className="lp2-ap-filters">
        <Field id="goals-filter-state" label="状態">
          <select id="goals-filter-state" value={draft.state ?? ""} onChange={event => setDraft({ ...draft, state: (event.target.value || null) as GoalState | null })}>
            <option value="">すべて</option>
            {goalStates.map(state => <option key={state} value={state}>{goalStateLabels[state]}</option>)}
          </select>
        </Field>
        <Field id="goals-filter-kind" label="種類">
          <select id="goals-filter-kind" value={draft.kind ?? ""} onChange={event => setDraft({ ...draft, kind: (event.target.value || null) as GoalKind | null })}>
            <option value="">すべて</option>
            {goalKinds.map(kind => <option key={kind} value={kind}>{goalKindShort[kind]}</option>)}
          </select>
        </Field>
        <Field id="goals-filter-domain" label="領域">
          <select id="goals-filter-domain" value={draft.domain ?? ""} onChange={event => setDraft({ ...draft, domain: (event.target.value || null) as Domain | null })}>
            <option value="">すべて</option>
            {domains.map(domain => <option key={domain} value={domain}>{domainLabels[domain]}</option>)}
          </select>
        </Field>
        <Field id="goals-filter-status" label="使用">
          <select id="goals-filter-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as ListStatus })}>
            {listStatuses.map(status => <option key={status} value={status}>{goalStatusLabels[status]}</option>)}
          </select>
        </Field>
      </div>
      <div className="lp2-actions"><button type="submit" className="lp2-button">この条件で表示</button></div>
    </form>
  );
}

function GoalRows({ first, url, here }: { first: PlanningPage<GoalDto>; url: string; here: string }) {
  const pages = usePages(first, url);
  return (
    <div className="lp2-stack" data-testid="goals-list">
      {pages.items.length ? (
        <ul className="lp2-ap-rows">
          {pages.items.map(goal => (
            <li key={goal.id} className="lp2-ap-row" data-status={goal.status} data-testid="goal-row" data-goal-id={goal.id}>
              <p className="lp2-ap-row-title">
                <Link href={goalHref(goal.id, here)}>{goal.title}</Link>
                {goal.status !== "active" && <span className="lp2-badge lp2-badge-off">使用終了</span>}
              </p>
              <p className="lp2-meta">
                <span className="lp2-badge">{goalKindShort[goal.goal_kind]}</span><span className="lp2-badge">{goalStateLabels[goal.state]}</span>
                {" "}目標量: {goalTargetText(goal)}・目標日: {dateText(goal.target_on, "なし")}・{domainText(goal.domains)}
              </p>
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件の目標はありません。</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="目標" />
    </div>
  );
}
