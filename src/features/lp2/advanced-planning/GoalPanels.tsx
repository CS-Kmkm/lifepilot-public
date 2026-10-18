"use client";

import { useState, type FormEvent } from "react";
import { MovedOn } from "../detail";
import { CommandStatus } from "../fields";
import { useCommand } from "../hooks";
import { confirmDiscard, useUnsaved } from "../Shell";
import type { GoalPage } from "./GoalDetailView";
import { GoalFields } from "./GoalFields";
import { achievedChoice, achievedText, buildGoal, draftFromGoal, goalCorrectPayload, goalDiffRows, goalRetirePayload, goalStatePayload, type GoalContent } from "./goalDrafts";
import { Choices, ConfirmStep, DateChoiceField, EditActions, PanelCard, useFrozen } from "./parts";
import { goalStateLabels, goalStates, type GoalDetailDto, type GoalState } from "./planningApi";
import { readDate, type DateChoice, type Errors } from "./values";

const goalRefs = (view: GoalDetailDto) => view.refs;
const stateOptions = goalStates.map(state => [state, goalStateLabels[state]] as const);

/** A full correction of the Goal: every field is stated again, including the nullable ones. */
export function GoalCorrectPanel({ page }: { page: GoalPage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, goalRefs), base = frozen.base;
  const [draft, setDraft] = useState(() => draftFromGoal(base.goal));
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<GoalContent | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftFromGoal(base.goal));
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || base.goal.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildGoal(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("goal.correct", key => goalCorrectPayload(key, content, base.goal.id, base.refs), () => page.finished("目標を訂正しました。表示は保存された内容を読み直したものです。")); };
  const unitChanged = content !== null && content.measure_unit !== base.goal.measure_unit;
  return (
    <PanelCard id="goal-correct" title={content ? "訂正内容の確認" : "目標を訂正"} step={content ? "confirm" : "edit"} testId="goal-correct">
      <p className="lp2-muted">同じ目標を書き換えます。進捗・節目・タスクの関連はそのまま残ります。</p>
      {frozen.drifted && <MovedOn noun="目標" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <GoalFields id="goal-correct" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} withState today={page.today} />
        <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="訂正前と訂正後" rows={goalDiffRows(base.goal, content)} locked={command.locked} disabled={command.locked || blocked} sendLabel="この内容で訂正" onSend={send}
          onBack={() => { command.reset(); setContent(null); }}
          status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={page.reload} />}
          effects={<>
            {unitChanged && <p data-testid="goal-unit-note">単位を変えても、これまでの進捗は記録した単位のまま残ります。割合は新しい単位「{content.measure_unit ?? "未設定"}」の進捗だけで比べます。</p>}
            <p>状態や目標量を変えても、タスクの状態や節目は変わりません。</p>
          </>} />
      )}
    </PanelCard>
  );
}

/** The execution state, with the achievement date stated or explicitly unknown; never today by default. */
export function GoalStatePanel({ page }: { page: GoalPage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, goalRefs), base = frozen.base;
  const [state, setState] = useState<GoalState>(base.goal.state);
  const [achieved, setAchieved] = useState<DateChoice>(() => achievedChoice(base.goal));
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<{ state: GoalState; achieved_on: string | null } | null>(null);
  const dirty = state !== base.goal.state || JSON.stringify(achieved) !== JSON.stringify(achievedChoice(base.goal));
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || base.goal.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found: Errors = {}, date = state === "achieved" ? readDate(achieved, "achieved", "達成日", "達成日は不明", found) : null;
    setErrors(found);
    if (Object.keys(found).length) return;
    command.reset(); setContent({ state, achieved_on: date });
  };
  const send = () => { if (content) void command.send("goal.set_state", key => goalStatePayload(key, base.goal.id, content.state, content.achieved_on, base.refs), () => page.finished(`目標の状態を「${goalStateLabels[content.state]}」にしました。`)); };
  return (
    <PanelCard id="goal-state" title={content ? "状態の変更の確認" : "目標の状態を変える"} step={content ? "confirm" : "edit"} testId="goal-state-panel">
      {frozen.drifted && <MovedOn noun="目標" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <Choices id="goal-state" legend="状態" options={stateOptions} value={state} onChange={setState} disabled={command.locked} />
        {state === "achieved" && (
          <DateChoiceField id="goal-state-achieved" legend="達成日" knownLabel="日付を指定" openLabel="達成日は不明" value={achieved} onChange={setAchieved} error={errors.achieved} disabled={command.locked} today={page.today} />
        )}
        <p className="lp2-hint">達成日は入力した日付だけを記録します。分からないときは「達成日は不明」を選べます。</p>
        <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="変更前と変更後" locked={command.locked} disabled={command.locked || blocked} sendLabel="この状態にする" onSend={send} onBack={() => { command.reset(); setContent(null); }}
          rows={[
            { label: "状態", before: goalStateLabels[base.goal.state], after: goalStateLabels[content.state], changed: base.goal.state !== content.state },
            { label: "達成日", before: achievedText(base.goal), after: achievedText(content), changed: base.goal.achieved_on !== content.achieved_on || achievedText(base.goal) !== achievedText(content) },
          ]}
          status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={page.reload} />}
          effects={<p>状態だけを変えます。進捗・節目・関連するタスクの状態は変わりません。{base.goal.state === "achieved" && content.state !== "achieved" ? "達成以外の状態では達成日を持たないため、達成日は消えます。" : ""}</p>} />
      )}
    </PanelCard>
  );
}

/** Ends use of the Goal. Its history stays; only new children and Task changes are closed. */
export function GoalRetirePanel({ page }: { page: GoalPage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, goalRefs), base = frozen.base;
  const linked = base.task_link_refs.filter(ref => ref.type === "task").length;
  const send = () => void command.send("goal.retire", key => goalRetirePayload(key, base.goal.id, base.refs), () => page.finished("目標を使用終了にしました。これまでの記録は履歴として残っています。"));
  return (
    <PanelCard id="goal-retire" title="この目標を使用終了にしますか？" step="confirm" testId="goal-retire">
      {frozen.drifted && <MovedOn noun="目標" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <ConfirmStep caption="使用終了の前と後" locked={command.locked} disabled={command.locked || (frozen.drifted && !command.locked)} danger sendLabel="使用終了にする" onSend={send}
        onBack={() => page.close()} backLabel="やめる"
        rows={[
          { label: "使用", before: "使用中", after: "使用終了", changed: true },
          { label: "状態", before: goalStateLabels[base.goal.state], after: `${goalStateLabels[base.goal.state]}（変わりません）`, changed: false },
          { label: "進捗・節目", before: `有効な進捗${base.progress.total_count}件・有効な節目${base.milestones.total_count}件`, after: "履歴として残る（訂正・取消はできます）", changed: false },
          { label: "関連するタスク", before: `${linked}件`, after: `${linked}件のまま残る（付け替えはできなくなります）`, changed: false },
        ]}
        status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={page.reload} />}
        effects={<ul className="lp2-list">
          <li>新しい進捗・節目の追加と、タスクの関連の変更はできなくなります。</li>
          <li>タスク自体の状態は変わりません。使用終了は元に戻せません。</li>
        </ul>} />
    </PanelCard>
  );
}
