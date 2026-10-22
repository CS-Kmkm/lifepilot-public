"use client";

import { useEffect, useState } from "react";
import { RefreshProblem } from "../detail";
import { Field } from "../fields";
import { useLoad } from "../hooks";
import { GuardedLink as Link } from "../Shell";
import { InlineLoad, PageFooter } from "./parts";
import { childStatusLabels, listStatuses, stepListUrl, stepStateLabels, stepStates, taskHref, taskStateLabel, type ListStatus, type PlanningPage, type ProcedureStepDto, type StepState } from "./planningApi";
import type { ProcedurePage } from "./ProcedureDetailView";
import { doneText } from "./procedureDrafts";
import { StepAdd, StepEdit, stepIndependence } from "./StepPanels";
import { usePages } from "./usePlanningPages";

/** The Procedure's own steps in display order (equal positions in the Query's stable order), page by page. */
export function ProcedureSteps({ page }: { page: ProcedurePage }) {
  const procedure = page.view.procedure;
  const [status, setStatus] = useState<ListStatus>("active");
  const [state, setState] = useState<StepState | null>(null);
  const url = stepListUrl(procedure.id, status, state);
  const list = useLoad<PlanningPage<ProcedureStepDto>>(url);
  const { reload } = list;
  useEffect(() => { if (page.generation) reload(); }, [page.generation, reload]);
  const panel = page.panel, busy = panel !== null || !page.fresh;
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="procedure-steps-title" data-testid="procedure-steps">
      <div className="lp2-ap-section-head">
        <h2 id="procedure-steps-title">ステップ</h2>
        {procedure.status === "active" && <button type="button" id="step-open-add" className="lp2-button" disabled={busy} onClick={() => page.open({ kind: "step-add" }, "step-open-add")}>ステップを追加</button>}
      </div>
      <p className="lp2-hint">{stepIndependence}</p>
      {panel?.kind === "step-add" && <StepAdd page={page} />}
      {panel?.kind === "step" && <StepEdit key={`${panel.id}-${panel.action}`} page={page} id={panel.id} action={panel.action} />}
      <div className="lp2-ap-filters" role="group" aria-label="ステップの表示条件">
        <Field id="steps-status" label="表示">
          <select id="steps-status" value={status} onChange={event => setStatus(event.target.value as ListStatus)}>
            {listStatuses.map(value => <option key={value} value={value}>{childStatusLabels[value]}</option>)}
          </select>
        </Field>
        <Field id="steps-state" label="確認">
          <select id="steps-state" value={state ?? ""} onChange={event => setState((event.target.value || null) as StepState | null)}>
            <option value="">すべて</option>
            {stepStates.map(value => <option key={value} value={value}>{stepStateLabels[value]}</option>)}
          </select>
        </Field>
      </div>
      <RefreshProblem problem={list.problem} noun="ステップ" onReload={reload} />
      <InlineLoad outcome={list.current} noun="ステップ" onReload={reload}>
        {first => <StepRows key={list.dataKey ?? url} first={first} url={url} page={page} />}
      </InlineLoad>
    </section>
  );
}

function StepRows({ first, url, page }: { first: PlanningPage<ProcedureStepDto>; url: string; page: ProcedurePage }) {
  // Pages are not one snapshot: a step reordered between reads may arrive again, kept once at its newest read.
  const pages = usePages(first, url);
  const busy = page.panel !== null || !page.fresh;
  const open = (id: string, action: "correct" | "state" | "cancel") => page.open({ kind: "step", id, action }, `step-${action}-${id}`);
  return (
    <div className="lp2-stack lp2-stack-tight">
      {pages.items.length ? (
        <ol className="lp2-ap-rows">
          {pages.items.map(item => (
            <li key={item.id} className="lp2-ap-row" data-status={item.status} data-testid="step-row" data-step-id={item.id}>
              <p className="lp2-ap-row-title"><span className="lp2-ap-position" data-testid="step-position"><span className="lp2-visually-hidden">表示順 </span>{item.position}</span> {item.title}</p>
              <p className="lp2-meta">
                {item.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
                <span className={item.state === "done" ? "lp2-badge lp2-badge-ok" : "lp2-badge"} data-testid="step-state">{doneText(item)}</span>
                {item.task && (
                  <span data-testid="step-task">
                    {" "}タスク: <Link href={taskHref(item.task.id)}>{item.task.title}</Link>（{taskStateLabel(item.task.state)}{item.task.status === "active" ? "" : "・取消済み"}）
                  </span>
                )}
                {item.note && <span className="lp2-ap-note"> ・{item.note}</span>}
              </p>
              {item.status === "active" && (
                <div className="lp2-actions">
                  <button type="button" id={`step-state-${item.id}`} className="lp2-button lp2-quiet" disabled={busy} onClick={() => open(item.id, "state")}>{item.state === "pending" ? "確認を記録" : "確認を変更"}<span className="lp2-visually-hidden">: {item.title}</span></button>
                  <button type="button" id={`step-correct-${item.id}`} className="lp2-button lp2-quiet" disabled={busy} onClick={() => open(item.id, "correct")}>訂正<span className="lp2-visually-hidden">: {item.title}</span></button>
                  <button type="button" id={`step-cancel-${item.id}`} className="lp2-button lp2-quiet lp2-danger" disabled={busy} onClick={() => open(item.id, "cancel")}>取消<span className="lp2-visually-hidden">: {item.title}</span></button>
                </div>
              )}
            </li>
          ))}
        </ol>
      ) : <p className="lp2-empty">この条件のステップはありません。</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="ステップ" />
    </div>
  );
}
