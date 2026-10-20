"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { RecordRef } from "../api";
import { MovedOn } from "../detail";
import { CommandStatus } from "../fields";
import { useCommand, type Phase } from "../hooks";
import { domainText, type ViewState } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { checkMovement, checkObservation, dateText, draftSignature, emptyMovementDraft, emptyObservationDraft, movementAmountText, movementCancelPayload, movementDraftOf, movementKindLabels, movementRecordPayload, movementReplacePayload,
  observationCancelPayload, observationCorrectPayload, observationDraftOf, observationRecordPayload, observationValueText, positionText, purchaseHref, staleCodes, stateRevisionOf,
  type ImpactProposal, type InventoryDetailDto, type InventoryImpact, type InventoryMovementDto, type InventoryObservationDto, type MovementContent, type MovementDraft, type MovementField, type ObservationContent, type ObservationField } from "./inventoryApi";
import { MovementFields, ObservationFields } from "./forms";
import { FocusHeading, focusLater, ImpactView, useImpactPreview } from "./parts";

export interface PanelStatus { locked: boolean; dirty: boolean }
export interface PanelProps {
  /** The canonical detail as last read; a decision basis older than it is stale. */
  detail: InventoryDetailDto; today: string; state: ViewState; returnTo: string;
  reload(): void; onDone(text: string): void; onClose(): void; onStatus(status: PanelStatus): void;
}

/** Tells the page whether this action holds input or an unsettled Command, so nothing replaces it silently. */
function useReport(onStatus: (status: PanelStatus) => void, locked: boolean, dirty: boolean) {
  useEffect(() => { onStatus({ locked, dirty }); }, [onStatus, locked, dirty]);
  useEffect(() => () => onStatus({ locked: false, dirty: false }), [onStatus]);
}
const focusInvalid = (form: HTMLFormElement | null) => requestAnimationFrame(() => form?.querySelector<HTMLElement>("[aria-invalid='true'], .lp2-error")?.closest("fieldset, .lp2-field")?.querySelector<HTMLElement>("input:not([disabled]), select")?.focus());

/** A refusal because the stored facts moved on: the input stays, and the next step is an explicit recheck. */
function StaleRefusal({ phase, label, onRecheck }: { phase: Phase; label: string; onRecheck(): void }) {
  if (phase.kind !== "rejected" || !staleCodes.has(phase.code)) return null;
  return (
    <div role="alert" className="lp2-notice lp2-warn" data-testid="stale-refusal">
      <p>確認した後に在庫の記録が変わったため、保存していません。入力した内容は残しています。</p>
      <div><button type="button" className="lp2-button" onClick={onRecheck}>{label}</button></div>
    </div>
  );
}
function Status({ command, reload }: { command: ReturnType<typeof useCommand>; reload(): void }) {
  return <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
}

function PanelShell({ id, title, focusKey, lede, children }: { id: string; title: string; focusKey?: string; lede?: ReactNode; children: ReactNode }) {
  return (
    <section className="lp2-card lp2-stack lp2-stock-panel" aria-labelledby={`${id}-title`} data-testid={id}>
      <FocusHeading id={`${id}-title`} focusKey={focusKey}>{title}</FocusHeading>
      {lede && <div className="lp2-muted">{lede}</div>}
      {children}
    </section>
  );
}
function ContentFacts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="lp2-facts lp2-stock-input" aria-label="入力した内容">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
const movementRows = (content: MovementContent, unit: string, anchor: string | null): [string, ReactNode][] => [
  ["種類", movementKindLabels[content.movement_kind]],
  ["数量", content.quantity === null ? "数量不明" : `${content.quantity}${unit}`],
  ["起きた日", dateText(content.occurred_on)],
  ["残量確認との前後", content.position.kind === "after_observation" ? `${anchor ?? "選んだ確認"}の後（次の確認まで）` : content.position.kind === "before_first" ? "最初の残量確認より前" : "前後は分からない"],
  ["領域", domainText(content.domains)],
];
const observationRows = (content: ObservationContent, unit: string): [string, ReactNode][] => [
  ["残量", observationValueText(content.value, unit)],
  ["確認した日", dateText(content.observed_on, "記録しない")],
  ["領域", domainText(content.domains)],
];

/**
 * The confirmation of one previewed impact. Confirm sends exactly that preview's refs and acknowledgement;
 * a newer canonical read than its basis, or a stale refusal, only offers an explicit recheck that keeps input.
 */
function ConfirmImpact({ impact, loading, failure, earlier, drifted, command, unit, saveLabel, danger, ready, onSave, onRecheck, onBack, backLabel, reload, children }: {
  impact: InventoryImpact | null; loading: boolean; failure: string | null; earlier: InventoryImpact | null; drifted: boolean; command: ReturnType<typeof useCommand>; unit: string;
  saveLabel: string; danger?: boolean; ready: boolean; onSave(): void; onRecheck(): void; onBack(): void; backLabel: string; reload(): void; children?: ReactNode;
}) {
  const staleRefusal = command.phase.kind === "rejected" && staleCodes.has(command.phase.code);
  const moved = (drifted || staleRefusal) && !command.locked;
  return (
    <div className="lp2-stack">
      {loading && <p role="status" className="lp2-muted">在庫への影響を計算しています…</p>}
      {failure && (
        <div role="alert" className="lp2-notice lp2-warn">
          <p>{failure}</p>
          <div className="lp2-actions"><button type="button" className="lp2-button" onClick={onRecheck}>もう一度影響を確認する</button></div>
        </div>
      )}
      {impact && <ImpactView impact={impact} unit={unit} earlier={earlier} />}
      {impact && drifted && <MovedOn noun="品目の在庫" phase={command.phase} onRebase={onRecheck} />}
      {impact && children}
      <Status command={command} reload={reload} />
      <StaleRefusal phase={command.phase} label="最新の状態で影響を確認し直す" onRecheck={onRecheck} />
      <div className="lp2-actions">
        {impact && <button type="button" className={danger ? "lp2-button lp2-danger" : "lp2-button lp2-primary"} onClick={onSave} disabled={command.locked || moved || !ready}>{saveLabel}</button>}
        <button type="button" className="lp2-button lp2-quiet" onClick={onBack} disabled={command.locked}>{backLabel}</button>
      </div>
    </div>
  );
}

/** Shared state of an edit → preview → confirm action. Leaving the confirmation discards its preview. */
function useImpactFlow() {
  const command = useCommand();
  const { preview, ask, clear } = useImpactPreview();
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [earlier, setEarlier] = useState<InventoryImpact | null>(null);
  const shown = preview.kind === "ready" ? preview.impact : null;
  const start = (proposal: ImpactProposal, signature: string) => { command.reset(); setEarlier(null); setStep("confirm"); void ask(proposal, signature); };
  const recheck = (proposal: ImpactProposal, signature: string, reload: () => void) => {
    if (command.locked) return;
    command.reset(); setEarlier(current => shown ?? current); reload(); void ask(proposal, signature);
  };
  const back = () => { if (command.locked) return; command.reset(); clear(); setEarlier(null); setStep("edit"); };
  return { command, preview, step, earlier, start, recheck, back };
}
/** The previewed impact, only while it belongs to exactly this input. */
const impactFor = (preview: ReturnType<typeof useImpactPreview>["preview"], signature: string) => preview.kind === "ready" && preview.signature === signature ? preview.impact : null;
/** The detail was read after the preview's basis: saving with it would be refused. */
const newerThan = (detail: InventoryDetailDto, impact: InventoryImpact | null) => impact !== null && detail.state.revision > (stateRevisionOf(impact.refs) ?? Infinity);

// ---------- New actual movement ----------
export function MovementRecordPanel({ detail, today, reload, onDone, onClose, onStatus }: PanelProps) {
  const command = useCommand();
  const [base, setBase] = useState(detail);
  const [initial] = useState(() => emptyMovementDraft(today, detail.product.domains));
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Partial<Record<MovementField, string>>>({});
  const form = useRef<HTMLFormElement>(null);
  const anchors = useRef(new Map<string, RecordRef>());
  const onAnchorRefs = useCallback((refs: Map<string, RecordRef>) => { anchors.current = refs; }, []);
  const done = command.phase.kind === "done";
  const dirty = !done && draftSignature(draft) !== draftSignature(initial);
  useUnsaved(dirty);
  useReport(onStatus, command.locked, dirty);
  const drifted = base.state.ref.revision !== detail.state.ref.revision || base.product.ref.revision !== detail.product.ref.revision;
  const moved = drifted && !command.locked;
  const change = (next: MovementDraft) => { if (!command.locked) { setDraft(next); if (command.phase.kind === "rejected" || command.phase.kind === "auth") command.reset(); } };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (command.locked || moved) return;
    const checked = checkMovement(draft);
    if (!checked.ok) { setErrors(checked.errors); focusInvalid(form.current); return; }
    const position = checked.value.position;
    const anchor = position.kind === "after_observation" ? anchors.current.get(position.observation_id) : null;
    if (anchor === undefined) { setErrors({ anchor: "選んだ残量確認を確かめられません。一覧を読み込み直してから選び直してください。" }); focusInvalid(form.current); return; }
    setErrors({});
    const refs = anchor ? [...base.refs, anchor] : base.refs;
    void command.send("inventory.movement.record", key => movementRecordPayload(key, base.product.id, refs, checked.value),
      () => onDone(`${movementKindLabels[checked.value.movement_kind]}を記録しました。今の在庫を計算し直しています。`));
  };
  const rebase = () => { if (command.locked) return; command.reset(); setBase(detail); };
  return (
    <PanelShell id="stock-movement" title="入出庫を記録" lede="実際にあった入庫・使用・廃棄・返品を1件残します。在庫が足りない計算になっても記録できます。購入や支払いは作りません。">
      {drifted && <MovedOn noun="品目の在庫" phase={command.phase} onRebase={rebase} />}
      <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
        <MovementFields id="stock-movement" draft={draft} onChange={change} errors={errors} disabled={command.locked || done} productId={detail.product.id} stateRevision={detail.state.ref.revision}
          unit={detail.product.unit} observationCount={detail.observation_count} onAnchorRefs={onAnchorRefs} />
        {draft.kind === "return" && <p className="lp2-hint">返品の根拠にする購入の選択は、今後この画面で選べるようにします。今は返品の事実だけを残します。</p>}
        <Status command={command} reload={reload} />
        <StaleRefusal phase={command.phase} label="最新の状態を読み込む" onRecheck={reload} />
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={command.locked || moved || done}>この内容で記録</button>
          <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) onClose(); }}>やめる</button>
        </div>
      </form>
    </PanelShell>
  );
}

// ---------- Current observation ----------
export function ObservationRecordPanel({ detail, today, reload, onDone, onClose, onStatus }: PanelProps) {
  const flow = useImpactFlow();
  const { command } = flow;
  const [initial] = useState(() => emptyObservationDraft(today, detail.product.domains));
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Partial<Record<ObservationField, string>>>({});
  const [content, setContent] = useState<ObservationContent | null>(null);
  const [affirmed, setAffirmed] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const done = command.phase.kind === "done";
  const dirty = !done && draftSignature(draft) !== draftSignature(initial);
  useUnsaved(dirty);
  useReport(onStatus, command.locked, dirty);
  const signature = draftSignature(draft);
  const impact = impactFor(flow.preview, signature);
  // Preview requests below reset the affirmation in the event that starts the new decision.
  const proposal = (value: ObservationContent): ImpactProposal => ({ action: "observation.record_current", product_id: detail.product.id, value: value.value });
  const check = (event: FormEvent) => {
    event.preventDefault();
    if (command.locked) return;
    const checked = checkObservation(draft);
    if (!checked.ok) { setErrors(checked.errors); focusInvalid(form.current); return; }
    setErrors({}); setContent(checked.value); setAffirmed(false);
    flow.start(proposal(checked.value), signature);
  };
  const save = () => {
    if (!impact || !content || !affirmed || command.locked || newerThan(detail, impact)) return;
    void command.send("inventory.observation.record_current", key => observationRecordPayload(key, detail.product.id, impact, content, true),
      () => onDone("今の残量を記録しました。これから先の在庫は、この確認を基準に計算します。"));
  };
  return (
    <PanelShell id="stock-observe" title={flow.step === "edit" ? "今の残量を確認" : "この確認で在庫がどう変わるか"} focusKey={flow.step}
      lede="実際に残りを確かめた結果を記録します。これより前に記録した入出庫は、すべてこの確認に含まれたものとして扱います。">
      <form ref={form} className="lp2-stack lp2-form" onSubmit={check} noValidate hidden={flow.step !== "edit"}>
        <ObservationFields id="stock-observe" draft={draft} onChange={next => { if (!command.locked) setDraft(next); }} errors={errors} disabled={command.locked || done} unit={detail.product.unit} />
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={command.locked || done}>在庫への影響を確認</button>
          <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) onClose(); }}>やめる</button>
        </div>
      </form>
      {flow.step === "confirm" && content && (
        <>
          <ContentFacts rows={observationRows(content, detail.product.unit)} />
          <ConfirmImpact impact={impact} loading={flow.preview.kind === "loading"} failure={flow.preview.kind === "failed" ? flow.preview.message : null} earlier={flow.earlier}
            drifted={newerThan(detail, impact)} command={command} unit={detail.product.unit} saveLabel="この残量で記録" ready={affirmed}
            onSave={save} onRecheck={() => { setAffirmed(false); flow.recheck(proposal(content), signature, reload); }} onBack={() => { setAffirmed(false); flow.back(); focusLater("stock-observe-kind-exact"); }} backLabel="入力に戻る" reload={reload}>
            <div className="lp2-stock-affirm">
              <label htmlFor="stock-observe-affirm">
                <input id="stock-observe-affirm" type="checkbox" checked={affirmed} disabled={command.locked || done} onChange={event => setAffirmed(event.target.checked)} />
                <span>これまでに記録した入出庫は、すべてこの確認より前に起きたもので、確かめた残りに含まれています。</span>
              </label>
              <p className="lp2-hint">確認した日は表示のための記録です。過去の日付を入れても、記録済みの入出庫の途中へ確認を差し込むことはしません。確認より後に起きたことがあれば、先に「やめる」で戻って記録してください。</p>
            </div>
          </ConfirmImpact>
        </>
      )}
    </PanelShell>
  );
}

// ---------- Observation correction ----------
export function ObservationCorrectPanel({ detail, observation, reload, onDone, onClose, onStatus }: PanelProps & { observation: InventoryObservationDto }) {
  const flow = useImpactFlow();
  const { command } = flow;
  const [initial] = useState(() => observationDraftOf(observation));
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Partial<Record<ObservationField | "same", string>>>({});
  const [content, setContent] = useState<ObservationContent | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const done = command.phase.kind === "done";
  const dirty = !done && draftSignature(draft) !== draftSignature(initial);
  useUnsaved(dirty);
  useReport(onStatus, command.locked, dirty);
  const signature = draftSignature(draft);
  const impact = impactFor(flow.preview, signature);
  const proposal = (value: ObservationContent): ImpactProposal => ({ action: "observation.correct", observation_id: observation.id, value: value.value });
  const check = (event: FormEvent) => {
    event.preventDefault();
    if (command.locked) return;
    if (!dirty) { setErrors({ same: "変更がありません。訂正する値を入力してください。" }); return; }
    const checked = checkObservation(draft);
    if (!checked.ok) { setErrors(checked.errors); focusInvalid(form.current); return; }
    setErrors({}); setContent(checked.value);
    flow.start(proposal(checked.value), signature);
  };
  const save = () => {
    if (!impact || !content || command.locked || newerThan(detail, impact)) return;
    void command.send("inventory.observation.correct", key => observationCorrectPayload(key, observation.id, impact, content),
      () => onDone(`${observation.sequence}回目の確認を訂正しました。この確認に含まれる入出庫の範囲は変わりません。`));
  };
  return (
    <PanelShell id="stock-observation-correct" title={flow.step === "edit" ? `${observation.sequence}回目の確認を訂正` : "訂正で在庫がどう変わるか"} focusKey={flow.step}
      lede="同じ確認の値・日付・領域を直します。この確認の後に記録した入出庫は、訂正しても確認に含めません。">
      <form ref={form} className="lp2-stack lp2-form" onSubmit={check} noValidate hidden={flow.step !== "edit"}>
        <p>訂正前: {observationValueText(observation.value, detail.product.unit)}・{dateText(observation.observed_on, "確認日なし")}・{domainText(observation.domains)}</p>
        <ObservationFields id="stock-observation-correct" draft={draft} onChange={next => { if (!command.locked) { setDraft(next); setErrors({}); } }} errors={errors} disabled={command.locked || done} unit={detail.product.unit} />
        {errors.same && <p role="alert" className="lp2-error">{errors.same}</p>}
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={command.locked || done}>在庫への影響を確認</button>
          <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) onClose(); }}>やめる</button>
        </div>
      </form>
      {flow.step === "confirm" && content && (
        <>
          <ContentFacts rows={observationRows(content, detail.product.unit)} />
          <ConfirmImpact impact={impact} loading={flow.preview.kind === "loading"} failure={flow.preview.kind === "failed" ? flow.preview.message : null} earlier={flow.earlier}
            drifted={newerThan(detail, impact)} command={command} unit={detail.product.unit} saveLabel="この内容で訂正" ready
            onSave={save} onRecheck={() => flow.recheck(proposal(content), signature, reload)} onBack={() => { flow.back(); focusLater("stock-observation-correct-kind-exact"); }} backLabel="入力に戻る" reload={reload} />
        </>
      )}
    </PanelShell>
  );
}

// ---------- Movement correction ----------
/** The return proof a correction keeps: shown with its source and whether that line has ended. */
export function ProofNote({ movement, state, returnTo }: { movement: InventoryMovementDto; state: ViewState; returnTo: string }) {
  const proof = movement.return_proof;
  if (!proof) return null;
  return (
    <p className="lp2-hint" data-testid="return-proof">
      返品の根拠: <Link href={purchaseHref(proof.purchase_id, state, returnTo)}>{proof.title}</Link>（{dateText(proof.purchased_on, "購入日不明")}）
      {proof.status !== "active" && <span className="lp2-badge lp2-badge-off" data-testid="return-proof-ended">明細は取消・訂正済み（過去の根拠として残ります）</span>}
    </p>
  );
}
export function MovementReplacePanel({ detail, movement, state, returnTo, reload, onDone, onClose, onStatus }: PanelProps & { movement: InventoryMovementDto }) {
  const flow = useImpactFlow();
  const { command } = flow;
  const [initial] = useState(() => movementDraftOf(movement));
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Partial<Record<MovementField | "same", string>>>({});
  const [content, setContent] = useState<MovementContent | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const noRefs = useCallback(() => {}, []);
  const done = command.phase.kind === "done";
  const dirty = !done && draftSignature(draft) !== draftSignature(initial);
  useUnsaved(dirty);
  useReport(onStatus, command.locked, dirty);
  const signature = draftSignature(draft);
  const impact = impactFor(flow.preview, signature);
  // An existing proof is evidence: the correction keeps it unchanged, so the kind stays a return.
  const proofId = movement.return_proof?.purchase_line_id ?? null;
  const anchorLabel = movement.position.kind === "after_observation" ? `${movement.position.observation_sequence}回目の残量確認${movement.position.observation_status === "active" ? "" : "（取消済み）"}` : null;
  const proposal = (value: MovementContent): ImpactProposal => ({ action: "movement.replace", movement_id: movement.id, replacement: { movement_kind: value.movement_kind, quantity: value.quantity, position: value.position, proof_id: proofId } });
  const check = (event: FormEvent) => {
    event.preventDefault();
    if (command.locked) return;
    if (!dirty) { setErrors({ same: "変更がありません。訂正する内容を入力してください。" }); return; }
    const checked = checkMovement(draft);
    if (!checked.ok) { setErrors(checked.errors); focusInvalid(form.current); return; }
    setErrors({}); setContent(checked.value);
    flow.start(proposal(checked.value), signature);
  };
  const save = () => {
    if (!impact || !content || command.locked || newerThan(detail, impact)) return;
    void command.send("inventory.movement.replace", key => movementReplacePayload(key, movement.id, impact, content, proofId),
      () => onDone("入出庫を訂正しました。元の記録は取消済みとして履歴に残り、訂正後の記録に置き換わりました。"));
  };
  const anchorName = (content: MovementContent) => content.position.kind === "after_observation" ? (content.position.observation_id === movement.position.observation_id ? anchorLabel : "選んだ残量確認") : null;
  return (
    <PanelShell id="stock-movement-correct" title={flow.step === "edit" ? "入出庫を訂正" : "訂正で在庫がどう変わるか"} focusKey={flow.step}
      lede="元の記録を取消済みとして残し、訂正後の記録に置き換えます。品目は変えられません。">
      <form ref={form} className="lp2-stack lp2-form" onSubmit={check} noValidate hidden={flow.step !== "edit"}>
        <p>訂正前: {movementKindLabels[movement.movement_kind]} {movementAmountText(movement, detail.product.unit)}・{dateText(movement.occurred_on)}・{positionText(movement.position)}</p>
        {movement.placement === "covered" && <p className="lp2-hint">この記録は残量確認に含まれています。訂正しても、確認に含まれていた関係は引き継ぎ、確認より後の出来事には変わりません。</p>}
        <ProofNote movement={movement} state={state} returnTo={returnTo} />
        <MovementFields id="stock-movement-correct" draft={draft} onChange={next => { if (!command.locked) { setDraft(next); setErrors({}); } }} errors={errors} disabled={command.locked || done}
          productId={detail.product.id} stateRevision={detail.state.ref.revision} unit={detail.product.unit} observationCount={detail.observation_count} onAnchorRefs={noRefs}
          coverage={movement.coverage_revision} anchorFallback={anchorLabel && movement.position.observation_id ? { id: movement.position.observation_id, label: anchorLabel } : null}
          kindFixed={proofId ? <p className="lp2-hint">返品の根拠を残すため、種類は「返品」のままにします。根拠を外す訂正は今後対応します。</p> : undefined} />
        {errors.same && <p role="alert" className="lp2-error">{errors.same}</p>}
        <div className="lp2-actions">
          <button type="submit" className="lp2-button lp2-primary" disabled={command.locked || done}>在庫への影響を確認</button>
          <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => { if (confirmDiscard(dirty)) onClose(); }}>やめる</button>
        </div>
      </form>
      {flow.step === "confirm" && content && (
        <>
          <ContentFacts rows={[...movementRows(content, detail.product.unit, anchorName(content)), ...(proofId ? [["返品の根拠", "そのまま引き継ぎます"] as [string, ReactNode]] : [])]} />
          <ConfirmImpact impact={impact} loading={flow.preview.kind === "loading"} failure={flow.preview.kind === "failed" ? flow.preview.message : null} earlier={flow.earlier}
            drifted={newerThan(detail, impact)} command={command} unit={detail.product.unit} saveLabel="この内容で訂正" ready
            onSave={save} onRecheck={() => flow.recheck(proposal(content), signature, reload)} onBack={() => { flow.back(); focusLater("stock-movement-correct-quantity"); }} backLabel="入力に戻る" reload={reload} />
        </>
      )}
    </PanelShell>
  );
}

// ---------- Cancellations ----------
/** A cancellation previews its impact as soon as it opens; confirm sends that preview's basis. */
function CancelPanel({ id, title, lede, summary, proposal, kind, payload, doneText, detail, reload, onDone, onClose, onStatus }: {
  id: string; title: string; lede: ReactNode; summary: ReactNode; proposal: ImpactProposal; kind: string; payload(key: string, impact: InventoryImpact): object; doneText: string;
} & Omit<PanelProps, "today" | "state" | "returnTo">) {
  const command = useCommand();
  const { preview, ask } = useImpactPreview();
  const [earlier, setEarlier] = useState<InventoryImpact | null>(null);
  const signature = JSON.stringify(proposal);
  const impact = impactFor(preview, signature);
  useEffect(() => { void ask(proposal, signature); }, [ask, proposal, signature]);
  useReport(onStatus, command.locked, false);
  const recheck = () => { if (command.locked) return; command.reset(); setEarlier(current => impact ?? current); reload(); void ask(proposal, signature); };
  const save = () => {
    if (!impact || command.locked || newerThan(detail, impact)) return;
    void command.send(kind, key => payload(key, impact), () => onDone(doneText));
  };
  return (
    <PanelShell id={id} title={title} lede={lede}>
      {summary}
      <ConfirmImpact impact={impact} loading={preview.kind === "loading"} failure={preview.kind === "failed" ? preview.message : null} earlier={earlier}
        drifted={newerThan(detail, impact)} command={command} unit={detail.product.unit} saveLabel="取消を確定する" danger ready
        onSave={save} onRecheck={recheck} onBack={onClose} backLabel="やめる" reload={reload} />
    </PanelShell>
  );
}
export function MovementCancelPanel({ movement, ...props }: PanelProps & { movement: InventoryMovementDto }) {
  const [proposal] = useState<ImpactProposal>(() => ({ action: "movement.cancel", movement_id: movement.id }));
  return (
    <CancelPanel id="stock-movement-cancel" title="この入出庫を取消しますか？" proposal={proposal} kind="inventory.movement.cancel" {...props}
      payload={(key, impact) => movementCancelPayload(key, movement.id, impact)} doneText="入出庫を取消しました。取消した記録は履歴に残ります。"
      lede="取消した記録は履歴として残ります。残量確認に含まれていた記録を取消しても、確認した量は書き換えません。"
      summary={<p>{movementKindLabels[movement.movement_kind]} {movementAmountText(movement, props.detail.product.unit)}・{dateText(movement.occurred_on)}・{positionText(movement.position)}</p>} />
  );
}
export function ObservationCancelPanel({ observation, ...props }: PanelProps & { observation: InventoryObservationDto }) {
  const [proposal] = useState<ImpactProposal>(() => ({ action: "observation.cancel", observation_id: observation.id }));
  return (
    <CancelPanel id="stock-observation-cancel" title={`${observation.sequence}回目の確認を取消しますか？`} proposal={proposal} kind="inventory.observation.cancel" {...props}
      payload={(key, impact) => observationCancelPayload(key, observation.id, impact)} doneText={`${observation.sequence}回目の確認を取消しました。取消した確認も履歴に残ります。`}
      lede="取消した確認も履歴に残り、その確認を区切りにした入出庫の前後関係は変わりません。計算の基準は、直前の有効な確認に戻ります。"
      summary={<p>{observationValueText(observation.value, props.detail.product.unit)}・{dateText(observation.observed_on, "確認日なし")}・{domainText(observation.domains)}</p>} />
  );
}
