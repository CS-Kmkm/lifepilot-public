"use client";

import { useState, type MouseEvent } from "react";
import type { RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, StatusBadge } from "../detail";
import { Notices } from "../fields";
import { useLoad, useView } from "../hooks";
import { domainText, formatDate, isUuid, todayIn } from "../model";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { activeOutfitsWith, ConfirmBlock, freshLine, movedOf, sameRefs, statusOf, useFlow } from "./flow";
import { ItemFields } from "./forms";
import { usePaged } from "./hooks";
import {
  attributeLabels, buildItem, careDateText, careKindLabels, careListUrl, clothingAttributes, dateText, dirtyOf, edit, emptyCareFilter, itemCancelPayload, itemContentOf, itemCorrectPayload,
  itemDiffRows, itemDraftOf, itemKindLabels, itemUrl, possessionLabels, proofOf, proofText, purchaseHref, rebaseTracked, recordHref, refOf, seasonLabels, track, unionRefs, wardrobeReturn, workspaceHref,
  type CareDto, type ItemContent, type ItemDraft, type ItemErrors, type ItemRead, type OwnedItemDto, type Tracked, type WardrobePage,
} from "./model";
import { FocusedStatus, PagedFooter, PagedState, PossessionBadge } from "./parts";

type Step = "correct" | "confirm" | "cancel";

/** /records/owned-item/[id]: one physical object, its own facts and age, its care history, and correction or cancellation. */
export function OwnedItemDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const tz = state.tz, asOf = todayIn(tz, now);
  const back = wardrobeReturn(params.get("return"), now) ?? workspaceHref(tz);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<ItemRead>(valid ? itemUrl(id, asOf) : null);
  if (!valid) return <Missing noun="所有物" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="所有物" onReload={reload} />
      <LoadState outcome={current} noun="所有物" back={back} onReload={reload}>
        {read => <ItemBody key={read.item.id} read={read} fresh={outcome?.kind === "ok"} reload={reload} tz={tz} now={now} here={recordHref("owned_item", id, tz)} />}
      </LoadState>
    </div>
  );
}

function ageText(on: string | null, days: number | null, future: boolean | null, asOf: string | null, unknown: string): string {
  if (!on) return unknown;
  if (!asOf) return "基準日がないため、日数は出していません";
  if (future) return `基準日（${formatDate(asOf)}）より後の日付のため、日数は出していません`;
  return days === null ? "日数は分かりません" : `${days}日（${formatDate(asOf)}時点）`;
}

function ItemFactsList({ item, tz }: { item: OwnedItemDto; tz: string }) {
  const proof = proofOf(item), age = item.age;
  return (
    <dl className="lp2-facts">
      <div><dt>種類</dt><dd data-testid="item-kind">{itemKindLabels[item.item_kind]}</dd></div>
      <div><dt>物の状態</dt><dd data-testid="item-possession">{possessionLabels[item.possession]}{item.possession === "disposed" && `（処分日: ${dateText(item.disposed_on)}）`}</dd></div>
      <div><dt>記録の状態</dt><dd data-testid="item-status">{item.status === "active" ? "有効" : "取消済み（入力間違いとして取消した記録です。物の状態とは別です）"}</dd></div>
      <div><dt>取得日</dt><dd data-testid="item-acquired">{dateText(item.acquired_on)}</dd></div>
      <div><dt>取得からの日数</dt><dd data-testid="item-acquired-age">{ageText(item.acquired_on, age.acquired_age_days, age.acquired_future, age.as_of, "取得日が分からないため出していません")}</dd></div>
      <div><dt>取得元</dt><dd data-testid="item-proof">{proof ? <><Link href={purchaseHref(proof.purchaseId, tz)}>{proofText(proof)}</Link><span className="lp2-hint"> 金額は購入の記録のままで、この物の値段として分けていません。</span></> : "なし（購入の記録とは関連付けていません）"}</dd></div>
      {proof && <div><dt>購入からの日数</dt><dd data-testid="item-purchase-age">{ageText(proof.purchasedOn, age.purchase_age_days, age.purchase_future, age.as_of, "購入日が分からないため出していません")}</dd></div>}
      <div><dt>置き場所</dt><dd>{item.location ?? "未記録"}</dd></div>
      {item.clothing && (
        <div><dt>衣服の属性</dt><dd data-testid="item-clothing">
          {clothingAttributes.map(key => <span key={key} className="lp2-wardrobe-attr">{attributeLabels[key]}: {item.clothing![key] ?? "未記録"}</span>)}
          <span className="lp2-wardrobe-attr">季節: {item.clothing.seasons.length ? item.clothing.seasons.map(season => seasonLabels[season]).join("・") : "未記録"}</span>
        </dd></div>
      )}
      <div><dt>画像のURL</dt><dd data-testid="item-images">{item.images.length ? (
        <ul className="lp2-list">{item.images.map((url, index) => <li key={`${index}-${url}`}><a href={url} rel="noreferrer noopener" target="_blank">{url}</a></li>)}</ul>
      ) : "なし"}</dd></div>
      <div><dt>領域</dt><dd data-testid="item-domains">{domainText(item.domains)}</dd></div>
      <div><dt>メモ</dt><dd className="lp2-wardrobe-note">{item.note || "なし"}</dd></div>
    </dl>
  );
}

function ItemBody({ read, fresh, reload, tz, now, here }: { read: ItemRead; fresh: boolean; reload(): void; tz: string; now: Date; here: string }) {
  const item = read.item;
  const flow = useFlow<ItemRead, Step>(read, value => value.item.revision, reload, "item");
  const { command, target } = flow;
  const [tracked, setTracked] = useState<Tracked<ItemDraft> | null>(null);
  const [errors, setErrors] = useState<ItemErrors>({});
  const [prepared, setPrepared] = useState<{ before: ItemContent; content: ItemContent; line: RecordRef | null; expected: RecordRef[] } | null>(null);
  const dirty = dirtyOf(tracked);
  useUnsaved((flow.step === "correct" || flow.step === "confirm") && dirty);
  const set = <K extends keyof ItemDraft>(field: K, value: ItemDraft[K]) => setTracked(current => current && edit(current, field, value));
  const open = (next: Step) => (event: MouseEvent<HTMLButtonElement>) => {
    flow.open(next, event.currentTarget); setErrors({}); setPrepared(null);
    setTracked(next === "correct" ? track(itemDraftOf(item)) : null);
  };
  const close = () => { if (!confirmDiscard(dirty)) return; flow.close(); setTracked(null); setPrepared(null); };
  const rebase = () => {
    if (!flow.adopt()) return;
    setTracked(current => current && rebaseTracked(current, itemDraftOf(item)));
    setPrepared(null); flow.setStep(current => current === "confirm" ? "correct" : current);
  };
  /** Validates, reads the item and any new proof again, and shows exactly what would be sent. */
  const review = async () => {
    if (!tracked || flow.busy) return;
    const built = buildItem(tracked.draft, target.item);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); flow.setProblem("");
    const content = built.value;
    const result = await flow.reads.run(async readFresh => {
      const latest = await readFresh<ItemRead>(itemUrl(target.item.id), "この所有物");
      if (latest.item.revision !== target.item.revision || !sameRefs(target.refs, latest.refs)) return null;
      const line = !content.proof ? null : content.proof.lineId === latest.item.purchase_line_id ? refOf(latest.refs, content.proof.lineId) : await freshLine(readFresh, content.proof);
      if (content.proof && !line) throw new Error("取得元の明細を確認できませんでした。選び直してください。");
      const outfits = latest.item.item_kind === "clothing" && content.item_kind !== "clothing" ? await activeOutfitsWith(readFresh, latest.item.id) : [];
      return { line, outfits, expected: unionRefs(latest.refs, [line]) };
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("所有物"); return; }
    if (result.value.outfits.length) { flow.setProblem(`使用中の組合せ（${result.value.outfits.map(outfit => `「${outfit.name}」`).join("・")}）に入っているため、衣服以外には変えられません。先に組合せから外すか、組合せを取消してください。`); return; }
    command.reset();
    setPrepared({ before: itemContentOf(target.item), content, line: result.value.line, expected: result.value.expected });
    flow.setStep("confirm");
  };
  const send = () => {
    if (!prepared) return;
    void command.send("owned_item.correct", key => itemCorrectPayload(key, prepared.content, target.item.id, prepared.line, prepared.expected), () => {
      setTracked(null); setPrepared(null); flow.finish("訂正しました。表示は保存された内容です。");
    });
  };
  const cancel = async () => {
    if (flow.busy) return;
    flow.setProblem("");
    const result = await flow.reads.run(async readFresh => {
      const latest = await readFresh<ItemRead>(itemUrl(target.item.id), "この所有物");
      return latest.item.revision === target.item.revision && sameRefs(target.refs, latest.refs) ? latest.refs : null;
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("所有物"); return; }
    const expected = result.value;
    void command.send("owned_item.cancel", key => itemCancelPayload(key, target.item.id, expected), () => flow.finish("記録を取消しました。物の状態や過去の着用・手入れの記録はそのまま残ります。"));
  };
  const active = item.status === "active";
  const wearHref = workspaceHref(tz, { tab: "wear" }, { new: "wear", item: item.id });
  const careHref = workspaceHref(tz, { tab: "care" }, { new: "care", item: item.id });
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-item-title">
        <p className="lp2-kicker">所有物</p>
        <h1 id="lp2-item-title">{item.name} <StatusBadge status={item.status} /> <PossessionBadge possession={item.possession} /></h1>
        <FocusedStatus text={flow.message} testId="item-message" />
        <ItemFactsList item={item} tz={tz} />
        {active && flow.step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button id="lp2-item-action-correct" type="button" className="lp2-button lp2-primary" onClick={open("correct")} disabled={!fresh}>訂正する</button>
              {item.item_kind === "clothing" && <Link className="lp2-button" href={wearHref}>着用を記録</Link>}
              <Link className="lp2-button" href={careHref}>手入れを記録</Link>
            </div>
            <div className="lp2-danger-zone">
              <button id="lp2-item-action-cancel" type="button" className="lp2-button lp2-quiet lp2-danger" onClick={open("cancel")} disabled={!fresh}>記録を取消す</button>
              <span className="lp2-hint">入力間違いの取消です。手放した物は「処分済み」に訂正します（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
        {!active && <p className="lp2-notice" data-testid="item-cancelled">この記録は取消済みです。訂正はできません。物の状態・取得元・過去の着用と手入れの記録は、このまま参照できます。</p>}
        <nav aria-label="この所有物の関連画面" className="lp2-related">
          <Link href={workspaceHref(tz, { tab: "care", care: { ...emptyCareFilter, status: "all", item: item.id } })}>この物の手入れの一覧</Link>
          <Link href={workspaceHref(tz)}>持ち物の一覧</Link>
        </nav>
      </article>

      {(flow.step === "correct" || flow.step === "confirm") && tracked && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-item-correct">
          <h2 id="lp2-item-correct" tabIndex={-1}>この所有物を訂正</h2>
          <p className="lp2-muted">同じ記録を書き換えます。変更しなかった項目は、記録されている値のまま送ります。</p>
          {movedOf(flow, "所有物", rebase)}
          <FocusedStatus text={flow.problem} tone="warn" testId="item-problem" />
          <div hidden={flow.step === "confirm"}>
            <form className="lp2-stack" noValidate onSubmit={event => { event.preventDefault(); void review(); }}>
              <ItemFields id="item-correct" draft={tracked.draft} set={set} errors={errors} locked={flow.busy} stored={target.item} tz={tz} now={now} initiallyOpen />
              <div className="lp2-actions">
                <button type="submit" className="lp2-button lp2-primary" disabled={flow.busy}>{flow.reads.busy ? "最新の内容を確認しています…" : "変更内容を確認"}</button>
                <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={command.locked}>訂正をやめる</button>
              </div>
            </form>
          </div>
          {flow.step === "confirm" && prepared && (
            <ConfirmBlock flow={flow} rows={itemDiffRows(prepared.before, prepared.content)} caption="訂正前と訂正後" sendLabel="この内容で訂正" onSend={send} reload={reload}
              onBack={() => { command.reset(); setPrepared(null); flow.setStep("correct"); }} onRecheck={() => void review()} testId="item-confirm"
              note={(prepared.before.proof?.lineId ?? null) !== (prepared.content.proof?.lineId ?? null) && <p className="lp2-hint">取得元の変更は、この所有物と購入明細の関連だけを変えます。購入・支払い・在庫は変わりません。</p>} />
          )}
        </section>
      )}

      {flow.step === "cancel" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-item-cancel">
          <h2 id="lp2-item-cancel" tabIndex={-1}>この記録を取消しますか？</h2>
          {movedOf(flow, "所有物", () => void flow.adopt())}
          <FocusedStatus text={flow.problem} tone="warn" testId="item-problem" />
          <p>入力間違いで作った記録を取消します。物を手放した場合は、取消ではなく「処分済み」に訂正してください。</p>
          <ul className="lp2-list">
            <li>記録の状態: 有効 → 取消済み</li>
            <li>物の状態（{possessionLabels[target.item.possession]}）・取得元・過去の着用と手入れの記録は変わりません。</li>
            {target.item.purchase_line_id && <li>取得元の購入明細との関連は履歴として残ります。取消済みの所有物は、購入の訂正を妨げません。</li>}
          </ul>
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={() => void cancel()} disabled={flow.busy || flow.moved}>{flow.reads.busy ? "最新の内容を確認しています…" : "記録を取消す"}</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      {flow.step === "view" && <CareHistory itemId={item.id} tz={tz} here={here} />}
    </>
  );
}

/** The care records of this item, cancelled ones included, every page on request. */
function CareHistory({ itemId, tz, here }: { itemId: string; tz: string; here: string }) {
  const list = usePaged(careListUrl({ ...emptyCareFilter, status: "all", item: itemId }), (page: WardrobePage<CareDto>) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null }), care => care.id);
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="lp2-item-care">
      <h2 id="lp2-item-care" tabIndex={-1}>この物の手入れ</h2>
      <PagedState list={list} noun="手入れの記録" />
      {list.items.length > 0 && (
        <ul className="lp2-list" data-testid="item-care">
          {list.items.map(care => (
            <li key={care.id} className={care.status === "active" ? undefined : "lp2-cancelled"}>
              <Link href={recordHref("care", care.id, tz, here)}>{careKindLabels[care.kind]}・{careDateText(care.performed_on)}</Link>
              {care.status !== "active" && <> <StatusBadge status={care.status} /></>}
            </li>
          ))}
        </ul>
      )}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">手入れの記録はありません。</p>}
      <PagedFooter list={list} noun="手入れの記録" unit="件" />
      <p className="lp2-hint">着用の記録は、着用の一覧と各記録で確認できます。</p>
    </section>
  );
}
