"use client";
import { useState } from "react";
import { getJson, postJson } from "../api";
import { Field } from "../fields";
import { formatDate } from "../model";
import { GuardedLink as Link, useUnsaved } from "../Shell";

/** What a new-format export file says about itself, read before anything is restored (DATA-07). */
interface BundleSummary { bundle: unknown; sourceOwner: string; exportedAt: string; from: string | null; to: string | null; records: number; cancelled: number }
const maximumBytes = 8 * 1024 * 1024;
/** A timestamp with any offset, as UTC ISO text; the preview shows every date and time in UTC. */
const utc = (timestamp: string) => { const time = Date.parse(timestamp); return Number.isNaN(time) ? null : new Date(time).toISOString(); };
const dateOf = (timestamp: string) => timestamp.slice(0, 10);
const timeText = (timestamp: string) => `${formatDate(dateOf(timestamp))} ${timestamp.slice(11, 16)}（UTC）`;

/** Reads only what the preview needs; the server checks the whole bundle again on restore. */
export function summarizeBundle(text: string): BundleSummary | null {
  let bundle: unknown;
  try { bundle = JSON.parse(text); } catch { return null; }
  if (typeof bundle !== "object" || bundle === null) return null;
  const { source_owner, exported_at, tables } = bundle as { source_owner?: unknown; exported_at?: unknown; tables?: { records?: unknown } };
  const exportedAt = typeof exported_at === "string" ? utc(exported_at) : null;
  if (typeof source_owner !== "string" || !exportedAt || !Array.isArray(tables?.records)) return null;
  const records = tables.records as { created_at?: unknown; status?: unknown }[];
  const created = records.flatMap(record => { const at = typeof record.created_at === "string" ? utc(record.created_at) : null; return at ? [at] : []; }).sort();
  return {
    bundle, sourceOwner: source_owner, exportedAt, from: created[0] ?? null, to: created.at(-1) ?? null,
    records: records.length, cancelled: records.filter(record => record.status !== "active").length,
  };
}

/**
 * New-format export and restore in settings. Before a restore the file's period and the limits are shown and must be
 * confirmed: an older backup brings back what was erased or cancelled after it, the target must be empty, and restored
 * sources stay stopped until re-authorized.
 */
export function BackupPanel() {
  const [exporting, setExporting] = useState(false), [exportProblem, setExportProblem] = useState("");
  const [summary, setSummary] = useState<BundleSummary | null>(null), [fileProblem, setFileProblem] = useState("");
  const [confirmed, setConfirmed] = useState(false), [mapped, setMapped] = useState(false), [restoring, setRestoring] = useState(false), [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  // After an answer that could not be read, the restore may already be stored: it is never sent again from here.
  const [uncertain, setUncertain] = useState(false);
  useUnsaved(!!summary && !result?.ok);
  const download = async () => {
    setExporting(true); setExportProblem("");
    const outcome = await getJson<unknown>("/api/lp2/export");
    setExporting(false);
    if (outcome.kind !== "ok") { setExportProblem(outcome.kind === "rejected" ? outcome.message : "出力できませんでした。もう一度お試しください。"); return; }
    const url = URL.createObjectURL(new Blob([JSON.stringify(outcome.data)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url; link.download = `lifepilot-lp2-${new Date().toISOString().slice(0, 10)}.json`; link.click();
    URL.revokeObjectURL(url);
  };
  const choose = async (file: File | undefined) => {
    // An unresolved restore keeps its explanation: choosing another file never hides why nothing more is sent.
    setSummary(null); setConfirmed(false); setMapped(false); setFileProblem(""); if (!uncertain) setResult(null);
    if (!file) return;
    if (file.size > maximumBytes) { setFileProblem("8MBを超えるファイルは、この画面では復元できません。"); return; }
    const read = summarizeBundle(await file.text());
    if (!read) { setFileProblem("新形式の出力ファイルとして読み取れません。"); return; }
    setSummary(read);
  };
  const restore = async () => {
    if (!summary || !confirmed || !mapped || restoring || uncertain) return;
    setRestoring(true);
    const outcome = await postJson<unknown>("/api/lp2/restore", { bundle: summary.bundle, confirmed_source_owner: summary.sourceOwner });
    setRestoring(false);
    if (outcome.kind === "ok") { setResult({ ok: true, message: "復元しました。取得元は停止した状態で戻っています。" }); return; }
    if (outcome.kind === "unknown") { setUncertain(true); setResult({ ok: false, message: "復元できたか確認できません。復元が保存された可能性があるため、もう一度は送りません。記録の画面で確かめてください。" }); return; }
    const message = outcome.kind === "rejected" && outcome.code === "restore_target_not_empty" ? "記録がすでにあるため、復元していません。復元できるのは記録のない状態だけです。"
      : outcome.kind === "rejected" ? outcome.message : outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、復元していません。ログインしてからもう一度お試しください。" : "復元できませんでした。";
    setResult({ ok: false, message });
  };
  return <section className="lp2-card lp2-stack" aria-labelledby="backup-title">
    <h2 id="backup-title">バックアップ（新形式）</h2>
    <p>記録を新形式のファイルに出力し、記録のない状態へ復元できます。接続の秘密は出力しません。</p>
    <div className="lp2-actions"><button type="button" className="lp2-button" disabled={exporting} onClick={() => void download()}>{exporting ? "出力しています…" : "新形式で出力する"}</button></div>
    {exportProblem && <p role="alert">{exportProblem}</p>}
    <Field id="backup-file" label="復元するファイル" hint="新形式で出力したファイルを選ぶと、復元の前に内容と注意点を表示します。">
      <input id="backup-file" type="file" accept=".json,application/json" disabled={restoring || !!result?.ok} aria-describedby="backup-file-hint" onChange={event => void choose(event.target.files?.[0])} />
    </Field>
    {fileProblem && <p role="alert">{fileProblem}</p>}
    {summary && <div className="lp2-notice lp2-stack" data-testid="backup-preview">
      <h3>このファイルの内容</h3>
      <dl className="lp2-facts">
        <div><dt>出力した時刻</dt><dd data-testid="backup-exported-at">{timeText(summary.exportedAt)}</dd></div>
        <div><dt>含まれる記録の期間</dt><dd data-testid="backup-period">{summary.from && summary.to ? `${formatDate(dateOf(summary.from))}〜${formatDate(dateOf(summary.to))}（記録を作った日）` : "記録はありません"}</dd></div>
        <div><dt>記録の数</dt><dd data-testid="backup-count">{summary.records}件（うち取消・削除済み {summary.cancelled}件）</dd></div>
        <div><dt>出力元の所有者</dt><dd data-testid="backup-source-owner">{summary.sourceOwner}</dd></div>
      </dl>
      <ul data-testid="backup-limits">
        <li>出力した時刻より後に消去・取消した情報も、このファイルから復元すると戻ります。出力後に消した情報は、ファイルの中から消えていません。</li>
        <li>復元できるのは、記録のない状態だけです。今の記録と混ぜることはできません。</li>
        <li>復元した取得元は停止した状態になり、取得・自動反映を続けるには再認可が必要です。処理済みの取り込みは再実行しません。</li>
      </ul>
      <label><input type="checkbox" checked={confirmed} disabled={restoring || uncertain || !!result?.ok} onChange={event => setConfirmed(event.target.checked)} /> 上の期間と注意点を確認しました</label>
      <label><input type="checkbox" checked={mapped} disabled={restoring || uncertain || !!result?.ok} onChange={event => setMapped(event.target.checked)} /> 出力元の所有者「{summary.sourceOwner}」の記録を、いまログインしている所有者へ復元します</label>
      <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" disabled={!confirmed || !mapped || restoring || uncertain || !!result?.ok} onClick={() => void restore()}>{restoring ? "復元しています…" : "このファイルから復元する"}</button></div>
    </div>}
    {result && <p role={result.ok ? "status" : "alert"}>{result.message}{result.ok && <> <Link href="/settings/connections">取得元と許可を開く</Link></>}</p>}
  </section>;
}
