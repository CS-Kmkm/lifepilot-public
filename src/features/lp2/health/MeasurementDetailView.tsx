"use client";

import { useMemo, useState } from "react";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem, sameRefs, StatusBadge, UnconfirmedBadge } from "../detail";
import { CommandStatus, DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { certaintyLabel, inclusionOf, isUuid } from "../model";
import { MeasurementForm } from "./HealthForms";
import {
  healthInclusionText, healthReturn, healthState, measuredText, measurementCancelPayload, measurementCorrectPayload, measurementDiffRows, measurementDraftFrom,
  measurementUrl, methodText, metricLabels, provenanceText, sleepHomeHref, valueText, type MeasurementContent, type MeasurementView,
} from "./healthModel";
import "./health.css";

type Step = "view" | "correct" | "confirm" | "cancel";

/** /records/measurement/[id]: one measurement with its provenance, and same-record correction or cancellation. */
export function MeasurementDetailView({ id }: { id: string }) {
  const { state: raw, notices, params, now } = useView();
  const state = healthState(raw);
  const back = healthReturn(params.get("return"), now) ?? sleepHomeHref(state);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<MeasurementView>(valid ? measurementUrl(id) : null);
  if (!valid) return <Missing noun="計測の記録" back={back} />;
  return (
    <div className="lp2-stack lp2-health">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="計測の記録" onReload={reload} />
      <LoadState outcome={current} noun="計測の記録" back={back} onReload={reload}>
        {view => <MeasurementBody key={view.measurement.id} view={view} fresh={outcome?.kind === "ok"} reload={reload} />}
      </LoadState>
    </div>
  );
}

function MeasurementBody({ view, fresh, reload }: { view: MeasurementView; fresh: boolean; reload(): void }) {
  const record = view.measurement;
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  // What an open correction or cancellation started from; its refs are sent (see MovedOn for drift).
  const [base, setBase] = useState<MeasurementView | null>(null);
  const [proposed, setProposed] = useState<MeasurementContent | null>(null);
  const [message, setMessage] = useState("");
  const target = (base ?? view).measurement;
  const drifted = base !== null && !sameRefs(base.refs, view.refs);
  const moved = drifted && !command.locked;
  const initial = useMemo(() => base ? measurementDraftFrom(base.measurement) : null, [base]);
  const open = (next: Step) => { command.reset(); setMessage(""); setBase(view); setProposed(null); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setProposed(null); };
  const finished = (text: string) => () => { close(); setMessage(text); reload(); };
  const rebase = () => { command.reset(); setBase(view); };
  const rows = proposed ? measurementDiffRows(target, proposed) : [];
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    void command.send("health.measurement.correct", key => measurementCorrectPayload(key, proposed, target, base.refs), finished("訂正しました。表示は保存された内容です。"));
  };
  const confirmCancel = () => {
    if (!base) return;
    void command.send("health.measurement.cancel", key => measurementCancelPayload(key, target.id, base.refs), finished("取消しました。この計測は期間の集計に含まれません。"));
  };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="計測の記録" phase={command.phase} onRebase={rebase} />;
  const imported = target.method !== "manual" || target.source_label !== null;
  const label = metricLabels[record.metric] ?? "計測";

  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-measurement-title">
        <p className="lp2-kicker">体調・計測の記録</p>
        <h1 id="lp2-measurement-title">{label} <StatusBadge status={record.status} /> <UnconfirmedBadge record={record} /></h1>
        {message && <p role="status" className="lp2-notice lp2-success">{message}</p>}
        <p className="lp2-health-reading-large" data-testid="measurement-value">{valueText(record.value, record.unit)}</p>
        <dl className="lp2-facts">
          <div><dt>測った日時</dt><dd data-testid="measurement-at">{measuredText(record)}（{record.timezone}）</dd></div>
          <div><dt>メモ</dt><dd data-testid="measurement-note">{record.note ?? "なし"}</dd></div>
          <div><dt>記録方法</dt><dd data-testid="measurement-method">{methodText(record)}</dd></div>
          <div><dt>根拠へのリンク</dt><dd data-testid="measurement-source">{provenanceText(record.source_item_id)}</dd></div>
          <div><dt>状態</dt><dd data-testid="measurement-status">{healthInclusionText(record)}</dd></div>
          <div><dt>確かさ</dt><dd data-testid="measurement-certainty">{certaintyLabel(record.certainty)}</dd></div>
        </dl>
        {inclusionOf(record) === "not_user_confirmed" && <p className="lp2-notice lp2-warn" data-testid="measurement-unconfirmed">この計測は本人の確認がないため、期間の集計に含めていません。</p>}
        {record.status !== "active" && <p className="lp2-notice lp2-warn" data-testid="measurement-cancelled">この計測は取消済みです。訂正はできません。</p>}
        {record.status === "active" && step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={() => open("correct")} disabled={!fresh}>訂正する</button>
            </div>
            <div className="lp2-health-danger">
              <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("cancel")} disabled={!fresh}>取消する</button>
              <span className="lp2-hint">この計測を集計から外します（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(step === "correct" || step === "confirm") && initial && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-correct-title">
          <h2 id="lp2-correct-title">この計測を訂正</h2>
          <p className="lp2-muted">同じ記録を書き換えます。新しい記録は作りません。</p>
          {movedOn}
          <div hidden={step === "confirm"}>
            <MeasurementForm id="measure-correct" initial={initial} submitLabel="変更内容を確認" locked={command.locked}
              notice={imported ? <p className="lp2-notice" data-testid="correct-provenance-note">この計測は「{methodText(target)}」で記録されています。訂正しても記録方法・取り込み元の表示名・根拠へのリンクは元のまま残り、ここで入力した内容だけを書き換えます。</p> : undefined}
              onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
                  <p>{inclusionOf(target) === "counted" ? "期間の集計は、訂正後の内容で数え直します。" : "訂正しても、本人の確認がない記録のため集計には含めません。"}</p>
                  {status}
                  <div className="lp2-actions">
                    <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved}>この内容で訂正</button>
                    <button type="button" className="lp2-button" onClick={() => setStep("correct")} disabled={command.locked}>入力に戻る</button>
                  </div>
                </>
              ) : (
                <>
                  <p role="status">変更がありません。</p>
                  <div className="lp2-actions"><button type="button" className="lp2-button" onClick={() => setStep("correct")}>入力に戻る</button></div>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-cancel-title">
          <h2 id="lp2-cancel-title">この計測を取消しますか？</h2>
          {movedOn}
          <DiffTable caption="取消前と取消後" rows={[
            { label: metricLabels[target.metric] ?? "値", before: valueText(target.value, target.unit), after: valueText(target.value, target.unit), changed: false },
            { label: "測った日時", before: measuredText(target), after: measuredText(target), changed: false },
            { label: "状態", before: healthInclusionText(target), after: healthInclusionText({ ...target, status: "cancelled" }), changed: true },
          ]} />
          <p>記録は取消済みとして残り、期間の集計に含めなくなります。この操作は元に戻せません。必要なら新しく記録し直してください。</p>
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved}>計測を取消する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}
    </>
  );
}
