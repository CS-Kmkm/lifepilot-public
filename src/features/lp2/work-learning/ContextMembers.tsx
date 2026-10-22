"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { getJson, type Outcome, type RecordRef } from "../api";
import { sameRefs, StatusBadge } from "../detail";
import { useLoad, type Phase } from "../hooks";
import { confirmDiscard, GuardedLink as Link, useShell, useUnsaved } from "../Shell";
import { ActivityPicker, focusLater, FreshPicksNotice, freshBlocked, GoalPicker, MaterialPicker, TaskPicker, usePages, useFreshPicks } from "./parts";
import {
  contextRecordsUrl, memberHref, memberReadUrl, membershipHints, membershipLabels, membershipOf, memberSummary, memberTypeLabel,
  type ContextDetail, type Member, type MemberPage, type Picked,
} from "./sessions";

const step = 30;
const plain = (ref: RecordRef): RecordRef => ({ type: ref.type, id: ref.id, revision: ref.revision });

/** Name and detail of one member, read from its own Query. */
function useMemberRead(member: Member, today: string) {
  const url = memberReadUrl(member, today);
  const { current } = useLoad<unknown>(url);
  if (url === null) return { kind: "none" as const };
  if (current === null) return { kind: "loading" as const };
  if (current.kind !== "ok") return { kind: "error" as const, missing: current.kind === "not_found" };
  return { kind: "ok" as const, summary: memberSummary(member.type, current.data) };
}

export function MemberTitle({ member, today }: { member: Member; today: string }) {
  const read = useMemberRead(member, today);
  const label = memberTypeLabel(member.type);
  if (read.kind === "ok") return <span><span className="lp2-meta">{label}</span> <strong>{read.summary.title}</strong></span>;
  return <span><span className="lp2-meta">{label}</span> <span className="lp2-muted">{read.kind === "loading" ? "読み込んでいます…" : read.kind === "none" ? "（この種類は名前をここで表示できません）" : "内容を読み込めませんでした"}</span></span>;
}

/** One member: its type, name and state, and which way it belongs to the Context. */
function MemberRow({ index, member, contextId, tz, today, returnTo }: { index: number; member: Member; contextId: string; tz: string; today: string; returnTo: string }) {
  const read = useMemberRead(member, today);
  const summary = read.kind === "ok" ? read.summary : null;
  const membership = membershipOf(member, summary, contextId);
  const href = memberHref(member, tz, returnTo);
  const title = summary?.title ?? memberTypeLabel(member.type);
  // Each row can take focus, so keyboard users continue at the first row of a newly shown part.
  return (
    <li id={`member-${index}`} tabIndex={-1} className="lp2-plan-item" data-cancelled={member.status !== "active" || undefined} data-testid="member-row" data-member-id={member.id} data-membership={membership}>
      <div className="lp2-plan-item-main">
        <span className="lp2-meta">{memberTypeLabel(member.type)}</span>
        {href ? <Link href={href} className="lp2-plan-item-title">{title}</Link> : <span className="lp2-plan-item-title">{title}</span>}
        {summary?.detail && <span className="lp2-meta lp2-wl-clamp">{summary.detail}</span>}
        {read.kind === "loading" && <span className="lp2-muted">読み込んでいます…</span>}
        {read.kind === "error" && <span className="lp2-muted">{read.missing ? "記録が見つかりません" : "内容を読み込めませんでした"}</span>}
        {read.kind === "none" && <span className="lp2-muted">この種類は名前をここで表示できません</span>}
      </div>
      <span className="lp2-plan-badges">
        <span className={`lp2-badge${membership === "canonical" || membership === "both" ? " lp2-badge-ok" : ""}`} title={membershipHints[membership]}>{membershipLabels[membership]}</span>
        {member.status !== "active" && <StatusBadge status={member.status} />}
      </span>
    </li>
  );
}

/**
 * Every member of a Context, as the union read gives them: the detail read's first part, then the
 * Context records Query from its cursor. Rows are shown thirty at a time so each one reads its own
 * name; the count always states the whole set.
 */
export function MemberList({ detail, tz, today, returnTo }: { detail: ContextDetail; tz: string; today: string; returnTo: string }) {
  const first = { items: detail.records, total_count: detail.records_total_count, has_more: detail.records_has_more, next_cursor: detail.records_next_cursor };
  const pages = usePages<Member>(first, contextRecordsUrl(detail.context.id, 100), item => [item.id, item.revision]);
  const [shown, setShown] = useState(step);
  const visible = pages.items.slice(0, shown);
  // The first row of the part asked for takes focus once it is shown (now, or when its page arrives).
  const target = useRef<number | null>(null);
  useEffect(() => {
    if (target.current === null || visible.length <= target.current) return;
    document.getElementById(`member-${target.current}`)?.focus();
    target.current = null;
  }, [visible.length]);
  const more = () => {
    if (shown + step > pages.items.length && pages.cursor) void pages.more();
    target.current = visible.length;
    setShown(value => value + step);
  };
  if (!pages.items.length) return <p className="lp2-empty" data-testid="member-empty">この文脈に含まれる記録はまだありません。</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="member-list">
        {visible.map((member, index) => <MemberRow key={member.id} index={index} member={member} contextId={detail.context.id} tz={tz} today={today} returnTo={returnTo} />)}
      </ul>
      <div className="lp2-plan-pager">
        <p className="lp2-meta" data-testid="member-count">含まれる{pages.total}件のうち{Math.min(visible.length, pages.total)}件を表示しています</p>
        {(visible.length < pages.items.length || pages.cursor) && <button type="button" className="lp2-button" onClick={more} disabled={pages.busy}>{pages.busy ? "読み込んでいます…" : "さらに表示"}</button>}
        {pages.error && <p role="alert" className="lp2-error">{pages.error}</p>}
      </div>
    </>
  );
}
// ---------- The whole member set, for the generic link editor ----------

interface MemberSet { context: RecordRef; members: Member[] }
type SetState = { key: string; phase: "loading"; loaded: number; total: number | null } | { key: string; phase: "error"; message: string } | { key: string; phase: "ready"; set: MemberSet };

/**
 * Reads every member and its explicit-link flag page by page. The Context's ref must stay the same across the pages, or the
 * read is refused and offered again; nothing is inferred from a partial read.
 */
function useMemberSet(contextId: string, round: number): SetState {
  const { authVersion, expire, leaves, onLeave } = useShell();
  const key = `${contextId}:${authVersion}:${round}`;
  const [state, setState] = useState<SetState | null>(null);
  useEffect(() => onLeave(() => setState({ key, phase: "error", message: "この画面を離れる前の読み込みは使いません。関連を読み直してください。" })), [key, onLeave]);
  useEffect(() => {
    let live = true;
    const since = leaves();
    const owned = () => live && leaves() === since;
    const failed = (message: string) => setState({ key, phase: "error", message });
    void (async () => {
      const members: Member[] = [];
      let context: RecordRef | null = null, cursor: string | null = null, total = 0;
      do {
        const answer: Outcome<MemberPage> = await getJson<MemberPage>(`${contextRecordsUrl(contextId, 100)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        if (!owned()) return;
        if (answer.kind !== "ok") {
          if (answer.kind === "unauthenticated") expire();
          return failed(answer.kind === "rejected" ? answer.message : "含まれる記録を読み込めませんでした。もう一度読み込んでください。");
        }
        const ref = answer.data.refs.find(item => item.type === "context");
        if (!ref || (context && ref.revision !== context.revision)) return failed("読み込んでいる間に文脈が変更されました。もう一度読み込んでください。");
        context = plain(ref);
        for (const item of answer.data.items) if (!members.some(member => member.id === item.id)) members.push(item);
        total = answer.data.total_count;
        cursor = answer.data.has_more ? answer.data.next_cursor : null;
        setState({ key, phase: "loading", loaded: members.length, total });
      } while (cursor);
      if (!context || members.length !== total) return failed("読み込んでいる間に含まれる記録が変わりました。もう一度読み込んでください。");
      setState({ key, phase: "ready", set: { context, members } });
    })();
    return () => { live = false; };
  }, [contextId, key, expire, leaves]);
  return state?.key === key ? state : { key, phase: "loading", loaded: 0, total: null };
}

/** A disclosure whose picker is read only once the person opens it. */
function LazyDetails({ summary, children }: { summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="lp2-plan-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      {open && children}
    </details>
  );
}

/** Records the editor offers, by type: sessions are joined to a Context from their own records, not here. */
type AddKind = "activity" | "task" | "goal" | "learning_material";
const addKinds: [AddKind, string][] = [["activity", "活動"], ["task", "タスク"], ["goal", "目標"], ["learning_material", "教材"]];

/**
 * The full set of explicit links, selected by the authoritative added_link flag after every page
 * is read. Canonical-only members never become duplicate explicit links.
 * The edit is what the person changed (removed, added) over the read it is based on, so every link
 * not removed here is sent, also those never shown on screen.
 */
export function LinksEditor({ contextId, latestRefs, phase, locked, status, tz, today, onClose, onSave }: {
  contextId: string; latestRefs: RecordRef[]; phase: Phase; locked: boolean; status: ReactNode; tz: string; today: string; onClose(): void; onSave(contextRef: RecordRef, records: RecordRef[]): void;
}) {
  const [round, setRound] = useState(0);
  const read = useMemberSet(contextId, round);
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [picked, setPicked] = useState<Picked[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [shown, setShown] = useState(step);
  const [error, setError] = useState("");
  const previous = useRef(false);
  useEffect(() => {
    if (confirming) focusLater("links-confirm-title");
    else if (previous.current) focusLater("links-review");
    previous.current = confirming;
  }, [confirming]);
  const set = read.phase === "ready" ? read.set : null;
  const generic = set ? set.members.filter(member => member.added_link) : [];
  const canonical = set ? set.members.filter(member => !member.added_link) : [];
  const added = set ? picked.filter(pick => !set.members.some(member => member.id === pick.ref.id)) : picked;
  const kept = generic.filter(member => !removedIds.includes(member.id));
  const removed = generic.filter(member => removedIds.includes(member.id));
  const records = [...kept.map(plain), ...added.map(pick => plain(pick.ref))];
  const dirty = removedIds.length + added.length > 0;
  useUnsaved(dirty);
  const fresh = useFreshPicks(added, phase.kind);
  const moved = set !== null && !sameRefs([set.context], latestRefs);
  const chosen = new Set(records.map(ref => ref.id));
  const pick = (next: Picked) => {
    if (removedIds.includes(next.ref.id)) setRemovedIds(removedIds.filter(id => id !== next.ref.id));
    else if (!chosen.has(next.ref.id)) setPicked([...picked, next]);
  };
  const remove = (id: string) => generic.some(member => member.id === id) ? setRemovedIds([...removedIds, id]) : setPicked(picked.filter(item => item.ref.id !== id));
  /** Read the whole set again under the person's edit; their removals and additions stay. */
  const reread = () => { if (!locked) setRound(value => value + 1); };
  const check = () => {
    const message = records.length > 200 ? `この文脈で追加する関連は200件までです（今は${records.length}件）。` : "";
    setError(message);
    if (!message) setConfirming(true);
  };
  const close = () => { if (confirmDiscard(dirty)) onClose(); };

  if (read.phase === "loading") return <p role="status" className="lp2-muted" data-testid="links-loading">含まれる記録を読み込んでいます…{read.total !== null && `（${read.total}件のうち${read.loaded}件）`}</p>;
  if (read.phase === "error") return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{read.message}</p>
      <div className="lp2-actions">
        <button type="button" className="lp2-button" onClick={reread} disabled={locked}>関連を読み直す</button>
        <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={locked}>やめる</button>
      </div>
    </div>
  );

  return (
    <div className="lp2-stack">
      {moved && phase.kind !== "sending" && (phase.kind === "unknown"
        ? <p role="status" className="lp2-notice" data-testid="moved-pending">この文脈は、関連を読み込んだ時から版が変わっています。送信したこの操作が保存された結果かもしれません。下の「同じ操作で再試行」か「保存されたか確認する」で確かめてください。</p>
        : (
          <div role="alert" className="lp2-notice lp2-warn" data-testid="moved-on">
            <p>この文脈は、関連を読み込んだ後にほかの操作で変更されました（名前や含まれる記録など）。選んだ変更は残しています。含まれる記録を読み直してから保存してください。</p>
            <div><button type="button" className="lp2-button" onClick={reread} disabled={locked}>関連を読み直す</button></div>
          </div>
        ))}
      <FreshPicksNotice fresh={fresh} locked={locked} onAdopt={latest => { if (!locked) setPicked(values => values.map(item => latest.find(next => next.ref.id === item.ref.id) ?? item)); }} />
      <div hidden={confirming} className="lp2-stack">
        <h3>この文脈で追加した関連（{records.length}件）</h3>
        {canonical.length > 0 && <p className="lp2-hint" data-testid="canonical-links-readonly">記録の側で選択され、この文脈で追加していない{canonical.length}件は、この編集では変わりません。プロジェクト・文脈は、それぞれの記録の訂正で変えられます。</p>}
        <p className="lp2-hint">仕事・学習の記録に追加した関連を外しても、記録の側で選択したプロジェクト・文脈はそのままです。</p>
        <p className="lp2-hint">外すと決めたもの以外は、表示していないものも含めてそのまま残します。関連を外しても、記録そのものは変わりません。</p>
        {kept.length + added.length ? (
          <ul className="lp2-plan-items" data-testid="links-choices">
            {kept.slice(0, shown).map(member => (
              <li key={member.id} className="lp2-plan-item" data-member-id={member.id} data-cancelled={member.status !== "active" || undefined}>
                <div className="lp2-plan-item-main"><MemberTitle member={member} today={today} />{member.status !== "active" && <span className="lp2-meta">取消済み・使用終了（関連は履歴として残せます）</span>}</div>
                <button type="button" className="lp2-button lp2-quiet" onClick={() => remove(member.id)} disabled={locked}>外す</button>
              </li>
            ))}
            {added.map(item => (
              <li key={item.ref.id} className="lp2-plan-item">
                <div className="lp2-plan-item-main"><span><span className="lp2-meta">{memberTypeLabel(item.ref.type)}</span> <strong>{item.title}</strong></span><span className="lp2-meta">新しく追加</span></div>
                <button type="button" className="lp2-button lp2-quiet" onClick={() => remove(item.ref.id)} disabled={locked}>外す</button>
              </li>
            ))}
          </ul>
        ) : <p className="lp2-empty">この文脈で追加した関連はありません。</p>}
        {kept.length > shown && <div className="lp2-plan-pager"><p className="lp2-meta">残す{kept.length}件のうち{shown}件を表示しています</p><button type="button" className="lp2-button" onClick={() => setShown(value => value + step)}>さらに表示</button></div>}
        {removed.length > 0 && (
          <div className="lp2-stack lp2-stack-tight">
            <h3>外す関連（{removed.length}件）</h3>
            <ul className="lp2-plan-items">
              {removed.map(member => (
                <li key={member.id} className="lp2-plan-item" data-cancelled>
                  <div className="lp2-plan-item-main"><MemberTitle member={member} today={today} /></div>
                  <button type="button" className="lp2-button lp2-quiet" onClick={() => setRemovedIds(removedIds.filter(id => id !== member.id))} disabled={locked}>外すのをやめる</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="lp2-hint">仕事・学習の記録は、それぞれの記録でプロジェクト・文脈を選びます。ここでは追加しません。</p>
        {addKinds.map(([kind, label]) => (
          <LazyDetails key={kind} summary={`${label}を追加する`}>
            {kind === "activity" && <ActivityPicker id="links-activity" tz={tz} initial={{ from: today, to: today }} chosen={chosen} onPick={pick} disabled={locked} anyKind />}
            {kind === "task" && <TaskPicker id="links-task" chosen={chosen} onPick={pick} disabled={locked} />}
            {kind === "goal" && <GoalPicker id="links-goal" chosen={chosen} onPick={pick} disabled={locked} />}
            {kind === "learning_material" && <MaterialPicker id="links-material" chosen={chosen} onPick={pick} disabled={locked} />}
          </LazyDetails>
        ))}
        {error && <p role="alert" className="lp2-error">{error}</p>}
        <div className="lp2-actions">
          <button id="links-review" type="button" className="lp2-button lp2-primary" onClick={check} disabled={locked}>変更内容を確認</button>
          <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={locked}>やめる</button>
        </div>
      </div>
      {confirming && set && (
        <div className="lp2-stack" data-testid="links-confirm">
          <h3 id="links-confirm-title" tabIndex={-1}>関連の変更内容</h3>
          {added.length + removed.length === 0 ? <p role="status">変更がありません。</p> : (
            <ul className="lp2-list">
              {added.map(item => <li key={item.ref.id}>追加する: <strong>{item.title}</strong>（{memberTypeLabel(item.ref.type)}）</li>)}
              {removed.map(member => <li key={member.id}>外す: <MemberTitle member={member} today={today} /></li>)}
            </ul>
          )}
          <p className="lp2-hint">保存後、この文脈で追加した関連は{records.length}件です。外すと決めたもの以外はそのまま残します。記録の時間・金額・状態は変わりません。</p>
          {status}
          {phase.kind === "rejected" && (
            <div className="lp2-notice" data-testid="links-reread">
              <p>含まれる記録のどれかが変わった場合も、この操作は受け付けられません。含まれる記録を読み直すと、あなたが選んだ追加と外す変更を残したまま、最新の版で保存し直せます。</p>
              <div><button type="button" className="lp2-button" onClick={reread}>含まれる記録を読み直す</button></div>
            </div>
          )}
          <div className="lp2-actions">
            {added.length + removed.length > 0 && <button type="button" className="lp2-button lp2-primary" onClick={() => onSave(set.context, records)} disabled={locked || moved || freshBlocked(fresh)}>この内容で保存</button>}
            <button type="button" className="lp2-button" onClick={() => setConfirming(false)} disabled={locked}>入力に戻る</button>
          </div>
        </div>
      )}
    </div>
  );
}
