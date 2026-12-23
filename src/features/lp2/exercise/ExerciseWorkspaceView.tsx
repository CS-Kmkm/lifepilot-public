"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { AfterLoad, LoadState, RefreshProblem, StatusBadge, UnconfirmedBadge } from "../detail";
import { describeTime, emptyTimeDraft } from "../drafts";
import { CommandStatus, Field, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { addDays, dayCount, formatPeriod, isLocalDate, isUuid, maximumRangeDays, statusLabels, statuses, todayIn, type Status, type ViewState } from "../model";
import { GuardedLink as Link, useShell } from "../Shell";
import { isValidTimezone } from "../zoned";
import { EntryForm, type EntryDraft } from "./EntryForm";
import {
  emptyItem, entriesUrl, entryCreatePayload, entryDate, entryHref, entryIdOf, entryKinds, exerciseState, kindLabels, menuCreatePayload, menuHref, menuIdOf,
  menuStatuses, menuStatusLabels, menusUrl, menuUrl, outcomeFilterLabels, outcomes, plannedText, readCreatePanel, readEntryFilter, seriesText, sessionTimeText,
  workspaceHref, type CreatePanel, type EntryContent, type EntryFilter, type EntryKind, type EntryOutcome, type ExerciseEntry, type ExerciseEntryList,
  type ExerciseList, type ExerciseMenu, type MenuContent, type MenuStatus,
} from "./exerciseApi";
import { emptyMenuDraft, MenuForm } from "./MenuForm";
import { FocusHeading, focusLater, MenuStatusBadge, OutcomeBadge, PageMore, usePages } from "./parts";

const panelTitles: Record<CreatePanel, string> = { plan: "運動の予定を作る", session: "運動の実績を記録", menu: "運動メニューを作る" };

/**
 * /domains/exercise: exercise plans and sessions of a period with their full-match counts, the reusable
 * menus, and the three create flows. Times are the shared Schedule/Activity records; this page never
 * adds plans and sessions into one workout count, and never evaluates or advises.
 */
export function ExerciseWorkspaceView() {
  const { state: raw, notices, params, now } = useView();
  const state = exerciseState(raw, params, now);
  const { filter, notices: filterNotices } = readEntryFilter(key => params.get(key));
  const here = workspaceHref(state, filter);
  const requested = readCreatePanel(params.get("create"));
  const menuParam = params.get("menu");
  // A menu named by the menu page starts a plan or session from it; the server still checks its version.
  const preselect = requested !== "menu" && menuParam !== null && isUuid(menuParam) ? menuParam.toLowerCase() : null;
  const [panel, setPanel] = useState<{ kind: CreatePanel; serial: number } | null>(requested ? { kind: requested, serial: 0 } : null);
  const listUrl = entriesUrl(state, filter);
  const entries = useLoad<ExerciseEntryList>(listUrl);
  const [menuStatus, setMenuStatus] = useState<MenuStatus>("active");
  const menus = useLoad<ExerciseList<ExerciseMenu>>(menusUrl(menuStatus));
  const open = (kind: CreatePanel) => setPanel({ kind, serial: 0 });
  const close = () => { const kind = panel?.kind; setPanel(null); if (kind) focusLater(`exercise-open-${kind}`); };
  // A saved create stays terminal; only this explicit choice starts the next one with a fresh operation.
  const next = () => setPanel(current => current && { ...current, serial: current.serial + 1 });
  const saved = () => { entries.reload(); menus.reload(); };
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">運動の領域</p>
          <h1 className="lp2-display">運動</h1>
          <p className="lp2-lede">運動の予定、実施した記録、繰り返し使うメニューをまとめて扱います。時刻や所要時間は「予定」「時間」の画面と同じ記録です。</p>
        </div>
      </header>
      <Notices notices={[...notices, ...filterNotices]} />
      {panel === null ? (
        <div className="lp2-actions">
          <button type="button" id="exercise-open-plan" className="lp2-button lp2-primary" onClick={() => open("plan")}>予定を作る</button>
          <button type="button" id="exercise-open-session" className="lp2-button" onClick={() => open("session")}>実績を記録</button>
          <button type="button" id="exercise-open-menu" className="lp2-button lp2-quiet" onClick={() => open("menu")}>メニューを作る</button>
        </div>
      ) : (
        <section className="lp2-card lp2-stack" aria-labelledby="exercise-create-title">
          <FocusHeading id="exercise-create-title" focusKey={`${panel.kind}-${panel.serial}`}>{panelTitles[panel.kind]}</FocusHeading>
          {panel.kind === "menu"
            ? <MenuCreate key={panel.serial} state={state} returnTo={here} onSaved={saved} onNext={next} onClose={close} />
            : <EntryCreate key={`${panel.kind}-${panel.serial}`} kind={panel.kind} state={state} now={now} returnTo={here} preselect={preselect} onSaved={saved} onNext={next} onClose={close} />}
        </section>
      )}
      <ExerciseFilters key={here} state={state} filter={filter} now={now} />
      <RefreshProblem problem={entries.problem} noun="運動の記録" onReload={entries.reload} />
      <LoadState outcome={entries.current} noun="運動の記録" back={here} onReload={entries.reload}>
        {list => (
          <>
            <Summary list={list} status={state.status} />
            <section className="lp2-card lp2-stack" aria-labelledby="exercise-entries-title">
              <h2 id="exercise-entries-title">予定と実績（{formatPeriod(state.from, state.to)}）</h2>
              <EntryRows key={entries.dataKey ?? listUrl} first={list} url={listUrl} state={state} returnTo={here} onReload={entries.reload} />
            </section>
          </>
        )}
      </LoadState>
      <AfterLoad settled={entries.current !== null}>
      <section className="lp2-card lp2-stack" aria-labelledby="exercise-menus-title">
        <h2 id="exercise-menus-title">メニュー</h2>
        <p className="lp2-muted">メニューは繰り返し使う種目の組み合わせです。予定・実績には作成時点の種目が写されるため、あとでメニューを訂正・引退しても、記録済みの種目は変わりません。</p>
        <Field id="exercise-menu-status" label="表示するメニュー">
          <select id="exercise-menu-status" value={menuStatus} onChange={event => setMenuStatus(event.target.value as MenuStatus)}>
            {menuStatuses.map(status => <option key={status} value={status}>{menuStatusLabels[status]}</option>)}
          </select>
        </Field>
        <RefreshProblem problem={menus.problem} noun="メニュー" onReload={menus.reload} />
        <LoadState outcome={menus.current} noun="メニュー" back={here} onReload={menus.reload}>
          {list => <MenuRows key={menus.dataKey ?? menuStatus} first={list} url={menusUrl(menuStatus)} status={menuStatus} state={state} returnTo={here} onReload={menus.reload} />}
        </LoadState>
      </section>
      <p className="lp2-hint">この画面は記録した予定と実績をそのまま示します。運動量の評価、目標の提案、健康上の助言はしません。</p>
      </AfterLoad>
    </div>
  );
}

function Summary({ list, status }: { list: ExerciseEntryList; status: Status }) {
  const summary = list.summary;
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="exercise-summary-title">
      <h2 id="exercise-summary-title">この条件の件数</h2>
      <dl className="lp2-numbers">
        <div><dt>条件に合う記録</dt><dd data-testid="exercise-total">{list.total}件</dd></div>
        <div><dt>予定</dt><dd data-testid="exercise-plans">{summary.plans}件</dd></div>
        <div><dt>実施済みの予定</dt><dd data-testid="exercise-performed-plans">{summary.performed_plans}件</dd></div>
        <div><dt>未実施の予定</dt><dd data-testid="exercise-pending">{summary.pending}件</dd></div>
        <div><dt>見送りの予定</dt><dd data-testid="exercise-skipped">{summary.skipped}件</dd></div>
        <div><dt>運動の実績</dt><dd data-testid="exercise-sessions">{summary.sessions}件</dd></div>
      </dl>
      <p className="lp2-hint">
        件数は表示中のページではなく、条件に合うすべての記録を数えています。「実施済みの予定」と「運動の実績」は別々に数え、足し合わせません。予定から記録した実績は両方に表れ、一般の活動の記録で実施した予定は実績の件数に入らないためです。
        {status !== "active" && "取消済みの記録を含む条件のため、取消済みの予定・実績も数えています。"}
      </p>
    </section>
  );
}

const startOf = (entry: ExerciseEntry) => entry.time.kind === "interval" ? Date.parse(entry.time.start) : 0;
const byTime = (a: ExerciseEntry, b: ExerciseEntry) => entryDate(a.time).localeCompare(entryDate(b.time)) || startOf(a) - startOf(b) || a.id.localeCompare(b.id);

function EntryRows({ first, url, state, returnTo, onReload }: { first: ExerciseEntryList; url: string; state: ViewState; returnTo: string; onReload(): void }) {
  const pages = usePages(first, url);
  const shown = useMemo(() => [...pages.items].sort(byTime), [pages.items]);
  if (!shown.length) return <p className="lp2-empty" data-testid="exercise-entries-empty">この条件の運動の予定・実績はありません。</p>;
  return (
    <div className="lp2-stack" data-testid="exercise-entries">
      {pages.cursor && <p className="lp2-hint">読み込んだ分を日付順に並べています。続きを読み込むと、間の日付の記録が加わることがあります。</p>}
      <ul className="lp2-list">
        {shown.map(entry => (
          <li key={entry.id} data-testid="exercise-entry-row" data-entry-id={entry.id}>
            <div className="lp2-row-main">
              <p className="lp2-exercise-row-title">
                <span className="lp2-badge lp2-exercise-kind">{kindLabels[entry.kind]}</span>
                <Link href={entryHref(entry.id, state, returnTo)}>{entry.title ?? "（内容なし）"}</Link>
                {entry.status !== "active" && <StatusBadge status={entry.status} />}
                <OutcomeBadge entry={entry} /> <UnconfirmedBadge record={entry} />
              </p>
              <p className="lp2-meta">{describeTime(entry.time)}</p>
              <p className="lp2-meta" data-testid="entry-row-minutes">
                {entry.kind === "plan" ? `予定 ${plannedText(entry.planned_minutes)}・実績: ${entry.actual ? seriesText(entry.actual) : "実績なし"}` : `${sessionTimeText(entry.time)}${entry.from_plan_ref ? "・予定から記録" : ""}`}
              </p>
              <p className="lp2-meta">種目{entry.items.length}件: {entry.items.slice(0, 3).map(item => item.name).join("、")}{entry.items.length > 3 ? " ほか" : ""}{entry.menu_ref ? "（メニューから作成）" : ""}</p>
            </div>
          </li>
        ))}
      </ul>
      <PageMore pages={pages} total={first.total} noun="件" id="exercise-entries" onReload={onReload} />
    </div>
  );
}

function MenuRows({ first, url, status, state, returnTo, onReload }: { first: ExerciseList<ExerciseMenu>; url: string; status: MenuStatus; state: ViewState; returnTo: string; onReload(): void }) {
  const pages = usePages(first, url);
  const shown = useMemo(() => [...pages.items].sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id)), [pages.items]);
  if (!shown.length) return <p className="lp2-empty" data-testid="exercise-menus-empty">{status === "cancelled" ? "引退したメニューはありません。" : "メニューはまだありません。「メニューを作る」から作れます。"}</p>;
  return (
    <div className="lp2-stack" data-testid="exercise-menus">
      {pages.cursor && <p className="lp2-hint">読み込んだ分を名前順に並べています。</p>}
      <ul className="lp2-list">
        {shown.map(menu => (
          <li key={menu.id} data-testid="exercise-menu-row" data-menu-id={menu.id}>
            <p><Link href={menuHref(menu.id, state, returnTo)}>{menu.name}</Link> {menu.status !== "active" && <MenuStatusBadge status={menu.status} />}</p>
            <p className="lp2-meta">種目{menu.items.length}件: {menu.items.slice(0, 3).map(item => item.name).join("、")}{menu.items.length > 3 ? " ほか" : ""}</p>
          </li>
        ))}
      </ul>
      <PageMore pages={pages} total={first.total} noun="件" id="exercise-menus" onReload={onReload} />
    </div>
  );
}

const monthOf = (date: string) => {
  const [year, month] = date.split("-").map(Number);
  return { from: `${date.slice(0, 8)}01`, to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
};
/**
 * Period, zone, status and the optional kind/outcome of the workspace. Steps are links; applying pushes
 * a new URL after the shell accepted leaving, so reload and Back/Forward restore these exact conditions.
 */
function ExerciseFilters({ state, filter, now }: { state: ViewState; filter: EntryFilter; now: Date }) {
  const router = useRouter();
  const { confirmLeave } = useShell();
  const [draft, setDraft] = useState({ from: state.from, to: state.to, tz: state.tz, status: state.status, kind: filter.kind ?? "", outcome: filter.outcome ?? "" });
  const [errors, setErrors] = useState<{ period?: string; tz?: string }>({});
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const period = !isLocalDate(draft.from) || !isLocalDate(draft.to) ? "開始日と終了日を入力してください。"
      : draft.from > draft.to ? "終了日は開始日以降にしてください。"
      : dayCount(draft.from, draft.to) > maximumRangeDays ? `期間は${maximumRangeDays}日以内にしてください。` : undefined;
    const tz = isValidTimezone(draft.tz) ? undefined : "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
    setErrors({ period, tz });
    if (period || tz) { focusLater(period ? "exercise-filter-from" : "exercise-filter-tz"); return; }
    const chosen = { kind: (draft.kind || null) as EntryKind | null, outcome: (draft.outcome || null) as EntryOutcome | null };
    if (confirmLeave()) router.push(workspaceHref({ ...state, from: draft.from, to: draft.to, tz: draft.tz, status: draft.status }, chosen));
  };
  const whole = state.from === monthOf(state.from).from && state.to === monthOf(state.from).to;
  const length = dayCount(state.from, state.to);
  const at = (period: { from: string; to: string }) => workspaceHref({ ...state, ...period }, filter);
  const previous = whole ? monthOf(addDays(state.from, -1)) : { from: addDays(state.from, -length), to: addDays(state.to, -length) };
  const following = whole ? monthOf(addDays(state.to, 1)) : { from: addDays(state.from, length), to: addDays(state.to, length) };
  const step = whole ? "月" : length === 1 ? "日" : `${length}日`;
  const periodError = errors.period ? "exercise-filter-period-error" : undefined;
  return (
    <section className="lp2-card lp2-filters" aria-label="表示する条件">
      <div className="lp2-actions lp2-period-nav">
        <Link className="lp2-button" href={at(previous)}>← 前の{step}</Link>
        <Link className="lp2-button" href={at(monthOf(todayIn(state.tz, now)))}>今月</Link>
        <Link className="lp2-button" href={at(following)}>次の{step} →</Link>
      </div>
      <p data-testid="exercise-conditions">
        {formatPeriod(state.from, state.to)}・{state.tz}・{statusLabels[state.status]}{filter.kind ? `・${kindLabels[filter.kind]}だけ` : ""}{filter.outcome ? `・${outcomeFilterLabels[filter.outcome]}` : ""}
      </p>
      <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={apply} noValidate>
          <div className="lp2-row">
            <Field id="exercise-filter-from" label="開始日">
              <input id="exercise-filter-from" type="date" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} aria-invalid={!!errors.period} aria-describedby={periodError} />
            </Field>
            <Field id="exercise-filter-to" label="終了日">
              <input id="exercise-filter-to" type="date" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} aria-invalid={!!errors.period} aria-describedby={periodError} />
            </Field>
          </div>
          {errors.period && <p id="exercise-filter-period-error" role="alert" className="lp2-error">{errors.period}</p>}
          <Field id="exercise-filter-tz" label="タイムゾーン" hint="時刻のある記録を、この地域で見た開始日の日付に並べます。" error={errors.tz}>
            <input id="exercise-filter-tz" type="text" spellCheck={false} autoComplete="off" value={draft.tz} onChange={event => setDraft({ ...draft, tz: event.target.value.trim() })}
              aria-invalid={!!errors.tz} aria-describedby={`exercise-filter-tz-hint${errors.tz ? " exercise-filter-tz-error" : ""}`} />
          </Field>
          <div className="lp2-row">
            <Field id="exercise-filter-status" label="記録の状態">
              <select id="exercise-filter-status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Status })}>
                {statuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}
              </select>
            </Field>
            <Field id="exercise-filter-kind" label="種類">
              <select id="exercise-filter-kind" value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as EntryKind | "" })}>
                <option value="">予定と実績</option>
                {entryKinds.map(kind => <option key={kind} value={kind}>{kindLabels[kind]}だけ</option>)}
              </select>
            </Field>
            <Field id="exercise-filter-outcome" label="実施状況">
              <select id="exercise-filter-outcome" value={draft.outcome} onChange={event => setDraft({ ...draft, outcome: event.target.value as EntryOutcome | "" })}>
                <option value="">すべて</option>
                {outcomes.map(outcome => <option key={outcome} value={outcome}>{outcomeFilterLabels[outcome]}</option>)}
              </select>
            </Field>
          </div>
          <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
        </form>
      </details>
    </section>
  );
}

function Created({ text, href, label, onNext }: { text: string; href: string | null; label: string; onNext(): void }) {
  return (
    <div className="lp2-stack lp2-stack-tight">
      <FocusHeading level={3} id="exercise-created">保存しました</FocusHeading>
      <p>{text}</p>
      {href && <p><Link href={href}>{label}</Link></p>}
      <div className="lp2-actions"><button type="button" className="lp2-button" onClick={onNext}>続けてもう1件入力する</button></div>
    </div>
  );
}

function MenuCreate({ state, returnTo, onSaved, onNext, onClose }: { state: ViewState; returnTo: string; onSaved(): void; onNext(): void; onClose(): void }) {
  const command = useCommand();
  const [created, setCreated] = useState<string | null>(null);
  const [initial] = useState(emptyMenuDraft);
  const done = command.phase.kind === "done";
  const submit = (content: MenuContent) => void command.send("exercise.menu.create", key => menuCreatePayload(key, content), result => { setCreated(menuIdOf(result)); onSaved(); });
  return (
    <MenuForm id="menu-create" initial={initial} locked={command.locked || done} busy={command.locked} saved={done} submitLabel="メニューを保存" onSubmit={submit} cancelLabel={done ? "閉じる" : "やめる"} onCancel={onClose}>
      <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()}
        success={<Created text="メニューを一覧に加えました。" href={created ? menuHref(created, state, returnTo) : null} label="保存したメニューを開く" onNext={onNext} />} />
    </MenuForm>
  );
}

/** A plan or session started from a menu named by the URL waits for that menu's read, then starts once from it. */
function EntryCreate({ kind, state, now, returnTo, preselect, onSaved, onNext, onClose }: {
  kind: EntryKind; state: ViewState; now: Date; returnTo: string; preselect: string | null; onSaved(): void; onNext(): void; onClose(): void;
}) {
  const pre = useLoad<ExerciseMenu>(preselect ? menuUrl(preselect) : null);
  const props = { kind, state, now, returnTo, onSaved, onNext, onClose };
  if (!preselect) return <EntryCreateForm {...props} menu={null} notice={null} />;
  const read = pre.current;
  if (read === null) return <p role="status" className="lp2-muted">選んだメニューを読み込んでいます…</p>;
  if (read.kind === "unauthenticated") return <p role="status" className="lp2-muted">ログインすると、選んだメニューを読み込みます。</p>;
  if (read.kind !== "ok") return <EntryCreateForm {...props} menu={null} notice="選んだメニューを読み込めませんでした。下の一覧から選び直してください。" />;
  if (read.data.status !== "active") return <EntryCreateForm {...props} menu={null} notice={`メニュー「${read.data.name}」は引退済みのため使えません。別のメニューを選ぶか、種目を入力してください。`} />;
  return <EntryCreateForm {...props} menu={read.data} notice={null} />;
}

function EntryCreateForm({ kind, state, now, returnTo, menu, notice, onSaved, onNext, onClose }: {
  kind: EntryKind; state: ViewState; now: Date; returnTo: string; menu: ExerciseMenu | null; notice: ReactNode; onSaved(): void; onNext(): void; onClose(): void;
}) {
  const command = useCommand();
  const [created, setCreated] = useState<string | null>(null);
  // Fixed per form: a later read of the named menu or passing midnight never resets typed input.
  const [initial] = useState<EntryDraft>(() => ({
    title: "", note: "", source: menu || notice ? "menu" : "items", menu, items: [emptyItem()],
    time: emptyTimeDraft(kind === "plan" ? "date" : "duration", todayIn(state.tz, now), state.tz), domains: ["exercise"],
  }));
  const done = command.phase.kind === "done";
  const submit = (content: EntryContent) => void command.send(kind === "plan" ? "exercise.plan.create" : "exercise.session.create", key => entryCreatePayload(key, content),
    result => { setCreated(entryIdOf(result)); onSaved(); });
  const conflict = command.phase.kind === "rejected" && command.phase.code === "revision_conflict";
  return (
    <div className="lp2-stack">
      {notice && <p className="lp2-notice lp2-warn">{notice}</p>}
      <p className="lp2-muted">{kind === "plan"
        ? "予定は「予定」の画面にも同じ記録として表れます。実施したら、予定の詳細から実績を記録できます。"
        : "実績は「時間」の画面にも同じ活動として表れます。予定から記録する場合は、予定の詳細の「実施を記録」を使ってください。"}</p>
      <EntryForm id={`${kind}-create`} kind={kind} mode="create" initial={initial} locked={command.locked || done} busy={command.locked} saved={done}
        submitLabel={kind === "plan" ? "予定を保存" : "実績を保存"} onSubmit={submit} cancelLabel={done ? "閉じる" : "やめる"} onCancel={onClose} menuConflict={conflict}
        past={kind === "session" ? { today: todayIn(state.tz, now), tz: state.tz } : undefined}>
        <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()}
          success={<Created text={kind === "plan" ? "運動の予定を一覧に加えました。" : "運動の実績を一覧に加えました。"} href={created ? entryHref(created, state, returnTo) : null}
            label={kind === "plan" ? "保存した予定を開く" : "保存した実績を開く"} onNext={onNext} />} />
      </EntryForm>
    </div>
  );
}
