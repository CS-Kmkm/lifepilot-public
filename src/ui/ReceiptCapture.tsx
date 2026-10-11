"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Image from "next/image";
import type { AppSnapshot } from "../contracts/domain";
import { expenseCategories, type Expense } from "../contracts/lifestyle";
// receipt-math is zod-free; importing only types from contracts/receipts keeps the schema library out of the browser bundle.
import { MAX_RECEIPT_BYTES, RECEIPT_MIME_TYPES, duplicateExpenses, duplicateReceiptPurchases, partOfSplitReceipt, purchasedQuantity, receiptAllocations, receiptAmounts, receiptDraftProblem, type ReceiptDraft } from "../contracts/receipt-math";
import type { ReceiptProvider, ReceiptSummary } from "../contracts/receipts";
import type { LifeCommand } from "./LifestylePages";
import { FinanceConfirm } from "./FinanceTransactions";
import { ReceiptInventory, type ReceiptInventoryStock } from "./ReceiptInventory";
import { ReceiptMappings } from "./ReceiptMappings";

const money = (n: number) => `${n.toLocaleString("ja-JP")}円`;
const number = (s: string) => s === "" ? null : Number(s);
const hasReceiptDetails = (draft: ReceiptDraft) => receiptAmounts(draft)?.some(amount => amount > 0) ?? false;
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="lp-field"><span>{label}</span>{children}</label>; }
function Categories() { return <>{Object.entries(expenseCategories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</>; }
async function request<T>(url: string, body?: unknown, raw?: { blob: Blob; mime: string }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, raw ? { method: "POST", headers: { "Content-Type": raw.mime }, body: raw.blob, cache: "no-store" }
      : { method: body === undefined ? "GET" : "POST", headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  } catch { throw new Error("サーバーに接続できませんでした。通信状態を確認し、最新の状態を取得してから操作の結果を確認してください。"); }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message ?? "処理を確認できません。最新の状態を取得してください。");
  return result;
}
type Provider = { id: ReceiptProvider; label: string; available: boolean; model: string; timeout_seconds: number | null };
const MAX_EDGE = 2048;
const isHeic = (file: File) => /^image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name);
const HEIC_HELP = "このブラウザではHEIC画像を変換できませんでした。iPhoneの「設定 > カメラ > フォーマット」で「互換性優先」を選ぶか、写真をJPEGで書き出してから選んでください。";
/**
 * Supported images within the pilot limit are kept byte-for-byte. Larger photos, and HEIC photos where the browser
 * can decode them (Safari), are re-encoded as JPEG on the device instead of being rejected.
 */
async function fitForUpload(file: File): Promise<{ blob: Blob; mime: string; resized: boolean }> {
  const supported = (RECEIPT_MIME_TYPES as readonly string[]).includes(file.type);
  if (supported && file.size <= MAX_RECEIPT_BYTES) return { blob: file, mime: file.type, resized: false };
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error(isHeic(file) ? HEIC_HELP : "画像を読み込めませんでした。JPEG・PNG・WebPの画像を選んでください。"); });
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.75, 0.6]) {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= MAX_RECEIPT_BYTES) return { blob, mime: "image/jpeg", resized: file.size > MAX_RECEIPT_BYTES };
    }
  } finally { bitmap.close(); }
  throw new Error("画像を3MiB以内に縮小できませんでした。撮影サイズを小さくしてください。");
}
type Props = { snapshot: AppSnapshot; disabled: boolean; command: LifeCommand; refresh: () => Promise<void>; commandError?: string };

export function ReceiptCapture({ snapshot, disabled, command, refresh, commandError }: Props) {
  const receipts = snapshot.state.receipts ?? [];
  const [providers, setProviders] = useState<Provider[]>([]), [provider, setProvider] = useState<ReceiptProvider>("local");
  const [selected, setSelected] = useState<string | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const [analyzing, setAnalyzing] = useState<string | null>(null), [progress, setProgress] = useState<ReceiptSummary | null>(null);
  const analysisFlight = useRef(false);
  const cancelledAnalysis = useRef<string | null>(null);
  const uploadKey = useRef<{ file: File; key: string; revision: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Unsaved corrections live in the review form; switching receipts or uploading would silently discard them.
  const dirty = useRef(false);
  const markDirty = useCallback((value: boolean) => { dirty.current = value; }, []);
  const leave = () => !dirty.current || window.confirm("未保存の訂正があります。破棄して続けますか？下書きを保存すると後で続けられます。");
  const choose = (target: HTMLInputElement) => { const file = target.files?.[0]; if (!file) return; if (!leave()) { target.value = ""; return; } void upload(file); };
  useEffect(() => { let live = true; void request<{ providers: Provider[] }>("/api/receipts").then(r => { if (live) { setProviders(r.providers); setProvider(r.providers.find(p => p.available)?.id ?? "local"); } }).catch(e => { if (live) setError(e.message); }); return () => { live = false; }; }, []);
  async function work(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(""); setMessage("");
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : "処理を確認できませんでした。"); }
    finally { try { await refresh(); } catch { setError(previous => `${previous} 一覧を更新できませんでした。最新の状態を取得してください。`); } inFlight.current = false; setBusy(false); }
  }
  async function upload(file: File) {
    if (!(RECEIPT_MIME_TYPES as readonly string[]).includes(file.type) && !isHeic(file)) { setError("JPEG・PNG・WebP・HEICの画像を選んでください。"); return; }
    await work(async () => {
      if (uploadKey.current?.file !== file) uploadKey.current = { file, key: crypto.randomUUID(), revision: snapshot.state.revision };
      // The image is sent as the raw body: no base64 inflation and no full-size string copies on the main thread.
      const fitted = await fitForUpload(file);
      const query = new URLSearchParams({ operation_key: uploadKey.current.key, expected_revision: String(uploadKey.current.revision), name: file.name.slice(0, 200) || "receipt" });
      const result = await request<{ receipt: ReceiptSummary; duplicate: boolean }>(`/api/receipts?${query}`, undefined, fitted);
      setSelected(result.receipt.id); setMessage(result.duplicate ? "同じ画像は保存済みです。既存のレシートを開きました。" : `画像を保存しました${fitted.resized ? "（3MiBを超えたため長辺2048pxのJPEGに縮小）" : fitted.mime !== file.type ? "（JPEGに変換）" : ""}。解析先を選んで読み取るか、手入力できます。`);
      uploadKey.current = null; if (input.current) input.current.value = "";
    });
  }
  const storedReceipt = receipts.find(r => r.id === selected);
  const receipt = progress?.id === selected && storedReceipt && progress.version >= storedReceipt.version ? progress : storedReceipt;
  const pollId = analyzing ?? (storedReceipt?.status === "processing" ? storedReceipt.id : null);
  useEffect(() => {
    if (!pollId) return;
    let live = true;
    let polling = false;
    const poll = async () => {
      if (polling) return; polling = true;
      try { const result = await request<{ receipt: ReceiptSummary }>(`/api/receipts/${pollId}/progress`); if (live) setProgress(result.receipt); }
      catch (cause) { if (live) setError(cause instanceof Error ? cause.message : "進捗を取得できませんでした。"); }
      finally { polling = false; }
    };
    void poll(); const timer = setInterval(() => void poll(), 1500);
    return () => { live = false; clearInterval(timer); };
  }, [pollId]);
  async function analyze(external: boolean) {
    if (!receipt || analysisFlight.current) return;
    if (receipt.edited && !window.confirm("保存した訂正は、新しい読取り結果で置き換わります。続けますか？")) return;
    analysisFlight.current = true; setAnalyzing(receipt.id); setError(""); setMessage("");
    cancelledAnalysis.current = null;
    try {
      const result = await request<{ discarded: boolean; message?: string; receipt?: ReceiptSummary }>("/api/receipts/analyze", { id: receipt.id, receipt_version: receipt.version, provider, external_consent: external });
      if (cancelledAnalysis.current !== receipt.id) setMessage(result.discarded ? result.message ?? "古い結果を破棄しました。" : result.receipt?.error ?? "読取り候補を作成しました。内容を確認してください。");
      if (result.receipt) setProgress(result.receipt);
    } catch (cause) { if (cancelledAnalysis.current !== receipt.id) setError(cause instanceof Error ? cause.message : "解析を確認できませんでした。"); }
    finally { analysisFlight.current = false; setAnalyzing(null); try { await refresh(); } catch { setError("一覧を更新できませんでした。最新の状態を取得してください。"); } }
  }
  async function cancel() {
    if (!receipt?.job) return;
    try {
      const result = await request<{ receipt: ReceiptSummary }>("/api/receipts/cancel", { id: receipt.id, receipt_version: receipt.version, job_id: receipt.job.id });
      cancelledAnalysis.current = receipt.id;
      setProgress(result.receipt); setMessage("解析を中止しました。今回の試行は回数に含まれます。手入力を続けられます。"); await refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "中止を確認できませんでした。"); }
  }
  const timeoutSeconds = providers.find(p => p.id === provider)?.timeout_seconds;
  const busyHint = timeoutSeconds ? `解析は最大${Math.ceil(timeoutSeconds / 60)}分ほどかかります。` : "";
  return <section className="lp-panel lp-life-panel lp-receipts"><h2>レシートから記録</h2><p>撮る・選ぶ → 読取りと分類 → 確認してまとめて登録。読めない箇所だけ直せます。</p>
    <div className="lp-form-grid"><Field label="レシート画像を選ぶ"><input ref={input} type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" disabled={disabled || busy} onChange={e => choose(e.target)} /></Field>
      <Field label="カメラでレシートを撮る"><input type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" capture="environment" disabled={disabled || busy} onChange={e => choose(e.target)} /></Field></div>
    <p className="lp-muted">3MiBを超える写真とHEIC（対応ブラウザのみ）はこの端末でJPEGに変換して保存します。画像の保存だけでは外部へ送信しません。支出への反映は確認後です。</p>
    {busy && <p role="status">処理中です。{busyHint}</p>}{error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    <button className="lp-text-button" disabled={disabled || busy} onClick={() => void work(async () => { setMessage("最新のレシートを取得しました。"); })}>レシートの最新の状態を取得</button>
    <ReceiptMappings snapshot={snapshot} command={command} disabled={disabled || busy} />
    {receipt && <ReceiptReview key={receipt.id} receipt={receipt} snapshot={snapshot} disabled={disabled || busy} command={command} commandError={commandError} close={() => setSelected(null)} onDirty={markDirty} provider={provider} setProvider={setProvider} providers={providers}
      analyzing={analyzing === receipt.id || receipt.status === "processing"} cancel={() => void cancel()} analyze={external => void analyze(external)} />}
    <details open={!receipt}><summary>保存したレシート（{receipts.length}件）</summary>{receipts.length === 0 && <p>まだレシートはありません。</p>}{receipts.toReversed().map(r => <article className="lp-life-row" key={r.id}><div><h3>{r.draft.store || r.original.name}</h3><p>{r.draft.date || "日付未確認"} · {r.draft.total === null ? "総額未確認" : money(r.draft.total)} · {r.status === "recorded" ? "登録済み" : r.status === "processing" ? "解析中" : r.status === "failed" ? "手入力・再試行できます" : "確認待ち"}</p></div><button className="lp-text-button" disabled={disabled || busy} onClick={() => { if (r.id === selected || leave()) setSelected(r.id); }}>このレシートを開く</button></article>)}</details>
  </section>;
}

/** quantity is null until the user confirms it: an unknown purchase quantity must never default to 1. */
type Stock = ReceiptInventoryStock;
function ReceiptReview({ receipt, snapshot, disabled, command, commandError, close, onDirty, provider, setProvider, providers, analyze, analyzing, cancel }: Omit<Props, "refresh"> & { receipt: ReceiptSummary; close: () => void; onDirty: (dirty: boolean) => void; provider: ReceiptProvider; setProvider: (v: ReceiptProvider) => void; providers: Provider[]; analyze: (external: boolean) => void; analyzing: boolean; cancel: () => void }) {
  const [draft, setDraft] = useState<ReceiptDraft>(() => structuredClone(receipt.draft)), [details, setDetails] = useState(hasReceiptDetails(receipt.draft));
  const [category, setCategory] = useState<Expense["category"]>(receipt.draft.items[0]?.category ?? "other"), [account, setAccount] = useState("");
  const [link, setLink] = useState(""), [acknowledged, setAcknowledged] = useState(false), [consent, setConsent] = useState(false), [stocks, setStocks] = useState<Stock[]>([]);
  const [dirty, setDirty] = useState(false), [error, setError] = useState(""), [showImage, setShowImage] = useState(false);
  const [baseDraft, setBaseDraft] = useState(() => JSON.stringify(receipt.draft));
  const [saved, setSaved] = useState(false);
  const [planUpdates, setPlanUpdates] = useState<string[]>([]);
  const productSignature = JSON.stringify(snapshot.state.lifestyle.products.map(p => [p.id, p.version, p.unit, p.usage_state]));
  const [reviewProducts, setReviewProducts] = useState(productSignature);
  if (reviewProducts !== productSignature) { setReviewProducts(productSignature); setStocks([]); setPlanUpdates([]); }
  const baseline = JSON.parse(baseDraft) as ReceiptDraft;
  // Choices outside the draft (account, category, details, link, stock) are not saved with it, so they also count as unsaved work.
  const choices = stocks.length > 0 || account !== "" || link !== "" || acknowledged || planUpdates.length > 0
    || category !== (baseline.items[0]?.category ?? "other") || details !== hasReceiptDetails(baseline);
  const unsaved = dirty || choices;
  const incomingDraft = JSON.stringify(receipt.draft);
  if ((baseDraft !== incomingDraft && !unsaved) || saved) {
    setBaseDraft(incomingDraft); setDraft(structuredClone(receipt.draft)); setDirty(false); setSaved(false);
    setStocks([]); setPlanUpdates([]); setDetails(hasReceiptDetails(receipt.draft));
    setCategory(receipt.draft.items[0]?.category ?? "other"); setAccount(""); setLink(""); setAcknowledged(false);
  }
  useEffect(() => { onDirty(unsaved); return () => onDirty(false); }, [unsaved, onDirty]);
  const life = snapshot.state.lifestyle, amounts = receiptAmounts(draft), allocations = receiptAllocations(draft, category, details && !!amounts);
  const duplicates = duplicateExpenses(life.expenses, draft);
  const purchases = duplicateReceiptPurchases(life.expenses, snapshot.state.receipts ?? [], draft, receipt.id);
  const recorded = receipt.status === "recorded";
  const knownItems = draft.items.length > 0 && draft.items.every(i => i.amount !== null);
  const itemTotal = draft.items.reduce((sum, i) => sum + (i.amount ?? 0), 0);
  const canConfirmZero = knownItems && itemTotal === draft.total && draft.adjustment === null;
  const change = (next: ReceiptDraft) => { setDraft(next); setDirty(true); setAcknowledged(false); setLink(""); setStocks([]); };
  const item = (index: number, patch: Partial<ReceiptDraft["items"][number]>) => change({ ...draft, items: draft.items.map((row, i) => i === index ? { ...row, ...patch } : row) });
  const payload = { id: receipt.id, receipt_version: receipt.version };
  const selectedProvider = providers.find(p => p.id === provider);
  const stocking = details && !!amounts && !link;
  // Shopping-list items whose quantity differs from this receipt's total for the product (same rule as the server).
  const planChanges = stocking ? [...new Set(stocks.map(s => s.product_id))].flatMap(id => {
    const product = life.products.find(p => p.id === id), planned = life.shopping.find(s => s.product_id === id && s.status === "needed");
    const lines = stocks.filter(s => s.product_id === id), purchased = purchasedQuantity(lines);
    if (!product || !planned || purchased === null || purchased === planned.quantity) return [];
    // The approval is tied to these exact quantities, so editing one asks again.
    return [{ product, planned: planned.quantity, purchased, lines: lines.length, key: `${id}:${planned.quantity}:${lines.map(s => `${s.index}=${s.quantity}`).join(",")}` }];
  }) : [];
  // Saving or re-analysing reloads the review, and the choices outside the draft are not saved with it.
  const dropChoices = () => !choices || window.confirm("支払口座・カテゴリ・明細集計・紐付け・在庫への反映の選択は下書きに保存されず、選び直しになります。続けますか？");
  function saveDraft() {
    if (!dropChoices()) return;
    const problem = receiptDraftProblem(draft);
    if (problem) { setError(`${problem.row === null ? "" : `品目${problem.row + 1}の`}入力を確認してください。品目名は空欄にせず、金額は整数の円で入力してください。`); return; }
    setError(""); command("receipt.edit", { ...payload, draft: { ...draft, items: draft.items.map(i => ({ ...i, name: i.name.trim() })) } }, snapshot.state.revision, () => setSaved(true));
  }
  return <div className="lp-receipt-review"><div className="lp-inline-actions"><h3>{recorded ? "登録したレシート" : "読取り内容を確認"}</h3><button className="lp-text-button" disabled={disabled} onClick={() => { if (!unsaved || window.confirm("未保存の訂正を閉じますか？下書きを保存すると後で続けられます。")) close(); }}>レシートを閉じる</button></div>
    {/* Rendered only while open: a closed details element still downloads eager images, and originals are never cached. */}
    <details onToggle={e => setShowImage(e.currentTarget.open)}><summary>レシート画像を見る</summary>{showImage && <Image unoptimized loading="lazy" width={1000} height={1400} className="lp-receipt-image" src={`/api/receipts/${receipt.id}/image`} alt={`${receipt.original.name}の原本`} />}</details>
    {receipt.error && <p role="alert">{receipt.error}</p>}
    {!recorded && <div className="lp-receipt-analysis"><Field label="読取り方法"><select value={provider} disabled={disabled} onChange={e => { setProvider(e.target.value as ReceiptProvider); setConsent(false); }}>{providers.map(p => <option key={p.id} value={p.id}>{p.label}{p.available ? "" : "（未設定）"}</option>)}</select></Field>
      {provider === "codex" && <label className="lp-receipt-check"><input type="checkbox" checked={consent} disabled={disabled} onChange={e => setConsent(e.target.checked)} />この画像をOpenAIへ送り、ChatGPTの利用枠を使って解析する</label>}
      {!selectedProvider?.available && <p>解析先は未設定です。ローカルモデルまたはCodex接続を設定すると使えます。下の欄から手入力もできます。</p>}
      {dirty && <p>訂正中です。再解析する前に下書きを保存してください。</p>}
      <button className="lp-button secondary" disabled={disabled || analyzing || dirty || !selectedProvider?.available || receipt.attempts >= 3 || provider === "codex" && !consent} onClick={() => { if (dropChoices()) analyze(consent); }}>{receipt.attempts ? "もう一度読み取る" : "読み取って自動分類"}</button><small> 試行 {receipt.attempts}/3。自動再送・有料APIへの切替はありません。</small>
      {analyzing && <><p role="status">{receipt.job?.phase === "generating" ? "生成中" : "待ち行列・解析の準備中"}。手入力を続けられます。訂正は解析結果で上書きしません。</p><button type="button" className="lp-button secondary" disabled={disabled || !receipt.job} onClick={cancel}>解析を中止</button></>}
      {unsaved && baseDraft !== incomingDraft && !analyzing && <p role="status">新しい読取り結果があります。手入力を保持しています。<button type="button" disabled={disabled} onClick={() => { if (window.confirm("手入力を破棄して読取り結果を使いますか？")) setSaved(true); }}>読取り結果を使う</button></p>}
    </div>}
    {!recorded && <form onKeyDown={e => { if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault(); }} onSubmit={e => {
      e.preventDefault();
      if (!draft.date || draft.total === null || draft.total <= 0 || !draft.store.trim()) { setError("購入日・店名・総額を確認してください。"); return; }
      const unknown = stocking ? stocks.find(s => s.quantity === null || !(s.quantity > 0)) : undefined;
      if (unknown) { setError(`品目${unknown.index + 1}の入庫数量を入力してください。レシートから数量を読めなかった品目は、確認した数量だけを入庫します。`); return; }
      const unapproved = planChanges.find(c => !planUpdates.includes(c.key));
      if (unapproved) { setError(`「${unapproved.product.name}」の買い物予定と今回の購入数量が違います。購入実績に合わせるか確認してください。`); return; }
      setError(""); command("receipt.confirm", { ...payload, draft, category, use_details: details && !!amounts, account_id: account || null, link_id: link || null, duplicate_acknowledged: acknowledged, stocks: stocking ? stocks : [], plan_updates: planChanges.filter(c => planUpdates.includes(c.key)).map(c => c.product.id), confirmed: true }, snapshot.state.revision, () => setSaved(true));
    }}>
      <fieldset className="lp-modal-fieldset" disabled={disabled || recorded}><div className="lp-form-grid">
        <Field label="レシートの購入日"><input required type="date" max={snapshot.today.date} value={draft.date ?? ""} onChange={e => change({ ...draft, date: e.target.value || null })} /></Field>
        <Field label="レシートの店名"><input required maxLength={200} value={draft.store} onChange={e => change({ ...draft, store: e.target.value })} /></Field>
        <Field label="レシートの総額（円）"><input required type="number" min="1" max="1000000000" step="1" value={draft.total ?? ""} onChange={e => change({ ...draft, total: number(e.target.value) })} /></Field>
        <Field label="支払口座（任意）"><select value={account} onChange={e => setAccount(e.target.value)}><option value="">未指定</option>{(life.accounts ?? []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
      </div>
      {draft.warnings.length > 0 && <div className="lp-life-alert"><strong>読取り時の確認点</strong><ul>{draft.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></div>}
      {draft.items.some(i => i.uncertain) && <p className="lp-life-alert">品目・分類の要確認 {draft.items.filter(i => i.uncertain).length}件。下の明細を確認してください。</p>}
      {/* Always visible: the model's own "uncertain" flag misses many wrong categories, so every row's category is shown for review. */}
      {draft.items.length > 0 && <ul className="lp-receipt-categories" aria-label="品目と分類の一覧">{draft.items.map((line, index) => <li key={index} className={line.uncertain ? "needs-review" : ""}><span>{line.name || `品目${index + 1}`}{line.uncertain && <small>（要確認）</small>}</span><span>{line.amount === null ? "金額未確認" : money(line.amount)}</span><select aria-label={`品目${index + 1}のカテゴリ`} value={line.category} onChange={e => item(index, { category: e.target.value as Expense["category"], uncertain: false })}><Categories /></select></li>)}</ul>}
      <label className="lp-receipt-check"><input type="checkbox" checked={details && !!amounts} disabled={!amounts} onChange={e => setDetails(e.target.checked)} />明細からカテゴリ別に集計する</label>
      {!amounts && <p className="lp-life-alert">明細の金額が総額を超えるか、総額が未確認です。値引きの対象を確認して訂正するか、総額だけ記録できます。</p>}
      {amounts && (draft.total ?? 0) > amounts.reduce((sum, amount) => sum + amount, 0) && <p className="lp-life-alert">差額{money((draft.total ?? 0) - amounts.reduce((sum, amount) => sum + amount, 0))}は「未分類・要確認」です。税・値引きの所属は推測しません。</p>}
      {canConfirmZero && <button type="button" className="lp-button secondary" onClick={() => { change({ ...draft, adjustment: 0 }); setDetails(true); }}>明細に税・値引きが含まれることを確認（調整0円）</button>}
      {(!details || !amounts) && <Field label="総額だけ記録する場合のカテゴリ"><select value={category} onChange={e => setCategory(e.target.value as Expense["category"])}><Categories /></select></Field>}
      <div className="lp-receipt-totals" aria-label="登録するカテゴリ集計">{allocations.map(a => <span key={a.category}>{expenseCategories[a.category]} <strong>{money(a.amount)}</strong></span>)}</div>
      <details open={!amounts || draft.items.some(i => i.uncertain)}><summary>品目名・金額・在庫への反映を訂正（{draft.items.length}件）</summary>
        {draft.items.map((line, index) => <div className={`lp-receipt-item ${line.uncertain ? "needs-review" : ""}`} key={index}>
          <div className="lp-form-grid"><Field label={`品目${index + 1}の名前`}><input required maxLength={200} value={line.name} onChange={e => item(index, { name: e.target.value })} /></Field>
            <Field label={`品目${index + 1}の金額（円）`}><input type="number" step="1" min="-1000000000" max="1000000000" value={line.amount ?? ""} onChange={e => item(index, { amount: number(e.target.value) })} /></Field></div>
          {line.uncertain && <p>要確認：読取りまたは分類に曖昧さがあります。</p>}{line.raw_name && line.raw_name !== line.name && <small>原文：{line.raw_name}</small>}
          {line.amount !== null && line.amount < 0 && <Field label={`品目${index + 1}の値引き対象`}><select value="" onChange={e => {
            const target = Number(e.target.value); if (e.target.value === "") return;
            const amount = draft.items[target].amount! + line.amount!;
            if (amount < 0) { setError("値引きが対象品目の金額を超えています。"); return; }
            change({ ...draft, items: draft.items.map((row, i) => i === target ? { ...row, amount, uncertain: false } : row).filter((_, i) => i !== index) }); setStocks([]);
          }}><option value="">対象を確認して選択</option>{draft.items.map((row, i) => i !== index && row.amount !== null && row.amount > 0 ? <option key={i} value={i}>{row.name}（{money(row.amount)}）</option> : null)}</select></Field>}
          <button type="button" className="lp-text-button" onClick={() => { change({ ...draft, items: draft.items.filter((_, i) => i !== index) }); setStocks([]); }}>品目{index + 1}を外す</button>
        </div>)}
        <button type="button" className="lp-text-button" disabled={draft.items.length >= 100} onClick={() => change({ ...draft, items: [...draft.items, { name: "", raw_name: "", amount: null, category, quantity: null, unit: "", uncertain: false }] })}>品目を追加</button>
        <Field label="明細の外にある税・値引きの合計（円）"><input type="number" min="-1000000000" max="1000000000" step="1" value={draft.adjustment ?? ""} onChange={e => change({ ...draft, adjustment: number(e.target.value) })} /></Field><p className="lp-muted">この欄は読取り・確認した調整額の参考記録です。入力しても集計金額は変わりません。明細に含まれていない税は正、値引きは負。内税や明細に反映済みの値引きは重ねて加減しません。在庫には確認した品目の金額だけを記録し、差額は未分類に残します。値引きの対象が不明で明細合計が総額を超える場合は、総額だけ記録できます。</p>
        {knownItems && draft.adjustment !== null && draft.total !== null && itemTotal + draft.adjustment !== draft.total && <p className="lp-life-alert">明細合計と参考の調整額は総額に一致していません。登録する集計は上の表示を確認してください。</p>}
      </details>
      {stocking && <ReceiptInventory key={productSignature} draft={draft} snapshot={snapshot} command={command} stocks={stocks} setStocks={setStocks} disabled={disabled} />}
      {(duplicates.length > 0 || purchases.length > 0) && <div className="lp-receipt-duplicates">{purchases.length > 0 && <><p>同じ日付・総額のレシートを登録済みです。同じ買い物を二重に記録していないか確認してください。</p><ul>{purchases.map(p => <li key={p.receipt_id}>{p.store || "店名未設定"} · {money(p.amount)}{p.transactions > 1 ? `（在庫の購入を含む${p.transactions}件の支出に分けて記録）` : ""}</li>)}</ul></>}{duplicates.length > 0 && <><p>同じ日付・総額の支出が{duplicates.length}件あります。</p><Field label="既存の支出へ紐付ける"><select value={link} onChange={e => setLink(e.target.value)}><option value="">新しい支出として登録</option>{duplicates.filter(e => e.confirmation === "confirmed" && !partOfSplitReceipt(life.expenses, e)).map(e => <option key={e.id} value={e.id}>{e.title} · {e.store || "店名未設定"} · {money(e.amount)}</option>)}</select></Field></>}{!link && <label className="lp-receipt-check"><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} />既存の支出・レシートとは別の購入です</label>}{link && <p>既存の金額・カテゴリ・口座を保持します。支出の追加と在庫反映は行いません。</p>}</div>}
      {planChanges.map(c => <label className="lp-receipt-check" key={c.product.id}><input type="checkbox" checked={planUpdates.includes(c.key)} onChange={e => setPlanUpdates(e.target.checked ? [...planUpdates, c.key] : planUpdates.filter(k => k !== c.key))} />「{c.product.name}」の買い物予定 {c.planned}{c.product.unit} → 今回の購入 {c.lines > 1 ? `合計${c.purchased}${c.product.unit}（${c.lines}行）` : `${c.purchased}${c.product.unit}`}。購入実績に合わせて予定を更新する</label>)}
      {stocks.length > 0 && stocking && <p>選択した{stocks.length}品目の商品・数量を確認してください。購入支出と残りの支出に分け、合計{money(draft.total ?? 0)}を1回だけ記録します。</p>}
      {error && <p role="alert">{error}</p>}
      {commandError && <p id={`receipt-error-${receipt.id}`} className="lp-life-alert">{commandError} ページ上部の共通表示枠から、同じ操作の再確認・最新の状態の取得・拒否された入力の修正を選べます。</p>}
      {!recorded && <div className="lp-inline-actions"><button type="submit" className="lp-button" aria-describedby={commandError ? `receipt-error-${receipt.id}` : undefined} disabled={!link && (duplicates.length > 0 || purchases.length > 0) && !acknowledged}>{link ? "確認して既存の支出へ紐付ける" : "確認してまとめて登録"}</button><button type="button" className="lp-button secondary" onClick={saveDraft}>下書きを保存</button></div>}
      </fieldset>
    </form>}
    {recorded && <><p>{draft.date} · {draft.store} · {money(draft.total ?? 0)}</p><p>登録済みです。訂正は支出の履歴、購入の取消は在庫・買い物から行えます。</p>{receipt.expense_ids.map(id => { const e = life.expenses.find(e => e.id === id); return <p key={id}>{e ? `${e.title} · ${money(e.amount)} · ${e.status === "cancelled" ? "取消済み" : "支払済み"}` : "関連する支出は削除済み"}</p>; })}</>}
    <FinanceConfirm label="レシート原本を削除" disabled={disabled} effect="画像・解析候補・下書き・履歴を削除します。登録済みの支出と在庫は残ります。" action={() => command("receipt.delete", payload, snapshot.state.revision, close)} />
  </div>;
}
