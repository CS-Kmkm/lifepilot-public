"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { productChoiceLabel, type ProductDto, type ProductPage } from "@/contracts/lp2-products";
import { postJson, type RecordRef } from "../api";
import { CommandStatus, DiffTable, Field, TimeFields } from "../fields";
import type { FieldErrors } from "../drafts";
import { ActivityPicker } from "../household/parts";
import { impactRows } from "../inventory/inventoryApi";
import { CorrectionEvidence } from "../CorrectionEvidence";
import { useCommand, useLoad, useView } from "../hooks";
import { detailHref, hrefWith, safeReturn, todayIn } from "../model";
import { ResourceFilters } from "../resources/ResourceParts";
import { GuardedLink as Link, useShell, useUnsaved } from "../Shell";
import { DepthDetails, useDepthFolded } from "../settings/SettingsContext";
import { HeadingHelp } from "../HeadingHelp";
import { FoodConsult } from "./FoodConsult";
import { foodFilterQuery } from "./filter";
import { ProductBasis } from "./ProductBasis";
import { dropFoodDraft, foodDraftParam, listenFoodChanged, listenFoodDrafts, peekFoodDraft } from "./handoff";
import { QuickFoodPanel } from "./QuickFoodPanel";
import { ReadFailure, useFreshRead, usePaged } from "../wardrobe/hooks";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import { blankStock, contentOf, duplicateOf, emptyFood, foodCommandContent, foodProductBasis, selectStockProduct, foodKinds, foodLabels, fromPlan, fromTemplate, foodActivityBasis, foodActivityPayload, foodTimeDraft, foodTimeRow, foodTimeText, followDate, timedFood, type FoodContent, type FoodTimeAction, type FoodTimeDraft, type FoodEntry, type FoodEntryHistory, type FoodKind, type FoodLink, type FoodPage, type FoodPreview, type FoodShoppingProposal, type IntakeInput, type Nutrition, type StockInput } from "./model";
import "../resources/resources.css";
import "./food.css";

const pageShape = (page: FoodPage) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
const productShape = (page: ProductPage) => ({ items: page.items, total: page.total, cursor: page.has_more ? page.next_cursor : null });
const keyOf = (row: { id: string }) => row.id;
const nutrientLabels = { energy_kcal: "エネルギー（kcal）", protein_g: "たんぱく質（g）", fat_g: "脂質（g）", carbohydrate_g: "炭水化物（g）" } as const;
const nullableNumber = (value: string) => value === "" ? null : Number(value);

export function FoodView() {
  const { state, params } = useView();
  // The consultation stays mounted across the workspace's remount on every URL change (an answer is shown only once).
  return <div className="lp2-stack lp2-stack-loose">
    <header className="lp2-page-head"><div className="lp2-page-title"><p className="lp2-eyebrow">食事の領域</p><h1 className="lp2-display">食事</h1><p className="lp2-lede">献立を考え、作ったものと食べたものを記録します。在庫と食費は、同じ記録からたどれます。</p></div></header>
    <nav className="lp2-actions" aria-label="食事の関連画面"><Link className="lp2-button" href={hrefWith("/manage/inventory", { ...state, domains: ["food"] })}>食材・作り置きの在庫</Link><Link className="lp2-button" href={hrefWith("/manage/money", { ...state, domains: ["food"] })}>食費</Link></nav>
    <FoodConsult />
    <FoodWorkspace key={params.toString()} />
  </div>;
}
function FoodWorkspace() {
  const { state, params, now } = useView();
  const router = useRouter(), shell = useShell();
  const filter = foodFilterQuery(key => params.get(key));
  const id = params.get("entry");
  const kind = (filter["food-kind"] ?? "all") as FoodKind | "all", status = filter["food-status"] ?? "all", allDates = filter["food-all-dates"] === "true";
  const listHref = hrefWith("/domains/food", state, filter);
  const back = safeReturn(params.get("return"), now) ?? listHref;
  const entryHref = (entry: string) => hrefWith("/domains/food", state, { ...filter, entry, return: params.get("return") ?? undefined });
  const changeFilter = (patch: Record<string, string | undefined>) => { if (shell.confirmLeave()) router.push(hrefWith("/domains/food", state, { ...filter, return: params.get("return") ?? undefined, ...patch })); };
  // A draft handed over from 「＋」 (#231 B07): 「変えて記録」「詳しく入力」 open this full form with the source's content.
  const draftToken = params.get(foodDraftParam);
  const [editing, setEditing] = useState<{ initial: FoodContent; entry?: FoodEntry; basis: RecordRef[]; key: number } | null>(() => {
    const handed = peekFoodDraft(draftToken);
    return handed ? { initial: handed.content, basis: handed.basis, key: 1 } : null;
  });
  useEffect(() => { dropFoodDraft(draftToken); }, [draftToken]);
  const [version, setVersion] = useState(0);
  const url = `/api/lp2/food?limit=30&status=${status}${kind === "all" ? "" : `&kind=${kind}`}${allDates || kind === "recipe" || kind === "preset" ? "" : `&from=${state.from}&to=${state.to}`}`;
  const list = usePaged<FoodPage, FoodEntry>(url, pageShape, keyOf);
  const selected = useLoad<FoodEntry>(id ? `/api/lp2/food?id=${encodeURIComponent(id)}` : null);
  const done = () => { list.reload(); selected.reload(); setVersion(n => n + 1); };
  // basis: the refs the draft was derived from (the plan it carries out), kept until the person explicitly rebases.
  const open = (initial: FoodContent, entry?: FoodEntry, basis: RecordRef[] = []) => setEditing({ initial, entry, basis, key: (editing?.key ?? version) + 1 });
  // While this screen is shown, 「＋」 hands its drafts here (replacing an open form only when the person agrees) and
  // reports its quick records, so the lists drop a plan just carried out.
  const latest = useRef({ open, done, editing: !!editing, confirmLeave: shell.confirmLeave });
  useEffect(() => { latest.current = { open, done, editing: !!editing, confirmLeave: shell.confirmLeave }; });
  useEffect(() => listenFoodDrafts(draft => {
    const now = latest.current;
    if (now.editing && !now.confirmLeave()) return false;
    now.open(draft.content, undefined, draft.basis);
    return true;
  }), []);
  useEffect(() => listenFoodChanged(() => latest.current.done()), []);
  return <>
    <ResourceFilters key={`${state.from}-${state.to}-${state.tz}`} path="/domains/food" state={state} now={now} showDomains={false} extra={{ ...filter, return: safeReturn(params.get("return"), now) ?? undefined }} />
    <QuickFoodPanel today={todayIn(state.tz, now)} version={version} busy={!!editing} link={entryHref} onCustomize={(content, basis) => open(content, undefined, basis)} onDone={done} />
    <NutritionSummary from={state.from} to={state.to} version={version} />
    <PlanWeek key={`plans-${state.from}-${state.to}-${version}`} from={state.from} to={state.to} link={entryHref} busy={!!editing} onStart={(content, basis) => open(content, undefined, basis)} />
    <ShoppingProposal key={`shopping-${state.from}-${state.to}-${version}`} from={state.from} to={state.to} here={id ? entryHref(id) : listHref} link={entryHref} />
    {!editing &&<div className="lp2-actions">{foodKinds.map(value => <button key={value} type="button" className="lp2-button" onClick={() => open(emptyFood(state.to, value))}>{foodLabels[value]}を記録</button>)}</div>}
    {editing && <FoodEditor key={editing.key} initial={editing.initial} entry={editing.entry} basis={editing.basis} link={entryHref} onDone={done} close={() => setEditing(null)} />}
    {id && !editing && <section className="lp2-card lp2-stack" aria-label="食事の詳細">
      {selected.current === null && <p role="status">詳細を読み込んでいます…</p>}
      {selected.current?.kind === "ok" ? <FoodDetail key={`${id}-${selected.current.data.ref.revision}`} entry={selected.current.data} link={entryHref} onEdit={entry => open(contentOf(entry), entry)} onStart={(content, basis) => open(content, undefined, basis)} done={done} /> : selected.current && <p role="alert">{selected.current.kind === "not_found" ? "この食事の記録は見つかりません。" : "詳細を読み込めませんでした。"}<button type="button" className="lp2-button" onClick={selected.reload}>再読込</button></p>}
      {selected.problem && <p role="alert">最新の詳細を読み込めませんでした。表示は前回の内容です。</p>}
      <Link href={back}>{back === listHref ? "一覧へ戻る" : "元の画面へ戻る"}</Link>
    </section>}
    <section className="lp2-stack" aria-label="食事の履歴"><h2>記録と献立</h2><div className="lp2-row">
      <Field id="food-filter-kind" label="記録の種類"><select id="food-filter-kind" value={kind} onChange={e => changeFilter({ "food-kind": e.target.value === "all" ? undefined : e.target.value })}><option value="all">すべて</option>{foodKinds.map(value => <option key={value} value={value}>{foodLabels[value]}</option>)}</select></Field>
      <Field id="food-filter-status" label="記録の状態"><select id="food-filter-status" value={status} onChange={e => changeFilter({ "food-status": e.target.value === "all" ? undefined : e.target.value })}><option value="all">取消・使用終了も含む</option><option value="active">有効</option><option value="cancelled">取消・使用終了</option></select></Field>
    </div><label className="lp2-chip"><input type="checkbox" checked={allDates} onChange={e => changeFilter({ "food-all-dates": e.target.checked ? "true" : undefined })} />日付不明・期間外も含めてすべての履歴を見る</label>{["recipe", "preset"].includes(kind) && <p className="lp2-hint">レシピと定番は日付にかかわらず表示しています。</p>}<PagedState list={list} noun="食事の記録" />
      {list.items.length === 0 && !list.loading && !list.failure && <p className="lp2-muted">まだ記録はありません。自炊・惣菜・外食は、分かる内容だけで記録できます。</p>}
      <ul className="lp2-food-list">{list.items.map(entry => <li className="lp2-card" key={entry.id}><div className="lp2-food-title"><Link href={entryHref(entry.id)}>{entry.title}</Link><span className="lp2-badge">{foodLabels[entry.kind]}</span>{entry.status !== "active" && <span className="lp2-badge">取消・使用終了</span>}</div><p className="lp2-hint">{entry.occurred_on ?? "日付不明"}</p>{entry.allocation && <p>作成 {entry.allocation.produced ?? "不明"} ／ 摂取 {entry.allocation.consumed ?? "不明"} ／ 残り {entry.allocation.remaining ?? "不明"}</p>}</li>)}</ul>
      <PagedFooter list={list} noun="食事の記録" unit="件" />
    </section>
  </>;
}

interface NutrientTotal { known_sum: string; known_count: number; unknown_count: number }
function NutritionSummary({ from, to, version }: { from: string; to: string; version: number }) {
  return <Summary key={`${from}-${to}-${version}`} from={from} to={to} />;
}
function Summary({ from, to }: { from: string; to: string }) {
  const load = useLoad<{ recorded_intakes: number; nutrients: Record<keyof typeof nutrientLabels, NutrientTotal> }>(`/api/lp2/food?summary=nutrition&from=${from}&to=${to}`);
  const result = load.current?.kind === "ok" ? load.current.data : null;
  return <section className="lp2-card lp2-stack" aria-label="食事の栄養集計"><h2>記録した栄養</h2><p>{from}〜{to}の摂取記録に含まれる既知分です。</p>{result ? <><p>摂取記録 {result.recorded_intakes}件</p><dl className="lp2-food-nutrition">{Object.entries(nutrientLabels).map(([key, label]) => { const value = result.nutrients[key as keyof typeof nutrientLabels]; return <div key={key}><dt>{label}</dt><dd>{value.known_count ? value.known_sum : value.unknown_count ? "不明" : "記録なし"}</dd>{value.unknown_count > 0 && <dd className="lp2-hint">既知 {value.known_count}件 ／ 不明・換算できない記録 {value.unknown_count}件</dd>}</div>; })}</dl></> : <p role="status">{load.current === null ? "集計を読み込んでいます…" : "集計を読み込めませんでした。"}</p>}{load.problem && <p role="alert">最新の集計を取得できませんでした。表示は前回の値です。</p>}<button type="button" className="lp2-button lp2-quiet" onClick={load.reload}>栄養集計を再読込</button></section>;
}

const roleLabels = { ingredient: "材料", output: "出来上がり", stock_intake: "摂取", external: "外食・惣菜" } as const;
const linkText = (item: FoodLink) => `${item.title}（${foodLabels[item.kind]} · ${item.occurred_on ?? "日付不明"}${item.status === "active" ? "" : " · 取消済み"}）`;
/** The period's active plans by day, each with whether a cooking or intake has carried it out. */
function PlanWeek({ from, to, link, busy, onStart }: { from: string; to: string; link(id: string): string; busy: boolean; onStart(content: FoodContent, basis: RecordRef[]): void }) {
  const load = useLoad<FoodPage>(`/api/lp2/food?kind=plan&status=active&from=${from}&to=${to}&limit=100`);
  const plans = load.current?.kind === "ok" ? [...load.current.data.items].sort((a, b) => (a.occurred_on ?? "").localeCompare(b.occurred_on ?? "") || a.id.localeCompare(b.id)) : [];
  const days = [...new Set(plans.map(plan => plan.occurred_on ?? ""))];
  return <section className="lp2-card lp2-stack" aria-labelledby="food-plans-heading"><h2 id="food-plans-heading">この期間の献立</h2>
    {load.current === null && <p role="status">献立を読み込んでいます…</p>}
    {load.current && load.current.kind !== "ok" && <p role="alert">献立を読み込めませんでした。<button type="button" className="lp2-button" onClick={load.reload}>再読込</button></p>}
    {load.current?.kind === "ok" && !plans.length && <p className="lp2-muted">この期間の献立はありません。「献立を記録」から日付を決めて登録できます。</p>}
    {load.current?.kind === "ok" && load.current.data.has_more && <p className="lp2-hint">献立が多いため、最初の100件だけを表示しています。期間を短くしてください。</p>}
    {days.map(day => <div key={day} className="lp2-stack lp2-stack-tight"><h3>{day}</h3><ul className="lp2-food-list">{plans.filter(plan => plan.occurred_on === day).map(plan => <li key={plan.id} className="lp2-food-item"><div className="lp2-food-title"><Link href={link(plan.id)}>{plan.title}</Link><span className="lp2-badge">{plan.fulfilled_by.length ? "実施を記録済み" : "実施の記録なし"}</span></div>
      {plan.fulfilled_by.length > 0 && <p className="lp2-hint">{plan.fulfilled_by.map(item => linkText(item)).join("、")}</p>}
      <div className="lp2-actions"><button type="button" className="lp2-button" disabled={busy} onClick={() => onStart(fromPlan(plan, "cooking"), [plan.ref])}>「{plan.title}」の調理を記録</button><button type="button" className="lp2-button" disabled={busy} onClick={() => onStart(fromPlan(plan, "intake"), [plan.ref])}>「{plan.title}」を食べた記録</button></div></li>)}</ul></div>)}
  </section>;
}

const currentText = (line: FoodShoppingProposal["lines"][number]) => line.current.status === "exact" ? `${line.current.quantity}${line.unit}` : line.current.status === "not_observed" ? "残量確認がないため不明" : line.current.status === "level" || line.current.status === "stale_level" ? "目安だけ確認済み（量は不明）" : line.current.status === "inconsistent" ? "記録が食い違っているため不明" : "不明";
/** Ingredients of plans not yet carried out, against the canonical stock; unknowns are never turned into zero or a purchase. */
function ShoppingProposal({ from, to, here, link }: { from: string; to: string; here: string; link(id: string): string }) {
  const load = useLoad<FoodShoppingProposal>(`/api/lp2/food?summary=shopping&from=${from}&to=${to}`);
  const data = load.current?.kind === "ok" ? load.current.data : null;
  return <section className="lp2-card lp2-stack" aria-labelledby="food-shopping-heading"><HeadingHelp id="food-shopping-heading" title="買い足しの候補" name="買い足しの候補" testId="food-shopping-help"><p>実施をまだ記録していない献立の材料を、今の在庫と比べます。購入は自動で記録しません。</p></HeadingHelp>
    {load.current === null && <p role="status">買い足しの候補を計算しています…</p>}
    {load.current && load.current.kind !== "ok" && <p role="alert">買い足しの候補を計算できませんでした。<button type="button" className="lp2-button" onClick={load.reload}>再読込</button></p>}
    {data && !data.lines.length && <p className="lp2-muted">{data.plan_count ? "材料を指定した未実施の献立はありません。" : "この期間に未実施の献立はありません。"}</p>}
    {data && data.unplanned_ingredient_plans > 0 && <p className="lp2-hint">材料を指定していない献立 {data.unplanned_ingredient_plans}件は候補に含めていません。</p>}
    {data && data.lines.length > 0 && <ul className="lp2-food-list">{data.lines.map(line => <li key={line.product_id} className="lp2-food-item"><div className="lp2-food-title"><strong>{line.name}</strong><span className="lp2-badge">{line.shortage === null ? "不足は判断できません" : line.shortage === "0" ? "在庫で足ります" : `不足 ${line.shortage}${line.unit}`}</span></div>
      <p>献立で使う量 {line.planned_known}{line.unit}{line.planned_unknown_count ? `＋量が不明な献立 ${line.planned_unknown_count}件` : ""} ／ 今の在庫 {currentText(line)}</p>
      <p className="lp2-hint">対象の献立：{line.plans.map((plan, i) => <span key={plan.id}>{i ? "、" : ""}<Link className="lp2-food-plan-link" href={link(plan.id)}>{plan.title}（{plan.occurred_on ?? "日付不明"}）</Link></span>)}</p>
      <div className="lp2-actions"><Link className="lp2-button" href={`/manage/inventory/${line.product_id}?return=${encodeURIComponent(here)}`}>在庫を確認・残量を記録</Link><Link className="lp2-button" href={`/records/purchase/new?return=${encodeURIComponent(here)}`}>購入を記録</Link></div></li>)}</ul>}
  </section>;
}

function FoodDetail({ entry, link, onEdit, onStart, done }: { entry: FoodEntry; link(id: string): string; onEdit(entry: FoodEntry): void; onStart(content: FoodContent, basis?: RecordRef[]): void; done(): void }) {
  const command = useCommand(), fresh = useFreshRead(), { state } = useView();
  const [preview, setPreview] = useState<FoodPreview | null>(null), [problem, setProblem] = useState("");
  // Cancelling the food record keeps its time unless the person also asks to cancel the active Activity holding it.
  const [cancelTime, setCancelTime] = useState(false);
  const here = link(entry.id);
  const prepare = async () => {
    const result = await fresh.run(async () => {
      const outcome = await postJson<FoodPreview>("/api/lp2/food-preview", { action: "cancel", entry_id: entry.id, basis_refs: [entry.ref] });
      if (outcome.kind !== "ok") throw new ReadFailure(outcome, "取消の影響");
      return outcome.data;
    });
    if (!result) return;
    if (result.ok) { setPreview(result.value); setProblem(""); } else setProblem(result.message);
  };
  const busy = command.locked || fresh.busy, active = entry.status === "active";
  return <><h2 tabIndex={-1}>{entry.title}</h2><p>{foodLabels[entry.kind]} · {entry.occurred_on ?? "日付不明"} · {active ? "有効" : "取消・使用終了"}</p>{entry.note && <p className="lp2-food-note">{entry.note}</p>}
    {entry.recipe_snapshot && <p>採用したレシピ：<Link href={link(entry.recipe_snapshot.id)}>{entry.recipe_snapshot.title}</Link>（採用した版 {entry.recipe_snapshot.revision}。その後の変更はこの記録に反映しません）</p>}
    {entry.plan && <p>実施した献立：<Link href={link(entry.plan.id)}>{linkText(entry.plan)}</Link></p>}
    {entry.kind === "plan" && <div className="lp2-stack lp2-stack-tight"><h3>この献立の実施</h3>{entry.fulfilled_by.length ? <ul className="lp2-food-list">{entry.fulfilled_by.map(item => <li key={item.id}><Link href={link(item.id)}>{linkText(item)}</Link></li>)}</ul> : <p className="lp2-hint">まだ調理・摂取として実施を記録していません。予定日を過ぎても、実施しなかったとは判断しません。</p>}</div>}
    {timedFood(entry.kind) && <div className="lp2-stack lp2-stack-tight" data-testid="food-activity"><h3>時間（活動）</h3>{entry.activity ? <p>{foodTimeText(entry.activity)}{entry.activity.status === "active" ? "（有効）" : ""} <Link href={detailHref("activity", entry.activity.ref.id, state, here)}>時間の記録（活動）を開く</Link></p> : <p className="lp2-hint">時間は記録していません。</p>}</div>}
    {entry.schedule_ref && <Link href={`/records/schedule/${entry.schedule_ref.id}?return=${encodeURIComponent(here)}`}>同じ献立の予定（カレンダー）を見る</Link>}
    {entry.allocation && <p className="lp2-notice">作成 {entry.allocation.produced ?? "不明"} ／ この調理から食べた量 {entry.allocation.consumed ?? "不明"} ／ この調理から残り {entry.allocation.remaining ?? "不明"}<br /><span className="lp2-hint">品目全体の在庫は、他の調理や購入も含めて在庫画面で確認します。</span></p>}
    {entry.allocated_intakes.length > 0 && <div className="lp2-stack lp2-stack-tight"><h3>この調理から食べた記録</h3><ul className="lp2-food-list">{entry.allocated_intakes.map(item => <li key={item.id}><Link href={link(item.id)}>{linkText(item)}</Link></li>)}</ul></div>}
    <ul className="lp2-food-list">{entry.parts.map((part, index) => <li className="lp2-food-item" key={index}><strong>{roleLabels[part.role]}</strong><p>{part.description} · {part.quantity ?? "数量不明"}{part.quantity !== null && part.unit ? part.unit : ""}</p>{part.product_id && <Link href={`/manage/inventory/${part.product_id}?return=${encodeURIComponent(here)}`}>{part.description}の在庫と履歴</Link>}{part.cooking_id && part.cooking_id !== entry.id && <p><Link href={link(part.cooking_id)}>食べた調理を見る</Link></p>}</li>)}</ul>
    {!entry.parts.length && <p className="lp2-hint">材料・出来上がり・食べた内容は記録されていません。</p>}
    <NutritionFacts nutrition={entry.nutrition} />
    <div className="lp2-actions">
      {active && entry.kind === "plan" && <><button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={() => onStart(fromPlan(entry, "cooking"), [entry.ref])}>この献立で調理を記録</button><button type="button" className="lp2-button" disabled={busy} onClick={() => onStart(fromPlan(entry, "intake"), [entry.ref])}>この献立で食べたものを記録</button></>}
      {active && (entry.kind === "recipe" || entry.kind === "preset") && <><button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={() => onStart(fromTemplate(entry, "cooking", state.to))}>この{foodLabels[entry.kind]}で調理を記録</button><button type="button" className="lp2-button" disabled={busy} onClick={() => onStart(fromTemplate(entry, "plan", state.to))}>献立に入れる</button>{entry.kind === "preset" && <button type="button" className="lp2-button" disabled={busy} onClick={() => onStart(fromTemplate(entry, "intake", state.to))}>この定番を食べた記録</button>}</>}
      <button type="button" className="lp2-button" disabled={busy} onClick={() => onStart(duplicateOf(entry, entry.kind === "recipe" || entry.kind === "preset" ? null : state.to))}>複製して記録</button>
      {active && <><button type="button" className="lp2-button" disabled={busy} onClick={() => onEdit(entry)}>訂正</button><button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => void prepare()}>取消・使用終了の影響を確認</button></>}
    </div>
    {problem && <p role="alert" className="lp2-notice lp2-warn">{problem}</p>}
    {preview && <div className="lp2-notice lp2-stack"><h3 tabIndex={-1}>取消の影響</h3><p>この記録が持つ在庫の出入り {preview.consequences.movement_count}件も取り消します。元の内容と履歴は残ります。</p>
      <FoodImpacts preview={preview} link={link} />
      {entry.activity?.status === "active" && <><label className="lp2-chip"><input type="checkbox" checked={cancelTime} disabled={command.locked} onChange={e => { setCancelTime(e.target.checked); command.reset(); }} />時間の記録（活動）も取り消す</label><p className="lp2-hint">{cancelTime ? "活動も取り消し、時間の集計から外します。ほかの食事の記録が同じ活動を参照しているときは取り消せません。" : "活動は記録として残り、時間の集計にも残ります。"}</p></>}
      {!preview.blocking && <button type="button" className="lp2-button" disabled={command.locked} onClick={() => void command.send("food.cancel", operation_key => ({ operation_key, entry_id: entry.id, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement, ...(cancelTime && entry.activity?.status === "active" ? { activity_action: "cancel" } : {}) }), done)}>{preview.acknowledgement ? "在庫への影響を確認したうえで取消・使用終了" : "確認した内容で取消・使用終了"}</button>}
      <button type="button" className="lp2-button lp2-quiet" disabled={command.locked} onClick={() => setPreview(null)}>取消をやめる</button></div>}
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={() => setPreview(null)} success="取り消しました。履歴から元の事実を確認できます。" />
    <FoodHistory entry={entry} />
  </>;
}

/** Exact before/after stock of every Product the change reaches, and any refusal with the records to change first. */
function FoodImpacts({ preview, link }: { preview: FoodPreview; link(id: string): string }) {
  return <div className="lp2-stack lp2-stack-tight" data-testid="food-impacts">
    {preview.blocking && <div role="alert" className="lp2-notice lp2-warn"><p>{preview.blocking.message}</p><ul>{preview.blocking.records.map(item => <li key={item.id}><Link href={link(item.id)}>{linkText(item)}</Link></li>)}</ul></div>}
    {preview.acknowledgement && <p>残量確認または後の使用がある品目に影響します。下の変更前と変更後を確かめてから保存してください。</p>}
    {preview.impacts.map(impact => <div key={impact.product_id} className="lp2-stack lp2-stack-tight"><DiffTable rows={impactRows(impact, impact.unit)} caption={`${impact.name}の在庫への影響`} />{!impact.changes.current && !impact.changes.base && <p className="lp2-hint">{impact.name}の今の在庫と計算の基準は変わりません。</p>}</div>)}
  </div>;
}

function FoodHistory({ entry }: { entry: FoodEntry }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}><summary>訂正・取消の履歴（{entry.ref.revision}版）</summary>{open && <HistoryVersions key={`${entry.id}-${entry.ref.revision}`} id={entry.id} cancelled={entry.status !== "active"} />}</details>;
}
function HistoryVersions({ id, cancelled }: { id: string; cancelled: boolean }) {
  const load = useLoad<FoodEntryHistory>(`/api/lp2/food?id=${encodeURIComponent(id)}&summary=history`);
  if (load.current === null) return <p role="status">履歴を読み込んでいます…</p>;
  if (load.current.kind !== "ok") return <p role="alert">履歴を読み込めませんでした。<button type="button" className="lp2-button" onClick={load.reload}>再読込</button></p>;
  const versions = load.current.data.versions;
  return <ol className="lp2-food-list" reversed>{versions.map((version, index) => <li key={version.revision} className="lp2-food-item"><strong>版 {version.revision}{index === 0 ? "（現在）" : ""}</strong><p>{version.title} · {version.occurred_on ?? "日付不明"}{version.recipe ? ` · レシピ「${version.recipe.title}」版 ${version.recipe.revision}` : ""}{version.nutrition ? " · 栄養あり" : ""}</p>
    {version.parts.length ? <ul>{version.parts.map((part, n) => <li key={n}>{roleLabels[part.role]}：{part.description} {part.quantity ?? "数量不明"}{part.quantity !== null && part.unit ? part.unit : ""}{part.movement_id ? " · 在庫の出入りあり" : ""}</li>)}</ul> : <p className="lp2-hint">{index === 0 && cancelled ? "取消・使用終了の版です。前の版の在庫の出入りは取り消され、記録は残っています。" : "品目の記録はありません。"}</p>}</li>)}</ol>;
}

function NutritionFacts({ nutrition }: { nutrition: Nutrition | null }) {
  return <div className="lp2-stack lp2-stack-tight"><h3>栄養</h3>{nutrition ? <><p>{nutrition.basis_quantity}{nutrition.basis_unit}あたり · 出典：{nutrition.source} · {nutrition.certainty === "estimated" ? "推定" : nutrition.certainty === "label" ? "表示値" : "計測値"}</p><dl className="lp2-food-nutrition">{Object.entries(nutrientLabels).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{nutrition[key as keyof typeof nutrientLabels] ?? "不明"}</dd></div>)}</dl></> : <p className="lp2-hint">栄養は未入力です。不明な値は0にしません。</p>}</div>;
}

/** The full food form; exported for the depth field counts (#231 B08). */
export function FoodEditor({ initial, entry, basis, link, close, onDone }: { initial: FoodContent; entry?: FoodEntry; basis: RecordRef[]; link(id: string): string; close(): void; onDone(): void }) {
  const [draft, setDraft] = useState(initial), [preview, setPreview] = useState<FoodPreview | null>(null), [problem, setProblem] = useState("");
  const [basisRefs, setBasisRefs] = useState(basis), [latestPlan, setLatestPlan] = useState<FoodEntry | null>(null);
  const plan = !entry && draft.plan_id ? basisRefs.find(r => r.id === draft.plan_id) ?? null : null;
  const command = useCommand(), fresh = useFreshRead(), { state: view } = useView();
  const [startTiming] = useState(() => foodTimeDraft(initial.occurred_on, !!entry?.activity, view.tz));
  const [timing, setTiming] = useState<FoodTimeDraft>(startTiming), [timeErrors, setTimeErrors] = useState<FieldErrors>({});
  // Actual stock rows choose ledger identities: a retired or merged Product keeps its own stock and is labelled, never pooled.
  const products = usePaged<ProductPage, ProductDto>("/api/lp2/products?limit=100&status=active&purpose=stock", productShape, keyOf);
  const templates = usePaged<FoodPage, FoodEntry>("/api/lp2/food?limit=100&status=active", pageShape, keyOf);
  const busy = command.locked || fresh.busy;
  const completed = command.phase.kind === "done";
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial) || JSON.stringify(timing) !== JSON.stringify(startTiming);
  useUnsaved(dirty && !completed);
  const set = (patch: Partial<FoodContent>) => { if ("occurred_on" in patch) setTiming(t => followDate(t, draft.occurred_on, patch.occurred_on ?? null)); setDraft(value => ({ ...value, ...patch })); setPreview(null); setProblem(""); command.reset(); };
  const setTime = (next: FoodTimeDraft) => { setTiming(next); setTimeErrors({}); setPreview(null); setProblem(""); command.reset(); };
  const activity = () => foodActivityPayload(draft.kind, timing, draft.title);
  const timeOptions: { action: FoodTimeAction; label: string }[] = [...(entry?.activity ? [{ action: "keep" as const, label: "そのまま" }, { action: "unlink" as const, label: "関連を外す" }] : [{ action: "none" as const, label: "記録しない" }]), { action: "create", label: "新しく活動として記録する" }, { action: "existing", label: "記録済みの活動に付ける" }];
  const prepare = async (event: FormEvent) => {
    event.preventDefault();
    const chosen = activity();
    if (!chosen.ok) { setTimeErrors(chosen.errors); setProblem(chosen.message); return; }
    const result = await fresh.run(async () => {
      // A plan-derived draft previews against the plan version it was copied from; a newer plan is refused, never adopted silently.
      const productRefs = [...foodProductBasis(draft), ...foodActivityBasis(entry, chosen.value)];
      const outcome = await postJson<FoodPreview>("/api/lp2/food-preview", { ...foodCommandContent(draft), ...(chosen.value ? { activity: chosen.value } : {}), ...(entry ? { action: "correct", entry_id: entry.id, basis_refs: [entry.ref, ...productRefs] } : { action: "record", basis_refs: [...basisRefs.filter(r => r.id === draft.plan_id), ...productRefs] }) });
      if (outcome.kind !== "ok") throw new ReadFailure(outcome, "食事と在庫の影響");
      return outcome.data;
    });
    if (!result) return;
    if (result.ok) { setPreview(result.value); setProblem(""); } else setProblem(result.message);
  };
  const comparePlan = async () => {
    if (!plan) return;
    const result = await fresh.run(read => read<FoodEntry>(`/api/lp2/food?id=${encodeURIComponent(plan.id)}`, "最新の献立"));
    if (!result) return;
    if (result.ok) setLatestPlan(result.value); else setProblem(result.message);
  };
  // 差分だけ (#218): the plan link, nutrition and note behind 「詳しく入力」; the plan link keeps its place at 詳しく.
  const folded = useDepthFolded("food");
  const planField = (draft.kind === "cooking" || draft.kind === "intake") && <Field id="food-plan" label="実施した献立（任意）" hint="献立の予定日と実施日が違っても、日付から自動では結び付けません。"><select id="food-plan" value={draft.plan_id ?? ""} onChange={e => set({ plan_id: e.target.value || null })}><option value="">献立と結び付けない</option>{draft.plan_id && !templates.items.some(item => item.id === draft.plan_id) && <option value={draft.plan_id}>{entry?.plan?.title ?? "選択済みの献立"}</option>}{templates.items.filter(item => item.kind === "plan").map(item => <option key={item.id} value={item.id}>{item.title}（{item.occurred_on ?? "日付不明"}）</option>)}</select></Field>;
  const stockEditor = (role: "ingredients" | "outputs", label: string) => <StockRows label={label} rows={draft[role]} products={products.items} disabled={busy || !!preview || completed} onChange={rows => set({ [role]: rows })} />;
  return <section className="lp2-card lp2-stack" aria-label="食事を入力"><h2>{entry ? "訂正" : `${foodLabels[draft.kind]}を記録`}</h2>
    {entry && <CorrectionEvidence recordId={entry.id} />}
    {!completed && <form className="lp2-stack" onSubmit={prepare}><fieldset className="lp2-food-fieldset lp2-stack" disabled={busy || !!preview}>
      <div className="lp2-row"><Field id="food-kind" label="記録の種類"><select id="food-kind" disabled={!!entry} value={draft.kind} onChange={e => set(emptyFood(draft.occurred_on ?? "", e.target.value as FoodKind))}>{foodKinds.map(kind => <option key={kind} value={kind}>{foodLabels[kind]}</option>)}</select></Field><Field id="food-date" label="日付（不明なら空欄）"><input id="food-date" type="date" required={draft.kind === "plan"} value={draft.occurred_on ?? ""} onChange={e => set({ occurred_on: e.target.value || null })} /></Field></div>
      <Field id="food-title" label="食事・料理の名前"><input id="food-title" required maxLength={500} value={draft.title} onChange={e => set({ title: e.target.value })} /></Field>
      {draft.recipe_id && <p className="lp2-hint">採用中のレシピ・定番：{templates.items.find(item => item.id === draft.recipe_id)?.title ?? entry?.recipe_snapshot?.title ?? "選択済み"}（版 {draft.recipe_revision ?? entry?.recipe_snapshot?.revision ?? "不明"}）<button type="button" className="lp2-button lp2-quiet" onClick={() => set({ recipe_id: null, recipe_revision: null })}>採用を外す</button></p>}
      {draft.kind !== "recipe" && <details><summary>レシピ・定番を使う</summary><p className="lp2-hint">材料・出来上がり・栄養を写し、採用した版を記録します。在庫との前後関係は未確定に戻します。</p><PagedState list={templates} noun="レシピと定番" /><div className="lp2-actions">{templates.items.filter(item => ["recipe", "preset"].includes(item.kind) && item.id !== entry?.id).map(item => <button type="button" className="lp2-button" key={item.id} onClick={() => set({ ...fromTemplate(item, draft.kind, draft.occurred_on), plan_id: draft.plan_id })}>{foodLabels[item.kind]}「{item.title}」（版 {item.ref.revision}）を採用</button>)}</div><PagedFooter list={templates} noun="レシピと定番" unit="件" /></details>}
      {!folded && planField}
      {timedFood(draft.kind) && <fieldset className="lp2-fieldset lp2-stack lp2-stack-tight" data-testid="food-time">
        <legend>時間の記録</legend>
        <p className="lp2-hint">かかった時間は活動として一度だけ記録し、この食事の記録はその活動を参照します。</p>
        <div className="lp2-segmented">{timeOptions.map(option => <label key={option.action} htmlFor={`food-time-${option.action}`}><input id={`food-time-${option.action}`} type="radio" name="food-time" checked={timing.action === option.action} onChange={() => setTime({ ...timing, action: option.action })} /><span>{option.label}</span></label>)}</div>
        {timing.action === "keep" && entry?.activity && <p className="lp2-hint">今の時間の記録：{foodTimeText(entry.activity)}。活動の題名や時間は、活動の記録から訂正します。</p>}
        {timing.action === "unlink" && <p className="lp2-hint">活動は記録として残り、時間の集計にも残ります。この食事の記録からの参照だけを外します。</p>}
        {timing.action === "create" && <div className="lp2-stack lp2-stack-tight" data-testid="food-time-new">
          <TimeFields id="food-time" draft={timing.time} onChange={time => setTime({ ...timing, time })} modes={["duration", "interval", "unknown"]} errors={timeErrors} />
          <Field id="food-time-title" label="活動の名前（任意）" hint={`空欄なら「${draft.title || "食事・料理の名前"}」で記録します。`}><input id="food-time-title" maxLength={500} value={timing.title} onChange={e => setTime({ ...timing, title: e.target.value })} /></Field>
        </div>}
        {timing.action === "existing" && <ActivityPicker id="food-existing" selected={timing.existing} onChange={existing => setTime({ ...timing, existing })} tz={view.tz} around={draft.occurred_on ?? ""}
          hint="記録済みの汎用の活動に、この食事の時間を付けます。活動の題名・時間・ほかの領域は変えません（食事の領域がなければ加えます）。時間は活動の記録として一度だけ数えます。" />}
      </fieldset>}
      <PagedState list={products} noun="品目" /><PagedFooter list={products} noun="品目" unit="件" /><Link href="/manage/inventory">品目・作り置きを登録する</Link>
      {draft.kind !== "intake" && <>{stockEditor("ingredients", "材料")}{stockEditor("outputs", "出来上がり品")}</>}
      {["intake", "cooking", "preset"].includes(draft.kind) && <section className="lp2-stack"><h3>食べた内容</h3>{draft.items.map((item, index) => <IntakeRow key={index} item={item} index={index} products={products.items} cookings={templates.items.filter(item => item.kind === "cooking")} disabled={busy || !!preview} onChange={item => set({ items: draft.items.map((old, i) => i === index ? item : old) })} remove={() => set({ items: draft.items.filter((_, i) => i !== index) })} />)}<div className="lp2-actions"><button className="lp2-button" type="button" onClick={() => set({ items: [...draft.items, { ...blankStock(), kind: "stock" }] })}>在庫から食べたものを追加</button><button className="lp2-button" type="button" onClick={() => set({ items: [...draft.items, { kind: "external", description: "", quantity: null, unit: null }] })}>外食・在庫にしない惣菜を追加</button></div></section>}
      <DepthDetails area="food" filled={!!initial.plan_id || !!initial.nutrition || !!initial.note.trim()}>
        {folded && planField}
        <details><summary>栄養を記録する（任意）</summary><NutritionEditor value={draft.nutrition} onChange={nutrition => set({ nutrition })} /></details>
        <Field id="food-note" label="メモ（任意）"><textarea id="food-note" maxLength={10000} value={draft.note} onChange={e => set({ note: e.target.value })} /></Field>
      </DepthDetails>
    </fieldset>{!preview && <button type="submit" className="lp2-button lp2-primary" disabled={busy}>在庫への影響を確認</button>}</form>}
    {problem && <p role="alert" className="lp2-notice lp2-warn">{problem}</p>}
    {plan && problem && !latestPlan && <button type="button" className="lp2-button" disabled={busy} onClick={() => void comparePlan()}>入力を残して、最新の献立と比べる</button>}
    {plan && latestPlan && <section className="lp2-notice lp2-stack" aria-label="最新の献立との違い" data-testid="food-plan-rebase"><h3>入力のもとにした献立と最新の献立</h3>
      <p>版 {plan.revision} → 版 {latestPlan.ref.revision}{latestPlan.status === "active" ? "" : "（取消済み）"}</p>
      <p>最新：{latestPlan.title} ／ {latestPlan.occurred_on ?? "日付不明"} ／ 材料 {latestPlan.ingredients.length}件{latestPlan.recipe_snapshot ? ` ／ レシピ「${latestPlan.recipe_snapshot.title}」版 ${latestPlan.recipe_snapshot.revision}` : ""}</p>
      <p className="lp2-hint">入力した内容は変えません。最新の献立を確認したうえで、その版の実施として続けるかを選んでください。</p>
      {latestPlan.status === "active" && <button type="button" className="lp2-button" disabled={busy} onClick={() => { setBasisRefs(refs => [...refs.filter(r => r.id !== plan.id), latestPlan.ref]); setLatestPlan(null); setProblem(""); command.reset(); }}>最新の献立（版 {latestPlan.ref.revision}）の実施として続ける</button>}
      <button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => setLatestPlan(null)}>比較を閉じる</button></section>}
    {preview && !completed && <div className="lp2-notice lp2-stack"><h3 tabIndex={-1}>保存する内容</h3><p>{draft.title} ／ {draft.occurred_on ?? "日付不明"} ／ {foodLabels[draft.kind]}</p><p>在庫の出入り {preview.consequences.movement_count}件をまとめて保存します。調理は材料を使い出来上がりを入れ、摂取は食べた品目だけを使います。</p>{entry && preview.consequences.movement_count > 0 && <p className="lp2-hint">訂正すると、元の在庫の出入りを取り消して新しい内容に置き換えます。元の版は履歴に残ります。</p>}
      {timedFood(draft.kind) && <DiffTable rows={[foodTimeRow(entry, timing, draft.title)]} caption="時間の記録" />}
      <FoodImpacts preview={preview} link={link} />
      {!preview.blocking && <button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={() => { const chosen = activity(); void command.send(entry ? "food.correct" : "food.record", operation_key => ({ ...foodCommandContent(draft), ...(chosen.ok && chosen.value ? { activity: chosen.value } : {}), operation_key, expected_revisions: preview.refs, ...(entry ? { entry_id: entry.id, impact_acknowledgement: preview.acknowledgement } : {}) }), onDone); }}>{preview.acknowledgement ? "在庫への影響を確認したうえで保存" : "確認した内容で保存"}</button>}<button type="button" className="lp2-button" disabled={busy} onClick={() => setPreview(null)}>戻って編集</button></div>}
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} onReload={() => setPreview(null)} success="食事を保存しました。履歴と在庫から同じ記録を確認できます。" />
    <button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => { if (completed || !dirty || window.confirm("入力した内容を破棄して閉じますか？")) close(); }}>{completed ? "閉じる" : "入力を閉じる"}</button>
  </section>;
}

function StockRows({ rows, label, products, disabled, onChange }: { rows: StockInput[]; label: string; products: ProductDto[]; disabled: boolean; onChange(rows: StockInput[]): void }) {
  return <section className="lp2-stack"><h3>{label}</h3>{rows.map((row, index) => <fieldset className="lp2-food-item lp2-stack" key={index} disabled={disabled}><legend>{label} {index + 1}</legend><StockFields row={row} index={`${label}-${index}`} products={products} prepared={label === "出来上がり品"} onChange={row => onChange(rows.map((old, i) => i === index ? row : old))} /><button type="button" className="lp2-button lp2-quiet" onClick={() => onChange(rows.filter((_, i) => i !== index))}>この{label}を外す</button></fieldset>)}<button type="button" className="lp2-button" disabled={disabled} onClick={() => onChange([...rows, blankStock()])}>{label}を追加</button></section>;
}

/** extra: more of the row's other fields, folded with the position at 差分だけ (#218). */
function StockFields({ row, index, products, prepared, onChange, extra }: { row: StockInput; index: string; products: ProductDto[]; prepared?: boolean; onChange(row: StockInput): void; extra?: ReactNode }) {
  const choose = (id: string) => {
    const product = products.find(product => product.id === id);
    onChange(product ? { ...selectStockProduct(row, product), position: { kind: "unresolved" } } : { ...blankStock(), quantity: row.quantity });
  };
  return <><div className="lp2-row"><Field id={`food-product-${index}`} label="品目"><select id={`food-product-${index}`} required value={row.product_id} onChange={e => choose(e.target.value)}><option value="">品目を選ぶ</option>{row.product_id && !products.some(p => p.id === row.product_id) && <option value={row.product_id}>選択済みの品目（詳細は在庫で確認）</option>}{products.filter(product => product.product_kind !== "durable" && (!prepared || product.product_kind === "prepared")).map(product => <option key={product.id} value={product.id}>{productChoiceLabel(product)}</option>)}</select></Field><Field id={`food-quantity-${index}`} label="数量（不明なら空欄）"><input id={`food-quantity-${index}`} type="number" min="0.000001" max="1000000000" step="0.000001" value={row.quantity ?? ""} onChange={e => onChange({ ...row, quantity: nullableNumber(e.target.value) })} /></Field></div>{row.product_id && <ProductBasis key={`${row.product_id}/${row.product_basis?.ref.revision ?? "unknown"}`} row={row} onChange={onChange} />}<DepthDetails area="food" filled={row.position.kind !== "unresolved"}><PositionField row={row} index={index} onChange={onChange} />{extra}</DepthDetails></>;
}

function PositionField({ row, index, onChange }: { row: StockInput; index: string; onChange(row: StockInput): void }) {
  const load = useLoad<{ projection: { base: { observation_id: string | null } | null } }>(row.product_id ? `/api/lp2/inventory?id=${row.product_id}` : null);
  const base = load.current?.kind === "ok" ? load.current.data.projection.base?.observation_id : null;
  const selectedAnchor = row.position.kind === "after_observation" ? row.position.observation_id : null;
  return <Field id={`food-position-${index}`} label="残量確認との前後関係" hint="日付だけからは判断しません。判断できないときは未確定のまま残します。"><select id={`food-position-${index}`} value={row.position.kind === "after_observation" ? row.position.observation_id : row.position.kind} onChange={e => onChange({ ...row, position: ["before_first", "unresolved"].includes(e.target.value) ? { kind: e.target.value as "before_first" | "unresolved" } : { kind: "after_observation", observation_id: e.target.value } })}><option value="unresolved">未確定</option><option value="before_first">最初の残量確認より前</option>{base && <option value={base}>表示された最新の残量確認より後</option>}{selectedAnchor && selectedAnchor !== base && <option value={selectedAnchor}>元の残量確認より後（訂正前の関係を保持）</option>}</select></Field>;
}

function IntakeRow({ item, index, products, cookings, disabled, onChange, remove }: { item: IntakeInput; index: number; products: ProductDto[]; cookings: FoodEntry[]; disabled: boolean; onChange(item: IntakeInput): void; remove(): void }) {
  return <fieldset className="lp2-food-item lp2-stack" disabled={disabled}><legend>摂取 {index + 1} · {item.kind === "stock" ? "在庫から" : "外食・惣菜"}</legend>{item.kind === "stock" ? <><StockFields row={item} index={`intake-${index}`} products={products} onChange={row => onChange({ ...item, ...row })} extra={<Field id={`food-cooking-${index}`} label="どの調理から食べたか（任意）"><select id={`food-cooking-${index}`} value={item.cooking_id ?? ""} onChange={e => onChange({ ...item, cooking_id: e.target.value || null })}><option value="">指定しない／今回の調理</option>{cookings.map(entry => <option key={entry.id} value={entry.id}>{entry.title} · {entry.occurred_on ?? "日付不明"}</option>)}</select></Field>} /></> : <><Field id={`food-description-${index}`} label="食べた内容"><input id={`food-description-${index}`} required value={item.description} onChange={e => onChange({ ...item, description: e.target.value })} /></Field><div className="lp2-row"><Field id={`food-external-quantity-${index}`} label="摂取量（任意）"><input id={`food-external-quantity-${index}`} type="number" min="0.000001" step="0.000001" value={item.quantity ?? ""} onChange={e => onChange({ ...item, quantity: nullableNumber(e.target.value) })} /></Field><Field id={`food-unit-${index}`} label="単位（任意）"><input id={`food-unit-${index}`} value={item.unit ?? ""} onChange={e => onChange({ ...item, unit: e.target.value || null })} /></Field></div></>}<button type="button" className="lp2-button lp2-quiet" onClick={remove}>この摂取を外す</button></fieldset>;
}

function NutritionEditor({ value, onChange }: { value: Nutrition | null; onChange(value: Nutrition | null): void }) {
  if (!value) return <p><button type="button" className="lp2-button" onClick={() => onChange({ basis_quantity: 1, basis_unit: "食", source: "", certainty: "label", energy_kcal: null, protein_g: null, fat_g: null, carbohydrate_g: null })}>栄養の出典と値を入力</button></p>;
  const set = (patch: Partial<Nutrition>) => onChange({ ...value, ...patch });
  return <div className="lp2-stack"><div className="lp2-row"><Field id="food-nutrition-basis" label="基準量"><input id="food-nutrition-basis" type="number" required min="0.000001" step="0.000001" value={value.basis_quantity} onChange={e => set({ basis_quantity: Number(e.target.value) })} /></Field><Field id="food-nutrition-unit" label="基準の単位"><input id="food-nutrition-unit" required value={value.basis_unit} onChange={e => set({ basis_unit: e.target.value })} /></Field></div><Field id="food-nutrition-source" label="栄養の出典"><input id="food-nutrition-source" required maxLength={500} value={value.source} onChange={e => set({ source: e.target.value })} /></Field><Field id="food-nutrition-certainty" label="値の確かさ"><select id="food-nutrition-certainty" value={value.certainty} onChange={e => set({ certainty: e.target.value as Nutrition["certainty"] })}><option value="label">表示値</option><option value="estimated">推定</option><option value="measured">計測値</option></select></Field><div className="lp2-row">{Object.entries(nutrientLabels).map(([key, label]) => <Field key={key} id={`food-nutrition-${key}`} label={label}><input id={`food-nutrition-${key}`} type="number" min="0" step="0.000001" value={value[key as keyof typeof nutrientLabels] ?? ""} onChange={e => set({ [key]: nullableNumber(e.target.value) })} /></Field>)}</div><p className="lp2-hint">空欄は不明です。摂取と基準の単位が異なり換算根拠がない場合は、集計に足しません。</p><button type="button" className="lp2-button" onClick={() => onChange(null)}>栄養入力を外す</button></div>;
}
