"use client";

import { useState, type ReactNode } from "react";
import type { AppSnapshot, Deadline, Task } from "../contracts/domain";
import { dependencyImpact, unmetPrerequisites, waivedLabel, waivedPrerequisites, type Procedure, type ProcedureState } from "../contracts/dependencies";
import type { LifeCommand } from "./LifestylePages";

type Props = { snapshot: AppSnapshot; disabled: boolean; onCommand: LifeCommand };
const states: Record<ProcedureState, string> = { preparing: "準備", submitted: "提出済み", waiting: "待ち", returned: "差戻し", confirmed: "確認済み" };
const counterpart = { unknown: "不明・未確認", received: "受領を本人確認", confirmed: "結果を本人確認" };
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="lp-field"><span>{label}</span>{children}</label>; }
function TaskChoices({ tasks, selected, setSelected, exclude }: { tasks: Task[]; selected: string[]; setSelected: (ids: string[]) => void; exclude?: string }) {
  return <div>{tasks.filter(task => !task.deleted_at && task.id !== exclude).map(task => <label className="lp-checkbox" key={task.id}><input type="checkbox" checked={selected.includes(task.id)} onChange={() => setSelected(selected.includes(task.id) ? selected.filter(id => id !== task.id) : [...selected, task.id])} />{task.title}（{task.state === "completed" ? "完了" : task.state === "skipped" ? "見送り" : task.state === "missed" ? "未実施" : "未完了"}）</label>)}</div>;
}
function DependencyEditor({ task, snapshot, disabled, onCommand }: Props & { task: Task }) {
  const [ids, setIds] = useState(task.prerequisite_ids ?? []);
  const waiting = unmetPrerequisites(snapshot.state, task), waived = waivedPrerequisites(snapshot.state, task);
  return <details className="lp-planning-details"><summary>{task.title} · {waiting.length ? `前提待ち ${waiting.length}件` : "前提待ちなし"}{task.state === "completed" ? " · 完了記録あり" : task.planned_start ? " · 採用済み予定あり" : ""}</summary>
    {waiting.length > 0 && <p className="lp-muted">未完了の前提: {waiting.map(item => item.title).join("、")}。採用済み予定・完了記録は保持し、次の配置・完了時に確認します。</p>}
    {waived.length > 0 && <p className="lp-muted">{waived.map(waivedLabel).join("、")}。前提の状態は完了に変えず、待ちだけを解除しています。</p>}
    <form className="lp-form" onSubmit={event => { event.preventDefault(); onCommand("task.dependencies", { id: task.id, prerequisite_ids: ids, input_revision: snapshot.state.revision }, task.version); }}><fieldset disabled={disabled} className="lp-modal-fieldset"><legend>前提タスク（完了・見送り・未実施で待ちを解除）</legend><TaskChoices tasks={snapshot.state.tasks} selected={ids} setSelected={setIds} exclude={task.id} /><p className="lp-muted">自己参照・循環は保存できません。未完了に戻した前提は再び待ちの理由になります。</p><button className="lp-button small">前提を保存</button></fieldset></form>
    <p className="lp-muted">このタスクの訂正・削除による影響: {dependencyImpact(snapshot.state, task.id) || "関連する前提・手続きなし"}</p>
  </details>;
}
export function DependenciesPanel(props: Props) {
  return <section className="lp-panel"><h2>前提関係と影響</h2><p className="lp-muted">実行可能・待ちは前提の完了・見送り・未実施から表示します（前提自身の状態は変えず、取消は待ちのまま）。前提の変更で保存済み予定・完了や手続き状態は自動変更しません。参照されるタスクの削除は、関連を外すまで止めます。</p>{props.snapshot.state.tasks.filter(task => !task.deleted_at).map(task => <DependencyEditor key={`${task.id}:${task.version}`} {...props} task={task} />)}</section>;
}
function ProcedureForm({ item, snapshot, disabled, onCommand, close }: Props & { item?: Procedure; close: () => void }) {
  const [title, setTitle] = useState(item?.title ?? "");
  const [state, setState] = useState<ProcedureState>(item?.state ?? "preparing");
  const [ids, setIds] = useState(item?.task_ids ?? []);
  const [deadlineKind, setDeadlineKind] = useState<Deadline["kind"]>(item?.deadline.kind ?? "unknown");
  const [deadlineValue, setDeadlineValue] = useState(item && "value" in item.deadline ? item.deadline.value : "");
  const [deadlineZone, setDeadlineZone] = useState(item?.deadline_timezone ?? snapshot.state.timezone);
  const [evidence, setEvidence] = useState(item?.deadline_evidence ?? "");
  const [confirmedOn, setConfirmedOn] = useState(item?.evidence_confirmed_on ?? "");
  const [source, setSource] = useState(item?.guidance_source ?? "");
  const [documents, setDocuments] = useState(item?.required_documents ?? "");
  const [next, setNext] = useState(item?.next_action ?? "");
  const [recipient, setRecipient] = useState<Procedure["counterpart_status"]>(item?.counterpart_status ?? "unknown");
  const [note, setNote] = useState("");
  const known = deadlineKind === "date" || deadlineKind === "instant";
  return <form className="lp-form" onSubmit={event => {
    event.preventDefault();
    const deadline: Deadline = known ? { kind: deadlineKind, value: deadlineValue } : { kind: deadlineKind };
    onCommand(item ? "procedure.edit" : "procedure.add", { ...(item ? { id: item.id, event_note: note || null } : {}), title, state, task_ids: ids, deadline,
      deadline_timezone: deadlineZone, deadline_evidence: evidence || null, evidence_confirmed_on: confirmedOn || null, guidance_source: source || null,
      required_documents: documents || null, next_action: next || null, counterpart_status: recipient }, item?.version, close);
  }}><fieldset disabled={disabled} className="lp-modal-fieldset"><Field label="手続き名"><input required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} /></Field>
    <div className="lp-form-grid"><Field label="手続きの状態"><select value={state} onChange={event => setState(event.target.value as ProcedureState)}>{Object.entries(states).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field><Field label="相手先の確認状況"><select value={recipient} onChange={event => setRecipient(event.target.value as Procedure["counterpart_status"])}>{Object.entries(counterpart).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field></div>
    <p className="lp-muted">提出は受理・結果確認と別です。準備タスクがすべて完了しても、この状態は本人が変更するまで維持します。</p>
    <Field label="案内元"><input maxLength={10000} value={source} onChange={event => setSource(event.target.value)} /></Field><Field label="必要書類"><textarea maxLength={10000} value={documents} onChange={event => setDocuments(event.target.value)} /></Field>
    <Field label="次の行動（差戻し時は必須）"><textarea required={state === "returned"} maxLength={10000} value={next} onChange={event => setNext(event.target.value)} /></Field>
    <Field label="手続きの期限"><select value={deadlineKind} onChange={event => { setDeadlineKind(event.target.value as Deadline["kind"]); setDeadlineValue(""); }}><option value="unknown">不明</option><option value="none">なし（本人確認）</option><option value="date">日付</option><option value="instant">日時</option></select></Field>
    {known && <Field label={deadlineKind === "date" ? "手続きの期限日" : "手続きの期限日時（オフセット付き）"}><input required type={deadlineKind === "date" ? "date" : "text"} value={deadlineValue} onChange={event => setDeadlineValue(event.target.value)} placeholder="2026-10-31T17:00:00+09:00" /></Field>}
    <Field label="期限のタイムゾーン"><input required maxLength={100} value={deadlineZone} onChange={event => setDeadlineZone(event.target.value)} /></Field>
    <div className="lp-form-grid"><Field label="期限の根拠"><textarea required={known} maxLength={10000} value={evidence} onChange={event => setEvidence(event.target.value)} /></Field><Field label="根拠を確認した日"><input required={known} type="date" value={confirmedOn} onChange={event => setConfirmedOn(event.target.value)} /></Field></div>
    <p className="lp-muted">期限は案内などを本人が確認して入力してください。</p><fieldset><legend>関連する共通タスク</legend><TaskChoices tasks={snapshot.state.tasks} selected={ids} setSelected={setIds} /></fieldset>
    {item && <Field label="変更・確認の記録"><textarea maxLength={10000} value={note} onChange={event => setNote(event.target.value)} /></Field>}
    <div className="lp-inline-actions"><button className="lp-button" disabled={!title.trim() || (state === "returned" && !next.trim()) || (known && (!evidence.trim() || !confirmedOn))}>手続きを保存</button><button className="lp-text-button" type="button" onClick={close}>戻る</button></div>
  </fieldset></form>;
}
export function ProceduresPage(props: Props) {
  const [editing, setEditing] = useState<string | null | "new">(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const { snapshot, disabled, onCommand } = props;
  const items = snapshot.state.procedures ?? [];
  return <section className="lp-panel"><h2>手続きの準備・提出・確認</h2><p className="lp-muted">状態は本人の確認で記録します。提出先への送信は行いません。</p><button className="lp-button secondary" disabled={disabled || editing !== null} onClick={() => setEditing("new")}>手続きを追加</button>
    {editing === "new" && <ProcedureForm {...props} close={() => setEditing(null)} />}
    {items.filter(item => !item.deleted_at).map(item => <article className="lp-life-row" key={item.id}><div><h3>{item.title}</h3><p>{states[item.state]} · 相手先: {counterpart[item.counterpart_status]}</p><p>期限: {"value" in item.deadline ? `${item.deadline.value} (${item.deadline_timezone})` : item.deadline.kind === "none" ? "なし（本人確認）" : "不明"} · 根拠: {item.deadline_evidence ?? "未記録"} · 確認日: {item.evidence_confirmed_on ?? "未記録"}</p><p>案内元: {item.guidance_source ?? "未記録"} · 必要書類: {item.required_documents ?? "未記録"}</p><p>次の行動: {item.next_action ?? "未記録"}</p>
      <p>関連タスク: {item.task_ids.map(id => snapshot.state.tasks.find(task => task.id === id)?.title ?? "不明").join("、") || "なし"}</p>
      {item.task_ids.flatMap(id => { const task = snapshot.state.tasks.find(value => value.id === id); return task ? unmetPrerequisites(snapshot.state, task).map(value => `${task.title}: ${value.title}`) : []; }).map((text, index) => <p className="lp-muted" key={index}>関連タスクの前提待ち: {text}</p>)}
      <details><summary>本人確認の履歴</summary>{item.events.map((event, index) => <p key={index}>{event.at} · {states[event.state]} · 相手先: {counterpart[event.counterpart_status]} · 次: {event.next_action ?? "未記録"} · 期限: {"value" in event.deadline ? event.deadline.value : event.deadline.kind === "none" ? "なし" : "不明"} ({event.deadline_timezone}) · 根拠: {event.deadline_evidence ?? "未記録"} · 確認日: {event.evidence_confirmed_on ?? "未記録"} · {event.note ?? ""}</p>)}</details>
      {editing === item.id ? <ProcedureForm key={`${item.id}:${item.version}`} {...props} item={item} close={() => setEditing(null)} /> : <button className="lp-text-button" disabled={disabled || editing !== null} onClick={() => setEditing(item.id)}>手続きを編集・状態を確認</button>}
      {deleting === item.id ? <span className="lp-confirm-inline">関連タスクは残して手続きをごみ箱へ移します。<button className="lp-button small" disabled={disabled} onClick={() => onCommand("procedure.delete", { id: item.id }, item.version, () => setDeleting(null))}>確認して削除</button><button className="lp-text-button" disabled={disabled} onClick={() => setDeleting(null)}>戻る</button></span> : <button className="lp-text-button danger-text" disabled={disabled} onClick={() => setDeleting(item.id)}>手続きを削除</button>}
    </div></article>)}
    <details><summary>手続きのごみ箱</summary>{items.filter(item => item.deleted_at).map(item => <article key={item.id}><p>{item.title} · 共通タスクの関連を外して復元します</p><button className="lp-text-button" disabled={disabled} onClick={() => onCommand("procedure.restore", { id: item.id }, item.version)}>手続きを復元</button>{deleting === item.id ? <><span>手続きと本人確認履歴を完全削除します。</span><button className="lp-text-button danger-text" disabled={disabled} onClick={() => onCommand("procedure.purge", { id: item.id }, item.version, () => setDeleting(null))}>確認して完全削除</button></> : <button className="lp-text-button danger-text" disabled={disabled} onClick={() => setDeleting(item.id)}>手続きを完全削除</button>}</article>)}</details>
  </section>;
}
