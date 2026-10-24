"use client";
import { usePathname, useSearchParams } from "next/navigation";
import type { IngestionItem } from "@/contracts/lp2-ingestion";
import type { RecordProvenanceView } from "@/contracts/lp2-provenance";
import { useLoad } from "./hooks";
import { safeReturn } from "./model";
import { GuardedLink as Link, useShell } from "./Shell";

/** Sources whose raw text is shown in place; the rest stay one link away in the review workspace. */
const shownSources = 3;

/**
 * UX-04: the evidence of a correction, shown as soon as the correction starts, so the source text and the
 * before/after diff are both reached within two choices (訂正する, 変更内容を確認). Raw text is read only
 * while correcting, from the same owner-scoped read as the review workspace; erased text is never shown.
 * A record without an ingestion source renders nothing.
 */
export function CorrectionEvidence({ recordId }: { recordId: string }) {
  const pathname = usePathname(), params = useSearchParams(), { shownAt } = useShell();
  const raw = params.size ? `${pathname}?${params}` : pathname, here = safeReturn(raw, shownAt(raw));
  const load = useLoad<RecordProvenanceView>(`/api/lp2/provenance?id=${encodeURIComponent(recordId)}`);
  const view = load.current?.kind === "ok" ? load.current.data : null;
  const problem = load.problem ?? (load.current && load.current.kind !== "ok" ? load.current : null);
  // A failed re-read keeps what was already shown beside the alert, as RecordProvenance.tsx does.
  const alert = problem && <p role="alert">訂正の根拠（取り込み元の原文）を確認できませんでした。<button type="button" onClick={load.reload}>もう一度確認</button></p>;
  if (!view) return alert || (load.current === null ? <p className="lp2-muted" role="status" data-testid="correction-evidence-loading">訂正の根拠を確認しています…</p> : null);
  if (!view.sources.length) return alert || null;
  const review = (source?: string) => `/records/review?${new URLSearchParams({ ...(source ? { source } : {}), ...(here ? { return: here } : {}) })}`;
  return <section className="lp2-stack" aria-label="訂正の根拠" data-testid="correction-evidence">
    <h3>訂正の根拠（取り込み元の原文）</h3>
    {alert}
    {view.sources.slice(0, shownSources).map((source, index) => <SourceText key={source.id} id={source.id} number={index + 1} available={source.raw_available} href={review(source.id)} />)}
    {(view.sources.length > shownSources || view.has_more) && <p>ほかにも取り込み元があります。<Link href={review()}>取得した記録の一覧で確認</Link></p>}
  </section>;
}

function SourceText({ id, number, available, href }: { id: string; number: number; available: boolean; href: string }) {
  // Erased or redacted text is not requested at all: the navigation view already says it is gone.
  const load = useLoad<IngestionItem>(available ? `/api/lp2/ingestion?id=${encodeURIComponent(id)}` : null);
  const item = load.current?.kind === "ok" ? load.current.data : null;
  const problem = load.problem ?? (load.current && load.current.kind !== "ok" ? load.current : null);
  return <div className="lp2-stack" data-testid="correction-evidence-source">
    <p>取り込み元 {number}{item ? `：${item.connection_name}` : ""} <Link href={href}>原文と反映履歴を確認</Link></p>
    {problem && <p role="alert">原文を読み込めませんでした。<button type="button" onClick={load.reload}>もう一度読み込む</button></p>}
    {!available || item?.raw_text === "" ? <p className="lp2-muted">原文は削除済みです（反映履歴は保持）。</p>
      // A long source scrolls inside its own box (focusable for the keyboard) instead of pushing the form and diff away.
      : item ? <pre role="region" tabIndex={0} aria-label={`取り込み元 ${number}の原文`} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "16em", overflowY: "auto" }} data-testid="correction-evidence-raw">{item.raw_text}</pre>
      : !problem && <p className="lp2-muted" role="status">原文を読み込んでいます…</p>}
  </div>;
}
