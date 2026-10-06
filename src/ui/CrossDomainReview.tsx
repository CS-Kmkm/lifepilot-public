"use client";

import { useState, type ReactNode } from "react";
import type { AppSnapshot, Task } from "../contracts/domain";
import { dateBases, recordDetail, reviewPeriod, searchDomains, searchRecords, type DateBasis, type RecordLink, type ReviewChange, type SearchDomain } from "../contracts/review";
import { validNutritionAnchor } from "../contracts/nutrition";
import { localInstant } from "../modules/rules/time";
import type { LifeCommand } from "./LifestylePages";

function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="lp-field"><span>{label}</span>{children}</label>; }
const money = (n: number | null) => n === null ? "記録不明" : `${n.toLocaleString("ja-JP")}円（記録分）`;
const labels: Record<string, string> = { open: "未整理", organized: "整理済み", archived: "アーカイブ", unscheduled: "未完了", scheduled: "時刻付き予定", completed: "完了", skipped: "見送り", missed: "未実施", cancelled: "取消", eaten: "食べた", planned: "予定", paid: "支払済み", needed: "購入予定", purchased: "購入済み", fixed: "固定予定", protected: "保護枠" };

export function CrossDomainSearch({ snapshot, openPage }: { snapshot: AppSnapshot; openPage: (domain: SearchDomain, date?: string) => void }) {
  const endDefault = snapshot.today.date, [start, setStart] = useState(`${endDefault.slice(0, 7)}-01`), [end, setEnd] = useState(endDefault);
  const [domains, setDomains] = useState<SearchDomain[]>(Object.keys(searchDomains) as SearchDomain[]), [basis, setBasis] = useState<DateBasis>("domain");
  const [undated, setUndated] = useState(false), [query, setQuery] = useState(""), [offset, setOffset] = useState(0), [selected, setSelected] = useState<Pick<RecordLink, "domain" | "id"> | null>(null);
  let result: ReturnType<typeof searchRecords> | null = null, error = "";
  try { result = searchRecords(snapshot.state, { start, end, domains, basis, include_undated: undated, query, offset, limit: 30 }); } catch (cause) { error = cause instanceof Error ? cause.message : "検索条件を確認してください。"; }
  const detail = selected ? recordDetail(snapshot.state, selected) : null;
  const reset = () => { setOffset(0); setSelected(null); };
  return <><section className="lp-panel lp-life-panel"><h2>横断検索</h2><p className="lp-muted">期間は366日以内。日付の意味と出所を各記録に表示します。作成日等が保存されていない記録は日付不明として扱います。</p><div className="lp-form-grid">
    <Field label="検索の開始日"><input required type="date" min="0001-01-01" max="9999-12-31" value={start} onChange={e => { setStart(e.target.value); reset(); }} /></Field>
    <Field label="検索の終了日"><input required type="date" min="0001-01-01" max="9999-12-31" value={end} onChange={e => { setEnd(e.target.value); reset(); }} /></Field>
    <Field label="検索の日付基準"><select value={basis} onChange={e => { setBasis(e.target.value as DateBasis); reset(); }}>{Object.entries(dateBases).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
    <Field label="横断検索のキーワード"><input type="search" maxLength={200} value={query} onChange={e => { setQuery(e.target.value); reset(); }} /></Field>
  </div><fieldset className="lp-modal-fieldset"><legend>検索する領域</legend><div className="lp-inline-actions">{Object.entries(searchDomains).map(([k, v]) => <label className="lp-checkbox" key={k}><input type="checkbox" checked={domains.includes(k as SearchDomain)} onChange={e => { setDomains(e.target.checked ? [...domains, k as SearchDomain] : domains.filter(d => d !== k)); reset(); }} />{v}</label>)}</div></fieldset>
    <label className="lp-checkbox"><input type="checkbox" checked={undated} onChange={e => { setUndated(e.target.checked); reset(); }} />選択した日付基準が不明・未設定の記録も含める（期間外の日付とは別）</label>
    {error && <p role="alert">{error}</p>}{result && <><p>該当 {result.total}件 · {result.entries.length ? offset + 1 : 0}〜{offset + result.entries.length}件を表示</p>{result.entries.map(r => <article className="lp-life-row" key={`${r.domain}:${r.id}`}><div><h3>{r.title}</h3><p>{searchDomains[r.domain]} · {r.date ?? "日付不明・未設定"}（{r.date_basis}） · {labels[r.state] ?? r.state}</p><small>出所 {r.source}</small></div><button className="lp-text-button" onClick={() => setSelected({ domain: r.domain, id: r.id })}>詳細・関連記録</button></article>)}{!result.entries.length && <p>該当する記録はありません。未記録を0実績とは判断しません。</p>}<div className="lp-inline-actions"><button className="lp-text-button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 30))}>前の30件</button><button className="lp-text-button" disabled={offset + 30 >= result.total} onClick={() => setOffset(offset + 30)}>次の30件</button></div></>}
  </section>{selected && <section className="lp-panel lp-life-panel" aria-label="横断検索の詳細"><h2>記録の詳細</h2>{detail ? <><h3>{detail.title}</h3><p>{searchDomains[detail.domain]} · {detail.date ?? "日付不明"}（{detail.date_basis}） · {labels[detail.state] ?? detail.state}</p><p>出所 {detail.source}</p>{detail.facts.map((f, i) => <p key={i}>{f}</p>)}<div className="lp-inline-actions"><button className="lp-button small secondary" onClick={() => openPage(detail.domain, detail.date ?? undefined)}>元の領域で確認・訂正</button>{detail.links.map((l, i) => <button className="lp-text-button" key={`${l.domain}:${l.id}:${i}`} onClick={() => setSelected(l)}>{l.label}を開く</button>)}</div><h3>保存されている訂正関係</h3>{detail.corrections.length ? detail.corrections.map(c => <article className="lp-reflection" key={c.id}><p>{c.at} · {c.kind} · {c.undone ? "Undo済み" : "適用済み"}</p><p>変更前 {c.before}</p><small>現在版 {c.current_version ?? "不明"}</small></article>) : <p>この記録の訂正履歴は保存されていません。履歴がないことは未訂正の証明ではありません。</p>}<p className="lp-muted">タスク・メモの操作履歴は直近100操作、商品詳細の入出庫は直近50件です。食事・支出の変更前の内容は保存されていないため、現在版と関連リンクを表示します。</p></> : <p>この記録は削除・変更されたため表示できません。</p>}<button className="lp-text-button" onClick={() => setSelected(null)}>詳細を閉じる</button></section>}</>;
}

function ChangesForm({ snapshot, month, disabled, command, close }: { snapshot: AppSnapshot; month: string; disabled: boolean; command: LifeCommand; close: () => void }) {
  const [sourceRevision] = useState(snapshot.state.revision);
  const [sourceTasks] = useState(() => snapshot.state.tasks.filter(t => !t.deleted_at && !snapshot.state.deleted_ids.includes(t.id) && ["unscheduled", "scheduled"].includes(t.state)));
  const [add, setAdd] = useState(false), [edit, setEdit] = useState(false), [budget, setBudget] = useState(false);
  const [title, setTitle] = useState(""), [newDay, setNewDay] = useState(snapshot.today.date), [taskId, setTaskId] = useState(""), [taskDay, setTaskDay] = useState(snapshot.today.date);
  const [planMode, setPlanMode] = useState("date"), [start, setStart] = useState(""), [end, setEnd] = useState(""), [duration, setDuration] = useState(""), [preparation, setPreparation] = useState("");
  const existingBudget = snapshot.state.lifestyle.budgets.find(b => b.month === month);
  const [targetMonth, setTargetMonth] = useState(month), [total, setTotal] = useState(String(existingBudget?.total ?? "")), [food, setFood] = useState(String(existingBudget?.food ?? ""));
  const [answer, setAnswer] = useState(""), [burden, setBurden] = useState(""), [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<{ changes: ReviewChange[]; reflection?: { helpful: string; burden: number | null } } | null>(null);
  const count = Number(add) + Number(edit) + Number(budget);
  const stale = snapshot.state.revision !== sourceRevision;
  const parseMinute = (value: string) => value === "" ? null : Number(value);
  const submit = () => {
    try {
      const changes: ReviewChange[] = [];
      if (add) changes.push({ kind: "task.add", payload: { title, intended_on: newDay || null, deadline: { kind: "unknown" }, duration_minutes: null, preparation_minutes: null, priority: 0 } });
      if (edit) {
        const task = sourceTasks.find(t => t.id === taskId);
        if (!task) throw new Error("変更するタスクを選択してください。");
        const planned_start = planMode === "time" ? localInstant(start.slice(0, 10), start.slice(11), snapshot.state.timezone).toISOString() : null;
        const planned_end = planMode === "time" ? localInstant(end.slice(0, 10), end.slice(11), snapshot.state.timezone).toISOString() : null;
        changes.push({ kind: "task.edit", expected_version: task.version, payload: { id: task.id, intended_on: taskDay || null, planned_start, planned_end,
          duration_minutes: parseMinute(duration), preparation_minutes: parseMinute(preparation) } });
      }
      if (budget) changes.push({ kind: "budget.save", payload: { month: targetMonth, total: total === "" ? null : Number(total), food: food === "" ? null : Number(food) } });
      setError("");
      setConfirmation({ changes, ...(answer || burden ? { reflection: { helpful: answer, burden: burden === "" ? null : Number(burden) } } : {}) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "変更内容を確認してください。"); }
  };
  const chooseTask = (id: string) => {
    setTaskId(id); const task = sourceTasks.find(t => t.id === id);
    setTaskDay(task?.intended_on ?? snapshot.today.date); setDuration(String(task?.duration_minutes ?? "")); setPreparation(String(task?.preparation_minutes ?? ""));
  };
  return <section className="lp-panel lp-life-panel"><h2>次の変更を選ぶ</h2><p>0〜3件。理由・回答は任意です。画面を確認してから反映するまで、日常の記録は変更しません。</p><p>根拠の版 {sourceRevision} · 選択 {count}件</p>{stale && <p role="alert">記録が更新されています。この欄を閉じ、最新のレビューから変更を選び直してください。</p>}<form className="lp-form" onSubmit={e => { e.preventDefault(); submit(); }}><fieldset className="lp-modal-fieldset" disabled={disabled || confirmation !== null || stale}>
    <label className="lp-checkbox"><input type="checkbox" checked={add} onChange={e => setAdd(e.target.checked)} />新しいタスクを1件作る</label>
    {add && <div className="lp-form-grid"><Field label="レビューから追加するタスク名"><input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></Field><Field label="新しいタスクの予定日（空欄は未設定）"><input type="date" value={newDay} onChange={e => setNewDay(e.target.value)} /></Field></div>}
    <label className="lp-checkbox"><input type="checkbox" checked={edit} onChange={e => setEdit(e.target.checked)} />既存タスクの予定日・時間を訂正する</label>
    {edit && <><div className="lp-form-grid"><Field label="レビューで変更するタスク"><select required value={taskId} onChange={e => chooseTask(e.target.value)}><option value="">選択してください</option>{sourceTasks.map(t => <option key={t.id} value={t.id}>{t.title} · 現在の予定 {t.intended_on ?? "未設定"}</option>)}</select></Field><Field label="訂正するタスクの予定日"><input type="date" value={taskDay} onChange={e => setTaskDay(e.target.value)} /></Field><Field label="時刻付き予定の扱い"><select value={planMode} onChange={e => setPlanMode(e.target.value)}><option value="date">日付だけ指定（時刻付き予定を解除）</option><option value="time">開始・終了を指定</option></select></Field><Field label="所要時間（分・空欄は不明）"><input type="number" min="0" max="1440" step="1" value={duration} onChange={e => setDuration(e.target.value)} /></Field><Field label="準備時間（分・空欄は不明）"><input type="number" min="0" max="1440" step="1" value={preparation} onChange={e => setPreparation(e.target.value)} /></Field>{planMode === "time" && <><Field label={`訂正する開始（${snapshot.state.timezone}）`}><input required type="datetime-local" value={start} onChange={e => setStart(e.target.value)} /></Field><Field label={`訂正する終了（${snapshot.state.timezone}）`}><input required type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} /></Field></>}</div><p>固定・保護予定との重なりやルーティンの延期境界も、通常のタスク編集と同じ規則で検証します。</p></>}
    <label className="lp-checkbox"><input type="checkbox" checked={budget} onChange={e => setBudget(e.target.checked)} />月間予算を設定する</label>
    {budget && <div className="lp-form-grid"><Field label="レビューで設定する予算月"><input required type="month" value={targetMonth} onChange={e => setTargetMonth(e.target.value)} /></Field><Field label="レビューの月間支出予算（円・空欄は解除）"><input type="number" min="0" max="1000000000" step="1" value={total} onChange={e => setTotal(e.target.value)} /></Field><Field label="レビューの食費予算（円・空欄は解除）"><input type="number" min="0" max="1000000000" step="1" value={food} onChange={e => setFood(e.target.value)} /></Field></div>}
    <Field label="レビューの理由・回答（任意）"><textarea maxLength={10000} rows={3} value={answer} onChange={e => setAnswer(e.target.value)} /></Field><Field label="レビューの負担（任意）"><select value={burden} onChange={e => setBurden(e.target.value)}><option value="">未回答</option>{[1, 2, 3, 4, 5].map(v => <option key={v} value={v}>{v} / 5</option>)}</select></Field>
    <button className="lp-button">選んだ変更を確認</button>
  </fieldset></form>{error && <p role="alert">{error}</p>}{confirmation && <div className="lp-life-summary"><h3>反映する内容</h3><p>{confirmation.changes.length}件の変更。どれか1件でも条件が変われば、全件を反映せず最新の内容の確認を求めます。</p>{confirmation.changes.map((c, i) => <p key={i}>{c.kind === "task.add" ? `タスク追加「${c.payload.title}」・予定 ${c.payload.intended_on ?? "未設定"}` : c.kind === "task.edit" ? `予定訂正「${sourceTasks.find(t => t.id === c.payload.id)?.title}」・${c.payload.intended_on ?? "未設定"}・${c.payload.planned_start ?? "時刻なし"}〜${c.payload.planned_end ?? "時刻なし"}` : `予算 ${c.payload.month}・総額 ${c.payload.total === null ? "解除" : money(c.payload.total)}・食費 ${c.payload.food === null ? "解除" : money(c.payload.food)}`}</p>)}<p>{confirmation.reflection ? "任意の回答も保存します。" : "回答・理由は保存しません。"} タスクは通常の訂正・Undo、予算は支出画面から再設定できます。</p><div className="lp-inline-actions"><button className="lp-button" disabled={disabled || stale} onClick={() => command("review.apply", confirmation, sourceRevision, close)}>確認して{confirmation.changes.length}件を反映</button><button className="lp-text-button" disabled={disabled} onClick={() => setConfirmation(null)}>変更内容へ戻る</button></div></div>}<button className="lp-text-button" disabled={disabled} onClick={close}>変更を選ばず閉じる</button></section>;
}

export function CrossDomainReview({ snapshot, disabled, command, openPage }: { snapshot: AppSnapshot; disabled: boolean; command: LifeCommand; openPage: (domain: SearchDomain, date?: string) => void }) {
  const [anchor, setAnchor] = useState(snapshot.today.date), [period, setPeriod] = useState<"week" | "month">("week"), [editing, setEditing] = useState(false);
  const summary = reviewPeriod(snapshot.state, anchor, period);
  const taskRows = (tasks: Task[], label: string) => <details><summary>{label} {tasks.length}件</summary>{tasks.slice(0, 30).map(t => <p key={t.id}>{t.title} · {t.intended_on ?? "予定日不明"} · {labels[t.state] ?? t.state}</p>)}{tasks.length > 30 && <p>ほか {tasks.length - 30}件。横断検索・タスク画面から全件を確認できます。</p>}<button className="lp-text-button" onClick={() => openPage("task")}>タスクで確認・訂正</button></details>;
  return <><section className="lp-panel lp-life-panel"><h2>週・月のレビュー</h2><p>必要なときだけ使えます。レビューや回答を使わなくても、日常の記録・タスクは続けられます。</p><div className="lp-form-grid"><Field label="レビューの期間"><select value={period} onChange={e => setPeriod(e.target.value as "week" | "month")}><option value="week">週（月曜始まり）</option><option value="month">月</option></select></Field><Field label="レビューの基準日"><input required type="date" min="0001-01-01" max="9999-12-31" value={anchor} onChange={e => { if (validNutritionAnchor(e.target.value)) setAnchor(e.target.value); }} /></Field></div><p>{summary.range.start}〜{summary.range.end} · {snapshot.state.timezone} · 現在の記録版 {snapshot.state.revision}</p>
    <h3>期間内に保存・記録したこと</h3><p>保存したメモ {summary.inbox.recorded.length}件 · 完了記録 {summary.task.completed.length}件 · 入出庫記録 {summary.stock.events.length}件 · 購入実績 {summary.shopping.purchased.length}件</p>
    {taskRows(summary.task.completed, "期間内の完了記録")}{taskRows(summary.task.notDone, "期間内に予定し、現在も未完了")}{taskRows(summary.task.missed, "期間内予定の未実施")}{taskRows(summary.task.skipped, "期間内予定の見送り")}{taskRows(summary.task.cancelled, "期間内予定の取消")}
    <p>支出実績 {money(summary.expense.knownTotal)} · うち食費 {money(summary.expense.knownFood)} · 支払予定 {money(summary.expense.plannedTotal)} · 支出実績の記録がない日 {summary.expense.unrecordedDays}日</p><p className="lp-muted">支出の記録がない日は、0円や支払いなしの確認ではありません。予定は実績へ含めません。</p>
    <h3>食事と栄養の記録・欠測</h3><p>食事実績 {summary.nutrition.eaten.length}件 · 食事予定 {summary.nutrition.planned}件 · 食事実績の記録がない日 {summary.nutrition.unrecordedDays}日</p>{summary.nutrition.values.map(n => <p key={n.key}>{n.label} {n.total === null ? "不明" : `${n.total}${n.unit}（判明分）`} · 記録 {n.recorded}件 / 実績 {summary.nutrition.eaten.length}件 · 欠測 {n.missing}件</p>)}<p className="lp-muted">食事未記録・栄養欠測を0摂取や目標未達と判断しません。タスクの未記録の過去状態や、未保存の出来事も推定しません。</p><button className="lp-text-button" onClick={() => openPage("meal", anchor)}>食事の期間集計・元記録を開く</button><button className="lp-text-button" onClick={() => openPage("expense")}>支出の元記録・予算を開く</button>
    <h3>現在の未整理・未完了・不明（選択期間外も含む）</h3><p>未整理メモ {summary.inbox.currentUnorganized.length}件 · 未完了タスク {summary.task.currentOutstanding.length}件（予定日不明 {summary.task.undatedOutstanding.length}件） · 買い物予定 {summary.shopping.currentNeeded.length}件</p><p>在庫量不明 {summary.stock.unknownQuantity.length}件 · 期限不明 {summary.stock.unknownExpiry.length}件。現在値の確認であり、期間中の在庫量を復元した数値ではありません。</p>{taskRows(summary.task.currentOutstanding, "現在の未完了を確認")}<div className="lp-inline-actions"><button className="lp-text-button" onClick={() => openPage("inbox")}>未整理メモを確認</button><button className="lp-text-button" onClick={() => openPage("stock")}>在庫・買い物を確認</button><button className="lp-button secondary" disabled={disabled} onClick={() => setEditing(true)}>次の変更を0〜3件選ぶ</button></div>
  </section>{editing && <ChangesForm snapshot={snapshot} month={anchor.slice(0, 7)} disabled={disabled} command={command} close={() => setEditing(false)} />}</>;
}
