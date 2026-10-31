"use client";
import { useState } from "react";
import { deleteJson, postJson } from "../api";
import { useLoad, useView } from "../hooks";
import { localStamp } from "../ai/model";
import { useUnsaved } from "../Shell";

const tokenUrl = "/api/lp2/ai-worker-token";
interface TokenStatus { active: boolean; issued_at: string | null; revoked_at: string | null }

/**
 * #182: the token of the resident program on the owner's PC (ai-async-consultation-design-20261029.md, PC用のAPI). It is shown
 * once, right after it is issued; only its hash is kept. Issuing again stops the previous token, and a revoke stops it.
 */
export function AiWorkerPanel() {
  const { state } = useView(), load = useLoad<TokenStatus>(tokenUrl);
  const [token, setToken] = useState(""), [busy, setBusy] = useState(false), [confirming, setConfirming] = useState<"issue" | "revoke" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // Leaving the page loses the token for good: warn as for an unsaved draft.
  useUnsaved(token !== "");
  const status = load.current?.kind === "ok" ? load.current.data : null;
  const issue = async (shown: TokenStatus) => {
    setBusy(true); setConfirming(null); setMessage(null); setToken("");
    // Issued only from the status shown: a delayed issue never replaces a later one or undoes a revoke.
    const outcome = await postJson<TokenStatus & { token: string }>(tokenUrl, { expected: { issued_at: shown.issued_at, revoked_at: shown.revoked_at } });
    setBusy(false); load.reload();
    if (outcome.kind === "ok") { setToken(outcome.data.token); setMessage({ ok: true, text: "発行しました。前のトークンはもう使えません。" }); }
    // An expired session is refused before any write; a lost answer may still have replaced the token: only a new issue
    // makes one known again.
    else setMessage({ ok: false, text: outcome.kind === "rejected" ? outcome.message
      : outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、発行していません。前のトークンはそのまま使えます。ログインし直してから発行してください。"
      : "発行できたか確認できません。前のトークンも使えなくなっている場合があります。状態を読み直してから、もう一度発行してください。" });
  };
  const revoke = async () => {
    setBusy(true); setConfirming(null); setMessage(null); setToken("");
    const outcome = await deleteJson<TokenStatus>(tokenUrl);
    setBusy(false); load.reload();
    setMessage(outcome.kind === "ok" ? { ok: true, text: "取り消しました。PCの常駐プログラムは相談を受け取れません。" } : { ok: false, text: outcome.kind === "rejected" ? outcome.message
      : outcome.kind === "unauthenticated" ? "ログインの有効期限が切れたため、取り消していません。ログインし直してから取り消してください。"
      : "取り消せたか確認できません。状態を読み直して、必要ならもう一度取り消してください。" });
  };
  return <section id="ai-worker" className="lp2-card lp2-stack" aria-labelledby="ai-worker-title">
    <h2 id="ai-worker-title">PCの常駐プログラムのトークン</h2>
    <p>本人のPCのCodexで相談に答える常駐プログラムが、相談の受け取りと回答の返却だけに使うトークンです。ほかの操作には使えません。</p>
    {load.current === null && <p role="status" className="lp2-muted">状態を読み込んでいます…</p>}
    {load.current && load.current.kind !== "ok" && <p role="alert">状態を読み込めませんでした。<button type="button" className="lp2-button" onClick={load.reload}>再読込</button></p>}
    {status && <p data-testid="ai-worker-status">{status.active
      ? `有効なトークンがあります（${localStamp(status.issued_at!, state.tz)}に発行）。`
      : status.revoked_at ? `トークンは取り消されています（${localStamp(status.revoked_at, state.tz)}）。` : "まだ発行していません。"}</p>}
    {token && <div className="lp2-notice lp2-warn lp2-stack" role="group" aria-label="発行したトークン">
      <label htmlFor="ai-worker-token">発行したトークン</label>
      <input id="ai-worker-token" style={{ width: "100%", minWidth: 0 }} readOnly value={token} onFocus={e => e.currentTarget.select()} />
      <p>このトークンは今だけ表示します。この画面を離れると二度と表示できません。PCの常駐プログラムに設定し、ほかの場所には保存しないでください。</p>
      <div className="lp2-actions"><button type="button" className="lp2-button" onClick={() => setToken("")}>設定したので閉じる</button></div>
    </div>}
    {confirming && <div className="lp2-notice lp2-warn lp2-stack" role="group" aria-label={confirming === "issue" ? "発行し直す確認" : "取消の確認"}>
      <p>{confirming === "issue" ? "発行し直すと、今のトークンはすぐに使えなくなります。PCの常駐プログラムに新しいトークンを設定し直してください。" : "取り消すと、PCの常駐プログラムは相談を受け取れなくなります。待っている相談は、期限が来ると期限切れになります。"}</p>
      <div className="lp2-actions">
        <button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={() => void (confirming === "issue" ? status && issue(status) : revoke())}>{confirming === "issue" ? "発行し直す" : "取り消す"}</button>
        <button type="button" className="lp2-button" disabled={busy} onClick={() => setConfirming(null)}>やめる</button>
      </div>
    </div>}
    {status && !confirming && <div className="lp2-actions">
      <button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={() => status.active ? setConfirming("issue") : void issue(status)}>{status.active ? "トークンを発行し直す" : "トークンを発行する"}</button>
      {status.active && <button type="button" className="lp2-button" disabled={busy} onClick={() => setConfirming("revoke")}>トークンを取り消す</button>}
    </div>}
    {busy && <p role="status" className="lp2-muted">処理しています…</p>}
    {message && <p role={message.ok ? "status" : "alert"} className={message.ok ? "lp2-notice lp2-success" : "lp2-error"}>{message.text}</p>}
  </section>;
}
