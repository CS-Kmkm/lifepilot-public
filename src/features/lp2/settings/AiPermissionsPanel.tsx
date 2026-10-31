"use client";
import { useState } from "react";
import type { AiDestination, AiPermission, AiPurpose } from "@/contracts/lp2-ai-context";
import { aiPurposes, availablePurposes, contextLifetimeMinutes, defaultGrantPeriod, destinationLabels, externalDailyLimit, grantPeriodProblem, localStamp, maximumAttempts, maximumPermissionDays, purposeLabels, type Period } from "../ai/model";
import { CommandStatus, Field } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { todayIn } from "../model";
import { useUnsaved } from "../Shell";

const permissionsUrl = "/api/lp2/ai-context?kind=permissions";

/**
 * #165: the AI consultation permissions (ai-context-gates-design-20261020.md, 本人の判断（2026-10-26）). A grant names one
 * use, period and destination and lasts until 23:59 of today in the shown timezone; a revoke stops every later build, send
 * and apply, but cannot recall what was already sent.
 */
export function AiPermissionsPanel() {
  const load = useLoad<AiPermission[]>(permissionsUrl), [version, setVersion] = useState(0), [done, setDone] = useState("");
  // A finished grant starts a fresh form; the list is read again so a revoke shows its new status.
  const granted = () => { load.reload(); setVersion(n => n + 1); setDone("許可しました。下の一覧に加わり、今日の23:59まで有効です。"); };
  const revoked = () => { load.reload(); setDone("許可を取り消しました。この許可での相談と候補の反映は止まっています。"); };
  const permissions = load.current?.kind === "ok" ? load.current.data : null;
  return <section id="ai-permissions" className="lp2-card lp2-stack" aria-labelledby="ai-permissions-title">
    <h2 id="ai-permissions-title">AIの相談の許可</h2>
    <p>用途・期間・宛先ごとに許可します。許可した用途の相談だけが、許可した期間の記録を使えます。</p>
    <GrantForm key={version} onDone={granted} />
    {done && <p role="status" className="lp2-notice lp2-success">{done}</p>}
    <h3>許可の一覧</h3>
    {load.current === null && <p role="status" className="lp2-muted">許可を読み込んでいます…</p>}
    {load.current && load.current.kind !== "ok" && <p role="alert">許可を読み込めませんでした。<button type="button" className="lp2-button" onClick={load.reload}>再読込</button></p>}
    {load.problem && <p role="alert">最新の許可を読み込めませんでした。表示は前回の内容です。</p>}
    {permissions && !permissions.length && <p className="lp2-muted">まだ許可はありません。</p>}
    {permissions && permissions.length > 0 && <ul className="lp2-list" data-testid="ai-permission-list">{permissions.map(p => <PermissionRow key={`${p.id}-${p.ref.revision}`} permission={p} onDone={revoked} onReload={load.reload} />)}</ul>}
  </section>;
}

function PermissionRow({ permission: p, onDone, onReload }: { permission: AiPermission; onDone(): void; onReload(): void }) {
  const command = useCommand(), [confirming, setConfirming] = useState(false);
  const revoke = () => void command.send("ai.permission.revoke", key => ({ operation_key: key, expected_revisions: [p.ref], permission_id: p.id }), onDone);
  return <li className="lp2-stack lp2-stack-tight" data-testid="ai-permission" data-permission-id={p.id}>
    <div><strong>{purposeLabels[p.purpose]}</strong>{p.status === "active" ? <span className="lp2-badge lp2-badge-ok">有効</span> : <span className="lp2-badge lp2-badge-off">取消済み</span>}{p.expired && <span className="lp2-badge lp2-badge-warn">期限切れ</span>}</div>
    <dl className="lp2-facts">
      <div><dt>期間</dt><dd>{p.period.from}〜{p.period.to}</dd></div>
      <div><dt>宛先</dt><dd>{destinationLabels[p.destination]}</dd></div>
      <div><dt>期限</dt><dd>{localStamp(p.expires_at, p.timezone)}</dd></div>
    </dl>
    {p.status === "active" && !confirming && <div className="lp2-actions"><button type="button" className="lp2-button" disabled={command.locked} onClick={() => setConfirming(true)}>この許可を取り消す</button></div>}
    {p.status === "active" && confirming && <div className="lp2-notice lp2-warn lp2-stack" role="group" aria-label="許可の取消の確認">
      <p>取り消すと、この許可での新しい相談・送信・候補の反映をすべて止めます。</p>
      <ul>
        <li>すでに送った内容は取り戻せません。宛先に残った内容の削除は、宛先の側で行ってください。</li>
        <li>この許可の相談から届いた、まだ反映していない候補は反映できなくなります。</li>
      </ul>
      <div className="lp2-actions">
        <button type="button" className="lp2-button lp2-primary" disabled={command.locked} onClick={revoke}>取り消す</button>
        <button type="button" className="lp2-button" disabled={command.locked} onClick={() => { setConfirming(false); command.reset(); }}>やめる</button>
      </div>
    </div>}
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={onReload} />
  </li>;
}

function GrantForm({ onDone }: { onDone(): void }) {
  const { state, now } = useView(), today = todayIn(state.tz, now);
  const [purpose, setPurpose] = useState<AiPurpose>("food_planning"), [destination, setDestination] = useState<AiDestination>("synthetic");
  const [period, setPeriod] = useState<Period>(() => defaultGrantPeriod(today)), [noTraining, setNoTraining] = useState(false), [error, setError] = useState("");
  const command = useCommand(), external = destination !== "synthetic";
  const dirty = destination !== "synthetic" || noTraining || JSON.stringify(period) !== JSON.stringify(defaultGrantPeriod(today));
  useUnsaved(dirty);
  const change = (patch: () => void) => { patch(); setError(""); command.reset(); };
  const submit = () => {
    const problem = grantPeriodProblem(period) ?? (external && !noTraining ? "ChatGPTとCodexのデータの設定を確かめて、確認の欄にチェックしてください。" : null);
    if (problem) { setError(problem); return; }
    void command.send("ai.permission.grant", key => ({ operation_key: key, expected_revisions: [], purpose, destination, period, timezone: state.tz }), onDone);
  };
  return <fieldset className="lp2-fieldset lp2-stack" disabled={command.locked} data-testid="ai-grant-form">
    <legend>新しく許可する</legend>
    <fieldset className="lp2-fieldset">
      <legend>用途</legend>
      {aiPurposes.map(value => { const available = availablePurposes.includes(value); return <label key={value} htmlFor={`ai-purpose-${value}`}><input id={`ai-purpose-${value}`} type="radio" name="ai-purpose" checked={purpose === value} disabled={!available} onChange={() => change(() => setPurpose(value))} /> {purposeLabels[value]}{!available && "（まだ使えません）"}</label>; })}
    </fieldset>
    <fieldset className="lp2-fieldset">
      <legend>宛先</legend>
      <label htmlFor="ai-destination-synthetic"><input id="ai-destination-synthetic" type="radio" name="ai-destination" checked={destination === "synthetic"} onChange={() => change(() => setDestination("synthetic"))} /> {destinationLabels.synthetic}</label>
      <label htmlFor="ai-destination-codex-pc"><input id="ai-destination-codex-pc" type="radio" name="ai-destination" checked={destination === "codex_pc"} aria-describedby="ai-destination-codex-pc-hint" onChange={() => change(() => setDestination("codex_pc"))} /> {destinationLabels.codex_pc}</label>
      <p id="ai-destination-codex-pc-hint" className="lp2-hint">本人のPCで動く常駐プログラムが相談を受け取り、PCのCodexで回答を作ります。常駐プログラムには、下の「PCの常駐プログラムのトークン」で発行したトークンを設定します。</p>
    </fieldset>
    <div className="lp2-row">
      <Field id="ai-grant-from" label="期間の開始日"><input id="ai-grant-from" type="date" required value={period.from} onChange={e => change(() => setPeriod({ ...period, from: e.target.value }))} /></Field>
      <Field id="ai-grant-to" label="期間の終了日"><input id="ai-grant-to" type="date" required value={period.to} onChange={e => change(() => setPeriod({ ...period, to: e.target.value }))} /></Field>
    </div>
    <p className="lp2-hint">相談に使えるのは、この期間の記録だけです（{maximumPermissionDays}日以内）。日付は{state.tz}で数えます。</p>
    <div className="lp2-notice" data-testid="ai-grant-conditions">
      <p>許可の条件</p>
      <ul>
        <li>許可は、期間にかかわらず今日（{today}）の23:59（{state.tz}）までです。明日以降は、もう一度許可してください。</li>
        <li>外部の宛先で受け付けるのは、直近24時間で{externalDailyLimit}回までです。受け付けた後に期限切れ・失敗・停止・取消になった相談も、PCに送られなかった相談も数えます。合成の応答は数えません。</li>
        <li>本人のPCのCodexでは、ChatGPTのデータの設定の「Improve the model for everyone」と、Codexの設定の「Include environments」を、どちらもオフにしていることを条件にします。LifePilotからはこれらの設定を確かめられません。</li>
        <li>本人のPCのCodexでは、PCの常駐プログラムが止まっている間は回答が来ません。相談の期限（作成から{contextLifetimeMinutes}分、ただし許可の期限まで）までに受け取られなければ、期限切れになります。</li>
        <li>途中で止まった相談は自動で送り直すため、同じ内容を最大{maximumAttempts}回送ることがあります。</li>
        <li>LifePilotに残すのは、相談に使った記録の一覧（manifest）と候補だけです。相談の本文は残しません。本人のPCのCodexの回答は、表示した後に消し、表示しなくても相談の期限で消します。</li>
      </ul>
    </div>
    {external && <label htmlFor="ai-grant-no-training"><input id="ai-grant-no-training" type="checkbox" checked={noTraining} onChange={e => change(() => setNoTraining(e.target.checked))} /> ChatGPTの「Improve the model for everyone」と、Codexの「Include environments」を、どちらもオフにしています</label>}
    {error && <p role="alert" className="lp2-error">{error}</p>}
    <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" onClick={submit}>この条件で許可する</button></div>
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
  </fieldset>;
}
