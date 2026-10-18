"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { BackLink, LoadState, Missing, RefreshProblem, sameRefs, StatusBadge } from "../detail";
import { DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { isUuid, todayIn } from "../model";
import { restorePlanningFocus, StateBadge } from "../planning/parts";
import { confirmDiscard, useUnsaved } from "../Shell";
import { focusInvalid, MaterialFields } from "./forms";
import { focusLater, FreshPicksNotice, freshBlocked, MovedOnWith, SessionStatus, useFreshPicks } from "./parts";
import { ScopedSessions } from "./SessionWorkspace";
import {
  adoptPicks, buildMaterial, defaultPeriod, materialChangeRows, materialCorrectPayload, materialDiffRows, materialDraftFrom, materialRetirePayload, materialUrl, noteText,
  ownReturn, rebaseDraft, selfHref, totalText, unitName, workspaceHref, type MaterialDraft, type MaterialErrors, type MaterialView,
} from "./sessions";
import "../planning/planning.css";
import "./work-learning.css";

/** /records/learning-material/[id]: one reusable material, its correction and retirement, and the learning that used it. */
export function MaterialDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const back = ownReturn(params.get("return"), now) ?? `${workspaceHref("learning", state.tz)}#materials`;
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<MaterialView>(valid ? materialUrl(id) : null);
  if (!valid) return <Missing noun="教材" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="教材" onReload={reload} />
      <LoadState outcome={current} noun="教材" back={back} onReload={reload}>
        {/* Keyed by the record only: a refetch or a new login never remounts the open action or its Command. */}
        {view => <MaterialBody key={view.material.id} view={view} fresh={outcome?.kind === "ok"} reload={reload} tz={state.tz} today={todayIn(state.tz, now)} />}
      </LoadState>
    </div>
  );
}

type Step = "view" | "correct" | "confirm" | "retire";
interface Edit { base: MaterialView; baseline: MaterialDraft; draft: MaterialDraft }

function MaterialBody({ view, fresh, reload, tz, today }: { view: MaterialView; fresh: boolean; reload(): void; tz: string; today: string }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const trigger = useRef<HTMLElement | null>(null);
  const previous = useRef<Step>("view");
  useEffect(() => {
    const before = previous.current;
    previous.current = step;
    if (step === "view") { if (before !== "view") restorePlanningFocus(trigger.current, "material-title"); return; }
    focusLater(step === "confirm" ? "material-confirm-title" : `material-${step}-title`);
  }, [step]);
  // What an open correction started from (its refs are sent), the edit as the person left it, and the
  // persisted values it is compared with for the unsaved warning. A refetch never replaces them.
  const [edit, setEdit] = useState<Edit | null>(null);
  const [retireBase, setRetireBase] = useState<MaterialView | null>(null);
  const [errors, setErrors] = useState<MaterialErrors>({});
  const [message, setMessage] = useState<ReactNode>(null);
  const form = useRef<HTMLDivElement>(null);
  const material = view.material, active = material.status === "active";
  const self = selfHref(`/records/learning-material/${material.id}`, tz);
  const base = edit?.base ?? retireBase;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  const moved = drifted && !command.locked;
  const dirty = edit !== null && JSON.stringify(edit.draft) !== JSON.stringify(edit.baseline);
  useUnsaved(dirty);
  // Purchase lines newly chosen in this edit are outside the material's read: checked on their own.
  const added = edit ? edit.draft.purchases.filter(pick => !edit.base.refs.some(ref => ref.id === pick.ref.id)) : [];
  const freshPicks = useFreshPicks(added, command.phase.kind);
  const built = edit ? buildMaterial(edit.draft) : null;

  const open = (next: "correct" | "retire") => {
    if (step === "view") trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    command.reset(); setMessage(null); setErrors({});
    if (next === "correct") { const baseline = materialDraftFrom(view); setEdit({ base: view, baseline, draft: baseline }); setRetireBase(null); }
    else { setRetireBase(view); setEdit(null); }
    setStep(next);
  };
  const close = () => { setStep("view"); setEdit(null); setRetireBase(null); };
  const finished = (text: ReactNode) => () => { close(); setMessage(text); reload(); };
  /** Carry the edit onto the latest read: changed fields stay, untouched ones adopt the latest values. Never while a send is unresolved. */
  const rebase = () => {
    if (command.locked) return;
    command.reset();
    if (edit) { const baseline = materialDraftFrom(view); setEdit({ base: view, baseline, draft: rebaseDraft(edit.draft, edit.baseline, baseline) }); }
    if (retireBase) setRetireBase(view);
  };
  const review = () => {
    if (!built) return;
    if (!built.ok) { setErrors(built.errors); focusInvalid(form.current); return; }
    setErrors({}); command.reset(); setStep("confirm");
  };
  const confirmCorrection = () => {
    if (!edit || !built?.ok) return;
    const content = built.value, refs = edit.base.refs;
    void command.send("learning.material.correct", key => materialCorrectPayload(key, material.id, refs, content), finished("訂正しました。過去の学習の進捗は、記録した時点の単位・総量のままです。"));
  };
  const confirmRetire = () => {
    if (!retireBase) return;
    const refs = retireBase.refs;
    void command.send("learning.material.retire", key => materialRetirePayload(key, material.id, refs), finished("使用終了にしました。過去の学習と進捗はそのまま読めます。"));
  };
  const status = <SessionStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && base && <MovedOnWith noun="教材" phase={command.phase} rows={materialChangeRows(base, view)} onRebase={rebase} />;
  const rows = edit && built?.ok ? materialDiffRows(edit.base, built.value, edit.draft.purchases) : [];

  return (
    <div className="lp2-stack lp2-stack-loose">
      <article className="lp2-card lp2-stack" aria-labelledby="material-title">
        <p className="lp2-kicker">教材</p>
        <h1 id="material-title" tabIndex={-1}>{material.title} {!active && <StateBadge text="使用終了" tone="off" />}</h1>
        {message && <div role="status" className="lp2-notice lp2-success">{message}</div>}
        <dl className="lp2-facts">
          <div><dt>単位</dt><dd data-testid="material-unit">{unitName(material.unit_kind, material.unit_label)}</dd></div>
          <div><dt>総量</dt><dd data-testid="material-total">{totalText(material.unit_kind, material.unit_label, material.total_quantity)}</dd></div>
          <div><dt>URL</dt><dd data-testid="material-url" className="lp2-wl-break">{material.url ? <a href={material.url} target="_blank" rel="noopener noreferrer">{material.url}</a> : "なし"}</dd></div>
          <div><dt>メモ</dt><dd className="lp2-plan-note">{noteText(material.note)}</dd></div>
          <div><dt>購入明細</dt><dd data-testid="material-purchases">
            {view.purchases.length ? (
              <ul className="lp2-list">{view.purchases.map(line => <li key={line.id}>{line.title}{line.status !== "active" && <> <StatusBadge status={line.status} /></>}</li>)}</ul>
            ) : "結んでいません"}
          </dd></div>
        </dl>
        <p className="lp2-hint">購入明細の金額は購入の記録のまま参照し、ここには写しません。教材を訂正しても、過去の学習の進捗は記録した時点の単位・総量で読みます。</p>
        {!active && <p className="lp2-notice" data-testid="material-retired">使用終了した教材です。過去の学習と進捗はそのまま読めます。新しい学習には結べません。</p>}
        {active && step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button type="button" className="lp2-button" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
            </div>
            <div className="lp2-plan-danger">
              <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("retire")} disabled={!fresh}>使用終了にする</button>
              <span className="lp2-hint">過去の学習は消えません。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(step === "correct" || step === "confirm") && edit && (
        <section className="lp2-card lp2-stack" aria-labelledby="material-correct-title">
          <h2 id="material-correct-title" tabIndex={-1}>この教材を訂正</h2>
          <p className="lp2-muted">教材の内容は、ここに表示している値で全部置き換えます。過去の学習の進捗の意味は変わりません。</p>
          {movedOn}
          <FreshPicksNotice fresh={freshPicks} locked={command.locked} onAdopt={latest => { if (command.locked) return; command.reset(); setEdit({ ...edit, draft: { ...edit.draft, purchases: edit.draft.purchases.map(pick => adoptPicks({ pick }, latest).pick) } }); }} />
          <div hidden={step === "confirm"} ref={form} className="lp2-stack lp2-form">
            <MaterialFields id="material-correct" draft={edit.draft} onChange={draft => setEdit({ ...edit, draft })} errors={errors} locked={command.locked} tz={tz} period={defaultPeriod(today)}
              filled={!!(edit.baseline.url || edit.baseline.note || edit.baseline.purchases.length)} />
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={review} disabled={command.locked}>変更内容を確認</button>
              <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(dirty)) close(); }} disabled={command.locked}>訂正をやめる</button>
            </div>
          </div>
          {step === "confirm" && built?.ok && (
            <div className="lp2-stack" data-testid="material-confirm">
              <h3 id="material-confirm-title" tabIndex={-1}>訂正前と訂正後</h3>
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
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

      {step === "retire" && retireBase && (
        <section className="lp2-card lp2-stack" aria-labelledby="material-retire-title">
          <h2 id="material-retire-title" tabIndex={-1}>この教材を使用終了にしますか？</h2>
          {movedOn}
          <DiffTable caption="使用終了の前と後" rows={[
            { label: "教材", before: "使用中（新しい学習に結べます）", after: "使用終了（新しい学習には結べません）", changed: true },
            { label: "過去の学習と進捗", before: "読めます", after: "そのまま読めます", changed: false },
          ]} />
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmRetire} disabled={command.locked || moved}>使用終了にする</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      <section className="lp2-card lp2-stack" aria-labelledby="material-sessions-list-title">
        <ScopedSessions family="learning" scope={{ material: material.id }} tz={tz} today={today} returnTo={self} heading="この教材を使った学習" prefix="material-sessions" />
      </section>
    </div>
  );
}
