"use client";

import { useState, type ReactNode } from "react";
import { DomainPicker, Field } from "../fields";
import { todayIn } from "../model";
import { DepthDetails, useDepthFolded } from "../settings/SettingsContext";
import { ActivityPicker, ItemPicker, OutfitPicker, ProofPicker, TaskPicker, TransactionPicker } from "./pickers";
import { ItemFacts } from "./parts";
import {
  attributeLabels, careKindLabels, careKinds, clothingAttributes, eligibility, itemKindHints, itemKindLabels, itemKinds, maximumImages, possessionLabels, possessions, proofOf, seasonLabels, seasons,
  selectedGarments, type CareDraft, type CareErrors, type ItemDraft, type ItemErrors, type OutfitDraft, type OwnedItemDto, type PickedItem, type WearDraft, type WearErrors,
} from "./model";

const commonZones = ["Asia/Tokyo", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Australia/Sydney"];
const described = (id: string, hint: boolean, error?: string) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
type Setter<D> = <K extends keyof D>(field: K, value: D[K]) => void;

function ZoneField({ id, value, onChange, error, hint, disabled }: { id: string; value: string; onChange(next: string): void; error?: string; hint: string; disabled: boolean }) {
  return (
    <Field id={id} label="タイムゾーン" hint={hint} error={error}>
      <input id={id} type="text" list={`${id}-zones`} required autoComplete="off" spellCheck={false} disabled={disabled} value={value} onChange={event => onChange(event.target.value.trim())}
        aria-describedby={described(id, true, error)} aria-invalid={!!error} />
      <datalist id={`${id}-zones`}>{commonZones.map(zone => <option key={zone} value={zone} />)}</datalist>
    </Field>
  );
}
function NoteField({ id, value, onChange, error, disabled }: { id: string; value: string; onChange(next: string): void; error?: string; disabled: boolean }) {
  return (
    <Field id={id} label="メモ（任意）" error={error}>
      <textarea id={id} value={value} disabled={disabled} onChange={event => onChange(event.target.value)} aria-describedby={described(id, false, error)} aria-invalid={!!error} />
    </Field>
  );
}
/** A disclosure that opens itself when something inside needs attention, and otherwise follows the person. */
function Optional({ summary, initiallyOpen, attention, children, testId }: { summary: string; initiallyOpen: boolean; attention: boolean; children: ReactNode; testId?: string }) {
  const [open, setOpen] = useState(initiallyOpen || attention);
  const [seen, setSeen] = useState(attention);
  if (attention !== seen) { setSeen(attention); if (attention) setOpen(true); }
  return (
    <details className="lp2-disclosure" open={open} onToggle={event => setOpen(event.currentTarget.open)} data-testid={testId}>
      <summary>{summary}</summary>
      <div className="lp2-stack">{children}</div>
    </details>
  );
}

/**
 * Item fields. Only the name is required: an item already owned is registered by its name, with no
 * date, purchase, price or photo. An unknown date stays empty; nothing is filled with today.
 */
export function ItemFields({ id, draft, set, errors, locked, stored, tz, now, initiallyOpen }: {
  id: string; draft: ItemDraft; set: Setter<ItemDraft>; errors: ItemErrors; locked: boolean; stored: OwnedItemDto | null; tz: string; now: Date; initiallyOpen: boolean;
}) {
  const clothing = draft.item_kind === "clothing";
  const storedClothing = stored?.clothing && (clothingAttributes.some(key => stored.clothing![key] !== null) || stored.clothing.seasons.length > 0);
  const attention = !!(errors.disposed_on || errors.acquired_on || errors.location || errors.clothing || errors.images || errors.note || errors.proof);
  const storedProof = stored ? proofOf(stored) : null;
  // 差分だけ (#218): the kind joins the other fields behind the disclosure; at 詳しく it keeps its place.
  const folded = useDepthFolded("wardrobe");
  const kindField = (
    <fieldset className="lp2-fieldset" disabled={locked}>
      <legend>種類</legend>
      <div className="lp2-segmented">
        {itemKinds.map(kind => (
          <label key={kind} htmlFor={`${id}-kind-${kind}`}>
            <input id={`${id}-kind-${kind}`} type="radio" name={`${id}-kind`} checked={draft.item_kind === kind} onChange={() => set("item_kind", kind)} />
            <span>{itemKindLabels[kind]}</span>
          </label>
        ))}
      </div>
      <p className="lp2-hint">{itemKindHints[draft.item_kind]}</p>
    </fieldset>
  );
  return (
    <div className="lp2-stack">
      <Field id={`${id}-name`} label="名前" error={errors.name} hint={stored ? undefined : "名前だけで登録できます。日付・購入・写真は分かる時だけで構いません。"}>
        <input id={`${id}-name`} type="text" required autoComplete="off" value={draft.name} disabled={locked} onChange={event => set("name", event.target.value)}
          aria-describedby={described(`${id}-name`, !stored, errors.name)} aria-invalid={!!errors.name} />
      </Field>
      {!folded && kindField}
      {stored?.item_kind === "clothing" && !clothing && (
        <div className="lp2-notice lp2-warn" data-testid={`${id}-clear-warning`}>
          <p>衣服以外に変えると、着用や組合せには選べなくなります。使用中の組合せに入っている場合は、先にその組合せから外すか組合せを取消してください。過去の着用・手入れの記録はそのまま残ります。</p>
          {storedClothing && (
            <>
              <p>記録した衣服の属性（分類・色・サイズ・素材・用途・季節）はすべて消えます。</p>
              <label htmlFor={`${id}-clear`} className="lp2-wardrobe-check">
                <input id={`${id}-clear`} type="checkbox" checked={draft.clearClothing} disabled={locked} onChange={event => set("clearClothing", event.target.checked)} aria-describedby={errors.clear ? `${id}-clear-error` : undefined} />
                <span>衣服の属性を消すことを確認しました</span>
              </label>
              {errors.clear && <p id={`${id}-clear-error`} role="alert" className="lp2-error">{errors.clear}</p>}
            </>
          )}
        </div>
      )}
      <Optional summary={stored ? "状態・日付・属性・取得元" : "詳しく入力する（任意）"} initiallyOpen={initiallyOpen} attention={attention} testId={`${id}-details`}>
        {folded && kindField}
        <fieldset className="lp2-fieldset" disabled={locked}>
          <legend>物の状態</legend>
          <div className="lp2-segmented">
            {possessions.map(possession => (
              <label key={possession} htmlFor={`${id}-possession-${possession}`}>
                <input id={`${id}-possession-${possession}`} type="radio" name={`${id}-possession`} checked={draft.possession === possession} onChange={() => set("possession", possession)} />
                <span>{possessionLabels[possession]}</span>
              </label>
            ))}
          </div>
          <p className="lp2-hint">手放した物は「処分済み」にします。記録の取消（入力間違いの取消）とは別です。</p>
        </fieldset>
        <div className="lp2-row">
          <Field id={`${id}-acquired`} label="取得日（任意）" hint="分からなければ空欄のままにします。" error={errors.acquired_on}>
            <input id={`${id}-acquired`} type="date" value={draft.acquired_on} disabled={locked} onChange={event => set("acquired_on", event.target.value)}
              aria-describedby={described(`${id}-acquired`, true, errors.acquired_on)} aria-invalid={!!errors.acquired_on} />
          </Field>
          {draft.possession === "disposed" && (
            <Field id={`${id}-disposed`} label="処分日（任意）" hint="分からなければ空欄のままにします。" error={errors.disposed_on}>
              <input id={`${id}-disposed`} type="date" value={draft.disposed_on} disabled={locked} onChange={event => set("disposed_on", event.target.value)}
                aria-describedby={described(`${id}-disposed`, true, errors.disposed_on)} aria-invalid={!!errors.disposed_on} />
            </Field>
          )}
          <Field id={`${id}-location`} label="置き場所（任意）" error={errors.location}>
            <input id={`${id}-location`} type="text" maxLength={200} autoComplete="off" value={draft.location} disabled={locked} onChange={event => set("location", event.target.value)}
              aria-describedby={described(`${id}-location`, false, errors.location)} aria-invalid={!!errors.location} />
          </Field>
        </div>
        {draft.possession !== "disposed" && draft.disposed_on && <p className="lp2-hint">処分済みではないため、入力した処分日は保存しません。</p>}
        {clothing && (
          <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-clothing`}>
            <legend>衣服の属性（任意）</legend>
            <div className="lp2-row">
              {clothingAttributes.map(key => (
                <Field key={key} id={`${id}-${key}`} label={attributeLabels[key]}>
                  <input id={`${id}-${key}`} type="text" maxLength={200} autoComplete="off" value={draft[key]} onChange={event => set(key, event.target.value)} />
                </Field>
              ))}
            </div>
            <div className="lp2-chips" role="group" aria-label="季節">
              {seasons.map(season => (
                <label key={season} className="lp2-chip" htmlFor={`${id}-season-${season}`}>
                  <input id={`${id}-season-${season}`} type="checkbox" checked={draft.seasons.includes(season)}
                    onChange={event => set("seasons", seasons.filter(item => item === season ? event.target.checked : draft.seasons.includes(item)))} />
                  <span>{seasonLabels[season]}</span>
                </label>
              ))}
            </div>
            {errors.clothing && <p role="alert" className="lp2-error">{errors.clothing}</p>}
          </fieldset>
        )}
        <Field id={`${id}-images`} label={`画像のURL（任意・1行に1件、${maximumImages}件まで）`} hint="URLを参照として残すだけで、画像の取得やアップロードはしません。" error={errors.images}>
          <textarea id={`${id}-images`} value={draft.images} disabled={locked} spellCheck={false} onChange={event => set("images", event.target.value)}
            aria-describedby={described(`${id}-images`, true, errors.images)} aria-invalid={!!errors.images} />
        </Field>
        <DomainPicker id={`${id}-domains`} value={draft.domains} onChange={next => set("domains", next)} disabled={locked} />
        {clothing && <p className="lp2-hint">衣服には「衣服」の領域が自動で付きます。購入の領域は引き継ぎません。</p>}
        <NoteField id={`${id}-note`} value={draft.note} onChange={next => set("note", next)} error={errors.note} disabled={locked} />
        <ProofPicker id={`${id}-proof`} selected={draft.proof} stored={storedProof} onChange={next => set("proof", next)} locked={locked} tz={tz} today={todayIn(tz, now)} itemId={stored?.id} />
        {errors.proof && <p role="alert" className="lp2-error">{errors.proof}</p>}
      </Optional>
    </div>
  );
}
export function OutfitFields({ id, draft, set, errors, locked }: { id: string; draft: OutfitDraft; set: Setter<OutfitDraft>; errors: Partial<Record<"name" | "note", string>>; locked: boolean }) {
  return (
    <div className="lp2-stack">
      <Field id={`${id}-name`} label="組合せの名前" error={errors.name}>
        <input id={`${id}-name`} type="text" required autoComplete="off" value={draft.name} disabled={locked} onChange={event => set("name", event.target.value)}
          aria-describedby={described(`${id}-name`, false, errors.name)} aria-invalid={!!errors.name} />
      </Field>
      <NoteField id={`${id}-note`} value={draft.note} onChange={next => set("note", next)} error={errors.note} disabled={locked} />
    </div>
  );
}

/** Garments of a selection with their current state; the ones only recordable as a past record are marked. */
export function GarmentList({ items, testId }: { items: readonly PickedItem[]; testId?: string }) {
  if (!items.length) return <p className="lp2-empty">服がありません。</p>;
  return (
    <ul className="lp2-list" data-testid={testId}>
      {items.map(item => {
        const check = eligibility(item, "wear");
        return <li key={item.id} data-testid="garment"><span className="lp2-wardrobe-row"><strong>{item.name}</strong> <ItemFacts item={item} />{check.reason && <span className={check.selectable ? "lp2-hint" : "lp2-error"}>{check.reason}</span>}</span></li>;
      })}
    </ul>
  );
}
function HistoricalConsent({ id, checked, onChange, error, locked, noun }: { id: string; checked: boolean; onChange(next: boolean): void; error?: string; locked: boolean; noun: string }) {
  return (
    <div className="lp2-notice lp2-warn" data-testid={`${id}-historical`}>
      <p>貸出中・処分済みの{noun}が含まれています。今は使えない物でも、過去の実績としてなら記録できます。</p>
      <label htmlFor={id} className="lp2-wardrobe-check">
        <input id={id} type="checkbox" checked={checked} disabled={locked} onChange={event => onChange(event.target.checked)} aria-describedby={error ? `${id}-error` : undefined} />
        <span>過去の実績として記録することを確認しました</span>
      </label>
      {error && <p id={`${id}-error`} role="alert" className="lp2-error">{error}</p>}
    </div>
  );
}

/**
 * Wear fields. The date is the person's own: the form may start on today's date, which is shown and
 * saved only as typed. A correction keeps the stored garments unless the person explicitly chooses
 * to select them again; keeping never rewrites the names and versions recorded at the time.
 */
export function WearFields({ id, draft, set, errors, locked, tz, correcting, keepSummary, startFrom }: {
  id: string; draft: WearDraft; set: Setter<WearDraft>; errors: WearErrors; locked: boolean; tz: string; correcting: boolean;
  keepSummary?: ReactNode; startFrom?: readonly PickedItem[];
}) {
  const choosing = !correcting || draft.action === "replace";
  const garments = selectedGarments(draft);
  const historical = choosing && garments.some(item => eligibility(item, "wear").historical);
  return (
    <div className="lp2-stack">
      <div className="lp2-row">
        <Field id={`${id}-date`} label="着用日" hint={correcting ? undefined : "今日の日付から始めています。違う日なら変えてください。"} error={errors.worn_on}>
          <input id={`${id}-date`} type="date" required value={draft.worn_on} disabled={locked} onChange={event => set("worn_on", event.target.value)}
            aria-describedby={described(`${id}-date`, !correcting, errors.worn_on)} aria-invalid={!!errors.worn_on} />
        </Field>
        <ZoneField id={`${id}-zone`} value={draft.timezone} onChange={next => set("timezone", next)} disabled={locked} error={errors.timezone} hint="着用日をこの地域の日付として記録します。" />
      </div>
      {correcting && (
        <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" disabled={locked} data-testid={`${id}-action`}>
          <legend>着用した服</legend>
          <label htmlFor={`${id}-keep`} className="lp2-wardrobe-check">
            <input id={`${id}-keep`} type="radio" name={`${id}-action`} checked={draft.action === "keep"} onChange={() => set("action", "keep")} />
            <span>変えない（記録した当時の名前と版のまま残す）</span>
          </label>
          <label htmlFor={`${id}-replace`} className="lp2-wardrobe-check">
            <input id={`${id}-replace`} type="radio" name={`${id}-action`} checked={draft.action === "replace"} onChange={() => set("action", "replace")} />
            <span>選び直す（今の服の名前と版で記録し直す）</span>
          </label>
          {draft.action === "keep" && keepSummary}
        </fieldset>
      )}
      {choosing && (
        <div className="lp2-stack">
          <fieldset className="lp2-fieldset" disabled={locked}>
            <legend>選び方</legend>
            <div className="lp2-segmented">
              <label htmlFor={`${id}-mode-items`}><input id={`${id}-mode-items`} type="radio" name={`${id}-mode`} checked={draft.mode === "items"} onChange={() => set("mode", "items")} /><span>服を直接選ぶ</span></label>
              <label htmlFor={`${id}-mode-outfit`}><input id={`${id}-mode-outfit`} type="radio" name={`${id}-mode`} checked={draft.mode === "outfit"} onChange={() => set("mode", "outfit")} /><span>組合せから選ぶ</span></label>
            </div>
          </fieldset>
          {draft.mode === "items" ? (
            <>
              {correcting && startFrom && startFrom.length > 0 && draft.items.length === 0 && (
                <div><button type="button" className="lp2-button" disabled={locked} onClick={() => set("items", [...startFrom])}>今の記録の服（今も選べるもの{startFrom.length}点）から始める</button></div>
              )}
              <ItemPicker id={`${id}-items`} purpose="wear" multiple selected={draft.items} onChange={next => set("items", next)} locked={locked} label="着用した服" />
            </>
          ) : (
            <>
              <OutfitPicker id={`${id}-outfit`} selected={draft.outfit} onChange={next => set("outfit", next)} locked={locked} />
              {draft.outfit && (
                <div className="lp2-stack lp2-stack-tight">
                  <p>この組合せの服すべて（{draft.outfit.members.length}点）を着用として記録します。保存の前に、組合せの今の服をもう一度読み込みます。組合せそのものは着用や時間を記録しません。</p>
                  <GarmentList items={draft.outfit.members} testId={`${id}-outfit-members`} />
                </div>
              )}
            </>
          )}
          {errors.selection && <p role="alert" className="lp2-error">{errors.selection}</p>}
          {historical && <HistoricalConsent id={`${id}-historical`} checked={draft.include_unavailable} onChange={next => set("include_unavailable", next)} error={errors.include_unavailable} locked={locked} noun="服" />}
        </div>
      )}
      {/* 差分だけ (#218): the note and the linked Activity behind 「詳しく入力」. */}
      <DepthDetails area="wardrobe" filled={!!draft.note.trim() || draft.activity !== null}>
        <NoteField id={`${id}-note`} value={draft.note} onChange={next => set("note", next)} error={errors.note} disabled={locked} />
        <ActivityPicker id={`${id}-activity`} selected={draft.activity} onChange={next => set("activity", next)} locked={locked} tz={tz} around={draft.worn_on} />
      </DepthDetails>
    </div>
  );
}

/**
 * Care fields: one item of any kind, chosen by care eligibility (not by wear availability). The date
 * may be unknown. Evidence links only point at existing records: no Task is completed, no Activity
 * or time is created and no payment is recorded.
 */
export function CareFields({ id, draft, set, errors, locked, tz, now, priorItem }: {
  id: string; draft: CareDraft; set: Setter<CareDraft>; errors: CareErrors; locked: boolean; tz: string; now: Date; priorItem: PickedItem | null;
}) {
  const newChoice = draft.item !== null && draft.item.id !== priorItem?.id;
  const historical = newChoice && eligibility(draft.item!, "care").historical;
  const around = draft.date_unknown ? todayIn(tz, now) : draft.performed_on;
  return (
    <div className="lp2-stack">
      <ItemPicker id={`${id}-item`} purpose="care" multiple={false} selected={draft.item ? [draft.item] : []} onChange={next => set("item", next[0] ?? null)} locked={locked} label="手入れした物"
        kept={priorItem ? [priorItem.id] : []} />
      {errors.item && <p role="alert" className="lp2-error">{errors.item}</p>}
      {historical && <HistoricalConsent id={`${id}-historical`} checked={draft.include_unavailable} onChange={next => set("include_unavailable", next)} error={errors.include_unavailable} locked={locked} noun="物" />}
      <fieldset className="lp2-fieldset" disabled={locked}>
        <legend>手入れの種類</legend>
        <div className="lp2-segmented">
          {careKinds.map(kind => (
            <label key={kind} htmlFor={`${id}-kind-${kind}`}>
              <input id={`${id}-kind-${kind}`} type="radio" name={`${id}-kind`} checked={draft.kind === kind} onChange={() => set("kind", kind)} />
              <span>{careKindLabels[kind]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="lp2-row">
        <div className="lp2-stack lp2-stack-tight">
          <Field id={`${id}-date`} label="実施日" error={errors.performed_on}>
            <input id={`${id}-date`} type="date" value={draft.date_unknown ? "" : draft.performed_on} disabled={locked || draft.date_unknown} onChange={event => set("performed_on", event.target.value)}
              aria-describedby={described(`${id}-date`, false, errors.performed_on)} aria-invalid={!!errors.performed_on} />
          </Field>
          <label htmlFor={`${id}-undated`} className="lp2-wardrobe-check">
            <input id={`${id}-undated`} type="checkbox" checked={draft.date_unknown} disabled={locked} onChange={event => set("date_unknown", event.target.checked)} />
            <span>日付が分からない</span>
          </label>
        </div>
        <ZoneField id={`${id}-zone`} value={draft.timezone} onChange={next => set("timezone", next)} disabled={locked} error={errors.timezone} hint="実施日をこの地域の日付として記録します。" />
      </div>
      {/* 差分だけ (#218): the note and the evidence links behind 「詳しく入力」. */}
      <DepthDetails area="wardrobe" filled={!!draft.note.trim() || draft.task !== null || draft.activity !== null || draft.transaction !== null}>
        <NoteField id={`${id}-note`} value={draft.note} onChange={next => set("note", next)} error={errors.note} disabled={locked} />
        <TaskPicker id={`${id}-task`} selected={draft.task} onChange={next => set("task", next)} locked={locked} />
        <ActivityPicker id={`${id}-activity`} selected={draft.activity} onChange={next => set("activity", next)} locked={locked} tz={tz} around={around} />
        <TransactionPicker id={`${id}-transaction`} selected={draft.transaction} onChange={next => set("transaction", next)} locked={locked} tz={tz} around={around} />
      </DepthDetails>
    </div>
  );
}
