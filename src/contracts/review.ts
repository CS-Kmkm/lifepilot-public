import { contractStates, managementStates, paymentKinds, subscriptionBill } from "./subscriptions";
import type { AppSnapshot, JournalEntry, Task } from "./domain";
import { nutritionRange, summarizeNutrition, validNutritionAnchor } from "./nutrition";
import { localDate } from "../modules/rules/time";
import { isActiveProduct, isActual, needsStockCheck, paymentIndex, spending, stockDescription, transactionKinds, type Expense } from "./lifestyle";
import { paymentProgress } from "./payments";

type ReviewState = AppSnapshot["state"];
export const searchDomains = { subscription: "定期の支払", inbox: "メモ", task: "タスク", availability: "時間・予定", meal: "食事", stock: "在庫", shopping: "買い物", expense: "支出", cooking: "調理", procedure: "手続き" } as const;
export type SearchDomain = keyof typeof searchDomains;
export const dateBases = { domain: "領域の基準日", actual: "実績日", planned: "予定日", recorded: "記録・確認日", deadline: "期限日" } as const;
export type DateBasis = keyof typeof dateBases;
export interface SearchFilter { start: string; end: string; domains: SearchDomain[]; basis: DateBasis; include_undated: boolean; query: string; offset?: number; limit?: number; }
export interface RecordLink { domain: SearchDomain; id: string; label: string; }
export interface SearchRecord { domain: SearchDomain; id: string; title: string; date: string | null; date_basis: string; state: string; source: string; facts: string[]; links: RecordLink[]; corrections: { id: string; at: string; kind: string; undone: boolean; before: string; current_version: number | null }[]; }
const date = (value: string | null | undefined, zone: string) => value ? localDate(new Date(value), zone) : null;
const currentTask = (t: Task) => t.state === "unscheduled" || t.state === "scheduled";
const rangeContains = (value: string | null, start: string, end: string) => value !== null && value >= start && value <= end;
const money = (value: number) => `${value.toLocaleString("ja-JP")}円`;
const paymentStates = { open: "未払", partial: "一部支払", settled: "充当済み", manually_settled: "手動精算済み", cancelled: "取消", legacy_zero: "旧0円予定" } as const;
const settledLabels = { expense: "paid", income: "受取済み", refund: "返金済み", transfer: "振替済み" } as const;
/** Ledger state as the finance views define it: only paid and confirmed rows are actuals. */
const ledgerState = (e: Expense) => e.status === "cancelled" ? "cancelled" : e.status === "planned" ? "planned" : isActual(e) ? settledLabels[e.kind ?? "expense"] : "未確認";
function deletedSet(state: ReviewState) { return new Set([...state.deleted_ids, ...[...state.inbox, ...state.tasks].filter(i => i.deleted_at).map(i => i.id)]); }
function visibleHistory(entry: JournalEntry, deleted: Set<string>) {
  return !deleted.has(entry.id) && !entry.refs.some(ref => deleted.has(ref.slice(ref.indexOf(":") + 1))) && !Object.values(entry.before).some(item => item &&
    (deleted.has(item.id) || ("task_id" in item && !!item.task_id && deleted.has(item.task_id)) || ("inbox_id" in item && !!item.inbox_id && deleted.has(item.inbox_id)) || ("routine_id" in item && !!item.routine_id && deleted.has(item.routine_id)) ||
    ("prerequisite_ids" in item && !!item.prerequisite_ids?.some(id => deleted.has(id))) || ("task_ids" in item && item.task_ids.some(id => deleted.has(id)))));
}

/** Resolve selected records directly from the current public state; never search secrets or deleted payloads. */
export function searchRecords(state: ReviewState, filter: SearchFilter, reference?: Pick<RecordLink, "domain" | "id">) {
  if (!validNutritionAnchor(filter.start) || !validNutritionAnchor(filter.end) || filter.end < filter.start || (Date.parse(filter.end) - Date.parse(filter.start)) / 86400000 > 365)
    throw new Error("検索期間は366日以内で指定してください。");
  if (!Object.hasOwn(dateBases, filter.basis) || filter.domains.some(d => !Object.hasOwn(searchDomains, d)) || filter.query.length > 200 || !Number.isInteger(filter.offset ?? 0) || (filter.offset ?? 0) < 0 || (filter.offset ?? 0) > 1000000)
    throw new Error("検索条件を確認してください。");
  const deleted = deletedSet(state), zone = state.timezone;
  const offset = filter.offset ?? 0, limit = Math.max(1, Math.min(100, Number.isInteger(filter.limit) ? filter.limit! : 50));
  type Candidate = Omit<SearchRecord, "corrections"> & { version: number | null };
  const records: Candidate[] = [], capacity = offset + limit;
  let total = 0;
  const query = filter.query.toLocaleLowerCase("ja-JP");
  const compare = (a: Candidate, b: Candidate) => (b.date ?? "").localeCompare(a.date ?? "") || a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id);
  const selected = (domain: SearchDomain, id: string, day: string | null) => !deleted.has(id) && (reference ? domain === reference.domain && id === reference.id : day ? rangeContains(day, filter.start, filter.end) : filter.include_undated);
  const inbox = state.inbox.filter(i => !deleted.has(i.id)), tasks = state.tasks.filter(t => !deleted.has(t.id)), life = state.lifestyle;
  const inboxIds = new Set(inbox.map(i => i.id)), taskIds = new Set(tasks.map(t => t.id));
  const productById = new Map(life.products.filter(p => !deleted.has(p.id)).map(p => [p.id, p]));
  const expenseById = new Map(life.expenses.filter(e => !deleted.has(e.id)).map(e => [e.id, e]));
  const shoppingIds = new Set(life.shopping.filter(s => !deleted.has(s.id)).map(s => s.id));
  const mealById = new Map(life.meals.filter(m => !deleted.has(m.id)).map(m => [m.id, m]));
  const cookingById = new Map((life.cooking ?? []).filter(c => !deleted.has(c.id)).map(c => [c.id, c]));
  const mealsByExpense = new Map<string, typeof life.meals>();
  for (const meal of mealById.values()) if (meal.expense_id) { const list = mealsByExpense.get(meal.expense_id) ?? []; list.push(meal); mealsByExpense.set(meal.expense_id, list); }
  const eventsByProduct = new Map<string, typeof life.stock_events>();
  if (filter.domains.includes("stock")) for (const event of life.stock_events) if (productById.has(event.product_id) && !deleted.has(event.id) && (!event.ref || !deleted.has(event.ref))) {
    const list = eventsByProduct.get(event.product_id) ?? []; list.push(event); eventsByProduct.set(event.product_id, list);
  }
  const add = (record: Omit<SearchRecord, "corrections">, version: number | null = null, historyMatches = false) => {
    if (!selected(record.domain, record.id, record.date)) return;
    if (!reference && query && !historyMatches && !`${record.title} ${record.source} ${record.facts.join(" ")}`.toLocaleLowerCase("ja-JP").includes(query)) return;
    total++;
    // Keep only the requested prefix in a worst-first heap; do not sort/materialize every matching row.
    const candidate = { ...record, version };
    if (records.length < capacity) {
      records.push(candidate);
      for (let child = records.length - 1; child > 0;) {
        const parent = Math.floor((child - 1) / 2);
        if (compare(records[child], records[parent]) <= 0) break;
        [records[child], records[parent]] = [records[parent], records[child]]; child = parent;
      }
    } else if (compare(candidate, records[0]) < 0) {
      records[0] = candidate;
      for (let parent = 0;;) {
        let child = parent * 2 + 1;
        if (child >= records.length) break;
        if (child + 1 < records.length && compare(records[child + 1], records[child]) > 0) child++;
        if (compare(records[child], records[parent]) <= 0) break;
        [records[child], records[parent]] = [records[parent], records[child]]; parent = child;
      }
    }
  };
  const link = (domain: SearchDomain, id: string | null | undefined, label: string): RecordLink[] => id && !deleted.has(id) ? [{ domain, id, label }] : [];
  const stockReference = (ref: string | null) => ref && mealById.has(ref) ? link("meal", ref, "入出庫に関連する食事") : ref && shoppingIds.has(ref) ? link("shopping", ref, "入出庫に関連する買い物") : ref && cookingById.has(ref) ? link("cooking", ref, "入出庫に関連する調理") : [];
  if (filter.domains.includes("cooking")) for (const c of cookingById.values()) add({ domain: "cooking", id: c.id, title: c.title,
    date: filter.basis === "domain" || filter.basis === "actual" ? c.date : null, date_basis: filter.basis === "domain" || filter.basis === "actual" ? "調理日" : "選択した基準の該当日付なし",
    state: "調理済み", source: "本人入力・調理在庫", facts: [`調理日 ${c.date}`, `出来上がり ${c.quantity}${productById.get(c.output_id)?.unit ?? "単位不明"}`, `版 ${c.version}`],
    links: [...(productById.has(c.output_id) ? link("stock", c.output_id, "調理済み品") : []), ...c.consumption.flatMap(i => productById.has(i.product_id) ? link("stock", i.product_id, `材料 ${i.quantity}`) : [])] }, c.version);
  const procedureLabels = { preparing: "準備中", submitted: "提出済み", waiting: "返答待ち", returned: "差し戻し", confirmed: "確認済み" };
  if (filter.domains.includes("procedure")) for (const p of state.procedures ?? []) if (!p.deleted_at && !deleted.has(p.id)) {
    const deadline = p.deadline.kind === "date" ? p.deadline.value : p.deadline.kind === "instant" ? date(p.deadline.value, p.deadline_timezone) : null;
    // Actual = when it most recently became confirmed (start of the trailing confirmed run); later notes while confirmed do not move it.
    let confirmedFrom = p.state === "confirmed" ? p.events.length : -1;
    while (confirmedFrom > 0 && p.events[confirmedFrom - 1].state === "confirmed") confirmedFrom--;
    const recorded = date(p.events.at(-1)?.at, zone), actual = date(p.events[confirmedFrom]?.at, zone);
    const day = filter.basis === "deadline" ? deadline : filter.basis === "recorded" ? recorded : filter.basis === "actual" ? actual : filter.basis === "domain" ? deadline ?? recorded : null;
    if (!selected("procedure", p.id, day)) continue;
    const historyFact = (e: typeof p.events[number]) => `${e.at}・${procedureLabels[e.state]}・${e.note ?? "備考なし"}・次の行動 ${e.next_action ?? "未記録"}`;
    // Lists retain a bounded summary; only an explicitly selected detail expands the full history.
    const events = reference ? p.events : p.events.slice(-20);
    const historyMatches = !!query && !reference && p.events.some(e => historyFact(e).toLocaleLowerCase("ja-JP").includes(query));
    add({ domain: "procedure", id: p.id, title: p.title, date: day, date_basis: filter.basis === "deadline" ? deadline ? "手続きの期限日" : "選択した基準の該当日付なし" : filter.basis === "domain" && deadline ? "手続きの期限日" : filter.basis === "recorded" || filter.basis === "domain" ? "最新の状態記録日" : filter.basis === "actual" ? "確認済み状態の記録日" : "行動予定日は未保存",
      state: procedureLabels[p.state], source: p.guidance_source || "本人入力・案内元未記録", facts: [`期限 ${deadline ?? (p.deadline.kind === "unknown" ? "不明" : "未設定")}`, `期限の根拠 ${p.deadline_evidence ?? "未記録"}`, `必要書類 ${p.required_documents ?? "未記録"}`, `次の行動 ${p.next_action ?? "未記録"}`, `相手側の状況 ${p.counterpart_status === "unknown" ? "不明" : p.counterpart_status === "received" ? "受付済み" : "確認済み"}`, `版 ${p.version}`,
        ...(!reference && p.events.length > 20 ? ["状態履歴は最新20件を表示。全履歴は詳細で確認できます。"] : []), ...events.map(historyFact)], links: p.task_ids.flatMap(id => taskIds.has(id) ? link("task", id, "関連タスク") : []) }, p.version, historyMatches);
  }
  if (filter.domains.includes("subscription")) for (const s of life.subscriptions ?? []) {
    const t = s.terms, bill = subscriptionBill(life, s), historyFact = (e: typeof s.events[number]) => `${date(e.at, zone)} ${e.reason}`;
    // Like procedures: list rows keep the latest 20 events, but a keyword still matches the whole history.
    const historyMatches = !!query && !reference && s.events.some(e => historyFact(e).toLocaleLowerCase("ja-JP").includes(query));
    const day = filter.basis === "deadline" ? t.notice_on : filter.basis === "recorded" ? t.confirmed_on : filter.basis === "domain" || filter.basis === "planned" ? t.billing_on : null;
    add({ domain: "subscription", id: s.id, title: t.name, date: day, date_basis: filter.basis === "deadline" ? "解約申出期限" : filter.basis === "recorded" ? "条件の本人確認日" : filter.basis === "actual" ? "支払実績は支出の記録で確認" : "次回請求日", state: `${contractStates[t.contract_state]}・${managementStates[t.management_state]}`, source: t.evidence || "未確認", facts: [`種類 ${paymentKinds[t.kind ?? "subscription"]}${t.variable ? "（額が変わる）" : ""}`, `料金 ${t.amount ?? "不明"} ${t.currency}`, `請求 ${bill.state}`, `更新 ${t.renewal_on ?? "不明"}`, `終了 ${t.ends_on ?? "不明"}`, ...(!reference && s.events.length > 20 ? ["条件履歴は最新20件を表示。全履歴は詳細で確認できます。"] : []), ...(reference ? s.events : s.events.slice(-20)).map(historyFact)], links: [...link("expense", s.cycle.plan_id, "次回支払予定"), ...link("task", s.preparation_task_id, "解約準備")] }, s.version, historyMatches);
  }
  if (filter.domains.includes("inbox")) for (const i of inbox) {
    const basis = filter.basis === "actual" ? "観測日" : filter.basis === "domain" || filter.basis === "recorded" ? "保存日" : "該当する日付なし";
    add({ domain: "inbox", id: i.id, title: i.raw_text, date: basis === "観測日" ? date(i.observed_at, zone) : basis === "保存日" ? date(i.captured_at, zone) : null, date_basis: basis, state: i.status, source: i.source,
      facts: [`保存 ${i.captured_at}`, `観測 ${i.observed_at ?? "不明"}`, `版 ${i.version}`], links: i.task_id && taskIds.has(i.task_id) ? link("task", i.task_id, "整理したタスク") : [] }, i.version);
  }
  if (filter.domains.includes("task")) for (const t of tasks) {
    const deadline = t.deadline.kind === "date" ? t.deadline.value : t.deadline.kind === "instant" ? date(t.deadline.value, zone) : null;
    const planned = t.intended_on ?? date(t.planned_start, zone), actual = date(t.completed_at, zone);
    const basis = filter.basis === "domain" ? planned ? "行動予定日" : actual ? "完了日" : deadline ? "期限日" : "日付不明" : filter.basis === "planned" ? "行動予定日" : filter.basis === "actual" ? "完了日" : filter.basis === "deadline" ? "期限日" : "作成日は未保存";
    add({ domain: "task", id: t.id, title: t.title, date: filter.basis === "domain" ? planned ?? actual ?? deadline : filter.basis === "planned" ? planned : filter.basis === "actual" ? actual : filter.basis === "deadline" ? deadline : null,
      date_basis: basis, state: t.state, source: t.routine_id ? "ルーティン" : t.inbox_id && inboxIds.has(t.inbox_id) ? "メモから整理" : "本人入力（保存経路の詳細は未保存）",
      facts: [`予定日 ${t.intended_on ?? "未設定"}`, `時間 ${t.planned_start ?? "未設定"}〜${t.planned_end ?? "未設定"}`, `完了 ${t.completed_at ?? "未記録"}`, `期限 ${deadline ?? (t.deadline.kind === "unknown" ? "不明" : "未設定")}`, `所要 ${t.duration_minutes ?? "不明"}分・準備 ${t.preparation_minutes ?? "不明"}分`, `版 ${t.version}`],
      links: t.inbox_id && inboxIds.has(t.inbox_id) ? link("inbox", t.inbox_id, "元メモ") : [] }, t.version);
  }
  if (filter.domains.includes("meal")) for (const m of life.meals) add({ domain: "meal", id: m.id, title: m.title,
    date: filter.basis === "domain" || filter.basis === "actual" && m.status === "eaten" || filter.basis === "planned" && m.status === "planned" ? m.date : null,
    date_basis: filter.basis === "deadline" ? "選択した基準の該当日付なし" : filter.basis === "recorded" ? "作成日は未保存" : filter.basis === "actual" ? "摂取日（実績のみ）" : filter.basis === "planned" ? "食事予定日（予定のみ）" : "食事日",
    state: m.status, source: `本人入力・調達 ${m.source}・栄養根拠 ${m.nutrition.basis || "未記録"}`, facts: [`食事日 ${m.date}・${m.slot}`, `版 ${m.version}`, ...summarizeNutrition([m], nutritionRange(m.date, "day")).values.map(n => `${n.label} ${n.total === null ? "不明" : `${n.total}${n.unit}`}`)],
    links: [...(m.expense_id && expenseById.has(m.expense_id) ? link("expense", m.expense_id, "関連支出") : []), ...link("expense", m.payment_plan_id, "支払予定"), ...m.consumption.flatMap(c => link("stock", c.product_id, `消費 ${c.quantity}`))] }, m.version);
  const matchesByActual = new Map<string, NonNullable<typeof life.payment_matches>>();
  for (const m of life.payment_matches ?? []) { const list = matchesByActual.get(m.transaction_id) ?? []; list.push(m); matchesByActual.set(m.transaction_id, list); }
  const refundsByOriginal = new Map<string, string[]>(), mealsByPlan = new Map<string, string[]>();
  for (const e of life.expenses) if (e.refund_of) { const list = refundsByOriginal.get(e.refund_of) ?? []; list.push(e.id); refundsByOriginal.set(e.refund_of, list); }
  for (const m of mealById.values()) if (m.payment_plan_id) { const list = mealsByPlan.get(m.payment_plan_id) ?? []; list.push(m.id); mealsByPlan.set(m.payment_plan_id, list); }
  if (filter.domains.includes("expense")) for (const e of life.expenses) add({ domain: "expense", id: e.id, title: e.title,
    date: filter.basis === "domain" || filter.basis === "actual" && isActual(e) || filter.basis === "planned" && e.status === "planned" ? e.date : null,
    date_basis: filter.basis === "deadline" ? "選択した基準の該当日付なし" : filter.basis === "recorded" ? "作成日は未保存" : filter.basis === "actual" ? "取引日（確認済み実績のみ）" : filter.basis === "planned" ? "支払予定日（予定のみ）" : "取引日", state: ledgerState(e),
    source: e.shopping_id ? "買い物と同時記録" : e.meal_id ? "食事と同時記録" : "本人入力（保存経路の詳細は未保存）", facts: [`種別 ${transactionKinds[e.kind ?? "expense"]}`, `取引日 ${e.date}`, `${money(e.amount)}・JPY`, `分類 ${e.category}・支払先 ${e.store || "未設定"}`, `確認 ${(e.confirmation ?? "confirmed") === "confirmed" ? "本人確認済み" : "未確認"}`, `版 ${e.version}`],
    links: [...(matchesByActual.get(e.id) ?? []).flatMap(m => link("expense", m.plan_id, `充当先の支払予定 ${money(m.amount)}`)), ...link("expense", e.refund_of, "返金元の取引"),
      ...(refundsByOriginal.get(e.id) ?? []).flatMap(id => link("expense", id, "この取引への返金")), ...(mealsByExpense.get(e.id) ?? (e.meal_id && mealById.has(e.meal_id) ? [mealById.get(e.meal_id)!] : [])).flatMap(m => link("meal", m.id, "関連食事")), ...(e.shopping_id && shoppingIds.has(e.shopping_id) ? link("shopping", e.shopping_id, "関連買い物") : [])] }, e.version);
  if (filter.domains.includes("expense")) {
    // Payment plans are obligations kept outside the actual ledger; search them by their due date.
    const index = paymentIndex(life);
    for (const p of life.payment_plans ?? []) {
      const progress = paymentProgress(life, p, index);
      add({ domain: "expense", id: p.id, title: p.title, date: filter.basis === "domain" || filter.basis === "planned" ? p.due_on : null,
        date_basis: filter.basis === "deadline" ? "選択した基準の該当日付なし" : filter.basis === "recorded" ? "作成日は未保存" : filter.basis === "actual" ? "支払予定は実績日なし（充当先の実績を参照）" : "支払予定日（予定のみ）",
        state: paymentStates[progress.state], source: `支払予定・出所 ${p.source || "未記録"}`,
        facts: [`支払予定日 ${p.due_on}`, `予定 ${money(p.amount)}・充当済み ${money(progress.paid)}・残額 ${money(Math.max(0, progress.remaining))}`, ...(p.settlement ? [`免除した不足額 ${money(p.settlement.shortfall)}・理由 ${p.settlement.reason}・精算記録 ${p.settlement.at}`] : []), `分類 ${p.category}・支払先 ${p.store || "未設定"}`, `版 ${p.version}`],
        links: [...(index.matchesByPlan.get(p.id) ?? []).flatMap(m => link("expense", m.transaction_id, `充当 ${money(m.amount)}`)), ...(mealsByPlan.get(p.id) ?? []).flatMap(id => link("meal", id, "この予定を持つ食事"))] }, p.version);
    }
  }
  if (filter.domains.includes("stock")) for (const p of life.products.filter(p => !deleted.has(p.id))) {
    const events = eventsByProduct.get(p.id) ?? [];
    const productDate = filter.basis === "domain" || filter.basis === "recorded" ? date(p.confirmed_at, zone) : filter.basis === "deadline" ? p.expiry : null;
    if (selected("stock", p.id, productDate)) add({ domain: "stock", id: p.id, title: p.name, date: productDate,
      date_basis: filter.basis === "deadline" ? "本人入力の期限" : filter.basis === "domain" || filter.basis === "recorded" ? "現在量の最終確認日（入出庫日は履歴参照）" : "選択した基準の該当日付なし", state: !isActiveProduct(p) ? "使用終了" : needsStockCheck(p) ? "量不明" : p.quantity === null ? "段階量確認済み" : "現在量確認済み", source: "本人入力・在庫履歴", facts: [`現在量 ${stockDescription(p)}`, `確認 ${p.confirmed_at}`, `期限 ${p.expiry ?? "不明"}`, `補充目安 ${p.threshold}${p.unit}`, `版 ${p.version}`,
        ...events.slice(-50).map(e => `${e.at}・${e.kind}・差分 ${e.delta ?? "不明"}・残量 ${e.balance ?? "不明"}${e.observation_id ? "・後の現在量確認を維持" : ""}`)],
      links: events.slice(-50).flatMap(e => stockReference(e.ref)).filter((l, i, a) => a.findIndex(v => v.domain === l.domain && v.id === l.id) === i) }, p.version);
    for (const e of events) {
      const eventDate = ["domain", "actual", "recorded"].includes(filter.basis) ? date(e.at, zone) : null;
      if (!selected("stock", e.id, eventDate)) continue;
      add({ domain: "stock", id: e.id, title: `${p.name}・入出庫 ${e.kind}`, date: eventDate, date_basis: ["domain", "actual", "recorded"].includes(filter.basis) ? "入出庫の保存日（過去の発生日は未保存）" : "選択した基準の該当日付なし", state: e.kind, source: "本人操作の在庫履歴",
      facts: [`保存 ${e.at}`, `差分 ${e.delta ?? "不明"}・残量 ${e.balance ?? "不明"}`, `記録量 ${e.quantity ?? "未保存"}${e.observation_id ? "・後の現在量確認を維持" : ""}`], links: [ ...link("stock", p.id, "商品・現在量"), ...stockReference(e.ref) ] });
    }
  }
  if (filter.domains.includes("shopping")) for (const s of life.shopping) {
    const p = productById.get(s.product_id), e = s.expense_id ? expenseById.get(s.expense_id) : undefined;
    add({ domain: "shopping", id: s.id, title: p?.name ?? "商品不明", date: filter.basis === "domain" || filter.basis === "actual" && s.status === "purchased" ? e?.date ?? null : null,
      date_basis: filter.basis === "domain" || filter.basis === "actual" ? "購入支出の日付（購入予定日は未保存）" : "選択した基準の該当日付なし", state: p && !isActiveProduct(p) && s.status === "needed" ? "購入予定（使用終了の商品）" : s.status, source: "本人入力・購入履歴",
      facts: [`購入量 ${s.quantity}${p?.unit ?? "単位不明"}`, `購入日 ${e?.date ?? "未記録"}`, ...(p && !isActiveProduct(p) ? ["商品 使用終了"] : []), `版 ${s.version}`], links: [...(p ? link("stock", p.id, "商品・入出庫履歴") : []), ...(e ? link("expense", e.id, "購入支出") : [])] }, s.version);
  }
  if (filter.domains.includes("availability")) {
    for (const b of state.calendar_blocks) add({ domain: "availability", id: b.id, title: b.title, date: filter.basis === "domain" || filter.basis === "planned" ? date(b.start, zone) : null, date_basis: filter.basis === "domain" || filter.basis === "planned" ? "固定・保護予定の開始日" : "選択した基準の該当日付なし", state: b.kind, source: "本人設定", facts: [`${b.start}〜${b.end}`, "実施・休息実績は未記録"], links: [] });
    for (const o of state.day_overrides) add({ domain: "availability", id: `day:${o.date}`, title: `${o.date}の利用可能枠`, date: filter.basis === "domain" || filter.basis === "planned" ? o.date : null, date_basis: filter.basis === "domain" || filter.basis === "planned" ? "日別設定の対象日" : "選択した基準の該当日付なし", state: "本人設定", source: "日別上書き", facts: o.windows.length ? o.windows.map(w => `${w.start}〜${w.end}・予備 ${w.reserve_minutes}分`) : ["本人が枠なしを指定"], links: [] });
    if (Object.keys(state.weekly_template.weekdays).length) add({ domain: "availability", id: "weekly-template", title: "週の利用可能枠", date: null, date_basis: "特定日なし", state: "本人設定", source: "週テンプレート", facts: Object.entries(state.weekly_template.weekdays).flatMap(([day, windows]) => windows.length ? windows.map(w => `曜日 ${day}・${w.start}〜${w.end}・予備 ${w.reserve_minutes}分`) : [`曜日 ${day}・枠なし`]), links: [] });
  }
  const historyByRef = new Map<string, JournalEntry[]>();
  for (const entry of state.journal) if (visibleHistory(entry, deleted)) for (const ref of entry.refs) { const list = historyByRef.get(ref) ?? []; list.push(entry); historyByRef.set(ref, list); }
  const entries = records.sort(compare).slice(offset, offset + limit).map(({ version, ...record }) => {
    const ref = `${record.domain}:${record.id}`;
    return { ...record, corrections: (historyByRef.get(ref) ?? []).map(j => {
      const before = j.before[ref];
      return { id: j.id, at: j.at, kind: j.kind, undone: j.undone, before: before ? "raw_text" in before ? before.raw_text : before.title : "新規作成", current_version: version };
    }) };
  });
  return { total, offset, limit, entries };
}
export function recordDetail(state: ReviewState, reference: Pick<RecordLink, "domain" | "id">): SearchRecord | null {
  return searchRecords(state, { start: "2026-01-01", end: "2026-01-01", domains: [reference.domain], basis: "domain", include_undated: true, query: "" }, reference).entries[0] ?? null;
}

export function reviewPeriod(state: ReviewState, anchor: string, period: "week" | "month") {
  const range = nutritionRange(anchor, period), deleted = deletedSet(state);
  const tasks = state.tasks.filter(t => !deleted.has(t.id)), inbox = state.inbox.filter(i => !deleted.has(i.id));
  const life = state.lifestyle;
  const expenses = life.expenses.filter(e => !deleted.has(e.id) && rangeContains(e.date, range.start, range.end));
  const boundedLife = { ...life, expenses };
  const summaries = [...new Set([range.start.slice(0, 7), range.end.slice(0, 7)])].map(month => spending(boundedLife, month));
  // Reuse the canonical finance aggregate for exact-range weeks, including month boundaries.
  const paid = summaries.flatMap(s => s.paid), planned = expenses.filter(e => e.status === "planned" && (e.kind ?? "expense") === "expense"), paidIds = new Set(paid.map(e => e.id));
  // Payment plans live outside the ledger; count only the unpaid remainder due inside this exact range.
  const index = paymentIndex(life), plans = (life.payment_plans ?? []).filter(p => !deleted.has(p.id) && !p.cancelled && !p.settlement && p.kind === "expense" && rangeContains(p.due_on, range.start, range.end))
    .map(plan => ({ plan, remaining: Math.max(0, paymentProgress(life, plan, index).remaining) })).filter(p => p.remaining > 0);
  const meals = life.meals.filter(m => !deleted.has(m.id));
  const activeProducts = new Set(life.products.filter(p => !deleted.has(p.id) && isActiveProduct(p)).map(p => p.id));
  const nutrition = summarizeNutrition(meals, range, life.nutrition_targets);
  const completed = tasks.filter(t => rangeContains(date(t.completed_at, state.timezone), range.start, range.end));
  const scheduled = tasks.filter(t => rangeContains(t.intended_on ?? date(t.planned_start, state.timezone), range.start, range.end));
  return { range, nutrition,
    task: { completed, scheduled, notDone: scheduled.filter(t => currentTask(t)), missed: scheduled.filter(t => t.state === "missed"), skipped: scheduled.filter(t => t.state === "skipped"), cancelled: scheduled.filter(t => t.state === "cancelled"), currentOutstanding: tasks.filter(currentTask), undatedOutstanding: tasks.filter(t => currentTask(t) && !t.intended_on && !t.planned_start) },
    inbox: { recorded: inbox.filter(i => rangeContains(date(i.captured_at, state.timezone), range.start, range.end)), currentUnorganized: inbox.filter(i => i.status === "open") },
    expense: { paid, planned, knownTotal: paid.length ? summaries.reduce((s, e) => s + e.total, 0) : null, knownFood: paid.length ? summaries.reduce((s, e) => s + e.food, 0) : null,
      plans, plannedTotal: planned.length || plans.length ? planned.reduce((s, e) => s + e.amount, 0) + plans.reduce((s, p) => s + p.remaining, 0) : null, unrecordedDays: range.days - new Set(paid.map(e => e.date)).size },
    stock: { unknownQuantity: life.products.filter(p => !deleted.has(p.id) && needsStockCheck(p)), unknownExpiry: life.products.filter(p => !deleted.has(p.id) && isActiveProduct(p) && p.expiry === null), events: life.stock_events.filter(e => !deleted.has(e.id) && !deleted.has(e.product_id) && (!e.ref || !deleted.has(e.ref)) && rangeContains(date(e.at, state.timezone), range.start, range.end)) },
    shopping: { currentNeeded: life.shopping.filter(s => !deleted.has(s.id) && s.status === "needed" && activeProducts.has(s.product_id)), purchased: life.shopping.filter(s => !deleted.has(s.id) && s.status === "purchased" && !!s.expense_id && paidIds.has(s.expense_id)) },
  };
}

export type ReviewChange =
  | { kind: "task.add"; payload: { title: string; intended_on: string | null; deadline: Task["deadline"]; duration_minutes: number | null; preparation_minutes: number | null; priority: number } }
  | { kind: "task.edit"; expected_version: number; payload: { id: string; intended_on?: string | null; planned_start?: string | null; planned_end?: string | null; duration_minutes?: number | null; preparation_minutes?: number | null } }
  | { kind: "budget.save"; payload: { month: string; total: number | null; food: number | null } };
