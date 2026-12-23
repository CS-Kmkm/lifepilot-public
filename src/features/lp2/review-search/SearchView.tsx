"use client";
import { recordSubtypeLabels, recordTypeLabels, type SearchItem, type SearchPage } from "@/contracts/lp2-review-search";
import { yenText } from "../finance/model";
import { AfterLoad, LoadState, StatusBadge } from "../detail";
import { Field } from "../fields";
import { useLoad, useView } from "../hooks";
import { domains, domainLabels, planOccupancyLabel, viewQuery } from "../model";
import { GuardedLink as Link } from "../Shell";
import "./review-search.css";

const certaintyLabels: Record<string, string> = { unknown: "確かさ不明", estimated: "推定", observed: "観測", user_confirmed: "本人確認済み" };
const searchTypes = ["activity", "schedule", "task", "procedure", "goal", "learning_session", "learning_material", "work_session", "sleep_observation", "health_measurement", "exercise_entry", "food_entry", "household_chore", "household_consumption", "owned_item", "product", "stock_movement", "purchase", "transaction", "account", "finance_bill", "finance_budget", "finance_contract"];
/** The family name first, then the record's own kind; the technical type is never the visible label. */
const typeLabel = (item: SearchItem) => {
  const family = recordTypeLabels[item.type] ?? "その他の記録", sub = item.subtype ? recordSubtypeLabels[item.subtype] : undefined;
  return sub && sub !== family ? `${family}（${sub}）` : family;
};
export function SearchResults({ items, here }: { items: SearchItem[]; here: string }) {
  if (!items.length) return <p className="lp2-empty">条件に合う記録はありません。</p>;
  return <ul className="lp2-search-results">{items.map(item => <li key={`${item.type}:${item.id}`} className="lp2-card lp2-stack lp2-stack-tight">
    <div><StatusBadge status={item.status} /> <span className="lp2-meta">{typeLabel(item)} · {item.date ?? "日付不明"} · {certaintyLabels[item.certainty] ?? "確かさ不明"}</span></div>
    {item.href ? <Link href={`${item.href}${item.href.includes("?") ? "&" : "?"}return=${encodeURIComponent(here)}`}><strong>{item.title}</strong></Link> : <strong>{item.title}</strong>}
    {item.type === "schedule" && planOccupancyLabel(item.subtype) && <p className="lp2-meta" data-testid="search-background">{planOccupancyLabel(item.subtype)}</p>}
    {item.amount !== null && <p>{yenText(item.amount)}</p>}
    {item.material_title && <p>教材：{item.material_title}</p>}
    {item.snippet && <p className="lp2-search-snippet">{item.snippet}</p>}
    <p className="lp2-meta">{item.domains.length ? item.domains.map(d => domainLabels[d as keyof typeof domainLabels] ?? d).join("・") : "領域は未分類"}</p>
    {item.activity_id && <Link href={`/records/activity/${item.activity_id}?return=${encodeURIComponent(here)}`}>共通の活動・時間を開く</Link>}
    {!item.href && <details><summary className="lp2-meta">この種類には専用の詳細画面がありません</summary><p className="lp2-meta">記録の識別子：{item.id}（版 {item.revision}）</p></details>}
    {item.source_item_id && <p className="lp2-meta"><Link href={`/records/review?${new URLSearchParams({source:item.source_item_id,return:here})}`}>取り込み元の原文と反映履歴を確認</Link></p>}
  </li>)}</ul>;
}
export function SearchView() {
  const { params, state } = useView();
  const filter = new URLSearchParams();
  for (const key of ["q", "type", "status", "certainty", "domain", "context", "from", "to", "tz", "undated", "cursor"]) if (params.has(key)) filter.set(key, params.get(key)!);
  const here = `/search?${filter}`, load = useLoad<SearchPage>(`/api/lp2/search?${filter}`);
  return <div className="lp2-stack"><h1>検索</h1><p>確定・不明・未分類の記録から、元の記録を探せます。取り消した記録は「状態」で選ぶと表示します。</p>
    <form action="/search" className="lp2-card lp2-stack" key={filter.toString()}>
      <Field id="search-q" label="内容・教材・メモ"><input id="search-q" name="q" maxLength={200} defaultValue={params.get("q") ?? ""} /></Field>
      <div className="lp2-row"><Field id="search-type" label="記録の種類"><select id="search-type" name="type" defaultValue={params.get("type") ?? ""}><option value="">すべて</option>{searchTypes.map(t => <option key={t} value={t}>{recordTypeLabels[t]}</option>)}</select></Field>
      <Field id="search-domain" label="領域"><select id="search-domain" name="domain" defaultValue={params.get("domain") ?? ""}><option value="">すべて</option><option value="unclassified">未分類</option>{domains.map(d => <option key={d} value={d}>{domainLabels[d]}</option>)}</select></Field>
      <Field id="search-status" label="状態" hint="取り消した記録・削除した記録は、ここで選ぶと履歴として表示します。"><select id="search-status" name="status" defaultValue={params.get("status") ?? "active"} aria-describedby="search-status-hint"><option value="active">有効</option><option value="all">すべて</option><option value="cancelled">取消済み</option><option value="deleted">削除済み</option></select></Field>
      <Field id="search-certainty" label="確かさ"><select id="search-certainty" name="certainty" defaultValue={params.get("certainty") ?? ""}><option value="">すべて</option><option value="unknown">不明</option><option value="estimated">推定</option><option value="observed">観測</option><option value="user_confirmed">本人確認済み</option></select></Field></div>
      <div className="lp2-row"><Field id="search-from" label="開始日"><input id="search-from" type="date" name="from" defaultValue={params.get("from") ?? ""} /></Field><Field id="search-to" label="終了日"><input id="search-to" type="date" name="to" defaultValue={params.get("to") ?? ""} /></Field></div>
      {params.get("context") && <p className="lp2-hint"><input type="hidden" name="context" value={params.get("context")!} />プロジェクト・文脈で絞り込んでいます。<Link href={`/records/context/${encodeURIComponent(params.get("context")!)}?return=${encodeURIComponent(here)}`}>その文脈を開く</Link> · <Link href={`/search?${new URLSearchParams([...filter].filter(([key]) => key !== "context" && key !== "cursor"))}`}>文脈の絞り込みを外す</Link></p>}
      <input type="hidden" name="tz" value={state.tz} /><button className="lp2-button lp2-primary">検索する</button>
      <Field id="search-undated" label="日付のない記録"><select id="search-undated" name="undated" defaultValue={params.get("undated") ?? "true"}><option value="true">期間不明も含める</option><option value="false">日付のある記録のみ</option></select></Field>
    </form>
    <LoadState outcome={load.outcome} noun="検索結果" back="/search" onReload={load.reload}>{page => <><SearchResults items={page.items} here={here} />{page.has_more && page.next_cursor && <Link className="lp2-button" href={`/search?${new URLSearchParams({ ...Object.fromEntries(filter), cursor: page.next_cursor })}`}>次の結果</Link>}</>}</LoadState>
    <AfterLoad settled={load.outcome !== null}><Link href={`/review?${viewQuery(state)}`}>週・月の振り返りへ</Link></AfterLoad>
  </div>;
}
