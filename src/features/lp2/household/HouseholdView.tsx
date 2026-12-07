"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { StatusBadge } from "../detail";
import { Field, Notices } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { useView } from "../hooks";
import { formatDate, hrefWith, isLocalDate, statuses, todayIn, type Status, type ViewState } from "../model";
import { confirmDiscard, GuardedLink as Link } from "../Shell";
import { usePaged, useReturnFocus } from "../wardrobe/hooks";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import { ChoreCreate } from "./ChoreCreate";
import {
  choreHref, choreListUrl, choreStatusLabels, householdState, lastPerformedText, locationsUrl, nextText, onDay, readChoreFilter, routineStateName, schedulingFilterLabels, schedulingFilters,
  taskHref, workspaceHref, workspacePath,
  type ChoreFilter, type HouseholdChoreListItem, type HouseholdLocationDto, type HouseholdPage, type SchedulingFilter,
} from "./model";
import { consumableNote } from "./parts";
import "./household.css";

const pageShape = <T,>(page: HouseholdPage<T>) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * /domains/chores: named chores with their location, last performance, rule state and next step as
 * of one visible day (the shared view's last day). The page is keyed by its shared view, so a real
 * change of day or zone starts afresh while list conditions (h-prefixed keys) keep open input.
 */
export function HouseholdView() {
  const { state, notices, params, now } = useView();
  const view = householdState(state);
  return <Workspace key={hrefWith(workspacePath, view)} state={view} notices={notices} params={params} now={now} />;
}

function Workspace({ state, notices, params, now }: { state: ViewState; notices: string[]; params: { get(key: string): string | null }; now: Date }) {
  const router = useRouter();
  const { filter, notices: listNotices } = useMemo(() => readChoreFilter(key => params.get(key)), [params]);
  const asOf = state.to, tz = state.tz;
  const here = workspaceHref(state, filter);
  const [open, setOpen] = useState(false);
  const panel = useRef({ dirty: false, locked: false });
  const focus = useReturnFocus();
  const heading = useRef<HTMLHeadingElement>(null);
  const [opened, setOpened] = useState(0);
  useEffect(() => { if (opened) heading.current?.focus(); }, [opened]);
  const [version, setVersion] = useState(0);
  const openCreate = (event: MouseEvent<HTMLButtonElement>) => {
    if (open) { heading.current?.focus(); return; }
    focus.remember(event.currentTarget);
    panel.current = { dirty: false, locked: false };
    setOpen(true); setOpened(value => value + 1);
  };
  const closeCreate = () => {
    if (panel.current.locked || !confirmDiscard(panel.current.dirty)) return;
    panel.current = { dirty: false, locked: false };
    setOpen(false); focus.restore();
  };
  const go = (next: ChoreFilter) => router.push(workspaceHref(state, next), { scroll: false });
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">家事の領域</p>
          <h1 className="lp2-display">家事</h1>
          <p className="lp2-lede">掃除や洗濯などの家事を名前で登録し、前回と次の予定を確かめて、実際にした日を記録します。場所・繰返し・時間・消耗品は、分かる時だけで構いません。</p>
        </div>
        <div className="lp2-actions lp2-head-actions" data-testid="household-actions">
          <button id="household-open-create" type="button" className="lp2-button lp2-primary" aria-expanded={open} aria-controls={open ? "household-create" : undefined} onClick={openCreate}>家事を登録</button>
        </div>
      </header>
      <Notices notices={[...notices, ...listNotices]} />
      <AsOf state={state} filter={filter} now={now} testId="household-as-of" />
      {open && (
        <section id="household-create" className="lp2-card lp2-stack" aria-labelledby="household-create-title" data-testid="household-create">
          <div className="lp2-panel-head">
            <h2 id="household-create-title" ref={heading} tabIndex={-1}>家事を登録</h2>
            <button type="button" className="lp2-button lp2-quiet" onClick={closeCreate}>閉じる</button>
          </div>
          <ChoreCreate state={state} here={here} reportRef={panel} onSaved={() => setVersion(value => value + 1)} />
        </section>
      )}
      <ChoreList filter={filter} state={state} asOf={asOf} here={here} version={version} onApply={go} />
      <LocationFacets filter={filter} state={state} version={version} />
      <p className="lp2-hint"><Link href={hrefWith("/domains/household", { ...state, from: `${asOf.slice(0, 8)}01`, to: asOf })}>日用品の購入・在庫を見る</Link>（{tz}）</p>
    </div>
  );
}

/**
 * The visible as-of day. Every next candidate on the page is read for this day; another day is
 * another view, opened by a guarded link, so open input is never dropped without asking.
 */
export function AsOf({ state, filter, now, testId, hrefFor }: { state: ViewState; filter?: ChoreFilter; now: Date; testId: string; hrefFor?: (day: string) => string }) {
  const [typed, setTyped] = useState(state.to);
  const today = todayIn(state.tz, now);
  const href = (day: string) => hrefFor ? hrefFor(day) : workspaceHref(onDay(state, day), filter);
  const valid = isLocalDate(typed);
  return (
    <section className="lp2-card lp2-stack lp2-stack-tight" aria-labelledby={`${testId}-title`} data-testid={testId}>
      <h2 id={`${testId}-title`} className="lp2-kicker">基準日</h2>
      <p><strong data-testid={`${testId}-day`}>{formatDate(state.to)}</strong>の時点の前回・次の予定を表示しています（{state.tz}）。{state.to === today ? "今日です。" : ""}</p>
      <div className="lp2-household-asof">
        <Field id={`${testId}-input`} label="別の日の時点で見る">
          <input id={`${testId}-input`} type="date" value={typed} onChange={event => setTyped(event.target.value)} />
        </Field>
        {valid && typed !== state.to ? <Link className="lp2-button" href={href(typed)}>この日で表示</Link> : <button type="button" className="lp2-button" disabled>この日で表示</button>}
        {state.to !== today && <Link className="lp2-button lp2-quiet" href={href(today)}>今日で表示</Link>}
      </div>
    </section>
  );
}

function useReloadOn(version: number, reload: () => void) {
  const seen = useRef(version);
  useEffect(() => { if (seen.current !== version) { seen.current = version; reload(); } }, [version, reload]);
}
const conditionText = (parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join("・");
export const filterText = (f: ChoreFilter) => conditionText([choreStatusLabels[f.status], f.q && `名前に「${f.q}」`, f.location && `場所「${f.location}」`, f.scheduling && schedulingFilterLabels[f.scheduling]]);

function ChoreList({ filter, state, asOf, here, version, onApply }: { filter: ChoreFilter; state: ViewState; asOf: string; here: string; version: number; onApply(next: ChoreFilter): void }) {
  const list = usePaged(choreListUrl(asOf, filter), pageShape<HouseholdChoreListItem>, item => item.chore.id);
  useReloadOn(version, list.reload);
  const [draft, setDraft] = useState(filter);
  const [seen, setSeen] = useState(filter);
  if (!same(seen, filter)) { setSeen(filter); setDraft(filter); }
  const filtered = !same(filter, { status: "active", q: "", location: "", scheduling: "" });
  const submit = (event: FormEvent) => { event.preventDefault(); onApply({ ...draft, q: draft.q.trim().slice(0, 100), location: draft.location.trim() }); };
  return (
    <>
      <section className="lp2-card lp2-filters" aria-label="一覧の条件">
        <p data-testid="list-conditions">家事: {filterText(filter)}</p>
        <details>
          <summary>条件を変える</summary>
          <form className="lp2-stack" onSubmit={submit} noValidate>
            <div className="lp2-row">
              <Field id="chores-q" label="名前に含む文字"><input id="chores-q" type="search" maxLength={100} value={draft.q} onChange={event => setDraft({ ...draft, q: event.target.value })} /></Field>
              <Field id="chores-location" label="場所（完全一致）"><input id="chores-location" type="text" maxLength={100} value={draft.location} onChange={event => setDraft({ ...draft, location: event.target.value })} /></Field>
              <Field id="chores-scheduling" label="繰返し">
                <select id="chores-scheduling" value={draft.scheduling} onChange={event => setDraft({ ...draft, scheduling: event.target.value as SchedulingFilter | "" })}>
                  <option value="">すべて</option>
                  {schedulingFilters.map(value => <option key={value} value={value}>{schedulingFilterLabels[value]}</option>)}
                </select>
              </Field>
              <Field id="chores-status" label="家事の状態">
                <select id="chores-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Status })}>
                  {statuses.map(status => <option key={status} value={status}>{choreStatusLabels[status]}</option>)}
                </select>
              </Field>
            </div>
            <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
          </form>
        </details>
        {filtered && <p><Link href={workspaceHref(state)}>条件をすべて外す</Link></p>}
      </section>
      <section className="lp2-card lp2-stack" aria-labelledby="chores-title">
        <HeadingHelp id="chores-title" title="家事の一覧" name="家事の一覧" testId="chores-help">
          <p>ここで記録するのは家事の実施です。時間は活動の記録として、支払い・在庫は購入とお金・在庫の画面の記録のまま一度だけ数えます。</p>
        </HeadingHelp>
        <PagedState list={list} noun="家事" />
        {list.items.length > 0 && (
          <ul className="lp2-list" data-testid="chore-list">
            {list.items.map(({ chore, current_routine: routine, last_performed_on: last, product_count: products }) => (
              <li key={chore.id} data-testid="chore-row" className={chore.status === "active" ? undefined : "lp2-cancelled"}>
                <span className="lp2-household-row">
                  <Link href={choreHref(chore.id, state, here)}>{chore.name}</Link>
                  {chore.location && <span className="lp2-badge">{chore.location}</span>}
                  {chore.status !== "active" && <StatusBadge status={chore.status} />}
                </span>
                <p className="lp2-meta">前回: <span data-testid="chore-last">{lastPerformedText(last)}</span>・繰返し: {routine ? `「${routine.title}」${routineStateName(routine)}` : "なし"}</p>
                <p className="lp2-household-next" data-testid="chore-next">{nextText(routine, asOf)}
                  {routine?.pending_task_id && <> <Link href={taskHref(routine.pending_task_id, state.tz, here)}>その回を開く</Link></>}</p>
                {products > 0 && <p className="lp2-hint">{consumableNote}: {products}件</p>}
              </li>
            ))}
          </ul>
        )}
        {!list.loading && !list.failure && list.items.length === 0 && (
          <p className="lp2-empty" data-testid="chore-empty">{filtered ? "この条件の家事はありません。" : "まだ家事がありません。「家事を登録」から、名前だけで登録できます。"}</p>
        )}
        {list.items.length > 1 && <p className="lp2-hint">名前の順に並べています。</p>}
        <PagedFooter list={list} noun="家事" unit="件" testId="chore-count" />
      </section>
    </>
  );
}

/** Every location of active chores, each with its count, every page on request; picking one filters the list. */
function LocationFacets({ filter, state, version }: { filter: ChoreFilter; state: ViewState; version: number }) {
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const list = usePaged(locationsUrl(query), pageShape<HouseholdLocationDto>, item => item.location);
  useReloadOn(version, list.reload);
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="locations-title" data-testid="household-locations">
      <HeadingHelp id="locations-title" title="場所から探す" name="場所" testId="household-locations-help">
        <p>使用中の家事に書いた場所です。場所のない家事は数えていません。</p>
      </HeadingHelp>
      <details>
        <summary>場所を選んで絞り込む</summary>
        <div className="lp2-stack">
      <form className="lp2-row" role="search" onSubmit={event => { event.preventDefault(); setQuery(typed.trim().slice(0, 100)); }}>
        <Field id="locations-q" label="場所を文字で探す"><input id="locations-q" type="search" maxLength={100} value={typed} onChange={event => setTyped(event.target.value)} /></Field>
        <div className="lp2-actions"><button type="submit" className="lp2-button">場所を探す</button></div>
      </form>
      <PagedState list={list} noun="場所" />
      {list.items.length > 0 && (
        <ul className="lp2-household-facets" data-testid="location-list">
          {list.items.map(item => (
            <li key={item.location}>
              <Link href={workspaceHref(state, { ...filter, location: item.location })} aria-current={filter.location === item.location ? "true" : undefined}>{item.location}（{item.chore_count}件）</Link>
            </li>
          ))}
        </ul>
      )}
      {!list.loading && !list.failure && list.items.length === 0 && <p className="lp2-empty">{query ? "この文字を含む場所はありません。" : "場所を書いた家事はまだありません。"}</p>}
      {filter.location && <p><Link href={workspaceHref(state, { ...filter, location: "" })}>場所の指定を外す</Link></p>}
      <PagedFooter list={list} noun="場所" unit="か所" testId="location-count" />
        </div>
      </details>
    </section>
  );
}
