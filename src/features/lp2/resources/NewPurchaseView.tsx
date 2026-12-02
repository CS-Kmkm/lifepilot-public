"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CommandStatus, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { domainText, formatDate, hrefWith, isUuid, safeReturn, todayIn, viewIdentity, type ViewState } from "../model";
import { againParam } from "../rerecord";
import { GuardedLink as Link, useShell } from "../Shell";
import { againPurchaseDraft, emptyPurchaseDraft, productsOfLines, purchaseCreatePayload, type ProductChoice, type PurchaseContent, type PurchaseDraft } from "./purchase";
import { PurchaseForm, useProductCatalog } from "./PurchaseForm";
import { activeLines, purchaseHref, purchaseIdOf, purchaseUrl, resourceState, type PurchaseFacts } from "./resourceApi";

const noProducts: readonly ProductChoice[] = [];

/** /records/purchase/new: one manual purchase with mixed lines. Domains of the URL start each line; no Task or Goal is needed. */
export function NewPurchaseView() {
  const { state: raw, notices, params, now } = useView();
  // Every default below (period, return, form identity, date, catalog) is read under the shown page's
  // clock, so a bare URL open across midnight stays the same page with the same input.
  const state = resourceState(raw, params, now);
  const identity = useMemo(() => viewIdentity(new URL(`/records/purchase/new?${params}`, "http://lp2.invalid"), now), [params, now]);
  const back = safeReturn(params.get("return"), now);
  const returnTo = back ?? hrefWith("/records", state);
  const here = hrefWith("/records/purchase/new", state, { return: back ?? undefined });
  // 同じ内容で記録 (#212): a new purchase started from an earlier one (?again=<id>).
  const rawAgain = params.get(againParam);
  const again = rawAgain && isUuid(rawAgain) ? rawAgain : null;
  return (
    <div className="lp2-stack">
      <p><Link href={returnTo} className="lp2-back">← 戻る</Link></p>
      <header className="lp2-stack">
        <p className="lp2-kicker">購入を記録</p>
        <h1>買った物と金額を記録</h1>
        <p className="lp2-muted">一度の保存で購入と支出を記録します。食材・日用品は明細ごとに在庫に入れるかを選び、数量が分からなくても入庫を1件記録できます。衣服・耐久品は在庫に入れず、所有物の取得元として利用できます。{state.domains.length ? `明細の領域は「${domainText(state.domains)}」から始めます。` : ""}</p>
      </header>
      <Notices notices={notices} />
      <section className="lp2-card">
        {/* One action per form identity: a late answer of a left form never acts on another one. */}
        {again ? <AgainPurchase key={identity} id={again} state={state} now={now} back={back} here={here} />
          : <NewPurchaseAction key={identity} state={state} now={now} back={back} here={here} />}
      </section>
    </div>
  );
}

/** The purchase form started from an earlier purchase: read it, then the same form with its title and lines, dated today. */
function AgainPurchase({ id, state, now, back, here }: { id: string; state: ViewState; now: Date; back: string | null; here: string }) {
  const { current, reload } = useLoad<PurchaseFacts>(purchaseUrl(id));
  const today = todayIn(state.tz, now);
  const facts = current?.kind === "ok" && current.data.purchase.status === "active" && activeLines(current.data).length > 0 ? current.data : null;
  const [prefill, setPrefill] = useState<{ draft: PurchaseDraft; products: readonly ProductChoice[] } | null>(null);
  if (!prefill && facts) setPrefill({ draft: againPurchaseDraft(facts, today), products: productsOfLines(activeLines(facts)) });
  if (current === null) return <p role="status" className="lp2-loading">元の購入を読み込んでいます…</p>;
  const problem = current.kind !== "ok" ? (current.kind === "not_found" ? "元の購入が見つかりません。" : "元の購入を読み込めませんでした。") : prefill ? null : "取消した購入は同じ内容で記録できません。";
  return (
    <div className="lp2-stack">
      {problem ? (
        <div role="alert" className="lp2-notice lp2-warn" data-testid="again-problem">
          <p>{problem}</p>
          <div className="lp2-actions">
            {current.kind !== "ok" && current.kind !== "not_found" && <button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button>}
            <Link href={here}>空の入力欄から記録する</Link>
          </div>
        </div>
      ) : <p className="lp2-notice" data-testid="again-note">「{prefill!.draft.title}」と同じ明細を入れています。数量と金額は前回の値で、変えられます。購入日は今日（{formatDate(today)}）です。新しい購入として保存し、前の購入は変わりません。</p>}
      {prefill && <NewPurchaseAction state={state} now={now} back={back} here={here} prefill={prefill} />}
    </div>
  );
}

/**
 * One form identity's saves (#211). 購入を保存 goes back to the screen the form was opened from (back) when there
 * is one, else stays; 保存して続けて記録 always stays. Staying empties the form (and reads the catalog again, so
 * Products the saved purchase registered can be chosen) and starts the next purchase with a new action, only after
 * the saved one has settled. Either way the shell shows that it was saved, with a link to the purchase.
 */
function NewPurchaseAction({ state, now, back, here, prefill = null }: { state: ViewState; now: Date; back: string | null; here: string;
  /** The first purchase's content and the Products of its lines (#212); the next purchase after 保存して続けて記録 starts empty. */
  prefill?: { draft: PurchaseDraft; products: readonly ProductChoice[] } | null }) {
  const router = useRouter();
  const { announceSaved } = useShell();
  const command = useCommand();
  const [round, setRound] = useState(0);
  const submit = (content: PurchaseContent, next: boolean) => {
    void command.send("purchase.create", key => purchaseCreatePayload(key, content), result => {
      const leave = !next && back !== null;
      const id = purchaseIdOf(result);
      const label = content.title ? `「${content.title}」を開く` : "購入を開く";
      // A purchase whose id is not in the answer is opened from 記録 instead.
      announceSaved(id ? { label, href: purchaseHref(id, state, leave ? back : here) } : { label: "記録から開く", href: hrefWith("/records", state) }, leave ? "next" : "here");
      if (leave) { router.push(back); return; }
      command.reset();
      setRound(value => value + 1);
    });
  };
  // The emptied form of the next purchase takes the focus, once it is mounted.
  useEffect(() => { if (round > 0) document.getElementById("purchase-title")?.focus(); }, [round]);
  return (
    <PurchaseRound key={round} state={state} now={now} prefill={round === 0 ? prefill : null} locked={command.locked || command.phase.kind === "done"} saved={command.phase.kind === "done"}
      refusal={command.phase.kind === "rejected" ? command.phase.code : null} onSubmit={submit}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
    </PurchaseRound>
  );
}

/** One purchase's form and the catalog it chooses from; a new round mounts both anew. */
function PurchaseRound({ state, now, prefill, locked, saved, refusal, onSubmit, children }: { state: ViewState; now: Date; prefill: { draft: PurchaseDraft; products: readonly ProductChoice[] } | null; locked: boolean; saved: boolean; refusal: string | null; onSubmit(content: PurchaseContent, next: boolean): void; children: ReactNode }) {
  // Today in the zone under the shown clock is the default date, so passing midnight never resets typed input.
  const initial = useMemo(() => prefill?.draft ?? emptyPurchaseDraft(todayIn(state.tz, now), state.domains), [prefill, state.tz, state.domains, now]);
  // The earlier lines' Products stay choosable even beyond the catalog's first page.
  const { choices, note } = useProductCatalog(state.tz, now, prefill?.products ?? noProducts);
  return (
    <PurchaseForm id="purchase" initial={initial} catalog={choices} catalogNote={note} newLineDomains={state.domains} submitLabel="購入を保存" continueLabel="保存して続けて記録"
      locked={locked} saved={saved} refusal={refusal} onSubmit={onSubmit}>
      {children}
    </PurchaseForm>
  );
}
