"use client";

import { useEffect, useState, type FormEvent } from "react";
import { MovedOn, RefreshProblem } from "../detail";
import { CommandStatus, Field } from "../fields";
import { useCommand, useLoad } from "../hooks";
import { confirmDiscard, useUnsaved } from "../Shell";
import type { GoalPage } from "./GoalDetailView";
import {
  buildMilestone, draftFromMilestone, emptyMilestoneDraft, milestoneCancelPayload, milestoneCorrectPayload, milestoneCreatePayload, milestoneDiffRows, milestoneStatePayload,
  reachedChoice, reachedText, type MilestoneContent, type MilestoneDraft,
} from "./goalDrafts";
import { Choices, ConfirmStep, DateChoiceField, EditActions, InlineLoad, NoteInput, PageFooter, PanelCard, TextInput, useFrozen } from "./parts";
import {
  childStatusLabels, listStatuses, milestoneListUrl, milestoneStateLabels, milestoneStates, milestoneUrl,
  type GoalDetailDto, type GoalMilestoneDto, type ListStatus, type MilestoneDetail, type MilestoneState, type PlanningPage,
} from "./planningApi";
import { usePages } from "./usePlanningPages";
import { dateText, readDate, type DateChoice, type Errors } from "./values";

const stateOptions = milestoneStates.map(state => [state, milestoneStateLabels[state]] as const);
const contentOf = (milestone: GoalMilestoneDto): MilestoneContent => ({ title: milestone.title, note: milestone.note, target_on: milestone.target_on, state: milestone.state, reached_on: milestone.reached_on });
const independence = "節目に到達しても、目標の状態や進捗は変わりません。";

/** Milestones: named points on the way, reached or not by explicit record, each with its history. */
export function GoalMilestones({ page }: { page: GoalPage }) {
  const goal = page.view.goal;
  const [status, setStatus] = useState<ListStatus>("active");
  const [state, setState] = useState<MilestoneState | null>(null);
  const url = milestoneListUrl(goal.id, status, state);
  const list = useLoad<PlanningPage<GoalMilestoneDto>>(url);
  const { reload } = list;
  useEffect(() => { if (page.generation) reload(); }, [page.generation, reload]);
  const panel = page.panel, busy = panel !== null || !page.fresh;
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="goal-milestones-title" data-testid="goal-milestones">
      <div className="lp2-ap-section-head">
        <h2 id="goal-milestones-title">節目</h2>
        {goal.status === "active" && <button type="button" id="milestone-open-add" className="lp2-button" disabled={busy} onClick={() => page.open({ kind: "milestone-add" }, "milestone-open-add")}>節目を追加</button>}
      </div>
      <p className="lp2-hint">{independence}到達は「状態」で記録し、到達日は分からなければ不明のまま残せます。</p>
      {panel?.kind === "milestone-add" && <MilestoneAdd page={page} />}
      {panel?.kind === "milestone" && <MilestoneEdit key={`${panel.id}-${panel.action}`} page={page} id={panel.id} action={panel.action} />}
      <div className="lp2-ap-filters" role="group" aria-label="節目の表示条件">
        <Field id="milestones-status" label="表示">
          <select id="milestones-status" value={status} onChange={event => setStatus(event.target.value as ListStatus)}>
            {listStatuses.map(value => <option key={value} value={value}>{childStatusLabels[value]}</option>)}
          </select>
        </Field>
        <Field id="milestones-state" label="到達">
          <select id="milestones-state" value={state ?? ""} onChange={event => setState((event.target.value || null) as MilestoneState | null)}>
            <option value="">すべて</option>
            {milestoneStates.map(value => <option key={value} value={value}>{milestoneStateLabels[value]}</option>)}
          </select>
        </Field>
      </div>
      <RefreshProblem problem={list.problem} noun="節目" onReload={reload} />
      <InlineLoad outcome={list.current} noun="節目" onReload={reload}>
        {first => <MilestoneRows key={list.dataKey ?? url} first={first} url={url} page={page} />}
      </InlineLoad>
    </section>
  );
}

function MilestoneRows({ first, url, page }: { first: PlanningPage<GoalMilestoneDto>; url: string; page: GoalPage }) {
  const pages = usePages(first, url);
  const busy = page.panel !== null || !page.fresh;
  const open = (id: string, action: "correct" | "state" | "cancel") => page.open({ kind: "milestone", id, action }, `milestone-${action}-${id}`);
  return (
    <div className="lp2-stack lp2-stack-tight">
      {pages.items.length ? (
        <ul className="lp2-ap-rows">
          {pages.items.map(item => (
            <li key={item.id} className="lp2-ap-row" data-status={item.status} data-testid="milestone-row" data-milestone-id={item.id}>
              <p className="lp2-ap-row-title">{item.title}</p>
              <p className="lp2-meta">
                {item.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
                <span className="lp2-badge" data-testid="milestone-state">{reachedText(item)}</span>
                {" "}目安の日: {dateText(item.target_on, "なし")}
                {item.note && <span className="lp2-ap-note"> ・{item.note}</span>}
              </p>
              {item.status === "active" && (
                <div className="lp2-actions">
                  <button type="button" id={`milestone-state-${item.id}`} className="lp2-button lp2-quiet" disabled={busy} onClick={() => open(item.id, "state")}>{item.state === "open" ? "到達を記録" : "到達を変更"}<span className="lp2-visually-hidden">: {item.title}</span></button>
                  <button type="button" id={`milestone-correct-${item.id}`} className="lp2-button lp2-quiet" disabled={busy} onClick={() => open(item.id, "correct")}>訂正<span className="lp2-visually-hidden">: {item.title}</span></button>
                  <button type="button" id={`milestone-cancel-${item.id}`} className="lp2-button lp2-quiet lp2-danger" disabled={busy} onClick={() => open(item.id, "cancel")}>取消<span className="lp2-visually-hidden">: {item.title}</span></button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件の節目はありません。</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="節目" />
    </div>
  );
}

function MilestoneInputs({ id, draft, onChange, errors, disabled, today }: { id: string; draft: MilestoneDraft; onChange(next: MilestoneDraft): void; errors: Errors; disabled: boolean; today: string }) {
  const set = (patch: Partial<MilestoneDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack">
      <TextInput id={`${id}-title`} label="節目の名前" value={draft.title} onChange={title => set({ title })} error={errors.title} disabled={disabled} required />
      <DateChoiceField id={`${id}-target`} legend="目安の日" knownLabel="日付を指定" openLabel="目安の日なし" value={draft.target} onChange={target => set({ target })} error={errors.target} disabled={disabled} />
      <Choices id={`${id}-state`} legend="到達" options={stateOptions} value={draft.state} onChange={state => set({ state })} disabled={disabled} />
      {draft.state === "reached" && (
        <DateChoiceField id={`${id}-reached`} legend="到達日" knownLabel="日付を指定" openLabel="到達日は不明" value={draft.reached} onChange={reached => set({ reached })} error={errors.reached} disabled={disabled} today={today} />
      )}
      <NoteInput id={`${id}-note`} value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={disabled} />
    </div>
  );
}

const goalRefs = (view: GoalDetailDto) => view.refs;
function MilestoneAdd({ page }: { page: GoalPage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, goalRefs), base = frozen.base;
  const [draft, setDraft] = useState(emptyMilestoneDraft);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<MilestoneContent | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(emptyMilestoneDraft());
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || base.goal.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildMilestone(draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("goal.milestone.create", key => milestoneCreatePayload(key, base.goal.id, base.refs, content), () => page.finished(`節目「${content.title}」を追加しました。`)); };
  return (
    <PanelCard id="milestone-add" title={content ? "追加する節目の確認" : "節目を追加"} step={content ? "confirm" : "edit"} testId="milestone-add">
      {frozen.drifted && <MovedOn noun="目標" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <MilestoneInputs id="milestone-add" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} />
        <EditActions submitLabel="内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="追加する節目" rows={milestoneDiffRows(null, content)} requireChange={false} locked={command.locked} disabled={command.locked || blocked} sendLabel="この節目を追加" onSend={send}
          onBack={() => { command.reset(); setContent(null); }}
          status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={page.reload} />}
          effects={<p>{independence}</p>} />
      )}
    </PanelCard>
  );
}

/** Correction, reached state or cancellation of one milestone, from the refs its own detail read returned. */
function MilestoneEdit({ page, id, action }: { page: GoalPage; id: string; action: "correct" | "state" | "cancel" }) {
  const detail = useLoad<MilestoneDetail>(milestoneUrl(id));
  const { reload } = detail;
  const title = action === "correct" ? "節目を訂正" : action === "state" ? "節目の到達を記録" : "節目を取消";
  if (detail.current?.kind !== "ok") {
    return (
      <PanelCard id="milestone-edit" title={title} step="loading">
        <InlineLoad outcome={detail.current} noun="節目" onReload={reload}>{() => null}</InlineLoad>
        <div className="lp2-actions"><button type="button" className="lp2-button lp2-quiet" onClick={page.close}>やめる</button></div>
      </PanelCard>
    );
  }
  return <MilestoneEditor page={page} latest={detail.current.data} action={action} reload={() => { reload(); page.reload(); }} />;
}

function MilestoneEditor({ page, latest, action, reload }: { page: GoalPage; latest: MilestoneDetail; action: "correct" | "state" | "cancel"; reload(): void }) {
  const command = useCommand();
  const frozen = useFrozen(latest, value => value.refs), base = frozen.base, milestone = base.milestone;
  const original = contentOf(milestone);
  const initial = draftFromMilestone(milestone);
  const [draft, setDraft] = useState<MilestoneDraft>(initial);
  const [state, setState] = useState<MilestoneState>(milestone.state);
  const [reached, setReached] = useState<DateChoice>(() => reachedChoice(milestone));
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<MilestoneContent | null>(action === "cancel" ? original : null);
  const dirty = action === "correct" ? JSON.stringify(draft) !== JSON.stringify(initial)
    : action === "state" ? state !== milestone.state || JSON.stringify(reached) !== JSON.stringify(reachedChoice(milestone)) : false;
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || milestone.status !== "active";
  const retired = base.goal.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (action === "correct") {
      const built = buildMilestone(draft);
      if (!built.ok) { setErrors(built.errors); return; }
      setErrors({}); command.reset(); setContent(built.value);
      return;
    }
    const found: Errors = {}, date = state === "reached" ? readDate(reached, "reached", "到達日", "到達日は不明", found) : null;
    setErrors(found);
    if (Object.keys(found).length) return;
    command.reset(); setContent({ ...original, state, reached_on: date });
  };
  const send = () => {
    if (!content) return;
    if (action === "cancel") void command.send("goal.milestone.cancel", key => milestoneCancelPayload(key, milestone.id, base.refs), () => page.finished("節目を取消しました。取消済みの節目は「表示: 取消済み」で確認できます。"));
    else if (action === "state") void command.send("goal.milestone.set_state", key => milestoneStatePayload(key, milestone.id, base.refs, content.state, content.reached_on), () => page.finished(`節目を「${milestoneStateLabels[content.state]}」にしました。目標の状態は変わっていません。`));
    else void command.send("goal.milestone.correct", key => milestoneCorrectPayload(key, milestone.id, base.refs, content), () => page.finished("節目を訂正しました。"));
  };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const heading = action === "cancel" ? "この節目を取消しますか？" : content ? "変更内容の確認" : action === "state" ? "節目の到達を記録" : "節目を訂正";
  return (
    <PanelCard id="milestone-edit" title={heading} step={content ? "confirm" : "edit"} testId="milestone-edit">
      {frozen.drifted && <MovedOn noun="節目" phase={command.phase} onRebase={() => { if (command.locked) return; command.reset(); frozen.rebase(); if (action !== "cancel") setContent(null); }} />}
      {milestone.status !== "active" && <p className="lp2-notice lp2-warn">この節目は取消済みのため、変更できません。</p>}
      {retired && <p className="lp2-hint">目標は使用終了していますが、既存の節目の訂正・取消はできます。目標の使用終了は取り消されません。</p>}
      {action === "correct" && (
        <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
          <MilestoneInputs id="milestone-edit" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} />
          <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
        </form>
      )}
      {action === "state" && (
        <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
          <Choices id="milestone-set-state" legend="到達" options={stateOptions} value={state} onChange={setState} disabled={command.locked} />
          {state === "reached" && (
            <DateChoiceField id="milestone-set-reached" legend="到達日" knownLabel="日付を指定" openLabel="到達日は不明" value={reached} onChange={setReached} error={errors.reached} disabled={command.locked} today={page.today} />
          )}
          <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
        </form>
      )}
      {content && (action === "cancel" ? (
        <ConfirmStep caption="取消の前と後" locked={command.locked} disabled={command.locked || blocked} danger sendLabel="節目を取消する" onSend={send} onBack={page.close} backLabel="やめる"
          rows={[{ label: "節目", before: `${milestone.title}（${reachedText(milestone)}）`, after: "取消済み（履歴に残ります）", changed: true }]}
          status={status} effects={<p>記録は消さずに取消済みとして残します。{independence}</p>} />
      ) : (
        <ConfirmStep caption="変更前と変更後" rows={milestoneDiffRows(original, content).filter(row => action !== "state" || row.label === "状態")} locked={command.locked} disabled={command.locked || blocked} sendLabel={action === "state" ? "この状態にする" : "この内容で訂正"} onSend={send}
          onBack={() => { command.reset(); setContent(null); }} status={status}
          effects={<p>{independence}{original.state === "reached" && content.state === "open" ? "未到達に戻すと、到達日は記録から外れます。" : ""}</p>} />
      ))}
    </PanelCard>
  );
}
