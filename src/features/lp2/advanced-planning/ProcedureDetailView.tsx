"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BackLink, LoadState, Missing, RefreshProblem } from "../detail";
import { useLoad, useView } from "../hooks";
import { domainText, isUuid, todayIn } from "../model";
import { describeDeadline } from "./deadline";
import { useFocusReturn } from "./parts";
import { detailReturn, procedureStateLabels, proceduresPath, procedureUrl, stepListUrl, type PlanningPage, type ProcedureDetailDto, type ProcedureStepDto } from "./planningApi";
import { ProcedureCancelPanel, ProcedureCorrectPanel, ProcedureStatePanel } from "./ProcedurePanels";
import { completedText, submittedText } from "./procedureDrafts";
import { ProcedureSteps } from "./ProcedureSteps";
import "./advanced.css";

/** The one open action of a Procedure page; every write starts from what was shown when it opened. */
export type ProcedurePanel =
  | { kind: "correct" | "state" | "cancel" | "step-add" }
  | { kind: "step"; id: string; action: "correct" | "state" | "cancel" };
export interface ProcedurePage {
  view: ProcedureDetailDto; fresh: boolean; panel: ProcedurePanel | null; generation: number; today: string;
  open(panel: ProcedurePanel, opener: string): void; close(): void; finished(text: string): void; reload(): void;
}

/** /records/procedure/[id]: the external state and deadline of one Procedure and its own ordered steps. */
export function ProcedureDetailView({ id }: { id: string }) {
  const { params, state, now } = useView();
  const back = detailReturn(params.get("return"), proceduresPath, now);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<ProcedureDetailDto>(valid ? procedureUrl(id) : null);
  if (!valid) return <Missing noun="手続き" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label={back.startsWith(proceduresPath) ? "← 手続きの一覧に戻る" : "← 戻る"} />
      <RefreshProblem problem={problem} noun="手続き" onReload={reload} />
      <LoadState outcome={current} noun="手続き" back={back} onReload={reload}>
        {view => <ProcedureBody key={view.procedure.id} view={view} fresh={outcome?.kind === "ok"} reload={reload} today={todayIn(state.tz, now)} />}
      </LoadState>
    </div>
  );
}

function ProcedureBody({ view, fresh, reload, today }: { view: ProcedureDetailDto; fresh: boolean; reload(): void; today: string }) {
  const [panel, setPanel] = useState<ProcedurePanel | null>(null);
  const [message, setMessage] = useState("");
  const [generation, setGeneration] = useState(0);
  const opener = useRef("procedure-title");
  const focusBack = useFocusReturn("procedure-title");
  const open = useCallback((next: ProcedurePanel, from: string) => { opener.current = from; setMessage(""); setPanel(next); }, []);
  const close = useCallback(() => { setPanel(null); focusBack(opener.current); }, [focusBack]);
  const finished = useCallback((text: string) => { setPanel(null); setMessage(text); reload(); setGeneration(value => value + 1); focusBack(opener.current); }, [reload, focusBack]);
  const page: ProcedurePage = { view, fresh, panel, generation, today, open, close, finished, reload };
  const procedure = view.procedure, active = procedure.status === "active", busy = panel !== null || !fresh;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="procedure-title">
        <p className="lp2-kicker">手続き</p>
        <h1 id="procedure-title" tabIndex={-1} className="lp2-ap-heading">
          {procedure.title} {active ? <span className="lp2-badge lp2-badge-ok">有効</span> : <span className="lp2-badge lp2-badge-off">取消済み</span>}
        </h1>
        {message && <p role="status" className="lp2-notice lp2-success" data-testid="procedure-message">{message}</p>}
        <dl className="lp2-facts">
          <div><dt>外部での状態</dt><dd data-testid="procedure-state">{procedureStateLabels[procedure.state]}</dd></div>
          <div><dt>提出日</dt><dd data-testid="procedure-submitted">{submittedText(procedure)}</dd></div>
          <div><dt>完了日</dt><dd data-testid="procedure-completed">{completedText(procedure)}</dd></div>
          <div><dt>期限</dt><dd data-testid="procedure-deadline">{describeDeadline(procedure.deadline)}</dd></div>
          <div><dt>受付番号など</dt><dd data-testid="procedure-reference">{procedure.reference ?? "（なし）"}</dd></div>
          <div><dt>領域</dt><dd>{domainText(procedure.domains)}</dd></div>
          {procedure.note && <div><dt>メモ</dt><dd className="lp2-ap-note">{procedure.note}</dd></div>}
        </dl>
        <PendingSteps page={page} />
        {!active && (
          <p className="lp2-notice lp2-warn" data-testid="procedure-cancelled">
            この手続きは取消済みです。ステップと関連するタスク、これまでの履歴は残っています。既存のステップは訂正・取消でき、関連するタスクの変更もできます。新しいステップの追加や手続き自体の変更はできません。
          </p>
        )}
        {active && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button type="button" id="procedure-open-state" className="lp2-button lp2-primary" disabled={busy} onClick={() => open({ kind: "state" }, "procedure-open-state")}>状態を変える</button>
              <button type="button" id="procedure-open-correct" className="lp2-button" disabled={busy} onClick={() => open({ kind: "correct" }, "procedure-open-correct")}>訂正する</button>
              <button type="button" id="procedure-open-cancel" className="lp2-button lp2-quiet lp2-danger" disabled={busy} onClick={() => open({ kind: "cancel" }, "procedure-open-cancel")}>取消する</button>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>
      {panel?.kind === "correct" && <ProcedureCorrectPanel page={page} />}
      {panel?.kind === "state" && <ProcedureStatePanel page={page} />}
      {panel?.kind === "cancel" && <ProcedureCancelPanel page={page} />}
      <ProcedureSteps page={page} />
    </>
  );
}

/**
 * The external completion and the app's own steps are separate facts. A completed Procedure with
 * pending steps shows both; neither is changed to match the other. The count is the Query's total.
 */
function PendingSteps({ page }: { page: ProcedurePage }) {
  const procedure = page.view.procedure;
  const pending = useLoad<PlanningPage<ProcedureStepDto>>(stepListUrl(procedure.id, "active", "pending", 1));
  const { reload } = pending;
  useEffect(() => { if (page.generation) reload(); }, [page.generation, reload]);
  const count = pending.current?.kind === "ok" ? pending.current.data.total_count : null;
  if (count === null) return null;
  if (procedure.state === "completed" && count > 0) {
    return <p className="lp2-notice" data-testid="procedure-pending-steps">外部では完了と記録されていますが、アプリのステップは{count}件が未確認のままです。どちらも自動では変わりません。確認したステップは個別に記録してください。</p>;
  }
  return <p className="lp2-hint" data-testid="procedure-pending-steps">未確認のステップ: {count}件</p>;
}
