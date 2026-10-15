/** Suspense fallback while a page reads its URL state on the client. */
export function Loading() {
  return <p role="status" className="lp2-muted">読み込んでいます…</p>;
}
