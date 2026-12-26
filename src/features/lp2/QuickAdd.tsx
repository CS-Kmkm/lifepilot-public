"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from "react";
import { getJson, postJson, type CommandResult, type Outcome, type TimelineView } from "./api";
import { CommandStatus } from "./fields";
import { HeadingHelp } from "./HeadingHelp";
import { announceFoodChanged, offerFoodDraft, stashFoodDraft, withFoodDraft } from "./food/handoff";
import { foodProductBasis, quickCommandContent, quickFoodHowTo, quickNeedsReview, quickStockChecks, quickStockProducts, type FoodContent, type FoodPreview, type QuickFoodDraft } from "./food/model";
import { useCommand, useView } from "./hooks";
import { Icon, type IconName } from "./Icon";
import { addDays, domainText, formatDate, formatMinutes, todayIn, type ViewState } from "./model";
import { againEntryHref, RerecordPanel } from "./AgainPanel";
import { List, Dialog, Notification } from "./primitives";
import { recentFrom, recentLimit, recentRecords, type Recent } from "./rerecord";
import { formatYen, resourcesUrl, type ResourceView } from "./resources/resourceApi";
import { GuardedLink as Link, useGuardedNavigate, useSameView, useShell } from "./Shell";
import { useDisplaySettings } from "./settings/SettingsContext";
import { mapLimit, ReadFailure, useFreshRead } from "./wardrobe/hooks";
import { sessionListUrl, type LearningView, type WorkView } from "./work-learning/sessions";
import type { InventoryDetailDto } from "@/contracts/lp2-inventory";
import { areas, type Area } from "@/contracts/lp2-settings";
import type { Domain } from "@/lp2/types";
import type { RecordRef } from "./api";

// The food screen's quick starts (#223 B07) and their shared notices, loaded with their styles only when 「＋」 opens them.
const QuickFoodShortcuts = lazy(() => import("./food/QuickFoodPanel").then(module => ({ default: module.QuickFoodShortcuts })));
const QuickFoodChecking = lazy(() => import("./food/QuickFoodPanel").then(module => ({ default: module.QuickFoodChecking })));
const QuickFoodNotRecorded = lazy(() => import("./food/QuickFoodPanel").then(module => ({ default: module.QuickFoodNotRecorded })));

const kindLabels: Record<Recent["type"], string> = { activity: "活動", work: "仕事", learning: "学習", purchase: "購入" };

/** area: the area the entry records into. Such an entry is offered only at 差分だけ and 詳しく (#218). */
export interface QuickEntry { href: string; label: string; icon: IconName; returnHere?: boolean; area?: Area }

/**
 * 「記録を追加」 on the Dialog primitive (#231 B05/B06): showModal makes the page inert, Esc and 閉じる ask before closing
 * while a record in it is unsettled, and focus returns to 「＋」. A close the browser forces (a repeated Esc) shows the
 * list again with its draft and Command kept. While the login is renewed it is closed and stays mounted.
 */
export function QuickAdd({ entries, suspended, onClose }: { entries: readonly QuickEntry[]; suspended: boolean; onClose(): void }) {
  const canDismiss = useRef<(() => boolean) | null>(null);
  // A food quick record keeps 「＋」 open while its Command is unsettled.
  const foodSettled = useRef<(() => boolean) | null>(null);
  const mayDismiss = () => foodSettled.current?.() !== false && canDismiss.current?.() !== false;
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const close = () => { closingRef.current = true; setClosing(true); };
  return (
    <Dialog open={!suspended && !closing} title="記録を追加" className="lp2-quick-sheet" testId="quick-add"
      onCancel={event => {
        // Esc, the back gesture and 閉じる all arrive here first.
        event.preventDefault();
        if (mayDismiss()) close();
      }}
      onClose={() => { if (closingRef.current) onClose(); }}>
      <QuickBody entries={entries} onClose={close} canDismiss={canDismiss} foodSettled={foodSettled} mayDismiss={mayDismiss} />
    </Dialog>
  );
}

function QuickBody({ entries, onClose, canDismiss, foodSettled, mayDismiss }: { entries: readonly QuickEntry[]; onClose(): void; canDismiss: RefObject<(() => boolean) | null>; foodSettled: RefObject<(() => boolean) | null>; mayDismiss(): boolean }) {
  // A link to another view closes the list when the move is accepted (the shell does that); one to the shown view keeps the page, so it closes here.
  const sameView = useSameView();
  const { state, now } = useView();
  const pathname = usePathname(), params = useSearchParams();
  const query = params.toString();
  const here = query ? `${pathname}?${query}` : pathname;
  const today = todayIn(state.tz, now);
  // An area at 使わない or 自動取得だけ leaves the common 「＋」 only; its own screen still records by hand.
  const settings = useDisplaySettings();
  const offered = entries.filter(entry => !entry.area || settings.showInQuickAdd(entry.area));
  const food = offered.find(entry => entry.area === "food");
  // A link to the shown view keeps the page, so the list closes here (when nothing in it is unsettled).
  const follow = (href: string) => (event: { preventDefault(): void }) => {
    if (!sameView(href)) return;
    if (!mayDismiss()) event.preventDefault();
    else onClose();
  };
  return (
    <div className="lp2-stack lp2-quick-body">
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-recent-title">
        <h3 id="quick-recent-title">最近の記録</h3>
        <p className="lp2-hint">選ぶと、今日の日付で同じ内容をもう一度記録できます。前の記録は変わりません。</p>
        <RecentList state={state} today={today} here={here} onSaved={onClose} canDismiss={canDismiss} />
      </section>
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-new-title">
        <h3 id="quick-new-title">新しく記録</h3>
        <List variant="plain" className="lp2-quick-entries" items={offered} itemKey={entry => entry.label} renderItem={entry => {
          // On the entry screen itself the entry is that same form: a return to it would make another form (and ask to discard the input).
          const onIt = new URL(entry.href, "http://local").pathname === pathname;
          const href = entry.returnHere && !onIt ? `${entry.href}${entry.href.includes("?") ? "&" : "?"}${new URLSearchParams({ return: here })}` : entry.href;
          return <Link href={href} onNavigate={follow(href)}><Icon name={entry.icon} /><span>{entry.label}</span></Link>;
        }} />
      </section>
      {food && <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-food-title">
        {/* How a quick record is made is behind the heading's 「？」, in the food screen's words (#231). */}
        <HeadingHelp id="quick-food-title" title="食事をすばやく記録" name="食事をすばやく記録" topic="記録のしかた" level={3} testId="quick-food-help">
          <p>{quickFoodHowTo(today)}</p>
          <p>在庫への影響の確認が要るときと「変えて記録」は、食事の画面で続けます。</p>
        </HeadingHelp>
        <QuickFood today={today} href={food.href} follow={follow} mayDismiss={mayDismiss} onSaved={onClose} settledRef={foodSettled} />
      </section>}
    </div>
  );
}

/** href with the food screen's selected entry set. */
function withEntry(href: string, id: string) {
  const url = new URL(href, "http://local");
  url.searchParams.set("entry", id);
  return `${url.pathname}${url.search}`;
}

/**
 * 食事をすばやく記録 in 「＋」 (#223 B07): the food screen's quick starts, read only once opened. A pick is previewed by the
 * server as on the food screen and saved on that same click when nothing needs review. A pick that does (stock observed
 * or short, a blocking record) continues on the food screen, which shows the before/after. 「変えて記録」「詳しく入力」
 * open the food screen's full form with the source's content (#231 B07-03).
 *
 * After a save the person stays where they are, with the saved notice linking to the entry on the food screen: a known
 * plan or staple is 0 navigations (#231 B07-05, docs/refactoring/design-system-patterns.md). A shown food screen reads
 * its lists again, so the plan just carried out leaves its quick list (#231 B07-02).
 */
function QuickFood({ today, href, follow, mayDismiss, onSaved, settledRef }: {
  today: string; href: string; follow(href: string): (event: { preventDefault(): void }) => void; mayDismiss(): boolean; onSaved(): void;
  settledRef: RefObject<(() => boolean) | null>;
}) {
  const { announceSaved } = useShell();
  const sameView = useSameView(), navigate = useGuardedNavigate();
  const command = useCommand(), fresh = useFreshRead();
  const [shown, setShown] = useState(false);
  const [active, setActive] = useState<QuickFoodDraft | null>(null), [problem, setProblem] = useState(""), [review, setReview] = useState(false);
  useEffect(() => {
    settledRef.current = () => !command.locked;
    return () => { settledRef.current = null; };
  }, [settledRef, command.locked]);
  const working = command.locked || fresh.busy;
  const pick = async (draft: QuickFoodDraft) => {
    if (working || draft.blocked) return;
    command.reset(); setActive(draft); setProblem(""); setReview(false);
    const result = await fresh.run(async read => {
      const details = await mapLimit(quickStockProducts(draft.content), 4, id => read<InventoryDetailDto>(`/api/lp2/inventory?id=${encodeURIComponent(id)}`, "品目の在庫"));
      // The source's ref and each Product's selected version join the basis: a newer one is refused, never adopted.
      const outcome = await postJson<FoodPreview>("/api/lp2/food-preview", { ...quickCommandContent(draft), action: "record", basis_refs: [...draft.basis, ...foodProductBasis(draft.content)] });
      if (outcome.kind !== "ok") throw new ReadFailure(outcome, "食事と在庫の影響");
      return { preview: outcome.data, checks: quickStockChecks(draft.content, details) };
    });
    if (!result) return;
    if (!result.ok) { setProblem(result.message); return; }
    if (quickNeedsReview(result.value.preview, result.value.checks)) { setReview(true); return; }
    const preview = result.value.preview;
    void command.send("food.record", operation_key => ({ ...quickCommandContent(draft), operation_key, expected_revisions: preview.refs }), saved => {
      const id = (saved as CommandResult & { entry_id?: string }).entry_id;
      announceSaved({ label: `「${draft.content.title}」を開く`, href: id ? withEntry(href, id) : href }, "here");
      announceFoodChanged();
      onSaved();
    });
  };
  // The full form with the source's content: a shown food screen opens it in place; otherwise the food screen opens with it.
  const customize = (content: FoodContent, basis: RecordRef[]) => {
    if (command.locked || !mayDismiss()) return;
    const taken = offerFoodDraft({ content, basis });
    if (taken === true) onSaved();
    else if (taken === null) {
      const target = withFoodDraft(href, stashFoodDraft({ content, basis }));
      // Another view closes the list once the move is accepted; the shown view keeps the page, so it closes here.
      const same = sameView(target);
      if (navigate(target) && same) onSaved();
    }
  };
  return (
    <details className="lp2-fold" data-testid="quick-food" onToggle={event => { if (event.currentTarget.open) setShown(true); }}>
      <summary>献立・定番・最近の食事から選ぶ</summary>
      {shown && <div className="lp2-stack lp2-stack-tight">
        <Suspense fallback={<p role="status" className="lp2-hint">候補を読み込んでいます…</p>}>
          <QuickFoodShortcuts today={today} disabled={working} limit={3} headingLevel={4} onPick={draft => void pick(draft)} onCustomize={customize} />
          {fresh.busy && active && <QuickFoodChecking title={active.content.title} />}
          {problem && active && <QuickFoodNotRecorded title={active.content.title}>{problem}</QuickFoodNotRecorded>}
        </Suspense>
        {review && active && <div data-testid="quick-food-review"><Notification tone="info" title={`「${active.content.title}」はまだ記録していません`}>
          <p>在庫への影響を確かめてから記録する内容です。</p>
          <p><Link href={href} onNavigate={follow(href)}>食事の画面で確認して記録</Link></p>
        </Notification></div>}
        <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} />
      </div>}
    </details>
  );
}

type Loaded = { kind: "loading" } | { kind: "failed" } | { kind: "ok"; items: Recent[] };
const maximumPages = 10;
type Read = <T>(url: string) => Promise<Outcome<T>>;
interface RecentRows { activities: TimelineView["items"]; work: WorkView[]; learning: LearningView[] }

/** Every row of a list, or null when it holds more than maximumPages pages. */
async function allPages<T>(url: string, read: Read): Promise<Outcome<T[] | null>> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maximumPages; page++) {
    const outcome: Outcome<{ items: T[]; has_more: boolean; next_cursor: string | null }> = await read(cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url);
    if (outcome.kind !== "ok") return outcome;
    items.push(...outcome.data.items);
    cursor = outcome.data.has_more ? outcome.data.next_cursor : null;
    if (!cursor) return { kind: "ok", data: items };
  }
  return { kind: "ok", data: null };
}

/**
 * The newest Activities and sessions of the period. No list is ordered newest first, so a period that cannot be read
 * to its end is split, and the newer half that holds a record to offer (not only bed intervals) is used. The three lists always share one period: a
 * session's own Activity is then never read without its session. null when a single day cannot be read to its end.
 */
export async function newestRows(period: { from: string; to: string; tz: string }, read: Read = getJson): Promise<Outcome<RecentRows | null>> {
  const [activities, work, learning] = await Promise.all([
    allPages<TimelineView["items"][number]>(`/api/lp2/timeline?${new URLSearchParams({ ...period, status: "active", types: "activity", limit: "100" })}`, read),
    allPages<WorkView>(sessionListUrl("work", { ...period, status: "active" }, 100), read),
    allPages<LearningView>(sessionListUrl("learning", { ...period, status: "active" }, 100), read),
  ]);
  if (activities.kind !== "ok") return activities;
  if (work.kind !== "ok") return work;
  if (learning.kind !== "ok") return learning;
  if (activities.data && work.data && learning.data) return { kind: "ok", data: { activities: activities.data, work: work.data, learning: learning.data } };
  if (period.from === period.to) return { kind: "ok", data: null };
  const days = Math.round((Date.parse(period.to) - Date.parse(period.from)) / 86_400_000);
  const middle = addDays(period.from, Math.floor(days / 2));
  const newer = await newestRows({ ...period, from: addDays(middle, 1) }, read);
  if (newer.kind !== "ok" || !newer.data || recentRecords({ ...newer.data, purchases: [] }, 1).length > 0) return newer;
  return newestRows({ ...period, to: middle }, read);
}

/**
 * The recent records of the last 30 days, read once when the list opens. A read refused by an expired login is made
 * again after the login; a list already read is not read again.
 */
export function useRecent(state: Pick<ViewState, "tz">, today: string): Loaded {
  const { expire, authVersion } = useShell();
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    const key = `${state.tz}#${today}`;
    if (readFor.current === key) return;
    readFor.current = null;
    let live = true, refused = false;
    const period = { from: recentFrom(today), to: today, tz: state.tz };
    // The first 401 asks for the login at once, whatever the other reads answer.
    const read: Read = async <T,>(url: string): Promise<Outcome<T>> => {
      // Closed, or reading for another day or login: the remaining pages are not asked for.
      if (!live) return { kind: "unknown", message: "" };
      const outcome = await getJson<T>(url);
      if (outcome.kind === "unauthenticated" && live && !refused) { refused = true; expire(); }
      return outcome;
    };
    void Promise.all([newestRows(period, read), read<ResourceView>(resourcesUrl({ ...period, domains: [] }, 100))]).then(([rows, resources]) => {
      // After a 401 the login covers the list; the read after it settles what is shown.
      if (!live || refused) return;
      if (rows.kind !== "ok" || !rows.data || resources.kind !== "ok") { setLoaded({ kind: "failed" }); return; }
      readFor.current = key;
      // Every recent record of the period; RecentList keeps those of areas shown in 「＋」 and the first recentLimit of them.
      setLoaded({ kind: "ok", items: recentRecords({ ...rows.data, purchases: resources.data.purchases.items }, Number.MAX_SAFE_INTEGER) });
    });
    return () => { live = false; };
  }, [state.tz, today, expire, authVersion]);
  return loaded;
}

/**
 * #231 B08: the recent records 「＋」 offers again follow the recording depth exactly as its new-record entries do. Work and
 * learning sessions leave with their area at 使わない or 自動取得だけ; an Activity leaves when every Domain it has is
 * such an area (household stays while 日用品 or 家事 is offered). Purchases belong to no area and stay.
 */
export function quickRecentShown(items: readonly Recent[], show: (area: Area) => boolean): Recent[] {
  const domainShown = (domain: Domain) => domain === "household" ? show("household") || show("chores") : (areas as readonly string[]).includes(domain) ? show(domain as Area) : true;
  return items.filter(item => item.type === "work" ? show("work") : item.type === "learning" ? show("learning") : item.type === "activity" ? !item.domains.length || item.domains.some(domainShown) : true);
}

const recentKey = (item: Recent) => `${item.type}-${item.id}`;
/**
 * The first recentLimit records shown in 「＋」, with the opened one always kept: while the login is renewed the saved
 * settings do not apply, and the record opened in the list must not leave it with its input or unsettled Command.
 */
export function quickRecentList(items: readonly Recent[], show: (area: Area) => boolean, open: string | null): Recent[] {
  const listed = new Set(quickRecentShown(items, show).slice(0, recentLimit).map(recentKey));
  return items.filter(item => listed.has(recentKey(item)) || recentKey(item) === open);
}

function RecentList({ state, today, here, onSaved, canDismiss }: { state: ViewState; today: string; here: string; onSaved(): void; canDismiss: RefObject<(() => boolean) | null> }) {
  const loaded = useRecent(state, today);
  const settings = useDisplaySettings();
  const [open, setOpen] = useState<string | null>(null);
  if (loaded.kind === "loading") return <p role="status" className="lp2-muted">最近の記録を読み込んでいます…</p>;
  if (loaded.kind === "failed") return <Notification tone="warning">最近の記録を読み込めませんでした。下の「新しく記録」から記録できます。</Notification>;
  const items = quickRecentList(loaded.items, settings.showInQuickAdd, open);
  return (
    <List variant="plain" className="lp2-quick-recent" data-testid="quick-recent" items={items} itemKey={recentKey}
      empty={<p className="lp2-empty" data-testid="quick-recent-empty">直近30日の記録はまだありません。</p>}
      renderItem={item => {
        const key = recentKey(item), expanded = open === key;
        const meta = `${kindLabels[item.type]}・${formatDate(item.day)}・${detail(item)}`;
        return (
          <>
            {item.type === "purchase" ? (
              <Link href={againEntryHref(item, state.tz, here)} className="lp2-quick-item">
                <span className="lp2-quick-item-title">{item.title}</span><span className="lp2-quick-item-meta">{meta}・内容を確かめて記録</span>
              </Link>
            ) : (
              <>
                <button type="button" className="lp2-quick-item" aria-expanded={expanded} aria-controls={expanded ? `${key}-panel` : undefined} onClick={() => { if (canDismiss.current?.() !== false) setOpen(expanded ? null : key); }}>
                  <span className="lp2-quick-item-title">{item.title}</span><span className="lp2-quick-item-meta">{meta}</span>
                </button>
                {expanded && <div id={`${key}-panel`} className="lp2-quick-panel"><RerecordPanel source={item} today={today} state={state} here={here} idPrefix={`quick-${key}`} onSaved={onSaved} canDismissRef={canDismiss} /></div>}
              </>
            )}
          </>
        );
      }} />
  );
}

function detail(item: Recent): string {
  if (item.type === "purchase") return `明細${item.lines}件・${formatYen(item.amount)}`;
  const time = item.time;
  const length = time.kind === "duration" ? formatMinutes(time.duration_minutes) : time.kind === "interval" ? formatMinutes(time.minutes) : "時間不明";
  return `${length}・${domainText(item.domains)}`;
}

