"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, sameRefs, StatusBadge, UnconfirmedBadge } from "../detail";
import { describeTime, type DiffRow } from "../drafts";
import { DiffTable, Notices } from "../fields";
import { CorrectionEvidence } from "../CorrectionEvidence";
import { useCommand, useLoad, useView } from "../hooks";
import { certaintyLabel, inclusionText, isUuid, todayIn } from "../model";
import { RerecordPanel } from "../AgainPanel";
import { againFromLearning, againFromWork } from "../rerecord";
import { restorePlanningFocus, StateBadge } from "../planning/parts";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { ActivityChangeFields, focusInvalid, LearningFieldsEditor, RefreshFields, WorkFieldsEditor } from "./forms";
import { focusLater, FreshPicksNotice, freshBlocked, MovedOnWith, SessionStatus, useFreshPicks } from "./parts";
import {
  activityHref, activityTitle, adoptPicks, buildActivityChange, buildLearningFields, buildWorkFields, contextHref, familyNames, goalHref, learningChangeRows, learningCorrectPayload, learningDiffRows,
  learningDraftFrom, materialHref, noteText, orderedDomainText, ownReturn, percentText, progressBasis, rebaseDraft, resetProgressForBasis, recordOf, relatedText, selfHref, sessionCancelPayload, sessionUrl, snapshotText, taskHref,
  totalText, workChangeRows, workCorrectPayload, workDiffRows, workDraftFrom, workspaceHref, amountText, sessionDisplayTitle,
  type ActivityChange, type ActivityDraft, type AnyView, type Family, type LearningContent, type LearningDraft, type LearningView, type Picked, type SessionErrors, type WorkContent, type WorkDraft, type WorkView,
} from "./sessions";
import "../planning/planning.css";
import "./work-learning.css";

/** /records/work/[id] and /records/learning/[id]: one session, its canonical Activity, correction and cancellation. */
export function SessionDetailView({ family, id }: { family: Family; id: string }) {
  const { state, notices, params, now } = useView();
  const back = ownReturn(params.get("return"), now) ?? workspaceHref(family, state.tz);
  const valid = isUuid(id);
  const { outcome, current, problem, reload, dataKey } = useLoad<AnyView>(valid ? sessionUrl(family, id) : null);
  const noun = `${familyNames[family]}の記録`;
  if (!valid) return <Missing noun={noun} back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun={noun} onReload={reload} />
      <LoadState outcome={current} noun={noun} back={back} onReload={reload}>
        {/* Keyed by the record only: a refetch or a new login never remounts the open action or its Command. */}
        {view => <SessionBody key={recordOf(view).id} family={family} view={view} fresh={outcome?.kind === "ok"} refreshKey={dataKey ?? ""} reload={reload} tz={state.tz}
          again={close => <RerecordPanel source={family === "work" ? againFromWork(view as WorkView) : againFromLearning(view as LearningView)} today={todayIn(state.tz, now)} state={state}
            here={selfHref(`/records/${family}/${recordOf(view).id}`, state.tz)} idPrefix={`${family}-again`} onSaved={close} />} />}
      </LoadState>
    </div>
  );
}

type Built<C> = { ok: true; content: C; change: ActivityChange; refresh: boolean } | { ok: false; errors: SessionErrors };
interface Spec<V extends AnyView, D, C> {
  draftFrom(view: V, tz: string): D;
  build(draft: D, base: V): Built<C>;
  payload(key: string, id: string, refs: RecordRef[], built: Built<C> & { ok: true }): object;
  diff(base: V, draft: D, built: Built<C> & { ok: true }): DiffRow[];
  changes(before: V, after: V): DiffRow[];
  /** Targets the person newly chose: outside the base read, so they are checked on their own. */
  chosen(draft: D, base: V): Picked[];
  normalize?(previous: D, next: D, previousBase: V, nextBase: V, rebase?: { before: D; after: D }): D;
  editor(props: { draft: D; base: V; onChange(next: D): void; errors: SessionErrors; disabled: boolean }): ReactNode;
}
const shared = (other: string) => `活動を訂正すると、この活動を参照するすべての記録（同じ活動に付けた${other}の記録を含む）の表示が変わります。ほかの有効な記録に必要な領域は外せません。`;
const newOnly = (base: RecordRef[], picks: (Picked | null)[]) => picks.filter((pick): pick is Picked => pick !== null && !base.some(ref => ref.id === pick.ref.id));
const workSpec: Spec<WorkView, WorkDraft, WorkContent> = {
  draftFrom: workDraftFrom,
  build(draft) {
    const fields = buildWorkFields(draft), change = buildActivityChange(draft.activity, "work");
    if (!fields.ok || !change.ok) return { ok: false, errors: { ...(fields.ok ? {} : fields.errors), ...(change.ok ? {} : change.errors) } };
    return { ok: true, content: fields.value, change: change.value, refresh: false };
  },
  payload: (key, id, refs, built) => workCorrectPayload(key, id, refs, built.content, built.change),
  diff: (base, draft, built) => workDiffRows(base, draft, built.content, built.change),
  changes: workChangeRows,
  chosen: (draft, base) => newOnly(base.refs, [draft.project, draft.task]),
  editor: ({ draft, onChange, errors, disabled }) => (
    <div className="lp2-stack">
      <WorkFieldsEditor id="correct" fields={draft} onChange={fields => onChange({ ...draft, ...fields })} errors={errors} disabled={disabled} />
      <ActivityChangeFields id="correct-activity" family="work" draft={draft.activity} onChange={activity => onChange({ ...draft, activity })} errors={errors} disabled={disabled} shared={shared("学習")} />
    </div>
  ),
};
const materialChanged = (draft: LearningDraft, base: LearningView) => draft.material !== null && draft.material.ref.id !== base.learning.material_id;
/** The snapshot a correction keeps: only when the same material stays and the person chose to keep it. */
const keptSnapshot = (draft: LearningDraft, base: LearningView) => draft.material !== null && !materialChanged(draft, base) && draft.refresh !== "refresh" ? base.progress : null;
const learningSpec: Spec<LearningView, LearningDraft, LearningContent> = {
  draftFrom: learningDraftFrom,
  normalize: (previous, next, previousBase, nextBase, rebase) => resetProgressForBasis(previous, next, keptSnapshot(previous, previousBase), keptSnapshot(next, nextBase), rebase && { ...rebase, snapshot: keptSnapshot(rebase.after, nextBase) }),
  build(draft, base) {
    const errors: SessionErrors = {};
    if (draft.material !== null && draft.refresh === "") errors.refresh = "教材の単位・総量を記録時点のまま残すか、今の内容で記録し直すかを選んでください。";
    if (materialChanged(draft, base) && draft.refresh !== "refresh") errors.refresh = "別の教材に変えるときは「今の教材の内容で記録し直す」を選んでください。";
    const fields = buildLearningFields(draft, keptSnapshot(draft, base)), change = buildActivityChange(draft.activity, "learning");
    if (!fields.ok || !change.ok || Object.keys(errors).length) return { ok: false, errors: { ...errors, ...(fields.ok ? {} : fields.errors), ...(change.ok ? {} : change.errors) } };
    return { ok: true, content: fields.value, change: change.value, refresh: draft.material !== null && draft.refresh === "refresh" };
  },
  payload: (key, id, refs, built) => learningCorrectPayload(key, id, refs, built.content, built.refresh, built.change),
  diff: (base, draft, built) => learningDiffRows(base, draft, built.content, built.refresh, built.change),
  changes: learningChangeRows,
  chosen: (draft, base) => newOnly(base.refs, [draft.material, draft.context, draft.task, draft.goal]),
  editor: ({ draft, base, onChange, errors, disabled }) => {
    const kept = keptSnapshot(draft, base);
    return (
      <div className="lp2-stack">
        <LearningFieldsEditor id="correct" fields={draft} onChange={fields => onChange({ ...draft, ...fields, ...(fields.material?.ref.id !== draft.material?.ref.id ? { refresh: "" as const } : {}) })} errors={errors} disabled={disabled}
          basis={progressBasis(draft, kept)}
          keptNote={draft.material !== null && <RefreshFields id="correct-refresh" value={draft.refresh} onChange={refresh => onChange({ ...draft, refresh })} materialChanged={materialChanged(draft, base)} kept={base.progress} error={errors.refresh} disabled={disabled} />} />
        <ActivityChangeFields id="correct-activity" family="learning" draft={draft.activity} onChange={activity => onChange({ ...draft, activity })} errors={errors} disabled={disabled} shared={shared("仕事")} />
      </div>
    );
  },
};

type Again = (close: () => void) => ReactNode;
function SessionBody({ family, view, fresh, refreshKey, reload, tz, again }: { family: Family; view: AnyView; fresh: boolean; refreshKey: string; reload(): void; tz: string; again: Again }) {
  return family === "work"
    ? <Body family="work" view={view as WorkView} spec={workSpec} fresh={fresh} refreshKey={refreshKey} reload={reload} tz={tz} again={again} />
    : <Body family="learning" view={view as LearningView} spec={learningSpec} fresh={fresh} refreshKey={refreshKey} reload={reload} tz={tz} again={again} />;
}

type Step = "view" | "correct" | "confirm" | "cancel" | "again";
interface Edit<V, D> { base: V; baseline: D; draft: D }

function Body<V extends AnyView, D extends { activity: ActivityDraft }, C>({ family, view, spec, fresh, refreshKey, reload, tz, again }: { family: Family; view: V; spec: Spec<V, D, C>; fresh: boolean; refreshKey: string; reload(): void; tz: string; again: Again }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const trigger = useRef<HTMLElement | null>(null);
  const previous = useRef<Step>("view");
  useEffect(() => {
    const before = previous.current;
    previous.current = step;
    if (step === "view") { if (before !== "view") restorePlanningFocus(trigger.current, "session-title"); return; }
    focusLater(step === "confirm" ? "session-confirm-title" : `session-${step}-title`);
  }, [step]);
  // What an open correction started from (its refs are sent), the edit as the person left it, and
  // the persisted values it is compared with for the unsaved warning. A refetch never replaces them.
  const [edit, setEdit] = useState<Edit<V, D> | null>(null);
  const [errors, setErrors] = useState<SessionErrors>({});
  const [cancelBase, setCancelBase] = useState<V | null>(null);
  const [choice, setChoice] = useState<"" | "keep" | "cancel">("");
  const [message, setMessage] = useState<ReactNode>(null);
  const form = useRef<HTMLDivElement>(null);
  const record = recordOf(view), activity = view.activity.activity;
  const name = familyNames[family], other: Family = family === "work" ? "learning" : "work";
  const self = selfHref(`/records/${family}/${record.id}`, tz);
  const base = edit?.base ?? cancelBase;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  // Another operation's change only once nothing of this page is pending (see MovedOnWith).
  const moved = drifted && !command.locked;
  const dirty = edit !== null && JSON.stringify(edit.draft) !== JSON.stringify(edit.baseline);
  useUnsaved(dirty);
  const chosen = edit ? spec.chosen(edit.draft, edit.base) : [];
  const freshPicks = useFreshPicks(chosen, `${refreshKey}:${command.phase.kind}`);
  const built = edit ? spec.build(edit.draft, edit.base) : null;

  const open = (next: "correct" | "cancel" | "again") => {
    if (step === "view") trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    command.reset(); setMessage(null); setErrors({}); setChoice("");
    if (next === "again") { setEdit(null); setCancelBase(null); }
    else if (next === "correct") { const baseline = spec.draftFrom(view, tz); setEdit({ base: view, baseline, draft: baseline }); setCancelBase(null); }
    else { setCancelBase(view); setEdit(null); }
    setStep(next);
  };
  const close = () => { setStep("view"); setEdit(null); setCancelBase(null); };
  const finished = (text: ReactNode) => () => { close(); setMessage(text); reload(); };
  /** Carry the edit onto the latest read: changed fields stay, untouched ones adopt the latest values. Never while a send is unresolved. */
  const rebase = () => {
    if (command.locked) return;
    command.reset();
    if (edit) {
      const baseline = spec.draftFrom(view, tz), draft = rebaseDraft(edit.draft, edit.baseline, baseline);
      setEdit({ base: view, baseline, draft: spec.normalize?.(edit.draft, draft, edit.base, view, { before: edit.baseline, after: baseline }) ?? draft });
    }
    if (cancelBase) { setCancelBase(view); if (choice === "cancel" && view.activity.activity.status !== "active") setChoice(""); }
  };
  const changeDraft = (draft: D) => { if (edit) setEdit({ ...edit, draft: spec.normalize?.(edit.draft, draft, edit.base, edit.base) ?? draft }); };
  const adopt = (latest: Picked[]) => { if (command.locked || !edit) return; command.reset(); changeDraft(adoptPicks(edit.draft, latest, { resetProgress: false })); };
  const review = () => {
    if (!edit || !built) return;
    if (!built.ok) { setErrors(built.errors); focusInvalid(form.current); return; }
    setErrors({}); command.reset(); setStep("confirm");
  };
  const status = <SessionStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && base && <MovedOnWith noun={`${name}の記録`} phase={command.phase} rows={spec.changes(base, view)} onRebase={rebase} />;
  const confirmCorrection = () => {
    if (!edit || !built?.ok) return;
    const content = built, refs = edit.base.refs;
    void command.send(`${family}.correct`, key => spec.payload(key, record.id, refs, content), finished("訂正しました。表示は保存された内容です。"));
  };
  const confirmCancel = () => {
    if (!cancelBase || !choice || moved || command.locked || (choice === "cancel" && cancelBase.activity.activity.status !== "active")) return;
    const refs = cancelBase.refs, action = choice;
    void command.send(`${family}.cancel`, key => sessionCancelPayload(family, key, record.id, refs, action),
      finished(action === "keep" ? cancelBase.activity.activity.status === "active" ? `${name}の記録を取消しました。活動は有効なままで、時間の集計に残っています。` : `${name}の記録を取消しました。活動は取消済みのままで、時間の集計に含まれません。` : `${name}の記録と活動を取消しました。この活動の時間は集計に含まれません。`));
  };
  const rows = edit && built?.ok ? spec.diff(edit.base, edit.draft, built) : [];
  const active = record.status === "active";

  return (
    <div className="lp2-layout">
      <div className="lp2-layout-main">
        <article className="lp2-card lp2-stack" aria-labelledby="session-title">
          <p className="lp2-kicker">{name}の記録</p>
          <h1 id="session-title" tabIndex={-1}>{sessionDisplayTitle(activity.title, record.content)} {!active && <StatusBadge status={record.status} />}</h1>
          {message && <div role="status" className="lp2-notice lp2-success">{message}</div>}
          <SessionFacts family={family} view={view} tz={tz} self={self} />
          <StatusExplanation name={name} recordStatus={record.status} activity={activity} />
          {active && step === "view" && (
            <div className="lp2-stack lp2-stack-tight">
              <div className="lp2-actions">
                <button type="button" className="lp2-button" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
                <button type="button" className="lp2-button" onClick={() => open("again")}>同じ内容で記録</button>
                {activity.status === "active" && activity.activity_kind === "generic" && <Link href={workspaceHref(other, tz, { attach: activity.id })} className="lp2-button lp2-quiet">同じ活動に{familyNames[other]}も付ける</Link>}
              </div>
              <div className="lp2-plan-danger">
                <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("cancel")} disabled={!fresh}>取消する</button>
                <span className="lp2-hint">活動を残すか一緒に取消すかを、確認画面で選びます。</span>
              </div>
              {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
            </div>
          )}
        </article>

        {step === "again" && (
          <section className="lp2-card lp2-stack" aria-labelledby="session-again-title">
            <h2 id="session-again-title">同じ内容で記録</h2>
            <p className="lp2-muted">今日の日付で新しい{name}の記録を作ります。この記録は変わりません。</p>
            {again(close)}
            <div className="lp2-actions"><button type="button" className="lp2-button lp2-quiet" onClick={close}>やめる</button></div>
          </section>
        )}
        {(step === "correct" || step === "confirm") && edit && (
          <section className="lp2-card lp2-stack" aria-labelledby="session-correct-title">
            <h2 id="session-correct-title" tabIndex={-1}>この{name}の記録を訂正</h2>
            <p className="lp2-muted">同じ記録を書き換えます。{name}の内容と関連は、ここに表示している値で全部置き換えます。空欄にしたメモや外した関連は「なし」として保存します。</p>
            {/* The shared Activity this correction can rewrite may come from ingestion (UX-04 evidence). */}
            <CorrectionEvidence recordId={activity.id} />
            {movedOn}
            <FreshPicksNotice fresh={freshPicks} locked={command.locked} onAdopt={adopt} />
            <div hidden={step === "confirm"} ref={form} className="lp2-stack lp2-form">
              {spec.editor({ draft: edit.draft, base: edit.base, onChange: changeDraft, errors, disabled: command.locked })}
              <div className="lp2-actions">
                <button type="button" className="lp2-button lp2-primary" onClick={review} disabled={command.locked}>変更内容を確認</button>
                <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(dirty)) close(); }} disabled={command.locked}>訂正をやめる</button>
              </div>
            </div>
            {step === "confirm" && built?.ok && (
              <div className="lp2-stack" data-testid="session-confirm">
                <h3 id="session-confirm-title" tabIndex={-1}>訂正前と訂正後</h3>
                <DiffTable rows={rows} caption="訂正前と訂正後" />
                {rows.some(row => row.changed) ? (
                  <>
                    {built.change.action === "replace" && <p className="lp2-hint">活動の訂正は、その活動を参照するすべての記録に反映されます。時間は活動として一度だけ数えます。</p>}
                    {status}
                    <div className="lp2-actions">
                      <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved || freshBlocked(freshPicks)}>この内容で訂正</button>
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

        {step === "cancel" && cancelBase && (
          <section className="lp2-card lp2-stack" aria-labelledby="session-cancel-title">
            <h2 id="session-cancel-title" tabIndex={-1}>この{name}の記録を取消しますか？</h2>
            {movedOn}
            <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={command.locked}>
              <legend>参照している活動「{activityTitle(cancelBase.activity)}」の扱い（どちらかを選んでください）</legend>
              <label className="lp2-plan-check" htmlFor="cancel-keep">
                <input id="cancel-keep" type="radio" name="cancel-action" checked={choice === "keep"} onChange={() => setChoice("keep")} />
                <span>{name}の記録だけを取消し、{cancelBase.activity.activity.status === "active" ? "活動と時間は残す" : "活動は取消済みのまま残す"}</span>
              </label>
              <label className="lp2-plan-check" htmlFor="cancel-cancel">
                <input id="cancel-cancel" type="radio" name="cancel-action" checked={choice === "cancel"} onChange={() => setChoice("cancel")} disabled={cancelBase.activity.activity.status !== "active"} />
                <span>{name}の記録と活動を一緒に取消す</span>
              </label>
            </fieldset>
            {choice === "keep" && <p className="lp2-notice" data-testid="cancel-scope">活動「{activityTitle(cancelBase.activity)}」（{describeTime(cancelBase.activity.activity.time)}）{cancelBase.activity.activity.status === "active" ? "は有効なまま、時間の集計に残ります。" : "は取消済みのまま、時間の集計に含まれません。"}活動の領域（{orderedDomainText(cancelBase.activity.activity.domains)}）も変えません。</p>}
            {choice === "cancel" && <p className="lp2-notice lp2-warn" data-testid="cancel-scope">活動「{activityTitle(cancelBase.activity)}」（{describeTime(cancelBase.activity.activity.time)}）も取消し、時間の集計から外します。同じ活動に付けた{familyNames[other]}の記録は取消しませんが、その記録が参照する活動も取消済みになります。</p>}
            <DiffTable caption="取消前と取消後" rows={[
              { label: `${name}の記録`, before: "有効", after: "取消済み（履歴として残ります）", changed: true },
              { label: "活動", before: inclusionText(cancelBase.activity.activity, "actual"), after: choice === "cancel" ? inclusionText({ ...cancelBase.activity.activity, status: "cancelled" }, "actual") : choice === "keep" ? inclusionText(cancelBase.activity.activity, "actual") : "（選んでください）", changed: choice === "cancel" },
            ]} />
            {status}
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved || !choice || (choice === "cancel" && cancelBase.activity.activity.status !== "active")}>取消する</button>
              <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </section>
        )}
      </div>

      <aside className="lp2-layout-aside" aria-label="活動">
        <section className="lp2-panel" aria-labelledby="session-activity-title">
          <div className="lp2-panel-head">
            <h2 id="session-activity-title">活動（時間）</h2>
            <Link href={activityHref(activity.id, tz, self)} className="lp2-panel-link">活動の詳細</Link>
          </div>
          <dl className="lp2-facts">
            <div><dt>タイトル</dt><dd data-testid="session-activity-title">{activityTitle(view.activity)}</dd></div>
            <div><dt>時間</dt><dd data-testid="session-activity-time">{describeTime(activity.time)}</dd></div>
            <div><dt>領域</dt><dd data-testid="session-activity-domains">{orderedDomainText(activity.domains)}</dd></div>
            <div><dt>状態</dt><dd data-testid="session-activity-status">{inclusionText(activity, "actual")} <UnconfirmedBadge record={activity} /></dd></div>
            {activity.source_item_id && <div><dt>元の資料</dt><dd>取り込んだ資料から記録した活動です（資料を消しても、この記録と時間は残ります）</dd></div>}
          </dl>
          <p className="lp2-hint">タイトル・時間・領域は活動のものです。同じ活動に仕事と学習の両方を付けても、時間は一度だけ数えます。</p>
        </section>
      </aside>
    </div>
  );
}

function StatusExplanation({ name, recordStatus, activity }: { name: string; recordStatus: string; activity: AnyView["activity"]["activity"] }) {
  if (recordStatus === "active" && activity.status === "active") return null;
  const text = recordStatus !== "active" && activity.status === "active"
    ? `この${name}の記録は取消済みです。履歴として読めますが、変更はできません。参照している活動は有効なままで、時間の集計に含まれています（領域: ${orderedDomainText(activity.domains)}）。活動も取消すときは活動の詳細から操作してください。`
    : recordStatus !== "active"
      ? `この${name}の記録と参照している活動は、どちらも取消済みです。履歴として読めますが、時間の集計には含まれません。`
      : `参照している活動は取消済みです。この${name}の記録は有効ですが、活動の時間は集計に含まれません。`;
  return <p className="lp2-notice" data-testid="session-status-note">{text}</p>;
}

function SessionFacts({ family, view, tz, self }: { family: Family; view: AnyView; tz: string; self: string }) {
  const record = recordOf(view);
  const task = view.task && <Link href={taskHref(view.task.id, tz, self)}>{relatedText(view.task)}</Link>;
  const context = (related: AnyView["task"]) => related && <Link href={contextHref(related.id, tz, self)}>{relatedText(related)}</Link>;
  if (family === "work" && "work" in view) return (
    <dl className="lp2-facts">
      <div><dt>内容</dt><dd className="lp2-plan-note" data-testid="session-content">{view.work.content}</dd></div>
      <div><dt>成果メモ</dt><dd className="lp2-plan-note" data-testid="session-note">{noteText(view.work.result_note)}</dd></div>
      <div><dt>プロジェクト</dt><dd data-testid="session-project">{context(view.project) || "なし"}</dd></div>
      <div><dt>タスク</dt><dd data-testid="session-task">{task || "なし（タスクがなくても記録できます）"}</dd></div>
      {record.certainty !== "user_confirmed" && <div><dt>確かさ</dt><dd>{certaintyLabel(record.certainty)}</dd></div>}
    </dl>
  );
  const learning = view as LearningView;
  return (
    <dl className="lp2-facts">
      <div><dt>内容</dt><dd className="lp2-plan-note" data-testid="session-content">{learning.learning.content}</dd></div>
      <div><dt>理解メモ</dt><dd className="lp2-plan-note" data-testid="session-note">{noteText(learning.learning.understanding_note)}</dd></div>
      <div><dt>教材</dt><dd data-testid="session-material">{learning.material ? <><Link href={materialHref(learning.material.id, tz, self)}>{learning.material.title}</Link>{learning.material.status !== "active" && <StateBadge text="使用終了" tone="off" />}</> : "なし"}</dd></div>
      {learning.progress && (
        <>
          <div><dt>進捗の到達量</dt><dd data-testid="session-progress">{learning.progress.value === null ? "数値は記録していません" : amountText(learning.progress.value, learning.progress.unit_kind, learning.progress.unit_label)}</dd></div>
          <div><dt>総量</dt><dd data-testid="session-total">{totalText(learning.progress.unit_kind, learning.progress.unit_label, learning.progress.total_quantity)}</dd></div>
          <div><dt>割合</dt><dd data-testid="session-percentage">{percentText(learning.progress)}</dd></div>
          <div><dt>単位と総量の基準</dt><dd data-testid="session-snapshot">{snapshotText(learning.progress)}{learning.material && learning.material.revision !== learning.progress.material_revision && <span className="lp2-meta">（教材はその後訂正されています。この記録の進捗の意味は変わりません）</span>}</dd></div>
        </>
      )}
      <div><dt>文脈</dt><dd data-testid="session-context">{context(learning.context) || "なし"}</dd></div>
      <div><dt>タスク</dt><dd data-testid="session-task">{task || "なし"}</dd></div>
      <div><dt>目標</dt><dd data-testid="session-goal">{learning.goal ? <Link href={goalHref(learning.goal.id, tz, self)}>{relatedText(learning.goal)}</Link> : "なし"}</dd></div>
      {record.certainty !== "user_confirmed" && <div><dt>確かさ</dt><dd>{certaintyLabel(record.certainty)}</dd></div>}
    </dl>
  );
}
