"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { IngestionCandidate } from "@/contracts/lp2-ingestion";
import { getJson, type CommandResult, type Outcome, type TimelineView } from "./api";
import { CommandStatus } from "./fields";
import { useCommand, useView } from "./hooks";
import { Icon, type IconName } from "./Icon";
import { shortTextCandidate } from "./ingestion/adapters";
import { domainText, formatDate, formatMinutes, todayIn, type ViewState } from "./model";
import { againEntryHref, RerecordPanel } from "./AgainPanel";
import { recentFrom, recentRecords, type Recent } from "./rerecord";
import { formatYen, resourcesUrl, type ResourceView } from "./resources/resourceApi";
import { GuardedLink as Link, useSameView, useShell, useUnsaved } from "./Shell";
import { sessionListUrl, type LearningView, type Page, type WorkView } from "./work-learning/sessions";

const focusable = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const kindLabels: Record<Recent["type"], string> = { activity: "活動", work: "仕事", learning: "学習", purchase: "購入" };

/**
 * 「記録を追加」 (#212): one entry point for recording, opened from 「＋」 in the bottom bar or the top bar. It never
 * navigates by itself: re-recording a recent record and the one-line memo save in place; the entry links leave through
 * the shell's leave confirmation like every other link. A modal dialog: focus moves in and is kept inside, Esc and a
 * press outside close it, and closing returns focus to the 「＋」 that opened it (the shell does that).
 */
/** An entry screen offered under 新しく記録, with the conditions the menu would carry to it. */
export interface QuickEntry { href: string; label: string; icon: IconName }
export function QuickAdd({ entries, onClose }: { entries: readonly QuickEntry[]; onClose(): void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => { dialog.current?.focus(); }, []);
  const keep = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); return; }
    if (event.key !== "Tab" || !dialog.current) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(focusable)].filter(item => item.offsetParent !== null || item === document.activeElement);
    if (!items.length) { event.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1], active = document.activeElement;
    if (event.shiftKey && (active === first || active === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  };
  return (
    <>
      <div className="lp2-quick-scrim" aria-hidden="true" onClick={onClose} data-testid="quick-scrim" />
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="lp2-quick-title" className="lp2-quick-sheet" tabIndex={-1} onKeyDown={keep} data-testid="quick-add">
        <div className="lp2-quick-head">
          <h2 id="lp2-quick-title">記録を追加</h2>
          <button type="button" className="lp2-button lp2-quiet lp2-quick-close" onClick={onClose}><Icon name="close" /><span>閉じる</span></button>
        </div>
        <QuickBody entries={entries} onClose={onClose} />
      </div>
    </>
  );
}

function QuickBody({ entries, onClose }: { entries: readonly QuickEntry[]; onClose(): void }) {
  // A link to another view closes the list when the move is accepted (the shell does that); one to the shown view keeps the page, so it closes here.
  const sameView = useSameView();
  const { state, now } = useView();
  const pathname = usePathname(), params = useSearchParams();
  const query = params.toString();
  const here = query ? `${pathname}?${query}` : pathname;
  const today = todayIn(state.tz, now);
  return (
    <div className="lp2-stack lp2-quick-body">
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-recent-title">
        <h3 id="quick-recent-title">最近の記録</h3>
        <p className="lp2-hint">選ぶと、今日の日付で同じ内容をもう一度記録できます。前の記録は変わりません。</p>
        <RecentList state={state} today={today} here={here} onSaved={onClose} />
      </section>
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-new-title">
        <h3 id="quick-new-title">新しく記録</h3>
        <ul className="lp2-quick-entries">
          {entries.map(entry => <li key={entry.label}><Link href={entry.href} onClick={() => { if (sameView(entry.href)) onClose(); }}><Icon name={entry.icon} /><span>{entry.label}</span></Link></li>)}
        </ul>
      </section>
      <section className="lp2-stack lp2-stack-tight" aria-labelledby="quick-memo-title">
        <h3 id="quick-memo-title">一行メモ</h3>
        <MemoForm today={today} />
      </section>
    </div>
  );
}

type Loaded = { kind: "loading" } | { kind: "failed" } | { kind: "ok"; items: Recent[] };
const maximumTimelinePages = 10;
/** The recent records of the last 30 days, read once when the list opens. */
function useRecent(state: ViewState, today: string): Loaded {
  const { expire } = useShell();
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    const period = { from: recentFrom(today), to: today, tz: state.tz };
    const read = async () => {
      const activities: TimelineView["items"] = [];
      let cursor: string | null = null;
      // The timeline is oldest first; every page of the period is read, so the newest Activities are among them.
      for (let page = 0; page < maximumTimelinePages; page++) {
        const params: URLSearchParams = new URLSearchParams({ ...period, status: "active", types: "activity", limit: "100" });
        if (cursor) params.set("cursor", cursor);
        const outcome: Outcome<TimelineView> = await getJson<TimelineView>(`/api/lp2/timeline?${params}`);
        if (outcome.kind !== "ok") return outcome;
        activities.push(...outcome.data.items);
        cursor = outcome.data.has_more ? outcome.data.next_cursor : null;
        if (!cursor) break;
      }
      const [work, learning, resources] = await Promise.all([
        getJson<Page<WorkView>>(sessionListUrl("work", { ...period, status: "active" }, 100)),
        getJson<Page<LearningView>>(sessionListUrl("learning", { ...period, status: "active" }, 100)),
        getJson<ResourceView>(resourcesUrl({ ...period, domains: [] }, 100)),
      ]);
      if (work.kind !== "ok") return work;
      if (learning.kind !== "ok") return learning;
      if (resources.kind !== "ok") return resources;
      return { kind: "ok" as const, items: recentRecords({ activities, work: work.data.items, learning: learning.data.items, purchases: resources.data.purchases.items }) };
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

function RecentList({ state, today, here, onSaved }: { state: ViewState; today: string; here: string; onSaved(): void }) {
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
                <button type="button" className="lp2-quick-item" aria-expanded={expanded} aria-controls={`${key}-panel`} onClick={() => setOpen(expanded ? null : key)}>
                  <span className="lp2-quick-item-title">{item.title}</span><span className="lp2-quick-item-meta">{meta}</span>
                </button>
                {expanded && <div id={`${key}-panel`} className="lp2-quick-panel"><RerecordPanel source={item} today={today} state={state} here={here} idPrefix={`quick-${key}`} onSaved={onSaved} /></div>}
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

/** The manual source the one-line memo is received into; made on the first memo when there is none. */
const memoSource = "メモ";
interface Connection { id: string; name: string; method: string; authorized: boolean }
async function findMemoSource(): Promise<{ kind: "found"; connection: Connection } | { kind: "none" } | { kind: "failed"; signedOut: boolean }> {
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const outcome: Outcome<{ items: Connection[]; has_more: boolean; next_cursor: string | null }> = await getJson<{ items: Connection[]; has_more: boolean; next_cursor: string | null }>(`/api/lp2/ingestion?${new URLSearchParams(cursor ? { kind: "connections", limit: "100", cursor } : { kind: "connections", limit: "100" })}`);
    if (outcome.kind !== "ok") return { kind: "failed", signedOut: outcome.kind === "unauthenticated" };
    const found = outcome.data.items.find(item => item.name === memoSource && item.method === "manual");
    if (found) return { kind: "found", connection: found };
    cursor = outcome.data.has_more ? outcome.data.next_cursor : null;
    if (!cursor) break;
  }
  return { kind: "none" };
}

/**
 * One line received as a short memo into 確認待ち (ingestion.receive). Nothing is structured here: only the 「名前 N円」
 * form gets the same candidate the capture screen gives it; anything else waits as raw text for the person to sort.
 */
function MemoForm({ today }: { today: string }) {
  const { expire } = useShell();
  const source = useCommand(), receive = useCommand();
  const [text, setText] = useState("");
  const [looking, setLooking] = useState(false);
  const [problem, setProblem] = useState("");
  const [sent, setSent] = useState(false);
  // Set synchronously, so a second press before the next render never looks the source up again.
  const busy = useRef(false);
  useUnsaved(text.trim() !== "" && !sent);
  const locked = looking || source.locked || receive.locked;
  const deliver = (connection: string, raw: string) => {
    const candidate: IngestionCandidate | null = shortTextCandidate(raw, today);
    void receive.send("ingestion.receive", key => ({ operation_key: key, expected_revisions: [], connection_id: connection, external_id: null, source_revision: null, raw_text: raw, observed_on: today, candidate }),
      () => { setText(""); setSent(true); }).finally(() => { busy.current = false; });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked || busy.current) return;
    const raw = text.trim();
    if (!raw) { setProblem("メモを入力してください。"); return; }
    busy.current = true;
    // A saved or refused memo starts the next one; a memo whose outcome is unknown keeps the form locked until settled.
    receive.reset(); source.reset();
    setProblem(""); setSent(false);
    setLooking(true);
    const found = await findMemoSource();
    setLooking(false);
    if (found.kind === "failed") { busy.current = false; if (found.signedOut) expire(); setProblem("取得元「メモ」を確認できませんでした。もう一度お試しください。"); return; }
    if (found.kind === "found") {
      if (!found.connection.authorized) { busy.current = false; setProblem("取得元「メモ」は取得を停止しています。「取得元と許可」で許可してから入れてください。"); return; }
      deliver(found.connection.id, raw);
      return;
    }
    // Busy until the receive that follows a saved source has settled (deliver clears it).
    void source.send("ingestion.connection.save", key => ({ operation_key: key, expected_revisions: [], name: memoSource, method: "manual", authorized: true, auto_apply: false, external_send: false }),
      result => deliver((result as CommandResult & { id: string }).id, raw)).then(result => { if (!result) busy.current = false; });
  };
  return (
    <form className="lp2-stack lp2-stack-tight" onSubmit={event => void submit(event)} noValidate>
      <div className="lp2-field">
        <label htmlFor="quick-memo">メモ（1行）</label>
        <input id="quick-memo" type="text" maxLength={500} autoComplete="off" value={text} disabled={locked}
          onChange={event => { setText(event.target.value); if (sent) setSent(false); }} aria-describedby="quick-memo-hint" />
        <p id="quick-memo-hint" className="lp2-hint">取り込みの短いメモとして保存し、確認待ちで種類を選んで記録します。「牛乳 200円」の形なら購入の候補を付けます。</p>
      </div>
      {problem && <p role="alert" className="lp2-error">{problem}</p>}
      {source.phase.kind !== "done" && <CommandStatus phase={source.phase} onRetry={() => void source.retry()} onResolve={() => void source.resolveUnknown()} />}
      <CommandStatus phase={receive.phase} onRetry={() => void receive.retry()} onResolve={() => void receive.resolveUnknown()}
        success={<p>確認待ちに入れました。<Link href="/records/review">確認待ちを開く</Link></p>} />
      <div className="lp2-actions"><button type="submit" className="lp2-button" disabled={locked}>確認待ちに入れる</button></div>
    </form>
  );
}
