"use client";
import { ProductIdentity } from "../products/ProductIdentity";

import { useRef, useState } from "react";
import { BackLink, LoadState, Missing, RefreshProblem, StatusBadge } from "../detail";
import { Notices } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { useLoad, useView } from "../hooks";
import { domainText, isUuid, safeReturn, todayIn, type ViewState } from "../model";
import { confirmDiscard } from "../Shell";
import { productKindLabel } from "../resources/resourceApi";
import { MovementCancelPanel, MovementRecordPanel, MovementReplacePanel, ObservationCancelPanel, ObservationCorrectPanel, ObservationRecordPanel, type PanelProps, type PanelStatus } from "./actions";
import { emptyInventoryFilter } from "./filter";
import { MovementHistory, ObservationHistory } from "./history";
import { afterBaseText, baseText, inventoryDetailUrl, inventoryHref, inventoryListHref, lifetimeUnknownText, nextStep, openingText, recordedChangeText, trackingLabels,
  type InventoryDetailDto, type InventoryMovementDto, type InventoryObservationDto } from "./inventoryApi";
import { ActionMessage, focusLater, StockFigure } from "./parts";

type Panel =
  | { kind: "movement" } | { kind: "observe" }
  | { kind: "movement-correct" | "movement-cancel"; movement: InventoryMovementDto }
  | { kind: "observation-correct" | "observation-cancel"; observation: InventoryObservationDto };
/** The section id each action panel renders (PanelShell), so reopening the same action focuses it instead. */
const panelIds: Record<Panel["kind"], string> = {
  movement: "stock-movement", observe: "stock-observe", "movement-correct": "stock-movement-correct", "movement-cancel": "stock-movement-cancel",
  "observation-correct": "stock-observation-correct", "observation-cancel": "stock-observation-cancel",
};
const targetOf = (panel: Panel) => "movement" in panel ? panel.movement.id : "observation" in panel ? panel.observation.id : null;

/** /manage/inventory/[id]: one Product's current stock, its basis, every action and both complete histories. */
export function InventoryDetailView({ id }: { id: string }) {
  const { state: raw, notices, params, now } = useView();
  const state: ViewState = { ...raw, status: "active" };
  const back = safeReturn(params.get("return"), now) ?? inventoryListHref(state, emptyInventoryFilter);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<InventoryDetailDto>(valid ? inventoryDetailUrl(id) : null);
  if (!valid) return <Missing noun="在庫の品目" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="在庫" onReload={reload} />
      <LoadState outcome={current} noun="在庫の品目" back={back} onReload={reload}>
        {detail => <DetailBody key={detail.product.id} detail={detail} fresh={outcome?.kind === "ok"} reload={reload} state={state}
          here={inventoryHref(id, state, back)} today={todayIn(state.tz, now)} />}
      </LoadState>
    </div>
  );
}

function DetailBody({ detail, fresh, reload, state, here, today }: { detail: InventoryDetailDto; fresh: boolean; reload(): void; state: ViewState; here: string; today: string }) {
  const [open, setOpen] = useState<{ panel: Panel; opener: string; serial: number } | null>(null);
  const [status, setStatus] = useState<PanelStatus>({ locked: false, dirty: false });
  const [message, setMessage] = useState<{ text: string; serial: number } | null>(null);
  const serial = useRef(0);
  const { product, projection } = detail;
  const next = nextStep(projection);
  const busy = !fresh || status.locked;
  /** One action at a time: an unsettled Command is never replaced, typed input only after the person agrees. */
  const start = (panel: Panel, opener: string) => {
    if (status.locked) return;
    if (open && open.panel.kind === panel.kind && targetOf(open.panel) === targetOf(panel)) { focusLater(`${panelIds[panel.kind]}-title`); return; }
    if (open && !confirmDiscard(status.dirty)) return;
    setMessage(null);
    setOpen({ panel, opener, serial: ++serial.current });
  };
  const close = () => { const opener = open?.opener; setOpen(null); if (opener) focusLater(opener); };
  const done = (text: string) => { setOpen(null); setMessage({ text, serial: ++serial.current }); reload(); };
  const props: PanelProps = { detail, today, state, returnTo: here, reload, onDone: done, onClose: close, onStatus: setStatus };
  const panel = open && (() => {
    const p = open.panel;
    switch (p.kind) {
      case "movement": return <MovementRecordPanel key={open.serial} {...props} />;
      case "observe": return <ObservationRecordPanel key={open.serial} {...props} />;
      case "movement-correct": return <MovementReplacePanel key={open.serial} movement={p.movement} {...props} />;
      case "movement-cancel": return <MovementCancelPanel key={open.serial} movement={p.movement} {...props} />;
      case "observation-correct": return <ObservationCorrectPanel key={open.serial} observation={p.observation} {...props} />;
      case "observation-cancel": return <ObservationCancelPanel key={open.serial} observation={p.observation} {...props} />;
    }
  })();
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="stock-product-title" data-testid="stock-product">
        <p className="lp2-kicker">在庫の品目</p>
        <ProductIdentity id={product.id}/>
        <h1 id="stock-product-title">{product.name}</h1>
        <p className="lp2-stock-tags">
          <span className="lp2-badge" data-testid="stock-kind">{productKindLabel(product.product_kind)}</span>
          <span className={detail.state.tracking === "tracked" ? "lp2-badge lp2-badge-ok" : "lp2-badge lp2-stock-catalog"} data-testid="stock-tracking">{trackingLabels[detail.state.tracking]}</span>
          <span className="lp2-muted" data-testid="stock-unit">単位: {product.unit}</span>
          {product.status !== "active" && <StatusBadge status={product.status} />}
        </p>
        {message && <ActionMessage key={message.serial} id="stock-message" text={message.text} />}
        <div className="lp2-stock-now">
          <p className="lp2-stock-label">今の在庫</p>
          <StockFigure projection={projection} unit={product.unit} large testId="stock-current" />
        </div>
        <p className="lp2-stock-next" data-testid="stock-next">{next.text}</p>
        {detail.state.tracking === "catalog_only" && (
          <p className="lp2-notice" data-testid="stock-catalog-note">この品目は「品目の登録のみ」です。入出庫や残量確認を記録すると、在庫を管理する品目になります。</p>
        )}
        <div className="lp2-actions">
          <button type="button" id="stock-open-observe" className={next.observe ? "lp2-button lp2-primary" : "lp2-button"} disabled={busy} onClick={() => start({ kind: "observe" }, "stock-open-observe")}>今の残量を確認</button>
          <button type="button" id="stock-open-movement" className={next.observe ? "lp2-button" : "lp2-button lp2-primary"} disabled={busy} onClick={() => start({ kind: "movement" }, "stock-open-movement")}>入出庫を記録</button>
        </div>
        {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
        {status.locked && <p role="status" className="lp2-hint">送信した操作の結果を確かめるまで、ほかの操作は始められません。</p>}
      </article>

      {panel}

      <section className="lp2-card lp2-stack" aria-labelledby="stock-basis-title" data-testid="stock-basis">
        <HeadingHelp id="stock-basis-title" title="今の在庫の根拠" name="今の在庫" testId="stock-basis-help">
          <p>今の在庫は、最後の残量確認と、その後に記録した入出庫から計算します。残量確認の日付ではなく、確認との前後で数えます。</p>
        </HeadingHelp>
        <dl className="lp2-facts">
          <div><dt>計算の基準</dt><dd data-testid="stock-base">{baseText(projection, product.unit)}</dd></div>
          <div><dt>基準の後の入出庫</dt><dd data-testid="stock-after-base">{afterBaseText(projection, product.unit)}</dd></div>
          <div><dt>前後が分からない記録</dt><dd data-testid="stock-unresolved">{projection.unresolved_count}件</dd></div>
          <div><dt>最初にあった量</dt><dd data-testid="stock-opening">{openingText(projection)}</dd></div>
          <div><dt>記録上の増減（全期間）</dt><dd><span data-testid="stock-recorded">{recordedChangeText(projection, product.unit)}</span><span className="lp2-hint">（残りの量ではありません）</span></dd></div>
          <div><dt>数量が分からない記録</dt><dd data-testid="stock-lifetime-unknown">{lifetimeUnknownText(projection)}</dd></div>
          <div><dt>記録の件数</dt><dd data-testid="stock-counts">入出庫 {detail.movement_count}件（有効 {detail.active_movement_count}件・うち購入から {detail.active_receipt_count}件）・残量確認 {detail.observation_count}件（有効 {detail.active_observation_count}件）</dd></div>
          <div><dt>領域</dt><dd data-testid="stock-domains">{domainText(detail.domains)}</dd></div>
        </dl>
        {state.domains.length > 0 && <p className="lp2-hint" data-testid="stock-domain-note">表示中の領域（{domainText(state.domains)}）にかかわらず、この品目の在庫はすべての領域の記録から計算しています。</p>}
      </section>

      <MovementHistory productId={product.id} revision={detail.state.revision} unit={product.unit} state={state} returnTo={here} disabled={busy}
        onCorrect={(movement, opener) => start({ kind: "movement-correct", movement }, opener)} onCancel={(movement, opener) => start({ kind: "movement-cancel", movement }, opener)} />
      <ObservationHistory productId={product.id} revision={detail.state.revision} unit={product.unit} disabled={busy}
        onCorrect={(observation, opener) => start({ kind: "observation-correct", observation }, opener)} onCancel={(observation, opener) => start({ kind: "observation-cancel", observation }, opener)} />
    </>
  );
}
