"use client";

import { useState, type KeyboardEvent, type ReactNode } from "react";
import type { TimelineView } from "../api";
import { DomainPicker, Field } from "../fields";
import { DepthDetails } from "../settings/SettingsContext";
import { addDays, dayCount, formatDate, isLocalDate } from "../model";
import { DateField } from "../planning/forms";
import { weekdayName, weekdayOrder, type RoutineDraft, type RoutineErrors } from "../planning/planning";
import { productKindLabel } from "../resources/resourceApi";
import { itemTimeLabel } from "../Timeline";
import { usePaged } from "../wardrobe/hooks";
import { timelineUrl } from "../wardrobe/model";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import {
  maximumLinks, productChoiceFromDto, productKinds, productListUrl, productProblem, withChoreName, withScheduling,
  type ActivityChoice, type ChoreDraft, type ChoreErrors, type ConsumableKind, type ProductChoice, type ProductPage, type SchedulingMode,
} from "./model";
import "./household.css";

const enter = (apply: () => void) => (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") { event.preventDefault(); apply(); } };
const described = (id: string, hint: boolean, error?: string) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
const commonZones = ["Asia/Tokyo", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Australia/Sydney"];
/** The copy every consumable reference carries: a reference asserts no use, amount or remaining stock. */
export const consumableNote = "関連する消耗品（残量は変更しません）";

/** Facts of one referenced Product: kind and record status, never a quantity. */
export function ProductFacts({ product }: { product: ProductChoice }) {
  return (
    <span className="lp2-household-facts">
      <span className="lp2-badge">{productKindLabel(product.kind)}</span>
      {product.status !== "active" && <span className="lp2-badge lp2-badge-off">使用終了・取消済み</span>}
    </span>
  );
}

/**
 * Consumables found by name, every page on request. The chosen Products are held by the caller, so
 * a choice on a page no longer shown, or one that was later cancelled, stays chosen and visible with
 * its state until the person removes it. Candidates are active non-durable Products of one kind.
 */
export function ProductPicker({ id, selected, onChange, locked, retained, legend, hint, error }: {
  id: string; selected: readonly ProductChoice[]; onChange(next: ProductChoice[]): void; locked?: boolean; retained: ReadonlySet<string>; legend: string; hint: string; error?: string;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<{ q: string; kind: ConsumableKind }>({ q: "", kind: "material" });
  const [query, setQuery] = useState(typed);
  const list = usePaged(open ? productListUrl(query.q, query.kind) : null, (page: ProductPage) => ({ items: page.items, total: page.total, cursor: page.has_more ? page.next_cursor : null }), item => item.id);
  const apply = () => setQuery({ q: typed.q.trim().slice(0, 100), kind: typed.kind });
  const chosen = (productId: string) => selected.some(product => product.id === productId);
  const full = selected.length >= maximumLinks;
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`} aria-describedby={error ? `${id}-error` : undefined}>
      <legend>{legend}</legend>
      <p className="lp2-hint">{hint}</p>
      <div className="lp2-household-chosen" aria-live="polite" data-testid={`${id}-chosen`}>
        {selected.length ? (
          <>
            <p className="lp2-hint">{selected.length}件を選んでいます（最大{maximumLinks}件）。</p>
            <ul className="lp2-list">
              {selected.map(product => {
                const problem = productProblem(product, retained);
                return (
                  <li key={product.id} data-testid="chosen-product">
                    <span className="lp2-household-row">
                      <strong>{product.name}</strong> <ProductFacts product={product} />
                      {problem ? <span className="lp2-error">{problem}</span> : product.status !== "active" && <span className="lp2-hint">今の関連として残せます</span>}
                      <button type="button" className="lp2-button lp2-quiet lp2-household-small" onClick={() => onChange(selected.filter(entry => entry.id !== product.id))} aria-label={`${product.name}を選択から外す`}>外す</button>
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        ) : <p className="lp2-muted">まだ選んでいません。</p>}
      </div>
      {error && <p id={`${id}-error`} className="lp2-error" role="alert">{error}</p>}
      {!open ? <div><button type="button" className="lp2-button" onClick={() => setOpen(true)}>品目から選ぶ</button></div> : (
        <>
          <div className="lp2-row">
            <Field id={`${id}-q`} label="品目を名前で探す">
              <input id={`${id}-q`} type="search" maxLength={100} autoComplete="off" value={typed.q} onChange={event => setTyped({ ...typed, q: event.target.value })} onKeyDown={enter(apply)} />
            </Field>
            <Field id={`${id}-kind`} label="品目の種類">
              <select id={`${id}-kind`} value={typed.kind} onChange={event => setTyped({ ...typed, kind: event.target.value as ConsumableKind })}>
                {productKinds.map(kind => <option key={kind} value={kind}>{productKindLabel(kind)}</option>)}
              </select>
            </Field>
          </div>
          <div><button type="button" className="lp2-button" onClick={apply}>この条件で探す</button></div>
          <p className="lp2-hint">使用中の「{productKindLabel(query.kind)}」{query.q ? `のうち「${query.q}」を名前に含むもの` : ""}を表示しています。耐久品は選べません。</p>
          <PagedState list={list} noun="品目" />
          {list.items.length > 0 && (
            <ul className="lp2-household-pick" data-testid={`${id}-options`}>
              {list.items.map(item => {
                const choice = productChoiceFromDto(item), on = chosen(item.id), inputId = `${id}-pick-${item.id}`;
                return (
                  <li key={item.id}>
                    <label htmlFor={inputId} className="lp2-household-option">
                      <input id={inputId} type="checkbox" checked={on} disabled={!on && full}
                        onChange={event => onChange(event.target.checked ? [...selected.filter(entry => entry.id !== item.id), choice] : selected.filter(entry => entry.id !== item.id))} />
                      <span className="lp2-household-row"><span>{item.name}</span> <span className="lp2-hint">単位: {item.unit}</span>{item.lifecycle.canonical ? <span className="lp2-hint">統合元・在庫は別に管理（統合先: {item.lifecycle.canonical.name}）</span> : item.lifecycle.retired ? <span className="lp2-hint">使用終了・残りの在庫は使用できます</span> : null}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">条件に合う品目はありません。品目は購入の記録から登録されます。</p>}
          {full && <p className="lp2-hint">選べるのは{maximumLinks}件までです。</p>}
          <PagedFooter list={list} noun="品目" unit="件" testId={`${id}-count`} />
          <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
        </>
      )}
    </fieldset>
  );
}

/** A period of at most 366 days, applied explicitly. */
function PeriodFields({ id, from, to, onApply }: { id: string; from: string; to: string; onApply(from: string, to: string): void }) {
  const [draft, setDraft] = useState({ from, to });
  const [error, setError] = useState("");
  const apply = () => {
    if (!isLocalDate(draft.from) || !isLocalDate(draft.to)) { setError("開始日と終了日を入力してください。"); return; }
    if (draft.from > draft.to) { setError("終了日は開始日以降にしてください。"); return; }
    if (dayCount(draft.from, draft.to) > 366) { setError("期間は366日以内にしてください。"); return; }
    setError(""); onApply(draft.from, draft.to);
  };
  return (
    <div className="lp2-stack lp2-stack-tight">
      <div className="lp2-row">
        <Field id={`${id}-from`} label="活動を探す期間（開始日）"><input id={`${id}-from`} type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></Field>
        <Field id={`${id}-to`} label="活動を探す期間（終了日）"><input id={`${id}-to`} type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></Field>
      </div>
      {error && <p role="alert" className="lp2-error">{error}</p>}
      <div><button type="button" className="lp2-button" onClick={apply}>この期間で探す</button></div>
    </div>
  );
}

/**
 * One existing generic Activity, found on the timeline of a period and chosen by its name. Every
 * page is read on request; the name filter narrows only the candidates already read and says so.
 * Nothing is created, and its title, time and other Domains stay as they are.
 */
export function ActivityPicker({ id, selected, onChange, locked, tz, around, error, hint = "記録済みの汎用の活動を、この実施の時間として結び付けます。活動の題名・時間・ほかの領域は変えません（家事の領域がなければ加えます）。時間は活動の記録として一度だけ数えます。" }: {
  id: string; selected: ActivityChoice | null; onChange(next: ActivityChoice | null): void; locked?: boolean; tz: string; around: string; error?: string;
  /** What attaching does in the calling Domain (which Domain is added when missing). */
  hint?: string;
}) {
  const [period, setPeriod] = useState<{ from: string; to: string } | null>(null);
  const [name, setName] = useState("");
  const list = usePaged(period ? timelineUrl(period.from, period.to, tz) : null, (view: TimelineView) => ({
    items: view.items.filter(item => item.type === "activity" && item.activity_kind === "generic" && item.status === "active"), total: null, cursor: view.has_more ? view.next_cursor : null,
  }), item => item.id);
  const start = isLocalDate(around) ? around : "";
  const needle = name.trim().toLowerCase();
  const shown = needle ? list.items.filter(item => (item.title ?? "").toLowerCase().includes(needle)) : list.items;
  return (
    <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-picker`} aria-describedby={error ? `${id}-error` : undefined}>
      <legend>結び付ける活動</legend>
      <p className="lp2-hint">{hint}</p>
      <p data-testid={`${id}-chosen`}>結び付ける活動: <strong>{selected ? selected.title : "未選択"}</strong>{selected && <span className="lp2-muted"> {selected.detail}</span>}</p>
      {selected && <div><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(null)}>活動の選択を外す</button></div>}
      {error && <p id={`${id}-error`} className="lp2-error" role="alert">{error}</p>}
      {period === null ? (
        <div><button type="button" className="lp2-button" onClick={() => setPeriod({ from: addDays(start, -6), to: start })} disabled={!start}>{start ? `${formatDate(start)}までの7日間の活動から選ぶ` : "先に実施日を入力してください"}</button></div>
      ) : (
        <>
          <PeriodFields id={`${id}-period`} from={period.from} to={period.to} onApply={(from, to) => setPeriod({ from, to })} />
          <Field id={`${id}-name`} label="読み込んだ活動を名前で絞り込む">
            <input id={`${id}-name`} type="search" maxLength={100} autoComplete="off" value={name} onChange={event => setName(event.target.value)} aria-describedby={`${id}-name-hint`} />
          </Field>
          <p id={`${id}-name-hint`} className="lp2-hint">{list.hasMore ? "続きを読み込むと、合う活動が増えることがあります。" : "読み込んだ活動の中から絞り込みます。"}</p>
          <PagedState list={list} noun="活動" />
          {shown.length > 0 && (
            <ul className="lp2-household-pick" data-testid={`${id}-options`}>
              {shown.map(item => {
                const inputId = `${id}-activity-${item.id}`, title = item.title ?? "（題名なし）", detail = `${formatDate(item.day)} ${itemTimeLabel(item, tz)}`;
                return (
                  <li key={item.id}>
                    <label htmlFor={inputId} className="lp2-household-option">
                      <input id={inputId} type="radio" name={`${id}-activity`} checked={selected?.id === item.id} onChange={() => onChange({ id: item.id, title, detail, revision: item.revision })} />
                      <span className="lp2-household-row"><span>{title}</span> <span className="lp2-hint">{detail}</span></span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {!list.loading && !list.failure && shown.length === 0 && <p className="lp2-empty">{needle ? "読み込んだ活動に、この名前を含むものはありません。" : list.hasMore ? "読み込んだ範囲に汎用の活動はありません。続きを読み込んでください。" : "この期間の有効な汎用の活動はありません。"}</p>}
          <PagedFooter list={list} noun="活動" unit="件" testId={`${id}-count`} />
          <div><button type="button" className="lp2-button lp2-quiet" onClick={list.reload} disabled={list.loading || list.busy}>候補を最新にする</button></div>
        </>
      )}
    </fieldset>
  );
}

/**
 * A full canonical rule (weekly or after completion) with its own explicit title, built by the
 * planning slice's buildRoutine. Controlled, so a recompare can keep exactly the edited fields.
 */
export function RuleFields({ id, draft, onChange, errors = {}, disabled }: { id: string; draft: RoutineDraft; onChange(next: RoutineDraft): void; errors?: RoutineErrors; disabled?: boolean }) {
  const set = (patch: Partial<RoutineDraft>) => onChange({ ...draft, ...patch });
  const toggleDay = (day: number, on: boolean) => set({ weekdays: on ? [...draft.weekdays.filter(item => item !== day), day] : draft.weekdays.filter(item => item !== day) });
  return (
    <div className="lp2-stack lp2-household-rule" data-testid={`${id}-rule`}>
      <Field id={`${id}-title`} label="繰返しの名前" hint="家事の名前から一度だけ入れています。あとで家事の名前を変えても、この名前やタスクの名前は変わりません。" error={errors.title}>
        <input id={`${id}-title`} type="text" required maxLength={500} autoComplete="off" value={draft.title} disabled={disabled}
          onChange={event => set({ title: event.target.value })} aria-invalid={!!errors.title} aria-describedby={described(`${id}-title`, true, errors.title)} />
      </Field>
      <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={disabled}>
        <legend>繰り返し方</legend>
        <div className="lp2-segmented">
          <label htmlFor={`${id}-weekly`}><input id={`${id}-weekly`} type="radio" name={`${id}-kind`} checked={draft.kind === "weekly"} onChange={() => set({ kind: "weekly" })} /><span>曜日で繰り返す</span></label>
          <label htmlFor={`${id}-after`}><input id={`${id}-after`} type="radio" name={`${id}-kind`} checked={draft.kind === "after_completion"} onChange={() => set({ kind: "after_completion" })} /><span>完了した日から数える</span></label>
        </div>
        {draft.kind === "weekly" ? (
          <fieldset className="lp2-plan-weekdays" aria-describedby={errors.weekdays ? `${id}-weekdays-error` : undefined}>
            <legend>曜日</legend>
            <div className="lp2-chips">
              {weekdayOrder.map(day => (
                <label key={day} className="lp2-chip" htmlFor={`${id}-day-${day}`}>
                  <input id={`${id}-day-${day}`} type="checkbox" checked={draft.weekdays.includes(day)} onChange={event => toggleDay(day, event.target.checked)} aria-invalid={!!errors.weekdays} />
                  <span>{weekdayName(day)}</span>
                </label>
              ))}
            </div>
            {errors.weekdays && <p id={`${id}-weekdays-error`} className="lp2-error" role="alert">{errors.weekdays}</p>}
          </fieldset>
        ) : (
          <Field id={`${id}-interval`} label="間隔（日）" hint="前回完了した日からこの日数の後を、次の候補にします。見送りは完了に数えません。" error={errors.interval}>
            <input id={`${id}-interval`} type="number" inputMode="numeric" min={1} max={3660} step={1} required value={draft.interval}
              onChange={event => set({ interval: event.target.value })} aria-invalid={!!errors.interval} aria-describedby={described(`${id}-interval`, true, errors.interval)} />
          </Field>
        )}
        <DateField id={`${id}-anchor`} label="開始日" value={draft.anchorOn} onChange={anchorOn => set({ anchorOn })} required error={errors.anchorOn}
          hint="この日以降の候補から、次の回を一件ずつ用意します。過去の分をまとめて作りません。" />
        <Field id={`${id}-zone`} label="タイムゾーン" hint="曜日と日付をこの地域の暦で数えます。" error={errors.timezone}>
          <input id={`${id}-zone`} type="text" list={`${id}-zones`} required autoComplete="off" spellCheck={false} value={draft.timezone}
            onChange={event => set({ timezone: event.target.value.trim() })} aria-invalid={!!errors.timezone} aria-describedby={described(`${id}-zone`, true, errors.timezone)} />
          <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
        </Field>
      </fieldset>
      <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={domains => set({ domains })} disabled={disabled} />
      <Field id={`${id}-note`} label="繰返しのメモ（任意）" error={errors.note}>
        <textarea id={`${id}-note`} value={draft.note} disabled={disabled} onChange={event => set({ note: event.target.value })} aria-invalid={!!errors.note} aria-describedby={errors.note ? `${id}-note-error` : undefined} />
      </Field>
    </div>
  );
}

/** One radio choice whose name is its label alone; the explanation is its description. */
export function OptionRow({ id, name, label, hint, checked, disabled, errorId, onChoose }: {
  id: string; name: string; label: string; hint: string; checked: boolean; disabled?: boolean; errorId?: string; onChoose(): void;
}) {
  return (
    <div className="lp2-household-check">
      <input id={id} type="radio" name={name} checked={checked} disabled={disabled} onChange={onChoose} aria-describedby={[`${id}-hint`, errorId].filter(Boolean).join(" ")} />
      <span><label htmlFor={id}>{label}</label><span id={`${id}-hint`} className="lp2-hint lp2-household-block">{hint}</span></span>
    </div>
  );
}

export interface SchedulingOption { mode: SchedulingMode; label: string; hint: string; disabled?: boolean }
/**
 * The chore's name, free location, note, default consumables and scheduling. A chore needs only a
 * name: no room, time, Product or rule is a prerequisite. scheduling names the choices allowed here.
 */
export function ChoreFields({ id, draft, onChange, errors, locked, retained, options, schedulingNote }: {
  id: string; draft: ChoreDraft; onChange(next: ChoreDraft): void; errors: ChoreErrors; locked: boolean; retained: ReadonlySet<string>; options: SchedulingOption[]; schedulingNote?: ReactNode;
}) {
  const set = (patch: Partial<ChoreDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="lp2-stack">
      <Field id={`${id}-name`} label="家事の名前" error={errors.name}>
        <input id={`${id}-name`} type="text" required maxLength={500} autoComplete="off" value={draft.name} disabled={locked}
          onChange={event => onChange(withChoreName(draft, event.target.value))}
          onBlur={() => { if (draft.scheduling === "replace" && !draft.routineTitled && draft.name.trim()) set({ routineTitled: true }); }}
          aria-invalid={!!errors.name} aria-describedby={errors.name ? `${id}-name-error` : undefined} />
      </Field>
      {/* 差分だけ (#218): place, note and consumables behind 「詳しく入力」. */}
      <DepthDetails area="chores" filled={!!draft.location.trim() || !!draft.note.trim() || draft.products.length > 0}>
        <div className="lp2-row">
          <Field id={`${id}-location`} label="場所（任意）" hint="「浴室」「台所」など自由に書けます。部屋の登録はいりません。" error={errors.location}>
            <input id={`${id}-location`} type="text" maxLength={100} autoComplete="off" value={draft.location} disabled={locked}
              onChange={event => set({ location: event.target.value })} aria-invalid={!!errors.location} aria-describedby={described(`${id}-location`, true, errors.location)} />
          </Field>
        </div>
        <Field id={`${id}-note`} label="メモ（任意）" error={errors.note}>
          <textarea id={`${id}-note`} value={draft.note} disabled={locked} onChange={event => set({ note: event.target.value })} aria-invalid={!!errors.note} aria-describedby={errors.note ? `${id}-note-error` : undefined} />
        </Field>
        <ProductPicker id={`${id}-products`} selected={draft.products} onChange={products => set({ products })} locked={locked} retained={retained} error={errors.products}
          legend={`${consumableNote}（任意）`} hint="この家事でふつう使う物を、既定として結び付けます。実際に使った量・残量・購入・支払いは記録しません。" />
      </DepthDetails>
      <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked}>
        <legend>繰返し</legend>
        <div className="lp2-household-options">
          {options.map(option => (
            <OptionRow key={option.mode} id={`${id}-scheduling-${option.mode}`} name={`${id}-scheduling`} label={option.label} hint={option.hint} checked={draft.scheduling === option.mode}
              disabled={option.disabled} onChoose={() => onChange(withScheduling(draft, option.mode))} />
          ))}
        </div>
        {schedulingNote}
      </fieldset>
      {draft.scheduling === "replace" && <RuleFields id={`${id}-routine`} draft={draft.routine} onChange={routine => set({ routine, routineTitled: draft.routineTitled || routine.title !== draft.routine.title })} errors={errors.routine} disabled={locked} />}
    </div>
  );
}
