"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ActivityView, RecordRef } from "../api";
import { MovedOn } from "../detail";
import type { DiffRow } from "../drafts";
import { CommandStatus, DiffTable } from "../fields";
import { useCommand } from "../hooks";
import { mapLimit, useFreshRead, useReturnFocus } from "./hooks";
import {
  activityUrl, currentText, eligibility, itemUrl, outfitListUrl, outfitUrl, pickedOf, purchaseFactsUrl, refOf, taskUrl,
  type ActivityChoice, type ItemRead, type OutfitDto, type OutfitRead, type PickedItem, type ProofChoice, type PurchaseFacts, type TaskChoice, type TransactionChoice, type WardrobePage,
} from "./model";
import type { TaskDetailDto } from "@/contracts/lp2-planning";
import type { TransactionReferenceView } from "@/contracts/lp2-references";
import { transactionChoiceOf, transactionUrl } from "./model";

export type Read = <R>(url: string, what: string) => Promise<R>;

/** Every dependency of an open action belongs to its displayed base, including retained evidence. */
export function sameRefs(before: readonly RecordRef[], after: readonly RecordRef[]): boolean {
  return before.length === after.length && before.every(ref => after.some(next => next.type === ref.type && next.id === ref.id && next.revision === ref.revision));
}
function changedChoice(noun: string, before: string, after: string): never {
  throw new Error(`${noun}は選んだ後に変更されました。選んだ時: ${before}。現在: ${after}。入力と選択は残しています。「候補を最新にする」で読み直し、選択を一度外してから選び直してください。`);
}
const pickedText = (item: PickedItem) => `${item.name}（版${item.revision}・${currentText(item)}）`;
export function assertItemsUnchanged(before: readonly PickedItem[], after: readonly PickedItem[]) {
  if (before.length !== after.length || before.some(item => !after.some(next => next.id === item.id && next.revision === item.revision))) {
    changedChoice("選んだ持ち物", before.map(pickedText).join("、") || "なし", after.map(pickedText).join("、") || "なし");
  }
}
export function assertOutfitUnchanged(before: { name: string; revision: number; members: PickedItem[] }, after: { outfit: OutfitDto; members: PickedItem[] }) {
  if (before.revision !== after.outfit.revision) changedChoice("選んだ組合せ", `${before.name}（版${before.revision}）`, `${after.outfit.name}（版${after.outfit.revision}）`);
  assertItemsUnchanged(before.members, after.members);
}

/**
 * The open action of a detail page. base is the read an open correction or cancellation started
 * from; the record has moved on when the latest read has another revision of the record itself.
 * The Command hook lives here, in a body keyed by the record id, so a refetch never remounts it.
 */
export function useFlow<R extends { refs: RecordRef[] }, S extends string>(read: R, revision: (record: R) => number, reload: () => void, focusPrefix: string) {
  const command = useCommand();
  const reads = useFreshRead();
  const focus = useReturnFocus();
  const [step, setStep] = useState<S | "view">("view");
  const [base, setBase] = useState<R | null>(null);
  const [problem, setProblem] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => { if (step !== "view") document.getElementById(`lp2-${focusPrefix}-${step}`)?.focus(); }, [focusPrefix, step]);
  const drifted = base !== null && (revision(base) !== revision(read) || !sameRefs(base.refs, read.refs));
  return {
    command, reads, step, setStep, base, target: base ?? read, drifted, moved: drifted && !command.locked, problem, setProblem, message,
    busy: command.locked || reads.busy,
    open(next: S, trigger: EventTarget | null) { command.reset(); focus.remember(trigger); setMessage(""); setProblem(""); setBase(read); setStep(next); },
    /** Back to the record; the control that opened the panel gets focus again. */
    close() { setStep("view"); setBase(null); setProblem(""); focus.restore(); },
    finish(text: string) { setStep("view"); setBase(null); setProblem(""); setMessage(text); reload(); },
    /** Adopt the latest read as the base (a recompare); never while a Command is sending or unresolved. */
    adopt() { if (command.locked) return false; command.reset(); setBase(read); setProblem(""); return true; },
    /** A fresh read found another revision: show the latest read and ask for a recompare. */
    stale(noun: string) { reload(); setProblem(`この${noun}は、操作を始めた後にほかの操作で変更されました。入力は残しています。表示を最新にしたので、「最新の内容と比べ直す」で確認してください。`); },
  };
}
export type Flow = ReturnType<typeof useFlow<{ refs: RecordRef[] }, string>>;

export const statusOf = (flow: Pick<Flow, "command">, reload: () => void, success?: ReactNode) =>
  <CommandStatus phase={flow.command.phase} onRetry={() => void flow.command.retry()} onResolve={() => void flow.command.resolveUnknown()} onReload={reload} success={success} />;
export const movedOf = (flow: Pick<Flow, "drifted" | "command">, noun: string, onRebase: () => void) => flow.drifted && <MovedOn noun={noun} phase={flow.command.phase} onRebase={onRebase} />;

/**
 * The confirmation of a prepared Command: the comparison, the state of the last attempt and the
 * send. A refused attempt keeps the proposal and offers to read the latest records again instead of
 * resending refs that were refused; nothing is sent when nothing changes.
 */
export function ConfirmBlock({ flow, rows, caption, sendLabel, onSend, onBack, onRecheck, reload, danger, note, empty = "変更がありません。", testId }: {
  flow: Pick<Flow, "command" | "busy" | "moved">; rows: DiffRow[]; caption: string; sendLabel: string; onSend(): void; onBack(): void; onRecheck(): void; reload(): void; danger?: boolean; note?: ReactNode; empty?: string; testId?: string;
}) {
  const changed = rows.some(row => row.changed);
  const refused = flow.command.phase.kind === "rejected";
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <div className="lp2-stack" data-testid={testId}>
      <h3 ref={heading} tabIndex={-1}>{caption}</h3>
      <DiffTable rows={rows} caption={caption} />
      {changed ? (
        <>
          {note}
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            {refused
              ? <button type="button" className="lp2-button lp2-primary" onClick={onRecheck} disabled={flow.busy}>最新の内容で確認し直す</button>
              : <button type="button" className={danger ? "lp2-button lp2-danger" : "lp2-button lp2-primary"} onClick={onSend} disabled={flow.busy || flow.moved}>{sendLabel}</button>}
            <button type="button" className="lp2-button" onClick={onBack} disabled={flow.command.locked}>入力に戻る</button>
          </div>
        </>
      ) : (
        <>
          <p role="status">{empty}</p>
          <div className="lp2-actions"><button type="button" className="lp2-button" onClick={onBack}>入力に戻る</button></div>
        </>
      )}
    </div>
  );
}

// ---------- Fresh reads before a Command ----------
/** Read every chosen item again; a changed revision is compared and refused until deliberate reselection. */
export async function freshItems(read: Read, chosen: readonly PickedItem[]): Promise<{ items: PickedItem[]; refs: RecordRef[] }> {
  const reads = await mapLimit(chosen, 6, item => read<ItemRead>(itemUrl(item.id), "選んだ持ち物"));
  const items = reads.map(entry => pickedOf(entry.item));
  assertItemsUnchanged(chosen, items);
  return { items, refs: reads.map(entry => refOf(entry.refs, entry.item.id) ?? { type: "owned_item", id: entry.item.id, revision: entry.item.revision }) };
}
/** Why a purchase line can or cannot newly be an acquisition proof, as the Command decides it. */
export function proofLineProblem(facts: PurchaseFacts, line: PurchaseFacts["lines"][number] | undefined): string | null {
  if (!line) return "明細が見つかりません";
  if (facts.purchase.status !== "active") return "取消済みの購入";
  if (line.status !== "active") return "取消済みの明細";
  if (line.product_kind !== "durable") return "食材・日用品の明細（所有物の取得元にはできません）";
  if (!facts.refs.some(ref => ref.id === line.product_id)) return "品目が有効ではありません";
  return null;
}
/** The genuine current ref of a newly chosen proof line, or a refusal naming why it cannot be chosen now. */
export async function freshLine(read: Read, proof: ProofChoice): Promise<RecordRef> {
  const facts = await read<PurchaseFacts>(purchaseFactsUrl(proof.purchaseId), "取得元の購入");
  const problem = proofLineProblem(facts, facts.lines.find(line => line.id === proof.lineId));
  const ref = refOf(facts.refs, proof.lineId);
  if (problem || !ref) throw new Error(`選んだ取得元は今は選べません（${problem ?? "明細が有効ではありません"}）。選び直すか、取得元を外してください。`);
  const line = facts.lines.find(entry => entry.id === proof.lineId)!;
  if (!sameRefs(proof.refs, facts.refs.filter(entry => [line.id, line.product_id, facts.purchase.id].includes(entry.id)))) changedChoice("選んだ取得元", `${proof.purchaseTitle} / ${proof.productName}（${proof.quantity ?? "数量不明"}・${proof.amount ?? "金額不明"}円）`, `${facts.purchase.title} / ${line.name}（${line.quantity ?? "数量不明"}・${line.amount}円、購入・明細・品目の版が変わっています）`);
  return ref;
}
/** An evidence Activity read again. A newly chosen one must still be active; a kept one may be cancelled. */
export async function freshActivity(read: Read, choice: ActivityChoice, kept: boolean): Promise<RecordRef> {
  const view = await read<ActivityView>(activityUrl(choice.id), "関連する活動");
  if (view.activity.revision !== choice.revision) changedChoice("選んだ活動", `${choice.title}（版${choice.revision}）`, `${view.activity.title || "（内容なし）"}（版${view.activity.revision}・${view.activity.status === "active" ? "有効" : "取消済み"}）`);
  if (view.activity.status !== "active" && !kept) throw new Error("選んだ活動は取消済みのため、新しく関連付けられません。選び直してください。");
  return { type: "activity", id: choice.id, revision: view.activity.revision };
}
export async function freshTask(read: Read, choice: TaskChoice, kept: boolean): Promise<RecordRef> {
  const view = await read<TaskDetailDto>(taskUrl(choice.id), "関連するタスク");
  if (view.task.revision !== choice.revision) changedChoice("選んだタスク", `${choice.title}（版${choice.revision}）`, `${view.task.title}（版${view.task.revision}・${view.task.status === "active" ? "有効" : "取消済み"}）`);
  if (view.task.status !== "active" && !kept) throw new Error("選んだタスクは取消済みのため、新しく関連付けられません。選び直してください。");
  return { type: "task", id: choice.id, revision: view.task.revision };
}
/** Read the chosen payment by id and compare its revision and visible purchase context. */
export async function freshTransaction(read: Read, choice: TransactionChoice): Promise<RecordRef> {
  const view = await read<TransactionReferenceView>(transactionUrl(choice.id), "関連する支払い");
  const latest = transactionChoiceOf(view.transaction);
  if (latest.revision !== choice.revision || latest.title !== choice.title || latest.detail !== choice.detail) changedChoice("選んだ支払い", `${choice.title} ${choice.detail}（版${choice.revision}）`, `${latest.title} ${latest.detail}（版${latest.revision}）`);
  if (latest.status !== "active") throw new Error("選んだ支払いは取消済みのため、新しく関連付けられません。選び直してください。");
  return { type: "transaction", id: latest.id, revision: latest.revision };
}
/** An Outfit read again with its complete current set. */
export async function freshOutfit(read: Read, id: string): Promise<{ outfit: OutfitDto; ref: RecordRef; members: PickedItem[]; memberRefs: RecordRef[]; refs: RecordRef[] }> {
  const view = await read<OutfitRead>(outfitUrl(id), "組合せ");
  const ref = refOf(view.refs, id) ?? { type: "outfit", id, revision: view.outfit.revision };
  const members = view.outfit.items.map(pickedOf);
  return { outfit: view.outfit, ref, members, memberRefs: members.map(item => refOf(view.refs, item.id) ?? { type: "owned_item", id: item.id, revision: item.revision }), refs: view.refs };
}
/**
 * Active Outfits containing the item, filtered on the server. One matching page suffices to refuse
 * changing clothing to another kind; unrelated Outfits never require scanning.
 */
export async function activeOutfitsWith(read: Read, itemId: string): Promise<OutfitDto[]> {
  const url = `${outfitListUrl({ status: "active", q: "" }, 30)}&owned_item_id=${encodeURIComponent(itemId)}`;
  // The server filters membership. A nonempty first page is already sufficient to refuse a kind change.
  return (await read<WardrobePage<OutfitDto>>(url, "使用中の組合せ")).items;
}
/** Whether a fresh selection is still choosable for a purpose; the reason names the first that is not. */
export function blockedReason(items: readonly PickedItem[], purpose: "outfit" | "wear" | "care"): string | null {
  const blocked = items.filter(item => !eligibility(item, purpose).selectable);
  return blocked.length ? `今は選べない物があります: ${blocked.map(item => `${item.name}（${eligibility(item, purpose).reason}）`).join("、")}。選択を確認してください。` : null;
}
