"use client";

import { useMemo, useState } from "react";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem, sameRefs, StatusBadge } from "../detail";
import type { DiffRow } from "../drafts";
import { CommandStatus, DiffTable, Field, Notices } from "../fields";
import { CorrectionEvidence } from "../CorrectionEvidence";
import { useCommand, useLoad, useView } from "../hooks";
import { domainText, hrefWith, isUuid, safeReturn, todayIn, type ViewState } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import {
  domainSet, draftFromPurchase, lineSummary, parseAmount, productsOfLines, purchaseCancelPayload, purchaseCorrectPayload, purchaseDateText, purchaseDiffRows,
  paidTotalOf, refundableTotal, refundPayload, refundTargets, unallocatedRefundable, type PurchaseContent,
} from "./purchase";
import { PurchaseForm, useProductCatalog } from "./PurchaseForm";
import { PurchaseReconciliation } from "./PurchaseReconciliation";
import { positionLabels, stockRefusalCodes } from "./purchaseStock";
import { useReceiptStock } from "./PurchaseStockContext";
import { againEntryHref } from "../AgainPanel";
import { activeLines, formatYen, isWorkspaceDomain, productKindLabel, purchaseAbilities, purchaseUrl, quantityText, resourceState, workspaceHref, workspaceTitles, type PurchaseFacts, type PurchaseLineFact } from "./resourceApi";
import "./resources.css";

type Step = "view" | "correct" | "confirm" | "cancel" | "refund" | "refund-confirm";

/** /records/purchase/[id]: the source purchase, its active lines and dependent facts, and correction, cancellation or refund. */
export function PurchaseDetailView({ id }: { id: string }) {
  const { state: raw, notices, params, now } = useView();
  const state = resourceState(raw, params, now);
  const back = safeReturn(params.get("return"), now) ?? hrefWith("/records", state);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<PurchaseFacts>(valid ? purchaseUrl(id) : null);
  if (!valid) return <Missing noun="購入" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="購入" onReload={reload} />
      <LoadState outcome={current} noun="購入" back={back} onReload={reload}>
        {/* fresh: the shown facts answer the latest read, so their refs are current enough to start a Command from. */}
        {facts => <PurchaseBody key={facts.purchase.id} facts={facts} fresh={outcome?.kind === "ok"} reload={reload} state={state} now={now} />}
      </LoadState>
    </div>
  );
}

/** The period of the money view that contains the purchase date: the current one, else that date's month. */
function moneyPeriod(state: ViewState, date: string | null): ViewState {
  if (date === null || (date >= state.from && date <= state.to)) return state;
  const [year, month] = date.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { ...state, from: `${date.slice(0, 8)}01`, to: last };
}

/**
 * Where the lines an edit started from live after the purchase moved on. Another correction
 * replaces every line with a new id; a replaced line is followed to its replacement only when it is
 * the only replaced line and the replacement the only new line with its Product. Any other line is
 * compared as removed, and the typed line as added. This shapes the before/after comparison only:
 * purchase.correct sends no line ids and replaces every line.
 */
function carryLines(carried: ReadonlyMap<string, string>, before: readonly PurchaseLineFact[], after: readonly PurchaseLineFact[]): Map<string, string> {
  const next = new Map(carried);
  const gone = before.filter(line => !after.some(item => item.id === line.id));
  const added = after.filter(line => !before.some(item => item.id === line.id));
  for (const line of gone) {
    const replacements = added.filter(item => item.product_id === line.product_id);
    if (replacements.length === 1 && gone.filter(item => item.product_id === line.product_id).length === 1) next.set(line.id, replacements[0].id);
  }
  return next;
}
/** The line an origin id names now, through every rebase; bounded, as each step only reaches newer ids. */
function follow(carried: ReadonlyMap<string, string>, id: string): string {
  let current = id;
  for (let step = 0; step < carried.size && carried.has(current); step++) current = carried.get(current)!;
  return current;
}

function PurchaseBody({ facts, fresh, reload, state, now }: { facts: PurchaseFacts; fresh: boolean; reload(): void; state: ViewState; now: Date }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  // What an open correction, cancellation or refund started from. Its refs are sent, so a refetch
  // never silently turns an old edit into one against newer facts.
  const [base, setBase] = useState<PurchaseFacts | null>(null);
  // The facts the open operation first started from (its draft's lines), and where those lines live after rebases.
  const [first, setFirst] = useState<PurchaseFacts | null>(null);
  const [carried, setCarried] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [proposed, setProposed] = useState<PurchaseContent | null>(null);
  const [refunds, setRefunds] = useState<Record<string, string>>({});
  const [refundError, setRefundError] = useState("");
  const [message, setMessage] = useState("");
  const [reconciliationRequested, setReconciliationRequested] = useState(false);
  const target = base ?? facts;
  const drifted = base !== null && !sameRefs(base.refs, facts.refs);
  const moved = drifted && !command.locked;
  const purchase = facts.purchase;
  const { expense, editable, refundable } = purchaseAbilities(facts);
  const lines = activeLines(facts);
  const history = facts.lines.filter(line => line.status !== "active");
  const refundEntries = facts.transactions.filter(item => item.status === "active" && item.kind === "refund");
  const lineDomains = domainSet(lines.flatMap(line => line.domains));
  // The date offered when a correction gives an unknown date one: today under the shown page's clock.
  const today = todayIn(state.tz, now);
  // Whether a stock confirmation blocks correction/cancellation, and each stored receipt's own placement.
  const receipts = useReceiptStock(facts, facts.purchase.status === "active");
  const stockLocked = receipts.status === "ready" && receipts.observed.length > 0;
  const initial = useMemo(() => base ? draftFromPurchase(base, today, receipts.positions) : null, [base, today, receipts.positions]);
  // A rebased draft keeps the Products it started from, even if another correction replaced them.
  const ownProducts = useMemo(() => productsOfLines([...activeLines(target), ...(first ? activeLines(first) : [])]), [target, first]);
  const { choices, note } = useProductCatalog(state.tz, now, ownProducts, step === "correct" || step === "confirm");
  const targets = useMemo(() => refundTargets(target), [target]);
  // Typed refund amounts are unsaved input until sent; a sent refund is guarded by useCommand itself.
  useUnsaved((step === "refund" || step === "refund-confirm") && Object.values(refunds).some(value => value.trim() !== ""));

  const open = (next: Step) => { command.reset(); setMessage(""); setBase(facts); setFirst(facts); setCarried(new Map()); setRefunds({}); setRefundError(""); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setFirst(null); setCarried(new Map()); setProposed(null); setRefunds({}); };
  const finished = (text: string) => () => { close(); setMessage(text); reload(); };
  const rebase = () => {
    command.reset();
    if (base) setCarried(current => carryLines(current, activeLines(base), activeLines(facts)));
    setBase(facts);
  };
  // The typed lines name the lines they were seeded from; after a rebase they are compared with those lines' replacements.
  const compared = proposed && { ...proposed, lines: proposed.lines.map(line => line.origin ? { ...line, origin: follow(carried, line.origin) } : line) };
  const rows = compared ? purchaseDiffRows(target, compared, receipts.positions) : [];
  const refusal = command.phase.kind === "rejected" ? command.phase.code : null;
  const confirmCorrection = () => {
    if (!proposed || !base) return;
    void command.send("purchase.correct", key => purchaseCorrectPayload(key, proposed, target.purchase.id, base.refs),
      finished("訂正しました。表示は保存された内容です。金銭と在庫の画面にも同じ内容が反映されています。"));
  };
  const confirmCancel = () => {
    if (!base) return;
    void command.send("purchase.cancel", key => purchaseCancelPayload(key, target.purchase.id, base.refs),
      finished("取消しました。この購入の支出と記録上の在庫は、集計から外れました。"));
  };
  const refundParts = targets.flatMap(({ allocation }) => {
    const amount = parseAmount(refunds[allocation.id] ?? "");
    return amount ? [{ allocation_id: allocation.id, amount }] : [];
  });
  // Tax or fees left unallocated are refunded on their own, outside any line.
  const outside = unallocatedRefundable(target), outsideKey = "outside";
  const outsideAmount = parseAmount(refunds[outsideKey] ?? "") ?? 0;
  const refundTotal = refundParts.reduce((sum, part) => sum + part.amount, outsideAmount);
  const checkRefund = () => {
    const unreadable = [...targets.map(({ allocation }) => allocation.id), outsideKey].some(id => (refunds[id] ?? "").trim() !== "" && parseAmount(refunds[id]) === null);
    const over = targets.some(({ allocation, remaining }) => (parseAmount(refunds[allocation.id] ?? "") ?? 0) > remaining) || outsideAmount > outside;
    const error = unreadable ? "返金額は整数（円）で入力してください。"
      : over ? "明細ごとの返金額は、まだ返金していない金額以下にしてください。"
      : !refundParts.length && !outsideAmount ? "返金する金額を1つ以上入力してください。"
      : !Number.isSafeInteger(refundTotal) || refundTotal > refundableTotal(target) ? "返金の合計が、まだ返金していない支払いを超えています。" : "";
    setRefundError(error);
    if (!error) { command.reset(); setStep("refund-confirm"); }
  };
  const confirmRefund = () => {
    const original = purchaseAbilities(target).expense;
    if (!base || !original) return;
    void command.send("transaction.refund", key => refundPayload(key, original.id, refundParts, base.refs, outsideAmount),
      finished("返金を記録しました。金銭の画面では、元の購入日の支出から差し引いて表示します。在庫の数量は変わりません。"));
  };
  const status = (
    <>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />
      {refusal === "inventory_reconciliation_required" && (
        <div className="lp2-notice lp2-warn" data-testid="purchase-reconciliation-refused">
          <p>入庫先の品目に残量確認が記録されたため、保存していません。入力を閉じて最新の内容を読み込むと、「照合して訂正・取消する」から明細と在庫への影響を確認できます。</p>
          <button type="button" className="lp2-button" disabled={command.locked} onClick={() => { if (confirmDiscard(step === "confirm")) { setReconciliationRequested(true); command.reset(); close(); receipts.retry(); reload(); } }}>入力を閉じて最新を読み込む</button>
          <Link href={hrefWith("/manage/inventory", state)}>在庫で見る</Link>
        </div>
      )}
      {step === "confirm" && refusal && stockRefusalCodes.has(refusal) && proposed?.inventory_states.length ? (
        <p className="lp2-notice" data-testid="purchase-stock-recheck">在庫の状態が変わった可能性があります。「入力に戻る」で各品目の「最新の在庫の状態と比べる」を使い、確かめてからもう一度確認してください。</p>
      ) : null}
    </>
  );
  const movedOn = drifted && <MovedOn noun="購入" phase={command.phase} onRebase={rebase} />;
  const workspaces = lineDomains.filter(isWorkspaceDomain);
  const movementOf = (lineId: string) => facts.stock_movements.find(item => item.purchase_line_id === lineId && item.status === "active") ?? null;
  const refundRows: DiffRow[] = refundParts.map(part => {
    const entry = targets.find(item => item.allocation.id === part.allocation_id);
    return { label: entry?.line ? `明細「${entry.line.name}」` : "明細", before: `返金できる額 ${formatYen(entry?.remaining ?? 0)}`, after: `返金 ${formatYen(part.amount)}`, changed: true };
  }).concat(outsideAmount ? [{ label: "明細に配分していない金額（税・手数料など）", before: `返金できる額 ${formatYen(outside)}`, after: `返金 ${formatYen(outsideAmount)}`, changed: true }] : []);

  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-purchase-title">
        <p className="lp2-kicker">購入の記録</p>
        <h1 id="lp2-purchase-title">{purchase.title} <StatusBadge status={purchase.status} /></h1>
        {message && <p role="status" className="lp2-notice lp2-success">{message}</p>}
        <dl className="lp2-facts">
          <div><dt>購入日</dt><dd data-testid="purchase-date">{purchaseDateText(purchase.purchased_on)}</dd></div>
          <div><dt>支払い</dt><dd data-testid="purchase-expense">{expense ? formatYen(expense.amount) : "有効な支払いはありません"}</dd></div>
          {paidTotalOf(facts) !== null && <div><dt>明細の合計</dt><dd data-testid="purchase-line-total">{formatYen(activeLines(facts).reduce((sum, line) => sum + line.amount, 0))}（支払いとの差は税・手数料・値引きとして扱います）</dd></div>}
          {refundEntries.map(entry => <div key={entry.id}><dt>返金</dt><dd data-testid="purchase-refund">{formatYen(-entry.amount)}</dd></div>)}
          <div><dt>領域</dt><dd data-testid="purchase-domains">{lines.length ? domainText(lineDomains) : "有効な明細はありません"}</dd></div>
          <div><dt>状態</dt><dd data-testid="purchase-status">{purchase.status === "active" ? "有効（購入内容を集計に含めます）" : "取消済み（購入内容を集計に含めません）"}</dd></div>
        </dl>
        {purchase.status !== "active" && <p className="lp2-notice lp2-warn" data-testid="purchase-cancelled">この購入は取消済みです。訂正や返金はできません。以前の明細は下の履歴で確認できます。</p>}
        {purchase.status === "active" && !editable && <p className="lp2-notice" data-testid="purchase-locked">返金を記録した購入です。下の「照合して訂正・取消する」から、返金額を保って訂正できます。購入の取消では返金も取り消します。確定前に影響を確認できます。</p>}
        {editable && stockLocked && (
          <p className="lp2-notice" data-testid="purchase-stock-locked">
            入庫先の「{receipts.observed.join("」「")}」には残量確認の記録があります（取消済みの確認も含みます）。通常の訂正の代わりに、下の照合から訂正・取消できます。返金も記録できます。
            <Link href={hrefWith("/manage/inventory", state)}>在庫で見る</Link>
          </p>
        )}
        {step === "view" && purchase.status === "active" && lines.length > 0 && (
          <div className="lp2-actions">
            {/* #212: a new purchase with the same title and lines, dated today; this purchase is not changed. */}
            <Link className="lp2-button" href={againEntryHref({ type: "purchase", id: purchase.id }, state.tz, hrefWith(`/records/purchase/${purchase.id}`, state))}>同じ内容で記録</Link>
          </div>
        )}
        {step === "view" && (editable || refundable) && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              {editable && !stockLocked && <button type="button" className="lp2-button lp2-primary" onClick={() => open("correct")} disabled={!fresh || receipts.status !== "ready"}>訂正する</button>}
              {refundable && <button type="button" className="lp2-button" onClick={() => open("refund")} disabled={!fresh}>返金を記録</button>}
            </div>
            {editable && !stockLocked && (
              <div className="lp2-danger-zone">
                <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("cancel")} disabled={!fresh || receipts.status !== "ready"}>取消する</button>
                <span className="lp2-hint">支出と記録上の在庫を集計から外します（確認画面があります）。</span>
              </div>
            )}
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
            {editable && receipts.status === "loading" && <p role="status" className="lp2-hint">入庫先の残量確認の有無を読み込んでいます…</p>}
            {editable && receipts.status === "failed" && (
              <div role="alert" className="lp2-notice lp2-warn">
                <p>{receipts.failure} 入庫先に残量確認があるか分からないため、訂正・取消はまだ始められません。</p>
                <button type="button" className="lp2-button" onClick={receipts.retry}>読み込み直す</button>
              </div>
            )}
          </div>
        )}
        <nav aria-label="この購入の関連画面" className="lp2-related">
          <Link href={hrefWith("/manage/money", moneyPeriod(state, purchase.purchased_on))}>金銭で見る</Link>
          <Link href={hrefWith("/manage/inventory", state)}>在庫で見る</Link>
          {workspaces.map(domain => <Link key={domain} href={workspaceHref(domain, moneyPeriod(state, purchase.purchased_on))}>{workspaceTitles[domain]}</Link>)}
        </nav>
      </article>

      {/* An observed receipt or a recorded refund blocks the plain correction; this path reconciles them explicitly. */}
      {step === "view" && purchase.status === "active" && (reconciliationRequested || stockLocked || (!editable && refundEntries.length > 0)) && <PurchaseReconciliation facts={facts} reload={reload} />}
      {step === "view" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-lines-title">
          <h2 id="lp2-lines-title">明細と記録上の在庫</h2>
          {lines.length ? (
            <ul className="lp2-list" data-testid="purchase-lines">
              {lines.map(line => {
                const movement = movementOf(line.id);
                return (
                  <li key={line.id} data-testid="purchase-line-row" data-product-id={line.product_id}>
                    <p><strong>{line.name}</strong> <span className="lp2-badge">{productKindLabel(line.product_kind)}</span></p>
                    <p>{quantityText(line.quantity, line.unit)}・{formatYen(line.amount)}・{domainText(line.domains)}</p>
                    <p className="lp2-muted" data-testid="purchase-line-stock">
                      {line.product_kind === "durable" ? "衣服・耐久品の購入です。消耗品在庫には加えていません" : line.stock_effect === "none" ? "在庫には入れていません（購入の記録だけです）" : !movement ? "在庫への入庫の記録はありません" : movement.quantity === null ? "在庫に数量不明の入庫を1件記録（数量は増減に足していません）" : `在庫に${String(movement.quantity)}${line.unit}を記録`}
                      {movement && receipts.positions.get(line.id) && `・${positionLabels[receipts.positions.get(line.id)!.kind]}`}
                    </p>
                  </li>
                );
              })}
            </ul>
          ) : <p className="lp2-empty">有効な明細はありません。</p>}
          {history.length > 0 && (
            <details data-testid="purchase-history">
              <summary>以前の明細（訂正・取消で無効になったもの {history.length}件）</summary>
              <ul className="lp2-list">
                {history.map(line => <li key={line.id} className="lp2-cancelled"><span>{lineSummary(line)}</span> <StatusBadge status={line.status} /></li>)}
              </ul>
              <p className="lp2-hint">履歴は参照用です。訂正は有効な明細から始めます。</p>
            </details>
          )}
        </section>
      )}

      {(step === "correct" || step === "confirm") && initial && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-correct-title">
          <h2 id="lp2-correct-title">この購入を訂正</h2>
          <p className="lp2-muted">同じ購入のまま、明細・支出・記録上の在庫をまとめて置き換えます。置き換え前の明細は取消済みとして履歴に残ります。</p>
          <CorrectionEvidence recordId={purchase.id} />
          {movedOn}
          <div hidden={step === "confirm"}>
            <PurchaseForm id="correct" initial={initial} catalog={choices} catalogNote={note} newLineDomains={[]} submitLabel="変更内容を確認" locked={command.locked} mode="correct" refusal={refusal}
              onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
                  <p>保存後の金額と在庫は、サーバーに保存された内容を読み直して表示します。</p>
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
          <h2 id="lp2-cancel-title">この購入を取消しますか？</h2>
          {movedOn}
          <DiffTable caption="取消前と取消後" rows={[
            { label: "状態", before: "有効", after: "取消済み", changed: true },
            { label: "支出", before: expense ? formatYen(expense.amount) : "なし", after: "集計に含めない", changed: true },
            ...activeLines(target).map((line, index) => ({
              label: `明細${index + 1}「${line.name}」`, before: `${quantityText(line.quantity, line.unit)}・${formatYen(line.amount)}`,
              after: line.product_kind === "durable" ? "取消（消耗品在庫への加算はありません。所有物は保持します）" : line.stock_effect === "none" ? "取消（在庫への入庫はありません）" : line.quantity === null ? "取消（数量不明の入庫の記録も取り消します）" : "取消（この購入の入庫を記録上の在庫から外す。別に記録した使用・返品は残ります）", changed: true,
            })),
          ]} />
          <p>購入と明細は取消済みとして残ります。品目そのものは消しません。この操作は元に戻せないため、必要なら新しく記録し直してください。</p>
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmCancel} disabled={command.locked || moved}>購入を取消する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      {(step === "refund" || step === "refund-confirm") && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-refund-title">
          <h2 id="lp2-refund-title">返金を記録</h2>
          <p className="lp2-muted">返金された金額を明細ごとに入力します。在庫の数量は変わりません。返金後は「照合して訂正・取消する」から進みます。訂正では返金額を保ち、購入の取消では返金も取り消します。確定前に影響を確認できます。</p>
          {movedOn}
          <fieldset className="lp2-fieldset lp2-stack" disabled={command.locked || step === "refund-confirm"}>
            <legend>明細ごとの返金額（円）</legend>
            {targets.map(({ allocation, line, remaining }) => (
              <Field key={allocation.id} id={`refund-${allocation.id}`} label={`${line?.name ?? "明細"}（返金できる額 ${formatYen(remaining)}）`}>
                <input id={`refund-${allocation.id}`} type="text" inputMode="numeric" autoComplete="off" value={refunds[allocation.id] ?? ""} disabled={remaining <= 0}
                  onChange={event => setRefunds({ ...refunds, [allocation.id]: event.target.value })} />
              </Field>
            ))}
            {outside > 0 && (
              <Field id="refund-outside" label={`明細に配分していない金額（税・手数料など。返金できる額 ${formatYen(outside)}）`}>
                <input id="refund-outside" type="text" inputMode="numeric" autoComplete="off" value={refunds[outsideKey] ?? ""}
                  onChange={event => setRefunds({ ...refunds, [outsideKey]: event.target.value })} />
              </Field>
            )}
          </fieldset>
          <p role="status" data-testid="refund-total">返金の合計: {formatYen(refundTotal)}</p>
          {refundError && <p role="alert" className="lp2-error">{refundError}</p>}
          {step === "refund" ? (
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={checkRefund}>返金内容を確認</button>
              <button type="button" className="lp2-button lp2-quiet" onClick={() => { if (confirmDiscard(Object.values(refunds).some(value => value.trim() !== ""))) close(); }}>やめる</button>
            </div>
          ) : (
            <div className="lp2-stack">
              <DiffTable caption="記録する返金" rows={refundRows} />
              {status}
              <div className="lp2-actions">
                <button type="button" className="lp2-button lp2-primary" onClick={confirmRefund} disabled={command.locked || moved}>返金を記録する</button>
                <button type="button" className="lp2-button" onClick={() => { command.reset(); setStep("refund"); }} disabled={command.locked}>入力に戻る</button>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
