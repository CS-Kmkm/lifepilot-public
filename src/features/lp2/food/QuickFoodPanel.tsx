"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { InventoryDetailDto } from "@/contracts/lp2-inventory";
import { postJson, type CommandResult, type RecordRef } from "../api";
import { CommandStatus, DiffTable } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { useCommand, useLoad } from "../hooks";
import { currentStockText, impactRows } from "../inventory/inventoryApi";
import { Button, Card, Field, Input, List, Notification, StatusBadge, type StatusTone } from "../primitives";
import { GuardedLink as Link } from "../Shell";
import { ReadFailure, mapLimit, useFocusOn, useFreshRead } from "../wardrobe/hooks";
import { foodLabels, foodProductBasis, isEatingOutStaple, quickActionLabel, quickCommandContent, quickEatingOut, quickEatingOutForm, quickFoodSourceLabels, quickFromPlan, quickFromRecent, quickFromTemplate, quickNeedsReview, quickRecent, quickRecentFrom, quickStockChecks, quickStockProducts, quickSummary, type FoodContent, type FoodEntry, type FoodPage, type FoodPreview, type QuickFoodDraft, type QuickFoodSource, type QuickStockCheck, type QuickStockState } from "./model";
import "./food.css";

// #223 B07: すばやく記録. Every quick record is the same food.record Command as the full form, after the same
// /api/lp2/food-preview; stock and nutrition are computed by the server only.

export interface QuickFoodSection { source: QuickFoodSource; state: "loading" | "failed" | "ready"; drafts: QuickFoodDraft[]; note?: string }
export interface QuickFoodShortcutListProps {
  today: string;
  sections: QuickFoodSection[];
  /**
   * While a quick record or the full form is busy: every start is aria-disabled (pressing it does nothing), the lists stay
   * readable. Not natively disabled: the start just pressed keeps focus (#231 B05/B06).
   */
  disabled?: boolean;
  /** Shown per source before the rest folds into 「ほかにN件」. */
  limit?: number;
  headingLevel?: 3 | 4;
  /** One click: records the draft as it is (the panel previews first and asks only when something needs review). */
  onPick(draft: QuickFoodDraft): void;
  /** 「変えて記録」「詳しく入力」: the full form, prefilled with the draft's content and its basis refs. */
  onCustomize(content: FoodContent, basis: RecordRef[]): void;
  /** Re-reads the sources after a failed read; omitted when the list cannot reload. */
  onReload?(): void;
}

const emptyTexts: Record<QuickFoodSource, string> = { plan: "今日の献立はありません。", template: "定番・レシピはまだありません。", recent: "最近14日間の摂取の記録はありません。", eating_out: "名前だけの定番はまだありません。" };

function DraftItem({ draft, disabled, onPick, onCustomize }: { draft: QuickFoodDraft; disabled: boolean; onPick(draft: QuickFoodDraft): void; onCustomize(content: FoodContent, basis: RecordRef[]): void }) {
  return <>
    <div className="lp2-food-quick-main">
      <Button variant="primary" size="sm" disabled={!!draft.blocked} aria-disabled={disabled} onClick={() => onPick(draft)}>{quickActionLabel(draft)}</Button>
      <p className="lp2-hint">{quickSummary(draft.content)}</p>
      {draft.blocked && <p className="lp2-hint">{draft.blocked}</p>}
    </div>
    <Button variant="quiet" size="sm" aria-disabled={disabled} aria-label={`「${draft.content.title}」を変えて記録`} onClick={() => onCustomize(draft.content, draft.basis)}>変えて記録</Button>
  </>;
}

function DraftList({ drafts, limit, ...item }: { drafts: QuickFoodDraft[]; limit: number; disabled: boolean; onPick(draft: QuickFoodDraft): void; onCustomize(content: FoodContent, basis: RecordRef[]): void }) {
  const shown = drafts.slice(0, limit), rest = drafts.slice(limit);
  const list = (drafts: QuickFoodDraft[]) => <List variant="plain" className="lp2-food-quick-list" itemClassName="lp2-food-quick-item" items={drafts} itemKey={draft => draft.key} renderItem={draft => <DraftItem draft={draft} {...item} />} />;
  return <>
    {list(shown)}
    {rest.length > 0 && <details className="lp2-food-quick-more"><summary>ほかに{rest.length}件</summary>{list(rest)}</details>}
  </>;
}

/** 外食・惣菜（名称のみ）: one name field and one click; no stock, no quantity, nutrition unknown. */
function EatingOutForm({ today, disabled, onPick, onCustomize }: { today: string; disabled: boolean; onPick(draft: QuickFoodDraft): void; onCustomize(content: FoodContent, basis: RecordRef[]): void }) {
  const [name, setName] = useState("");
  const submit = (event: FormEvent) => { event.preventDefault(); if (name.trim()) onPick(quickEatingOut(name, today)); };
  return <form className="lp2-food-quick-name lp2-stack lp2-stack-tight" onSubmit={submit}>
    <Field label="外食・惣菜の名前" hint="名前だけで摂取を記録します。在庫は動かさず、栄養は不明のまま残します（0にはしません）。">
      <Input required maxLength={500} autoComplete="off" value={name} onChange={event => setName(event.target.value)} />
    </Field>
    <div className="lp2-actions">
      <Button type="submit" variant="primary" aria-disabled={disabled}>名前だけで記録</Button>
      <Button variant="quiet" aria-disabled={disabled} onClick={() => onCustomize(quickEatingOutForm(name, today), [])}>詳しく入力</Button>
    </div>
  </form>;
}

/** The four quick-start sources as one compact block, without reads of its own (QuickFoodShortcuts loads them). */
export function QuickFoodShortcutList({ today, sections, disabled = false, limit = 5, headingLevel = 3, onPick, onCustomize, onReload }: QuickFoodShortcutListProps) {
  const Heading = `h${headingLevel}` as "h3";
  const item = { disabled, onPick, onCustomize };
  return <div className="lp2-stack lp2-stack-tight">
    {sections.some(section => section.state === "failed") && <Notification tone="warning" action={onReload ? { label: "候補を再読込", onAction: onReload } : undefined}>すばやく記録の候補の一部を読み込めませんでした。</Notification>}
    <div className="lp2-food-quick-sources">{sections.map(section => <section key={section.source} className="lp2-food-quick-source lp2-stack lp2-stack-tight" aria-label={quickFoodSourceLabels[section.source]} data-testid={`food-quick-${section.source}`}>
      <Heading>{quickFoodSourceLabels[section.source]}</Heading>
      {section.state === "loading" && <p role="status" className="lp2-hint">候補を読み込んでいます…</p>}
      {section.state === "failed" && <p className="lp2-hint">候補を読み込めませんでした。</p>}
      {section.state === "ready" && (section.drafts.length ? <DraftList drafts={section.drafts} limit={limit} {...item} /> : section.source !== "eating_out" && <p className="lp2-muted">{emptyTexts[section.source]}</p>)}
      {section.note && <p className="lp2-hint">{section.note}</p>}
      {section.source === "eating_out" && <EatingOutForm today={today} {...item} />}
    </section>)}</div>
  </div>;
}

export type QuickFoodShortcutsProps = Omit<QuickFoodShortcutListProps, "sections" | "onReload">;
const byId = (a: FoodEntry, b: FoodEntry) => a.id.localeCompare(b.id);
type Load = ReturnType<typeof useLoad<FoodPage>>;
const loadState = (...loads: Load[]): QuickFoodSection["state"] => loads.some(load => load.current === null) ? "loading" : loads.some(load => load.current?.kind !== "ok") ? "failed" : "ready";
const itemsOf = (load: Load) => load.current?.kind === "ok" ? load.current.data.items : [];

/**
 * The quick-start sources, read for `today`: its active plans not yet carried out, active presets and recipes, the last
 * 14 days of intakes, and presets that only name meals eaten out. Reusable in a `+` dialog with any runner of onPick.
 */
export function QuickFoodShortcuts(props: QuickFoodShortcutsProps) {
  const { today } = props;
  const plans = useLoad<FoodPage>(`/api/lp2/food?kind=plan&status=active&from=${today}&to=${today}&limit=30`);
  const presets = useLoad<FoodPage>("/api/lp2/food?kind=preset&status=active&limit=30");
  const recipes = useLoad<FoodPage>("/api/lp2/food?kind=recipe&status=active&limit=30");
  const recent = useLoad<FoodPage>(`/api/lp2/food?kind=intake&status=active&from=${quickRecentFrom(today)}&to=${today}&limit=50`);
  const todays = [...itemsOf(plans)].sort(byId), open = todays.filter(plan => !plan.fulfilled_by.length);
  const sections: QuickFoodSection[] = [
    { source: "plan", state: loadState(plans), drafts: open.map(plan => quickFromPlan(plan, today)), note: todays.length > open.length ? `実施を記録済みの献立 ${todays.length - open.length}件は除いています。` : undefined },
    { source: "template", state: loadState(presets, recipes), drafts: [...itemsOf(presets).filter(entry => !isEatingOutStaple(entry)), ...itemsOf(recipes)].map(entry => quickFromTemplate(entry, today)) },
    { source: "recent", state: loadState(recent), drafts: quickRecent(itemsOf(recent), today, 20).map(entry => quickFromRecent(entry, today)) },
    { source: "eating_out", state: loadState(presets), drafts: itemsOf(presets).filter(isEatingOutStaple).map(entry => quickFromTemplate(entry, today)) },
  ];
  return <QuickFoodShortcutList {...props} sections={sections} onReload={() => { for (const load of [plans, presets, recipes, recent]) load.reload(); }} />;
}

const stockStates: Record<QuickStockState, { tone: StatusTone; label: string; text: string }> = {
  unobserved: { tone: "neutral", label: "残量確認なし", text: "残量を確認していないため、量は分からないまま記録します。" },
  observed: { tone: "info", label: "残量確認あり", text: "残量確認との前後関係は未確定のまま記録します。前後を選ぶときは「変えて記録」から入力してください。" },
  short: { tone: "warning", label: "在庫が足りません", text: "今の在庫より多く使います。記録の漏れや数え違いがないか確かめてから記録してください。" },
};
/** Each Product the quick record moves: what it uses or receives against the current stock as the server reports it. */
export function QuickStockChecks({ checks }: { checks: QuickStockCheck[] }) {
  return <List variant="plain" className="lp2-food-list" data-testid="food-quick-stock" itemClassName="lp2-food-item lp2-stack lp2-stack-tight" items={checks} itemKey={check => check.product_id} renderItem={check => <>
    <div className="lp2-food-title"><strong>{check.name}</strong><StatusBadge tone={stockStates[check.state].tone} announceTone={check.state === "short"}>{stockStates[check.state].label}</StatusBadge></div>
    <p>{[check.use && `使う量 ${check.use}`, check.receive && `入る量 ${check.receive}`, `今の在庫 ${currentStockText(check.projection, check.unit)}`].filter(Boolean).join(" ／ ")}</p>
    <p className="lp2-hint">{stockStates[check.state].text}</p>
  </>} />;
}

/** The stock read and preview of a pick are running. Shared by the food screen and 「＋」, so both say it the same way. */
export const QuickFoodChecking = ({ title }: { title: string }) => <Notification tone="info">「{title}」の在庫への影響を確認しています…</Notification>;
/** A pick that was not recorded, and why. Shared by the food screen and 「＋」 (#231 B05/B06: one state, one look). */
export const QuickFoodNotRecorded = ({ title, children }: { title: string; children: ReactNode }) => <Notification tone="warning" title={`「${title}」は記録していません`}>{children}</Notification>;

export interface QuickFoodPanelProps {
  /** The record date: today in the person's time zone. */
  today: string;
  /** Bumped by the owner after any food change; the sources are read again. */
  version: number;
  /** The full form is open: quick starts wait. */
  busy: boolean;
  link(id: string): string;
  onCustomize(content: FoodContent, basis: RecordRef[]): void;
  /** After a quick record is saved. */
  onDone(): void;
}
interface Review { preview: FoodPreview; checks: QuickStockCheck[] }
const savedId = (result: CommandResult) => (result as CommandResult & { entry_id?: string }).entry_id ?? null;

/**
 * すばやく記録 on /domains/food. A pick reads the stock it moves and previews it; with nothing to review it saves on that
 * same click, otherwise it shows the before/after and waits for one explicit confirmation. A stale source (plan, template
 * or Product) is refused by the preview and never saved silently.
 */
export function QuickFoodPanel({ today, version, busy, link, onCustomize, onDone }: QuickFoodPanelProps) {
  const command = useCommand(), fresh = useFreshRead();
  const [active, setActive] = useState<QuickFoodDraft | null>(null), [review, setReview] = useState<Review | null>(null), [problem, setProblem] = useState("");
  const [reloads, setReloads] = useState(0), [saved, setSaved] = useState<string | null>(null);
  const heading = useFocusOn<HTMLHeadingElement>(review && active ? active.key : "");
  const working = busy || command.locked || fresh.busy;
  // #231 B05/B06: a pressed control is never natively disabled by that press (aria-disabled or loading instead), so it keeps
  // focus. When it goes away (閉じる, やめる, a reload of the sources, or the saved pick's list read again) focus moves to the
  // panel heading instead of falling to <body>.
  const title = useRef<HTMLHeadingElement>(null);
  const [refocus, setRefocus] = useState(0);
  useEffect(() => { if (refocus) title.current?.focus(); }, [refocus]);
  const clear = () => { setActive(null); setReview(null); setProblem(""); command.reset(); };
  const dismiss = () => { clear(); setRefocus(n => n + 1); };
  const save = (draft: QuickFoodDraft, preview: FoodPreview) => void command.send("food.record", operation_key => ({ ...quickCommandContent(draft), operation_key, expected_revisions: preview.refs }), result => { setReview(null); setSaved(savedId(result)); onDone(); });
  const pick = async (draft: QuickFoodDraft) => {
    if (working || draft.blocked) return;
    command.reset(); setActive(draft); setReview(null); setProblem(""); setSaved(null);
    const result = await fresh.run(async read => {
      const details = await mapLimit(quickStockProducts(draft.content), 4, id => read<InventoryDetailDto>(`/api/lp2/inventory?id=${encodeURIComponent(id)}`, "品目の在庫"));
      // The source's ref and each Product's selected version join the basis: a newer one is refused, never adopted.
      const outcome = await postJson<FoodPreview>("/api/lp2/food-preview", { ...quickCommandContent(draft), action: "record", basis_refs: [...draft.basis, ...foodProductBasis(draft.content)] });
      if (outcome.kind !== "ok") throw new ReadFailure(outcome, "食事と在庫の影響");
      return { preview: outcome.data, checks: quickStockChecks(draft.content, details) };
    });
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    if (quickNeedsReview(result.value.preview, result.value.checks)) setReview(result.value);
    else save(draft, result.value.preview);
  };
  const customize = (content: FoodContent, basis: RecordRef[]) => { if (command.locked) return; clear(); onCustomize(content, basis); };
  const reload = () => { dismiss(); setReloads(n => n + 1); };
  const done = command.phase.kind === "done";
  // A saved pick leaves with its list (read again) or its review: focus that fell to <body> goes to the heading.
  useEffect(() => { if (done && document.activeElement === document.body) title.current?.focus(); }, [done, version]);
  // How a quick record is made is a general input explanation (#224, #230 B03): behind the heading's 「？」.
  return <Card className="lp2-food-quick" aria-labelledby="food-quick-title" data-testid="food-quick-panel">
    <HeadingHelp id="food-quick-title" title="すばやく記録" name="すばやく記録" topic="記録のしかた" className="lp2-card-head" testId="food-quick-help" headingRef={title}>
      <p>今日（{today}）の日付で、元の内容・数量・在庫の扱いをそのまま記録します。時間は記録しません。日付や量、時間、栄養を変えるときは「変えて記録」から入力してください。</p>
    </HeadingHelp>
    <QuickFoodShortcuts key={`${version}-${reloads}`} today={today} disabled={working} onPick={draft => void pick(draft)} onCustomize={customize} />
    {fresh.busy && active && <QuickFoodChecking title={active.content.title} />}
    {problem && active && <div className="lp2-stack lp2-stack-tight">
      <QuickFoodNotRecorded title={active.content.title}>{problem}</QuickFoodNotRecorded>
      <div className="lp2-actions"><Button aria-disabled={working} onClick={() => customize(active.content, active.basis)}>入力を残して変えて記録</Button><Button aria-disabled={working} onClick={reload}>最新の内容を読み込む</Button><Button variant="quiet" aria-disabled={working} onClick={dismiss}>やめる</Button></div>
    </div>}
    {review && active && !done && <section className="lp2-notice lp2-stack" aria-label="すばやく記録の確認" data-testid="food-quick-review">
      <h3 ref={heading} tabIndex={-1}>記録する前に確認してください</h3>
      <p>{active.content.title} ／ {active.content.occurred_on ?? "日付不明"} ／ {quickSummary(active.content)}</p>
      <p>在庫の出入り {review.preview.consequences.movement_count}件をまとめて保存します。{active.content.kind === "cooking" ? "調理は材料を使い、出来上がりを入れます。" : "摂取は食べた品目だけを使います。"}</p>
      {review.preview.blocking && <div className="lp2-stack lp2-stack-tight"><Notification tone="warning">{review.preview.blocking.message}</Notification><ul>{review.preview.blocking.records.map(record => <li key={record.id}><Link href={link(record.id)}>{record.title}（{foodLabels[record.kind]} · {record.occurred_on ?? "日付不明"}）</Link></li>)}</ul></div>}
      <QuickStockChecks checks={review.checks} />
      {review.preview.acknowledgement && <p>残量確認または後の使用がある品目に影響します。下の変更前と変更後を確かめてから記録してください。</p>}
      {review.preview.impacts.map(impact => <DiffTable key={impact.product_id} rows={impactRows(impact, impact.unit)} caption={`${impact.name}の在庫への影響`} />)}
      <div className="lp2-actions">
        {!review.preview.blocking && <Button variant="primary" loading={command.locked} onClick={() => save(active, review.preview)}>{review.preview.acknowledgement ? "在庫への影響を確認したうえで記録" : "確認した内容で記録"}</Button>}
        <Button aria-disabled={command.locked} onClick={() => customize(active.content, active.basis)}>変えて記録</Button>
        <Button variant="quiet" aria-disabled={command.locked} onClick={dismiss}>やめる</Button>
      </div>
    </section>}
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={reload}
      success={<>「{active?.content.title}」を{active ? foodLabels[active.content.kind] : ""}として記録しました。{saved && <> <Link href={link(saved)}>記録を開いて訂正・取消</Link></>}</>} />
    {done && <Button variant="quiet" onClick={dismiss}>閉じる</Button>}
  </Card>;
}
