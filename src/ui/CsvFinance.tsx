"use client";

import { useMemo, useRef, useState } from "react";
import type { AppSnapshot } from "../contracts/domain";
import { CSV_LIMIT, csvTemplate, displayCsv, previewCsv, type CsvExportFilter, type CsvPreviewRow } from "../contracts/csv";
import { expenseCategories, transactionKinds } from "../contracts/lifestyle";
import type { LifeCommand } from "./LifestylePages";

function download(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function CsvFinance({ snapshot, disabled, command }: { snapshot: AppSnapshot; disabled: boolean; command: LifeCommand }) {
  const [text, setText] = useState<string | null>(null), [error, setError] = useState(""), [selected, setSelected] = useState<number[]>([]), [confirming, setConfirming] = useState(false);
  const readSequence = useRef(0);
  const [from, setFrom] = useState(""), [to, setTo] = useState(""), [kind, setKind] = useState(""), [status, setStatus] = useState(""), [confirmation, setConfirmation] = useState("");
  const preview = useMemo(() => {
    if (text === null) return { rows: [] as CsvPreviewRow[], error: "" };
    try { return { rows: previewCsv(text, snapshot.state.lifestyle.expenses, snapshot.today.date), error: "" }; }
    catch (cause) { return { rows: [] as CsvPreviewRow[], error: cause instanceof Error ? cause.message : "CSVを確認してください" }; }
  }, [text, snapshot.state.lifestyle.expenses, snapshot.today.date]);
  const chosen = preview.rows.filter(row => selected.includes(row.row) && !row.duplicate && row.errors.length === 0);
  async function read(file?: File) {
    if (!file) return;
    const sequence = ++readSequence.current;
    setText(null); setSelected([]); setConfirming(false); setError("");
    try {
      if (file.size > CSV_LIMIT) throw new Error("CSVはUTF-8で512,000バイト以内にしてください");
      const value = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (sequence !== readSequence.current) return;
      previewCsv(value, snapshot.state.lifestyle.expenses, snapshot.today.date); setText(value);
    } catch (cause) { if (sequence === readSequence.current) setError(cause instanceof Error ? cause.message : "UTF-8のCSVを指定してください"); }
  }
  return <section className="lp-panel"><h2>取引のCSV取込・表示用出力</h2>
    <p className="lp-muted">取込は支出・収入の実績（paid）のみ。JPYの正の整数金額、出所sourceとその出所内で変わらないexternal_idを指定します。confirmedは確認済み、unconfirmedは未確認です。予定・返金・振替・口座・配分内訳は通常の画面で登録してください。</p>
    <div className="lp-inline-actions"><button className="lp-button secondary" disabled={disabled} onClick={() => download(csvTemplate, "lifepilot-import-template.csv")}>取込テンプレート</button>
      <label className="lp-button secondary lp-upload">CSVを確認<input aria-label="取引CSVを読み込む" type="file" accept=".csv,text/csv" disabled={disabled} onChange={event => { void read(event.target.files?.[0]); event.target.value = ""; }} /></label></div>
    {(error || preview.error) && <p role="alert" className="lp-error">{error || preview.error}</p>}
    {!!preview.rows.length && <><p>全{preview.rows.length}行 · 保存可能{preview.rows.filter(row => !row.errors.length && !row.duplicate).length}行。選択した行だけを登録します。同じ出所とID、または既存と同じ内容は重複扱いです。</p>
      <div style={{overflowX: "auto"}}><table><caption>取込プレビュー（行番号はCSVのレコード番号）</caption><thead><tr><th>選択</th><th>行</th><th>日付・内容</th><th>種類・金額・分類</th><th>確認</th><th>判定</th></tr></thead><tbody>{preview.rows.map(row => <tr key={row.row}>
        <td><input aria-label={`${row.row}行目を取り込む`} type="checkbox" disabled={disabled || confirming || row.duplicate || !!row.errors.length} checked={selected.includes(row.row)} onChange={event => setSelected(previous => event.target.checked ? [...previous, row.row] : previous.filter(n => n !== row.row))} /></td><td>{row.row}</td>
        <td>{row.cells[2]} · {row.cells[3]}<br />{row.cells[0]} / {row.cells[1]} · {row.cells[6]}</td><td>{row.value ? `${transactionKinds[row.value.kind]} · ${row.value.amount}円 · ${expenseCategories[row.value.category]}` : row.cells[4]}</td>
        <td>{row.value?.confirmation === "confirmed" ? "確認済み実績" : "未確認"}</td><td>{row.errors.length ? row.errors.join("、") : row.duplicate ? "重複（選択不可）" : "保存可能"}</td></tr>)}</tbody></table></div>
      {confirming ? <div role="group" aria-label="CSV取込の最終確認"><p>表示した選択{chosen.length}行を取引として保存します。未確認は確認済み集計に含めません。サーバーでも重複と最新の状態を再検証します。</p><button className="lp-button" disabled={disabled || !chosen.length} onClick={() => command("csv.import", { text, selected_rows: chosen.map(row => row.row) }, snapshot.state.revision, () => { setText(null); setSelected([]); setConfirming(false); })}>確認して{chosen.length}件を取り込む</button><button className="lp-text-button" disabled={disabled} onClick={() => setConfirming(false)}>選択へ戻る</button></div>
        : <button className="lp-button" disabled={disabled || !chosen.length} onClick={() => setConfirming(true)}>選択{chosen.length}件の登録を確認</button>}</>}
    <h3>表示用CSV</h3><p className="lp-muted">予定・取消・未確認の区別と配分内訳を含みます。表示用のため取込テンプレートとは別形式です。JSONバックアップで完全復元できます。</p>
    <div className="lp-form-grid"><label className="lp-field">開始日<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label><label className="lp-field">終了日<input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
      <label className="lp-field">種類<select value={kind} onChange={e => setKind(e.target.value)}><option value="">すべて</option>{Object.entries(transactionKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label className="lp-field">状態<select value={status} onChange={e => setStatus(e.target.value)}><option value="">すべて</option><option value="planned">予定</option><option value="paid">実績</option><option value="cancelled">取消</option></select></label>
      <label className="lp-field">確認<select value={confirmation} onChange={e => setConfirmation(e.target.value)}><option value="">すべて</option><option value="confirmed">確認済み</option><option value="unconfirmed">未確認</option></select></label></div>
    <button className="lp-button secondary" disabled={disabled || (!!from && !!to && from > to)} onClick={() => download(displayCsv(snapshot.state.lifestyle.expenses, { from, to, kind: (kind || undefined) as CsvExportFilter["kind"], status: (status || undefined) as CsvExportFilter["status"], confirmation: (confirmation || undefined) as CsvExportFilter["confirmation"] }, snapshot.state.lifestyle.payment_plans), "lifepilot-transactions-display.csv")}>表示用CSVを書き出す</button>
  </section>;
}
