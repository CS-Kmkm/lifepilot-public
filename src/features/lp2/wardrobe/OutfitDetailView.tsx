"use client";

import { useState, type MouseEvent } from "react";
import type { RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, StatusBadge } from "../detail";
import type { DiffRow } from "../drafts";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { isUuid } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { blockedReason, ConfirmBlock, freshItems, freshOutfit, movedOf, sameRefs, statusOf, useFlow } from "./flow";
import { OutfitFields } from "./forms";
import { ItemPicker } from "./pickers";
import {
  buildOutfit, dirtyOf, edit, maximumMembers, outfitCancelPayload, outfitCorrectPayload, outfitDiffRows, outfitDraftOf, outfitItemsPayload, outfitUrl, rebaseTracked,
  recordHref, track, unionRefs, wardrobeReturn, wearAvailability, workspaceHref, type OutfitDraft, type OutfitDto, type OutfitRead, type PickedItem, type Tracked,
} from "./model";
import { FocusedStatus, ItemFacts } from "./parts";

type Step = "correct" | "confirm" | "items" | "items-confirm" | "cancel";

/** /records/outfit/[id]: a named set of garments with each member's current availability; it records no wear or time by itself. */
export function OutfitDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const tz = state.tz;
  const back = wardrobeReturn(params.get("return"), now) ?? workspaceHref(tz, { tab: "outfits" });
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<OutfitRead>(valid ? outfitUrl(id) : null);
  if (!valid) return <Missing noun="組合せ" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="組合せ" onReload={reload} />
      <LoadState outcome={current} noun="組合せ" back={back} onReload={reload}>
        {read => <OutfitBody key={read.outfit.id} read={read} fresh={outcome?.kind === "ok"} reload={reload} tz={tz} here={recordHref("outfit", id, tz)} />}
      </LoadState>
    </div>
  );
}

/** A membership change against the members it started from: removed members and newly added items. */
interface Members { removed: string[]; added: PickedItem[] }
const noChange: Members = { removed: [], added: [] };

function MemberRows({ outfit, tz, here, removed, onToggle, locked }: { outfit: OutfitDto; tz: string; here: string; removed?: readonly string[]; onToggle?(id: string, remove: boolean): void; locked?: boolean }) {
  if (!outfit.items.length) return <p className="lp2-empty">この組合せには服がありません。</p>;
  return (
    <ul className="lp2-list" data-testid="outfit-members">
      {outfit.items.map((item, index) => (
        <li key={item.id} data-testid="outfit-member" className={item.status === "active" ? undefined : "lp2-cancelled"}>
          <span className="lp2-wardrobe-row">
            <Link href={recordHref("owned_item", item.id, tz, here)}>{index + 1}点目：{item.name}</Link> <ItemFacts item={item} />
            <span className={item.available ? "lp2-hint" : "lp2-badge lp2-badge-warn"}>{wearAvailability(item)}</span>
          </span>
          {onToggle && (
            <label htmlFor={`outfit-remove-${item.id}`} className="lp2-wardrobe-check">
              <input id={`outfit-remove-${item.id}`} type="checkbox" aria-label={`${index + 1}点目：${item.name}をこの組合せから外す`} aria-describedby={!item.available ? `outfit-remove-hint-${item.id}` : undefined} checked={removed?.includes(item.id) ?? false} disabled={locked} onChange={event => onToggle(item.id, event.target.checked)} />
              <span id={`outfit-remove-hint-${item.id}`}>この組合せから外す{item.available ? "" : "（外さなければ、履歴としてそのまま残ります）"}</span>
            </label>
          )}
        </li>
      ))}
    </ul>
  );
}

function OutfitBody({ read, fresh, reload, tz, here }: { read: OutfitRead; fresh: boolean; reload(): void; tz: string; here: string }) {
  const outfit = read.outfit;
  const flow = useFlow<OutfitRead, Step>(read, value => value.outfit.revision, reload, "outfit");
  const { command, target } = flow;
  const [tracked, setTracked] = useState<Tracked<OutfitDraft> | null>(null);
  const [errors, setErrors] = useState<Partial<Record<"name" | "note", string>>>({});
  const [members, setMembers] = useState<Members>(noChange);
  const [prepared, setPrepared] = useState<{ rows: DiffRow[]; send: (key: string) => object; kind: "outfit.correct" | "outfit.set_items" } | null>(null);
  const editing = flow.step === "correct" || flow.step === "confirm", choosing = flow.step === "items" || flow.step === "items-confirm";
  const dirty = (editing && dirtyOf(tracked)) || (choosing && (members.removed.length > 0 || members.added.length > 0));
  useUnsaved(dirty);
  const open = (next: Step) => (event: MouseEvent<HTMLButtonElement>) => {
    flow.open(next, event.currentTarget); setErrors({}); setPrepared(null); setMembers(noChange);
    setTracked(next === "correct" ? track(outfitDraftOf(outfit)) : null);
  };
  const close = () => { if (!confirmDiscard(dirty)) return; flow.close(); setTracked(null); setMembers(noChange); setPrepared(null); };
  const back = (step: Step) => () => { command.reset(); setPrepared(null); flow.setStep(step); };
  /** Recompare: edited name/note and the person's own member changes stay; everything else is the latest read. */
  const rebase = () => {
    if (!flow.adopt()) return;
    setTracked(current => current && rebaseTracked(current, outfitDraftOf(outfit)));
    setMembers(current => ({ removed: current.removed.filter(id => outfit.items.some(item => item.id === id)), added: current.added.filter(item => !outfit.items.some(member => member.id === item.id)) }));
    setPrepared(null); flow.setStep(current => current === "confirm" ? "correct" : current === "items-confirm" ? "items" : current);
  };
  const reviewName = async () => {
    if (!tracked || flow.busy) return;
    const built = buildOutfit(tracked.draft);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await freshOutfit(readFresh, target.outfit.id);
      return latest.ref.revision === target.outfit.revision && sameRefs(target.refs, latest.refs) ? latest.refs : null;
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("組合せ"); return; }
    const expected = result.value, content = built.value;
    command.reset();
    setPrepared({ kind: "outfit.correct", rows: outfitDiffRows(outfitDraftOf(target.outfit), content), send: key => outfitCorrectPayload(key, content, target.outfit.id, expected) });
    flow.setStep("confirm");
  };
  /**
   * Reads the Outfit and every newly added item again. The Command gets the exact union of the
   * Outfit, all its current members (kept, removed, cancelled or not shown) and the added items.
   */
  const reviewMembers = async () => {
    if (flow.busy) return;
    flow.setProblem("");
    const kept = target.outfit.items.filter(item => !members.removed.includes(item.id));
    if (kept.length + members.added.length > maximumMembers) { flow.setProblem(`組合せの服は${maximumMembers}点までです。`); return; }
    const result = await flow.reads.run(async readFresh => {
      const latest = await freshOutfit(readFresh, target.outfit.id);
      if (latest.ref.revision !== target.outfit.revision || !sameRefs(target.refs, latest.refs)) return null;
      const added = await freshItems(readFresh, members.added);
      return { latest, added };
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("組合せ"); return; }
    const { latest, added } = result.value;
    const blocked = blockedReason(added.items, "outfit");
    if (blocked) { flow.setProblem(blocked); return; }
    const keptRefs = latest.memberRefs.filter(ref => !members.removed.includes(ref.id));
    const items = [...keptRefs, ...added.refs], expected = unionRefs(latest.refs, added.refs);
    const rows: DiffRow[] = [
      ...latest.outfit.items.map((item, index) => members.removed.includes(item.id)
        ? { label: `${index + 1}点目：${item.name}`, before: `含む（${wearAvailability(item)}）`, after: "外す", changed: true }
        : { label: `${index + 1}点目：${item.name}`, before: `含む（${wearAvailability(item)}）`, after: "含む（そのまま残す）", changed: false }),
      ...added.items.map((item, index) => ({ label: `${latest.outfit.items.length + index + 1}点目：${item.name}`, before: "含まない", after: "加える", changed: true })),
      { label: "服の数", before: `${latest.outfit.items.length}点`, after: `${items.length}点`, changed: items.length !== latest.outfit.items.length },
    ];
    command.reset();
    setPrepared({ kind: "outfit.set_items", rows, send: key => outfitItemsPayload(key, target.outfit.id, items, expected) });
    flow.setStep("items-confirm");
  };
  const send = () => {
    if (!prepared) return;
    const text = prepared.kind === "outfit.correct" ? "訂正しました。表示は保存された内容です。" : "服を選び直しました。過去の着用の記録は、記録した当時の服のまま残ります。";
    void command.send(prepared.kind, prepared.send, () => { setTracked(null); setMembers(noChange); setPrepared(null); flow.finish(text); });
  };
  const cancel = async () => {
    if (flow.busy) return;
    flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await freshOutfit(readFresh, target.outfit.id);
      return latest.ref.revision === target.outfit.revision && sameRefs(target.refs, latest.refs) ? latest.refs : null;
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("組合せ"); return; }
    const expected: RecordRef[] = result.value;
    void command.send("outfit.cancel", key => outfitCancelPayload(key, target.outfit.id, expected), () => flow.finish("組合せを取消しました。服そのものと、過去の着用・手入れの記録は変わりません。"));
  };
  const active = outfit.status === "active";
  const unavailable = outfit.items.filter(item => !item.available).length;
  const memberIds = target.outfit.items.map(item => item.id);
  const total = target.outfit.items.length - members.removed.length + members.added.length;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-outfit-title">
        <p className="lp2-kicker">組合せ</p>
        <h1 id="lp2-outfit-title">{outfit.name} <StatusBadge status={outfit.status} /></h1>
        <FocusedStatus text={flow.message} testId="outfit-message" />
        <dl className="lp2-facts">
          <div><dt>服</dt><dd data-testid="outfit-count">{outfit.items.length}点{unavailable > 0 && `（うち通常の着用には選べない服${unavailable}点）`}</dd></div>
          <div><dt>メモ</dt><dd className="lp2-wardrobe-note">{outfit.note || "なし"}</dd></div>
          <div><dt>記録の状態</dt><dd>{active ? "有効" : "取消済み（服と過去の記録はそのままです）"}</dd></div>
        </dl>
        <p className="lp2-hint">組合せを作るだけでは、着用や時間は記録しません。着用は「着用を記録」で日付を確かめて残します。</p>
        {flow.step !== "items" && flow.step !== "items-confirm" && <MemberRows outfit={outfit} tz={tz} here={here} />}
        {active && flow.step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <Link className="lp2-button lp2-primary" href={workspaceHref(tz, { tab: "wear" }, { new: "wear", outfit: outfit.id })}>この組合せで着用を記録</Link>
              <button id="lp2-outfit-action-items" type="button" className="lp2-button" onClick={open("items")} disabled={!fresh}>服を選び直す</button>
              <button id="lp2-outfit-action-correct" type="button" className="lp2-button" onClick={open("correct")} disabled={!fresh}>名前とメモを訂正</button>
            </div>
            <div className="lp2-danger-zone">
              <button id="lp2-outfit-action-cancel" type="button" className="lp2-button lp2-quiet lp2-danger" onClick={open("cancel")} disabled={!fresh}>組合せを取消す</button>
              <span className="lp2-hint">服や過去の着用は変わりません（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(flow.step === "correct" || flow.step === "confirm") && tracked && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-outfit-correct">
          <h2 id="lp2-outfit-correct" tabIndex={-1}>名前とメモを訂正</h2>
          {movedOf(flow, "組合せ", rebase)}
          <FocusedStatus text={flow.problem} tone="warn" testId="outfit-problem" />
          <div hidden={flow.step === "confirm"}>
            <form className="lp2-stack" noValidate onSubmit={event => { event.preventDefault(); void reviewName(); }}>
              <OutfitFields id="outfit-correct" draft={tracked.draft} set={(field, value) => setTracked(current => current && edit(current, field, value))} errors={errors} locked={flow.busy} />
              <div className="lp2-actions">
                <button type="submit" className="lp2-button lp2-primary" disabled={flow.busy}>変更内容を確認</button>
                <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={command.locked}>訂正をやめる</button>
              </div>
            </form>
          </div>
          {flow.step === "confirm" && prepared && <ConfirmBlock flow={flow} rows={prepared.rows} caption="訂正前と訂正後" sendLabel="この内容で訂正" onSend={send} onBack={back("correct")} onRecheck={() => void reviewName()} reload={reload} />}
        </section>
      )}

      {(flow.step === "items" || flow.step === "items-confirm") && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-outfit-items">
          <h2 id="lp2-outfit-items" tabIndex={-1}>服を選び直す</h2>
          <p className="lp2-muted">今の服は、外すと決めたものだけを外します。処分済み・取消済みの服も、外さなければ履歴としてそのまま残ります。新しく加えられるのは、有効で処分していない衣服です。</p>
          {movedOf(flow, "組合せ", rebase)}
          <FocusedStatus text={flow.problem} tone="warn" testId="outfit-problem" />
          <div hidden={flow.step === "items-confirm"} className="lp2-stack">
            <h3>今の服（{target.outfit.items.length}点）</h3>
            <MemberRows outfit={target.outfit} tz={tz} here={here} removed={members.removed} locked={flow.busy}
              onToggle={(id, remove) => setMembers(current => ({ ...current, removed: remove ? [...current.removed, id] : current.removed.filter(item => item !== id) }))} />
            <ItemPicker id="outfit-add" purpose="outfit" multiple selected={members.added} onChange={next => setMembers(current => ({ ...current, added: next }))} locked={flow.busy} label="加える服" members={memberIds} />
            <p role="status" className="lp2-hint" data-testid="outfit-total">保存後の服: {total}点（最大{maximumMembers}点）</p>
            <div className="lp2-actions">
              <button type="button" className="lp2-button lp2-primary" onClick={() => void reviewMembers()} disabled={flow.busy || (members.removed.length === 0 && members.added.length === 0)}>{flow.reads.busy ? "最新の内容を確認しています…" : "変更内容を確認"}</button>
              <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={command.locked}>やめる</button>
            </div>
          </div>
          {flow.step === "items-confirm" && prepared && <ConfirmBlock flow={flow} rows={prepared.rows} caption="選び直す前と後" sendLabel="この服で保存" onSend={send} onBack={back("items")} onRecheck={() => void reviewMembers()} reload={reload} testId="outfit-items-confirm"
            note={<p className="lp2-hint">外した服も、変更の確認のためにその版を一緒に送ります。過去の着用の記録は書き換えません。</p>} />}
        </section>
      )}

      {flow.step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-outfit-cancel">
          <h2 id="lp2-outfit-cancel" tabIndex={-1}>この組合せを取消しますか？</h2>
          {movedOf(flow, "組合せ", () => void flow.adopt())}
          <FocusedStatus text={flow.problem} tone="warn" testId="outfit-problem" />
          <p>組合せの記録を取消済みにします。服{target.outfit.items.length}点そのもの、この組合せから記録した過去の着用、手入れの記録は変わりません。</p>
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={() => void cancel()} disabled={flow.busy || flow.moved}>組合せを取消す</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}
    </>
  );
}
