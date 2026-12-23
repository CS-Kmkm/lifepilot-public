"use client";
import { useState, type FormEvent } from "react";
import { applyDepthPreset, areaImpact, areas, coreSections, depthOf, depthPresets, isAreaVisible, managementSections, recordingDepths, withAreaDepth, type Area, type CoreSection, type DepthPreset, type ManagementSection, type RecordingDepth, type SettingsConfig, type SettingsView as SettingsDto } from "@/contracts/lp2-settings";
import { AfterLoad, LoadState } from "../detail";
import { HeadingHelp } from "../HeadingHelp";
import { CommandStatus } from "../fields";
import { useCommand, useLoad } from "../hooks";
import { areaLabels } from "../model";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { useFreshRead } from "../wardrobe/hooks";
import { AiPermissionsPanel } from "./AiPermissionsPanel";
import { AiWorkerPanel } from "./AiWorkerPanel";
import { BackupPanel } from "./BackupPanel";

const settingLabels: Record<keyof SettingsConfig,string> = {domain_order:"領域の表示順",visible_domains:"表示する領域",pinned_domains:"固定した領域",recording_depth:"記録の深さ",hidden_management:"メニューから隠した画面",home_health:"健康情報をホームに表示",home_work:"仕事情報をホームに表示",search_health:"健康情報を検索に表示",search_work:"仕事情報を検索に表示",external_ai_health:"健康情報の外部AI利用",external_ai_work:"仕事情報の外部AI利用"};
const depthLabels: Record<RecordingDepth,string> = {off:"使わない",auto_only:"自動取得だけ",diff_only:"差分だけ",detailed:"詳しく"};
const sectionLabels: Record<ManagementSection,string> = {time:"時間",reviews:"振り返り",goals:"目標",procedures:"手続き",projects:"プロジェクト・文脈",products:"品目の整理"};
const coreLabels: Record<CoreSection,string> = {home:"ホーム",records:"記録",review_queue:"確認待ち",settings:"表示と許可"};
const presetLabels: Record<DepthPreset,string> = {standard:"標準（すべて詳しく）",recommended:"おすすめの省力プリセット"};
/** The preset's depths in words, grouped by depth, e.g. 「食事・運動：差分だけ」. */
const presetText = (preset: DepthPreset) => recordingDepths.flatMap(depth => { const named = areas.filter(area => depthPresets[preset][area] === depth); return named.length ? [`${named.map(area => areaLabels[area]).join("・")}：${depthLabels[depth]}`] : []; }).join("、");
/**
 * What 差分だけ folds behind 「詳しく入力」 in each area's own entry forms (#231 B08), as implemented: name, time and
 * quantity stay open. 日用品 has no entry form of its own (purchases and stock have no depth), only the activity form
 * opened for it. Keep in step with the DepthDetails of the forms (tests/lp2/depth-forms.test.ts).
 */
const foldedFields: Record<Area,string> = {food:"献立・栄養・メモ・残量確認との前後",sleep:"睡眠の質・メモ",exercise:"領域・メモ",household:"活動の入力の領域（購入・在庫の入力は変わりません）",chores:"場所・メモ・消耗品",wardrobe:"種類・メモ・関連する記録",work:"活動のほかの領域",learning:"活動のほかの領域"};
/** Areas with rows of their own on Home (今日やること): only chores. The rest of Home lists records across areas, whatever the depth. */
const homeAreas: readonly Area[] = ["chores"];
const formText = (area: Area, form: "full" | "collapsed") => form === "full" ? "すべての項目" : `${foldedFields[area]}を「詳しく入力」に`;
function settingText(config: SettingsConfig, key: keyof SettingsConfig): string {
  if (key === "recording_depth") return config.domain_order.map(area => `${areaLabels[area]} ${depthLabels[depthOf(config, area)]}`).join("・");
  if (key === "hidden_management") return config.hidden_management.map(section => sectionLabels[section]).join("・") || "なし";
  const value = config[key];
  return Array.isArray(value) ? value.map(d => areaLabels[d as Area]).join("・") : value ? "有効" : "無効";
}
export function SettingsView() {
  const load = useLoad<SettingsDto>("/api/lp2/settings");
  return <div className="lp2-stack"><h1>表示と許可</h1><p>初期設定では全領域を記録の深さ「詳しく」で表示し、健康・仕事の情報をホームと検索に表示します。外部AIへの許可は初期状態で無効です。</p><LoadState outcome={load.current} noun="設定" onReload={load.reload} back="/settings">{view => <Editor initial={view}/>}</LoadState><AfterLoad settled={load.current !== null}><AiPermissionsPanel/><AiWorkerPanel/><BackupPanel/></AfterLoad></div>;
}
function Editor({ initial }: { initial: SettingsDto }) {
  const [base, setBase] = useState(initial), [draft, setDraft] = useState(initial.config), [latest, setLatest] = useState<SettingsDto | null>(null), [problem, setProblem] = useState(""), [saved, setSaved] = useState(false);
  const command = useCommand(), reads = useFreshRead(), dirty = JSON.stringify(base.config) !== JSON.stringify(draft), locked = command.locked || reads.busy;
  useUnsaved(dirty);
  const change = (next: SettingsConfig) => { setDraft(next); setProblem(""); setSaved(false); command.reset(); };
  const compare = async () => {
    const result = await reads.run(read => read<SettingsDto>("/api/lp2/settings", "最新の設定"));
    if (result?.ok) setLatest(result.value); else if (result) setProblem(result.message);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault(); if (locked || !dirty) return;
    const result = await reads.run(read => read<SettingsDto>("/api/lp2/settings", "最新の設定"));
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    if (result.value.revision !== base.revision) { setLatest(result.value); setProblem("別の画面で設定が変更されました。入力は残っています。最新の設定を比べてから保存してください。"); return; }
    command.reset(); void command.send("settings.save", key => ({ operation_key: key, expected_revision: base.revision, config: draft }), () => {
      const next = { id: result.value.id, revision: base.revision + 1, config: draft }; setBase(next); setSaved(true); setLatest(null);
      window.dispatchEvent(new Event("lp2-settings-changed"));
    });
  };
  // 「メニューに表示」 is 使わない and back: unchecked is 使わない, checked again returns the area to its last depth.
  const toggleDomain = (domain: Area) => change(withAreaDepth(draft, domain, isAreaVisible(draft, domain) ? "off" : draft.recording_depth[domain]));
  const move = (index: number, delta: number) => { const next = [...draft.domain_order], target = index + delta; [next[index], next[target]] = [next[target], next[index]]; change({ ...draft, domain_order: next }); };
  // Kept in managementSections order, so hiding and showing again leaves the configuration as it was.
  const toggleSection = (section: ManagementSection) => change({ ...draft, hidden_management: managementSections.filter(s => s === section ? !draft.hidden_management.includes(s) : draft.hidden_management.includes(s)) });
  return <form className="lp2-card lp2-stack" onSubmit={submit}><fieldset disabled={locked} className="lp2-stack"><legend>領域の表示順・固定・記録の深さ</legend><p>固定は最大2件。メニューの表示と入力のしかただけを変え、元の記録や分類、検索・書き出し・集計は変更しません。</p>
      <HeadingHelp id="depth-help-title" title="記録の深さ" name="記録の深さ" topic="意味" level={3} testId="depth-help"><ul className="lp2-list"><li>使わない：メニュー・ホーム・「＋」から外します。URL・検索・書き出しと既存の記録はそのままです。</li><li>自動取得だけ：「＋」から外します。手入力はその領域の画面でできます。</li><li>差分だけ：入力画面で、名前・時刻・量のほかの項目を「詳しく入力」にまとめます。まとめた項目も入力でき、保存されます。</li><li>詳しく：すべての項目を最初から表示します（これまでと同じ）。</li></ul></HeadingHelp>
      {draft.domain_order.map((domain, index) => <div key={domain} className="lp2-actions"><label><input type="checkbox" checked={isAreaVisible(draft, domain)} onChange={() => toggleDomain(domain)}/>{areaLabels[domain]}をメニューに表示</label><label>{areaLabels[domain]}の記録の深さ <select value={depthOf(draft, domain)} onChange={event => change(withAreaDepth(draft, domain, event.target.value as RecordingDepth))}>{recordingDepths.map(depth => <option key={depth} value={depth}>{depthLabels[depth]}</option>)}</select></label><label><input type="checkbox" checked={draft.pinned_domains.includes(domain)} disabled={!isAreaVisible(draft, domain) || (!draft.pinned_domains.includes(domain) && draft.pinned_domains.length >= 2)} onChange={() => change({ ...draft, pinned_domains: draft.pinned_domains.includes(domain) ? draft.pinned_domains.filter(d => d !== domain) : [...draft.pinned_domains, domain] })}/>{areaLabels[domain]}を固定</label><button type="button" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`${areaLabels[domain]}を上へ`}>↑</button><button type="button" disabled={index === areas.length - 1} onClick={() => move(index, 1)} aria-label={`${areaLabels[domain]}を下へ`}>↓</button></div>)}</fieldset>
    <fieldset disabled={locked} className="lp2-stack"><legend>記録の深さのプリセット</legend><p>選ぶと全領域の記録の深さを入れ替えます。下の表で見え方を確かめ、「設定を保存」を押すまで反映されません。表示順と、ホーム・検索・外部AIの設定は変わりません。「使わない」になる領域は固定も外れます。</p>{(Object.keys(depthPresets) as DepthPreset[]).map(preset => <div key={preset} className="lp2-stack lp2-stack-tight"><button type="button" className="lp2-button" onClick={() => change(applyDepthPreset(draft, preset))}>{presetLabels[preset]}を選ぶ</button><p className="lp2-hint">{presetText(preset)}</p></div>)}</fieldset>
    <div className="lp2-table-wrap" tabIndex={0} role="region" aria-labelledby="depth-preview-caption"><table className="lp2-table" aria-describedby="depth-preview-hint"><caption id="depth-preview-caption">保存したときの見え方</caption><thead><tr><th scope="col">領域</th><th scope="col">記録の深さ</th><th scope="col">メニュー</th><th scope="col">ホーム</th><th scope="col">「＋」</th><th scope="col">入力画面</th></tr></thead><tbody>{draft.domain_order.map(domain => { const impact = areaImpact(draft, domain), changed = depthOf(draft, domain) !== depthOf(base.config, domain); return <tr key={domain}><th scope="row">{areaLabels[domain]}</th><td>{depthLabels[depthOf(draft, domain)]}{changed && `（いまは${depthLabels[depthOf(base.config, domain)]}）`}</td><td>{impact.menu ? "表示" : "出さない"}</td><td>{!impact.home ? "出さない" : homeAreas.includes(domain) ? "今日やることに表示" : "領域の欄なし"}</td><td>{impact.quickAdd ? "表示" : "出さない"}</td><td>{impact.form ? formText(domain, impact.form) : "メニューからは開かない（URLでは開けます）"}</td></tr>; })}</tbody></table></div>
    <p id="depth-preview-hint" className="lp2-hint">記録・検索・書き出しと領域をまたぐ集計は、どの深さでも同じです。{draft.hidden_management.length > 0 && `メニューから隠す画面：${draft.hidden_management.map(section => sectionLabels[section]).join("・")}。`}</p>
    <fieldset disabled={locked} className="lp2-stack"><legend>メニューに出す画面</legend><p>外した画面はメニューから消えるだけで、URLや検索からは開けます。記録は変わりません。お金・在庫・タスクは常に表示します。</p>{coreSections.map(section => <label key={section}><input type="checkbox" checked readOnly disabled/>{coreLabels[section]}（常に表示）</label>)}<p className="lp2-hint">ホーム・記録・確認待ち・表示と許可は隠せません。隠した画面や領域をここから元に戻せるようにするためです。</p>{managementSections.map(section => <label key={section}><input type="checkbox" checked={!draft.hidden_management.includes(section)} onChange={() => toggleSection(section)}/>{sectionLabels[section]}をメニューに表示</label>)}</fieldset>
    <fieldset disabled={locked} className="lp2-stack"><legend>アプリ内の表示</legend><p>健康には食事・睡眠・運動・体調を含みます。非表示にした情報は混在する記録ごと隠れます。専門画面からは引き続き確認できます。</p>{([['home_health','健康情報をホームに表示'],['home_work','仕事情報をホームに表示'],['search_health','健康情報を検索に表示'],['search_work','仕事情報を検索に表示']] as const).map(([key,label]) => <label key={key}><input type="checkbox" checked={draft[key]} onChange={() => change({ ...draft, [key]: !draft[key] })}/>{label}</label>)}</fieldset>
    <fieldset disabled={locked} className="lp2-stack"><legend>外部AIへの許可</legend><p>アプリ内の表示とは独立した許可です。食事の画面から本人のPCのCodexへ相談するには、健康情報の外部AI利用と、下の「AIの相談の許可」の両方が要ります。仕事情報を外部AIへ送る機能はまだありません。復元時は両方とも無効に戻ります。</p>{([['external_ai_health','健康情報の外部AI利用を許可'],['external_ai_work','仕事情報の外部AI利用を許可']] as const).map(([key,label]) => <label key={key}><input type="checkbox" checked={draft[key]} onChange={() => change({ ...draft, [key]: !draft[key] })}/>{label}</label>)}</fieldset>
    {problem && <p role="alert">{problem}</p>}{latest && <div className="lp2-notice"><p>保存済み rev {latest.revision}：固定 {latest.config.pinned_domains.map(d=>areaLabels[d]).join('・') || 'なし'}、健康ホーム {latest.config.home_health?'表示':'非表示'}、仕事ホーム {latest.config.home_work?'表示':'非表示'}</p><details><summary>最新の設定をすべて確認</summary><dl>{(Object.keys(latest.config) as (keyof SettingsConfig)[]).map(key=><div key={key}><dt>{settingLabels[key]}</dt><dd>{settingText(latest.config,key)}</dd></div>)}</dl></details><button type="button" disabled={locked} onClick={() => { setBase(latest); setLatest(null); setProblem('最新の設定を基準にしました。入力内容を確認して保存してください。'); command.reset(); }}>現在の入力を残し、最新の設定を基準にする</button><button type="button" disabled={locked} onClick={() => { setBase(latest); setDraft(latest.config); setLatest(null); setProblem(''); command.reset(); }}>入力を破棄して最新の設定に戻す</button></div>}
    <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary" disabled={locked || !dirty}>設定を保存</button><button type="button" disabled={locked} onClick={() => void compare()}>最新の設定と比べる</button></div><CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()}/>{saved && <p role="status">設定を保存しました。</p>}<p className="lp2-hint">未保存の入力はこの画面にいる間だけ保持されます。</p><Link href="/home">ホームに戻る</Link>
  </form>;
}
