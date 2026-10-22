"use client";

import { useMemo, useState } from "react";
import { BackLink, LoadState, Missing, MovedOn, RefreshProblem } from "../detail";
import type { DiffRow } from "../drafts";
import { CommandStatus, DiffTable, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { isUuid, safeReturn, type ViewState } from "../model";
import { GuardedLink as Link } from "../Shell";
import { draftItems, itemRows, menuCorrectPayload, menuRetirePayload, menuStatusText, menuUrl, mergeUntouchedMenu, workspaceHref, type ExerciseMenu, type MenuContent } from "./exerciseApi";
import { MenuForm, menuDraftOf } from "./MenuForm";
import { ActionMessage, FocusHeading, focusLater, ItemsList, MenuStatusBadge } from "./parts";

type Step = "view" | "correct" | "confirm" | "retire";

/** /records/exercise-menu/[id]: one reusable menu, retired ones included, with correction and retirement. */
export function ExerciseMenuView({ id }: { id: string }) {
  const { state: raw, notices, params, now } = useView();
  const state: ViewState = { ...raw, domains: [] };
  const back = safeReturn(params.get("return"), now) ?? workspaceHref(state);
  const valid = isUuid(id);
  const { outcome, current, problem, reload } = useLoad<ExerciseMenu>(valid ? menuUrl(id) : null);
  if (!valid) return <Missing noun="運動メニュー" back={back} />;
  return (
    <div className="lp2-stack">
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <RefreshProblem problem={problem} noun="運動メニュー" onReload={reload} />
      <LoadState outcome={current} noun="運動メニュー" back={back} onReload={reload}>
        {menu => <MenuBody key={menu.id} menu={menu} fresh={outcome?.kind === "ok"} reload={reload} state={state} />}
      </LoadState>
    </div>
  );
}

function MenuBody({ menu, fresh, reload, state }: { menu: ExerciseMenu; fresh: boolean; reload(): void; state: ViewState }) {
  const command = useCommand();
  const [step, setStep] = useState<Step>("view");
  const [opener, setOpener] = useState<string | null>(null);
  // base: the version an open action sends as its expected revision; first: what its input was prefilled from.
  const [base, setBase] = useState<ExerciseMenu | null>(null);
  const [first, setFirst] = useState<ExerciseMenu | null>(null);
  const [proposed, setProposed] = useState<MenuContent | null>(null);
  const [correctSeed, setCorrectSeed] = useState<MenuContent | null>(null);
  const [correctSerial, setCorrectSerial] = useState(0);
  const [message, setMessage] = useState("");
  const target = base ?? menu;
  const mergedProposal = proposed && first ? mergeUntouchedMenu(proposed, first, target) : null;
  const drifted = base !== null && (base.ref.revision !== menu.ref.revision || base.status !== menu.status);
  const moved = drifted && !command.locked;
  const active = menu.status === "active";
  const baseline = useMemo(() => first ? menuDraftOf(first) : null, [first]);
  const initial = useMemo(() => correctSeed ? { name: correctSeed.name, note: correctSeed.note ?? "", items: draftItems(correctSeed.items) } : baseline, [correctSeed, baseline]);
  const open = (next: Step, from: string) => { command.reset(); setMessage(""); setProposed(null); setCorrectSeed(null); setBase(menu); setFirst(menu); setOpener(from); setStep(next); };
  const close = () => { setStep("view"); setBase(null); setFirst(null); setProposed(null); if (opener) focusLater(opener); };
  const finish = (text: string) => { setStep("view"); setBase(null); setFirst(null); setProposed(null); setMessage(text); reload(); };
  const rebase = () => { if (command.locked) return; command.reset(); setBase(menu); };
  const backToCorrection = () => {
    if (!mergedProposal || command.locked) return;
    command.reset(); setFirst(target); setCorrectSeed(mergedProposal); setCorrectSerial(serial => serial + 1); setProposed(null); setStep("correct");
  };
  const rows: DiffRow[] = mergedProposal ? [
    { label: "メニュー名", before: target.name, after: mergedProposal.name, changed: target.name !== mergedProposal.name },
    { label: "メモ", before: target.note ?? "（なし）", after: mergedProposal.note ?? "（なし）", changed: target.note !== mergedProposal.note },
    ...itemRows(target.items, mergedProposal.items),
  ] : [];
  const confirmCorrection = () => {
    if (!base || !mergedProposal) return;
    void command.send("exercise.menu.correct", key => menuCorrectPayload(key, mergedProposal, base),
      () => finish("訂正しました。これから作る予定・実績はこの種目を使います。作成済みの予定・実績の種目は変わりません。"));
  };
  const confirmRetire = () => {
    if (!base) return;
    void command.send("exercise.menu.retire", key => menuRetirePayload(key, base),
      () => finish("引退させました。このメニューは履歴として読めます。作成済みの予定・実績は変わりません。"));
  };
  const status = <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload} />;
  const movedOn = drifted && <MovedOn noun="メニュー" phase={command.phase} onRebase={rebase} />;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="exercise-menu-title">
        <p className="lp2-kicker">運動メニュー</p>
        <h1 id="exercise-menu-title">{menu.name} <MenuStatusBadge status={menu.status} /></h1>
        {message && <ActionMessage id="exercise-menu-message" text={message} />}
        <dl className="lp2-facts">
          <div><dt>状態</dt><dd data-testid="menu-status">{menuStatusText(menu.status)}</dd></div>
          <div><dt>種目</dt><dd data-testid="menu-item-count">{menu.items.length}件</dd></div>
          <div><dt>メモ</dt><dd data-testid="menu-note">{menu.note ?? "（なし）"}</dd></div>
        </dl>
        <p className="lp2-hint">このメニューから作った予定・実績は、作成した時点の種目をそれぞれ保存しています。メニューを訂正・引退しても、それらの種目は変わりません。</p>
        {!active && <p className="lp2-notice lp2-warn" data-testid="menu-retired">このメニューは引退済みです。履歴として読めますが、訂正や、新しい予定・実績への利用はできません。</p>}
        {active && step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <Link className="lp2-button lp2-primary" href={workspaceHref(state, undefined, { create: "plan", menu: menu.id })}>このメニューで予定を作る</Link>
              <Link className="lp2-button" href={workspaceHref(state, undefined, { create: "session", menu: menu.id })}>このメニューで実績を記録</Link>
              <button type="button" id="menu-action-correct" className="lp2-button" onClick={() => open("correct", "menu-action-correct")} disabled={!fresh}>訂正する</button>
            </div>
            <div className="lp2-exercise-danger">
              <button type="button" id="menu-action-retire" className="lp2-button lp2-quiet lp2-danger" onClick={() => open("retire", "menu-action-retire")} disabled={!fresh}>引退させる</button>
              <span className="lp2-hint">新しい予定・実績に選べなくなります（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {(step === "correct" || step === "confirm") && initial && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-menu-correct-title">
          <FocusHeading id="exercise-menu-correct-title" focusKey={step}>{step === "correct" ? "メニューを訂正" : "訂正の内容を確認"}</FocusHeading>
          <p className="lp2-muted">同じメニューを書き換えます。作成済みの予定・実績の種目は書き換えません。</p>
          {movedOn}
          <div hidden={step !== "correct"}>
            <MenuForm key={correctSerial} id="menu-correct" initial={initial} baseline={baseline ?? undefined} locked={command.locked} busy={command.locked} submitLabel="変更内容を確認"
              onSubmit={content => { command.reset(); setProposed(content); setStep("confirm"); }} cancelLabel="訂正をやめる" onCancel={close} />
          </div>
          {step === "confirm" && proposed && (
            <div className="lp2-stack">
              <DiffTable rows={rows} caption="訂正前と訂正後" />
              {rows.some(row => row.changed) ? (
                <>
                  <p>これから作る予定・実績は訂正後の種目を使います。作成済みの予定・実績は、作成した時点の種目のまま残ります。</p>
                  {target.status !== "active" && <p role="alert" className="lp2-notice lp2-warn">このメニューは引退済みのため訂正できません。</p>}
                  {status}
                  <div className="lp2-actions">
                    <button type="button" className="lp2-button lp2-primary" onClick={confirmCorrection} disabled={command.locked || moved || target.status !== "active"}>この内容で訂正</button>
                    <button type="button" className="lp2-button" onClick={backToCorrection} disabled={command.locked}>入力に戻る</button>
                  </div>
                </>
              ) : (
                <>
                  <p role="status">変更がありません。</p>
                  <div className="lp2-actions"><button type="button" className="lp2-button" onClick={backToCorrection}>入力に戻る</button></div>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {step === "retire" && (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-menu-retire-title">
          <FocusHeading id="exercise-menu-retire-title">このメニューを引退させますか？</FocusHeading>
          {movedOn}
          <DiffTable caption="引退前と引退後" rows={[
            { label: "状態", before: menuStatusText(target.status), after: menuStatusText("cancelled"), changed: true },
            { label: "種目", before: `${target.items.length}件`, after: `${target.items.length}件（そのまま読めます）`, changed: false },
            { label: "作成済みの予定・実績", before: "作成時点の種目", after: "変わりません", changed: false },
          ]} />
          <p>引退は元に戻せません。同じ内容をまた使うときは、新しいメニューとして作り直してください。</p>
          {status}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={confirmRetire} disabled={command.locked || moved || target.status !== "active"}>引退を確定する</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      <section className="lp2-card lp2-stack" aria-labelledby="exercise-menu-items-title">
        <h2 id="exercise-menu-items-title">種目（上から順に）</h2>
        <ItemsList items={menu.items} testId="menu-items" />
      </section>
    </>
  );
}
