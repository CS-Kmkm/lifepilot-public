"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, sameRefs } from "../detail";
import { DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { isUuid, todayIn } from "../model";
import { restorePlanningFocus, StateBadge } from "../planning/parts";
import { confirmDiscard, useUnsaved } from "../Shell";
import { LinksEditor, MemberList } from "./ContextMembers";
import { ContextFields, focusInvalid } from "./forms";
import { focusLater, MovedOnWith, SessionStatus } from "./parts";
import {
  buildContext, contextChangeRows, contextCorrectPayload, contextDiffRows, contextDraftFrom, contextKindLabel, contextRecordsPayload, contextRetirePayload, contextsHref, contextUrl,
  membershipHints, membershipLabels, orderedDomainText, ownReturn, rebaseDraft, selfHref, type ContextDetail, type ContextDraft, type ContextErrors,
} from "./sessions";
import "../planning/planning.css";
import "./work-learning.css";

/** /records/context/[id]: one Context, its correction and retirement, every record it holds, and the links added on it. */
export function ContextDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const back = ownReturn(params.get("return"), now) ?? contextsHref(state.tz);
  const valid = isUuid(id);
  const { outcome, current, problem, reload, dataKey } = useLoad<ContextDetail>(valid ? contextUrl(id) : null);
  if (!valid) return <Missing noun="文脈" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="文脈" onReload={reload} />
      <LoadState outcome={current} noun="文脈" back={back} onReload={reload}>
        {/* Keyed by the record only: a refetch or a new login never remounts the open action or its Command. */}
        {view => <ContextBody key={view.context.id} view={view} fresh={outcome?.kind === "ok"} listKey={dataKey ?? ""} reload={reload} tz={state.tz} today={todayIn(state.tz, now)} />}
      </LoadState>
    </div>
  );
}

type Step = "view" | "correct" | "confirm" | "retire" | "links";
interface Edit { base: ContextDetail; baseline: ContextDraft; draft: ContextDraft }

function ContextBody({ view, fresh, listKey, reload, tz, today }: { view: ContextDetail; fresh: boolean; listKey: string; reload(): void; tz: string; today: string }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const trigger = useRef<HTMLElement | null>(null);
  const previous = useRef<Step>("view");
  useEffect(() => {
    const before = previous.current;
    previous.current = step;
    if (step === "view") { if (before !== "view") restorePlanningFocus(trigger.current, "context-title"); return; }
    focusLater(step === "confirm" ? "context-confirm-title" : `context-${step}-title`);
  }, [step]);
  // What an open correction started from (its refs are sent), the edit as the person left it, and the
  // persisted values it is compared with for the unsaved warning. A refetch never replaces them.
  const [edit, setEdit] = useState<Edit | null>(null);
  const [retireBase, setRetireBase] = useState<ContextDetail | null>(null);
  const [errors, setErrors] = useState<ContextErrors>({});
  const [message, setMessage] = useState<ReactNode>(null);
  const form = useRef<HTMLDivElement>(null);
  const context = view.context, active = context.status === "active";
  const self = selfHref(`/records/context/${context.id}`, tz);
  const base = edit?.base ?? retireBase;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  const moved = drifted && !command.locked;
  const dirty = edit !== null && JSON.stringify(edit.draft) !== JSON.stringify(edit.baseline);
  useUnsaved(dirty);
  const built = edit ? buildContext(edit.draft) : null;

  const open = (next: "correct" | "retire" | "links") => {
    if (step === "view") trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    command.reset(); setMessage(null); setErrors({});
    setEdit(next === "correct" ? (() => { const baseline = contextDraftFrom(view.context); return { base: view, baseline, draft: baseline }; })() : null);
    setRetireBase(next === "retire" ? view : null);
    setStep(next);
  };
  const close = () => { setStep("view"); setEdit(null); setRetireBase(null); };
  const finished = (text: ReactNode) => () => { close(); setMessage(text); reload(); };
  /** Carry the edit onto the latest read: changed fields stay, untouched ones adopt the latest values. Never while a send is unresolved. */
  const rebase = () => {
    if (command.locked) return;
    command.reset();
    if (edit) { const baseline = contextDraftFrom(view.context); setEdit({ base: view, baseline, draft: rebaseDraft(edit.draft, edit.baseline, baseline) }); }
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
    void command.send("context.correct", key => contextCorrectPayload(key, context.id, refs, content), finished("訂正しました。含まれる記録はそのままです。"));
  };
  const confirmRetire = () => {
    if (!retireBase) return;
    const refs = retireBase.refs;
    void command.send("context.retire", key => contextRetirePayload(key, context.id, refs), finished("使用終了にしました。含まれる記録と関連はそのまま読めます。"));
  };
  const saveLinks = (contextRef: RecordRef, records: RecordRef[]) => {
    void command.send("context.set_records", key => contextRecordsPayload(key, context.id, [contextRef], records), finished("この文脈で追加した関連を保存しました。記録そのものは変わっていません。"));
  };
  const status = <SessionStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && base && <MovedOnWith noun="文脈" phase={command.phase} rows={contextChangeRows(base, view)} onRebase={rebase} />;
  const rows = edit && built?.ok ? contextDiffRows(edit.base.context, built.value) : [];

  return (
    <div className="lp2-stack lp2-stack-loose">
      <article className="lp2-card lp2-stack" aria-labelledby="context-title">
        <p className="lp2-kicker">文脈</p>
        <h1 id="context-title" tabIndex={-1}>{context.name} {!active && <StateBadge text="使用終了" tone="off" />}</h1>
        {message && <div role="status" className="lp2-notice lp2-success">{message}</div>}
        <dl className="lp2-facts">
          <div><dt>種類</dt><dd data-testid="context-kind">{contextKindLabel(context.context_kind)}</dd></div>
          <div><dt>領域</dt><dd data-testid="context-domains">{orderedDomainText(context.domains)}</dd></div>
          <div><dt>メモ</dt><dd className="lp2-plan-note">{context.note.trim() ? context.note : "（なし）"}</dd></div>
          <div><dt>含まれる記録</dt><dd data-testid="context-total">{view.records_total_count}件</dd></div>
        </dl>
        {!active && <p className="lp2-notice" data-testid="context-retired">使用終了した文脈です。含まれる記録と関連はそのまま読めます。新しい記録をこの文脈に結ぶことはできません。</p>}
        {active && step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button type="button" className="lp2-button" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
              <button type="button" className="lp2-button" onClick={() => open("links")} disabled={!fresh}>関連を追加・外す</button>
            </div>
            <div className="lp2-plan-danger">
              <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("retire")} disabled={!fresh}>使用終了にする</button>
              <span className="lp2-hint">含まれる記録は消えません。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(step === "correct" || step === "confirm") && edit && (
        <section className="lp2-card lp2-stack" aria-labelledby="context-correct-title">
          <h2 id="context-correct-title" tabIndex={-1}>この文脈を訂正</h2>
          <p className="lp2-muted">名前・種類・領域・メモを、ここに表示している値で全部置き換えます。含まれる記録は変わりません。</p>
          {movedOn}
          <div hidden={step === "confirm"} ref={form} className="lp2-stack lp2-form">
            <ContextFields id="context-correct" draft={edit.draft} onChange={draft => setEdit({ ...edit, draft })} errors={errors} locked={command.locked} filled={!!edit.baseline.note || edit.baseline.domains.length > 0}
              kindHint="有効な仕事の記録がこの文脈をプロジェクトとして選んでいる間は、種類を「プロジェクト」以外に変えられません。" />
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={review} disabled={command.locked}>変更内容を確認</button>
              <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(dirty)) close(); }} disabled={command.locked}>訂正をやめる</button>
            </div>
          </div>
          {step === "confirm" && built?.ok && (
            <div className="lp2-stack" data-testid="context-confirm">
              <h3 id="context-confirm-title" tabIndex={-1}>訂正前と訂正後</h3>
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

      {step === "retire" && retireBase && (
        <section className="lp2-card lp2-stack" aria-labelledby="context-retire-title">
          <h2 id="context-retire-title" tabIndex={-1}>この文脈を使用終了にしますか？</h2>
          {movedOn}
          <DiffTable caption="使用終了の前と後" rows={[
            { label: "文脈", before: "使用中（新しく記録を結べます）", after: "使用終了（新しく記録を結べません）", changed: true },
            { label: "含まれる記録", before: `${retireBase.records_total_count}件`, after: `${retireBase.records_total_count}件（そのまま読めます）`, changed: false },
          ]} />
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmRetire} disabled={command.locked || moved}>使用終了にする</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      {step === "links" && (
        <section className="lp2-card lp2-stack" aria-labelledby="context-links-title">
          <h2 id="context-links-title" tabIndex={-1}>この文脈で追加した関連を変える</h2>
          <LinksEditor contextId={context.id} latestRefs={view.refs} phase={command.phase} locked={command.locked} status={status} tz={tz} today={today} onClose={close} onSave={saveLinks} />
        </section>
      )}

      <section className="lp2-card lp2-stack" aria-labelledby="context-members-title">
        <div className="lp2-panel-head">
          <h2 id="context-members-title">含まれる記録</h2>
          <button type="button" className="lp2-button lp2-quiet" onClick={reload}>最新の内容を読み込む</button>
        </div>
        <details className="lp2-plan-more">
          <summary>記録の関連付けの表示について</summary>
        <dl className="lp2-wl-legend">
          <div><dt><span className="lp2-badge lp2-badge-ok">{membershipLabels.canonical}</span></dt><dd>{membershipHints.canonical}</dd></div>
          <div><dt><span className="lp2-badge">{membershipLabels.generic}</span></dt><dd>{membershipHints.generic}</dd></div>
          <div><dt><span className="lp2-badge lp2-badge-ok">{membershipLabels.both}</span></dt><dd>{membershipHints.both}</dd></div>
          <div><dt><span className="lp2-badge">{membershipLabels.added}</span></dt><dd>{membershipHints.added}</dd></div>
        </dl>
        </details>
        {/* A fresh read starts the list again from its own first part; no old continuation survives. */}
        <MemberList key={listKey} detail={view} tz={tz} today={today} returnTo={self} />
      </section>
    </div>
  );
}
