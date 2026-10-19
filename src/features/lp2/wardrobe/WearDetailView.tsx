"use client";

import { useState, type MouseEvent } from "react";
import type { ActivityView, RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, StatusBadge } from "../detail";
import { describeTime, type DiffRow } from "../drafts";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { formatDate, isUuid } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { assertOutfitUnchanged, ConfirmBlock, freshActivity, freshItems, freshOutfit, movedOf, sameRefs, statusOf, useFlow, type Read } from "./flow";
import { WearFields } from "./forms";
import {
  activityUrl, checkWear, currentText, dirtyOf, edit, eligibility, evidencePresentation, evidenceText, outfitUrl, pickedOf, rebaseTracked, resetWearConsent, recordHref, refOf, sameZone, selectedGarments, track, unionRefs,
  wardrobeReturn, wearAvailability, wearCancelPayload, wearCorrectPayload, wearDraftOf, wearSelection, wearUrl, workspaceHref,
  type ActivityChoice, type OutfitRead, type PickedItem, type Tracked, type WearDraft, type WearDto, type WearErrors, type WearRead,
} from "./model";
import { ActivityName, FocusedStatus, ItemFacts } from "./parts";

type Step = "correct" | "confirm" | "cancel";

/** /records/wear/[id]: what was worn on a date, as recorded then, beside each garment's current state. */
export function WearDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const tz = state.tz;
  const back = wardrobeReturn(params.get("return"), now) ?? workspaceHref(tz, { tab: "wear" });
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<WearRead>(valid ? wearUrl(id) : null);
  if (!valid) return <Missing noun="着用の記録" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="着用の記録" onReload={reload} />
      <LoadState outcome={current} noun="着用の記録" back={back} onReload={reload}>
        {read => <WearBody key={read.wear.id} read={read} fresh={outcome?.kind === "ok"} reload={reload} tz={tz} here={recordHref("wear", id, tz)} />}
      </LoadState>
    </div>
  );
}

const snapshotText = (wear: WearDto) => wear.items.map(item => `${item.item_name}（版${item.item_revision}）`).join("、") || "なし";
const garmentText = (items: readonly PickedItem[]) => items.map(item => `${item.name}（版${item.revision}・${currentText(item)}）`).join("、");

function OutfitSource({ id, tz, here }: { id: string; tz: string; here: string }) {
  const { current } = useLoad<OutfitRead>(outfitUrl(id));
  const outfit = current?.kind === "ok" ? current.data.outfit : null;
  return (
    <span data-testid="wear-outfit">
      <Link href={recordHref("outfit", id, tz, here)}>{outfit ? `組合せ「${outfit.name}」` : "組合せ"}</Link>
      <span className="lp2-hint">（名前は今の名前です。記録した服は下の一覧のとおりで、組合せの変更では書き換わりません）</span>
      {outfit && outfit.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
    </span>
  );
}

/** The snapshot as recorded, and beside it what each garment is now. Renames and changes never rewrite the left column. */
function SnapshotTable({ wear, tz, here }: { wear: WearDto; tz: string; here: string }) {
  return (
    <div className="lp2-table-wrap">
      <table className="lp2-table" data-testid="wear-snapshot">
        <caption>着用した服（{wear.items.length}点・記録した当時の名前と版）</caption>
        <thead><tr><th scope="col">当時の名前</th><th scope="col">当時の版</th><th scope="col">今の状態</th></tr></thead>
        <tbody>
          {wear.items.map(item => (
            <tr key={item.owned_item_id} data-testid="wear-snapshot-row">
              <th scope="row">{item.item_name}</th>
              <td>版{item.item_revision}</td>
              <td>
                <Link href={recordHref("owned_item", item.owned_item_id, tz, here)}>{item.current.name === item.item_name ? "今の記録を開く" : `今の名前: ${item.current.name}`}</Link>
                <span className="lp2-wardrobe-row"><ItemFacts item={item.current} /><span className="lp2-hint">{wearAvailability(item.current)}{item.current.revision !== item.item_revision ? `・今は版${item.current.revision}` : ""}</span></span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WearBody({ read, fresh, reload, tz, here }: { read: WearRead; fresh: boolean; reload(): void; tz: string; here: string }) {
  const wear = read.wear;
  const flow = useFlow<WearRead, Step>(read, value => value.wear.revision, reload, "wear");
  const { command, target } = flow;
  const priorActivity = useLoad<ActivityView>(wear.activity ? activityUrl(wear.activity.id) : null).current;
  const [tracked, setTracked] = useState<Tracked<WearDraft> | null>(null);
  const [errors, setErrors] = useState<WearErrors>({});
  const [prepared, setPrepared] = useState<{ rows: DiffRow[]; payload: (key: string) => object } | null>(null);
  const dirty = dirtyOf(tracked);
  useUnsaved((flow.step === "correct" || flow.step === "confirm") && dirty);
  const activityChoice = (record: WearRead): ActivityChoice | null => {
    const linked = record.wear.activity;
    if (!linked) return null;
    const view = priorActivity?.kind === "ok" && priorActivity.data.activity.id === linked.id && priorActivity.data.activity.revision === linked.revision ? priorActivity.data.activity : null;
    return { id: linked.id, title: view?.title ?? "記録済みの活動", detail: view ? describeTime(view.time) : "", status: linked.status, revision: linked.revision };
  };
  const draftOf = (record: WearRead) => wearDraftOf(record.wear, activityChoice(record));
  const shownDraft = (draft: WearDraft): WearDraft => ({ ...draft, activity: evidencePresentation(draft.activity, activityChoice(target)) });
  const set = <K extends keyof WearDraft>(field: K, value: WearDraft[K]) => setTracked(current => {
    if (!current) return current;
    const next = edit(current, field, value);
    return edit(next, "include_unavailable", resetWearConsent(current.draft, next.draft).include_unavailable);
  });
  const open = (next: Step) => (event: MouseEvent<HTMLButtonElement>) => {
    flow.open(next, event.currentTarget); setErrors({}); setPrepared(null);
    setTracked(next === "correct" ? track(draftOf(read)) : null);
  };
  const close = () => { if (!confirmDiscard(dirty)) return; flow.close(); setTracked(null); setPrepared(null); };
  const rebase = () => {
    if (!flow.adopt()) return;
    setTracked(current => current && rebaseTracked(current, draftOf(read)));
    setPrepared(null); flow.setStep(current => current === "confirm" ? "correct" : current);
  };
  /** The new selection read again in full: the chosen items, or the Outfit with its complete current set. */
  const readSelection = async (readFresh: Read, draft: WearDraft) => {
    if (draft.mode === "outfit" && draft.outfit) {
      const outfit = await freshOutfit(readFresh, draft.outfit.id);
      assertOutfitUnchanged(draft.outfit, outfit);
      if (outfit.outfit.status !== "active") throw new Error("選んだ組合せは取消済みです。選び直してください。");
      return { garments: outfit.members, outfitRef: outfit.ref, refs: outfit.memberRefs, outfit };
    }
    const items = await freshItems(readFresh, draft.items);
    return { garments: items.items, outfitRef: null, refs: items.refs, outfit: null };
  };
  const review = async () => {
    if (!tracked || flow.busy) return;
    const draft = shownDraft(tracked.draft), found = checkWear(draft);
    setErrors(found);
    if (Object.keys(found).length) return;
    flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await readFresh<WearRead>(wearUrl(target.wear.id), "この着用の記録");
      if (latest.wear.revision !== target.wear.revision || !sameRefs(target.refs, latest.refs)) return null;
      const kept = draft.activity !== null && draft.activity.id === latest.wear.activity?.id;
      const activity = !draft.activity ? null : kept ? refOf(latest.refs, draft.activity.id) : await freshActivity(readFresh, draft.activity, false);
      const selection = draft.action === "replace" ? await readSelection(readFresh, draft) : null;
      return { latest, activity, selection };
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("着用の記録"); return; }
    const { latest, activity, selection } = result.value;
    let next = draft;
    if (selection) {
      next = selection.outfit
        ? { ...draft, outfit: { id: selection.outfit.outfit.id, name: selection.outfit.outfit.name, revision: selection.outfit.ref.revision, status: selection.outfit.outfit.status, members: selection.garments } }
        : { ...draft, items: selection.garments };
      const again = checkWear(next);
      setErrors(again);
      if (Object.keys(again).length) { flow.setProblem("選んだ服の今の状態が変わっていました。候補を読み直して選び直してください。"); return; }
    }
    const outfitRef = selection?.outfitRef ?? null, garmentRefs = selection?.refs ?? [];
    const chosen = selection ? wearSelection(next, outfitRef, garmentRefs) : null;
    const expected = unionRefs(latest.refs, [activity], outfitRef ? [outfitRef] : [], garmentRefs);
    const before = latest.wear, beforeActivity = activityChoice(latest);
    const rows: DiffRow[] = [
      { label: "着用日", before: formatDate(before.worn_on), after: formatDate(next.worn_on), changed: before.worn_on !== next.worn_on },
      { label: "タイムゾーン", before: before.timezone, after: next.timezone, changed: !sameZone(before.timezone, next.timezone) },
      { label: "着用した服", before: snapshotText(before), after: selection ? `${selection.outfit ? `組合せ「${selection.outfit.outfit.name}」の服すべて: ` : ""}${garmentText(selection.garments)}` : "変えない（当時の名前と版のまま）", changed: !!selection },
      ...(selection && next.include_unavailable ? [{ label: "過去の実績として記録", before: "なし", after: "貸出中・処分済みの服を含めることを確認済み", changed: true }] : []),
      { label: "関連する活動", before: evidenceText(beforeActivity), after: evidenceText(next.activity), changed: (beforeActivity?.id ?? null) !== (next.activity?.id ?? null) },
      { label: "メモ", before: before.note || "なし", after: next.note || "なし", changed: before.note !== next.note },
    ];
    const content = next;
    command.reset();
    setPrepared({ rows, payload: key => wearCorrectPayload(key, target.wear.id, content, chosen, activity, expected) });
    flow.setStep("confirm");
  };
  const send = () => {
    if (!prepared) return;
    void command.send("wear.correct", prepared.payload, () => { setTracked(null); setPrepared(null); flow.finish("訂正しました。関連する活動の記録は変えていません。"); });
  };
  const cancel = async () => {
    if (flow.busy) return;
    flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await readFresh<WearRead>(wearUrl(target.wear.id), "この着用の記録");
      return latest.wear.revision === target.wear.revision && sameRefs(target.refs, latest.refs) ? latest.refs : null;
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("着用の記録"); return; }
    const expected: RecordRef[] = result.value;
    void command.send("wear.cancel", key => wearCancelPayload(key, target.wear.id, expected), () => flow.finish("着用の記録を取消しました。記録した服の名前と版は履歴として残り、関連する活動は変わりません。"));
  };
  const active = wear.status === "active";
  const startFrom = target.wear.items.map(item => pickedOf(item.current)).filter(item => eligibility(item, "wear").selectable);
  const excluded = target.wear.items.length - startFrom.length;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-wear-title">
        <p className="lp2-kicker">着用の記録</p>
        <h1 id="lp2-wear-title">{formatDate(wear.worn_on)}の着用 <StatusBadge status={wear.status} /></h1>
        <FocusedStatus text={flow.message} testId="wear-message" />
        <dl className="lp2-facts">
          <div><dt>着用日</dt><dd data-testid="wear-date">{formatDate(wear.worn_on)}（{wear.timezone}の日付）</dd></div>
          <div><dt>選び方</dt><dd>{wear.outfit_id ? <OutfitSource id={wear.outfit_id} tz={tz} here={here} /> : "服を直接選んで記録"}</dd></div>
          <div><dt>関連する活動</dt><dd data-testid="wear-activity">{wear.activity ? <ActivityName id={wear.activity.id} tz={tz} returnTo={here} /> : "なし（時間や活動は記録していません）"}</dd></div>
          <div><dt>メモ</dt><dd className="lp2-wardrobe-note">{wear.note || "なし"}</dd></div>
          <div><dt>記録の状態</dt><dd>{active ? "有効" : "取消済み（記録した服の名前と版は履歴として残っています）"}</dd></div>
        </dl>
        <SnapshotTable wear={wear} tz={tz} here={here} />
        <p className="lp2-hint">服の名前を変えたり、組合せを変えたりしても、この記録の名前と版は変わりません。</p>
        {active && flow.step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions"><button id="lp2-wear-action-correct" type="button" className="lp2-button lp2-primary" onClick={open("correct")} disabled={!fresh}>訂正する</button></div>
            <div className="lp2-danger-zone">
              <button id="lp2-wear-action-cancel" type="button" className="lp2-button lp2-quiet lp2-danger" onClick={open("cancel")} disabled={!fresh}>取消す</button>
              <span className="lp2-hint">記録した服の名前と版は履歴として残ります（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(flow.step === "correct" || flow.step === "confirm") && tracked && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-wear-correct">
          <h2 id="lp2-wear-correct" tabIndex={-1}>この着用の記録を訂正</h2>
          <p className="lp2-muted">日付やメモだけを直す時は、着用した服は「変えない」のままにします。記録した当時の名前と版はそのまま残ります。</p>
          {movedOf(flow, "着用の記録", rebase)}
          <FocusedStatus text={flow.problem} tone="warn" testId="wear-problem" />
          <div hidden={flow.step === "confirm"}>
            <form className="lp2-stack" noValidate onSubmit={event => { event.preventDefault(); void review(); }}>
              <WearFields id="wear-correct" draft={shownDraft(tracked.draft)} set={set} errors={errors} locked={flow.busy} tz={tz} correcting startFrom={startFrom}
                keepSummary={<p className="lp2-hint" data-testid="wear-keep">当時の服{target.wear.items.length}点（{snapshotText(target.wear)}）をそのまま残します。</p>} />
              {tracked.draft.action === "replace" && excluded > 0 && <p className="lp2-hint">今の記録の服のうち{excluded}点は、取消済みか衣服ではないため選び直しでは選べません。</p>}
              {tracked.draft.action === "replace" && <p className="lp2-hint">選び直すと、今の服の名前と版で記録し直します（{selectedGarments(tracked.draft).length}点を選んでいます）。</p>}
              <div className="lp2-actions">
                <button type="submit" className="lp2-button lp2-primary" disabled={flow.busy}>{flow.reads.busy ? "最新の内容を確認しています…" : "変更内容を確認"}</button>
                <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={command.locked}>訂正をやめる</button>
              </div>
            </form>
          </div>
          {flow.step === "confirm" && prepared && (
            <ConfirmBlock flow={flow} rows={prepared.rows.map(row => row.label === "関連する活動" ? { ...row, before: evidenceText(activityChoice(target)), after: evidenceText(shownDraft(tracked.draft).activity) } : row)} caption="訂正前と訂正後" sendLabel="この内容で訂正" onSend={send} reload={reload} testId="wear-confirm"
              onBack={() => { command.reset(); setPrepared(null); flow.setStep("correct"); }} onRecheck={() => void review()} />
          )}
        </section>
      )}

      {flow.step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-wear-cancel">
          <h2 id="lp2-wear-cancel" tabIndex={-1}>この着用の記録を取消しますか？</h2>
          {movedOf(flow, "着用の記録", () => void flow.adopt())}
          <FocusedStatus text={flow.problem} tone="warn" testId="wear-problem" />
          <p>記録は取消済みとして残り、着用した服{target.wear.items.length}点の当時の名前と版も参照できます。服・組合せ・関連する活動は変わりません。</p>
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={() => void cancel()} disabled={flow.busy || flow.moved}>取消す</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}
    </>
  );
}
