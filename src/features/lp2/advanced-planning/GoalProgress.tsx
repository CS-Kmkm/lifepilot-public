"use client";

import { useEffect, useState, type FormEvent } from "react";
import { MovedOn, RefreshProblem } from "../detail";
import { CommandStatus, Field } from "../fields";
import { useCommand, useLoad } from "../hooks";
import { confirmDiscard, useUnsaved } from "../Shell";
import type { GoalPage } from "./GoalDetailView";
import { buildProgress, draftFromProgress, progressCancelPayload, progressCorrectPayload, progressCreatePayload, progressDiffRows, type ProgressContent, type ProgressDraft } from "./goalDrafts";
import { ConfirmStep, EditActions, InlineLoad, NoteInput, PageFooter, PanelCard, TextInput, useFrozen } from "./parts";
import { amountText, childStatusLabels, listStatuses, progressListUrl, progressUrl, type GoalDetailDto, type GoalProgressDto, type ListStatus, type PlanningPage, type ProgressDetail } from "./planningApi";
import { usePages } from "./usePlanningPages";
import { dateText, type Errors } from "./values";

/** Progress observations: explicit amounts reached, each its own record, with their history. */
export function GoalProgress({ page }: { page: GoalPage }) {
  const goal = page.view.goal;
  const [status, setStatus] = useState<ListStatus>("active");
  const [unitText, setUnitText] = useState("");
  const [unit, setUnit] = useState<string | null>(null);
  const url = progressListUrl(goal.id, status, unit);
  const list = useLoad<PlanningPage<GoalProgressDto>>(url);
  const { reload } = list;
  useEffect(() => { if (page.generation) reload(); }, [page.generation, reload]);
  const panel = page.panel;
  const busy = panel !== null || !page.fresh;
  const applyUnit = (event: FormEvent) => { event.preventDefault(); setUnit(unitText.trim() || null); };
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="goal-progress-title" data-testid="goal-progress">
      <div className="lp2-ap-section-head">
        <h2 id="goal-progress-title">進捗</h2>
        {goal.status === "active" && <button type="button" id="progress-open-add" className="lp2-button" disabled={busy} onClick={() => page.open({ kind: "progress-add" }, "progress-open-add")}>進捗を記録</button>}
      </div>
      <p className="lp2-hint">その日に到達した量をそのまま記録します（前回からの差分ではありません）。分からない日は記録せず、0にはしません。</p>
      {panel?.kind === "progress-add" && <ProgressAdd page={page} />}
      {panel?.kind === "progress" && <ProgressEdit key={`${panel.id}-${panel.action}`} page={page} id={panel.id} action={panel.action} />}
      <form className="lp2-ap-filters" onSubmit={applyUnit} aria-label="進捗の表示条件">
        <Field id="progress-status" label="表示">
          <select id="progress-status" value={status} onChange={event => setStatus(event.target.value as ListStatus)}>
            {listStatuses.map(value => <option key={value} value={value}>{childStatusLabels[value]}</option>)}
          </select>
        </Field>
        <Field id="progress-unit" label="単位で絞り込む（空欄はすべて）">
          <input id="progress-unit" type="text" value={unitText} maxLength={40} onChange={event => setUnitText(event.target.value)} />
        </Field>
        <div><button type="submit" className="lp2-button">絞り込む</button></div>
      </form>
      <RefreshProblem problem={list.problem} noun="進捗" onReload={reload} />
      <InlineLoad outcome={list.current} noun="進捗" onReload={reload}>
        {first => <ProgressRows key={list.dataKey ?? url} first={first} url={url} page={page} />}
      </InlineLoad>
    </section>
  );
}

function ProgressRows({ first, url, page }: { first: PlanningPage<GoalProgressDto>; url: string; page: GoalPage }) {
  const pages = usePages(first, url);
  const goalUnit = page.view.goal.measure_unit, busy = page.panel !== null || !page.fresh;
  return (
    <div className="lp2-stack lp2-stack-tight">
      {pages.items.length ? (
        <ul className="lp2-ap-rows">
          {pages.items.map(item => (
            <li key={item.id} className="lp2-ap-row" data-status={item.status} data-testid="progress-row" data-progress-id={item.id}>
              <p className="lp2-ap-row-title">{amountText(item.value, item.unit)} <span className="lp2-muted">（{dateText(item.recorded_on, "")}）</span></p>
              <p className="lp2-meta">
                {item.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
                {item.status === "active" && goalUnit !== null && item.unit !== goalUnit && <span className="lp2-badge lp2-badge-warn">目標の単位と違う（比較に使いません）</span>}
                {item.status === "active" && item.certainty !== "user_confirmed" && <span className="lp2-badge lp2-badge-warn">本人の確認なし（比較に使いません）</span>}
                {item.note && <span className="lp2-ap-note"> {item.note}</span>}
              </p>
              {item.status === "active" && (
                <div className="lp2-actions">
                  <button type="button" id={`progress-correct-${item.id}`} className="lp2-button lp2-quiet" disabled={busy} onClick={() => page.open({ kind: "progress", id: item.id, action: "correct" }, `progress-correct-${item.id}`)}>訂正<span className="lp2-visually-hidden">: {amountText(item.value, item.unit)}・{dateText(item.recorded_on, "")}</span></button>
                  <button type="button" id={`progress-cancel-${item.id}`} className="lp2-button lp2-quiet lp2-danger" disabled={busy} onClick={() => page.open({ kind: "progress", id: item.id, action: "cancel" }, `progress-cancel-${item.id}`)}>取消<span className="lp2-visually-hidden">: {amountText(item.value, item.unit)}・{dateText(item.recorded_on, "")}</span></button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="lp2-empty">この条件の進捗はありません。</p>}
      <PageFooter shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} noun="進捗" />
    </div>
  );
}

function ProgressInputs({ id, draft, onChange, errors, disabled, today }: { id: string; draft: ProgressDraft; onChange(next: ProgressDraft): void; errors: Errors; disabled: boolean; today: string }) {
  const set = (patch: Partial<ProgressDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack">
      <div className="lp2-field">
        <label htmlFor={`${id}-on`}>観測した日</label>
        <div className="lp2-ap-inline">
          <input id={`${id}-on`} type="date" value={draft.recordedOn} disabled={disabled} onChange={event => set({ recordedOn: event.target.value })} aria-invalid={!!errors.recordedOn} aria-describedby={errors.recordedOn ? `${id}-on-error` : undefined} />
          <button type="button" className="lp2-button lp2-quiet" disabled={disabled} onClick={() => set({ recordedOn: today })}>今日の日付を入れる</button>
        </div>
        {errors.recordedOn && <p id={`${id}-on-error`} className="lp2-error" role="alert">{errors.recordedOn}</p>}
      </div>
      <div className="lp2-row">
        <TextInput id={`${id}-value`} label="到達した量" value={draft.value} onChange={value => set({ value })} error={errors.value} disabled={disabled} inputMode="decimal" />
        <TextInput id={`${id}-unit`} label="単位" value={draft.unit} onChange={unit => set({ unit })} error={errors.unit} disabled={disabled} maxLength={40} />
      </div>
      <NoteInput id={`${id}-note`} value={draft.note} onChange={note => set({ note })} error={errors.note} disabled={disabled} />
    </div>
  );
}

const goalRefs = (view: GoalDetailDto) => view.refs;
function ProgressAdd({ page }: { page: GoalPage }) {
  const command = useCommand();
  const frozen = useFrozen(page.view, goalRefs), base = frozen.base, goalUnit = base.goal.measure_unit;
  const empty: ProgressDraft = { recordedOn: "", value: "", unit: goalUnit ?? "", note: "" };
  const [draft, setDraft] = useState(empty);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<ProgressContent | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(empty);
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || base.goal.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildProgress(draft, goalUnit, null);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const send = () => { if (content) void command.send("goal.progress.create", key => progressCreatePayload(key, base.goal.id, base.refs, content), () => page.finished("進捗を記録しました。比較は保存された内容で読み直しています。")); };
  return (
    <PanelCard id="progress-add" title={content ? "記録する進捗の確認" : "進捗を記録"} step={content ? "confirm" : "edit"} testId="progress-add">
      {frozen.drifted && <MovedOn noun="目標" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      {goalUnit === null && <p className="lp2-hint">目標の単位が未設定のため、この進捗は割合の比較には使いません。</p>}
      <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
        <ProgressInputs id="progress-add" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} />
        <EditActions submitLabel="内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
      </form>
      {content && (
        <ConfirmStep caption="記録する進捗" locked={command.locked} disabled={command.locked || blocked} sendLabel="この進捗を記録" onSend={send} onBack={() => { command.reset(); setContent(null); }}
          summary={[["観測した日", dateText(content.recorded_on, "")], ["到達した量", amountText(content.value, content.unit)], ["メモ", content.note || "（なし）"]]}
          status={<CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={page.reload} />}
          effects={<p>これまでの進捗には足さず、この日に到達した量として残します。目標量を超えても、目標は自動では達成になりません。</p>} />
      )}
    </PanelCard>
  );
}

/** Correction or cancellation of one observation, from the refs its own detail read returned (Goal and observation). */
function ProgressEdit({ page, id, action }: { page: GoalPage; id: string; action: "correct" | "cancel" }) {
  const detail = useLoad<ProgressDetail>(progressUrl(id));
  const { reload } = detail;
  useEffect(() => { if (page.generation) reload(); }, [page.generation, reload]);
  if (detail.current?.kind !== "ok") {
    return (
      <PanelCard id="progress-edit" title={action === "correct" ? "進捗を訂正" : "進捗を取消"} step="loading">
        <InlineLoad outcome={detail.current} noun="進捗" onReload={reload}>{() => null}</InlineLoad>
        <div className="lp2-actions"><button type="button" className="lp2-button lp2-quiet" onClick={page.close}>やめる</button></div>
      </PanelCard>
    );
  }
  return <ProgressEditor page={page} latest={detail.current.data} action={action} reload={() => { reload(); page.reload(); }} />;
}

function ProgressEditor({ page, latest, action, reload }: { page: GoalPage; latest: ProgressDetail; action: "correct" | "cancel"; reload(): void }) {
  const command = useCommand();
  const frozen = useFrozen(latest, value => value.refs), base = frozen.base, progress = base.progress, goalUnit = base.goal.measure_unit;
  const initial = draftFromProgress(progress);
  const original: ProgressContent = { recorded_on: progress.recorded_on, value: progress.value, unit: progress.unit, note: progress.note };
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [content, setContent] = useState<ProgressContent | null>(action === "cancel" ? original : null);
  const dirty = action === "correct" && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const blocked = (frozen.drifted && !command.locked) || progress.status !== "active";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildProgress(draft, goalUnit, progress.unit);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); command.reset(); setContent(built.value);
  };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const send = () => {
    if (action === "cancel") void command.send("goal.progress.cancel", key => progressCancelPayload(key, progress.id, base.refs), () => page.finished("進捗を取消しました。取消済みの進捗は「表示: 取消済み」で確認できます。"));
    else if (content) void command.send("goal.progress.correct", key => progressCorrectPayload(key, progress.id, base.refs, content), () => page.finished("進捗を訂正しました。"));
  };
  return (
    <PanelCard id="progress-edit" title={action === "cancel" ? "この進捗を取消しますか？" : content ? "訂正内容の確認" : "進捗を訂正"} step={content ? "confirm" : "edit"} testId="progress-edit">
      {frozen.drifted && <MovedOn noun="進捗" phase={command.phase} onRebase={() => { command.reset(); frozen.rebase(); }} />}
      {progress.status !== "active" && <p className="lp2-notice lp2-warn">この進捗は取消済みのため、変更できません。</p>}
      {action === "correct" && (
        <>
          {goalUnit !== null && progress.unit !== goalUnit && <p className="lp2-hint" data-testid="progress-old-unit">この進捗は以前の単位「{progress.unit}」で記録されています。その単位のまま訂正するか、目標の単位「{goalUnit}」に変えられます。</p>}
          <form className="lp2-stack" onSubmit={submit} noValidate hidden={!!content}>
            <ProgressInputs id="progress-edit" draft={draft} onChange={setDraft} errors={errors} disabled={command.locked} today={page.today} />
            <EditActions submitLabel="変更内容を確認" locked={command.locked} onCancel={() => { if (confirmDiscard(dirty)) page.close(); }} />
          </form>
        </>
      )}
      {content && (action === "cancel" ? (
        <ConfirmStep caption="取消の前と後" locked={command.locked} disabled={command.locked || blocked} danger sendLabel="進捗を取消する" onSend={send} onBack={page.close} backLabel="やめる"
          rows={[{ label: "進捗", before: `${amountText(progress.value, progress.unit)}（${dateText(progress.recorded_on, "")}）`, after: "取消済み（履歴に残り、比較には使いません）", changed: true }]}
          status={status} effects={<p>記録は消さずに取消済みとして残します。目標の状態は変わりません。</p>} />
      ) : (
        <ConfirmStep caption="訂正前と訂正後" rows={progressDiffRows(original, content)} locked={command.locked} disabled={command.locked || blocked} sendLabel="この内容で訂正" onSend={send}
          onBack={() => { command.reset(); setContent(null); }} status={status}
          effects={<p>同じ進捗を書き換えます。{goalUnit !== null && content.unit !== goalUnit ? "目標の単位と違う単位のため、比較には使いません。" : ""}</p>} />
      ))}
    </PanelCard>
  );
}
