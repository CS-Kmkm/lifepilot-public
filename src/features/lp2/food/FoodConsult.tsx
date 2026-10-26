"use client";

import { useState, type ReactNode } from "react";
import type { AiAnswerLine, AiContextManifest, AiPermission, FoodPlanningMaterial } from "@/contracts/lp2-ai-context";
import type { RecordRef } from "../api";
import { consultPeriodProblem, contextLifetimeMinutes, defaultConsultPeriods, destinationLabels, localStamp, problemOf, purposeLabels, refHref, refNoun, usablePermissions, withheldText, type Period } from "../ai/model";
import { CommandStatus, Field } from "../fields";
import { useCommand, useLoad, useView, type Phase } from "../hooks";
import { todayIn } from "../model";
import { GuardedLink as Link } from "../Shell";

interface Built { id: string; ref: RecordRef; permission: AiPermission; shopping: Period; nutrition: Period | null }
interface Sent { answer: AiAnswerLine[] | null; source_item_ids: string[]; refused_proposals: number; labels: Record<string, string> }
const permissionsUrl = "/api/lp2/ai-context?kind=permissions";

/**
 * #165: the 献立・買い物の相談 entry of the food page. It sits outside the food workspace that remounts on every URL change,
 * so an answer shown once survives opening one of its food records on this page. The steps follow the design: choose a
 * permission and periods, build the Context, read what will be used, send, and show the answer once with the proposals.
 */
export function FoodConsult() {
  const [round, setRound] = useState(0), [open, setOpen] = useState(false);
  return <section id="food-consult" className="lp2-card lp2-stack" aria-labelledby="food-consult-title">
    <h2 id="food-consult-title">献立・買い物の相談</h2>
    <p className="lp2-hint">許可した期間の献立・在庫・摂取の記録から、買い足しと栄養の様子をAIに相談します。回答から献立の候補が届いたら、確認待ちで一件ずつ確かめてから反映します。</p>
    {!open ? <div className="lp2-actions"><button type="button" className="lp2-button" aria-expanded={false} onClick={() => setOpen(true)}>相談を始める</button></div>
      : <Consultation key={round} onRestart={() => setRound(n => n + 1)} onClose={() => { setOpen(false); setRound(n => n + 1); }} />}
  </section>;
}

function Consultation({ onRestart, onClose }: { onRestart(): void; onClose(): void }) {
  const { state, now } = useView(), today = todayIn(state.tz, now);
  const permissions = useLoad<AiPermission[]>(permissionsUrl);
  const usable = permissions.current?.kind === "ok" ? usablePermissions(permissions.current.data) : [];
  const [chosenId, setChosenId] = useState<string | null>(null);
  const chosen = usable.find(p => p.id === chosenId) ?? (usable.length === 1 ? usable[0] : null);
  const [periods, setPeriods] = useState<{ permission: string; shopping: Period; nutrition: Period; withNutrition: boolean } | null>(null);
  // Each permission starts from its own default periods; edits stay until another permission is chosen.
  const shown = chosen && periods?.permission === chosen.id ? periods : chosen ? (() => { const d = defaultConsultPeriods(today, chosen.period); return { permission: chosen.id, shopping: d.shopping, nutrition: d.nutrition ?? d.shopping, withNutrition: d.nutrition !== null }; })() : null;
  const [error, setError] = useState("");
  const build = useCommand(), send = useCommand();
  const edit = (patch: Partial<NonNullable<typeof periods>>) => { if (shown) { setPeriods({ ...shown, ...patch }); setError(""); build.reset(); } };
  const [built, setBuilt] = useState<Built | null>(null), [sent, setSent] = useState<Sent | null>(null);
  const material = useLoad<FoodPlanningMaterial>(built && !sent ? `/api/lp2/ai-context?material=${built.id}` : null);
  const manifest = useLoad<AiContextManifest>(built ? `/api/lp2/ai-context?context=${built.id}` : null);
  const materialData = material.current?.kind === "ok" ? material.current.data : null;
  const busy = build.locked || send.locked;

  const runBuild = (target: { permission: AiPermission; shopping: Period; nutrition: Period | null }) => {
    setBuilt(null); setSent(null); send.reset(); build.reset();
    void build.send("ai.context.build", key => ({ operation_key: key, permission: target.permission.ref, shopping: target.shopping, nutrition: target.nutrition }), result => {
      const id = (result as unknown as { context_id: string }).context_id;
      setBuilt({ id, ref: result.refs[0], ...target });
    });
  };
  const submitBuild = () => {
    if (!chosen || !shown) return;
    const problem = consultPeriodProblem("買い足しの期間", shown.shopping, chosen.period) ?? (shown.withNutrition ? consultPeriodProblem("栄養の期間", shown.nutrition, chosen.period) : null);
    if (problem) { setError(problem); return; }
    runBuild({ permission: chosen, shopping: shown.shopping, nutrition: shown.withNutrition ? shown.nutrition : null });
  };
  const rebuild = () => { if (built) runBuild({ permission: built.permission, shopping: built.shopping, nutrition: built.nutrition }); };
  const submitSend = () => {
    if (!built || !materialData) return;
    // The answer quotes refs only; their names come from the material shown, which is not read again after the send.
    const labels: Record<string, string> = {};
    for (const line of materialData.shopping.lines) { labels[line.product_id] = `${line.name}の在庫`; for (const plan of line.plans) labels[plan.id] = `献立「${plan.title}」`; }
    void send.send("ai.context.send", key => ({ operation_key: key, context: built.ref }), result => {
      const value = result as unknown as Omit<Sent, "labels">;
      // A send settled by looking up an unknown outcome has no answer: the stored result never carries it.
      setSent({ answer: value.answer ?? null, source_item_ids: value.source_item_ids ?? [], refused_proposals: value.refused_proposals ?? 0, labels });
    });
  };
  const settingsHref = `/settings?tz=${encodeURIComponent(state.tz)}#ai-permissions`;
  const recover = (code: string, message: string) => <Problem code={code} message={message} settingsHref={settingsHref} onRebuild={built ? rebuild : undefined} onRestart={onRestart} busy={busy} />;

  return <div className="lp2-stack">
    <ol className="lp2-stack lp2-consult-steps">
      <li className="lp2-stack lp2-stack-tight">
        <h3>許可を選ぶ</h3>
        {permissions.current === null && <p role="status" className="lp2-muted">許可を読み込んでいます…</p>}
        {permissions.current && permissions.current.kind !== "ok" && <p role="alert">許可を読み込めませんでした。<button type="button" className="lp2-button" onClick={permissions.reload}>再読込</button></p>}
        {permissions.current?.kind === "ok" && !usable.length && <div className="lp2-notice lp2-warn" role="status" data-testid="consult-no-permission"><p>使える許可がありません。相談には、今日の23:59まで有効な「{purposeLabels.food_planning}」の許可が要ります。</p><p><Link href={settingsHref}>設定で許可する</Link></p></div>}
        {usable.length > 0 && <fieldset className="lp2-fieldset" disabled={busy || !!built}><legend>使う許可</legend>
          {usable.map(p => <label key={p.id} htmlFor={`consult-permission-${p.id}`}><input id={`consult-permission-${p.id}`} type="radio" name="consult-permission" checked={chosen?.id === p.id} onChange={() => { setChosenId(p.id); setError(""); build.reset(); }} /> {p.period.from}〜{p.period.to} · {destinationLabels[p.destination]}（期限 {localStamp(p.expires_at, p.timezone)}）</label>)}
        </fieldset>}
      </li>
      {chosen && shown && <li className="lp2-stack lp2-stack-tight">
        <h3>期間を選ぶ</h3>
        <fieldset className="lp2-fieldset lp2-stack" disabled={busy || !!built}><legend>買い足しの期間</legend>
          <div className="lp2-row">
            <Field id="consult-shopping-from" label="開始日"><input id="consult-shopping-from" type="date" required min={chosen.period.from} max={chosen.period.to} value={shown.shopping.from} onChange={e => edit({ shopping: { ...shown.shopping, from: e.target.value } })} /></Field>
            <Field id="consult-shopping-to" label="終了日"><input id="consult-shopping-to" type="date" required min={chosen.period.from} max={chosen.period.to} value={shown.shopping.to} onChange={e => edit({ shopping: { ...shown.shopping, to: e.target.value } })} /></Field>
          </div>
        </fieldset>
        <fieldset className="lp2-fieldset lp2-stack" disabled={busy || !!built}><legend>栄養の期間（任意）</legend>
          <label htmlFor="consult-with-nutrition"><input id="consult-with-nutrition" type="checkbox" checked={shown.withNutrition} onChange={e => edit({ withNutrition: e.target.checked })} /> 摂取の記録の栄養の集計も使う</label>
          {shown.withNutrition && <div className="lp2-row">
            <Field id="consult-nutrition-from" label="開始日"><input id="consult-nutrition-from" type="date" required min={chosen.period.from} max={chosen.period.to} value={shown.nutrition.from} onChange={e => edit({ nutrition: { ...shown.nutrition, from: e.target.value } })} /></Field>
            <Field id="consult-nutrition-to" label="終了日"><input id="consult-nutrition-to" type="date" required min={chosen.period.from} max={chosen.period.to} value={shown.nutrition.to} onChange={e => edit({ nutrition: { ...shown.nutrition, to: e.target.value } })} /></Field>
          </div>}
        </fieldset>
        <p className="lp2-hint">どちらも許可した期間（{chosen.period.from}〜{chosen.period.to}）の中で選びます。</p>
        {error && <p role="alert" className="lp2-error">{error}</p>}
        {!built && <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={submitBuild}>使う記録を集める</button></div>}
        <PhaseView phase={build.phase} onRetry={() => void build.retry()} onResolve={() => void build.resolveUnknown()} recover={recover} />
      </li>}
      {/* A pending build stays resolvable even when its permission is no longer offered (revoked or expired meanwhile). */}
      {!(chosen && shown) && build.phase.kind !== "idle" && <li className="lp2-stack lp2-stack-tight"><PhaseView phase={build.phase} onRetry={() => void build.retry()} onResolve={() => void build.resolveUnknown()} recover={recover} /></li>}
      {built && !sent && <li className="lp2-stack lp2-stack-tight" data-testid="consult-material" data-context-id={built.id}>
        <h3>使う内容を確かめる</h3>
        {material.current === null && <p role="status" className="lp2-muted">使う内容を読み込んでいます…</p>}
        {material.current && material.current.kind === "rejected" && recover(material.current.code, material.current.message)}
        {material.current && material.current.kind !== "ok" && material.current.kind !== "rejected" && <p role="alert">使う内容を読み込めませんでした。<button type="button" className="lp2-button" onClick={material.reload}>再読込</button></p>}
        {materialData && <MaterialView material={materialData} built={built} expiresAt={manifest.current?.kind === "ok" ? manifest.current.data.expires_at : null} />}
        {materialData && <>
          <h3>送る</h3>
          <p className="lp2-hint">{built.permission.destination === "synthetic" ? "合成の応答はLifePilotの中で答えます。外には何も送りません。" : "送った内容は取り戻せません。"}</p>
          <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={submitSend}>この内容で相談する</button><button type="button" className="lp2-button" disabled={busy} onClick={onRestart}>やめて選び直す</button></div>
        </>}
        <PhaseView phase={send.phase} onRetry={() => void send.retry()} onResolve={() => void send.resolveUnknown()} recover={recover} />
      </li>}
      {sent && <li className="lp2-stack lp2-stack-tight" data-testid="consult-answer"><AnswerView sent={sent} /></li>}
    </ol>
    <div className="lp2-actions">
      {sent && <button type="button" className="lp2-button" onClick={onRestart}>新しく相談する</button>}
      <button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={onClose}>相談を閉じる</button>
    </div>
  </div>;
}

/** CommandStatus for sending and unknown outcomes; a refusal is explained by its code with the step it allows. */
function PhaseView({ phase, onRetry, onResolve, recover }: { phase: Phase; onRetry(): void; onResolve(): void; recover(code: string, message: string): ReactNode }) {
  if (phase.kind === "rejected") return <>{recover(phase.code, phase.message)}</>;
  return <CommandStatus phase={phase} onRetry={onRetry} onResolve={onResolve} />;
}

function Problem({ code, message, settingsHref, onRebuild, onRestart, busy }: { code: string; message: string; settingsHref: string; onRebuild?: () => void; onRestart(): void; busy: boolean }) {
  const { text, recovery } = problemOf(code, message);
  return <div role="alert" className="lp2-notice lp2-warn" data-testid="consult-problem" data-code={code}>
    <p>{text}</p>
    <div className="lp2-actions">
      {recovery === "rebuild" && onRebuild && <button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={onRebuild}>最新の記録から集め直す</button>}
      {recovery === "settings" && <Link className="lp2-button" href={settingsHref}>設定で許可を確かめる</Link>}
      {(recovery === "settings" || recovery === "periods" || (recovery === "rebuild" && !onRebuild)) && <button type="button" className="lp2-button" disabled={busy} onClick={onRestart}>許可と期間を選び直す</button>}
    </div>
  </div>;
}

const shortageText = (line: FoodPlanningMaterial["shopping"]["lines"][number]) => line.shortage === null ? "不足は判断できません" : Number(line.shortage) > 0 ? `不足 ${line.shortage}${line.unit}` : "在庫で足ります";
const stockText = (current: FoodPlanningMaterial["shopping"]["lines"][number]["current"], unit: string) => current.status === "exact" && current.quantity !== null ? `${current.quantity}${unit}` : current.status === "not_observed" ? "残量確認なし" : current.status === "level" || current.status === "stale_level" ? "目安だけ（量は不明）" : "不明";
const nutrientText = (n: { known_sum: string; known_count: number; unknown_count: number }, unit: string) => `${n.known_count ? `${n.known_sum}${unit}` : "不明"}（分かる記録 ${n.known_count}件 ／ 不明 ${n.unknown_count}件）`;

/** What the send will use: the material read again from the canonical Queries, and what it never carries. */
function MaterialView({ material, built, expiresAt }: { material: FoodPlanningMaterial; built: Built; expiresAt: string | null }) {
  const { shopping, nutrition } = material;
  return <div className="lp2-stack lp2-stack-tight">
    <dl className="lp2-facts">
      <div><dt>宛先</dt><dd>{destinationLabels[built.permission.destination]}</dd></div>
      <div><dt>買い足しの期間</dt><dd>{shopping.from}〜{shopping.to}（献立 {shopping.plan_count}件）</dd></div>
      <div><dt>栄養の期間</dt><dd>{nutrition ? `${nutrition.from}〜${nutrition.to}` : "使いません"}</dd></div>
      <div><dt>この相談の期限</dt><dd>{expiresAt ? localStamp(expiresAt, built.permission.timezone) : `作成から${contextLifetimeMinutes}分`}</dd></div>
    </dl>
    <h4>買い足し</h4>
    {!shopping.lines.length ? <p className="lp2-muted">材料を指定した未実施の献立はありません。</p>
      : <ul className="lp2-food-list" data-testid="consult-shopping">{shopping.lines.map(line => <li key={line.product_id} className="lp2-food-item"><div className="lp2-food-title"><strong>{line.name}</strong><span className="lp2-badge">{shortageText(line)}</span></div>
        <p>献立で使う量 {line.planned_known}{line.unit}{line.planned_unknown_count ? `＋量が不明な献立 ${line.planned_unknown_count}件` : ""} ／ 今の在庫 {stockText(line.current, line.unit)}</p>
        <p className="lp2-hint">献立：{line.plans.map(plan => `${plan.title}（${plan.occurred_on ?? "日付不明"}）`).join("、")}</p></li>)}</ul>}
    {nutrition && <><h4>栄養</h4><dl className="lp2-facts" data-testid="consult-nutrition">
      <div><dt>記録された摂取</dt><dd>{nutrition.recorded_intakes}件</dd></div>
      <div><dt>たんぱく質</dt><dd>{nutrientText(nutrition.protein_g, "g")}</dd></div>
      <div><dt>エネルギー</dt><dd>{nutrientText(nutrition.energy_kcal, "kcal")}</dd></div>
    </dl></>}
    <div className="lp2-notice" data-testid="consult-withheld"><p>{withheldText}使うのは、上の献立の題名・品目の名前と量・在庫の状態・栄養の分かる分の合計だけです。</p><p>記録されていない食事があるかは分かりません。不明な値は不明のまま送ります。</p></div>
  </div>;
}

function AnswerView({ sent }: { sent: Sent }) {
  const { state } = useView();
  const label = (ref: RecordRef, index: number) => sent.labels[ref.id] ?? `${refNoun(ref.type)}${index + 1}`;
  return <div className="lp2-stack lp2-stack-tight">
    <h3>回答</h3>
    <p className="lp2-notice" role="status">この回答は今だけ表示し、LifePilotには残しません。この画面を離れると、もう一度は表示できません。</p>
    {sent.answer === null ? <p className="lp2-muted">この相談は送信済みです。回答は最初の応答でだけ表示するため、ここでは表示できません。</p>
      : <ul className="lp2-list" data-testid="consult-answer-lines">{sent.answer.map((line, i) => { const links = line.refs.flatMap((ref, n) => { const href = refHref(ref, state); return href ? [{ href, text: label(ref, n), key: `${ref.type}/${ref.id}` }] : []; });
        return <li key={i}><p>{line.text}</p>{links.length > 0 && <p className="lp2-hint">根拠：{links.map((link, n) => <span key={link.key}>{n ? "、" : ""}<Link href={link.href}>{link.text}</Link></span>)}</p>}</li>; })}</ul>}
    <h3>献立の候補</h3>
    {sent.source_item_ids.length ? <ul className="lp2-list" data-testid="consult-proposals">{sent.source_item_ids.map((id, i) => <li key={id}><Link href={`/records/review?source=${id}`}>候補{i + 1}を確認待ちで確かめる</Link></li>)}</ul>
      : <p className="lp2-muted" data-testid="consult-no-proposals">確認待ちに加えた候補はありません。</p>}
    <p className="lp2-hint" data-testid="consult-refused">受け取らなかった候補 {sent.refused_proposals}件（許可の期間外・献立以外・メモや説明を含むものは受け取りません）。</p>
  </div>;
}
