"use client";

import { useState, type FormEvent } from "react";
import { CommandStatus } from "../fields";
import { useCommand } from "../hooks";
import { domainText } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { describeDeadline } from "./deadline";
import { ConfirmStep, PanelCard } from "./parts";
import { createdId, procedureHref, procedureStateLabels } from "./planningApi";
import { ProcedureFields } from "./ProcedureFields";
import { buildProcedure, completedText, emptyProcedureDraft, procedureCreatePayload, submittedText, type ProcedureContent, type ProcedureDraft } from "./procedureDrafts";
import type { Errors } from "./values";

/**
 * Quick Procedure creation: a name, with the reference, deadline, Domains and note folded, and an
 * explicit state and dates for one already under way. After a save the form stays finished until
 * the person starts another one (the parent remounts it with a new key).
 */
export function ProcedureCreate({ returnTo, today, timezone, onCreated, onAnother }: { returnTo: string; today: string; timezone: string; onCreated(): void; onAnother(): void }) {
  const command = useCommand();
  const [initial] = useState<ProcedureDraft>(() => emptyProcedureDraft(timezone));
  const [draft, setDraft] = useState<ProcedureDraft>(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<ProcedureContent | null>(null);
  const done = command.phase.kind === "done";
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty && !done);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildProcedure(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("procedure.create", key => procedureCreatePayload(key, content), () => onCreated()); };
  const created = command.phase.kind === "done" ? createdId(command.phase.result, "procedure_id") : null;
  const step = done ? "done" : content ? "confirm" : "edit";
  return (
    <PanelCard id="procedure-create" title={done ? "手続きを作成しました" : content ? "作成する手続きの確認" : "手続きを作る"} step={step} testId="procedure-create" focusOnOpen={false}>
      {done ? (
        <div className="lp2-stack" role="status">
          <p>「{content?.title}」を作成しました。</p>
          <div className="lp2-actions">
            {created && <Link className="lp2-button lp2-primary" href={procedureHref(created, returnTo)}>作成した手続きを開く</Link>}
            <button type="button" className="lp2-button" onClick={onAnother}>別の手続きを作る</button>
          </div>
        </div>
      ) : (
        <>
          <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
            <ProcedureFields id="procedure-create" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={today} folded />
            <div className="lp2-actions">
              <button type="submit" className="lp2-button lp2-primary" disabled={command.locked}>内容を確認</button>
              {dirty && <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(true)) { setDraft(initial); setErrors({}); } }}>入力を消す</button>}
            </div>
          </form>
          {content && (
            <ConfirmStep caption="作成する手続き" locked={command.locked} status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />}
              sendLabel="この内容で作成" onSend={send} disabled={command.locked} onBack={() => { command.reset(); setContent(null); }}
              summary={[
                ["名前", content.title], ["受付番号など", content.reference ?? "（なし）"], ["外部での状態", procedureStateLabels[content.state]],
                ["提出日", submittedText(content)], ["完了日", completedText(content)], ["期限", describeDeadline(content.deadline)],
                ["領域", domainText(content.domains)], ["メモ", content.note || "（なし）"],
              ]}
              effects={<p>ステップは、作成した手続きの画面で追加します。外部での状態とステップの確認は別々に記録し、どちらも自動では変わりません。</p>} />
          )}
        </>
      )}
    </PanelCard>
  );
}
