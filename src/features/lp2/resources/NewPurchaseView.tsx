"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { CommandStatus, Notices } from "../fields";
import { useCommand, useView } from "../hooks";
import { domainText, hrefWith, safeReturn, todayIn, viewIdentity, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { emptyPurchaseDraft, purchaseCreatePayload, type ProductChoice, type PurchaseContent } from "./purchase";
import { PurchaseForm, useProductCatalog } from "./PurchaseForm";
import { purchaseHref, purchaseIdOf, resourceState } from "./resourceApi";

const noProducts: readonly ProductChoice[] = [];

/** /records/purchase/new: one manual purchase with mixed lines. Domains of the URL start each line; no Task or Goal is needed. */
export function NewPurchaseView() {
  const { state: raw, notices, params, now } = useView();
  // Every default below (period, return, form identity, date, catalog) is read under the shown page's
  // clock, so a bare URL open across midnight stays the same page with the same input.
  const state = resourceState(raw, params, now);
  const identity = useMemo(() => viewIdentity(new URL(`/records/purchase/new?${params}`, "http://lp2.invalid"), now), [params, now]);
  const returnTo = safeReturn(params.get("return"), now) ?? hrefWith("/records", state);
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
        <NewPurchaseAction key={identity} state={state} now={now} returnTo={returnTo} />
      </section>
    </div>
  );
}

function NewPurchaseAction({ state, now, returnTo }: { state: ViewState; now: Date; returnTo: string }) {
  const router = useRouter();
  const command = useCommand();
  const [savedWithoutId, setSavedWithoutId] = useState(false);
  // Today in the zone under the shown clock is the default date, so passing midnight never resets typed input.
  const initial = useMemo(() => emptyPurchaseDraft(todayIn(state.tz, now), state.domains), [state.tz, state.domains, now]);
  const { choices, note } = useProductCatalog(state.tz, now, noProducts);
  const submit = (content: PurchaseContent) => {
    void command.send("purchase.create", key => purchaseCreatePayload(key, content), result => {
      const id = purchaseIdOf(result);
      if (id) router.push(purchaseHref(id, state, returnTo));
      else setSavedWithoutId(true);
    });
  };
  return (
    <PurchaseForm id="purchase" initial={initial} catalog={choices} catalogNote={note} newLineDomains={state.domains} submitLabel="購入を保存"
      locked={command.locked || command.phase.kind === "done"} saved={command.phase.kind === "done"} refusal={command.phase.kind === "rejected" ? command.phase.code : null} onSubmit={submit}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()}
        success={savedWithoutId
          ? <p>保存しました。<Link href={hrefWith("/records", state)}>記録の履歴</Link>から開けます。</p>
          : <p>保存しました。詳細を開いています…</p>} />
    </PurchaseForm>
  );
}
