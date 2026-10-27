"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem, sameRefs } from "../detail";
import { DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView, type Phase } from "../hooks";
import { detailHref, domainText, formatDate, isLocalDate, isUuid, todayIn, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { DateField, RoutineForm } from "./forms";
import { focusPlanning, PlanningStatus, restorePlanningFocus, StateBadge } from "./parts";
import {
  estimateText, intendedText, planningReturn, planningSelf, routineActionPayload, routineCorrectPayload, routineDiffRows, routineDraftFrom, routineMaterializePayload, routineScheduleText,
  routinePausePayload, routineResumePayload, routineStateText, routineUrl, ruleText, taskHref, taskStateText, workspaceHref,
  type PlanningResult, type RoutineContent, type RoutineDetail, type TaskRow,
} from "./planning";
import "./planning.css";

type Step = "view" | "correct" | "confirm" | "pause" | "resume" | "retire" | "materialize";

/** /records/routine/[id]: one Routine, its open and last occurrence, the next candidate, and its lifecycle. */
export function RoutineDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const back = planningReturn(params.get("return"), now) ?? workspaceHref(state.tz, "routines");
  const valid = isUuid(id);
  // Read as of the shown page's today. Another reference date is a separate read in the materialize
  // step, so choosing it never unmounts what the person typed here.
  const today = todayIn(state.tz, now);
  const { outcome, current, problem, reload } = useLoad<RoutineDetail>(valid ? routineUrl(id, today) : null);
  if (!valid) return <Missing noun="繰返し" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="繰返し" onReload={reload} />
      <LoadState outcome={current} noun="繰返し" back={back} onReload={reload}>
        {detail => <RoutineBody key={detail.routine.id} detail={detail} fresh={outcome?.kind === "ok"} reload={reload} state={state} today={today} />}
      </LoadState>
    </div>
  );
}

function RoutineBody({ detail, fresh, reload, state, today }: { detail: RoutineDetail; fresh: boolean; reload(): void; state: ViewState; today: string }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const trigger = useRef<HTMLElement | null>(null);
  const previousStep = useRef<Step>("view");
  useEffect(() => {
    const previous = previousStep.current;
    previousStep.current = step;
    if (step === "view") { if (previous !== "view") restorePlanningFocus(trigger.current, "lp2-routine-title"); }
    else focusPlanning(previous === "confirm" && step === "correct" ? "routine-correct-title" : step === "confirm" || step === "correct" ? "routine-correct-heading" : `routine-${step}-title`);
  }, [step]);
  const [base, setBase] = useState<RoutineDetail | null>(null);
  const [proposed, setProposed] = useState<RoutineContent | null>(null);
  const [date, setDate] = useState("");
  const [dateError, setDateError] = useState("");
  const [message, setMessage] = useState<ReactNode>(null);
  const routine = detail.routine;
  const target = (base ?? detail).routine;
  const drifted = base !== null && !sameRefs(base.refs, detail.refs);
  const moved = drifted && !command.locked;
  const active = routine.status === "active";
  const self = planningSelf("routine", routine.id, state.tz);

  const open = (next: Step, initialDate = "") => { trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    command.reset(); setMessage(null); setBase(detail); setProposed(null); setDate(initialDate); setDateError(""); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setProposed(null); };
  const finished = (text: ReactNode) => () => { close(); setMessage(text); reload(); };
  const rebase = (latest: RoutineDetail = detail) => { if (command.locked) return; command.reset(); setBase(latest); };
  const refs = () => base?.refs ?? [];
  const status = <PlanningStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="繰返し" phase={command.phase} onRebase={() => rebase()} />;

  const confirmPause = () => {
    if (!base) return;
    if (!isLocalDate(date)) { setDateError("休止する日を入力してください。"); return; }
    void command.send("routine.pause", key => routinePausePayload(key, target.id, refs(), date), finished(`${formatDate(date)}から休止しました。作成済みのタスクはそのままです。`));
  };
  const confirmResume = () => {
    if (!base) return;
    const error = !isLocalDate(date) ? "再開する日を入力してください。" : target.paused_on && date < target.paused_on ? `再開日は休止した日（${formatDate(target.paused_on)}）以降にしてください。` : "";
    setDateError(error);
    if (error) return;
    void command.send("routine.resume", key => routineResumePayload(key, target.id, refs(), date), finished(`${formatDate(date)}から再開しました。次の回は「次の一件を用意」で作れます。`));
  };
  const confirmRetire = () => {
    if (base) void command.send("routine.retire", key => routineActionPayload(key, target.id, refs()), finished("使用終了にしました。作成済みのタスクと履歴はそのまま残っています。"));
  };
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    void command.send("routine.correct", key => routineCorrectPayload(key, proposed, target.id, refs(), (base ?? detail).schedule), finished("訂正しました。作成済みのタスクは変わっていません。予定は、これからのまだ使っていない回だけが新しい内容になります。"));
  };
  const materialize = (asOf: string) => {
    if (!base) return;
    void command.send("routine.materialize_next", key => routineMaterializePayload(key, target.id, refs(), asOf), result => {
      const made = result as PlanningResult;
      finished(made.task_id ? (
        <p>{made.occurrence_on ? `${formatDate(made.occurrence_on)}の回` : "次の回"}をタスクとして用意しました。<Link href={taskHref(made.task_id, state.tz, self)}>用意したタスクを開く</Link></p>
      ) : "次の回を用意しました。")();
    });
  };
  const targetSchedule = (base ?? detail).schedule;
  const rows = proposed ? routineDiffRows(target, proposed, targetSchedule) : [];

  return (
    <div className="lp2-layout">
      <div className="lp2-layout-main">
        <article className="lp2-card lp2-stack" aria-labelledby="lp2-routine-title">
          <p className="lp2-kicker">繰返し</p>
          <h1 id="lp2-routine-title" tabIndex={-1}>{routine.title} <StateBadge text={routineStateText(routine)} tone={!active ? "off" : routine.state === "paused" ? "warn" : "ok"} /></h1>
          {message && <div role="status" className="lp2-notice lp2-success">{message}</div>}
          <dl className="lp2-facts">
            <div><dt>繰返し</dt><dd data-testid="routine-rule">{ruleText(routine)}</dd></div>
            <div><dt>状態</dt><dd data-testid="routine-state">{routineStateText(routine)}</dd></div>
            <div><dt>開始日</dt><dd>{formatDate(routine.anchor_on)}</dd></div>
            {routine.resume_from !== routine.anchor_on && <div><dt>再開日</dt><dd data-testid="routine-resume">{formatDate(routine.resume_from)}</dd></div>}
            <div><dt>タイムゾーン</dt><dd>{routine.timezone}</dd></div>
            <div><dt>領域</dt><dd>{domainText(routine.domains)}</dd></div>
            {routine.note && <div><dt>メモ</dt><dd className="lp2-plan-note">{routine.note}</dd></div>}
            {routine.rule_kind === "weekly" && <div><dt>予定</dt><dd data-testid="routine-schedule">{routineScheduleText(detail.schedule)}</dd></div>}
          </dl>
          {detail.schedule && <section className="lp2-stack lp2-stack-tight" aria-labelledby="routine-occurrences">
            <h2 id="routine-occurrences">これからの回</h2>
            {detail.occurrences.length ? <ul className="lp2-list" data-testid="routine-occurrences">{detail.occurrences.map(o => (
              <li key={o.ref.id}><Link href={detailHref("schedule", o.ref.id, state, self)}>{formatDate(o.occurrence_on)} {o.start && o.end ? `${o.start.slice(11, 16)}〜${o.end.slice(11, 16)}` : "（日付だけに直した回）"}</Link></li>
            ))}</ul> : <p className="lp2-muted">これからの回の予定はありません{routine.state !== "running" ? "（休止中）" : ""}。</p>}
          </section>}
          {!active && <p className="lp2-notice" data-testid="routine-retired">この繰返しは使用終了しています。次の回は用意しません。作成済みのタスクと履歴はそのまま見られます。</p>}
          {active && step === "view" && (
            <div className="lp2-stack lp2-stack-tight">
              <div className="lp2-actions">
                {routine.state === "running"
                  ? <button type="button" className="lp2-button" onClick={() => open("pause", today)} disabled={!fresh}>休止する</button>
                  : <button type="button" className="lp2-button lp2-primary" onClick={() => open("resume")} disabled={!fresh}>再開する</button>}
                <button type="button" className="lp2-button" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
              </div>
              <div className="lp2-plan-danger">
                <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("retire")} disabled={!fresh}>使用終了にする</button>
                <span className="lp2-hint">作成済みのタスクは取り消しません（確認画面があります）。</span>
              </div>
              {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
            </div>
          )}
        </article>

        {step === "materialize" && base && (
          <MaterializeCard base={base} view={detail} phase={command.phase} locked={command.locked} today={today} status={status} onRebase={rebase} onSend={materialize} onClose={close} />
        )}

        {step === "pause" && (
          <section className="lp2-card lp2-stack" aria-labelledby="routine-pause-title">
            <h2 id="routine-pause-title" tabIndex={-1}>休止する</h2>
            {movedOn}
            <DateField id="pause-date" label="休止する日" value={date} onChange={setDate} required error={dateError} disabled={command.locked} />
            <p className="lp2-hint">休止中は次の回を用意しません。作成済みのタスクや活動は取り消しません。休止中の日を実施・見送りとはみなしません。</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={confirmPause} disabled={command.locked || moved}>この日から休止する</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </section>
        )}

        {step === "resume" && (
          <section className="lp2-card lp2-stack" aria-labelledby="routine-resume-title">
            <h2 id="routine-resume-title" tabIndex={-1}>再開する</h2>
            {movedOn}
            <DateField id="resume-date" label="再開する日" value={date} onChange={setDate} required error={dateError} disabled={command.locked} min={target.paused_on ?? undefined}
              hint={target.paused_on ? `休止した日（${formatDate(target.paused_on)}）以降を選んでください。` : undefined} />
            <p className="lp2-hint">再開日以降の候補から、次の回を一件ずつ用意できます。休止中の分をまとめて作ることはありません。</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={confirmResume} disabled={command.locked || moved}>この日から再開する</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </section>
        )}

        {step === "retire" && (
          <section className="lp2-card lp2-stack" aria-labelledby="routine-retire-title">
            <h2 id="routine-retire-title" tabIndex={-1}>この繰返しを使用終了にしますか？</h2>
            {movedOn}
            <DiffTable caption="使用終了の前と後" rows={[
              { label: "名前", before: target.title, after: target.title, changed: false },
              { label: "記録", before: "使用中", after: "使用終了", changed: true },
              { label: "作成済みのタスク", before: "そのまま", after: "そのまま（取り消しません）", changed: false },
            ]} />
            <p>使用終了すると次の回は用意しません。繰返しとその履歴は残り、あとから見られます。{(base ?? detail).pending_task ? "未完了の回もそのまま残ります。必要ならその回を見送り・取消してください。" : ""}</p>
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-danger" onClick={confirmRetire} disabled={command.locked || moved}>使用終了にする</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </section>
        )}

        {(step === "correct" || step === "confirm") && base && (
          <section className="lp2-card lp2-stack" aria-labelledby="routine-correct-heading">
            <h2 id="routine-correct-heading" tabIndex={-1}>この繰返しを訂正</h2>
            <p className="lp2-muted">同じ繰返しを書き換えます。作成済みのタスクの内容は変わらず、次に用意する回から新しい内容を使います。</p>
            {movedOn}
            <div hidden={step === "confirm"}>
              <RoutineForm id="routine-correct" initial={routineDraftFrom(target, targetSchedule)} submitLabel="変更内容を確認" locked={command.locked}
                onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
            </div>
            {step === "confirm" && proposed && (
              <div className="lp2-stack">
                <DiffTable rows={rows} caption="訂正前と訂正後" />
                {rows.some(row => row.changed) ? (
                  <>
                    {status}
                    <div className="lp2-actions">
                      <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved}>この内容で訂正</button>
                      <button type="button" className="lp2-button" onClick={() => setStep("correct")} disabled={command.locked}>入力に戻る</button>
                    </div>
                  </>
                ) : (
                  <>
                    <p role="status">変更がありません。</p>
                    <div className="lp2-actions"><button type="button" className="lp2-button" onClick={() => setStep("correct")}>入力に戻る</button></div>
                  </>
                )}
              </div>
            )}
          </section>
        )}
      </div>

      <aside className="lp2-layout-aside" aria-label="この繰返しの回">
        <section className="lp2-panel" aria-labelledby="routine-next-title" data-testid="routine-next">
          <h2 id="routine-next-title">次の回</h2>
          <NextState detail={detail} tz={state.tz} self={self} />
          {active && step === "view" && routine.state === "running" && !detail.pending_task && (
            <div><button type="button" className="lp2-button lp2-primary" onClick={() => open("materialize", today)} disabled={!fresh}>次の一件を用意…</button></div>
          )}
        </section>
        <section className="lp2-panel lp2-panel-quiet" aria-labelledby="routine-last-title">
          <h2 id="routine-last-title">前回の完了</h2>
          {detail.last_completion ? (
            <p data-testid="routine-last"><Link href={taskHref(detail.last_completion.id, state.tz, self)}>{detail.last_completion.title}</Link>（{taskStateText(detail.last_completion)}）</p>
          ) : <p className="lp2-muted" data-testid="routine-last">まだ完了した回はありません。見送った回は完了に数えません。</p>}
        </section>
      </aside>
    </div>
  );
}

function OccurrenceLine({ task, tz, self }: { task: TaskRow; tz: string; self: string }) {
  return (
    <p><Link href={taskHref(task.id, tz, self)} className="lp2-plan-item-title">{task.title}</Link>
      <span className="lp2-meta">（{task.occurrence_on ? `${formatDate(task.occurrence_on)}の回・` : ""}予定日 {intendedText(task.intended_on)}・{estimateText(task.estimated_minutes)}）</span></p>
  );
}

/** What comes next: the open occurrence, the reason nothing comes, or a candidate date that is not a Task yet. */
function NextState({ detail, tz, self }: { detail: RoutineDetail; tz: string; self: string }) {
  const { routine, pending_task: pending } = detail;
  return (
    <div className="lp2-stack lp2-stack-tight" data-testid="routine-next-state">
      {pending && (
        <>
          <p>未完了の回があります。</p>
          <OccurrenceLine task={pending} tz={tz} self={self} />
          <p className="lp2-hint">この回を完了・見送り・取消するか、そのまま残せます。未完了の回がある間は、次の回を作りません。</p>
        </>
      )}
      {routine.status !== "active" ? <p className="lp2-muted">使用終了しているため、次の回は用意しません。</p>
        : routine.state === "paused" ? <p className="lp2-muted">休止中のため、次の回は用意しません。再開すると、再開日以降の候補から用意できます。</p>
        : !pending && (detail.next_candidate
          ? <p data-testid="routine-candidate">{formatDate(detail.as_of)}時点の次の候補は<strong>{formatDate(detail.next_candidate)}</strong>です。候補なので、まだタスクにはなっていません。</p>
          : <p className="lp2-muted">次の候補はありません。</p>)}
    </div>
  );
}

/**
 * Creates at most one occurrence, as of a date the person chooses. The candidate for that date is
 * read first (a read never creates anything), and the Command expects the Routine as read when the
 * step was opened: a newer read, here or of the page, is shown as a change to compare first.
 */
function MaterializeCard({ base, view, phase, locked, today, status, onRebase, onSend, onClose }: {
  base: RoutineDetail; view: RoutineDetail; phase: Phase; locked: boolean; today: string; status: ReactNode; onRebase(latest: RoutineDetail): void; onSend(asOf: string): void; onClose(): void;
}) {
  const [asOf, setAsOf] = useState(today);
  const valid = isLocalDate(asOf);
  const { current, outcome, reload } = useLoad<RoutineDetail>(valid ? routineUrl(base.routine.id, asOf) : null);
  const viewRevision = view.routine.revision;
  useEffect(() => { reload(); }, [viewRevision, reload]);
  const projection = current?.kind === "ok" ? current.data : null;
  const latest = projection && projection.routine.revision > viewRevision ? projection : view;
  const drifted = !sameRefs(base.refs, latest.refs);
  const moved = drifted && !locked;
  const candidate = projection?.next_candidate ?? null;
  const blocked = projection?.pending_task ? "未完了の回があるため、次の回は作りません。" : projection && projection.routine.state !== "running" ? "休止中のため、次の回は作りません。"
    : projection && projection.routine.status !== "active" ? "使用終了しているため、次の回は作りません。" : null;
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="routine-materialize-title">
      <h2 id="routine-materialize-title" tabIndex={-1}>次の一件を用意</h2>
      {drifted && <MovedOn noun="繰返し" phase={phase} onRebase={() => { onRebase(latest); reload(); }} />}
      <DateField id="materialize-as-of" label="基準日" value={asOf} onChange={setAsOf} required disabled={locked} error={valid ? undefined : "基準日を入力してください。"}
        hint="この日以降で最初の候補を、一件だけタスクにします。過去の分をまとめて作ることはありません。" />
      <div role="status" className="lp2-plan-projection" data-testid="materialize-candidate">
        {!valid ? null : current === null ? <p className="lp2-muted">候補を確かめています…</p>
          : current.kind !== "ok" ? <p className="lp2-notice lp2-warn">{current.kind === "rejected" ? current.message : "候補を読み込めませんでした。少し待ってから基準日を選び直してください。"}</p>
          : blocked ? <p>{blocked}</p>
          : candidate ? <p>{formatDate(asOf)}時点の候補: <strong>{formatDate(candidate)}</strong></p>
          : <p>この基準日では候補がありません。</p>}
      </div>
      {status}
      <div className="lp2-actions">
        <button type="button" className="lp2-button lp2-primary" onClick={() => onSend(asOf)} disabled={locked || moved || !candidate || !!blocked || outcome?.kind !== "ok" || projection?.routine.revision !== latest.routine.revision}>
          {candidate ? `${formatDate(candidate)}の回を用意する` : "次の回を用意する"}
        </button>
        <button type="button" className="lp2-button" onClick={onClose} disabled={locked}>やめる</button>
      </div>
    </section>
  );
}
