"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type RefObject } from "react";
import { getJson, type Outcome, type TimelineView } from "./api";
import { useView } from "./hooks";
import { Icon, type IconName } from "./Icon";
import { domainText, formatDate, formatMinutes, todayIn, type ViewState } from "./model";
import { againEntryHref, RerecordPanel } from "./AgainPanel";
import { recentFrom, recentRecords, type Recent } from "./rerecord";
import { formatYen, resourcesUrl, type ResourceView } from "./resources/resourceApi";
import { GuardedLink as Link, useSameView, useShell } from "./Shell";
import { useDisplaySettings } from "./settings/SettingsContext";
import { sessionListUrl, type LearningView, type Page, type WorkView } from "./work-learning/sessions";
import type { Area } from "@/contracts/lp2-settings";

const kindLabels: Record<Recent["type"], string> = { activity: "活動", work: "仕事", learning: "学習", purchase: "購入" };

/** area: the area the entry records into. Such an entry is offered only at 差分だけ and 詳しく (#218). */
export interface QuickEntry { href: string; label: string; icon: IconName; returnHere?: boolean; area?: Area }

export function QuickAdd({ entries, suspended, onClose }: { entries: readonly QuickEntry[]; suspended: boolean; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canDismiss = useRef<(() => boolean) | null>(null);
  const closing = useRef(false);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (suspended) { element.close(); return; }
    if (!element.open) element.showModal();
    return () => element.close();
  }, [suspended]);
  const close = () => {
    closing.current = true;
    dialog.current?.close();
  };
  return (
    <dialog ref={dialog} aria-labelledby="lp2-quick-title" className="lp2-quick-sheet" data-testid="quick-add"
      onCancel={event => {
        event.preventDefault();
        if (canDismiss.current?.() !== false) close();
      }}
      onClose={event => {
        const element = event.currentTarget;
        if (element.open || suspended) return;
        // Repeated platform close requests can be non-cancelable. Keep the draft and its Command mounted.
        if (!closing.current && element.isConnected) element.showModal();
        else onClose();
      }}>
      <div className="lp2-quick-head">
        <h2 id="lp2-quick-title">記録を追加</h2>
        <button type="button" className="lp2-button lp2-quiet lp2-quick-close" onClick={() => { if (canDismiss.current?.() !== false) close(); }}>閉じる</button>
      </div>
      <QuickBody entries={entries} onClose={close} canDismiss={canDismiss} />
    </dialog>
  );
}

function QuickBody({ entries, onClose, canDismiss }: { entries: readonly QuickEntry[]; onClose(): void; canDismiss: RefObject<(() => boolean) | null> }) {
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
  return (
    <div className="lp2-stack lp2-quick-body">
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-recent-title">
        <h3 id="quick-recent-title">最近の記録</h3>
        <p className="lp2-hint">選ぶと、今日の日付で同じ内容をもう一度記録できます。前の記録は変わりません。</p>
        <RecentList state={state} today={today} here={here} onSaved={onClose} canDismiss={canDismiss} />
      </section>
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-new-title">
        <h3 id="quick-new-title">新しく記録</h3>
        <ul className="lp2-quick-entries">
          {offered.map(entry => {
            // On the entry screen itself the entry is that same form: a return to it would make another form (and ask to discard the input).
            const onIt = new URL(entry.href, "http://local").pathname === pathname;
            const href = entry.returnHere && !onIt ? `${entry.href}${entry.href.includes("?") ? "&" : "?"}${new URLSearchParams({ return: here })}` : entry.href;
            return <li key={entry.label}><Link href={href} onNavigate={event => {
              if (!sameView(href)) return;
              if (canDismiss.current?.() === false) event.preventDefault();
              else onClose();
            }}><Icon name={entry.icon} /><span>{entry.label}</span></Link></li>;
          })}
        </ul>
      </section>
    </div>
  );
}

type Loaded = { kind: "loading" } | { kind: "failed" } | { kind: "ok"; items: Recent[] };
const maximumTimelinePages = 10;

async function recentActivities(period: { from: string; to: string; tz: string }): Promise<Outcome<TimelineView["items"]>> {
  const items: TimelineView["items"] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maximumTimelinePages; page++) {
    const params = new URLSearchParams({ ...period, status: "active", types: "activity", limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const outcome: Outcome<TimelineView> = await getJson<TimelineView>(`/api/lp2/timeline?${params}`);
    if (outcome.kind !== "ok") return outcome;
    items.push(...outcome.data.items);
    cursor = outcome.data.has_more ? outcome.data.next_cursor : null;
    if (!cursor) break;
  }
  // The endpoint orders by oldest first. A truncated result cannot establish what is newest.
  return { kind: "ok", data: cursor ? [] : items };
}

/** The recent records of the last 30 days, read once when the list opens. */
function useRecent(state: ViewState, today: string): Loaded {
  const { expire } = useShell();
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    const period = { from: recentFrom(today), to: today, tz: state.tz };
    const read = async () => {
      const [activities, work, learning, resources] = await Promise.all([
        recentActivities(period),
        getJson<Page<WorkView>>(sessionListUrl("work", { ...period, status: "active" }, 100)),
        getJson<Page<LearningView>>(sessionListUrl("learning", { ...period, status: "active" }, 100)),
        getJson<ResourceView>(resourcesUrl({ ...period, domains: [] }, 100)),
      ]);
      if (activities.kind !== "ok") return activities;
      if (work.kind !== "ok") return work;
      if (learning.kind !== "ok") return learning;
      if (resources.kind !== "ok") return resources;
      return { kind: "ok" as const, items: recentRecords({ activities: activities.data, work: work.data.items, learning: learning.data.items, purchases: resources.data.purchases.items }) };
    };
    void read().then(outcome => {
      if (!live) return;
      if (outcome.kind === "unauthenticated") expire();
      setLoaded(outcome.kind === "ok" && "items" in outcome ? { kind: "ok", items: outcome.items } : { kind: "failed" });
    });
    return () => { live = false; };
  }, [state.tz, today, expire]);
  return loaded;
}

function RecentList({ state, today, here, onSaved, canDismiss }: { state: ViewState; today: string; here: string; onSaved(): void; canDismiss: RefObject<(() => boolean) | null> }) {
  const loaded = useRecent(state, today);
  const [open, setOpen] = useState<string | null>(null);
  if (loaded.kind === "loading") return <p role="status" className="lp2-muted">最近の記録を読み込んでいます…</p>;
  if (loaded.kind === "failed") return <p role="alert" className="lp2-notice lp2-warn">最近の記録を読み込めませんでした。下の「新しく記録」から記録できます。</p>;
  if (!loaded.items.length) return <p className="lp2-empty" data-testid="quick-recent-empty">直近30日の記録はまだありません。</p>;
  return (
    <ul className="lp2-quick-recent" data-testid="quick-recent">
      {loaded.items.map(item => {
        const key = `${item.type}-${item.id}`, expanded = open === key;
        const meta = `${kindLabels[item.type]}・${formatDate(item.day)}・${detail(item)}`;
        return (
          <li key={key}>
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
          </li>
        );
      })}
    </ul>
  );
}

function detail(item: Recent): string {
  if (item.type === "purchase") return `明細${item.lines}件・${formatYen(item.amount)}`;
  const time = item.time;
  const length = time.kind === "duration" ? formatMinutes(time.duration_minutes) : time.kind === "interval" ? formatMinutes(time.minutes) : "時間不明";
  return `${length}・${domainText(item.domains)}`;
}

