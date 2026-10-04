"use client";

import { useState } from "react";
import { emptyNutritionTargets, mealSources, type Lifestyle, type NutritionTargets } from "../contracts/lifestyle";
import { foodGroups, nutrients, validNutritionAnchor, type NutritionPeriod, type summarizeNutrition } from "../contracts/nutrition";
import type { LifeCommand } from "./LifestylePages";

function TargetForm({ targets, disabled, command, revision, onSaved }: { targets?: NutritionTargets; disabled: boolean; command: LifeCommand; revision: number; onSaved: () => void }) {
  const [values, setValues] = useState(() => Object.fromEntries(nutrients.map(n => [n.key, String(targets?.[n.key] ?? "")])));
  const [error, setError] = useState("");
  // Pin the view on opening this editor; any intervening lifestyle update must be reviewed.
  const [expectedRevision] = useState(revision);
  return <form className="lp-form" onSubmit={e => {
    e.preventDefault();
    const invalid = nutrients.find(n => values[n.key] !== "" && (!values[n.key].trim() || !Number.isFinite(Number(values[n.key])) || Number(values[n.key]) < 0 || Number(values[n.key]) > n.max));
    if (invalid) { setError(`${invalid.label}の目標は0〜${invalid.max}${invalid.unit}の数値で入力してください。`); return; }
    setError("");
    command("nutrition.targets.save", Object.fromEntries(nutrients.map(n => [n.key, values[n.key] === "" ? null : Number(values[n.key])])), expectedRevision, onSaved);
  }}><fieldset className="lp-modal-fieldset" disabled={disabled}>
    <p className="lp-muted">本人が選んだ1日あたりの目標です。空欄で目標を解除できます。</p>
    <div className="lp-form-grid">{nutrients.map(n => <label className="lp-field" key={n.key}><span>{`${n.label}の1日目標（${n.unit}・任意）`}</span><input type="number" min="0" max={n.max} step="any" value={values[n.key]} onChange={e => setValues({ ...values, [n.key]: e.target.value })} /></label>)}</div>
    {error && <p role="alert">{error}</p>}
    <button className="lp-button small">栄養目標を保存</button>
  </fieldset></form>;
}

export function NutritionReview({ life, range, summary, anchor, period, onAnchor, onPeriod, disabled, command, revision }: { life: Lifestyle; range: { start: string; end: string; days: number }; summary: ReturnType<typeof summarizeNutrition>; anchor: string; period: NutritionPeriod; onAnchor: (date: string) => void; onPeriod: (period: NutritionPeriod) => void; disabled: boolean; command: LifeCommand; revision: number }) {
  const [editingTargets, setEditingTargets] = useState(false);
  return <><div className="lp-form-grid"><label className="lp-field"><span>栄養の集計期間</span><select value={period} onChange={e => onPeriod(e.target.value as NutritionPeriod)}><option value="day">日</option><option value="week">週（月曜から日曜）</option><option value="month">月</option></select></label>
    {period === "month" ? <label className="lp-field"><span>食事の表示月</span><input required type="month" min="0001-01" max="9999-12" value={anchor.slice(0, 7)} onChange={e => { const value = `${e.target.value}-01`; if (validNutritionAnchor(value)) onAnchor(value); }} /></label> : <label className="lp-field"><span>食事の基準日</span><input required type="date" min="0001-01-01" max="9999-12-31" value={anchor} onChange={e => { if (validNutritionAnchor(e.target.value)) onAnchor(e.target.value); }} /></label>}</div>
    <p>{range.start}〜{range.end}（{range.days}日間）</p>
    <div className="lp-life-summary"><p>食事実績 {summary.eaten.length}件 · 食事予定 {summary.planned}件 · 食事実績の記録がない日 {summary.unrecordedDays}日</p>
      <p>{Object.entries(mealSources).map(([key, label]) => `${label} ${summary.eaten.filter(m => m.source === key).length}件`).join(" / ")}</p>
      <p>{Object.entries(foodGroups).map(([key, label]) => `${label} ${summary.eaten.filter(m => m.tags.includes(key)).length}件`).join(" / ")}</p>
      {summary.values.map(n => <div key={n.key} className="lp-life-row"><strong>{n.label} {n.total === null ? "未記録" : `${n.total.toLocaleString("ja-JP", { maximumFractionDigits: 3 })}${n.unit}`}</strong><p>記録 {n.recorded}件 / 対象食数 {summary.eaten.length}件 · 欠測 {n.missing}件</p><p>{n.target === null ? "目標未設定" : `期間目標 ${n.target.toLocaleString("ja-JP", { maximumFractionDigits: 3 })}${n.unit}${n.total === null ? "・比較する記録なし" : `・記録分との差 ${(n.total - n.target).toLocaleString("ja-JP", { maximumFractionDigits: 3, signDisplay: "always" })}${n.unit}`}`}</p>{(n.missing > 0 || summary.unrecordedDays > 0) && <small>欠測または実績の未記録日あり。合計・比較は記録分だけです。</small>}</div>)}
      <p className="lp-muted">未記録の食事や栄養値は0摂取として扱いません。期間目標は本人の1日目標×対象日数です。記録分の比較だけで目標達成を判断しません。</p>
    </div>
    <button className="lp-text-button" disabled={disabled} onClick={() => setEditingTargets(!editingTargets)}>{editingTargets ? "目標の編集を閉じる" : "栄養目標を設定"}</button>
    {editingTargets && <TargetForm key={JSON.stringify(life.nutrition_targets ?? emptyNutritionTargets())} targets={life.nutrition_targets} disabled={disabled} command={command} revision={revision} onSaved={() => setEditingTargets(false)} />}
  </>;
}
