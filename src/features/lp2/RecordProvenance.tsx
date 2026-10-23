"use client";
import { usePathname, useSearchParams } from "next/navigation";
import type { RecordProvenanceView } from "@/contracts/lp2-provenance";
import { useLoad } from "./hooks";
import { provenanceRecordId, readIngestionLocation, safeReturn } from "./model";
import { GuardedLink as Link, useShell } from "./Shell";

/** Shared source navigation keeps specialist editors independent of the ingestion workspace. */
export function RecordProvenance() {
  const pathname = usePathname(), params = useSearchParams(), { shownAt } = useShell();
  const raw = params.size ? `${pathname}?${params}` : pathname, now = shownAt(raw), here = safeReturn(raw, now);
  const recordId = provenanceRecordId(pathname, params);
  const load = useLoad<RecordProvenanceView>(recordId ? `/api/lp2/provenance?id=${recordId}` : null);
  if (pathname === "/capture" || pathname === "/records/review" || pathname === "/settings/connections") {
    const location = readIngestionLocation(pathname, params, now);
    return <>{location.invalid && <p role="alert">取り込みの対象・戻り先を確認できませんでした。</p>}{location.back && <p><Link href={location.back}>元の画面へ戻る</Link></p>}</>;
  }
  if (!recordId) return null;
  const view = load.current?.kind === "ok" ? load.current.data : null;
  const problem = load.problem ?? (load.current && load.current.kind !== "ok" ? load.current : null);
  if ((!view || !view.sources.length) && !problem) return null;
  return <aside className="lp2-card lp2-stack" aria-label="記録の取り込み元">
    {view && view.sources.length > 0 && <><p>この記録の取り込み元・照合した原文</p><ul>{view.sources.map((source, index) => <li key={source.id}><Link href={`/records/review?${new URLSearchParams({ source: source.id, ...(here ? { return: here } : {}) })}`}>取り込み元 {index + 1}の原文と反映履歴を確認</Link>{!source.raw_available && "（原文は削除済み・履歴は保持）"}</li>)}</ul>{view.has_more && <p>ほかにも取り込み元があります。<Link href={`/records/review?${new URLSearchParams(here ? { return: here } : {})}`}>取得した記録の一覧で確認</Link></p>}</>}
    {problem && <p role="alert">取り込み元を確認できませんでした。<button type="button" onClick={load.reload}>もう一度確認</button></p>}
  </aside>;
}
