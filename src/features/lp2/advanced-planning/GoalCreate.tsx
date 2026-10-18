"use client";

import { useState, type FormEvent } from "react";
import { CommandStatus } from "../fields";
import { useCommand } from "../hooks";
import { domainText } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { GoalFields } from "./GoalFields";
import { buildGoal, emptyGoalDraft, goalCreatePayload, goalTargetText, type GoalContent, type GoalDraft } from "./goalDrafts";
import { ConfirmStep, PanelCard } from "./parts";
import { createdId, goalHref, goalKindShort } from "./planningApi";
import { dateText, type Errors } from "./values";

const same = (a: GoalDraft, b: GoalDraft) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Quick Goal creation: name and kind, with the optional target and details folded. The check
 * step shows what will be stored; after a save the form stays finished, showing the new Goal,
 * until the person explicitly starts another one (the parent remounts it with a new key).
 */
export function GoalCreate({ returnTo, onCreated, onAnother }: { returnTo: string; onCreated(): void; onAnother(): void }) {
  const command = useCommand();
  const [draft, setDraft] = useState<GoalDraft>(emptyGoalDraft);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<GoalContent | null>(null);
  const done = command.phase.kind === "done";
  const dirty = !same(draft, emptyGoalDraft());
  useUnsaved(dirty && !done);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildGoal(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("goal.create", key => goalCreatePayload(key, content), () => onCreated()); };
  const created = done ? createdId(command.phase.kind === "done" ? command.phase.result : null, "goal_id") : null;
  const step = done ? "done" : content ? "confirm" : "edit";
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />;
  return (
    <PanelCard id="goal-create" title={done ? "目標を作成しました" : content ? "作成する目標の確認" : "目標を作る"} step={step} testId="goal-create" focusOnOpen={false}>
      {done ? (
        <div className="lp2-stack" role="status">
          <p>「{content?.title}」を作成しました。表示は保存された内容を読み直したものです。</p>
          <div className="lp2-actions">
            {created && <Link className="lp2-button lp2-primary" href={goalHref(created, returnTo)}>作成した目標を開く</Link>}
            <button type="button" className="lp2-button" onClick={onAnother}>別の目標を作る</button>
          </div>
        </div>
      ) : (
        <>
          <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
            <GoalFields id="goal-create" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} withState={false} folded />
            <div className="lp2-actions">
              <button type="submit" className="lp2-button lp2-primary" disabled={command.locked}>内容を確認</button>
              {dirty && <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(true)) { setDraft(emptyGoalDraft()); setErrors({}); } }}>入力を消す</button>}
            </div>
          </form>
          {content && (
            <ConfirmStep caption="作成する目標" locked={command.locked} status={status} sendLabel="この内容で作成" onSend={send} disabled={command.locked}
              onBack={() => { command.reset(); setContent(null); }}
              summary={[
                ["名前", content.title], ["種類", goalKindShort[content.goal_kind]], ["状態", "取り組み中"], ["目標量", goalTargetText(content)],
                ["目標日", dateText(content.target_on, "目標日なし")], ["領域", domainText(content.domains)], ["メモ", content.note || "（なし）"],
              ]}
              effects={<p>進捗・節目・タスクは、作成した目標の画面で追加します。{content.target_quantity === null ? "目標量は未設定のまま作成し、割合は出しません。" : ""}</p>} />
          )}
        </>
      )}
    </PanelCard>
  );
}
