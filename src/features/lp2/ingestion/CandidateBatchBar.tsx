"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IngestionPreview } from "@/contracts/lp2-ingestion";
import { postJson, type Outcome } from "../api";
import { useCommand } from "../hooks";
import { Button, StatusBadge } from "../primitives";
import { batchPreviewVerdict, type ReviewHold } from "./ReviewCandidateModel";

/**
 * #231 B09: batch confirmation of clear candidates, shared by /records/review and /capture. Only what the person selected
 * is sent; each one is previewed first, and any with a conflict, a similar record, another version or an unreadable preview
 * is held back for its own review (never applied in the batch). Nothing is selected or applied automatically.
 */
export type BatchTarget = { id: string; label: string };

const failureText = (o: Outcome<unknown>, fallback: string) => o.kind === "rejected" || o.kind === "not_found" ? o.message : o.kind === "unauthenticated" ? "ログインの有効期限が切れました。ログインし直してください。" : fallback;

/**
 * The batch run: previews each selected candidate, sends ingestion.apply_batch with the clean ones and remembers why the
 * others were held (holds, by id), so the screen moves them to the top and out of the batch.
 * hint names the screen's one-by-one review action in the held-back message.
 */
export function useCandidateBatch(done: () => void, hint = "「確認・修正」で1件ずつ確認してください。") {
  const command = useCommand();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [checking, setChecking] = useState(false), [holds, setHolds] = useState<Record<string, ReviewHold>>({}), [held, setHeld] = useState<string[]>([]), [problem, setProblem] = useState("");
  const run = async (targets: readonly BatchTarget[], applied?: () => void) => {
    if (!targets.length) return;
    setChecking(true); setHeld([]); setProblem("");
    const clean: { source_item_id: string; preview_digest: string }[] = [], messages: string[] = [], found: Record<string, ReviewHold> = {};
    for (const target of targets) {
      const outcome = await postJson<IngestionPreview>("/api/lp2/ingestion", { source_item_id: target.id });
      if (!alive.current) return;
      if (outcome.kind !== "ok") {
        const text = failureText(outcome, "差分を確認できませんでした。");
        found[target.id] = { code: "unreadable", text }; messages.push(`${target.label}：${text}`); continue;
      }
      const hold = batchPreviewVerdict(outcome.data);
      if (hold) { found[target.id] = hold; messages.push(`${target.label}：${hold.text}。${hint}`); }
      else clean.push({ source_item_id: target.id, preview_digest: outcome.data.digest });
    }
    if (!alive.current) return;
    setChecking(false); setHeld(messages); setHolds(previous => ({ ...previous, ...found }));
    if (!clean.length) { if (!messages.length) setProblem("反映できる候補がありません。"); return; }
    command.reset();
    void command.send("ingestion.apply_batch", operation_key => ({ operation_key, expected_revisions: [], items: clean }), () => { if (alive.current) { applied?.(); done(); } });
  };
  return { command, checking, holds, held, problem, run, busy: checking || command.locked };
}

export type CandidateBatchBarProps = {
  /** Test hooks are `${prefix}-batch-bar`, `-batch-counts`, `-batch-select-all`, `-batch-clear`, `-batch-apply`, `-batch-blocked`. */
  testIdPrefix: string;
  /** Waiting candidates a batch may take (canBatchConfirm). */
  clearCount: number;
  /** Waiting candidates decided one by one: conflict, ambiguous, unresolved duplicate, manual input or missing values. */
  individualCount: number;
  selectedCount: number;
  onConfirm(): void;
  onSelectAll?(): void;
  onClearSelection?(): void;
  busy?: boolean;
  /** The previews of the selection are being read. */
  checking?: boolean;
  /** Why candidates were held back from the last batch, one line each. */
  held?: readonly string[];
  problem?: string;
  confirmLabel?(count: number): string;
  /** The command's status line. */
  children?: ReactNode;
};

const defaultLabel = (count: number) => `選んだ候補をまとめて反映（${count}件）`;

export function CandidateBatchBar({ testIdPrefix, clearCount, individualCount, selectedCount, onConfirm, onSelectAll, onClearSelection, busy = false, checking = false, held = [], problem, confirmLabel = defaultLabel, children }: CandidateBatchBarProps) {
  const id = (name: string) => `${testIdPrefix}-${name}`;
  return <div className="lp2-stack" role="group" aria-label="まとめて反映" data-testid={id("batch-bar")}>
    <p className="lp2-headed" data-testid={id("batch-counts")} data-clear={clearCount} data-individual={individualCount}>
      <StatusBadge tone="info">まとめて反映できる {clearCount}件</StatusBadge>
      <StatusBadge tone={individualCount ? "warning" : "neutral"}>1件ずつ確認 {individualCount}件</StatusBadge><span>衝突・似た記録・別の版・手入力の候補は、まとめて反映しません</span>
    </p>
    <p className="lp2-hint">自動では反映しません。選んだ候補も反映の前に1件ずつ差分を確かめ、衝突や似た記録が見つかったものはまとめて反映から外して上に並べます。</p>
    <div className="lp2-actions">
      {onSelectAll && clearCount > 0 && <Button data-testid={id("batch-select-all")} disabled={busy || selectedCount >= clearCount} onClick={onSelectAll}>明確な候補をすべて選ぶ</Button>}
      {onClearSelection && selectedCount > 0 && <Button variant="quiet" data-testid={id("batch-clear")} disabled={busy} onClick={onClearSelection}>選択を解除</Button>}
      <Button variant="primary" data-testid={id("batch-apply")} disabled={!selectedCount || busy} onClick={onConfirm}>{confirmLabel(selectedCount)}</Button>
    </div>
    {checking && <p role="status">選んだ候補の差分を確認しています…</p>}
    {held.length > 0 && <div className="lp2-notice" data-testid={id("batch-blocked")}><p>次の候補はまとめて反映しませんでした。</p><ul>{held.map((line, i) => <li key={`${i}-${line}`}>{line}</li>)}</ul></div>}
    {problem && <p role="alert">{problem}</p>}
    {children}
  </div>;
}
