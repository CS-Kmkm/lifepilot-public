"use client";

import { useCallback, useRef, useState } from "react";
import { BackLink, LoadState, Missing, RefreshProblem } from "../detail";
import { useLoad, useView } from "../hooks";
import { domainText, isUuid, todayIn } from "../model";
import { achievedText, goalTargetText } from "./goalDrafts";
import { GoalCorrectPanel, GoalRetirePanel, GoalStatePanel } from "./GoalPanels";
import { GoalMilestones } from "./GoalMilestones";
import { GoalProgress } from "./GoalProgress";
import { GoalTasks } from "./GoalTasks";
import { useFocusReturn } from "./parts";
import { amountText, detailReturn, formatAmount, goalKindLabels, goalsPath, goalStateLabels, goalUrl, type GoalDetailDto } from "./planningApi";
import { dateText } from "./values";
import "./advanced.css";

/** The one open action of a Goal page; every write starts from what was shown when it opened. */
export type GoalPanel =
  | { kind: "correct" | "state" | "retire" | "tasks" | "progress-add" | "milestone-add" }
  | { kind: "progress"; id: string; action: "correct" | "cancel" }
  | { kind: "milestone"; id: string; action: "correct" | "state" | "cancel" };
/** What a section needs from the page: the open panel, opening and closing it, and finishing a write. */
export interface GoalPage {
  view: GoalDetailDto; fresh: boolean; panel: GoalPanel | null; generation: number; today: string;
  open(panel: GoalPanel, opener: string): void; close(): void; finished(text: string): void; reload(): void;
}

/** /records/goal/[id]: one Goal, its comparison, and independent progress, milestones and Tasks. */
export function GoalDetailView({ id }: { id: string }) {
  const { params, state, now } = useView();
  const back = detailReturn(params.get("return"), goalsPath, now);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<GoalDetailDto>(valid ? goalUrl(id) : null);
  if (!valid) return <Missing noun="目標" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label={back.startsWith(goalsPath) ? "← 目標の一覧に戻る" : "← 戻る"} />
      <RefreshProblem problem={problem} noun="目標" onReload={reload} />
      <LoadState outcome={current} noun="目標" back={back} onReload={reload}>
        {view => <GoalBody key={view.goal.id} view={view} fresh={outcome?.kind === "ok"} reload={reload} today={todayIn(state.tz, now)} />}
      </LoadState>
    </div>
  );
}

function GoalBody({ view, fresh, reload, today }: { view: GoalDetailDto; fresh: boolean; reload(): void; today: string }) {
  const [panel, setPanel] = useState<GoalPanel | null>(null);
  const [message, setMessage] = useState("");
  const [generation, setGeneration] = useState(0);
  const opener = useRef("goal-title");
  const focusBack = useFocusReturn("goal-title");
  const open = useCallback((next: GoalPanel, from: string) => { opener.current = from; setMessage(""); setPanel(next); }, []);
  const close = useCallback(() => { setPanel(null); focusBack(opener.current); }, [focusBack]);
  const finished = useCallback((text: string) => { setPanel(null); setMessage(text); reload(); setGeneration(value => value + 1); focusBack(opener.current); }, [reload, focusBack]);
  const page: GoalPage = { view, fresh, panel, generation, today, open, close, finished, reload };
  const goal = view.goal, active = goal.status === "active", busy = panel !== null || !fresh;
  const goalPanel = panel && (panel.kind === "correct" || panel.kind === "state" || panel.kind === "retire") ? panel.kind : null;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="goal-title">
        <p className="lp2-kicker">目標</p>
        <h1 id="goal-title" tabIndex={-1} className="lp2-ap-heading">
          {goal.title} {active ? <span className="lp2-badge lp2-badge-ok">使用中</span> : <span className="lp2-badge lp2-badge-off">使用終了</span>}
        </h1>
        {message && <p role="status" className="lp2-notice lp2-success" data-testid="goal-message">{message}</p>}
        <dl className="lp2-facts">
          <div><dt>種類</dt><dd data-testid="goal-kind">{goalKindLabels[goal.goal_kind]}</dd></div>
          <div><dt>状態</dt><dd data-testid="goal-state">{goalStateLabels[goal.state]}</dd></div>
          {goal.state === "achieved" && <div><dt>達成日</dt><dd data-testid="goal-achieved">{achievedText(goal)}</dd></div>}
          <div><dt>目標量</dt><dd data-testid="goal-target">{goalTargetText(goal)}</dd></div>
          <div><dt>目標日</dt><dd data-testid="goal-target-on">{dateText(goal.target_on, "目標日なし")}</dd></div>
          <div><dt>領域</dt><dd>{domainText(goal.domains)}</dd></div>
          {goal.note && <div><dt>メモ</dt><dd className="lp2-ap-note">{goal.note}</dd></div>}
        </dl>
        <Comparison view={view} />
        {!active && (
          <p className="lp2-notice lp2-warn" data-testid="goal-retired">
            この目標は使用終了しています。これまでの進捗・節目・タスクの関連は履歴として残っています。既存の進捗・節目は訂正・取消できますが、新しい追加やタスクの付け替えはできません。
          </p>
        )}
        <p className="lp2-hint">タスクの完了、節目の到達、進捗が目標量を超えることでは、目標の状態は変わりません。状態は「状態を変える」で記録します。</p>
        {active && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button type="button" id="goal-open-correct" className="lp2-button lp2-primary" disabled={busy} onClick={() => open({ kind: "correct" }, "goal-open-correct")}>訂正する</button>
              <button type="button" id="goal-open-state" className="lp2-button" disabled={busy} onClick={() => open({ kind: "state" }, "goal-open-state")}>状態を変える</button>
              <button type="button" id="goal-open-retire" className="lp2-button lp2-quiet lp2-danger" disabled={busy} onClick={() => open({ kind: "retire" }, "goal-open-retire")}>使用終了にする</button>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>
      {goalPanel === "correct" && <GoalCorrectPanel page={page} />}
      {goalPanel === "state" && <GoalStatePanel page={page} />}
      {goalPanel === "retire" && <GoalRetirePanel page={page} />}
      <GoalProgress page={page} />
      <GoalMilestones page={page} />
      <GoalTasks page={page} />
    </>
  );
}

/**
 * The latest comparable progress: active, confirmed, in the Goal's current unit, latest by date. The
 * share exists only for achievement Goals with a positive target, is computed by the Query, may
 * exceed 100%, and never makes the Goal achieved.
 */
function Comparison({ view }: { view: GoalDetailDto }) {
  const { goal, comparison } = view, latest = comparison.latest;
  const achievement = goal.goal_kind === "achievement";
  const reason = goal.measure_unit === null ? "単位が未設定のため、割合は出しません。" : comparison.target_quantity === null ? "目標量が未設定のため、割合は出しません。"
    : latest === null ? "比べられる進捗がまだないため、割合は出しません（0%ではありません）。" : "";
  const percentage = comparison.percentage;
  return (
    <section className="lp2-stack lp2-stack-tight" aria-labelledby="goal-compare-title">
      <h2 id="goal-compare-title" className="lp2-subhead">進捗の比較</h2>
      <dl className="lp2-ap-compare">
        <div>
          <dt>最新の進捗</dt>
          {latest ? <dd data-testid="goal-latest">{amountText(latest.value, latest.unit)}<span className="lp2-hint">（{dateText(latest.recorded_on, "")}）</span></dd>
            : <dd className="lp2-ap-open" data-testid="goal-latest">{goal.measure_unit === null ? "単位が未設定のため比べていません" : `「${goal.measure_unit}」の確認済みの進捗はまだありません`}</dd>}
        </div>
        <div>
          <dt>目標量に対する割合</dt>
          {!achievement ? <dd className="lp2-ap-open" data-testid="goal-percentage">維持・保護の目標には割合を出しません</dd>
            : percentage !== null ? <dd data-testid="goal-percentage">{formatAmount(percentage)}%</dd>
              : <dd className="lp2-ap-open" data-testid="goal-percentage">{reason}</dd>}
        </div>
      </dl>
      {achievement && percentage !== null && percentage >= 100 && goal.state !== "achieved" && (
        <p className="lp2-notice" data-testid="goal-over-target">進捗は目標量に届いていますが、目標は自動では達成になりません。達成したときは「状態を変える」で記録してください。</p>
      )}
      <p className="lp2-hint">比較には、目標の単位と同じ単位で本人が確認した有効な進捗のうち、観測日が最新のものを使います。単位の違う過去の進捗は、その単位のまま履歴に残ります。</p>
    </section>
  );
}
