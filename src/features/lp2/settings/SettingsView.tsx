"use client";
import { useState, type FormEvent } from "react";
import { areas, type Area, type SettingsConfig, type SettingsView as SettingsDto } from "@/contracts/lp2-settings";
import { LoadState } from "../detail";
import { CommandStatus } from "../fields";
import { useCommand, useLoad } from "../hooks";
import { areaLabels } from "../model";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { useFreshRead } from "../wardrobe/hooks";
import { AiPermissionsPanel } from "./AiPermissionsPanel";
import { AiWorkerPanel } from "./AiWorkerPanel";
import { BackupPanel } from "./BackupPanel";

const settingLabels: Record<keyof SettingsConfig,string> = {domain_order:"領域の表示順",visible_domains:"表示する領域",pinned_domains:"固定した領域",home_health:"健康情報をホームに表示",home_work:"仕事情報をホームに表示",search_health:"健康情報を検索に表示",search_work:"仕事情報を検索に表示",external_ai_health:"健康情報の外部AI利用",external_ai_work:"仕事情報の外部AI利用"};
export function SettingsView() {
  const load = useLoad<SettingsDto>("/api/lp2/settings");
  return <div className="lp2-stack"><h1>表示と許可の設定</h1><p>初期設定では全領域と健康・仕事の情報をホームと検索に表示します。外部AIへの許可は初期状態で無効です。</p><LoadState outcome={load.current} noun="設定" onReload={load.reload} back="/settings">{view => <Editor initial={view}/>}</LoadState><AiPermissionsPanel/><AiWorkerPanel/><BackupPanel/></div>;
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
  const toggleDomain = (domain: Area) => change({ ...draft, visible_domains: draft.visible_domains.includes(domain) ? draft.visible_domains.filter(d => d !== domain) : [...draft.visible_domains, domain], pinned_domains: draft.pinned_domains.filter(d => d !== domain) });
  const move = (index: number, delta: number) => { const next = [...draft.domain_order], target = index + delta; [next[index], next[target]] = [next[target], next[index]]; change({ ...draft, domain_order: next }); };
  return <form className="lp2-card lp2-stack" onSubmit={submit}><fieldset disabled={locked} className="lp2-stack"><legend>領域の表示順・固定</legend><p>固定は最大2件。メニューの表示だけを変え、元の記録や分類は変更しません。</p>{draft.domain_order.map((domain, index) => <div key={domain} className="lp2-actions"><label><input type="checkbox" checked={draft.visible_domains.includes(domain)} onChange={() => toggleDomain(domain)}/>{areaLabels[domain]}をメニューに表示</label><label><input type="checkbox" checked={draft.pinned_domains.includes(domain)} disabled={!draft.visible_domains.includes(domain) || (!draft.pinned_domains.includes(domain) && draft.pinned_domains.length >= 2)} onChange={() => change({ ...draft, pinned_domains: draft.pinned_domains.includes(domain) ? draft.pinned_domains.filter(d => d !== domain) : [...draft.pinned_domains, domain] })}/>{areaLabels[domain]}を固定</label><button type="button" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`${areaLabels[domain]}を上へ`}>↑</button><button type="button" disabled={index === areas.length - 1} onClick={() => move(index, 1)} aria-label={`${areaLabels[domain]}を下へ`}>↓</button></div>)}</fieldset>
    <fieldset disabled={locked} className="lp2-stack"><legend>アプリ内の表示</legend><p>健康には食事・睡眠・運動・体調を含みます。非表示にした情報は混在する記録ごと隠れます。専門画面からは引き続き確認できます。</p>{([['home_health','健康情報をホームに表示'],['home_work','仕事情報をホームに表示'],['search_health','健康情報を検索に表示'],['search_work','仕事情報を検索に表示']] as const).map(([key,label]) => <label key={key}><input type="checkbox" checked={draft[key]} onChange={() => change({ ...draft, [key]: !draft[key] })}/>{label}</label>)}</fieldset>
    <fieldset disabled={locked} className="lp2-stack"><legend>外部AIへの許可</legend><p>アプリ内の表示とは独立した許可です。食事の画面から本人のPCのCodexへ相談するには、健康情報の外部AI利用と、下の「AIの相談の許可」の両方が要ります。仕事情報を外部AIへ送る機能はまだありません。復元時は両方とも無効に戻ります。</p>{([['external_ai_health','健康情報の外部AI利用を許可'],['external_ai_work','仕事情報の外部AI利用を許可']] as const).map(([key,label]) => <label key={key}><input type="checkbox" checked={draft[key]} onChange={() => change({ ...draft, [key]: !draft[key] })}/>{label}</label>)}</fieldset>
    {problem && <p role="alert">{problem}</p>}{latest && <div className="lp2-notice"><p>保存済み rev {latest.revision}：固定 {latest.config.pinned_domains.map(d=>areaLabels[d]).join('・') || 'なし'}、健康ホーム {latest.config.home_health?'表示':'非表示'}、仕事ホーム {latest.config.home_work?'表示':'非表示'}</p><details><summary>最新の設定をすべて確認</summary><dl>{Object.entries(latest.config).map(([key,value])=><div key={key}><dt>{settingLabels[key as keyof SettingsConfig]}</dt><dd>{Array.isArray(value)?value.map(d=>areaLabels[d as Area]).join('・'):value?'有効':'無効'}</dd></div>)}</dl></details><button type="button" disabled={locked} onClick={() => { setBase(latest); setLatest(null); setProblem('最新の設定を基準にしました。入力内容を確認して保存してください。'); command.reset(); }}>現在の入力を残し、最新の設定を基準にする</button><button type="button" disabled={locked} onClick={() => { setBase(latest); setDraft(latest.config); setLatest(null); setProblem(''); command.reset(); }}>入力を破棄して最新の設定に戻す</button></div>}
    <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary" disabled={locked || !dirty}>設定を保存</button><button type="button" disabled={locked} onClick={() => void compare()}>最新の設定と比べる</button></div><CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()}/>{saved && <p role="status">設定を保存しました。</p>}<p className="lp2-hint">未保存の入力はこの画面にいる間だけ保持されます。</p><Link href="/home">ホームに戻る</Link>
  </form>;
}
