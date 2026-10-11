"use client";
import { useState } from "react";
import type { AppSnapshot } from "../contracts/domain";
import type { Goal, GoalMilestone } from "../contracts/goals";
const intentionLabels = { increase: "増やす", decrease: "減らす", maintain: "維持する", protect: "守る" };
export function GoalForm({ goal, milestone, isMilestone, tasks, disabled, onSave, onCancel }: { goal?: Goal; milestone?: GoalMilestone; isMilestone?: boolean; tasks: AppSnapshot["state"]["tasks"]; disabled: boolean; onSave: (payload: Record<string, unknown>) => void; onCancel: () => void }) {
  const initial = isMilestone ? milestone : goal;
  const [title, setTitle] = useState(initial?.title ?? ""), [target, setTarget] = useState(initial?.target_on ?? ""), [intention, setIntention] = useState(goal?.intention ?? "maintain"), [constraints, setConstraints] = useState(goal?.constraints ?? ""), [links, setLinks] = useState(initial?.task_ids ?? []);
  return <form className="lp-card" onSubmit={e => { e.preventDefault(); onSave({ title, target_on: target || null, task_ids: links, ...(!isMilestone ? { intention, constraints } : {}) }); }}><fieldset disabled={disabled}><legend>{isMilestone ? "節目" : "目標"}を{initial ? "編集" : "追加"}</legend><label className="lp-field">タイトル<input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label><label className="lp-field">目安の日付<input type="date" value={target} onChange={e => setTarget(e.target.value)} /></label>{!isMilestone && <><label className="lp-field">意図<select value={intention} onChange={e => setIntention(e.target.value as Goal["intention"])}>{Object.entries(intentionLabels).map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select></label><label className="lp-field">制約・守る条件<textarea maxLength={4000} value={constraints} onChange={e => setConstraints(e.target.value)} /></label></>}<fieldset><legend>既存タスクへリンク</legend>{tasks.map(t => <label key={t.id}><input type="checkbox" checked={links.includes(t.id)} onChange={e => setLinks(e.target.checked ? [...links, t.id] : links.filter(id => id !== t.id))} />{t.title}</label>)}</fieldset><button className="lp-button">保存</button><button type="button" onClick={onCancel}>戻る</button></fieldset></form>;
}
export function AttainmentForm({ title, attained, disabled, onSave, onCancel }: { title: string; attained: boolean; disabled: boolean; onSave: (attained: boolean, note: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState("");
  return <form className="lp-card" onSubmit={e => { e.preventDefault(); onSave(!attained, note); }}><fieldset disabled={disabled}><legend>「{title}」の{attained ? "達成確認を取り消す" : "達成を確認する"}</legend><p>関連タスクの状態は変更しません。</p><label className="lp-field">本人が確認した根拠・訂正理由<input required maxLength={200} value={note} onChange={e => setNote(e.target.value)} /></label><button className="lp-button">本人が確認して保存</button><button type="button" onClick={onCancel}>戻る</button></fieldset></form>;
}

