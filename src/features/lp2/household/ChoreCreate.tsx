"use client";

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import type { RecordRef } from "../api";
import { CommandStatus } from "../fields";
import { useCommand } from "../hooks";
import { formatDate, type ViewState } from "../model";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { useFreshRead } from "../wardrobe/hooks";
import { FocusedStatus } from "../wardrobe/parts";
import { freshProducts } from "./fresh";
import { buildChore, choreHref, createChorePayload, emptyChoreDraft, productsText, resultOf, schedulingText, type ChoreContent, type ChoreDraft, type ChoreErrors } from "./model";
import { ChoreFields, consumableNote } from "./parts";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const noRetained: ReadonlySet<string> = new Set();
/** After errors render, focus the first field that needs attention. */
export function focusInvalid(scope: HTMLElement | null) {
  requestAnimationFrame(() => scope?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus());
}

interface Saved { id: string | null; text: string; count: number }
/**
 * A chore by name alone; location, default consumables and a full canonical rule are optional. Every
 * chosen Product is read again before the confirmation, which names exactly what is created.
 */
export function ChoreCreate({ state, here, reportRef, onSaved }: { state: ViewState; here: string; reportRef: RefObject<{ dirty: boolean; locked: boolean }>; onSaved(): void }) {
  const command = useCommand();
  const reads = useFreshRead();
  const [pristine, setPristine] = useState<ChoreDraft>(() => emptyChoreDraft(state.to, state.tz));
  const [draft, setDraft] = useState<ChoreDraft>(pristine);
  const [errors, setErrors] = useState<ChoreErrors>({});
  const [problem, setProblem] = useState("");
  const [prepared, setPrepared] = useState<{ content: ChoreContent; refs: RecordRef[] } | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const confirmHeading = useRef<HTMLHeadingElement>(null);
  const locked = command.locked || reads.busy;
  const dirty = !same(draft, pristine);
  useUnsaved(dirty);
  useEffect(() => { reportRef.current = { dirty, locked }; });
  useEffect(() => { if (prepared) confirmHeading.current?.focus(); }, [prepared]);
  const review = async (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const built = buildChore(draft, noRetained);
    if (!built.ok) { setErrors(built.errors); focusInvalid(form.current); return; }
    setErrors({}); setProblem("");
    const content = built.value;
    const result = await reads.run(read => freshProducts(read, content.products, noRetained));
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    command.reset();
    setPrepared({ content, refs: result.value });
  };
  const back = () => {
    if (command.locked) return;
    command.reset(); setPrepared(null);
    requestAnimationFrame(() => reviewButton.current?.focus());
  };
  const send = () => {
    if (!prepared) return;
    const { content, refs } = prepared;
    void command.send("household.chore.create", key => createChorePayload(key, content, refs), result => {
      const id = resultOf(result).choreId;
      const rule = content.scheduling.mode === "replace" ? `繰返し「${content.scheduling.routine.title}」も作りました。` : "繰返しは作っていません。";
      setSaved(current => ({ id, text: `家事「${content.name}」を登録しました。${rule}続けて次の家事を登録できます。`, count: (current?.count ?? 0) + 1 }));
      const fresh = emptyChoreDraft(state.to, state.tz);
      setDraft(fresh); setPristine(fresh); setPrepared(null); command.reset(); onSaved();
    });
  };
  return (
    <div className="lp2-stack" data-testid="chore-create">
      {saved && (
        <FocusedStatus key={saved.count} text={saved.text} testId="create-saved">
          {saved.id && <p><Link href={choreHref(saved.id, state, here)}>登録した家事を開く</Link></p>}
        </FocusedStatus>
      )}
      <div hidden={prepared !== null}>
        <form ref={form} className="lp2-stack" noValidate onSubmit={review}>
          <p className="lp2-hint">名前だけで登録できます。場所・消耗品・繰返しは任意です。</p>
          <ChoreFields id="chore-create" draft={draft} onChange={setDraft} errors={errors} locked={locked} retained={noRetained}
            options={[
              { mode: "keep", label: "繰返しなし", hint: "必要な時に、その日の実施として記録します。" },
              { mode: "replace", label: "繰返しを作る", hint: "曜日ごと、または完了した日から数えて次の候補を出します。次の回は一件ずつ用意し、過去の分はまとめて作りません。" },
            ]} />
          <FocusedStatus text={problem} tone="warn" testId="create-problem" />
          <div className="lp2-actions"><button ref={reviewButton} type="submit" className="lp2-button lp2-primary" disabled={locked}>{reads.busy ? "選んだ品目を確認しています…" : "内容を確認"}</button></div>
        </form>
      </div>
      {prepared && (
        <div className="lp2-stack" data-testid="create-confirm">
          <h3 ref={confirmHeading} tabIndex={-1}>この内容で登録しますか？</h3>
          <dl className="lp2-facts">
            <div><dt>家事の名前</dt><dd>{prepared.content.name}</dd></div>
            <div><dt>場所</dt><dd>{prepared.content.location ?? "未記録"}</dd></div>
            <div><dt>{consumableNote}</dt><dd>{productsText(prepared.content.products)}</dd></div>
            <div><dt>繰返し</dt><dd>{schedulingText(prepared.content.scheduling, null)}</dd></div>
            {prepared.content.note && <div><dt>メモ</dt><dd className="lp2-household-note">{prepared.content.note}</dd></div>}
          </dl>
          <ul className="lp2-hint">
            <li>家事を1件登録します。実施やタスクはまだ記録しません。</li>
            {prepared.content.scheduling.mode === "replace" && <li>繰返しを1件作ります。{formatDate(prepared.content.scheduling.routine.rule.anchor_on)}以降の候補から、次の回を一件ずつ用意します。</li>}
            <li>消耗品は既定として結び付けるだけです。使った量・残量・購入・支払いは変わりません。</li>
          </ul>
          <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
          <div className="lp2-actions">
            {command.phase.kind === "rejected"
              ? <button type="button" className="lp2-button lp2-primary" onClick={back}>入力に戻って確認し直す</button>
              : <button type="button" className="lp2-button lp2-primary" onClick={send} disabled={command.locked}>この内容で登録</button>}
            <button type="button" className="lp2-button" onClick={back} disabled={command.locked}>入力に戻る</button>
          </div>
        </div>
      )}
    </div>
  );
}
