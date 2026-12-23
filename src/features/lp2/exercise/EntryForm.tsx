"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { buildTime, checkTitle, type FieldErrors, type TimeDraft, type TimeInput } from "../drafts";
import { DiffTable, Field, TimeFields } from "../fields";
import { useLoad } from "../hooks";
import { formatDate, type Domain } from "../model";
import { confirmDiscard, useUnsaved } from "../Shell";
import { DepthDetails } from "../settings/SettingsContext";
import {
  checkNote, copiedContent, draftItems, emptyItem, exerciseDomains, itemRows, itemsSignature, listedDate, menusUrl, menuUrl, noteValue, parseItems,
  type EntryContent, type EntryKind, type ExerciseEntry, type ExerciseList, type ExerciseMenu, type ItemDraft, type ItemErrors, type ItemSource,
} from "./exerciseApi";
import { ItemsEditor } from "./ItemsEditor";
import { ExerciseDomains, focusLater, ItemsList, PageMore, usePages } from "./parts";
import { PastSessionPicker } from "./PastSessionPicker";

export interface EntryDraft { title: string; note: string; source: "menu" | "items"; menu: ExerciseMenu | null; items: ItemDraft[]; time: TimeDraft; domains: Domain[] }
const signature = (draft: EntryDraft) =>
  JSON.stringify([draft.title, draft.note, draft.source, draft.menu ? [draft.menu.id, draft.menu.revision] : null, itemsSignature(draft.items), draft.time, draft.domains]);
interface Errors { title?: string; note?: string; menu?: string; time: FieldErrors; items: ItemErrors; itemsMessage: string | null }
const noErrors: Errors = { time: {}, items: {}, itemsMessage: null };
const described = (...ids: (string | false | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;

/**
 * Title, items, time, Domains and note of one exercise plan or session. A new entry takes its items
 * from a menu (snapshotted at the version read) or from typed items; a correction replaces the
 * entry's own items and never refreshes them from the menu. When the time is left as it was, the
 * stored time is sent exactly as read (keptTime), so nothing is reinterpreted in another zone.
 * A new session can also take the title and items of a past session (past: the day and zone it reads back from).
 */
export function EntryForm({ id, kind, mode, initial, baseline = initial, keptTime, locked, busy, saved = false, submitLabel, onSubmit, cancelLabel, onCancel, menuConflict = false, past, children }: {
  id: string; kind: EntryKind; mode: "create" | "correct"; initial: EntryDraft; baseline?: EntryDraft; keptTime?: TimeInput; locked: boolean; busy: boolean; saved?: boolean;
  submitLabel: string; onSubmit(content: EntryContent): void; cancelLabel: string; onCancel(): void; menuConflict?: boolean; past?: { today: string; tz: string }; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Errors>(noErrors);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !saved && signature(draft) !== signature(baseline);
  useUnsaved(dirty);
  const set = (patch: Partial<EntryDraft>) => setDraft(current => ({ ...current, ...patch }));
  const copyMenu = (menu: ExerciseMenu) => {
    const typed = itemsSignature(draft.items) !== itemsSignature(initial.items);
    if (typed && !window.confirm("入力済みの種目を、このメニューの種目で置き換えますか？")) return;
    set({ source: "items", items: draftItems(menu.items) });
    focusLater(`${id}-items-1-name`);
  };
  const [copied, setCopied] = useState("");
  // Asks only when typed title or items, or a chosen menu, would be replaced; an untouched form takes the copy at once.
  const copyPast = (entry: ExerciseEntry) => {
    const typed = draft.title !== initial.title || itemsSignature(draft.items) !== itemsSignature(initial.items) || (draft.source === "menu" && draft.menu !== null);
    if (typed && !window.confirm("入力済みの内容と種目を、選んだ実績の内容と種目で置き換えますか？時間・領域・メモはそのまま残します。")) return false;
    const content = copiedContent(entry);
    set({ title: content.title, source: "items", items: content.items.length ? content.items : [emptyItem()] });
    setCopied(`${formatDate(listedDate(entry.time, past!.tz))}の実績「${entry.title ?? "内容なし"}」の内容と種目を写しました。時間は写していません。`);
    focusLater(`${id}-title`);
    return true;
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const title = checkTitle(draft.title, true), note = checkNote(draft.note);
    const kept = keptTime !== undefined && JSON.stringify(draft.time) === JSON.stringify(initial.time);
    const time = kept ? { ok: true as const, value: keptTime! } : buildTime(draft.time);
    let source: ItemSource | null = null, menu: string | undefined, items: ItemErrors = {}, itemsMessage: string | null = null;
    if (draft.source === "menu") {
      if (draft.menu) source = { kind: "menu", menu: draft.menu };
      else menu = "使うメニューを選ぶか、「種目を入力する」に切り替えてください。";
    } else {
      const parsed = parseItems(draft.items);
      if (parsed.ok) source = { kind: "items", items: parsed.items };
      else { items = parsed.errors; itemsMessage = parsed.message; }
    }
    if (title || note || !time.ok || !source) {
      setErrors({ title: title ?? undefined, note: note ?? undefined, menu, time: time.ok ? {} : time.errors, items, itemsMessage });
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid='true'], .lp2-error[tabindex='-1']")?.focus());
      return;
    }
    setErrors(noErrors);
    onSubmit({ title: draft.title.trim(), note: noteValue(draft.note), source, time: time.value, domains: exerciseDomains(draft.domains) });
  };
  const itemsEditor = <ItemsEditor id={`${id}-items`} items={draft.items} onChange={next => set({ items: next })} errors={errors.items} message={errors.itemsMessage} disabled={locked} />;
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      {mode === "create" && kind === "session" && past && (
        <>
          <PastSessionPicker id={`${id}-past`} today={past.today} tz={past.tz} disabled={locked} onCopy={copyPast} />
          {copied && <p role="status" className="lp2-notice lp2-success" data-testid="past-copied">{copied}</p>}
        </>
      )}
      <Field id={`${id}-title`} label="内容" hint={kind === "plan" ? "例: 朝のジョギング、筋力トレーニング" : "例: 夕方のウォーキング"} error={errors.title}>
        <input id={`${id}-title`} type="text" required maxLength={500} autoComplete="off" value={draft.title} disabled={locked}
          onChange={event => set({ title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={described(`${id}-title-hint`, errors.title && `${id}-title-error`)} />
      </Field>
      {mode === "create" ? (
        <>
          <fieldset className="lp2-fieldset" disabled={locked}>
            <legend>種目の決め方</legend>
            <div className="lp2-segmented">
              <label htmlFor={`${id}-source-items`}>
                <input id={`${id}-source-items`} type="radio" name={`${id}-source`} checked={draft.source === "items"} onChange={() => set({ source: "items" })} />
                <span>種目を入力する</span>
              </label>
              <label htmlFor={`${id}-source-menu`}>
                <input id={`${id}-source-menu`} type="radio" name={`${id}-source`} checked={draft.source === "menu"} onChange={() => set({ source: "menu" })} />
                <span>メニューから選ぶ</span>
              </label>
            </div>
          </fieldset>
          {draft.source === "menu"
            ? <MenuChooser id={`${id}-menu`} selected={draft.menu} onSelect={menu => set({ menu })} onCopy={copyMenu} disabled={locked} error={errors.menu} conflict={menuConflict} />
            : itemsEditor}
        </>
      ) : (
        <>
          <p className="lp2-hint">この記録の種目を書き換えます。元にしたメニューの最新の種目で置き換えることはしません。メニューのほうも変わりません。</p>
          {itemsEditor}
        </>
      )}
      <TimeFields id={`${id}-time`} draft={draft.time} onChange={time => set({ time })} modes={kind === "plan" ? ["date", "interval"] : ["duration", "interval", "unknown"]} errors={errors.time} disabled={locked} />
      {keptTime && <p className="lp2-hint">時間の欄を変えなければ、記録済みの時刻・タイムゾーン・日付をそのまま保ちます。</p>}
      {/* 差分だけ (#218): the Domains and the note behind 「詳しく入力」. */}
      <DepthDetails area="exercise" filled={!!initial.note.trim()}>
        <ExerciseDomains id={`${id}-domains`} value={draft.domains} onChange={next => set({ domains: next })} disabled={locked} />
        <Field id={`${id}-note`} label="メモ（任意）" error={errors.note}>
          <textarea id={`${id}-note`} maxLength={1000} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })}
            aria-invalid={!!errors.note} aria-describedby={errors.note ? `${id}-note-error` : undefined} />
        </Field>
      </DepthDetails>
      {children}
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{submitLabel}</button>
        <button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => { if (confirmDiscard(dirty)) onCancel(); }}>{cancelLabel}</button>
      </div>
    </form>
  );
}

/**
 * Active menus, page by page, chosen by name. The chosen menu is kept at the version read; the person
 * can ask for its latest version and compare before using it; the server refuses retired menus.
 */
function MenuChooser({ id, selected, onSelect, onCopy, disabled, error, conflict }: {
  id: string; selected: ExerciseMenu | null; onSelect(menu: ExerciseMenu | null): void; onCopy(menu: ExerciseMenu): void; disabled: boolean; error?: string; conflict: boolean;
}) {
  const list = useLoad<ExerciseList<ExerciseMenu>>(menusUrl("active"));
  const [checkUrl, setCheckUrl] = useState<string | null>(null);
  const check = useLoad<ExerciseMenu>(checkUrl);
  const recheck = () => {
    if (!selected) return;
    const url = menuUrl(selected.id);
    if (url === checkUrl) check.reload(); else setCheckUrl(url);
  };
  // A read of another menu (chosen earlier) says nothing about the one chosen now.
  const checking = selected !== null && checkUrl === menuUrl(selected.id);
  const checkedOutcome = checking ? check.outcome : null;
  const latest = checkedOutcome && checkedOutcome.kind === "ok" ? checkedOutcome.data : null;
  const listed = list.current;
  return (
    <fieldset className="lp2-fieldset lp2-stack" disabled={disabled}>
      <legend>使うメニュー</legend>
      {conflict && <p role="alert" className="lp2-notice lp2-warn">選んだメニューが読み込んだ後に変更されたため、保存していません。「選んだメニューの最新を確かめる」で比べてから保存し直してください。</p>}
      {error && <p id={`${id}-error`} tabIndex={-1} className="lp2-error" role="alert">{error}</p>}
      {listed === null ? <p role="status" className="lp2-muted">メニューを読み込んでいます…</p>
        : listed.kind !== "ok" ? (
          <div role="alert" className="lp2-notice lp2-warn">
            <p>{listed.kind === "unauthenticated" ? "ログインすると、メニューを読み込みます。" : listed.kind === "rejected" ? listed.message : "メニューを読み込めませんでした。"}</p>
            <div><button type="button" className="lp2-button" onClick={list.reload}>もう一度読み込む</button></div>
          </div>
        ) : <MenuOptions key={list.dataKey ?? "menus"} id={id} first={listed.data} selected={selected} onSelect={onSelect} invalid={!!error} onReload={list.reload} />}
      {selected && (
        <div className="lp2-panel lp2-panel-quiet" data-testid="selected-menu">
          <p><strong>選んだメニュー: {selected.name}</strong></p>
          <p className="lp2-hint">保存すると、読み込んだ時点のこの種目を記録に写します。あとでメニューを訂正・引退しても、この記録の種目は変わりません。</p>
          <ItemsList items={selected.items} testId="selected-menu-items" />
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-quiet" onClick={recheck} disabled={checking && checkedOutcome === null}>選んだメニューの最新を確かめる</button>
            <button type="button" className="lp2-button lp2-quiet" onClick={() => onCopy(selected)}>この種目を写して編集する</button>
          </div>
          <p className="lp2-hint">種目を写して編集すると、メニューとの関連付けを持たない、この記録だけの種目として保存します。</p>
          {checking && checkedOutcome === null && <p role="status" className="lp2-muted">確かめています…</p>}
          {checkedOutcome && checkedOutcome.kind !== "ok" && (
            <p role="alert" className="lp2-notice lp2-warn">{checkedOutcome.kind === "not_found" ? "このメニューは見つかりません。別のメニューを選ぶか、種目を入力してください。"
              : checkedOutcome.kind === "unauthenticated" ? "ログインすると確かめられます。" : "メニューを確かめられませんでした。もう一度お試しください。"}</p>
          )}
          {latest && latest.status !== "active" && (
            <div role="alert" className="lp2-notice lp2-warn">
              <p>このメニューは引退済みのため、新しい予定・実績には使えません。別のメニューを選ぶか、種目を入力してください。</p>
              <div><button type="button" className="lp2-button" onClick={() => onSelect(null)}>選択を外す</button></div>
            </div>
          )}
          {latest && latest.status === "active" && latest.revision > selected.revision && (
            <div role="status" className="lp2-notice lp2-stack-tight">
              <p>このメニューは読み込んだ後に変更されています。最新の内容と比べてください。</p>
              <DiffTable caption="読み込んだ時点と最新のメニュー" rows={[
                { label: "メニュー名", before: selected.name, after: latest.name, changed: selected.name !== latest.name },
                { label: "メモ", before: selected.note ?? "（なし）", after: latest.note ?? "（なし）", changed: selected.note !== latest.note },
                ...itemRows(selected.items, latest.items),
              ]} />
              <div><button type="button" className="lp2-button lp2-primary" onClick={() => onSelect(latest)}>最新の内容を使う</button></div>
            </div>
          )}
          {latest && latest.status === "active" && latest.revision === selected.revision && <p role="status" className="lp2-hint">選んだ内容は最新です。</p>}
        </div>
      )}
    </fieldset>
  );
}

function MenuOptions({ id, first, selected, onSelect, invalid, onReload }: {
  id: string; first: ExerciseList<ExerciseMenu>; selected: ExerciseMenu | null; onSelect(menu: ExerciseMenu): void; invalid: boolean; onReload(): void;
}) {
  const pages = usePages(first, menusUrl("active"));
  if (!pages.items.length) return <p className="lp2-empty">使えるメニューはありません。「種目を入力する」に切り替えるか、先にメニューを作ってください。</p>;
  return (
    <div className="lp2-stack lp2-stack-tight">
      <ul className="lp2-exercise-options" data-testid="menu-options">
        {pages.items.map(menu => {
          const checked = selected?.id === menu.id;
          return (
            <li key={menu.id}>
              <label htmlFor={`${id}-${menu.id}`} className="lp2-exercise-option">
                <input id={`${id}-${menu.id}`} type="radio" name={id} checked={checked} onChange={() => onSelect(menu)} aria-describedby={invalid ? `${id}-error` : undefined} />
                <span className="lp2-exercise-option-text">
                  <strong>{menu.name}</strong>
                  <span className="lp2-hint">種目{menu.items.length}件: {menu.items.slice(0, 3).map(item => item.name).join("、")}{menu.items.length > 3 ? " ほか" : ""}</span>
                </span>
              </label>
              {checked && selected && menu.revision > selected.revision && (
                <div className="lp2-notice">
                  <p>一覧を読み込み直したところ、このメニューは選んだ後に変更されています。</p>
                  <DiffTable caption="選んだ時点と一覧の最新のメニュー" rows={[
                    { label: "メニュー名", before: selected.name, after: menu.name, changed: selected.name !== menu.name },
                    { label: "メモ", before: selected.note ?? "（なし）", after: menu.note ?? "（なし）", changed: selected.note !== menu.note },
                    ...itemRows(selected.items, menu.items),
                  ]} />
                  <div><button type="button" className="lp2-button" onClick={() => onSelect(menu)}>一覧の最新の内容を使う</button></div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <PageMore pages={pages} total={first.total} noun="件" id={`${id}-pages`} onReload={onReload} />
    </div>
  );
}
